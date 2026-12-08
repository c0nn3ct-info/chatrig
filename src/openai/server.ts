import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extractToolCalls, ToolStreamFilter } from "../agent/tool-parser.js";
import { getDefaultModelId, serviceOfModel, SERVICES, type HarnessProvider, type ThinkingSetting } from "../config.js";
import { AuthRequiredError, VerificationRequiredError } from "../errors.js";
import type { QwenBackend } from "../qwen/protocol.js";

export interface OpenAiServerOptions {
  /** The backend of the default model's service. */
  backend: QwenBackend;
  /** The backend of a service, for a request whose model is another service's; undefined when it cannot be reached. */
  backendFor?: (service: HarnessProvider) => QwenBackend | undefined;
  host?: string;
  port?: number;
  defaultModel?: string;
}

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAiMessage {
  role: string;
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if (obj.type === "text" && typeof obj.text === "string") return obj.text;
          if (typeof obj.content === "string") return obj.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function flattenOpenAiMessages(
  messages: OpenAiMessage[],
  tools?: unknown[],
): string {
  const parts: string[] = [];

  if (Array.isArray(tools) && tools.length > 0) {
    const normalizedTools = tools.map((t) => {
      if (t && typeof t === "object" && "function" in (t as Record<string, unknown>)) {
        return (t as Record<string, unknown>).function;
      }
      return t;
    });
    parts.push(
      [
        "# Local Client Tools",
        "You may call one or more client functions to assist with the user query.",
        "IMPORTANT: Do NOT invoke native server function calls or `<tool_call>` tags — emit raw `<local_tool_call>` XML tags (not wrapped in markdown fences) and stop to wait for `<local_tool_response>`:",
        "<local_tool_call>",
        '{"name": "<function-name>", "arguments": {<args-json-object>}}',
        "</local_tool_call>",
        "<local_tools>",
        ...normalizedTools.map((t) => JSON.stringify(t)),
        "</local_tools>",
      ].join("\n"),
    );
  }

  for (const msg of messages) {
    const role = msg.role.toLowerCase();
    const text = extractMessageText(msg.content);

    if (role === "system" || role === "developer") {
      if (text) parts.push(`[SYSTEM]\n${text}`);
      continue;
    }

    if (role === "tool") {
      parts.push(
        `<local_tool_response>\n${JSON.stringify({
          tool_call_id: msg.tool_call_id,
          name: msg.name,
          output: text,
        })}\n</local_tool_response>`,
      );
      continue;
    }

    if (role === "assistant") {
      const blocks: string[] = [];
      if (text) blocks.push(text);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const name = tc.function?.name ?? "";
          let argsObj: unknown = {};
          try {
            argsObj = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            argsObj = tc.function?.arguments ?? {};
          }
          blocks.push(
            `<local_tool_call>\n${JSON.stringify({ name, arguments: argsObj })}\n</local_tool_call>`,
          );
        }
      }
      if (blocks.length > 0) {
        parts.push(`[ASSISTANT]\n${blocks.join("\n")}`);
      }
      continue;
    }

    if (text) {
      parts.push(`[USER]\n${text}`);
    }
  }

  return parts.join("\n\n");
}

