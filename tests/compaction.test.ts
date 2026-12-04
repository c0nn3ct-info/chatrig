import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams } from "../src/qwen/protocol.js";

function setup(inputTokens: number) {
  const backend = new MockQwenBackend([
    { answer: "first answer" },
    { answer: "- goal: build X\n- next: write tests" },
    { answer: "continued" },
  ]);
  const seen: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = async (params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal) => {
    seen.push(params);
    callbacks.onUsage?.({ input_tokens: inputTokens });
    return stream(params, callbacks, signal);
  };
  const session = new AgentSession({ cwd: fs.mkdtempSync(path.join(os.tmpdir(), "qwen-compact-")), backend, model: "qwen3.7-plus" });
  session.contextWindow = 10_000;
  return { session, seen };
}

it("summarizes and moves to a new chat when the context is nearly full", async () => {
  const { session, seen } = setup(9_000);
  await session.runTurn("build X");
  const firstChat = session.chatId;
  const notices: string[] = [];
  const res = await session.runTurn("keep going", { onNotice: (t) => notices.push(t) });
  expect(seen[1].chatId).toBe(firstChat);
  expect(seen[1].content).toContain("handover summary");
  expect(seen[2].chatId).not.toBe(firstChat);
  expect(seen[2].content).toContain("# Retained Working Context\n- goal: build X\n- next: write tests");
  expect(seen[2].content).toContain(`https://chat.qwen.ai/c/${firstChat}`);
  expect(notices[0]).toContain("summarized");
  expect(res.text).toBe("continued");
});

it("does not compact below the threshold, and the usage survives a restart", async () => {
  const { session, seen } = setup(1_000);
  await session.runTurn("build X");
  expect(session.needsCompaction()).toBe(false);
  await session.runTurn("keep going");
  expect(seen).toHaveLength(2);
  expect(seen[1].chatId).toBe(seen[0].chatId);

  const big = setup(9_500);
  await big.session.runTurn("build X");
  const restored = new AgentSession({ cwd: process.cwd(), backend: new MockQwenBackend(), model: "qwen3.7-plus" });
  restored.restore(big.session.snapshot());
  restored.contextWindow = 10_000;
  expect(restored.needsCompaction()).toBe(true);
});
