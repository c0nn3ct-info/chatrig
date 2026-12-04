import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";
import * as api from "../src/qwen/workspace-api.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qwen-project-"));
}

describe("session project binding", () => {
  it("creates new chats inside the session project and restarts the chat on project change", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const projectId = await api.createProject(backend, { name: "P1" });
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", projectId });

    const first = await session.runTurn("hello");
    expect((await api.listProjectChats(backend, projectId)).map((chat) => chat.id)).toEqual([first.chatId]);
    expect(session.snapshot().projectId).toBe(projectId);

    session.setProject("");
    expect(session.chatId).toBeUndefined();
    const second = await session.runTurn("again");
    expect(second.chatId).not.toBe(first.chatId);
    const chats = await backend.listChats();
    expect(chats.find((chat) => chat.id === second.chatId)).toBeTruthy();
    expect(await api.listProjectChats(backend, projectId)).toHaveLength(1);
    const lastUser = (await backend.getChatHistory(second.chatId!)).messages.find((m) => m.role === "user")!;
    expect(lastUser.content).toContain("# Previous Conversation Context");
  });

  it("ask_qwen runs a sub-chat in the session project", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const projectId = await api.createProject(backend, { name: "KB" });
    const res = await executeBuiltinTool("ask_qwen", { prompt: "What is in the KB?", project_id: "current" }, cwd, undefined, {
      backend, model: "qwen3.7-plus", projectId,
    });
    expect(res.ok).toBe(true);
    expect(await api.listProjectChats(backend, projectId)).toHaveLength(1);
  });
});