function parseThinkingEffort(raw: unknown): ThinkingSetting {
  if (typeof raw !== "string") return "enabled";
  const v = raw.trim().toLowerCase();
  if (v === "none" || v === "off" || v === "disabled" || v === "false") return "disabled";
  if (v === "auto") return "auto";
  return "enabled";
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export class OpenAiProxyServer {
  private readonly backend: QwenBackend;
  private readonly backendFor?: (service: HarnessProvider) => QwenBackend | undefined;
  private readonly host: string;
  private readonly port: number;
  private readonly defaultModel: string;
  private server: http.Server | null = null;

  constructor(opts: OpenAiServerOptions) {
    this.backend = opts.backend;
    this.backendFor = opts.backendFor;
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 8787;
    this.defaultModel = opts.defaultModel ?? getDefaultModelId();
  }

  /** The backend of a service: the default one's, or one from backendFor. */
  private serviceBackend(service: HarnessProvider): QwenBackend | undefined {
    if ((this.backend.provider ?? "qwen") === service || this.backend.kind === "mock") return this.backend;
    return this.backendFor?.(service);
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return {
        host: this.host,
        port: addr.port,
        baseUrl: `http://${this.host}:${addr.port}/v1`,
      };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo;
    return {
      host: this.host,
      port: addr.port,
      baseUrl: `http://${this.host}:${addr.port}/v1`,
    };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.host}`);

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, backend: this.backend.kind });
      return;
    }

    if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
      try {
        // Both services' models: the request's model picks the service.
        const lists = this.backend.kind === "mock"
          ? [await this.backend.listModels()]
          : await Promise.all(SERVICES.map((service) => this.serviceBackend(service)?.listModels().catch(() => []) ?? []));
        const models = lists.flat().filter(
          (m) => !m.chatTypes || m.chatTypes.length === 0 || m.chatTypes.includes("t2t"),
        );
        sendJson(res, 200, {
          object: "list",
          data: models.map((m) => ({
            id: m.id,
            object: "model",
            created: 1700000000,
            owned_by: "chatrig",
          })),
        });
      } catch (err) {
        sendJson(res, 500, {
          error: { message: (err as Error).message, type: "server_error" },
        });
      }
      return;
    }

    if (
      req.method === "POST" &&
      (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")
    ) {
      await this.handleChatCompletions(req, res);
      return;
    }

    sendJson(res, 404, {
      error: { message: `Not found: ${req.method} ${url.pathname}`, type: "invalid_request_error" },
    });
  }

  private async handleChatCompletions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const raw = await readRequestBody(req);
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, {
        error: { message: "Invalid JSON request body.", type: "invalid_request_error" },
      });
      return;
    }

    const messages = Array.isArray(body.messages) ? (body.messages as OpenAiMessage[]) : null;
    if (!messages || messages.length === 0) {
      sendJson(res, 400, {
        error: { message: "'messages' must be a non-empty array.", type: "invalid_request_error" },
      });
      return;
    }

    const model =
      typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : this.defaultModel;
    const tools = Array.isArray(body.tools) ? body.tools : undefined;
    const stream = body.stream === true;
    const thinking = parseThinkingEffort(body.reasoning_effort ?? body.thinking);
    const prompt = flattenOpenAiMessages(messages, tools);

    const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
    const ac = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) {
        ac.abort();
      }
    });

    const backend = this.serviceBackend(serviceOfModel(model));
    if (!backend) {
      sendJson(res, 400, { error: { message: `The model ${model} is not available: its web chat is not signed in.`, type: "invalid_request_error" } });
      return;
    }

    try {
      const chatId = await backend.createChat(model);

      if (stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
          const chunk = {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta,
                finish_reason: finishReason,
              },
            ],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        };

        writeChunk({ role: "assistant" }, null);

        const filter = tools && tools.length > 0 ? new ToolStreamFilter() : null;
        const result = await backend.streamTurn(
          {
            chatId,
            parentId: null,
            model,
            content: prompt,
            thinking,
            autoSearch: false,
            // Each request carries its whole conversation: keep its chat out of the service's history where it can.
            temporary: true,
          },
          {
            onThoughtDelta: (delta) => {
              writeChunk({ reasoning_content: delta }, null);
            },
            onTextDelta: (delta) => {
              const out = filter ? filter.push(delta) : delta;
              if (out) {
                writeChunk({ content: out }, null);
              }
            },
          },
          ac.signal,
        );

        if (filter) {
          const rest = filter.flush();
          if (rest) writeChunk({ content: rest }, null);
        }

        const parsedCalls =
          tools && tools.length > 0
            ? extractToolCalls(result.answer, "call").filter((c) => c.ok)
            : [];

        if (parsedCalls.length > 0) {
          parsedCalls.forEach((tc, index) => {
            writeChunk(
              {
                tool_calls: [
                  {
                    index,
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: JSON.stringify(tc.arguments),
                    },
                  },
                ],
              },
              null,
            );
          });
          writeChunk({}, "tool_calls");
        } else {
          writeChunk({}, "stop");
        }

        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const result = await backend.streamTurn(
        {
          chatId,
          parentId: null,
          model,
          content: prompt,
          thinking,
          autoSearch: false,
          // Each request carries its whole conversation: keep its chat out of the service's history where it can.
          temporary: true,
        },
        {},
        ac.signal,
      );

      let visibleContent = result.answer;
      const parsedCalls =
        tools && tools.length > 0
          ? extractToolCalls(result.answer, "call").filter((c) => c.ok)
          : [];

      let toolCalls: OpenAiToolCall[] | undefined;
      if (parsedCalls.length > 0) {
        const filter = new ToolStreamFilter();
        visibleContent = (filter.push(result.answer) + filter.flush()).trim();
        toolCalls = parsedCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        }));
      }

      const message: Record<string, unknown> = {
        role: "assistant",
        content: visibleContent || (toolCalls ? null : ""),
      };
      if (result.thought) {
        message.reasoning_content = result.thought;
      }
      if (toolCalls) {
        message.tool_calls = toolCalls;
      }

      sendJson(res, 200, {
        id: completionId,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: toolCalls ? "tool_calls" : "stop",
          },
        ],
        usage: result.usage
          ? {
              prompt_tokens: result.usage.input_tokens ?? 0,
              completion_tokens: result.usage.output_tokens ?? 0,
              total_tokens: result.usage.total_tokens ?? 0,
            }
          : undefined,
      });
    } catch (err) {
      const status =
        err instanceof AuthRequiredError
          ? 401
          : err instanceof VerificationRequiredError
            ? 403
            : 500;
      if (!res.headersSent) {
        sendJson(res, status, {
          error: { message: (err as Error).message, type: "qwen_browser_error" },
        });
      } else if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({ error: { message: (err as Error).message } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      }
    }
  }
}
