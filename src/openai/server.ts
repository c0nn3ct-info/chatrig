import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extractToolCalls, ToolStreamFilter } from "../agent/tool-parser.js";
import { getDefaultModelId, serviceOfModel, SERVICES, type HarnessProvider, type ThinkingSetting, envValue } from "../config.js";
import { AuthRequiredError, isQwenLimitReached, isQwenOverloaded, VerificationRequiredError } from "../errors.js";
import { asCompletionFile, type QwenBackend, type QwenCompletionFile } from "../qwen/protocol.js";
import { deleteChat } from "../qwen/workspace-api.js";

export interface OpenAiServerOptions {
  /** The backend of the default model's service. */
  backend: QwenBackend;
  /** The backend of a service, for a request whose model is another service's; undefined when it cannot be reached. */
  backendFor?: (service: HarnessProvider) => QwenBackend | undefined;
  host?: string;
  port?: number;
  defaultModel?: string;
  /** Keep the chats of services without temporary chats (Qwen Web), which are otherwise deleted after each request. */
  keepChats?: boolean;
}

/** Services whose temporary chats keep the proxy's chats out of the history. */
const TEMPORARY_CHAT_SERVICES: ReadonlySet<string> = new Set(["gemini", "chatgpt", "claude"]);
/** Images a request may attach, and the size of each. */
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Content parts that no web chat is sent here: a request with one is refused rather than answered without it. */
const UNSUPPORTED_PARTS: ReadonlySet<unknown> = new Set(["file", "input_file", "input_audio", "video_url"]);
/** How long stop() waits for dropped requests to wind up. */
const STOP_TIMEOUT_MS = 10_000;

/** An image part's address ("image_url" in Chat Completions, "input_image" in the Responses style). */
function imageUrlOf(part: unknown): string | undefined {
  if (!part || typeof part !== "object") return undefined;
  const o = part as Record<string, unknown>;
  if (o.type !== "image_url" && o.type !== "input_image") return undefined;
  const ref = o.image_url ?? o.url;
  const url = typeof ref === "string" ? ref : ref && typeof ref === "object" ? (ref as Record<string, unknown>).url : undefined;
  return typeof url === "string" && url.trim() ? url.trim() : undefined;
}

/** The images of a conversation's messages, in order. */
function messageImages(messages: OpenAiMessage[]): string[] {
  return messages.flatMap((m) => (Array.isArray(m.content) ? m.content.map(imageUrlOf).filter((u): u is string => Boolean(u)) : []));
}

