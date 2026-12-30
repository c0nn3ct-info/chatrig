import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { SessionStore } from "../src/acp/session-store.js";
import { AgentSession, type TurnToolStartEvent } from "../src/agent/session.js";
import { scopedBackend } from "../src/backends.js";
import { chat, comparisonModels, promptPermission } from "../src/cli/terminal.js";
import { status } from "../src/cli/status.js";
import { normalizePermissionMode, serviceOfModel, type HarnessProvider } from "../src/config.js";
import { AuthRequiredError, QwenApiError, QWEN_LIMIT_REACHED_PREFIX } from "../src/errors.js";
import { OpenAiProxyServer, type OpenAiServerOptions } from "../src/openai/server.js";
import { AccountPool } from "../src/qwen/accounts.js";
import { markSignedOut, readLimitsCache, saveLimitsCache } from "../src/qwen/limits.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams, type QwenTurnResult } from "../src/qwen/protocol.js";

let home: string;
const servers: OpenAiProxyServer[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-bugs-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CHATRIG_HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  vi.stubEnv("CHATRIG_DEFAULT_MODEL", "");
  vi.stubEnv("CHATRIG_PROVIDER", "");
  vi.stubEnv("CHATRIG_ACCOUNT", "");
  vi.stubEnv("CHATRIG_CDP_URL", "");
  vi.stubEnv("CHATRIG_HEADLESS", "");
  vi.stubEnv("CHATRIG_MCP_CONFIG", "");
});

afterEach(async () => {
  while (servers.length) await servers.pop()!.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("permission prompts of parallel sub-agents", () => {
  function terminal() {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
    const shown: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      shown.push(String(chunk));
      return true;
    });
    return { input, shown: () => shown.join("") };
  }

  it("takes one answer for one question", async () => {
    const { input, shown } = terminal();
    const turn = new AbortController();
    const first = promptPermission(turn, "rm first", "execute", {}, home);
    let secondAnswer: string | undefined;
    const second = promptPermission(turn, "rm second", "execute", {}, home).then((answer) => (secondAnswer = answer));
    await tick();
    expect(shown()).not.toContain("rm second");
    input.write("y\n");
    expect(await first).toBe("allow_once");
    await tick();
    expect(secondAnswer).toBeUndefined();
    expect(shown()).toContain("rm second");
    input.write("n\n");
    expect(await second).toBe("reject_once");
  });

  it("does not offer always for a protected file", async () => {
    const { input, shown } = terminal();
    const answer = promptPermission(new AbortController(), "write .env", "edit", {}, home, true);
    await tick();
    input.write("n\n");
    expect(await answer).toBe("reject_once");
    expect(shown()).toContain("Allow? [y]es / [n]o");
    expect(shown()).not.toContain("[a]lways");
  });

  it("asks nothing more once the turn is cancelled", async () => {
    const { input, shown } = terminal();
    const turn = new AbortController();
    const first = promptPermission(turn, "rm first", "execute", {}, home);
    const second = promptPermission(turn, "rm second", "execute", {}, home);
    await tick();
    turn.abort();
    input.write("n\n");
    expect(await first).toBe("reject_once");
    expect(await second).toBe("reject_once");
    expect(shown()).not.toContain("rm second");
  });
});

interface Reply {
  status: number;
  body: string;
}

/** A request with any path and headers, which fetch would not send. */
function raw(port: number, opts: { host?: string; path?: string; method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: opts.host ?? "127.0.0.1", port, path: opts.path ?? "/v1/chat/completions", method: opts.method ?? "POST", headers: opts.headers, agent: false },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      },
    );
    req.setTimeout(2_000, () => req.destroy(new Error("no reply")));
    req.on("error", reject);
    req.end(opts.body);
  });
}

async function serve(opts: Partial<OpenAiServerOptions> = {}) {
  const server = new OpenAiProxyServer({ backend: new MockQwenBackend(), port: 0, ...opts });
  servers.push(server);
  return server.start();
}

const hello = JSON.stringify({ model: "qwen3.7-plus", messages: [{ role: "user", content: "hello" }] });

describe("proxy: malformed requests", () => {
  it.each([
    ["a null body", "null"],
    ["a list as the body", "[]"],
    ["a null message", '{"messages":[null]}'],
    ["a message without a role", '{"messages":[{"content":"hi"}]}'],
    ["a null tool call", '{"messages":[{"role":"assistant","tool_calls":[null]}]}'],
  ])("answers 400 to %s and keeps serving", async (_name, body) => {
    const { port } = await serve();
    expect((await raw(port, { body })).status).toBe(400);
    expect((await raw(port, { body: hello })).status).toBe(200);
  });

  it("answers 400 to a path that is not a URL", async () => {
    const { port } = await serve();
    expect((await raw(port, { method: "GET", path: "//[" })).status).toBe(400);
    expect((await raw(port, { body: hello })).status).toBe(200);
  });

  it("serves on the IPv6 loopback address and names it in a usable URL", async () => {
    const { port, baseUrl } = await serve({ host: "::1" });
    expect(baseUrl).toBe(`http://[::1]:${port}/v1`);
    expect((await fetch(`${baseUrl}/models`)).status).toBe(200);
  });

  it("answers 500 when the request fails outside the turn", async () => {
    const backend = Object.assign(new MockQwenBackend(), { kind: "browser" as const });
    const { port } = await serve({
      backend: backend as unknown as MockQwenBackend,
      backendFor: () => {
        throw new Error("no Chrome here");
      },
    });
    const reply = await raw(port, { body: JSON.stringify({ model: "gpt-6.2", messages: [{ role: "user", content: "hi" }] }) });
    expect(reply.status).toBe(500);
    expect(reply.body).toContain("no Chrome here");
  });
});

describe("proxy: requests from web pages", () => {
  const counting = () => {
    const turns: string[] = [];
    const backend = new (class extends MockQwenBackend {
      override async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
        turns.push(params.content);
        return super.streamTurn(params, callbacks, signal);
      }
    })();
    return { backend, turns };
  };

  it.each(["https://evil.example", "null", "http://127.0.0.1.evil.example", "http://localhost.evil.example"])(
    "refuses the origin %s without spending a turn",
    async (origin) => {
      const { backend, turns } = counting();
      const { port } = await serve({ backend });
      const reply = await raw(port, { headers: { origin, "content-type": "text/plain" }, body: hello });
      expect(reply.status).toBe(403);
      expect(turns).toEqual([]);
    },
  );

  it.each(["http://localhost:3000", "http://127.0.0.1:5173", "http://[::1]:8080", "http://app.localhost"])("serves the local origin %s", async (origin) => {
    const { port } = await serve();
    expect((await raw(port, { headers: { origin }, body: hello })).status).toBe(200);
  });

  it.each(["app://obsidian.md", "chrome-extension://abcdefgh", "vscode-webview://panel"])("serves %s, a scheme no web site can send", async (origin) => {
    const { port } = await serve();
    expect((await raw(port, { headers: { origin }, body: hello })).status).toBe(200);
  });

  it("serves a container that calls this machine by Docker's name", async () => {
    const { port } = await serve();
    expect((await raw(port, { method: "GET", path: "/v1/models", headers: { host: `host.docker.internal:${port}` } })).status).toBe(200);
  });

  it("refuses another host name while bound to loopback, as a rebound DNS name sends", async () => {
    const { port } = await serve();
    for (const host of [`evil.example:${port}`, "evil.example", "127.0.0.1.evil.example"]) {
      expect((await raw(port, { method: "GET", path: "/v1/models", headers: { host } })).status).toBe(403);
    }
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "LOCALHOST"]) {
      expect((await raw(port, { method: "GET", path: "/v1/models", headers: { host } })).status).toBe(200);
    }
  });

  it("takes any host name when bound to another address, but still no foreign origin", async () => {
    const { port } = await serve({ host: "0.0.0.0" });
    expect((await raw(port, { headers: { host: "myserver.lan:8787" }, body: hello })).status).toBe(200);
    expect((await raw(port, { headers: { origin: "https://evil.example" }, body: hello })).status).toBe(403);
  });
});

