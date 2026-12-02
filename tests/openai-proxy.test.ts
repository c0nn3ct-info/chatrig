import { afterEach, describe, expect, it } from "vitest";
import { OpenAiProxyServer } from "../src/openai/server.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";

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
});
