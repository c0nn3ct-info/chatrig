import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { SessionStore } from "../src/acp/session-store.js";
import { AgentSession } from "../src/agent/session.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import {
  MockQwenBackend,
  type QwenMediaJob,
  type QwenStreamCallbacks,
  type QwenStreamTurnParams,
  type QwenTurnResult,
} from "../src/qwen/protocol.js";

async function longChat(backend: MockQwenBackend, turns: number): Promise<string> {
  const chatId = await backend.createChat("qwen3.7-plus");
  let parentId: string | null = null;
  for (let i = 1; i <= turns; i += 1) {
    const res = await backend.streamTurn(
      { chatId, parentId, model: "qwen3.7-plus", content: `question ${i}`, thinking: "disabled", autoSearch: false },
      {},
    );
    parentId = res.responseId ?? null;
  }
  return chatId;
}

function initialize(agent: acp.ClientContext, name = "upgrade-test") {
  return agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name, version: "1" },
  });
}

function prompt(agent: acp.ClientContext, sessionId: string, text: string) {
  return agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
}

const texts = (updates: acp.SessionUpdate[]) => updates
  .filter((u) => u.sessionUpdate === "agent_message_chunk")
  .map((u) => (u as { content: { text: string } }).content.text)
  .join("");

describe("older history", () => {
  it("pages through earlier messages with /older until the beginning", async () => {
    const backend = new MockQwenBackend();
    const chatId = await longChat(backend, 25);
    const updates: acp.SessionUpdate[] = [];
    const client = acp.client({ name: "upgrade-test" })
      .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
    await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
      await initialize(agent, "t3-code");
      const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
      await prompt(agent, sessionId, `/resume ${chatId}`);
      updates.length = 0;
      await prompt(agent, sessionId, "/older");
      const first = texts(updates);
      expect(first).toContain("question 6");
      expect(first).toContain("question 15");
      expect(first).not.toContain("question 16");
      expect(first).toContain("Run /older again");
      updates.length = 0;
      await prompt(agent, sessionId, "/older");
      const second = texts(updates);
      expect(second).toContain("question 1\n");
      expect(second).toContain("This is the beginning of the chat.");
      updates.length = 0;
      await prompt(agent, sessionId, "/older");
      expect(texts(updates)).toContain("No earlier messages");
      await agent.request(acp.methods.agent.session.close, { sessionId });
    });
  });
});

describe("session list", () => {
  it("hides saved sessions that never reached Qwen", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-upgrade-list-"));
    const store = new SessionStore(dir);
    const backend = new MockQwenBackend();
    const idle = new AgentSession({ id: "idle_session", cwd: dir, backend, model: "qwen3.7-plus" });
    store.save(idle.id, dir, idle.snapshot());
    const used = new AgentSession({ id: "used_session", cwd: dir, backend, model: "qwen3.7-plus" });
    await used.runTurn("a real request");
    store.save(used.id, dir, used.snapshot());

    const client = acp.client({ name: "upgrade-test" });
    await client.connectWith(createAcpAgentApp({ backend, store }), async (agent) => {
      await initialize(agent);
      const { sessions } = await agent.request(acp.methods.agent.session.list, { cwd: dir });
      const ids = sessions.map((s) => s.sessionId);
      expect(ids).toContain("used_session");
      expect(ids).not.toContain("idle_session");
    });
  });
});

describe("usage reporting", () => {
  it("sends context usage to the client", async () => {
    const backend = new MockQwenBackend();
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = async (params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> => {
      callbacks.onUsage?.({ input_tokens: 1234, output_tokens: 10 });
      return stream(params, callbacks);
    };
    const updates: acp.SessionUpdate[] = [];
    const client = acp.client({ name: "upgrade-test" })
      .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
    await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
      await initialize(agent);
      const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
      await prompt(agent, sessionId, "hello");
      await agent.request(acp.methods.agent.session.close, { sessionId });
    });
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: "usage_update", used: 1234, size: 1000000 }));
  });
});

describe("parallel ask_qwen", () => {
  it("runs several prompts in separate sub-chats, at most three at once", async () => {
    let active = 0;
    let peak = 0;
    const backend = new MockQwenBackend();
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = async (params, callbacks, signal) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      try {
        return await stream(params, callbacks, signal);
      } finally {
        active--;
      }
    };
    const res = await executeBuiltinTool("ask_qwen", { prompts: ["one", "two", "three", "four", "five"] }, process.cwd(), undefined, {
      backend, model: "qwen3.7-plus",
    });
    expect(res.ok).toBe(true);
    expect(peak).toBe(3);
    for (const [i, name] of ["one", "two", "three", "four", "five"].entries()) {
      expect(res.output).toContain(`## ${i + 1}. ${name}`);
    }
    expect(new Set(res.output.match(/chat\.qwen\.ai\/c\/[\w-]+/g)).size).toBe(5);
  });
});

describe("media tasks", () => {
  it("lists tasks and fetches a finished result", async () => {
    const job: QwenMediaJob = {
      taskId: "task-1", chatId: "chat-v", responseId: "r1", chatType: "t2v", subChatType: "t2v",
      status: "running", createdAt: "2026-12-04T10:00:00.000Z", updatedAt: "2026-12-04T10:00:00.000Z",
    };
    const backend = Object.assign(new MockQwenBackend(), {
      listMediaJobs: async () => [job],
      refreshMediaJob: async (taskId: string) => (taskId === "task-1"
        ? { ...job, status: "success" as const, answer: "https://cdn.example/video.mp4" }
        : undefined),
    });
    const run = (args: Record<string, unknown>) => executeBuiltinTool("qwen_account", args, process.cwd(), undefined, { backend });
    expect((await run({ action: "media_jobs" })).output).toContain("task-1 t2v running");
    expect((await run({ action: "media_result", task_id: "task-1" })).output).toContain("https://cdn.example/video.mp4");
    expect((await run({ action: "media_result", task_id: "missing" })).ok).toBe(false);
  });
});