describe("proxy: a client that goes away", () => {
  /** A turn that only ends when it is aborted. */
  const hanging = (gate: Promise<void> = Promise.resolve()) => {
    const seen = { creating: false, started: false, aborted: false };
    const backend = new (class extends MockQwenBackend {
      override async createChat(model: string): Promise<string> {
        seen.creating = true;
        await gate;
        return super.createChat(model);
      }
      override async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
        seen.started = true;
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        seen.aborted = true;
        // A delta already on its way when the client left.
        callbacks.onTextDelta?.("late");
        return { chatId: params.chatId, answer: "", thought: "", aborted: true } as unknown as QwenTurnResult;
      }
    })();
    return { backend, seen };
  };

  const send = (port: number, stream: boolean) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", agent: false });
    req.on("error", () => {});
    req.on("response", (res) => res.on("error", () => {}));
    req.end(JSON.stringify({ stream, messages: [{ role: "user", content: "hi" }] }));
    return req;
  };

  it.each([["a streaming", true], ["a non-streaming", false]])("stops %s reply", async (_name, stream) => {
    const { backend, seen } = hanging();
    const { port } = await serve({ backend });
    const req = send(port, stream);
    await vi.waitFor(() => expect(seen.started).toBe(true));
    req.destroy();
    await vi.waitFor(() => expect(seen.aborted).toBe(true));
  });

  it("starts no reply for a client that left while the chat was being created", async () => {
    let open!: () => void;
    const { backend, seen } = hanging(new Promise<void>((resolve) => (open = resolve)));
    const { port } = await serve({ backend });
    const req = send(port, false);
    await vi.waitFor(() => expect(seen.creating).toBe(true));
    req.destroy();
    await tick();
    open();
    await tick();
    expect(seen.started).toBe(false);
  });
});

type Permit = (request: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;

async function withAgent(app: acp.AgentApp, run: (agent: acp.ClientContext, updates: acp.SessionUpdate[]) => Promise<void>, permit?: Permit) {
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "bugs" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => {
      updates.push(params.update);
    })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params }) =>
      permit ? permit(params) : { outcome: { outcome: "selected", optionId: "allow_once" } });
  await client.connectWith(app, async (agent) => {
    await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "bugs", version: "1" } });
    await run(agent, updates);
    // session/new and session/load announce their commands just after replying.
    await tick();
  });
}

const modelOf = (options: acp.SessionConfigOption[] | null | undefined) => {
  const option = options?.find((o) => o.id === "model");
  return option?.type === "select" ? option.currentValue : undefined;
};

describe("ACP sessions", () => {
  it.each(["c_0123abcdef", "cl_01234567-89ab-cdef-0123-456789abcdef"])("loads the listed web chat %s", async (chatId) => {
    const backend = new MockQwenBackend();
    const history = backend.getChatHistory.bind(backend);
    backend.getChatHistory = async (id, opts) => ({ ...(await history("mock-existing-chat", opts)), chatId: id });
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      await agent.request(acp.methods.agent.session.load, { sessionId: chatId, cwd: home, mcpServers: [] });
      expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "previous question" } }));
    });
  });

  it("still knows no local session it never saved", async () => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent) => {
      await expect(agent.request(acp.methods.agent.session.load, { sessionId: "qwen_0123456789ab", cwd: home, mcpServers: [] }))
        .rejects.toThrow(/not found/i);
    });
  });

  it.each(["qwen-next-preview", "gemini-9-unlisted"])("starts on the requested model %s though the cached list lacks it", async (model) => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend(), defaultModel: model }), async (agent) => {
      const session = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
      expect(modelOf(session.configOptions)).toBe(model);
    });
  });

  it("falls back within the service of a start model nobody asked for", async () => {
    const start = async (startModel: string) => {
      let model: unknown;
      await withAgent(createAcpAgentApp({ backend: new MockQwenBackend(), startModel }), async (agent) => {
        model = modelOf((await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] })).configOptions);
      });
      return model;
    };
    expect(await start("qwen-retired")).toBe("qwen3.7-plus");
    // The mock lists Qwen Web models only: another service's default stays as it is.
    expect(await start("gemini-auto")).toBe("gemini-auto");
  });

  it("keeps the requested model on a chat resumed at start", async () => {
    const app = createAcpAgentApp({ backend: new MockQwenBackend(), defaultModel: "qwen4-max", resume: "mock-existing-chat" });
    await withAgent(app, async (agent) => {
      const session = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
      expect(modelOf(session.configOptions)).toBe("qwen4-max");
    });
  });

  it("does nothing when the current chat is chosen again", async () => {
    const backend = new MockQwenBackend();
    const read = vi.spyOn(backend, "getChatHistory");
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
      const ask = (text: string) => agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
      const rewindPoints = async () => {
        updates.length = 0;
        await ask("/history");
        return updates.flatMap((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : [])).join("");
      };
      await ask("first question");
      await ask("second question");
      await ask("/rewind 2");
      await ask("replacement question");
      const before = await rewindPoints();
      const chat = (await agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "thinking", value: "auto" }))
        .configOptions.find((o) => o.id === "chat")!;
      updates.length = 0;
      await agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "chat", value: String(chat.currentValue) });
      expect(chat.currentValue).toBeTruthy();
      expect(updates.filter((u) => u.sessionUpdate !== "config_option_update")).toEqual([]);
      expect(read).not.toHaveBeenCalled();
      expect(await rewindPoints()).toBe(before);
    });
  });
});

it("marks the backend's own account signed out when a call on a nested object is refused", async () => {
  const backend = scopedBackend("qwen", {
    account: "work",
    projectsApi: {
      list: async (): Promise<never> => {
        throw new AuthRequiredError("signed out");
      },
    },
  });
  await expect(backend.projectsApi.list()).rejects.toThrow("signed out");
  expect(readLimitsCache("work")?.signedOutAt).toBeDefined();
  expect(readLimitsCache("default")?.signedOutAt).toBeUndefined();
});

/** Runs the CLI's entry module in this process, with modules replaced by the caller's vi.doMock. */
async function runCli(args: string[]): Promise<void> {
  const argv = process.argv;
  process.argv = ["node", "chatrig", ...args];
  try {
    vi.resetModules();
    await import("../src/cli.js");
  } finally {
    process.argv = argv;
  }
}

describe("CLI options", () => {
  afterEach(() => {
    vi.doUnmock("../src/backends.js");
    vi.doUnmock("../src/openai/server.js");
    vi.doUnmock("../src/qwen/accounts.js");
    vi.doUnmock("../src/browser/daemon.js");
    vi.resetModules();
  });

  async function mockBackends() {
    const made: Array<Record<string, unknown>> = [];
    const real = await vi.importActual<typeof import("../src/backends.js")>("../src/backends.js");
    vi.doMock("../src/backends.js", () => ({
      ...real,
      createBrowserBackend: (opts: Record<string, unknown>) => {
        made.push(opts);
        return Object.assign(new MockQwenBackend(), {
          getUsageLimits: async () => ({ pools: [], errors: [] }),
          listChats: async () => [],
          close: async () => {},
        });
      },
    }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("CHATRIG_MOCK_BACKEND", "0");
    return made;
  }

  it.each([
    ["models", "qwen", "--refresh"],
    ["chats", "qwen"],
    ["limits", "qwen"],
    ["usage", "qwen"],
    ["projects", "qwen"],
  ])("passes --cdp and --headless on to %s", async (...command) => {
    const made = await mockBackends();
    await runCli([...command, "--cdp", "http://127.0.0.1:1", "--headless"]);
    await vi.waitFor(() => expect(made.length).toBeGreaterThan(0));
    expect(made[0]).toMatchObject({ cdpUrl: "http://127.0.0.1:1", headless: true });
  });

  it.each([
    ["after", ["serve", "--cdp", "http://127.0.0.1:1", "--headless"]],
    ["before", ["--cdp", "http://127.0.0.1:1", "--headless", "serve"]],
  ])("passes --cdp and --headless on to serve, given %s it", async (_where, args) => {
    const made = await mockBackends();
    let started = false;
    vi.doMock("../src/openai/server.js", () => ({
      OpenAiProxyServer: class {
        async start() {
          started = true;
          return { baseUrl: "http://127.0.0.1:0/v1" };
        }
        async stop() {}
      },
    }));
    const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
    try {
      await runCli(args);
      await vi.waitFor(() => expect(started).toBe(true));
      await tick();
      expect(made[0]).toMatchObject({ cdpUrl: "http://127.0.0.1:1", headless: true });
    } finally {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const listener of process.listeners(signal)) if (!before[signal].includes(listener)) process.off(signal, listener);
      }
    }
  });

  it.each([
    ["--resume", ["--resume", "mock-existing-chat"]],
    ["--continue", ["--continue"]],
  ])("applies -m to a chat opened with %s", async (_flag, target) => {
    vi.stubEnv("CHATRIG_MOCK_BACKEND", "1");
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await runCli(["run", "hello", ...target, "-m", "qwen4-max", "--cwd", home, "--output-format", "json"]);
    await vi.waitFor(() => expect(out).toContain('"type": "result"'));
    expect(JSON.parse(out).text).toContain("Mock response from qwen4-max");
  });

  it("keeps the model of acp -m when only another service is signed in", async () => {
    const made = await mockBackends();
    const real = await vi.importActual<typeof import("../src/qwen/accounts.js")>("../src/qwen/accounts.js");
    vi.doMock("../src/qwen/accounts.js", () => ({ ...real, startingModel: () => "qwen3.7-plus" }));
    vi.doMock("../src/browser/daemon.js", () => ({ ensureHelperDaemon: async () => {}, quotaPort: () => 0 }));
    const input = new PassThrough();
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(new PassThrough() as unknown as typeof process.stdout);
    for (const name of ["log", "info", "warn", "debug"] as const) vi.spyOn(console, name).mockImplementation(() => {});
    vi.resetModules();
    const { runAcpServer } = await import("../src/acp/server.js");
    const running = runAcpServer({ defaultModel: "gemini-4-hydrogen" });
    input.end();
    await running;
    expect(made[0]).toMatchObject({ service: "gemini" });
  });
});