/** An image's bytes and type from a data: URL or a web address. */
async function readImage(url: string, signal?: AbortSignal): Promise<{ data: Buffer; mime: string }> {
  const inline = /^data:([^;,]+)?((?:;[^;,]+)*?)(;base64)?,(.*)$/s.exec(url);
  const tooLarge = () => new Error(`an image must be between 1 byte and ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  let data: Buffer;
  let mime: string;
  if (inline) {
    data = inline[3] ? Buffer.from(inline[4], "base64") : Buffer.from(decodeURIComponent(inline[4]));
    mime = inline[1] || "image/png";
  } else if (/^https?:\/\//i.test(url)) {
    const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`could not download the image ${url} (HTTP ${res.status})`);
    // Counted as it arrives: a huge or endless file must not be read into memory first.
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw tooLarge();
      chunks.push(chunk);
    }
    data = Buffer.concat(chunks);
    mime = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  } else {
    throw new Error("an image must be a data: URL or an http(s) address");
  }
  if (!mime.startsWith("image/")) throw new Error(`${url.slice(0, 60)} is not an image (${mime})`);
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) throw tooLarge();
  return { data, mime };
}

/** A request's images, read and checked before anything is asked of the service. */
async function readImages(messages: OpenAiMessage[], signal: AbortSignal): Promise<Array<{ data: Buffer; mime: string }>> {
  const urls = messageImages(messages);
  if (urls.length > MAX_IMAGES) throw new Error(`A request may attach up to ${MAX_IMAGES} images.`);
  const images = [];
  for (const url of urls) images.push(await readImage(url, signal));
  return images;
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

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** What is wrong with a request body, if anything: the code below reads these fields without looking. */
function bodyError(body: unknown): string | undefined {
  if (!isObject(body)) return "The request body must be a JSON object.";
  const { messages } = body;
  if (!Array.isArray(messages) || messages.length === 0) return "'messages' must be a non-empty array.";
  for (const [i, message] of messages.entries()) {
    if (!isObject(message) || typeof message.role !== "string") return `'messages[${i}]' must be an object with a string 'role'.`;
    const calls = message.tool_calls;
    if (calls != null && !(Array.isArray(calls) && calls.every(isObject))) return `'messages[${i}].tool_calls' must be an array of objects.`;
    const part = Array.isArray(message.content) && message.content.find((p) => isObject(p) && UNSUPPORTED_PARTS.has(p.type));
    if (part) return `'messages[${i}]' has a '${part.type}' part: only text and images can be sent.`;
  }
  if (body.tools != null && !Array.isArray(body.tools)) return "'tools' must be an array.";
  if (body.n != null && body.n !== 1) return "Only one choice can be returned: 'n' must be 1.";
  return undefined;
}

/** "localhost" and the loopback addresses, as a URL or a Host header spells them. */
function isLoopbackName(name: string): boolean {
  const host = name.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^(::ffff:)?127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Whether an Origin may be a page of another site. A web page sends http(s), or "null" from a sandboxed frame, which
 * any site can make. Desktop apps and browser extensions send schemes of their own, which no site can claim.
 */
function isForeignPage(origin: string): boolean {
  if (origin === "null") return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && !isLoopbackName(url.hostname);
  } catch {
    return true;
  }
}

/** A host as it goes into a URL: IPv6 addresses take brackets. */
const urlHost = (host: string) => (host.includes(":") ? `[${host}]` : host);

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if ((obj.type === "text" || obj.type === "input_text" || obj.type === "output_text") && typeof obj.text === "string") return obj.text;
          if (obj.type === "refusal" && typeof obj.refusal === "string") return obj.refusal;
          if (imageUrlOf(obj)) return "[attached image]";
          if (typeof obj.content === "string") return obj.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** A tool of a request without its `{ type: "function" }` wrapper. */
function toolDefinition(tool: unknown): { name?: unknown; parameters?: Record<string, unknown> } | undefined {
  if (tool && typeof tool === "object" && "function" in tool) return tool.function as ReturnType<typeof toolDefinition>;
  return tool as ReturnType<typeof toolDefinition>;
}

function flattenOpenAiMessages(
  messages: OpenAiMessage[],
  tools?: unknown[],
): string {
  const parts: string[] = [];

  if (Array.isArray(tools) && tools.length > 0) {
    const normalizedTools = tools.map(toolDefinition);
    parts.push(
      [
        "# Local Client Tools",
        "You may call one or more client functions to assist with the user query.",
        "When one of these functions can do what the user asks (look something up, run, read or change something), call it instead of answering from your own built-in tools such as web search, widgets or a code sandbox: only the client's functions reach the user's systems.",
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

    // "function" is the older name of a tool's result.
    if (role === "tool" || role === "function") {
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
            `<local_tool_call>\n${JSON.stringify({ id: tc.id, name, arguments: argsObj })}\n</local_tool_call>`,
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

function parseThinkingEffort(raw: unknown, service: HarnessProvider): ThinkingSetting {
  // As a flag, or a block such as { "type": "disabled" }.
  const value = isObject(raw) ? raw.type ?? raw.effort : raw;
  if (value === false) return "disabled";
  if (value === true) return "enabled";
  // Elsewhere than on Qwen Web, "enabled" is the dearest level, so it takes asking for.
  if (typeof value !== "string") return service === "qwen" ? "enabled" : "auto";
  const v = value.trim().toLowerCase();
  if (v === "none" || v === "off" || v === "disabled" || v === "false") return "disabled";
  if (v === "auto" || v === "adaptive") return "auto";
  if (service !== "qwen" && (v === "minimal" || v === "low" || v === "medium")) return "auto";
  return "enabled";
}

/**
 * A reply's tool calls, and the blocks that could not be read: those reach the client as the text they are,
 * not as silence.
 */
function readToolCalls(answer: string, tools: unknown[], single: boolean): { calls: OpenAiToolCall[]; unread: string } {
  // The request's schemas say which text arguments stay text though they look like numbers.
  const parametersOf = (name: string) => tools.map(toolDefinition).find((t) => t?.name === name)?.parameters;
  // The prefix keeps ids apart across the replies of one conversation.
  const parsed = extractToolCalls(answer, `call_${crypto.randomUUID().slice(0, 8)}`, parametersOf);
  const calls = parsed.flatMap((c): OpenAiToolCall[] =>
    c.ok ? [{ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }] : []);
  return {
    calls: single ? calls.slice(0, 1) : calls,
    unread: parsed.filter((c) => !c.ok).map((c) => `<local_tool_call>\n${c.raw}\n</local_tool_call>`).join("\n"),
  };
}

/** What a reply made besides text, as markdown. */
function generatedLinks(result: { images?: string[]; media?: string[] }): string {
  return [
    ...(result.images ?? []).map((url) => `![generated image](${url})`),
    ...(result.media ?? []).map((url) => `[generated media](${url})`),
  ].join("\n");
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
  private readonly keepChats: boolean;
  private server: http.Server | null = null;
  /** Whether only this machine can connect: the Host header is checked then. */
  private loopback = false;
  /** Requests being served and chats being deleted, which stop() waits for. */
  private readonly pending = new Set<Promise<unknown>>();

  constructor(opts: OpenAiServerOptions) {
    this.backend = opts.backend;
    this.backendFor = opts.backendFor;
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 8787;
    this.defaultModel = opts.defaultModel ?? getDefaultModelId();
    this.keepChats = opts.keepChats === true;
  }

  private track(work: Promise<unknown>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  /** Uploads a request's images to the service, as files of the turn. */
  private async uploadImages(backend: QwenBackend, images: Array<{ data: Buffer; mime: string }>, signal: AbortSignal): Promise<QwenCompletionFile[] | undefined> {
    if (!images.length) return undefined;
    const files: QwenCompletionFile[] = [];
    for (const [i, { data, mime }] of images.entries()) {
      const ext = (mime.split("/")[1] ?? "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
      files.push(asCompletionFile(await backend.uploadFile!({ name: `image-${i + 1}.${ext}`, mime, data, signal })));
    }
    return files;
  }

  /** Deletes a request's chat on a service without temporary chats, unless the proxy keeps them. */
  private forgetChat(backend: QwenBackend, chatId: string | undefined): void {
    if (!chatId || this.keepChats || backend.kind === "mock" || TEMPORARY_CHAT_SERVICES.has(backend.provider ?? "qwen")) return;
    this.track(deleteChat(backend, chatId).catch(() => {}));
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
        baseUrl: `http://${urlHost(this.host)}:${addr.port}/v1`,
      };
    }

    const server = http.createServer((req, res) => {
      // A request that fails must not end the process: other clients are being served.
      this.track(this.handleRequest(req, res).catch((err: unknown) => {
        if (res.headersSent) res.destroy();
        else sendJson(res, 500, { error: { message: (err as Error).message, type: "server_error" } });
      }));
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
    this.loopback = isLoopbackName(addr.address);
    return {
      host: this.host,
      port: addr.port,
      baseUrl: `http://${urlHost(this.host)}:${addr.port}/v1`,
    };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    const closed = new Promise<void>((resolve) => s.close(() => resolve()));
    // A reply still being written would keep the server open: dropping its connection aborts its turn.
    s.closeAllConnections();
    await closed;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wound = async () => {
      // A request that winds up may start deleting its chat.
      while (this.pending.size) await Promise.allSettled([...this.pending]);
    };
    await Promise.race([wound(), new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_TIMEOUT_MS); })]);
    clearTimeout(timer);
  }

  /**
   * Why a request is refused, if it is: the proxy has no key, so a web page must not reach it. A page on another
   * site sends its Origin. A DNS name rebound to this machine reads replies as same-origin, but names itself in Host.
   */
  private refusal(req: http.IncomingMessage): string | undefined {
    const { origin, host } = req.headers;
    if (origin !== undefined && isForeignPage(origin)) return "Requests from web pages of other sites are not allowed.";
    if (host === undefined || !this.loopback) return undefined;
    const name = host.replace(/:\d*$/, "");
    // The name given to --host counts too: a machine name may resolve to loopback. Docker's name for the host
    // is how a container reaches this machine, and no site can take it.
    // CHATRIG_PROXY_HOSTS names the public hosts of a reverse proxy that forwards its own name.
    const allowed = [urlHost(this.host), "host.docker.internal", ...(envValue("CHATRIG_PROXY_HOSTS")?.split(",") ?? [])];
    if (isLoopbackName(name) || allowed.some((n) => n.trim().toLowerCase() === name.toLowerCase())) return undefined;
    return "This proxy listens on a loopback address: call it by a loopback name, e.g. localhost.";
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refused = this.refusal(req);
    if (refused) {
      sendJson(res, 403, { error: { message: refused, type: "invalid_request_error" } });
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: { message: "Invalid request path.", type: "invalid_request_error" } });
      return;
    }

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
    // Watched from the start: once the client has gone, "close" does not come again.
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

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

    const invalid = bodyError(body);
    if (invalid) {
      sendJson(res, 400, { error: { message: invalid, type: "invalid_request_error" } });
      return;
    }
    const messages = body.messages as OpenAiMessage[];

    const model =
      typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : this.defaultModel;
    const tools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none" ? body.tools : undefined;
    const single = body.parallel_tool_calls === false;
    const stream = body.stream === true;
    const thinking = parseThinkingEffort(body.reasoning_effort ?? body.thinking, serviceOfModel(model));
    const prompt = flattenOpenAiMessages(messages, tools);
    if (!flattenOpenAiMessages(messages)) {
      sendJson(res, 400, { error: { message: "'messages' have no text to send.", type: "invalid_request_error" } });
      return;
    }

    const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    const backend = this.serviceBackend(serviceOfModel(model));
    if (!backend) {
      sendJson(res, 400, { error: { message: `The model ${model} is not available: its web chat is not signed in.`, type: "invalid_request_error" } });
      return;
    }

    let images: Array<{ data: Buffer; mime: string }>;
    try {
      images = await readImages(messages, ac.signal);
      if (images.length && !backend.uploadFile) throw new Error("This web chat cannot take images.");
    } catch (err) {
      if (!ac.signal.aborted) sendJson(res, 400, { error: { message: `Image: ${(err as Error).message}`, type: "invalid_request_error" } });
      return;
    }
    if (ac.signal.aborted) return;

    let landed: string | undefined;
    try {
      const chatId = await backend.createChat(model, "t2t", undefined, ac.signal);
      landed = chatId;
      const files = await this.uploadImages(backend, images, ac.signal);
      if (ac.signal.aborted) return;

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

        const filter = tools ? new ToolStreamFilter() : null;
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
            clientTools: Boolean(tools),
            files,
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
        landed = result.chatId || landed;
        if (ac.signal.aborted) return;

        if (filter) {
          const rest = filter.flush();
          if (rest) writeChunk({ content: rest }, null);
        }

        const { calls, unread } = tools ? readToolCalls(result.answer, tools, single) : { calls: [], unread: "" };
        const rest = [unread, generatedLinks(result)].filter(Boolean).join("\n");
        if (rest) writeChunk({ content: `\n${rest}` }, null);

        if (calls.length > 0) {
          calls.forEach((call, index) => writeChunk({ tool_calls: [{ index, ...call }] }, null));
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
          clientTools: Boolean(tools),
          files,
        },
        {},
        ac.signal,
      );
      landed = result.chatId || landed;
      if (ac.signal.aborted) return;

      let visibleContent = result.answer;
      const { calls, unread } = tools ? readToolCalls(result.answer, tools, single) : { calls: [], unread: "" };
      const toolCalls = calls.length > 0 ? calls : undefined;
      if (toolCalls) {
        const filter = new ToolStreamFilter();
        visibleContent = [(filter.push(result.answer) + filter.flush()).trim(), unread].filter(Boolean).join("\n");
      }
      visibleContent = [visibleContent, generatedLinks(result)].filter(Boolean).join("\n\n");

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
              total_tokens: result.usage.total_tokens || (result.usage.input_tokens ?? 0) + (result.usage.output_tokens ?? 0),
            }
          : undefined,
      });
    } catch (err) {
      if (ac.signal.aborted) return;
      const status =
        err instanceof AuthRequiredError
          ? 401
          : err instanceof VerificationRequiredError
            ? 403
            : isQwenLimitReached(err)
              ? 429
              // Statuses clients retry after waiting.
              : isQwenOverloaded(err)
                ? /\b429\b|too many requests|rate.?limit/i.test((err as Error).message) ? 429 : 503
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
    } finally {
      this.forgetChat(backend, landed);
    }
  }
}
