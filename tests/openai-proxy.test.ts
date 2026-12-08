import { afterEach, describe, expect, it } from "vitest";
import { OpenAiProxyServer } from "../src/openai/server.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams, type QwenTurnResult } from "../src/qwen/protocol.js";

const servers: OpenAiProxyServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.stop();
  }
});

describe("OpenAiProxyServer", () => {
  it("serves /v1/models and streaming/non-streaming /v1/chat/completions with tool conversion", async () => {
    const backend = new MockQwenBackend();
    const server = new OpenAiProxyServer({ backend, port: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();

    const modelsRes = await fetch(`${baseUrl}/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      object: string;
      data: Array<{ id: string }>;
    };
    expect(modelsJson.object).toBe("list");
    expect(modelsJson.data.some((m) => m.id === "qwen3.7-plus")).toBe(true);

    // Non-streaming tool call conversion
    const nonStreamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen4-max",
        stream: false,
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "Get weather",
              parameters: { type: "object", properties: { city: { type: "string" } } },
            },
          },
        ],
        messages: [{ role: "user", content: "[OPENAI_TOOL_CALL]" }],
      }),
    });
    expect(nonStreamRes.status).toBe(200);
    const compJson = (await nonStreamRes.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          tool_calls?: Array<{ function: { name: string; arguments: string } }>;
        };
      }>;
    };
    expect(compJson.choices[0].finish_reason).toBe("tool_calls");
    expect(compJson.choices[0].message.tool_calls?.[0].function.name).toBe("get_weather");
    expect(compJson.choices[0].message.tool_calls?.[0].function.arguments).toContain("Lisbon");

    // Streaming response
    const streamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen3.7-plus",
        stream: true,
        messages: [{ role: "user", content: "hello proxy" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const sse = await streamRes.text();
    expect(sse).toContain("chat.completion.chunk");
    expect(sse).toContain("hello proxy");
    expect(sse).toContain("data: [DONE]");
  });
  it("sends each request to a temporary chat, and says when it offers the client's tools", async () => {
    const sent: QwenStreamTurnParams[] = [];
    const backend = new (class extends MockQwenBackend {
      async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
        sent.push(params);
        return super.streamTurn(params, callbacks, signal);
      }
    })();
    const server = new OpenAiProxyServer({ backend, port: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();
    const tool = { type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } };
    for (const body of [
      { model: "qwen3.7-plus", messages: [{ role: "user", content: "hi" }] },
      { model: "qwen3.7-plus", stream: true, tools: [tool], messages: [{ role: "user", content: "weather?" }] },
    ]) {
      const res = await fetch(`${baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      await res.text();
    }
    expect(sent.map((p) => [p.temporary, p.clientTools])).toEqual([[true, false], [true, true]]);
    // The client's functions come before the service's own search and widgets.
    expect(sent[1].content).toMatch(/call it instead of answering from your own built-in tools/);
  });
  it("uploads a request's images to the turn and deletes Qwen Web's chat afterwards unless told to keep it", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const run = async (keepChats: boolean) => {
      const sent: QwenStreamTurnParams[] = [];
      const deleted: string[] = [];
      const backend = new (class extends MockQwenBackend {
        async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
          sent.push(params);
          return super.streamTurn(params, callbacks, signal);
        }
        async deleteChat(chatId: string): Promise<void> {
          deleted.push(chatId);
        }
      })();
      // A browser backend of Qwen Web, which has no temporary chats.
      (backend as unknown as { kind: string }).kind = "browser";
      const server = new OpenAiProxyServer({ backend, port: 0, keepChats });
      servers.push(server);
      const { baseUrl } = await server.start();
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "qwen3.7-plus",
          messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] }],
        }),
      });
      expect(res.status).toBe(200);
      await res.json();
      await new Promise((r) => setTimeout(r, 20));
      return { sent, deleted };
    };
    const { sent, deleted } = await run(false);
    expect(sent[0].files?.map((f) => [f.type, f.file_type, f.name])).toEqual([["image", "image/png", "image-1.png"]]);
    expect(sent[0].content).toContain("What is this?\n[attached image]");
    expect(deleted).toEqual([sent[0].chatId]);
    expect((await run(true)).deleted).toEqual([]);
  });

  it("refuses an image it cannot read", async () => {
    const server = new OpenAiProxyServer({ backend: new MockQwenBackend(), port: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen3.7-plus", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:text/plain;base64,aGk=" } }] }] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/not an image/);
  });
});