describe("proxy: behind a reverse proxy", () => {
  it("takes the public names listed in CHATRIG_PROXY_HOSTS", async () => {
    vi.stubEnv("CHATRIG_PROXY_HOSTS", "box.example.ts.net, chat.example.com");
    const { port } = await serve();
    const status = async (host: string) => (await raw(port, { method: "GET", path: "/v1/models", headers: { host } })).status;
    expect(await status("chat.example.com")).toBe(200);
    expect(await status(`box.example.ts.net:${port}`)).toBe(200);
    expect(await status("evil.example")).toBe(403);
  });
});

/** The mock standing in for one service's backend, holding the web chats named in `chats`. */
function serviceMock(service: HarnessProvider, chats: string[] = [], scripted?: ConstructorParameters<typeof MockQwenBackend>[0]) {
  const backend = new (class extends MockQwenBackend {
    readonly provider = service;
  })(scripted);
  const history = backend.getChatHistory.bind(backend);
  backend.getChatHistory = async (id, opts) =>
    chats.includes(id) ? { ...(await history("mock-existing-chat", opts)), chatId: id, models: [] } : history(id, opts);
  return backend;
}

/** A pool that reaches the given services' backends beside the primary. */
function poolOf(primary: MockQwenBackend, ...others: Array<ReturnType<typeof serviceMock>>) {
  return new AccountPool(primary, {
    create: (_account, service) => others.find((other) => other.provider === service)!,
    accounts: () => ["default"],
  });
}

const said = (updates: acp.SessionUpdate[]) =>
  updates.flatMap((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : [])).join("");

/** A new session, and a way to prompt it that returns what the agent said to that prompt. */
async function openSession(agent: acp.ClientContext, updates: acp.SessionUpdate[], cwd = home) {
  const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
  const { sessionId } = session;
  const ask = async (prompt: string | acp.ContentBlock[]) => {
    updates.length = 0;
    const { stopReason } = await agent.request(acp.methods.agent.session.prompt, {
      sessionId, prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt,
    });
    await tick();
    return { stopReason, text: said(updates) };
  };
  const set = (configId: string, value: string) => agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value });
  return { session, sessionId, ask, set };
}

const optionOf = (options: acp.SessionConfigOption[] | null | undefined, id: string) => {
  const option = options?.find((o) => o.id === id);
  return option?.type === "select" ? option : undefined;
};

const lastConfig = (updates: acp.SessionUpdate[]) =>
  updates.filter((u) => u.sessionUpdate === "config_option_update").at(-1)?.configOptions;

/** Records the text of every message a backend is sent. */
function sentBy(backend: MockQwenBackend): string[] {
  const sent: string[] = [];
  const turn = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    sent.push(params.content);
    return turn(params, callbacks, signal);
  };
  return sent;
}

describe("ACP: a web chat of another service than the model", () => {
  const QWEN_CHAT = "01234567-89ab-4def-8123-456789abcdef";

  it.each([
    ["a Gemini chat with a Qwen model", "qwen", "gemini", "c_0123abcd", "qwen4-max"],
    ["a Qwen chat with a Gemini model", "gemini", "qwen", QWEN_CHAT, "gemini-4-hydrogen"],
  ] as const)("resumes %s", async (_name, first, second, chatId, model) => {
    const primary = serviceMock(first);
    const holder = serviceMock(second, [chatId]);
    const app = createAcpAgentApp({ backend: primary, accounts: poolOf(primary, holder), resume: chatId, defaultModel: model });
    await withAgent(app, async (agent, updates) => {
      const session = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
      await tick();
      expect(modelOf(session.configOptions)).toBe(model);
      expect(updates).toContainEqual(expect.objectContaining({ content: { type: "text", text: "previous question" } }));
    });
  });

  it("loads a listed chat of another service", async () => {
    const primary = serviceMock("qwen");
    const app = createAcpAgentApp({ backend: primary, accounts: poolOf(primary, serviceMock("gemini", ["c_0123abcd"])) });
    await withAgent(app, async (agent, updates) => {
      const session = await agent.request(acp.methods.agent.session.load, { sessionId: "c_0123abcd", cwd: home, mcpServers: [] });
      expect(serviceOfModel(String(modelOf(session.configOptions)))).toBe("gemini");
      expect(updates).toContainEqual(expect.objectContaining({ content: { type: "text", text: "previous question" } }));
    });
  });

  it("continues the latest chat of the project it was started with", async () => {
    const primary = serviceMock("qwen", ["in-project", "elsewhere"]);
    primary.listChats = async () => [{ id: "elsewhere", title: "e", chatType: "t2t" }];
    Object.assign(primary, { projectsApi: {
      list: async () => [{ id: "p1", name: "P", icon: "", instruction: "" }],
      chats: async (id: string) => (id === "p1" ? [{ id: "in-project", title: "i", chatType: "t2t" }] : []),
    } });
    await withAgent(createAcpAgentApp({ backend: primary, continueLatest: true, projectId: "p1" }), async (agent) => {
      const session = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
      expect(optionOf(session.configOptions, "chat")?.currentValue).toBe("in-project");
    });
  });

  it("does not call a chat gone because another service never had it", async () => {
    const primary = serviceMock("chatgpt");
    const qwen = serviceMock("qwen");
    primary.getChatHistory = async () => { throw new QwenApiError("ChatGPT is busy", { status: 500 }); };
    qwen.getChatHistory = async () => { throw new QwenApiError("no such chat", { status: 404 }); };
    await withAgent(createAcpAgentApp({ backend: primary, accounts: poolOf(primary, qwen) }), async (agent) => {
      const failure = await agent.request(acp.methods.agent.session.load, { sessionId: QWEN_CHAT, cwd: home, mcpServers: [] })
        .then(() => "loaded", (err: Error) => `${err.message} ${JSON.stringify((err as { data?: unknown }).data)}`);
      expect(failure).toContain("ChatGPT is busy");
    });
  });

  it("deletes a listed chat of another service there", async () => {
    const primary = serviceMock("qwen");
    const gemini = serviceMock("gemini", ["c_0123abcd"]);
    const deleteChat = vi.fn(async () => {});
    Object.assign(gemini, { deleteChat });
    await withAgent(createAcpAgentApp({ backend: primary, accounts: poolOf(primary, gemini) }), async (agent) => {
      await agent.request(acp.methods.agent.session.delete, { sessionId: "c_0123abcd" });
      expect(deleteChat).toHaveBeenCalledWith("c_0123abcd", expect.anything());
    });
  });

  it("does not report a chat it cannot reach as deleted", async () => {
    await withAgent(createAcpAgentApp({ backend: serviceMock("gemini") }), async (agent) => {
      await expect(agent.request(acp.methods.agent.session.delete, { sessionId: "cl_01234567-89ab-cdef-0123-456789abcdef" }))
        .rejects.toThrow(/Claude/);
    });
  });
});

