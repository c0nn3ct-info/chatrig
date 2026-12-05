import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams, type QwenTurnResult } from "../src/qwen/protocol.js";

class RoutedBackend extends MockQwenBackend {
  active = 0;
  peak = 0;
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    this.active--;
    const text = params.content;
    let answer = "parent done";
    if (text.includes("<local_tool_response>\n{") && text.includes("Sub-agent 1")) answer = "Combined: both reports received";
    else if (/Investigate part (\d)/.test(text) && text.includes("<local_tool_response>\n{")) answer = `Report for part ${/part (\d)/.exec(text)![1]}`;
    else if (/Investigate part (\d)/.test(text)) {
      answer = `<local_tool_call>${JSON.stringify({ name: "write_file", arguments: { path: "x.txt", content: "nope" } })}</local_tool_call>`;
    } else if (text.includes("Split the work")) {
      answer = `<local_tool_call>${JSON.stringify({ name: "agent", arguments: { tasks: ["Investigate part 1", "Investigate part 2", "Investigate part 3", "Investigate part 4"] } })}</local_tool_call>`;
    }
    callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: `r-${Math.random()}` });
    callbacks.onTextDelta?.(answer);
    return { chatId: params.chatId, responseId: `r-${Math.random()}`, thought: "", answer };
  }
}

it("runs read-only sub-agents in parallel and returns their reports to the parent", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-subagents-"));
  const backend = new RoutedBackend();
  const titles: string[] = [];
  const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access" });
  const res = await session.runTurn("Split the work", { onToolStart: (ev) => titles.push(ev.title) });
  expect(res.text).toContain("Combined: both reports received");
  expect(titles[0]).toBe("Run 4 sub-agents");
  expect(titles.filter((t) => t.startsWith("[sub-agent"))).toHaveLength(4);
  // read_only sub-agents run in plan mode: their write attempts are rejected.
  expect(fs.existsSync(path.join(cwd, "x.txt"))).toBe(false);
  expect(backend.peak).toBeLessThanOrEqual(3);
  expect(backend.peak).toBeGreaterThan(1);
});

/** Answers by matching the message; every turn is recorded with its parent. */
class ScriptedBackend extends MockQwenBackend {
  readonly sent: QwenStreamTurnParams[] = [];
  constructor(private readonly route: (content: string) => string) {
    super();
  }
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    this.sent.push(params);
    (this as unknown as { scripted: Array<{ answer: string }> }).scripted.push({ answer: this.route(params.content) });
    return super.streamTurn(params, callbacks, signal);
  }
}

const call = (args: Record<string, unknown>) => `<local_tool_call>${JSON.stringify({ name: "agent", arguments: args })}</local_tool_call>`;

it("dry_run shows exactly what each sub-agent receives, and nothing is added unasked", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-subagents-"));
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "PROJECT RULE XYZ\n");
  fs.writeFileSync(path.join(cwd, "a.txt"), "line1\nline2\nline3\nline4\n");
  const outputs: string[] = [];
  let round = 0;
  const backend = new ScriptedBackend((content) => {
    if (content.includes("<local_tool_response>\n{")) return "done";
    round++;
    return round === 1
      ? call({
        dry_run: true,
        tasks: [
          { prompt: "Check it", files: ["a.txt:2-3"], system: "Be terse", tools: ["read_file", "grep"] },
          "plain task",
        ],
      })
      : call({ dry_run: true, tasks: [{ prompt: "With rules", instructions: true, conversation: "recent", recent_entries: 2 }] });
  });
  const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access" });
  const onToolUpdate = (ev: { status: string; output?: string }) => { if (ev.status === "completed" && ev.output) outputs.push(ev.output); };
  await session.runTurn("preview please", { onToolUpdate });

  const [first, second] = outputs[0].split("## Sub-agent 2: exact first message");
  expect(first).toContain("# Instructions from the lead agent\nBe terse");
  expect(first).toContain("## a.txt (lines 2-3)\n```\nline2\nline3\n```");
  expect(first).toContain("# Task\nCheck it");
  expect(first).not.toContain("line1");
  const tools = [...first.matchAll(/\{"name":"([a-z_]+)"/g)].map((m) => m[1]);
  expect(tools).toEqual(["read_file", "grep"]);
  expect(second.trim().endsWith("plain task")).toBe(true);
  expect(outputs[0]).not.toContain("PROJECT RULE XYZ");
  // A dry run starts no sub-agent chats.
  expect(session.ownedChatIds).toHaveLength(1);

  await session.runTurn("again with rules", { onToolUpdate });
  expect(outputs[1]).toContain("PROJECT RULE XYZ");
  // The two latest messages: this request and the reply that calls the agent tool.
  expect(outputs[1]).toContain("# The lead agent's conversation\n\n[USER]\nagain with rules\n\n[ASSISTANT]\n<local_tool_call>");
  expect(outputs[1]).not.toContain("preview please");
});

it("a sub-agent can call only the tools it was given, and its chat belongs to the lead session", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-subagents-"));
  const backend = new ScriptedBackend((content) => {
    if (content.includes("Sub-agent 1")) return "lead done";
    if (content.includes("not available to this sub-agent")) return "sub-agent report: bash was refused";
    if (content.includes("# System Instructions") && content.includes("Run the build")) {
      return `<local_tool_call>${JSON.stringify({ name: "bash", arguments: { command: "echo hi > out.txt" } })}</local_tool_call>`;
    }
    return call({ access: "full", tasks: [{ prompt: "Run the build", tools: ["read_file"] }] });
  });
  const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access" });
  const res = await session.runTurn("delegate", {});
  expect(res.text).toBe("lead done");
  expect(fs.existsSync(path.join(cwd, "out.txt"))).toBe(false);
  expect(backend.sent.some(({ content }) => content.includes("Tool bash is not available to this sub-agent. Use only: read_file."))).toBe(true);
  expect(session.ownedChatIds).toHaveLength(2);
  expect(session.snapshot().ownedChatIds).toEqual(session.ownedChatIds);
});

it("conversation fork continues in a copy of the lead agent's web chat", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-subagents-"));
  const backend = new ScriptedBackend((content) => {
    if (content.includes("Sub-agent 1")) return "lead done";
    if (content.includes("# Sub-agent task")) return "forked report";
    if (content.includes("first step")) return "noted";
    return call({ tasks: [{ prompt: "Continue the analysis", conversation: "fork" }] });
  });
  const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access" });
  await session.runTurn("first step", {});
  const leadChat = session.chatId!;
  await session.runTurn("now fork", {});

  const forked = backend.sent.find(({ content }) => content.includes("# Sub-agent task"))!;
  expect(forked.chatId).not.toBe(leadChat);
  expect(session.ownedChatIds).toContain(forked.chatId);
  // It continues from the lead agent's reply that asked for the sub-agent.
  const leadCall = backend.sent.find(({ content }) => content.includes("now fork"))!;
  expect(forked.parentId).toBeTruthy();
  expect(forked.parentId).not.toBe(leadCall.parentId);
  expect(forked.content).toContain("Continue the analysis");
  expect(forked.content).not.toContain("[USER]");
});
