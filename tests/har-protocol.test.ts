import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { extractToolCalls } from "../src/agent/tool-parser.js";
import {
  buildCompletionRequest,
  buildNewChatRequest,
  formatQwenTimezoneHeader,
  parseModelsResponse,
  QwenSseAccumulator,
} from "../src/qwen/protocol.js";

const HAR_PATH = "~/Downloads/chat.qwen.ai.har";

describe("chat.qwen.ai HAR protocol fidelity", () => {
  it("parses Entry 4 & Entry 7 from HAR and reconstructs SSE stream cleanly", () => {
    const raw = fs.readFileSync(HAR_PATH, "utf8");
    const har = JSON.parse(raw) as {
      log: {
        entries: Array<{
          request: { url: string; method: string; postData?: { text: string } };
          response: { content: { text: string } };
        }>;
      };
    };

    const newChatEntry = har.log.entries[4];
    expect(newChatEntry.request.url).toContain("/api/v2/chats/new");
    const harNewChatBody = JSON.parse(newChatEntry.request.postData!.text) as Record<
      string,
      unknown
    >;
    const builtNewChat = buildNewChatRequest("qwen3.7-plus", 1796242965723);
    expect(builtNewChat).toEqual(harNewChatBody);

    const completionEntry = har.log.entries[7];
    expect(completionEntry.request.url).toContain(
      "/api/v2/chat/completions?chat_id=00000000-0000-4000-8000-000000000001",
    );
    const harCompBody = JSON.parse(completionEntry.request.postData!.text) as Record<
      string,
      unknown
    >;
    const builtComp = buildCompletionRequest({
      chatId: "00000000-0000-4000-8000-000000000001",
      parentId: null,
      model: "qwen3.7-plus",
      content: "hi\n",
      thinking: "enabled",
      autoSearch: true,
      nowMs: 1796242969000,
      fid: "00000000-0000-4000-8000-000000000008",
      childId: "00000000-0000-4000-8000-000000000009",
    });

    expect(builtComp.chatId).toBe(harCompBody.chatId);
    expect(builtComp.chat_id).toBe(harCompBody.chat_id);
    expect(builtComp.parentId).toBe(harCompBody.parentId);
    expect(builtComp.parent_id).toBe(harCompBody.parent_id);
    expect(builtComp.timestamp).toBe(harCompBody.timestamp);
    expect(builtComp.messages[0].feature_config).toEqual(
      (harCompBody.messages as Array<Record<string, unknown>>)[0].feature_config,
    );

    const sseText = completionEntry.response.content.text;
    const thoughts: string[] = [];
    const answers: string[] = [];
    const acc = new QwenSseAccumulator("00000000-0000-4000-8000-000000000001");

    for (const line of sseText.split(/\r?\n/)) {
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

    // thinking_summary appeared twice in HAR SSE, must be deduplicated to 1 occurrence
    const titleMatches = res.thought.match(/Acknowledge and respond to the user's greeting/g) ?? [];
    expect(titleMatches).toHaveLength(1);
    const thoughtMatches =
      res.thought.match(/I recognize the input as a simple salutation\./g) ?? [];
    expect(thoughtMatches).toHaveLength(1);
    expect(res.usage?.total_tokens).toBe(1351);
  });

  it("chains parentId properly on subsequent turns", () => {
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
  });

  it("parses multiple /api/models envelopes and filters non-text models", () => {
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
    expect(variantA).toHaveLength(1);
    expect(variantA[0].id).toBe("qwen3.8-max");
    expect(variantA[0].contextWindow).toBe(1000000);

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