describe("ACP permission prompts and tool calls", () => {
  it.each([[true, ["allow_once", "reject_once"]], [false, ["allow_once", "allow_always", "reject_once"]]])(
    "offers for a protected file (%s) only answers that hold",
    async (guarded, expected) => {
      vi.spyOn(AgentSession.prototype, "runTurn").mockImplementation(async (_prompt, callbacks) => {
        const event: TurnToolStartEvent = {
          toolCallId: "t1", name: "write_file", title: "write_file", kind: "edit", rawInput: {}, protected: guarded,
        };
        await callbacks!.requestPermission!(event);
        return { stopReason: "end_turn", text: "", thought: "", steps: 1 };
      });
      let offered: string[] = [];
      await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
        await (await openSession(agent, updates)).ask("write it");
        expect(offered).toEqual(expected);
      }, async ({ options }) => {
        offered = options.map((o) => o.optionId);
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      });
    },
  );

  it("keeps the diff of an edit when its result arrives", async () => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
      await (await openSession(agent, updates)).ask("[EDIT_FILE]");
      const done = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
      expect(done).toMatchObject({ content: [{ type: "diff" }, { type: "content" }] });
    });
  });
});

describe("ACP slash commands", () => {
  it.each(["/web-mode artifacts", "/search on", "/image-model wan2.7-image-pro", "/video-model happyhorse-1.0"])(
    "says %s works on Qwen Web only",
    async (command) => {
      const app = createAcpAgentApp({ backend: serviceMock("gemini"), defaultModel: "gemini-4-hydrogen" });
      await withAgent(app, async (agent, updates) => {
        const { ask } = await openSession(agent, updates);
        expect((await ask(command)).text).toContain("Qwen Web only");
      });
    },
  );

  it("words the list of models, earlier messages and projects for the service", async () => {
    const gemini = serviceMock("gemini");
    const history = gemini.getChatHistory;
    gemini.getChatHistory = async (id) => ({ ...(await history(id)), models: [], olderCursor: "more" });
    Object.assign(gemini, {
      apiRequest: undefined,
      projectsApi: {
        list: async () => [],
        get: async () => {
          throw new Error("no such notebook");
        },
      },
    });
    await withAgent(createAcpAgentApp({ backend: gemini, defaultModel: "gemini-4-hydrogen" }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      expect((await ask("/models")).text).not.toContain("Image models");
      expect((await ask("/projects")).text).toBe("No Gemini notebooks found.");
      expect((await ask("/project abc")).text).toContain("Unknown Gemini notebook");
      expect((await ask("/project abc")).text).not.toContain("Qwen");
      await ask("/resume mock-existing-chat");
      const older = (await ask("/older")).text;
      expect(older).toContain("**Gemini Web:**");
      expect(older).not.toContain("**Qwen:**");
    });
  });

  it("answers a bad value without blaming the web chat", async () => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      const { text } = await ask("/thinking sometimes");
      expect(text).toContain("Invalid thinking value");
      expect(text).not.toContain("Qwen Web error");
      expect((await ask("/usage abc")).text).toContain("Usage: /usage");
      expect((await ask("/usage 3")).text).not.toContain("Usage: /usage");
    });
  });

  it.each(["/fork", "/rewind 1 chat", "/compact"])("shows the chat choice anew after %s", async (command) => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      await ask("first question");
      await ask("second question");
      await ask(command);
      expect(optionOf(lastConfig(updates), "chat")?.currentValue).toBe("");
    });
  });

  it("keeps the retained context when the client sends the empty chat choice again", async () => {
    const backend = new MockQwenBackend();
    const sent = sentBy(backend);
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { ask, set } = await openSession(agent, updates);
      await ask("remember the blue door");
      await ask("/fork");
      await set("chat", "");
      await ask("what now");
      expect(sent.at(-1)).toContain("remember the blue door");
      await ask("/new");
      await ask("what now");
      expect(sent.at(-1)).not.toContain("remember the blue door");
    });
  });

  it("reads the arguments of /rewind in either order and refuses anything else", async () => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      for (const text of ["first question", "second question", "third question"]) await ask(text);
      expect((await ask("/rewind 2 chats")).text).toContain("Usage: /rewind");
      expect((await ask("/history")).text).toContain("third question");
      expect((await ask("/rewind chat 2")).text).toContain("Rewound before: second question");
    });
  });

  it("resumes by the number that /chats showed, though the list has moved on", async () => {
    const backend = new MockQwenBackend();
    const history = backend.getChatHistory.bind(backend);
    backend.getChatHistory = async (id, opts) => ({ ...(await history("mock-existing-chat", opts)), chatId: id });
    const row = (id: string) => ({ id, title: id, chatType: "t2t" });
    let listed = [row("chat-a"), row("chat-b")];
    backend.listChats = async () => listed;
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      await ask("/chats");
      listed = [row("chat-c"), ...listed];
      await ask("a question");
      expect((await ask("/resume 1")).text).toContain("chat-a");
    });
  });

  it("answers a cancelled command as cancelled", async () => {
    const backend = new MockQwenBackend();
    let hang = false;
    let listing = false;
    backend.listChats = (opts?: object) => {
      if (!hang) return Promise.resolve([]);
      listing = true;
      const { signal } = opts as { signal?: AbortSignal };
      return new Promise((resolve) => signal?.addEventListener("abort", () => resolve([]), { once: true }));
    };
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { sessionId, ask } = await openSession(agent, updates);
      hang = true;
      const reply = ask("/chats");
      await vi.waitFor(() => expect(listing).toBe(true));
      await agent.notify(acp.methods.agent.session.cancel, { sessionId });
      expect((await reply).stopReason).toBe("cancelled");
    });
  });

  it("runs commands that come with attached context", async () => {
    const backend = new MockQwenBackend();
    const sent = sentBy(backend);
    fs.mkdirSync(path.join(home, "work", ".chatrig", "commands"), { recursive: true });
    fs.writeFileSync(path.join(home, "work", ".chatrig", "commands", "hello.md"), "Say hello to $ARGUMENTS");
    const attached: acp.ContentBlock = { type: "resource", resource: { uri: "file:///notes.txt", text: "attached notes" } };
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates, path.join(home, "work"));
      expect((await ask([{ type: "text", text: "/mode plan" }, attached])).text).toBe("mode: plan");
      expect(sent).toEqual([]);
      await ask([{ type: "text", text: "/hello world" }, attached]);
      expect(sent[0]).toContain("Say hello to world");
      expect(sent[0]).toContain("attached notes");
    });
  });

  it("sends a message that only looks like a command to the model when it carries an image", async () => {
    const backend = new MockQwenBackend();
    const sent = sentBy(backend);
    const image: acp.ContentBlock = { type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") };
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates, home);
      await ask([{ type: "text", text: "/new what is in this screenshot?" }, image]);
      await ask([{ type: "text", text: "/history of this bug is below" }, image]);
      expect(sent).toHaveLength(2);
      expect(sent[0]).toContain("/new what is in this screenshot?");
      expect(sent[1]).toContain("/history of this bug is below");
    });
  });

  it("takes the attachment as the instruction of a bare /steer", async () => {
    const backend = new MockQwenBackend();
    const sent = sentBy(backend);
    const link: acp.ContentBlock = { type: "resource_link", name: "plan.md", uri: "file:///plan.md" };
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates, home);
      await ask([{ type: "text", text: "/steer" }, link]);
      expect(sent[0]).toContain("file:///plan.md");
    });
  });

  it("lists a custom /review once", async () => {
    fs.mkdirSync(path.join(home, ".chatrig", "commands"), { recursive: true });
    fs.writeFileSync(path.join(home, ".chatrig", "commands", "review.md"), "My review");
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
      await openSession(agent, updates);
      await tick();
      const commands = updates.find((u) => u.sessionUpdate === "available_commands_update")?.availableCommands;
      expect(commands?.filter((c) => c.name === "review")).toHaveLength(1);
    });
  });

  it("saves the session's own mode while /review runs read-only", async () => {
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "new.txt"), "change\n");
    const store = new SessionStore();
    let during: string | undefined;
    vi.spyOn(AgentSession.prototype, "runTurn").mockImplementation(async function (this: AgentSession, _prompt, callbacks) {
      expect(this.mode).toBe("plan");
      callbacks!.onCheckpoint!();
      during = store.read(this.id)?.state.mode;
      return { stopReason: "end_turn", text: "", thought: "", steps: 1 };
    });
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend(), store }), async (agent, updates) => {
      await (await openSession(agent, updates, repo)).ask("/review");
      expect(during).toBe("approval-required");
    });
  });
});

