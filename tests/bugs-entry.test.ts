import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { scopedBackend } from "../src/backends.js";
import { promptPermission } from "../src/cli/terminal.js";
import { AuthRequiredError } from "../src/errors.js";
import { OpenAiProxyServer, type OpenAiServerOptions } from "../src/openai/server.js";
import { readLimitsCache } from "../src/qwen/limits.js";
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

async function withAgent(app: acp.AgentApp, run: (agent: acp.ClientContext, updates: acp.SessionUpdate[]) => Promise<void>) {
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "bugs" }).onNotification(acp.methods.client.session.update, async ({ params }) => {
    updates.push(params.update);
  });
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
