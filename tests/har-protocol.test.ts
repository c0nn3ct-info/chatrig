import { describe, expect, it } from "vitest";
import { extractToolCalls } from "../src/agent/tool-parser.js";
import {
  buildCompletionRequest,
  buildNewChatRequest,
  formatQwenTimezoneHeader,
  parseChatsResponse,
  parseModelsResponse,
  QwenSseAccumulator,
} from "../src/qwen/protocol.js";

// Fixtures derived from ~/Downloads/chat.qwen.ai.har (captured 2026-12-03, client 0.3.55).
// Entry: POST /api/v2/chat/completions?chat_id=00000000-… (t2i image generation).
const HAR_T2I_COMPLETION_BODY = {
  stream: true,
  version: "2.1",
  incremental_output: true,
  chatId: "00000000-0000-4000-8000-000000000003",
  parentId: "",
  chat_id: "00000000-0000-4000-8000-000000000003",
  chat_mode: "normal",
  model: "qwen3.7-plus",
  parent_id: null,
  messages: [
    {
      id: null,
      fid: "00000000-0000-4000-8000-000000000004",
      parentId: null,
      childrenIds: ["00000000-0000-4000-8000-000000000005"],
      role: "user",
      content: "diagram of a recursive autonomous agent built on a web harness",
      user_action: "chat",
      files: [],
      timestamp: 1796303997,
      models: ["qwen3.7-plus"],
      model: "",
      chat_type: "t2i",
      feature_config: {
        thinking_enabled: false,
        output_schema: "phase",
        research_mode: "normal",
        auto_thinking: false,
        thinking_mode: "Fast",
        auto_search: true,
      },
      extra: { meta: { subChatType: "t2i", size: "3:4", model: "qwen-image-3.0-pro" } },
      sub_chat_type: "t2i",
      parent_id: null,
    },
  ],
  timestamp: 1796304003,
  size: "3:4",
};

// Entry: GET /api/v2/chats/?page=1&exclude_project=true (trimmed to two items).
const HAR_CHATS_LIST_RESPONSE = {
  success: true,
  request_id: "00000000-0000-4000-8000-000000000006",
  data: [
    {
      id: "00000000-0000-4000-8000-000000000003",
      title: "New chat",
      updated_at: 1796304000,
      created_at: 1796304000,
      chat_type: "t2i",
      project_id: null,
      pinned: false,
      content: null,
      highlight_indexes: null,
      message_id: null,
    },
    {
      id: "00000000-0000-4000-8000-000000000007",
      title: "Read note.txt",
      updated_at: 1796302180,
      created_at: 1796302173,
      chat_type: "t2t",
      project_id: null,
      pinned: false,
      content: null,
      highlight_indexes: null,
      message_id: null,
    },
  ],
};