describe("ACP: the pickers after the conversation moves", () => {
  it("shows the other service's commands after failover", async () => {
    vi.stubEnv("CHATRIG_ACCOUNT_FAILOVER", "1");
    const primary = serviceMock("qwen");
    primary.streamTurn = async () => {
      throw new QwenApiError(`${QWEN_LIMIT_REACHED_PREFIX} try tomorrow`);
    };
    const app = createAcpAgentApp({ backend: primary, accounts: poolOf(primary, serviceMock("gemini")) });
    await withAgent(app, async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      await tick();
      await ask("hello");
      const commands = updates.filter((u) => u.sessionUpdate === "available_commands_update").at(-1)?.availableCommands;
      expect(commands?.map((c) => c.name)).toContain("model");
      expect(commands?.map((c) => c.name)).not.toContain("web-mode");
      expect(optionOf(lastConfig(updates), "image_model")).toBeUndefined();
    });
  });

  it("keeps a late chat list of the service left behind out of the picker", async () => {
    const primary = serviceMock("qwen");
    const stale = { id: "stale-qwen-chat", title: "stale", chatType: "t2t" };
    let release: (() => void) | undefined;
    let gated = false;
    primary.listChats = () => (gated ? new Promise((resolve) => (release = () => resolve([stale]))) : Promise.resolve([]));
    const gemini = serviceMock("gemini");
    gemini.listChats = async () => [{ id: "c_0123abcd", title: "gemini chat", chatType: "t2t" }];
    await withAgent(createAcpAgentApp({ backend: primary, accounts: poolOf(primary, gemini) }), async (agent, updates) => {
      const { ask, set } = await openSession(agent, updates);
      gated = true;
      await ask("hello");
      await vi.waitFor(() => expect(release).toBeDefined());
      await set("model", "gemini-4-hydrogen");
      updates.length = 0;
      release!();
      await tick();
      const values = updates.flatMap((u) => (u.sessionUpdate === "config_option_update" ? JSON.stringify(u.configOptions) : [])).join("");
      expect(values).not.toContain("stale-qwen-chat");
    });
  });
});

describe("ACP session list, load and delete", () => {
  it("titles a session with what the person typed", async () => {
    await withAgent(createAcpAgentApp({ backend: new MockQwenBackend() }), async (agent, updates) => {
      const { sessionId, ask } = await openSession(agent, updates);
      await ask("<t3_code_instructions>\nbe brief\n</t3_code_instructions>\n\nfix the door");
      const { sessions } = await agent.request(acp.methods.agent.session.list, { cwd: home });
      expect(sessions.find((s) => s.sessionId === sessionId)?.title).toBe("fix the door");
    });
  });

  it("lists local sessions when the web list cannot be read", async () => {
    const backend = new MockQwenBackend();
    let broken = false;
    backend.listChats = async () => {
      if (broken) throw new Error("Chrome did not start");
      return [];
    };
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { sessionId, ask } = await openSession(agent, updates);
      await ask("hello");
      broken = true;
      const { sessions } = await agent.request(acp.methods.agent.session.list, { cwd: home });
      expect(sessions.map((s) => s.sessionId)).toEqual([sessionId]);
    });
  });

  it("does not delete a session that is being loaded", async () => {
    const backend = new MockQwenBackend();
    const history = backend.getChatHistory.bind(backend);
    let release: (() => void) | undefined;
    backend.getChatHistory = async (id, opts) => {
      await new Promise<void>((resolve) => (release = resolve));
      return history(id, opts);
    };
    await withAgent(createAcpAgentApp({ backend }), async (agent) => {
      const loading = agent.request(acp.methods.agent.session.load, { sessionId: "mock-existing-chat", cwd: home, mcpServers: [] });
      await vi.waitFor(() => expect(release).toBeDefined());
      await expect(agent.request(acp.methods.agent.session.delete, { sessionId: "mock-existing-chat" })).rejects.toThrow(/active session operation/);
      release!();
      await loading;
    });
  });

  it("counts a session it no longer has as deleted", async () => {
    const backend = new MockQwenBackend();
    const request = vi.spyOn(backend, "apiRequest");
    await withAgent(createAcpAgentApp({ backend }), async (agent) => {
      await agent.request(acp.methods.agent.session.delete, { sessionId: "qwen_0123456789ab" });
      expect(request).not.toHaveBeenCalled();
    });
  });

  it("names an attached file as it is called, not as its address spells it", async () => {
    const backend = new MockQwenBackend();
    const upload = vi.spyOn(backend, "uploadFile");
    await withAgent(createAcpAgentApp({ backend }), async (agent, updates) => {
      const { ask } = await openSession(agent, updates);
      await ask([{ type: "resource", resource: { uri: "file:///tmp/my%20report.pdf", blob: "aGk=", mimeType: "application/pdf" } }]);
      expect(upload).toHaveBeenCalledWith(expect.objectContaining({ name: "my report.pdf" }));
    });
  });
});

/** A localhost stand-in for Chrome's DevTools address. */
async function fakeCdp(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ Browser: "Chrome/1.0" })));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => void server.close() };
}

it("fills the ACP pickers from the Chrome named with --cdp", async () => {
  const cdp = await fakeCdp();
  const backend = Object.assign(new MockQwenBackend(), { kind: "browser" }) as unknown as MockQwenBackend;
  backend.listChats = async () => [{ id: "web-chat-1", title: "from the web", chatType: "t2t" }];
  try {
    await withAgent(createAcpAgentApp({ backend, cdpUrl: cdp.url }), async (agent) => {
      const session = await agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] });
      expect(JSON.stringify(optionOf(session.configOptions, "chat"))).toContain("web-chat-1");
    });
  } finally {
    cdp.close();
  }
});

