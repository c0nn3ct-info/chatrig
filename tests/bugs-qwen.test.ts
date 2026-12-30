import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastBrowserActivity } from "../src/browser/activity.js";
import { quotaPort } from "../src/browser/daemon.js";
import { loginDisplay } from "../src/browser/login-display.js";
import { inService, SERVICES } from "../src/config.js";
import { knownExhausted, signedInAccounts } from "../src/qwen/accounts.js";
import { readSessionSnapshot, writeSessionSnapshot } from "../src/qwen/direct-client.js";
import { markSignedOut, saveLimitsCache, type QwenUsageLimits } from "../src/qwen/limits.js";

// Chrome is faked: the backend and the quota server get `mockAcquireBrowser`, while the broker's own tests use the
// real module and launch a shell script that only sleeps.
const mockAcquireBrowser = vi.fn();
vi.mock("../src/browser/broker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/browser/broker.js")>()),
  acquireBrowser: (...args: unknown[]) => mockAcquireBrowser(...args),
}));

const { BrowserQwenBackend } = await import("../src/qwen/browser-backend.js");
const { createQuotaServer } = await import("../src/qwen/quota-server.js");
const broker = await vi.importActual<typeof import("../src/browser/broker.js")>("../src/browser/broker.js");

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bugs-qwen-"));
  vi.stubEnv("CHATRIG_HOME", home);
  for (const name of ["CHATRIG_ACCOUNT", "CHATRIG_PROVIDER", "CHATRIG_CDP_URL", "CHATRIG_CHROME_PATH", "CHATRIG_QUOTA_PORT", "CHATRIG_HEADLESS"]) {
    vi.stubEnv(name, "");
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  mockAcquireBrowser.mockReset();
  fs.rmSync(home, { recursive: true, force: true });
});

const json = (body: unknown) => Response.json(body);
const params = { chatId: "c", parentId: "p0", model: "qwen3.7-plus", content: "hi", thinking: "disabled" as const, autoSearch: false };
const reply = () => new Response(
  'data: {"response.created":{"chat_id":"c","response_id":"r"}}\n\ndata: {"choices":[{"delta":{"role":"assistant","content":"OK","phase":"answer","status":"finished"}}],"response_id":"r"}\n\n',
  { status: 200, headers: { "content-type": "text/event-stream" } },
);

/** A Qwen tab whose in-page `fetch` is `fetchImpl`; `evaluate` runs the page functions here. */
function fakeBrowser(fetchImpl: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const location = { href: "https://chat.qwen.ai/", pathname: "/" };
  const window = {
    location,
    history: { replaceState: () => {} },
    localStorage: { getItem: () => null },
    fetch: async (url: string, init?: RequestInit) => fetchImpl(String(url), init),
  };
  const document = { readyState: "complete", querySelector: (): unknown => null };
  const page = {
    isClosed: () => false,
    url: () => location.href,
    waitForLoadState: async () => {},
    waitForFunction: async () => {},
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
      const globals = globalThis as Record<string, unknown>;
      const previous = { window: globals.window, document: globals.document };
      Object.assign(globals, { window, document });
      try {
        return await fn(arg);
      } finally {
        Object.assign(globals, previous);
      }
    },
  };
  const context = { pages: () => [page], newPage: async () => page, cookies: async (): Promise<unknown[]> => [] };
  const browser = { isConnected: () => true, contexts: () => [context], close: async () => {} };
  const acquired = { browser, cdpUrl: "http://127.0.0.1:9999", launchedNew: false, close: async () => {} };
  return { window, document, page, context, acquired };
}

/** Qwen's captcha is on the page while `held()` says so. */
function showCaptcha(env: ReturnType<typeof fakeBrowser>, held: () => boolean): void {
  env.document.querySelector = () => (held() ? { getBoundingClientRect: () => ({ width: 300, height: 200 }) } : null);
  vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function get(port: number, requestPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: requestPath, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    }).on("error", reject);
  });
}

describe("1: feature pools and account failover", () => {
  const empty = (code: string): QwenUsageLimits => ({
    pools: [{ code, label: code, balance: 0, total: 100, perModel: [] }],
    errors: [],
  });

  it.each(["video_generation", "image_generation", "task_assistant"])("keeps an account whose %s pool is empty", (code) => {
    saveLimitsCache(empty(code));
    expect(knownExhausted("default", "qwen4-max")).toBe(false);
  });

  it("still skips an account whose model pool or usage window is empty", () => {
    saveLimitsCache(empty("model_shared_usage"));
    expect(knownExhausted("default", "qwen4-max")).toBe(true);
    inService("gemini", () => {
      saveLimitsCache(empty("gemini_weekly"));
      expect(knownExhausted("default", "gemini-auto")).toBe(true);
    });
  });
});