describe("chat.qwen.ai protocol fidelity (HAR-derived fixtures)", () => {
  it("keeps a Web Search turn open after a narration segment finishes", () => {
    const acc = new QwenSseAccumulator("chat-with-search");
    acc.waitForStreamEnd = true;
    const line = (phase: string, content: string) => `data: ${JSON.stringify({
      choices: [{ delta: { phase, status: "finished", content } }],
    })}`;
    acc.feedLine(line("answer", "I'll search."));
    expect(acc.done).toBe(false);
    acc.feedLine(line("web_search", ""));
    acc.feedLine(line("answer", "Here are the results."));
    expect(acc.done).toBe(false);
    acc.feedLine("data: [DONE]");
    expect(acc.done).toBe(true);
    expect(acc.result().answer).toContain("Here are the results.");
  });

  it("reconstructs the t2i image-generation completion request exactly", () => {
    const built = buildCompletionRequest({
      chatId: "00000000-0000-4000-8000-000000000003",
      parentId: null,
      model: "qwen3.7-plus",
      content: "diagram of a recursive autonomous agent built on a web harness",
      chatType: "t2i",
      imageModel: "qwen-image-3.0-pro",
      imageSize: "3:4",
      nowMs: 1796304003000,
      fid: "00000000-0000-4000-8000-000000000004",
      childId: "00000000-0000-4000-8000-000000000005",
    });

    const harMsg = HAR_T2I_COMPLETION_BODY.messages[0];
    const builtMsg = built.messages[0];
    // The web UI stamps the message when it was typed (a few seconds before send);
    // the harness uses one timestamp for both — compare everything else.
    expect({ ...builtMsg, timestamp: harMsg.timestamp }).toEqual(harMsg);
    expect({ ...built, messages: undefined }).toEqual({
      ...HAR_T2I_COMPLETION_BODY,
      messages: undefined,
    });
  });

  it("builds t2t new-chat and completion requests with the classic shape", () => {
    const newChat = buildNewChatRequest("qwen3.7-plus", 1796242965723);
    expect(newChat).toEqual({
      chatId: "",
      models: ["qwen3.7-plus"],
      project_id: "",
      timestamp: 1796242965723,
      chat_type: "t2t",
      chat_mode: "normal",
    });
    expect(buildNewChatRequest("qwen3.7-plus", 1796242965723, "t2i").chat_type).toBe("t2i");

    const req = buildCompletionRequest({
      chatId: "chat-1",
      parentId: "resp-1",
      model: "qwen4-max",
      content: "next turn",
      thinking: "disabled",
      autoSearch: false,
      nowMs: 1_700_000_000_500,
    });
    expect(req.parentId).toBe("resp-1");
    expect(req.parent_id).toBe("resp-1");
    expect(req.messages[0].parentId).toBe("resp-1");
    expect(req.messages[0].parent_id).toBe("resp-1");
    expect(req.timestamp).toBe(1_700_000_000);
    expect(req.messages[0].feature_config.thinking_enabled).toBe(false);
    expect(req.messages[0].feature_config.thinking_mode).toBe("Fast");
    expect(req.messages[0].chat_type).toBe("t2t");
    expect(req.size).toBeUndefined();
  });

  it("parses the HAR chats list response into summaries", () => {
    const chats = parseChatsResponse(HAR_CHATS_LIST_RESPONSE);
    expect(chats).toHaveLength(2);
    expect(chats[0]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000003",
      title: "New chat",
      chatType: "t2i",
      updatedAt: 1796304000,
    });
    expect(chats[1].chatType).toBe("t2t");
  });

  it("reconstructs a t2t SSE stream cleanly (thinking_summary dedup, answer, usage)", () => {
    const sseLines = [
      'data: {"response.created":{"chat_id":"00000000-0000-4000-8000-000000000001","parent_id":null,"response_id":"00000000-0000-4000-8000-000000000002"}}',
      'data: {"choices":[{"delta":{"role":"assistant","phase":"thinking_summary","status":"typing","content":"","extra":{"summary_title":{"content":["Acknowledge and respond to the user\'s greeting"]},"summary_thought":{"content":["I recognize the input as a simple salutation."]}}}}],"response_id":"00000000-0000-4000-8000-000000000002"}',
      'data: {"choices":[{"delta":{"role":"assistant","phase":"thinking_summary","status":"finished","content":"","extra":{"summary_title":{"content":["Acknowledge and respond to the user\'s greeting"]},"summary_thought":{"content":["I recognize the input as a simple salutation."]}}}}],"response_id":"00000000-0000-4000-8000-000000000002"}',
      'data: {"choices":[{"delta":{"role":"assistant","phase":"answer","status":"typing","content":"Hello! How can I help you today?"}}],"response_id":"00000000-0000-4000-8000-000000000002"}',
      'data: {"choices":[{"delta":{"role":"assistant","phase":"answer","status":"finished","content":""}}],"response_id":"00000000-0000-4000-8000-000000000002","usage":{"input_tokens":1300,"output_tokens":51,"total_tokens":1351}}',
      "data: [DONE]",
    ];

    const thoughts: string[] = [];
    const answers: string[] = [];
    const acc = new QwenSseAccumulator("00000000-0000-4000-8000-000000000001");
    for (const line of sseLines) {
      acc.feedLine(line, {
        onThoughtDelta: (d) => thoughts.push(d),
        onTextDelta: (d) => answers.push(d),
      });
    }

    const res = acc.result();
    expect(res.chatId).toBe("00000000-0000-4000-8000-000000000001");
    expect(res.responseId).toBe("00000000-0000-4000-8000-000000000002");
    expect(res.answer).toBe("Hello! How can I help you today?");
    expect(answers.join("")).toBe("Hello! How can I help you today?");

    const titleMatches = res.thought.match(/Acknowledge and respond to the user's greeting/g) ?? [];
    expect(titleMatches).toHaveLength(1);
    const thoughtMatches =
      res.thought.match(/I recognize the input as a simple salutation\./g) ?? [];
    expect(thoughtMatches).toHaveLength(1);
    expect(res.usage?.total_tokens).toBe(1351);
    expect(res.images).toBeUndefined();
  });

  it("keeps only the first candidate when the server streams two responses", () => {
    const lines = [
      'data: {"response.created":{"chat_id":"c1","parent_id":"p1","response_id":"r-a","response_index":"0"}}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"80916","phase":"answer","status":"typing"}}],"response_id":"r-a"}',
      'data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}}],"response_id":"r-a"}',
      'data: {"response.created":{"chat_id":"c1","parent_id":"p1","response_id":"r-b","response_index":"1"}}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"80916","phase":"answer","status":"typing"}}],"response_id":"r-b"}',
      'data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}}],"response_id":"r-b"}',
      "data: [DONE]",
    ];
    const acc = new QwenSseAccumulator("c1");
    const visible: string[] = [];
    const created: string[] = [];
    for (const line of lines) {
      acc.feedLine(line, {
        onTextDelta: (d) => visible.push(d),
        onResponseCreated: (info) => created.push(info.responseId),
      });
    }
    const res = acc.result();
    expect(res.answer).toBe("80916");
    expect(visible.join("")).toBe("80916");
    expect(res.responseId).toBe("r-a");
    expect(created).toEqual(["r-a"]);
  });

  it("parses multiple /api/models envelopes and keeps image-only models", () => {
    const variantA = parseModelsResponse({
      data: {
        data: [
          {
            id: "qwen3.8-max",
            name: "Qwen3.8-Max",
            context_window: 1000000,
            capabilities: { vision: true, thinking: true, search: true },
            chat_type: "t2t",
          },
          {
            id: "wan-t2i",
            name: "Image Gen Only",
            chat_type: "t2i",
          },
        ],
      },
    });
    expect(variantA).toHaveLength(2);
    expect(variantA[0].id).toBe("qwen3.8-max");
    expect(variantA[0].contextWindow).toBe(1000000);
    expect(variantA[1].id).toBe("wan-t2i");
    expect(variantA[1].chatTypes).toEqual(["t2i"]);

    const variantB = parseModelsResponse({
      object: "list",
      data: [
        { id: "qwen4-max", name: "Qwen4-Max" },
        { id: "qwen3.8-flash", name: "Qwen3.8-Flash", info: { is_active: false } },
      ],
    });
    expect(variantB).toHaveLength(1);
    expect(variantB[0].id).toBe("qwen4-max");
  });

  it("strips parenthetical timezone names in formatQwenTimezoneHeader", () => {
    const fakeDate = {
      toString: () => "Thu Dec 03 2026 12:08:34 GMT+0100 (Central European Standard Time)",
    } as unknown as Date;
    expect(formatQwenTimezoneHeader(fakeDate)).toBe("Thu Dec 03 2026 12:08:34 GMT+0100");
  });

  it("accumulates streaming delta.function_call chunks (including wrapped arguments) without leaking to onTextDelta", () => {
    const lines = [
      'data: {"response.created":{"chat_id":"c1","parent_id":"p1","response_id":"r1"}}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"typing","function_call":{"name":"list_dir","arguments":""}}}],"response_id":"r1"}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"typing","function_call":{"name":"list_dir","arguments":"{\\"arguments\\": "}}}],"response_id":"r1"}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"typing","function_call":{"name":"list_dir","arguments":"{\\"path\\": \\"src\\"}}"}}}],"response_id":"r1"}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"typing","function_call":{"name":"list_dir","arguments":""}}}],"response_id":"r1"}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"typing","function_call":{"name":"list_dir","arguments":"{\\"path\\": \\"tests\\"}"}}}],"response_id":"r1"}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"r1"}',
    ];

    const streamedText: string[] = [];
    const acc = new QwenSseAccumulator("c1");
    for (const line of lines) {
      acc.feedLine(line, { onTextDelta: (d) => streamedText.push(d) });
    }

    const res = acc.result();
    expect(streamedText.join("")).toBe("");
    expect(res.functionCalls).toHaveLength(2);

    const parsedCalls = extractToolCalls(res.answer);
    expect(parsedCalls).toHaveLength(2);
    expect(parsedCalls[0]).toMatchObject({
      ok: true,
      name: "list_dir",
      arguments: { path: "src" },
    });
    expect(parsedCalls[1]).toMatchObject({
      ok: true,
      name: "list_dir",
      arguments: { path: "tests" },
    });
  });
});