/** Captures what an in-process CLI run prints, and keeps it from ending the test process. */
function capture() {
  const seen = { out: "", err: "", all: "" };
  const add = (key: "out" | "err", text: string) => {
    const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
    seen[key] += plain;
    seen.all += plain;
  };
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (add("out", String(chunk)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (add("err", String(chunk)), true));
  vi.spyOn(console, "log").mockImplementation((...args) => add("out", `${args.join(" ")}\n`));
  vi.spyOn(console, "error").mockImplementation((...args) => add("err", `${args.join(" ")}\n`));
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  return { seen, exit };
}

/** A pipe (or, with `tty`, a keyboard) in place of standard input. */
function stdin(tty = false) {
  const input = Object.assign(new PassThrough(), { isTTY: tty });
  vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
  return input;
}

describe("CLI", () => {
  let errorListeners: Function[] = [];
  beforeEach(() => {
    errorListeners = process.stdout.listeners("error");
  });
  afterEach(() => {
    process.exitCode = undefined;
    for (const listener of process.stdout.listeners("error")) {
      if (!errorListeners.includes(listener)) process.stdout.off("error", listener as (err: Error) => void);
    }
    const mocked = ["backends", "openai/server", "acp/server", "cli/terminal", "qwen/quota-server", "qwen/accounts", "browser/daemon"];
    for (const module of mocked) vi.doUnmock(`../src/${module}.js`);
    vi.resetModules();
  });

  /** Replaces the browser backends with what `backendFor` makes; returns the options each was made with. */
  async function browsers(backendFor: (service: HarnessProvider) => MockQwenBackend = () => new MockQwenBackend(), extra: object = {}) {
    const made: Array<{ service?: HarnessProvider; cdpUrl?: string; headless?: boolean }> = [];
    const real = await vi.importActual<typeof import("../src/backends.js")>("../src/backends.js");
    vi.doMock("../src/backends.js", () => ({
      ...real,
      createBrowserBackend: (opts: { service?: HarnessProvider }) => {
        made.push(opts);
        return Object.assign(backendFor(opts.service ?? "qwen"), { kind: "browser", close: async () => {} });
      },
      ...extra,
    }));
    vi.stubEnv("CHATRIG_MOCK_BACKEND", "0");
    return made;
  }

  it("resumes a chat of one service with a model of another, through the same Chrome address", async () => {
    const made = await browsers((service) => serviceMock(service, service === "gemini" ? ["c_0123abcd"] : []));
    const { seen } = capture();
    await runCli(["run", "hello", "--resume", "c_0123abcd", "-m", "qwen4-max", "--cdp", "http://127.0.0.1:1", "--cwd", home, "--output-format", "json"]);
    await vi.waitFor(() => expect(seen.out + seen.err).toMatch(/"type": "result"|Error/));
    expect(JSON.parse(seen.out).text).toContain("Mock response from qwen4-max");
    expect(made).toContainEqual(expect.objectContaining({ service: "gemini", cdpUrl: "http://127.0.0.1:1" }));
  });

  it("gives another service of the account in use the --cdp Chrome, in ACP too", async () => {
    const made = await browsers();
    const real = await vi.importActual<typeof import("../src/qwen/accounts.js")>("../src/qwen/accounts.js");
    let pool: AccountPool | undefined;
    vi.doMock("../src/qwen/accounts.js", () => ({
      ...real,
      AccountPool: class extends real.AccountPool {
        constructor(...args: ConstructorParameters<typeof AccountPool>) {
          super(...args);
          pool = this;
        }
      },
    }));
    vi.doMock("../src/browser/daemon.js", () => ({ ensureHelperDaemon: async () => {}, quotaPort: () => 0 }));
    const input = stdin();
    vi.spyOn(process, "stdout", "get").mockReturnValue(new PassThrough() as unknown as typeof process.stdout);
    for (const name of ["log", "info", "warn", "debug"] as const) vi.spyOn(console, name).mockImplementation(() => {});
    vi.resetModules();
    const { runAcpServer } = await import("../src/acp/server.js");
    const running = runAcpServer({ defaultModel: "qwen3.7-plus", cdpUrl: "http://127.0.0.1:1" });
    pool!.get("default", "chatgpt");
    pool!.get("work", "chatgpt");
    input.end();
    await running;
    expect(made[1]).toMatchObject({ account: "default", cdpUrl: "http://127.0.0.1:1" });
    expect(made[2].cdpUrl).toBeUndefined();
  });

  it("keeps the text of successive steps and the thoughts on lines of their own", async () => {
    const call = '<local_tool_call>\n{"name":"list_dir","arguments":{"path":"."}}\n</local_tool_call>';
    await browsers(() => new MockQwenBackend([{ thought: "a", answer: `Looking.${call}` }, { thought: "b", answer: "Done." }]));
    const { seen } = capture();
    await runCli(["run", "go", "--cwd", home]);
    await vi.waitFor(() => expect(seen.out).toContain("Done.\n"));
    expect(seen.out).toBe("Looking.\nDone.\n");
    expect(seen.all).toContain("[thinking] b\nDone.");
  });

  /** A turn that is interrupted with Ctrl+C as soon as it starts. */
  function interrupted() {
    const before = process.listeners("SIGINT");
    const turns: string[] = [];
    const backend = new MockQwenBackend();
    backend.streamTurn = async (params) => {
      turns.push(params.content);
      for (const listener of process.listeners("SIGINT")) if (!before.includes(listener)) listener("SIGINT");
      return { chatId: params.chatId, answer: "", thought: "", aborted: true };
    };
    return { backend, turns };
  }

  it.each(["text", "json"])("exits 130 when a one-shot %s run is cancelled", async (format) => {
    const { backend } = interrupted();
    await browsers(() => backend);
    const { seen } = capture();
    await runCli(["run", "go", "--cwd", home, "--output-format", format]);
    await vi.waitFor(() => expect(seen.all).toMatch(/cancelled/));
    await tick();
    expect(process.exitCode).toBe(130);
  });

  it("stops a piped chat at Ctrl+C", async () => {
    const { backend, turns } = interrupted();
    await browsers(() => backend);
    const input = stdin();
    const { seen } = capture();
    input.end("one\ntwo\n");
    await runCli(["chat", "--cwd", home]);
    await vi.waitFor(() => expect(seen.all).toContain("cancelled"));
    await tick();
    await tick();
    expect(turns).toHaveLength(1);
    expect(process.exitCode).toBe(130);
  });

  it("cancels /compact with Ctrl+C and leaves no handler behind", async () => {
    const input = stdin();
    capture();
    const before = process.listeners("SIGINT");
    const added = () => process.listeners("SIGINT").filter((l) => !before.includes(l));
    const session = {
      cwd: home,
      compactNow: (signal?: AbortSignal) => new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("Compaction cancelled.")), { once: true });
      }),
    };
    const done = chat(session as unknown as AgentSession, async () => {});
    input.end("/compact\n");
    await vi.waitFor(() => expect(added()).toHaveLength(1));
    added()[0]("SIGINT");
    await done;
    expect(added()).toEqual([]);
  });

  it.each([["chatgpt-new-0123", false], ["0123-real", true]])("suggests resuming chat %s only if the service knows it", async (chatId, offered) => {
    const input = stdin(true);
    const { seen } = capture();
    const done = chat({ cwd: home, chatId, model: "gpt-6.2", mode: "plan", account: "default" } as unknown as AgentSession, async () => {});
    await tick();
    input.write("/exit\n");
    await done;
    expect(seen.err.includes("--resume")).toBe(offered);
  });

  it("ends quietly when standard output is closed", async () => {
    vi.stubEnv("CHATRIG_MOCK_BACKEND", "1");
    const { seen, exit } = capture();
    await runCli(["run", "hello", "--cwd", home]);
    await vi.waitFor(() => expect(seen.out).toContain("Mock response"));
    const added = process.stdout.listeners("error").filter((l) => !errorListeners.includes(l));
    expect(added).toHaveLength(1);
    (added[0] as (err: Error) => void)(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(exit).toHaveBeenCalled();
  });

  /** Runs a command that must be refused, and returns what it printed to standard error. */
  async function refused(args: string[]) {
    const { seen, exit } = capture();
    await runCli(args);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 1_000 });
    return seen.err;
  }

  it.each([
    ["--max-steps", ["run", "hi", "--max-steps", "ten"]],
    ["--max-steps", ["acp", "--max-steps", "0"]],
    ["--days", ["usage", "qwen", "--days", "week"]],
    ["--page", ["chats", "qwen", "--page", "0"]],
    ["--limit", ["chats", "qwen", "--limit", "-1"]],
    ["--port", ["serve", "--port", "80x"]],
    ["--port", ["quota-server", "--port", "70000"]],
    ["--resume", ["run", "hi", "--resume", ""]],
    ["--resume", ["acp", "--resume", " "]],
    ["--resume or --continue", ["--resume", "x", "--continue", "acp"]],
    ["--refresh or --offline", ["models", "qwen", "--refresh", "--offline"]],
    ["--web-mode", ["run", "hi", "-m", "gemini-4-hydrogen", "--web-mode", "artifacts"]],
    ["--mode", ["compare", "-m", "qwen,claude", "--mode", "yolo", "hi"]],
  ])("refuses a bad %s: chatrig %j", async (message, args) => {
    await browsers();
    vi.doMock("../src/openai/server.js", () => ({ OpenAiProxyServer: class {
      start = () => Promise.reject(new Error("started"));
    } }));
    vi.doMock("../src/acp/server.js", () => ({ runAcpServer: async () => {} }));
    vi.doMock("../src/qwen/quota-server.js", () => ({ startQuotaServer: async () => ({ url: "http://127.0.0.1:0" }) }));
    vi.doMock("../src/cli/terminal.js", async () => ({
      ...(await vi.importActual<object>("../src/cli/terminal.js")), compare: async () => {},
    }));
    const args2 = args[0] === "run" ? [...args, "--cwd", home] : args;
    expect(await refused(args2)).toContain(message);
  });

  it.each([["run", "hi", "-w"], ["compare", "hi", "-m", "qwen,claude", "-w"]])("refuses a folder that is not there: %s", async (...args) => {
    await browsers();
    vi.doMock("../src/cli/terminal.js", async () => ({
      ...(await vi.importActual<object>("../src/cli/terminal.js")), compare: async () => {},
    }));
    const missing = path.join(home, "nowhere");
    expect(await refused([...args, missing])).toContain(missing);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("serves on a free port when asked for port 0", async () => {
    await browsers();
    let port: number | undefined;
    vi.doMock("../src/openai/server.js", () => ({ OpenAiProxyServer: class {
      constructor(opts: { port: number }) {
        port = opts.port;
      }
      start = async () => ({ baseUrl: "http://127.0.0.1:1/v1" });
    } }));
    capture();
    const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
    try {
      await runCli(["serve", "--port", "0"]);
      await vi.waitFor(() => expect(port).toBeDefined());
      expect(port).toBe(0);
      await tick();
    } finally {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const listener of process.listeners(signal)) if (!before[signal].includes(listener)) process.off(signal, listener);
      }
    }
  });

  it("starts compare with web search when asked", async () => {
    await browsers();
    const searching: boolean[] = [];
    vi.doMock("../src/cli/terminal.js", async () => ({
      ...(await vi.importActual<object>("../src/cli/terminal.js")),
      compare: async (models: string[], _prompt: string, _json: boolean, create: (model: string) => AgentSession) => {
        searching.push(...models.map((model) => create(model).autoSearch));
      },
    }));
    capture();
    await runCli(["compare", "-m", "qwen,claude", "--search", "--mode", "plan", "hi"]);
    await vi.waitFor(() => expect(searching).toEqual([true, true]));
  });

  it("exits 1 when every service fails", async () => {
    await browsers(() => {
      const backend = new MockQwenBackend();
      backend.listModels = async () => {
        throw new Error("not signed in");
      };
      return backend;
    });
    const { seen } = capture();
    await runCli(["models", "--refresh"]);
    await vi.waitFor(() => expect(seen.err).toContain("Claude"));
    await tick();
    expect(process.exitCode).toBe(1);
  });

  it("takes Qwen's reasoning models in compare", () => {
    expect(comparisonModels("qwq-32b,qvq-72b")).toEqual(["qwq-32b", "qvq-72b"]);
  });

  it.each([
    ["qwen", "Tab is on login page (https://chat.qwen.ai/auth).", "signed-out"],
    ["qwen", "HTTP 401 from /api/v2/chats/", "signed-out"],
    ["qwen", "fetch failed", "unconfirmed"],
    ["qwen", "Verification challenge visible in browser window.", "unconfirmed"],
    ["chatgpt", "Sign in to ChatGPT: run `chatrig login chatgpt`.", "signed-out"],
    ["claude", "page.goto: Timeout 30000ms exceeded.", "unconfirmed"],
    ["gemini", "Sign in to Gemini: run `chatrig login gemini`.", "unconfirmed"],
    ["gemini", "Sign in to Gemini: run `chatrig login gemini`.", "signed-out", true],
  ] as const)("status says of %s '%s' that it is %s", async (service, reason, auth, signedOut?) => {
    const cdp = await fakeCdp();
    const made: Array<{ headless?: boolean }> = [];
    await browsers(undefined, {
      backendInScope: (opts: { headless?: boolean }) => {
        made.push(opts);
        return { checkAuthStatus: async () => ({ authenticated: false, reason, signedOut }), close: async () => {} };
      },
    });
    const { seen } = capture();
    try {
      await runCli(["status", service, "--check", "--json", "--cdp", cdp.url, "--headless"]);
      await vi.waitFor(() => expect(seen.out).toContain('"services"'));
      expect(JSON.parse(seen.out).services[0].auth).toBe(auth);
      expect(made[0]).toMatchObject({ headless: true });
    } finally {
      cdp.close();
    }
  });

  it("shows no remaining share for an account that has signed out", async () => {
    saveLimitsCache({ pools: [{ total: 100, balance: 40 }], errors: [] } as never);
    markSignedOut();
    const { seen } = capture();
    await runCli(["accounts", "--json"]);
    await vi.waitFor(() => expect(seen.out).toContain('"failover"'));
    const [row] = JSON.parse(seen.out).qwen;
    expect(row).toMatchObject({ signedIn: false, signedOutAt: expect.any(String) });
    expect(row.sharedPoolLeft).toBeUndefined();
  });
});

