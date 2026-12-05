import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { AgentSession } from "../src/agent/session.js";
import { SessionStore } from "../src/acp/session-store.js";
import {
  deletedT3Sessions,
  drainPendingDeletions,
  queueChatDeletions,
  readPendingDeletions,
} from "../src/agent/chat-cleanup.js";
import { cleanupDeletedChats } from "../src/qwen/quota-server.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";
import { QwenApiError } from "../src/errors.js";

let home: string;
const previousHome = process.env.QWEN_HARNESS_HOME;
const previousDb = process.env.QWEN_WEB_T3_STATE_DB;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-cleanup-"));
  process.env.QWEN_HARNESS_HOME = home;
  process.env.QWEN_WEB_T3_STATE_DB = path.join(home, "t3-state.sqlite");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.QWEN_HARNESS_HOME;
  else process.env.QWEN_HARNESS_HOME = previousHome;
  if (previousDb === undefined) delete process.env.QWEN_WEB_T3_STATE_DB;
  else process.env.QWEN_WEB_T3_STATE_DB = previousDb;
});

/** The two T3 Code tables the cleanup reads, with one row per thread. */
function writeT3State(file: string, threads: Array<{ thread: string; nativeId: string; deleted: boolean }>) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL);
           CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT NOT NULL);`);
  for (const [i, t] of threads.entries()) {
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, '{}')").run(t.thread, t.deleted ? "2026-12-05T07:25:09.089Z" : null);
    db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)")
      .run(`pt-${i}`, t.thread, JSON.stringify({ nativeThreadRef: { driver: "acpRegistry", nativeId: t.nativeId } }));
  }
  db.close();
}

/** Chats that exist in the mock account. */
function chatIds(backend: MockQwenBackend): string[] {
  return [...(backend as unknown as { chats: Map<string, unknown> }).chats.keys()];
}

function initialize(client: acp.ClientContext) {
  return client.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "cleanup-test", version: "1" },
  });
}

function prompt(client: acp.ClientContext, sessionId: string, text: string) {
  return client.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
}

it("/clear deletes the chats the session created and keeps an attached chat", async () => {
  const backend = new MockQwenBackend();
  const replies: string[] = [];
  const client = acp.client({ name: "cleanup-test" }).onNotification(acp.methods.client.session.update, async ({ params }) => {
    if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") replies.push(params.update.content.text);
  });
  await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
    const init = await initialize(agent);
    expect(init.agentCapabilities?.sessionCapabilities).toMatchObject({ delete: {} });
    const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
    await prompt(agent, sessionId, "first conversation");
    const created = chatIds(backend).filter((id) => id !== "mock-existing-chat");
    expect(created).toHaveLength(1);

    await prompt(agent, sessionId, "/new");
    await prompt(agent, sessionId, "second conversation");
    await prompt(agent, sessionId, "/resume mock-existing-chat");
    await prompt(agent, sessionId, "/clear");

    expect(chatIds(backend)).toEqual(["mock-existing-chat"]);
    expect(replies.at(-1)).toContain("Deleted 2 web chats");
    expect(replies.at(-1)).toContain("mock-existing-chat was not created here and is kept");
  });
});

it("session/delete removes the session with its own chats, and deletes a listed web chat", async () => {
  const backend = new MockQwenBackend();
  const store = new SessionStore(path.join(home, "sessions"));
  await acp.client({ name: "cleanup-test" }).connectWith(createAcpAgentApp({ backend, store }), async (agent) => {
    await initialize(agent);
    const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
    await prompt(agent, sessionId, "make a chat");
    await agent.request(acp.methods.agent.session.close, { sessionId });
    expect(store.read(sessionId)?.state.ownedChatIds).toHaveLength(1);

    await agent.request(acp.methods.agent.session.delete, { sessionId });
    expect(store.read(sessionId)).toBeUndefined();
    expect(chatIds(backend)).toEqual(["mock-existing-chat"]);

    await agent.request(acp.methods.agent.session.delete, { sessionId: "mock-existing-chat" });
    expect(chatIds(backend).length).toBe(0);
  });
});

it("finds sessions whose T3 thread was deleted, unless another thread still uses them", async () => {
  const db = process.env.QWEN_WEB_T3_STATE_DB!;
  writeT3State(db, [
    { thread: "t1", nativeId: "qwen_gone", deleted: true },
    { thread: "t2", nativeId: "qwen_live", deleted: false },
    { thread: "t3", nativeId: "qwen_shared", deleted: true },
    { thread: "t4", nativeId: "qwen_shared", deleted: false },
  ]);
  expect([...await deletedT3Sessions(["qwen_gone", "qwen_live", "qwen_shared", "qwen_other"], db)]).toEqual(["qwen_gone"]);
  expect((await deletedT3Sessions(["qwen_gone"], path.join(home, "missing.sqlite"))).size).toBe(0);
  fs.writeFileSync(path.join(home, "other.sqlite"), "not a database");
  expect((await deletedT3Sessions(["qwen_gone"], path.join(home, "other.sqlite"))).size).toBe(0);
});

it("the daemon deletes chats of deleted T3 threads only through a running browser", async () => {
  const backend = new MockQwenBackend();
  const own = await backend.createChat("qwen3.7-plus");
  const store = new SessionStore(path.join(home, "sessions"));
  const state = (ownedChatIds: string[]) => {
    const session = new AgentSession({ cwd: home, backend, model: "qwen3.7-plus" });
    session.ownedChatIds = ownedChatIds;
    return session.snapshot();
  };
  store.save("qwen_gone", home, state([own]));
  store.save("qwen_live", home, state(["mock-existing-chat"]));
  writeT3State(process.env.QWEN_WEB_T3_STATE_DB!, [
    { thread: "t1", nativeId: "qwen_gone", deleted: true },
    { thread: "t2", nativeId: "qwen_live", deleted: false },
  ]);

  // Chrome is not running: the chat waits in the queue and Chrome is not started.
  expect(await cleanupDeletedChats({ stores: [store], backend: async () => undefined })).toEqual({ removedSessions: 1, pending: 1 });
  expect(store.read("qwen_gone")).toBeUndefined();
  expect(chatIds(backend).includes(own)).toBe(true);

  expect(await cleanupDeletedChats({ stores: [store], backend: async () => backend })).toEqual({ removedSessions: 0, pending: 0 });
  expect(chatIds(backend).includes(own)).toBe(false);
  expect(chatIds(backend).includes("mock-existing-chat")).toBe(true);
  expect(store.read("qwen_live")).toBeDefined();
});

it("gives up on a chat that keeps failing to delete", async () => {
  const backend = new MockQwenBackend();
  backend.apiRequest = async () => { throw new QwenApiError("Qwen Web DELETE failed: 500"); };
  queueChatDeletions(["stuck"]);
  let left = 1;
  for (let i = 0; i < 10; i++) left = await drainPendingDeletions(backend);
  expect(left).toBe(0);
  expect(readPendingDeletions()).toEqual([]);

  // A chat that is already gone counts as deleted.
  backend.apiRequest = async () => { throw new QwenApiError("Qwen Web DELETE /api/v2/chats/x failed: not found"); };
  queueChatDeletions(["gone"]);
  expect(await drainPendingDeletions(backend)).toBe(0);
});

it("session/close of a deleted T3 thread deletes the session's chats", async () => {
  const backend = new MockQwenBackend();
  const store = new SessionStore(path.join(home, "sessions"));
  const app = createAcpAgentApp({ backend, store, cleanupDeletedT3Threads: true });
  await acp.client({ name: "cleanup-test" }).connectWith(app, async (agent) => {
    await initialize(agent);
    const kept = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
    const gone = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
    await prompt(agent, kept.sessionId, "kept thread");
    await prompt(agent, gone.sessionId, "deleted thread");
    const keptChat = store.read(kept.sessionId)!.state.chatId!;
    writeT3State(process.env.QWEN_WEB_T3_STATE_DB!, [
      { thread: "a", nativeId: kept.sessionId, deleted: false },
      { thread: "b", nativeId: gone.sessionId, deleted: true },
    ]);
    await agent.request(acp.methods.agent.session.close, { sessionId: kept.sessionId });
    await agent.request(acp.methods.agent.session.close, { sessionId: gone.sessionId });
    expect(chatIds(backend).sort()).toEqual([keptChat, "mock-existing-chat"].sort());
    expect(store.read(kept.sessionId)).toBeDefined();
    expect(store.read(gone.sessionId)).toBeUndefined();
  });
});
