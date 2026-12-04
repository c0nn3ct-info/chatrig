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