it("does not take a property every object has for a permission mode", () => {
  expect(normalizePermissionMode("constructor")).toBeUndefined();
  expect(normalizePermissionMode("toString")).toBeUndefined();
});

describe("proxy: translating a conversation", () => {
  const tool = { type: "function", function: { name: "get_weather", parameters: { type: "object" } } };
  const toolCall = (city: string) => `<local_tool_call>\n{"name":"get_weather","arguments":{"city":"${city}"}}\n</local_tool_call>`;

  /** A proxy over the mock with scripted replies, and what the mock was asked. */
  async function proxy(scripted?: ConstructorParameters<typeof MockQwenBackend>[0]) {
    const backend = new MockQwenBackend(scripted);
    const asked: QwenStreamTurnParams[] = [];
    const turn = backend.streamTurn.bind(backend);
    backend.streamTurn = (params, callbacks, signal) => {
      asked.push(params);
      return turn(params, callbacks, signal);
    };
    const created = vi.spyOn(backend, "createChat");
    const { port } = await serve({ backend });
    const post = async (body: Record<string, unknown>) => {
      const reply = await raw(port, { body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }) });
      return { status: reply.status, text: reply.body, json: body.stream ? undefined : JSON.parse(reply.body) };
    };
    return { backend, asked, created, post, port };
  }

  it("offers no tools when tool_choice is none", async () => {
    const { asked, post } = await proxy([{ answer: toolCall("Riga") }]);
    const { json } = await post({ tools: [tool], tool_choice: "none" });
    expect(asked[0].content).not.toContain("get_weather");
    expect(json.choices[0]).toMatchObject({ finish_reason: "stop" });
    expect(json.choices[0].message.tool_calls).toBeUndefined();
  });

  it("gives the tool calls of different replies different ids", async () => {
    const { post } = await proxy([{ answer: toolCall("Riga") }, { answer: toolCall("Oslo") }]);
    const id = async () => (await post({ tools: [tool] })).json.choices[0].message.tool_calls[0].id;
    expect(await id()).not.toBe(await id());
  });

  it.each([false, true])("keeps one call when parallel_tool_calls is false (stream %s)", async (stream) => {
    const { post } = await proxy([{ answer: `${toolCall("Riga")}\n${toolCall("Oslo")}` }]);
    const { text } = await post({ tools: [tool], parallel_tool_calls: false, stream });
    expect(text).toContain("Riga");
    expect(text).not.toContain("Oslo");
  });

  it.each([false, true])("shows a tool call it cannot read (stream %s)", async (stream) => {
    const { post } = await proxy([{ answer: '<local_tool_call>\n{"name": "get_weather", "arguments": {"city": }\n</local_tool_call>' }]);
    const { text } = await post({ tools: [tool], stream });
    expect(text).toContain("get_weather");
    expect(text).toContain('finish_reason\\":\\"stop\\"'.replaceAll("\\", ""));
  });

  it("reads input_text parts and refuses parts it cannot send", async () => {
    const { asked, post } = await proxy();
    expect((await post({ messages: [{ role: "user", content: [{ type: "input_text", text: "typed as input_text" }] }] })).status).toBe(200);
    expect(asked[0].content).toContain("typed as input_text");
    for (const type of ["file", "input_file", "input_audio", "video_url"]) {
      const reply = await post({ messages: [{ role: "user", content: [{ type: "text", text: "see this" }, { type }] }] });
      expect(reply.status).toBe(400);
      expect(reply.text).toContain(type);
    }
  });

  it.each([
    ["an empty conversation", { messages: [{ role: "user", content: "" }] }],
    ["tools that are not a list", { tools: tool }],
    ["more than one choice", { n: 2 }],
  ])("answers 400 to %s without creating a chat", async (_name, body) => {
    const { created, post } = await proxy();
    expect((await post(body)).status).toBe(400);
    expect(created).not.toHaveBeenCalled();
  });

  it("keeps call ids and old function results in the history it sends", async () => {
    const { asked, post } = await proxy();
    await post({
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_abc", content: "sunny" },
        { role: "function", name: "get_time", content: "noon" },
      ],
    });
    expect(asked[0].content).toMatch(/<local_tool_call>\n\{"id":"call_abc"/);
    expect(asked[0].content).toMatch(/<local_tool_response>\n\{"name":"get_time","output":"noon"\}/);
  });

  it.each([false, true])("returns generated images (stream %s)", async (stream) => {
    const { post } = await proxy();
    const { text } = await post({ stream, messages: [{ role: "user", content: "[GENERATE_IMAGE] a red circle" }] });
    expect(text).toContain("![generated image](");
  });

  it.each([
    ["thinking: false", { thinking: false }, "qwen3.7-plus", "disabled"],
    ["a disabled thinking block", { thinking: { type: "disabled" } }, "qwen3.7-plus", "disabled"],
    ["nothing on Qwen Web", {}, "qwen3.7-plus", "enabled"],
    ["nothing on ChatGPT", {}, "gpt-6.2", "auto"],
    ["low effort on Claude", { reasoning_effort: "low" }, "claude-sonnet-5-5", "auto"],
    ["high effort on Gemini", { reasoning_effort: "high" }, "gemini-4-hydrogen", "enabled"],
  ])("maps %s", async (_name, body, model, thinking) => {
    const { asked, post } = await proxy();
    await post({ model, ...body });
    expect(asked[0].thinking).toBe(thinking);
  });

  it("totals the tokens the service counted apart", async () => {
    const { backend, post } = await proxy();
    backend.streamTurn = async (params) => ({ chatId: params.chatId, answer: "ok", thought: "", usage: { input_tokens: 3, output_tokens: 4 } });
    expect((await post({})).json.usage).toEqual({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  });

  it.each([
    ["a used-up limit", new QwenApiError(`${QWEN_LIMIT_REACHED_PREFIX} try tomorrow`), 429],
    ["an overloaded service", new QwenApiError("The model is overloaded"), 503],
    ["too many requests", new QwenApiError("HTTP 429 too many requests"), 429],
  ])("answers %s with %i", async (_name, error, status) => {
    const { backend, post } = await proxy();
    backend.streamTurn = async () => {
      throw error;
    };
    expect((await post({})).status).toBe(status);
  });

  const image = (url: string) => ({ messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url } }] }] });

  it("answers 400 to an image it cannot read, before creating a chat", async () => {
    const { created, post } = await proxy();
    expect((await post(image("ftp://example.com/a.png"))).status).toBe(400);
    expect(created).not.toHaveBeenCalled();
  });

  it("does not blame the request when the upload is what failed", async () => {
    const { backend, post } = await proxy();
    backend.uploadFile = async () => {
      throw new AuthRequiredError("signed out");
    };
    expect((await post(image("data:image/png;base64,aGk="))).status).toBe(401);
  });

  it("stops downloading an image that is too large", async () => {
    const source = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      for (let i = 0; i < 21; i++) res.write(Buffer.alloc(1024 * 1024));
      // Never ends: only a reader that counts as it goes can answer.
    });
    await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
    const { port } = source.address() as { port: number };
    try {
      const { post } = await proxy();
      const reply = await post(image(`http://127.0.0.1:${port}/a.png`));
      expect(reply.status).toBe(400);
      expect(reply.text).toContain("20 MB");
    } finally {
      source.closeAllConnections();
      source.close();
    }
  });

  it("stops while a reply is still being written", async () => {
    const backend = new MockQwenBackend();
    let started = false;
    let aborted = false;
    backend.streamTurn = async (params, _callbacks, signal) => {
      started = true;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      aborted = true;
      return { chatId: params.chatId, answer: "", thought: "", aborted: true };
    };
    const server = new OpenAiProxyServer({ backend, port: 0 });
    const { port } = await server.start();
    const reply = raw(port, { body: hello }).catch(() => undefined);
    await vi.waitFor(() => expect(started).toBe(true));
    await server.stop();
    expect(aborted).toBe(true);
    await reply;
  });
});