describe("2: cancel while a captcha holds the request", () => {
  it("gives up shortly after the abort in a visible window", { timeout: 3_000 }, async () => {
    let sent = false;
    const env = fakeBrowser(() => {
      sent = true;
      return new Promise<Response>(() => {}); // ignores the abort, as the captcha does
    });
    showCaptcha(env, () => sent);
    mockAcquireBrowser.mockResolvedValue({ ...env.acquired, headless: false });
    const backend = new BrowserQwenBackend();
    backend.stallCheckMs = 5;
    backend.abortGraceMs = 20;
    const controller = new AbortController();
    const turn = backend.streamTurn(params, { onNotice: () => controller.abort() }, controller.signal);
    await expect(turn).resolves.toMatchObject({ aborted: true });
  });
});

/** Whether any process of the group that `pid` leads is still there. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A stand-in for Chrome that never opens its debugging port; like a wrapper script, it has a child of its own. */
function silentChrome(seconds: number): void {
  const script = path.join(home, "silent-chrome.sh");
  fs.writeFileSync(script, `#!/bin/sh\nsleep ${seconds} &\nwait\n`, { mode: 0o755 });
  vi.stubEnv("CHATRIG_CHROME_PATH", script);
}

function launchWithSignal(signal: AbortSignal) {
  const scope: { env: NodeJS.ProcessEnv; signal: AbortSignal; chrome?: ChildProcess } = { env: process.env, signal };
  const launch = loginDisplay.run(scope, () => broker.acquireBrowser({ headless: false }));
  return { launch, scope };
}

describe.skipIf(process.platform === "win32")("3: a Chrome that never becomes ready", () => {
  const started: number[] = [];
  afterEach(() => {
    for (const pid of started.splice(0)) if (groupAlive(pid)) process.kill(-pid, "SIGKILL");
  });

  it("is stopped, with its helpers, when the launch is cancelled", async () => {
    silentChrome(30);
    const controller = new AbortController();
    const { launch, scope } = launchWithSignal(controller.signal);
    await vi.waitFor(() => expect(scope.chrome?.pid).toBeDefined());
    const pid = scope.chrome!.pid!;
    started.push(pid);
    controller.abort(new Error("cancelled"));
    await expect(launch).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(groupAlive(pid)).toBe(false));
  });

  it("is stopped when CDP misses its deadline", async () => {
    silentChrome(8);
    const kill = vi.spyOn(process, "kill");
    vi.stubGlobal("fetch", async () => { throw new Error("connection refused"); });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const failed = expect(broker.acquireBrowser({ headless: false })).rejects.toThrow("did not become ready");
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    vi.useRealTimers();
    const target = kill.mock.calls.find(([, signal]) => signal === "SIGTERM")?.[0];
    expect(target).toBeLessThan(0);
    started.push(-target!);
    await vi.waitFor(() => expect(groupAlive(-target!)).toBe(false));
  });
});

describe("4: the daemon's limit reads and browser activity", () => {
  it("does not count a usage-bar poll through the running Chrome as activity", async () => {
    fs.writeFileSync(path.join(home, "browser.json"), JSON.stringify({ cdpUrl: "http://127.0.0.1:9999", port: 9999 }));
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      String(url).startsWith("http://127.0.0.1:9999") ? json({ Browser: "fake" }) : realFetch(url, init));
    const env = fakeBrowser((url) => json({
      success: true,
      data: url.includes("credits/query") ? { entitlements: [{ entitlementCode: "model_shared_usage", balance: 1, total: 2 }] } : {},
    }));
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const server = createQuotaServer();
    try {
      expect(await get(await listen(server), "/t3/quota")).toBe(200);
    } finally {
      server.close();
    }
    expect(mockAcquireBrowser).toHaveBeenCalled();
    expect(lastBrowserActivity()).toBe(0);
    // The same read asked for by a person or an agent still counts.
    await new BrowserQwenBackend().getUsageLimits();
    expect(lastBrowserActivity()).toBeGreaterThan(0);
  });
});

