import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { createAcpAgentApp } from "../src/acp/server.js";
import { SessionStore } from "../src/acp/session-store.js";
import { MockQwenBackend, type QwenStreamTurnParams } from "../src/qwen/protocol.js";

function initialize(client: acp.ClientContext) {
  return client.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "lifecycle-test", version: "1" },
  });
}

function prompt(client: acp.ClientContext, sessionId: string, text: string) {
  return client.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
}

it("lists web chats through ACP, replays their history at load and resumes silently after a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-acp-lifecycle-"));
  const backend = new MockQwenBackend();
  const updates: acp.SessionUpdate[] = [];
  const input: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    input.push(params);
    return stream(params, callbacks, signal);
  };
  const client = acp.client({ name: "lifecycle-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  const sessionId = "mock-existing-chat";
  const app = () => createAcpAgentApp({ backend, store: new SessionStore(dir) });

  try {
    await client.connectWith(app(), async (agent) => {
      const init = await initialize(agent);
      expect(init.agentCapabilities).toMatchObject({
        loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} },
      });
      const listed = await agent.request(acp.methods.agent.session.list, { cwd: dir });
      expect(listed.sessions).toEqual([expect.objectContaining({ sessionId, cwd: dir, title: "Existing mock chat" })]);
      expect(listed.nextCursor).toBeDefined();
      const nextPage = await agent.request(acp.methods.agent.session.list, { cwd: dir, cursor: listed.nextCursor });
      expect(nextPage).toEqual({ sessions: [] });
      await agent.request(acp.methods.agent.session.load, { sessionId, cwd: dir, mcpServers: [] });
      expect(updates).toEqual(expect.arrayContaining([
        expect.objectContaining({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "previous question" } }),
        expect.objectContaining({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "previous answer" } }),
      ]));
      await prompt(agent, sessionId, "A persisted follow-up");
      expect(input[0]).toMatchObject({ chatId: sessionId, parentId: "mock-resp-existing" });
      await agent.request(acp.methods.agent.session.close, { sessionId });
    });

    updates.length = 0;
    await client.connectWith(app(), async (agent) => {
      await initialize(agent);
      await agent.request(acp.methods.agent.session.resume, { sessionId, cwd: dir, mcpServers: [] });
      expect(updates.some(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk" || sessionUpdate === "user_message_chunk")).toBe(false);
      await prompt(agent, sessionId, "After restarting ACP");
      expect(input[1]).toMatchObject({ chatId: sessionId, parentId: "mock-resp-1" });
      await prompt(agent, sessionId, "/rewind 2");
      await agent.request(acp.methods.agent.session.close, { sessionId });
    });

    updates.length = 0;
    await client.connectWith(app(), async (agent) => {
      await initialize(agent);
      await agent.request(acp.methods.agent.session.load, { sessionId, cwd: dir, mcpServers: [] });
      expect(updates).toContainEqual(expect.objectContaining({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "previous question" },
      }));
      expect(JSON.stringify(updates)).not.toMatch(/A persisted follow-up|After restarting ACP/);
      await prompt(agent, sessionId, "After persisted rewind");
      expect(input[2]).toMatchObject({ chatId: sessionId, parentId: "mock-resp-existing" });
      expect(input[2].content).not.toMatch(/A persisted follow-up|After restarting ACP/);
      await agent.request(acp.methods.agent.session.close, { sessionId });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("rewinds a conversation to its previous parent and forks without replaying discarded text", async () => {
  const backend = new MockQwenBackend();
  const input: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    input.push(params);
    return stream(params, callbacks, signal);
  };
  const session = new AgentSession({ cwd: process.cwd(), backend, model: "qwen3.7-plus" });
  const first = await session.runTurn("Retained context");
  await session.runTurn("Discarded context");
  session.rewind(2);
  expect(session.promptHistory()).toEqual(["Retained context"]);
  expect(session.snapshot().transcript.some(({ content }) => content.includes("Discarded context"))).toBe(false);
  const replacement = await session.runTurn("Replacement");
  expect(input[2]).toMatchObject({ chatId: first.chatId, parentId: first.responseId });
  expect(replacement.chatId).toBe(first.chatId);
  session.fork();
  await session.runTurn("Continue the fork");
  expect(input[3].chatId).not.toBe(first.chatId);
  expect(input[3].content).toContain("Retained context");
  expect(input[3].content).not.toContain("Discarded context");
});

it("serializes an overlapping ACP prompt as steer and preserves the interrupted request", async () => {
  const backend = new MockQwenBackend();
  const stream = backend.streamTurn.bind(backend);
  let active = 0;
  let maxActive = 0;
  const inputs: QwenStreamTurnParams[] = [];
  let unavailable = false;
  backend.streamTurn = async (params, callbacks, signal) => {
    inputs.push(params);
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      if (unavailable) throw new Error("Qwen Web is temporarily unavailable");
      return await stream(params, callbacks, signal);
    } finally {
      active--;
    }
  };
  let started!: () => void;
  const firstUpdate = new Promise<void>((resolve) => { started = resolve; });
  const app = createAcpAgentApp({ backend });
  const errors: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "lifecycle-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk") {
        started();
        errors.push(params.update);
      }
    });
  await client.connectWith(app, async (agent) => {
    await initialize(agent);
    const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
    const first = prompt(agent, sessionId, "Original work [CANCEL_SLOW]");
    await firstUpdate;
    const replacement = prompt(agent, sessionId, "/steer Continue with a shorter solution");
    await expect(first).resolves.toEqual({ stopReason: "cancelled" });
    await expect(replacement).resolves.toEqual({ stopReason: "end_turn" });
    expect(maxActive).toBe(1);
    expect(inputs[1].chatId).toBe(inputs[0].chatId);
    expect(inputs[1].content).toContain("# Interrupted request\nOriginal work");
    expect(inputs[1].content).toContain("# Latest user instruction\nContinue with a shorter solution");

    unavailable = true;
    await expect(prompt(agent, sessionId, "A follow-up")).resolves.toEqual({ stopReason: "end_turn" });
    expect(JSON.stringify(errors)).toContain("Qwen Web error:** Qwen Web is temporarily unavailable");
    expect(inputs).toHaveLength(3);
    unavailable = false;
    await expect(prompt(agent, sessionId, "Retry the follow-up")).resolves.toEqual({ stopReason: "end_turn" });
    expect(inputs[3].chatId).toBe(inputs[0].chatId);
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});