describe("proxy: text arguments of XML calls", () => {
  const xml = "<local_tool_call>\n<function=note>\n<parameter=text>42</parameter>\n<parameter=count>3</parameter>\n</function>\n</local_tool_call>";
  const parameters = { type: "object", properties: { text: { type: "string" }, count: { type: "integer" } } };
  const answering = () => new (class extends MockQwenBackend {
    override async streamTurn(params: QwenStreamTurnParams): Promise<QwenTurnResult> {
      return { chatId: params.chatId, answer: xml, thought: "", aborted: false } as unknown as QwenTurnResult;
    }
  })();

  it.each([
    ["a function tool", { type: "function", function: { name: "note", parameters } }],
    ["a bare tool", { name: "note", parameters }],
  ])("keeps a number-like text argument of %s as text", async (_name, tool) => {
    const { port } = await serve({ backend: answering() });
    const reply = await raw(port, { body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], tools: [tool] }) });
    const calls = JSON.parse(reply.body).choices[0].message.tool_calls;
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ text: "42", count: 3 });
  });
});

describe("proxy: a client that leaves during chat creation", () => {
  it("cancels the creation", async () => {
    let seen: AbortSignal | undefined;
    let creating = false;
    const backend = new (class extends MockQwenBackend {
      override createChat(_model: string, _type?: unknown, _project?: string, signal?: AbortSignal): Promise<string> {
        creating = true;
        seen = signal;
        return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
    })();
    const { port } = await serve({ backend });
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", agent: false });
    req.on("error", () => {});
    req.end(hello);
    await vi.waitFor(() => expect(creating).toBe(true));
    req.destroy();
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
  });
});

describe("status run from the sources", () => {
  it("names a launcher that is there", async () => {
    vi.stubEnv("CHATRIG_MOCK_BACKEND", "1");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    await status(undefined, {});
    const launcher = /Local ACP command: (.+) acp/.exec(lines.join("\n"))![1];
    expect(fs.existsSync(launcher)).toBe(true);
  });
});

describe("login --all", () => {
  it("goes on to the other services after one times out", async () => {
    const real = await vi.importActual<typeof import("../src/backends.js")>("../src/backends.js");
    const config = await vi.importActual<typeof import("../src/config.js")>("../src/config.js");
    const tried: string[] = [];
    vi.resetModules();
    vi.doMock("../src/backends.js", () => ({
      ...real,
      backendInScope: () => {
        let service = "";
        return {
          openLoginWindow: async () => void tried.push((service = currentService())),
          waitForSignIn: async () => service !== "gemini" && service !== "claude",
          getUsageLimits: async () => ({ pools: [], errors: [] }),
          close: async () => {},
        };
      },
    }));
    vi.stubEnv("CHATRIG_HEADLESS", "0");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { login } = await import("../src/cli/login.js");
    // The mocked module graph has its own config, which knows the service in scope.
    const fresh = await import("../src/config.js");
    const currentService = () => fresh.currentProvider();
    try {
      await expect(login(undefined, { all: true, local: true, timeout: "1" })).rejects.toThrow(/Gemini.*Claude/s);
      expect(tried).toEqual([...config.SERVICES]);
    } finally {
      vi.doUnmock("../src/backends.js");
      vi.resetModules();
    }
  });
});

describe("--continue with --project", () => {
  it("continues the latest chat of the project", async () => {
    const mock = await vi.importActual<typeof import("../src/qwen/protocol.js")>("../src/qwen/protocol.js");
    const real = await vi.importActual<typeof import("../src/backends.js")>("../src/backends.js");
    const asked: string[] = [];
    vi.resetModules();
    vi.doMock("../src/backends.js", () => ({
      ...real,
      createBrowserBackend: () => {
        const backend = new mock.MockQwenBackend();
        const history = backend.getChatHistory.bind(backend);
        return Object.assign(backend, {
          close: async () => {},
          getUsageLimits: async () => ({ pools: [], errors: [] }),
          getChatHistory: (id: string) => {
            asked.push(id);
            return history("mock-existing-chat");
          },
          listChats: async () => [{ id: "outside", title: "o", chatType: "t2t" }],
          projectsApi: { chats: async (id: string) => (id === "p1" ? [{ id: "in-project", title: "i", chatType: "t2t" }] : []) },
        });
      },
    }));
    vi.doMock("../src/browser/daemon.js", () => ({ ensureHelperDaemon: async () => {}, quotaPort: () => 0 }));
    vi.stubEnv("CHATRIG_MOCK_BACKEND", "0");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    let errors = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    try {
      await runCli(["run", "hello", "--continue", "--project", "p1", "--cwd", home, "--output-format", "json"]);
      await vi.waitFor(() => expect(asked).toEqual(["in-project"]));
    } finally {
      vi.doUnmock("../src/backends.js");
      vi.doUnmock("../src/browser/daemon.js");
      vi.resetModules();
    }
  });
});
