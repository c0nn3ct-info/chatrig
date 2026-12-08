import { expect, it } from "vitest";
import { claudeChatId } from "../src/claude/api.js";
import { pasteChunks } from "../src/claude/backend.js";
import { claudeLimitReached, parseClaudeUsage } from "../src/claude/limits.js";
import { ClaudeReplyStream } from "../src/claude/stream.js";
import { inService, isHeadlessMode, serviceOfChat, serviceOfModel } from "../src/config.js";

it("routes Claude models and chat references without colliding with Qwen UUIDs", () => {
  const uuid = "f38b76b0-4e63-4cc8-9afa-c10db78c5652";
  expect(serviceOfModel("claude-sonnet-5-5")).toBe("claude");
  expect(serviceOfChat(uuid)).toBe("qwen");
  expect(serviceOfChat(claudeChatId(uuid))).toBe("claude");
  expect(serviceOfChat(`https://claude.ai/chat/${uuid}`)).toBe("claude");
  expect(serviceOfChat(`claude-new_${uuid}`)).toBe("claude");
  expect(serviceOfChat(`chatgpt-new-${uuid}`)).toBe("chatgpt");
});

it("keeps tool blocks, Markdown, line breaks and emoji intact when splitting prompts", () => {
  const prompt = "12345\n```ts\n**hello** 💡\n```\n<local_tools>";
  const chunks = pasteChunks(prompt, 5);
  expect(chunks.join("")).toBe(prompt);
  expect(chunks.every((chunk) => chunk.length <= 5 && !/[\ud800-\udbff]$/.test(chunk))).toBe(true);
});

it("decodes fragmented CRLF SSE frames and character data", () => {
  const stream = new ClaudeReplyStream();
  const events = [
    { type: "message_start", message: { uuid: "reply", parent_uuid: "input", model: "claude-sonnet-5-5" } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "Сверяю" } },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Готово 💡" } },
    { type: "message_stop" },
  ].map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");
  for (let i = 0; i < events.length; i++) stream.push(events[i]);
  expect(stream.reply()).toMatchObject({
    inputMessageId: "input",
    responseId: "reply",
    text: "Готово 💡",
    thinkingText: "Сверяю",
    done: true,
  });
});

it("only blocks the relevant model when its Claude usage window is full", () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  const limits = parseClaudeUsage({
    five_hour: { utilization: 42 },
    seven_day_opus: { utilization: 100, resets_at: "2026-12-09T00:00:00Z" },
  }, { now });
  expect(claudeLimitReached(limits, "claude-opus-5-5", now)).toBeTruthy();
  expect(claudeLimitReached(limits, "claude-sonnet-5-5", now)).toBeUndefined();
});

it("captures Claude web citations and thinking summaries from streamed deltas", () => {
  const stream = new ClaudeReplyStream();
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_summary_delta", summary: { text: "Found the source" } } },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "See the release." } },
    {
      type: "content_block_delta", index: 1,
      delta: { type: "citation_start_delta", citation: { uuid: "source", url: "https://example.com/release", title: "Release" } },
    },
    { type: "content_block_delta", index: 1, delta: { type: "citation_end_delta", citation_uuid: "source" } },
  ];
  stream.push(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  expect(stream.reply()).toMatchObject({
    thoughts: ["Found the source"],
    citations: [{ url: "https://example.com/release", title: "Release" }],
  });
});

it("runs Claude's Chrome without a window unless asked for one", () => {
  const saved = process.env.CHATRIG_HEADLESS;
  try {
    delete process.env.CHATRIG_HEADLESS;
    expect(inService("claude", () => isHeadlessMode())).toBe(true);
    expect(inService("qwen", () => isHeadlessMode())).toBe(false);
    process.env.CHATRIG_HEADLESS = "0";
    expect(inService("claude", () => isHeadlessMode())).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.CHATRIG_HEADLESS;
    else process.env.CHATRIG_HEADLESS = saved;
  }
});
