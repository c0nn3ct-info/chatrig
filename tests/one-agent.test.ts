// One agent over both web chats: a session moves to the other service with a model of it, calls the other service's
// tools in a chat of their own there, and runs a sub-agent on whichever service its model belongs to.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { AccountPool } from "../src/qwen/accounts.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams, type QwenTurnResult } from "../src/qwen/protocol.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-one-agent-"));
  process.env.CHATRIG_HOME = home;
});
afterEach(() => {
  delete process.env.CHATRIG_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

/** A mock web chat of one service that answers by matching the message and records every turn. */
class ServiceBackend extends MockQwenBackend {
  readonly sent: QwenStreamTurnParams[] = [];
  readonly created: string[] = [];
  constructor(readonly provider: "qwen" | "gemini" | "claude", private readonly route: (content: string) => string) {
    super();
  }
  async createChat(model: string, chatType?: string, projectId?: string): Promise<string> {
    const id = await super.createChat(model, chatType as never, projectId);
    this.created.push(id);
    return id;
  }
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    this.sent.push(params);
    (this as unknown as { scripted: Array<{ answer: string }> }).scripted.push({ answer: this.route(params.content) });
    return super.streamTurn(params, callbacks, signal);
  }
}

const call = (name: string, args: Record<string, unknown>) => `<local_tool_call>${JSON.stringify({ name, arguments: args })}</local_tool_call>`;

/** A pool over one backend per service, both signed in. */
function both(qwen: ServiceBackend, gemini: ServiceBackend) {
  return new AccountPool(qwen, {
    create: (_account, service) => (service === "gemini" ? gemini : qwen),
    accounts: () => ["default"],
  });
}

it("moves the conversation to the other web chat when the model is the other service's", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-one-agent-cwd-"));
  const qwen = new ServiceBackend("qwen", () => "Qwen here");
  const gemini = new ServiceBackend("gemini", () => "Gemini here");
  const session = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: both(qwen, gemini), mode: "full-access" });
  await session.runTurn("Remember the word amber", {});
  expect(session.service).toBe("qwen");
  expect(session.thinking).toBe("enabled");

  session.setModel("gemini-4-hydrogen");
  expect(session.service).toBe("gemini");
  // Gemini's own default thinking, since the session was on Qwen's.
  expect(session.thinking).toBe("auto");
  const res = await session.runTurn("Which word?", {});
  expect(res.text).toContain("Gemini here");
  expect(gemini.sent).toHaveLength(1);
  expect(gemini.sent[0].model).toBe("gemini-4-hydrogen");
  // A new chat there, opened with what came before.
  expect(gemini.sent[0].content).toContain("Remember the word amber");
  // Saved and loaded again, it stays on Gemini Web.
  const reloaded = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: both(qwen, gemini) });
  reloaded.restore(session.snapshot());
  expect(reloaded.service).toBe("gemini");
});

it("runs the other service's tool in a chat of its own there, leaving the conversation's chat where it was", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-one-agent-cwd-"));
  const qwen = new ServiceBackend("qwen", (content) =>
    content.includes("<local_tool_response>\n{") ? "The research is in." : call("gemini_web", { tool: "search", prompt: "parser caching" }));
  const gemini = new ServiceBackend("gemini", () => "Three approaches, 14 sources.");
  const session = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: both(qwen, gemini), mode: "full-access" });
  const res = await session.runTurn("Research parser caching", {});
  expect(res.text).toContain("The research is in.");
  expect(gemini.sent).toHaveLength(1);
  expect(gemini.sent[0].webTool).toBe("search");
  expect(gemini.sent[0].parentId).toBeNull();
  // Its own chat on Gemini Web belongs to the session; the lead chat stays on Qwen Web.
  expect(gemini.created).toHaveLength(1);
  expect(session.service).toBe("qwen");
  expect(session.ownedChatIds).toContain(gemini.sent[0].chatId);
  const followUp = qwen.sent.at(-1)!.content;
  expect(followUp).toContain("Three approaches, 14 sources.");
});

it("leaves out the tools of a web chat that no account is signed in to", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-one-agent-cwd-"));
  const qwen = new ServiceBackend("qwen", () => "done");
  const gemini = new ServiceBackend("gemini", () => "done");
  const pool = new AccountPool(qwen, {
    create: (_account, service) => (service === "gemini" ? gemini : qwen),
    accounts: (service) => (service === "qwen" ? ["default"] : []),
  });
  const session = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: pool, mode: "full-access" });
  await session.runTurn("Hello", {});
  const preamble = qwen.sent[0].content;
  expect(preamble).toContain('"name":"qwen_web"');
  expect(preamble).not.toContain('"name":"gemini_web"');
});

it("runs a sub-agent on the service of its model", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-one-agent-cwd-"));
  const qwen = new ServiceBackend("qwen", (content) =>
    content.includes("## Sub-agent 1") ? "Both reports are in." : call("agent", { tasks: [{ prompt: "Check the whitespace set", model: "gemini-4-hydrogen" }, "Review the port"] }));
  const gemini = new ServiceBackend("gemini", () => "U+FEFF differs.");
  const session = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: both(qwen, gemini), mode: "full-access" });
  const res = await session.runTurn("Check the port", {});
  expect(res.text).toContain("Both reports are in.");
  expect(gemini.sent.map((t) => t.model)).toEqual(["gemini-4-hydrogen"]);
  expect(gemini.sent[0].content).toContain("Check the whitespace set");
  // The other sub-agent stayed on Qwen Web.
  expect(qwen.sent.some((t) => t.content.includes("Review the port") && !t.content.includes("## Sub-agent"))).toBe(true);
  expect(qwen.sent.at(-1)!.content).toContain("U+FEFF differs.");
});

it("runs Claude web tools on Claude and returns the result to the original conversation", async () => {
  const qwen = new ServiceBackend("qwen", (content) =>
    content.includes("<local_tool_response>\n{") ? "Claude's result is in." : call("claude_web", { tool: "search", prompt: "Find a reference" }));
  const claude = new ServiceBackend("claude", () => "Search result from Claude.");
  const accounts = new AccountPool(qwen, {
    create: (_account, service) => service === "claude" ? claude : qwen,
    accounts: (service) => service === "claude" || service === "qwen" ? ["default"] : [],
  });
  const session = new AgentSession({ cwd: home, backend: qwen, model: "qwen3.7-plus", accounts, mode: "full-access" });
  await session.runTurn("Use Claude search", {});
  expect(claude.sent).toHaveLength(1);
  expect(claude.sent[0]).toMatchObject({ webTool: "search", autoSearch: true, model: "claude-sonnet-5-5" });
  expect(qwen.sent.at(-1)?.content).toContain("Search result from Claude.");
  expect(session.service).toBe("qwen");
});