it("binds new chats to a Qwen project through /projects, /project and the Project option", async () => {
  const backend = new MockQwenBackend();
  const projectId = await backend.apiRequest("POST", "/api/v2/projects/", { name: "Docs" })
    .then((data) => (data as { id: string }).id);
  const inputs: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    inputs.push(params);
    return stream(params, callbacks, signal);
  };
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "lifecycle-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
    await initialize(agent);
    const { sessionId, configOptions } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
    expect(configOptions?.find((option) => option.id === "project")).toMatchObject({ currentValue: "" });

    await prompt(agent, sessionId, "/projects");
    expect(JSON.stringify(updates)).toContain(`1. Docs (${projectId})`);
    await prompt(agent, sessionId, "/project 1");
    await prompt(agent, sessionId, "Work inside the project");
    const chats = await backend.apiRequest("GET", `/api/v2/chats/?project_id=${projectId}&page=1`) as Array<{ id: string }>;
    expect(chats.map((chat) => chat.id)).toEqual([inputs.at(-1)!.chatId]);

    const cleared = await agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "project", value: "" });
    expect(cleared.configOptions.find((option) => option.id === "project")).toMatchObject({ currentValue: "" });
    await expect(agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "project", value: "missing" }))
      .rejects.toThrow("Unknown Qwen project");
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});

it("switches approval modes with /mode and short aliases", async () => {
  const backend = new MockQwenBackend();
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "lifecycle-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
    await initialize(agent);
    const { sessionId, modes } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
    expect(modes?.currentModeId).toBe("approval-required");
    for (const [alias, mode] of [["yolo", "full-access"], ["plan", "plan"], ["auto-edit", "auto-accept-edits"], ["ask", "approval-required"]]) {
      await prompt(agent, sessionId, `/mode ${alias}`);
      expect(updates.filter((u) => u.sessionUpdate === "current_mode_update").at(-1)).toMatchObject({ currentModeId: mode });
    }
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});

it("shows a resumed chat's history as one message for T3", async () => {
  const backend = new MockQwenBackend();
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "lifecycle-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
    await agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "t3-code", version: "1" },
    });
    const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
    await prompt(agent, sessionId, "/resume mock-existing-chat");
    const chunks = updates.filter((u) => u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "user_message_chunk");
    expect(chunks.some((u) => u.sessionUpdate === "user_message_chunk")).toBe(false);
    const text = chunks.map((u) => (u as { content: { text: string } }).content.text).join("");
    expect(text).toContain("**You:**\nprevious question");
    expect(text).toContain("**Qwen:**\nprevious answer");
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});
