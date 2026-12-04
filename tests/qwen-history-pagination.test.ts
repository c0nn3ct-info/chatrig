import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { BrowserQwenBackend } from "../src/qwen/browser-backend.js";
import { MockQwenBackend, parseChatHistoryResponse } from "../src/qwen/protocol.js";

const chatId = "my/chat";

beforeEach(() => {
  vi.stubEnv("QWEN_HARNESS_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "qwen-history-home-")));
});

function message(id: string, role: "user" | "assistant", parentId: string | null) {
  return { id, role, content: id, parentId };
}

function historyPage(
  messages: Record<string, ReturnType<typeof message>>,
  oldestId: string,
  newestId?: string,
  hasMoreOlder = false,
) {
  return { success: true, data: { id: chatId, chat: { history: {
    currentId: "a3",
    currentResponseIds: ["a3"],
    messages,
    pagination: { has_more_older: hasMoreOlder, oldest_id: oldestId, newest_id: newestId },
  } } } };
}

const olderMessages = {
  sibling: message("sibling", "assistant", "u2"),
  a2: message("a2", "assistant", "u2"),
  a1: message("a1", "assistant", "u1"),
  u1: message("u1", "user", null),
  u2: message("u2", "user", "a1"),
};

it("follows the browser's encoded older cursor and keeps a chronological branch", async () => {
  const boundary = "u3 & +";
  const backend = new BrowserQwenBackend();
  const transport = backend as unknown as {
    ensureQwenContextAndPage(): Promise<{ page: object }>;
    fetchJsonInPage(page: object, path: string): Promise<unknown>;
  };
  vi.spyOn(transport, "ensureQwenContextAndPage").mockResolvedValue({ page: {} });
  const fetchPage = vi.spyOn(transport, "fetchJsonInPage");
  for (const json of [
    historyPage({
      a3: message("a3", "assistant", boundary),
      [boundary]: message(boundary, "user", "a2"),
    }, boundary, "a3", true),
    historyPage(olderMessages, "u1", "a2"),
  ]) {
    fetchPage.mockResolvedValueOnce({ status: 200, json });
  }

  const latest = await backend.getChatHistory(chatId, { turns: 1 });
  expect(latest.messages.map((item) => item.id)).toEqual([boundary, "a3"]);
  expect(latest.olderCursor).toBe(boundary);
  const older = await backend.getChatHistory(chatId, { turns: 2, olderCursor: latest.olderCursor });
  expect(older.messages.map((item) => item.id)).toEqual(["u1", "a1", "u2", "a2"]);
  expect(older.currentId).toBe("a3");
  expect(older.olderCursor).toBeUndefined();

  const [latestPath, olderPath] = fetchPage.mock.calls.map(([, path]) => new URL(path, "https://chat.qwen.ai"));
  expect(latestPath.pathname).toBe("/api/v2/chats/my%2Fchat");
  expect(Object.fromEntries(latestPath.searchParams)).toEqual({ limit: "1", direction: "up" });
  expect(olderPath.pathname).toBe(latestPath.pathname);
  expect(Object.fromEntries(olderPath.searchParams)).toEqual({ limit: "2", direction: "up", cursor: boundary });
});

it("uses the previous page's parent when pagination names another branch", () => {
  const payload = historyPage(olderMessages, "u1", "sibling");
  const older = parseChatHistoryResponse(payload, chatId, { olderCursor: "u3", olderBoundaryId: "a2" });
  expect(older.messages.map((item) => item.id)).toEqual(["u1", "a1", "u2", "a2"]);
});

it("uses the cursor message's parent on an overlapping page", () => {
  const payload = historyPage({ ...olderMessages, u3: message("u3", "user", "a2") }, "u1");
  const older = parseChatHistoryResponse(payload, chatId, { olderCursor: "u3" });
  expect(older.messages.map((item) => item.id)).toEqual(["u1", "a1", "u2", "a2"]);
});

it("does not replay an unverified sibling or repeat an older cursor", () => {
  const withoutBoundary = parseChatHistoryResponse(historyPage(olderMessages, "u1", "sibling", true), chatId, {
    olderCursor: "u3",
    olderBoundaryId: "previous-branch-response",
  });
  expect(withoutBoundary.messages).toEqual([]);
  expect(withoutBoundary.olderCursor).toBeUndefined();

  const stalled = parseChatHistoryResponse(historyPage(olderMessages, "u1", "a2", true), chatId, { olderCursor: "u1" });
  expect(stalled.olderCursor).toBeUndefined();
});

it("keeps mock pages on the branch selected by the cursor", async () => {
  const backend = new MockQwenBackend();
  const model = "qwen3.7-plus";
  const mockChatId = await backend.createChat(model);
  const turn = async (content: string, parentId: string | null) => {
    const result = await backend.streamTurn({
      chatId: mockChatId, model, content, parentId, thinking: "disabled", autoSearch: false,
    }, {});
    return result.responseId ?? null;
  };
  const root = await turn("root", null);
  const previous = await turn("active branch", root);
  await turn("sibling branch", root);
  const head = await turn("latest", previous);

  const latest = await backend.getChatHistory(mockChatId, { turns: 1 });
  expect(latest.messages.at(-1)?.id).toBe(head);
  expect(latest.olderCursor).toBe(latest.messages[0].id);
  const older = await backend.getChatHistory(mockChatId, { turns: 2, olderCursor: latest.olderCursor });
  expect(older.messages.filter((item) => item.role === "assistant").map((item) => item.id)).toEqual([root, previous]);
  expect(older.olderCursor).toBeUndefined();
});