describe("5: a request target that is not a URL", () => {
  it("is answered with 400", async () => {
    const server = createQuotaServer({ fetchLimits: async () => undefined });
    try {
      const port = await listen(server);
      expect(await get(port, "//[")).toBe(400);
      expect(await get(port, "/health")).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe("6: CHATRIG_QUOTA_PORT", () => {
  const ports = () => SERVICES.map((service) => inService(service, () => quotaPort()));

  it("is the base port of the services' daemons", () => {
    expect(ports()).toEqual([8788, 8789, 8790, 8791]);
    vi.stubEnv("CHATRIG_QUOTA_PORT", "9000");
    expect(ports()).toEqual([9000, 9001, 9002, 9003]);
    vi.stubEnv("CHATRIG_QUOTA_PORT", "0");
    expect(ports()).toEqual([0, 0, 0, 0]);
  });
});

describe("7: the sign-in check over --cdp", () => {
  it("waits for the person when nobody knows whether Chrome is headless", async () => {
    let held = false;
    const env = fakeBrowser(async (url) => {
      if (url.includes("/chat/completions?")) {
        held = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
        held = false;
        return reply();
      }
      if (url.includes("/chats/new")) return json({ success: true, data: { id: "c" } });
      if (url.includes("/api/models")) return json({ data: [{ id: "qwen3.7-plus", name: "Qwen3.7-Plus" }] });
      return json({ success: true, data: {} });
    });
    showCaptcha(env, () => held);
    mockAcquireBrowser.mockResolvedValue(env.acquired); // no `headless`, as for a --cdp Chrome
    const backend = new BrowserQwenBackend({ cdpUrl: env.acquired.cdpUrl });
    backend.stallCheckMs = 5;
    const notices: string[] = [];
    await backend.completePendingCheck(2_000, (text) => notices.push(text));
    expect(notices).toEqual([expect.stringContaining("Complete it in the Chrome window")]);
  });
});

describe("8: cancel during an upload", () => {
  it("stops the OSS request and does not send it again", { timeout: 3_000 }, async () => {
    const env = fakeBrowser(() => json({
      success: true,
      data: { access_key_id: "k", access_key_secret: "s", security_token: "t", bucketname: "b", endpoint: "oss.test", file_path: "a.png", file_url: "u", file_id: "f" },
    }));
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const put = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", put);
    const controller = new AbortController();
    const upload = new BrowserQwenBackend().uploadFile({ name: "a.png", mime: "image/png", data: Buffer.from("x"), signal: controller.signal });
    const failed = expect(upload).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(put).toHaveBeenCalled());
    controller.abort();
    await failed;
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe("9: a signed-out account and a guest page load", () => {
  const snapshot = { version: 1 as const, savedAt: 1_000, cookies: [{ name: "refresh_token", value: "dead", domain: ".qwen.ai" }] };

  function tab(refreshToken: string) {
    const env = fakeBrowser(() => json({ success: true, data: { id: "c" } }));
    env.context.cookies = async () => [{ name: "refresh_token", value: refreshToken, domain: ".qwen.ai" }];
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    return new BrowserQwenBackend();
  }

  beforeEach(() => {
    writeSessionSnapshot(snapshot);
    markSignedOut(undefined, 2_000);
  });

  it("stays signed out while the refresh token is the dead one", async () => {
    await tab("dead").createChat("qwen3.7-plus");
    expect(readSessionSnapshot()!.savedAt).toBe(1_000);
    expect(signedInAccounts()).toEqual([]);
  });

  it("counts as signed in again with a new refresh token", async () => {
    await tab("new").createChat("qwen3.7-plus");
    expect(signedInAccounts()).toEqual(["default"]);
  });

  it("counts as signed in again once Qwen answers as signed in", async () => {
    const backend = tab("dead");
    await expect(backend.checkAuthStatus()).resolves.toMatchObject({ authenticated: true });
    expect(signedInAccounts()).toEqual(["default"]);
  });
});

describe("10: the Chrome launch lock", () => {
  const lock = () => path.join(home, "browser.lock");
  /** Launching past the lock then fails at once, on a Chrome that is not there. */
  const noChrome = () => vi.stubEnv("CHATRIG_CHROME_PATH", path.join(home, "missing-chrome"));
  const age = (ms: number) => {
    const then = new Date(Date.now() - ms);
    fs.utimesSync(lock(), then, then);
  };
  const deadPid = 2_147_483_646;

  it("is not taken from a live process, and the waiter fails at its deadline", async () => {
    noChrome();
    fs.writeFileSync(lock(), `${process.ppid}\n`);
    age(60_000);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const failed = expect(broker.acquireBrowser()).rejects.toThrow("still starting Chrome");
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(fs.readFileSync(lock(), "utf8")).toBe(`${process.ppid}\n`);
  });

  it("is taken over at once when its owner is gone", { timeout: 3_000 }, async () => {
    noChrome();
    fs.writeFileSync(lock(), `${deadPid}\n`);
    await expect(broker.acquireBrowser()).rejects.toThrow("non-existent binary");
    expect(fs.existsSync(lock())).toBe(false);
  });

  it("is taken over when it names no process and is old", { timeout: 3_000 }, async () => {
    noChrome();
    fs.writeFileSync(lock(), "");
    age(60_000);
    await expect(broker.acquireBrowser()).rejects.toThrow("non-existent binary");
  });

  it.skipIf(process.platform === "win32")("is left alone on release when it is no longer ours", async () => {
    silentChrome(8);
    const controller = new AbortController();
    const { launch, scope } = launchWithSignal(controller.signal);
    await vi.waitFor(() => expect(scope.chrome?.pid).toBeDefined());
    fs.writeFileSync(lock(), "another owner\n");
    controller.abort(new Error("cancelled"));
    await expect(launch).rejects.toThrow("cancelled");
    expect(fs.readFileSync(lock(), "utf8")).toBe("another owner\n");
    if (groupAlive(scope.chrome!.pid!)) process.kill(-scope.chrome!.pid!, "SIGKILL");
  });
});
