import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { describeToolCall, executeBuiltinTool } from "../src/agent/tools.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams } from "../src/qwen/protocol.js";
import * as api from "../src/qwen/workspace-api.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qwen-account-"));
}

describe("Qwen Web account tools", () => {
  it("classifies read actions as read and changes as execute", () => {
    const cwd = makeTempDir();
    expect(describeToolCall("qwen_projects", { action: "list" }, cwd).kind).toBe("read");
    expect(describeToolCall("qwen_projects", { action: "get", project_id: "p1" }, cwd).kind).toBe("read");
    expect(describeToolCall("qwen_projects", { action: "delete", project_id: "p1" }, cwd).kind).toBe("execute");
    expect(describeToolCall("qwen_projects", { action: "add_files", project_id: "p1" }, cwd).kind).toBe("execute");
    expect(describeToolCall("qwen_chats", { action: "search", query: "x" }, cwd).kind).toBe("read");
    expect(describeToolCall("qwen_chats", { action: "delete", chat_id: "c" }, cwd).kind).toBe("execute");
    expect(describeToolCall("qwen_account", { action: "memories" }, cwd).kind).toBe("read");
    expect(describeToolCall("qwen_chats", { action: "rename", chat_id: "c1", title: "t" }, cwd).title).toBe("Qwen chats rename: c1");
  });

  it("manages a project with instruction, uploaded files and chats", async () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, "notes.md"), "# Notes\nTag PLUM-42\n");
    const backend = new MockQwenBackend();
    const run = (args: Record<string, unknown>, chatId?: string) =>
      executeBuiltinTool("qwen_projects", args, cwd, undefined, { backend, chatId });

    const created = await run({ action: "create", name: "Docs", instruction: "Answer briefly.", paths: ["notes.md"] });
    expect(created.ok).toBe(true);
    const projectId = /\[(mock-project-\d+)\]/.exec(created.output)![1];
    expect(created.output).toContain("with 1 file(s)");

    const listed = await run({ action: "list" });
    expect(listed.output).toContain(`Docs [${projectId}]`);
    expect(listed.output).toContain("Answer briefly.");

    const chatId = await backend.createChat("qwen3.7-plus");
    expect((await run({ action: "move_chats", project_id: projectId, chat_ids: ["current"] }, chatId)).ok).toBe(true);
    const detail = await run({ action: "get", project_id: projectId });
    expect(detail.output).toContain("Answer briefly.");
    expect(detail.output).toMatch(/notes\.md \[mock-file-\d+\] text\/markdown/);
    expect(detail.output).toContain(`[${chatId}]`);

    const fileId = /notes\.md \[(mock-file-\d+)\]/.exec(detail.output)![1];
    expect((await run({ action: "update", project_id: projectId, instruction: "Use bullet points." })).ok).toBe(true);
    expect((await run({ action: "remove_files", project_id: projectId, file_ids: [fileId] })).ok).toBe(true);
    const updated = await api.getProject(backend, projectId);
    expect(updated.instruction).toBe("Use bullet points.");
    expect(await api.listProjectFiles(backend, projectId)).toEqual([]);

    expect((await run({ action: "move_chats", project_id: "", chat_ids: [chatId] })).output).toContain("out of projects");
    expect(await api.listProjectChats(backend, projectId)).toEqual([]);
    expect((await run({ action: "delete", project_id: projectId })).ok).toBe(true);
    expect(await api.listProjects(backend)).toEqual([]);
  });

  it("reports missing session project and invalid ids without throwing", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const res = await executeBuiltinTool("qwen_projects", { action: "get", project_id: "current" }, cwd, undefined, { backend });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("not bound to a Qwen project");
    const bad = await executeBuiltinTool("qwen_projects", { action: "get", project_id: "../x" }, cwd, undefined, { backend });
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain("valid project_id");
  });

  it("searches, renames, pins, archives, clones and deletes chats", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const run = (args: Record<string, unknown>, chatId?: string) =>
      executeBuiltinTool("qwen_chats", args, cwd, undefined, { backend, chatId });

    expect((await run({ action: "search", query: "previous" })).output).toContain("[mock-existing-chat]");
    expect((await run({ action: "rename", chat_id: "mock-existing-chat", title: "Renamed" })).ok).toBe(true);
    expect((await run({ action: "pin", chat_id: "mock-existing-chat" })).ok).toBe(true);
    expect((await run({ action: "pin", chat_id: "mock-existing-chat" })).ok).toBe(true);
    expect((await run({ action: "pinned" })).output).toContain("Renamed [mock-existing-chat]");
    expect((await run({ action: "unpin", chat_id: "mock-existing-chat" })).ok).toBe(true);
    expect((await run({ action: "pinned" })).output).toBe("No pinned chats.");
    expect((await run({ action: "archive", chat_id: "mock-existing-chat" })).ok).toBe(true);
    expect((await run({ action: "archived" })).output).toContain("mock-existing-chat");
    expect((await run({ action: "unarchive", chat_id: "mock-existing-chat" })).ok).toBe(true);
    expect((await run({ action: "archived" })).output).toBe("No archived chats.");

    const read = await run({ action: "read", chat_id: "mock-existing-chat", limit: 1 });
    expect(read.output).toContain("showing last 1");
    expect(read.output).toContain("previous answer");

    const clone = await run({ action: "clone", chat_id: "current" }, "mock-existing-chat");
    const cloneId = /\[(mock-chat-\d+)\]/.exec(clone.output)![1];
    expect((await run({ action: "delete", chat_id: cloneId }, "mock-existing-chat")).ok).toBe(true);
    const refused = await run({ action: "delete", chat_id: "current" }, "mock-existing-chat");
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("Refusing");
  });

  it("reads memories, settings and library", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const run = (action: string) => executeBuiltinTool("qwen_account", { action }, cwd, undefined, { backend });
    expect((await run("memories")).output).toContain("Prefers TypeScript.");
    expect((await run("settings")).output).toContain("enable_memory");
    expect((await run("library")).output).toBe("The library page is empty.");
  });
});

describe("agent permissions for account tools", () => {
  it("runs read actions without approval and asks before changes", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const answers = [
      '<local_tool_call>\n{"name":"qwen_projects","arguments":{"action":"list"}}\n</local_tool_call>',
      '<local_tool_call>\n{"name":"qwen_projects","arguments":{"action":"create","name":"New"}}\n</local_tool_call>',
      "done",
    ];
    let step = 0;
    backend.streamTurn = async (params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks) => {
      const answer = answers[step++];
      callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: `r${step}` });
      return { chatId: params.chatId, responseId: `r${step}`, thought: "", answer };
    };
    const asked: string[] = [];
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "approval-required" });
    const res = await session.runTurn("make a project", {
      requestPermission: async (event) => {
        asked.push(`${event.name}:${String(event.rawInput.action)}`);
        return "reject_once";
      },
    });
    expect(res.stopReason).toBe("end_turn");
    expect(asked).toEqual(["qwen_projects:create"]);
    expect(await api.listProjects(backend)).toEqual([]);
  });
});
