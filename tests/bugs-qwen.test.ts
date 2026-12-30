import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastBrowserActivity } from "../src/browser/activity.js";
import { quotaPort } from "../src/browser/daemon.js";
import { loginDisplay, withRemoteDisplay } from "../src/browser/login-display.js";
import { queueChatDeletions } from "../src/agent/chat-cleanup.js";
import { getHarnessPaths, inService, SERVICES } from "../src/config.js";
import { AuthRequiredError, QwenApiError, VerificationRequiredError } from "../src/errors.js";
import { AccountPool, knownExhausted, signedInAccounts } from "../src/qwen/accounts.js";
import { BrowserTabRegistry, runBrowserAction } from "../src/qwen/browser-tool.js";
import { DirectQwenClient, readSessionSnapshot, USAGE_LIMIT_REQUESTS, writeSessionSnapshot } from "../src/qwen/direct-client.js";
import { formatLimits, limitsCachePath, markSignedOut, saveLimitsCache, toT3Quota, type QwenUsageLimits } from "../src/qwen/limits.js";
import { QwenMediaJobStore } from "../src/qwen/media-jobs.js";
import { MockQwenBackend, type QwenBackend } from "../src/qwen/protocol.js";
import { formatUsageReport } from "../src/qwen/usage-ledger.js";
import { deleteChat, setChatPinned } from "../src/qwen/workspace-api.js";

// Chrome is faked: the backend and the quota server get `mockAcquireBrowser`, while the broker's own tests use the
// real module and launch a shell script that only sleeps.
const mockAcquireBrowser = vi.fn();
vi.mock("../src/browser/broker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/browser/broker.js")>()),
  acquireBrowser: (...args: unknown[]) => mockAcquireBrowser(...args),
}));

const { BrowserQwenBackend, findQwenTab } = await import("../src/qwen/browser-backend.js");
const { cleanupDeletedChats, createQuotaServer } = await import("../src/qwen/quota-server.js");
const broker = await vi.importActual<typeof import("../src/browser/broker.js")>("../src/browser/broker.js");

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bugs-qwen-"));
  vi.stubEnv("CHATRIG_HOME", home);
  for (const name of ["CHATRIG_ACCOUNT", "CHATRIG_PROVIDER", "CHATRIG_CDP_URL", "CHATRIG_QUOTA_PORT", "CHATRIG_HEADLESS"]) {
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

  // It starts real processes, which a busy machine can take seconds over.
  it("is stopped, with its helpers, when the launch is cancelled", { timeout: 20_000 }, async () => {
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

const expired = () => json({ success: false, data: { code: "Unauthorized", details: "Unauthorized" } });
const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/** A signed-in tab whose localStorage holds `token`; `server` answers everything but the renewal. */
function tokenTab(opts: {
  token: string;
  renew: () => Promise<Response> | Response;
  server: (token: string, url: string, storage: Map<string, string>) => Promise<Response> | Response;
}) {
  const storage = new Map([["token", opts.token]]);
  const renewals: string[] = [];
  const env = fakeBrowser((url, init) => {
    if (url.includes("/auths/refresh")) {
      renewals.push(url);
      return opts.renew();
    }
    return opts.server(new Headers(init?.headers).get("authorization")?.slice(7) ?? "", url, storage);
  });
  env.window.localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) } as never;
  mockAcquireBrowser.mockResolvedValue(env.acquired);
  const backend = new BrowserQwenBackend();
  backend.authRetryDelayMs = 1;
  return { backend, storage, renewals };
}

const offline = () => Promise.reject(new TypeError("Failed to fetch"));

describe("11: a token renewed by someone else after the old one expired", () => {
  it.each(["a read", "a turn"])("is picked up by %s whose own renewals fail", async (kind) => {
    let rejected = 0;
    const tab = tokenTab({
      token: "old",
      renew: offline,
      server: (token, _url, storage) => {
        if (token === "new") return kind === "a turn" ? reply() : json({ success: true, data: [] });
        // The web app's own renewal lands after our second request.
        if (++rejected === 2) storage.set("token", "new");
        return expired();
      },
    });
    if (kind === "a turn") await expect(tab.backend.streamTurn(params, {})).resolves.toMatchObject({ answer: "OK" });
    else await expect(tab.backend.apiRequest("GET", "/api/v2/projects/")).resolves.toEqual([]);
  });

  it.each(["a read", "a turn"])("is used by %s without renewing again, which would revoke it", async (kind) => {
    const tab = tokenTab({
      token: "old",
      renew: () => json({ success: true, data: { access_token: "third" } }),
      server: (token, _url, storage) => {
        if (token === "new") return kind === "a turn" ? reply() : json({ success: true, data: [] });
        storage.set("token", "new");
        return expired();
      },
    });
    if (kind === "a turn") await tab.backend.streamTurn(params, {});
    else await tab.backend.apiRequest("GET", "/api/v2/projects/");
    expect(tab.renewals).toHaveLength(0);
  });

  it.each(["a read", "a turn"])("does not call %s signed out when the renewal could not be asked for", async (kind) => {
    const tab = tokenTab({ token: "old", renew: offline, server: () => expired() });
    const run = kind === "a turn" ? tab.backend.streamTurn(params, {}) : tab.backend.apiRequest("GET", "/api/v2/projects/");
    const err = await run.then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(QwenApiError);
    expect(err).not.toBeInstanceOf(AuthRequiredError);
    expect(err!.message).toContain("could not be renewed");
  });

  it("still calls it signed out when the renewal is refused", async () => {
    const tab = tokenTab({ token: "old", renew: () => expired(), server: () => expired() });
    await expect(tab.backend.streamTurn(params, {})).rejects.toThrow(AuthRequiredError);
  });

  it("does not send an accepted request again because its answer mentions an expired token", async () => {
    let sent = 0;
    const tab = tokenTab({
      token: "good",
      renew: offline,
      server: () => {
        sent += 1;
        return json({ success: true, data: { title: "Why the token has expired", pinned: true } });
      },
    });
    await tab.backend.apiRequest("POST", "/api/v2/chats/c/pin");
    expect(sent).toBe(1);
  });
});

describe("12: a refresh token renewed by Node while Chrome is open", () => {
  const cookie = (value: string) => ({ name: "refresh_token", value, domain: ".qwen.ai" });

  /** A connected Chrome holding `old`, after which Node renews the refresh token and Chrome comes to hold `value`. */
  async function chrome(value: string) {
    const env = fakeBrowser(() => json({ success: true, data: { id: "c" } }));
    let held = "old";
    env.context.cookies = async () => [cookie(held)];
    (env.context as unknown as { addCookies(c: Array<{ value: string }>): Promise<void> }).addCookies =
      async (cookies) => void (held = cookies[0]!.value);
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    await backend.createChat("qwen3.7-plus");
    writeSessionSnapshot({ version: 1, savedAt: 1_000, cookiesChangedAt: 2_000, cookiesRotatedFrom: "old", cookies: [cookie("rotated")] });
    held = value;
    (backend as unknown as { sessionSavedAt: number }).sessionSavedAt = 0; // five minutes later
    return { backend, held: () => held };
  }

  it("is copied into Chrome instead of being overwritten by the old one", async () => {
    const tab = await chrome("old");
    await tab.backend.createChat("qwen3.7-plus");
    expect(tab.held()).toBe("rotated");
    expect(readSessionSnapshot()!.cookies[0]!.value).toBe("rotated");
  });

  it("does not replace a newer sign-in made in Chrome", async () => {
    const tab = await chrome("signed-in-again");
    await tab.backend.createChat("qwen3.7-plus");
    expect(tab.held()).toBe("signed-in-again");
    expect(readSessionSnapshot()!.cookies[0]!.value).toBe("signed-in-again");
  });

  it("is copied again when Node renews it a second time before the next save", async () => {
    const tab = await chrome("old");
    (tab.backend as unknown as { sessionSavedAt: number }).sessionSavedAt = Date.now();
    await tab.backend.createChat("qwen3.7-plus");
    expect(tab.held()).toBe("rotated");
    const renewal = (async () => Response.json({ success: true, data: { access_token: jwt(2) } }, {
      headers: { "set-cookie": "refresh_token=r2; Path=/; HttpOnly" },
    })) as unknown as typeof fetch;
    await DirectQwenClient.load(renewal)!.token(undefined, { rejected: "none" });
    await tab.backend.createChat("qwen3.7-plus");
    expect(tab.held()).toBe("r2");
    expect(readSessionSnapshot()!.cookies[0]!.value).toBe("r2");
  });
});

// One expiry for the whole run: `jwt(2)` must be the same text when a second has passed between two calls.
const JWT_EXP = Math.floor(Date.now() / 1000) + 9_000;
const jwt = (n: number) => `a.${Buffer.from(JSON.stringify({ exp: JWT_EXP, n })).toString("base64url")}.b`;
function savedSession(token = jwt(1)) {
  writeSessionSnapshot({
    version: 1, savedAt: Date.now(), token, tokenExpiresAt: Date.now() + 9_000_000,
    cookies: [{ name: "refresh_token", value: "r1", domain: ".qwen.ai" }],
  });
}

describe("13: the saved session without Chrome", () => {
  it("renews a revoked token once instead of giving up on browserless reads for six hours", async () => {
    savedSession();
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (String(url).includes("/auths/refresh")) return json({ success: true, data: { access_token: jwt(2) } });
      const ok = (init.headers as Record<string, string>).authorization === `Bearer ${jwt(2)}`;
      return ok ? json({ success: true, data: [] }) : Response.json({ success: false }, { status: 401 });
    }) as typeof fetch;
    await expect(DirectQwenClient.load(fetchImpl)!.chatApiGet("/api/v2/chats/?page=1")).resolves.toMatchObject({ status: 200 });
    expect(readSessionSnapshot()!.chatApiBlockedUntil).toBeUndefined();
  });

  it("renews once for requests made at the same time, so neither revokes the other's token", async () => {
    savedSession();
    let renewals = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (String(url).includes("/auths/refresh")) {
        const n = ++renewals + 1;
        return later(10, json({ success: true, data: { access_token: jwt(n) } }));
      }
      const ok = (init.headers as Record<string, string>).authorization === `Bearer ${jwt(renewals + 1)}` && renewals > 0;
      return json(ok ? { success: true, data: {} } : { success: false, httpCode: 401 });
    }) as typeof fetch;
    const both = await Promise.all([1, 2].map(() => DirectQwenClient.load(fetchImpl)!.accountServiceRequests(USAGE_LIMIT_REQUESTS)));
    expect(both.flat().every((r) => !r.error)).toBe(true);
    expect(renewals).toBe(1);
  });

  it("renews when a revoked token is mixed with a lost connection", async () => {
    savedSession();
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (String(url).includes("/auths/refresh")) return json({ success: true, data: { access_token: jwt(2) } });
      if (String(url).includes("agent/usage")) throw new TypeError("fetch failed");
      const ok = (init.headers as Record<string, string>).authorization === `Bearer ${jwt(2)}`;
      return json(ok ? { success: true, data: {} } : { success: false, httpCode: 401 });
    }) as typeof fetch;
    const results = await DirectQwenClient.load(fetchImpl)!.accountServiceRequests(USAGE_LIMIT_REQUESTS);
    expect(results.filter((r) => !r.error).map((r) => r.name)).toEqual(["credits", "plan"]);
  });

  it("keeps a rotated refresh token's own expiry and what it replaced", async () => {
    savedSession();
    const fetchImpl = (async () => Response.json({ success: true, data: { access_token: jwt(2) } }, {
      headers: { "set-cookie": "refresh_token=r2; Max-Age=3600; Path=/; HttpOnly" },
    })) as unknown as typeof fetch;
    await DirectQwenClient.load(fetchImpl)!.token(undefined, { rejected: jwt(1) });
    const snap = readSessionSnapshot()!;
    expect(snap.cookiesRotatedFrom).toBe("r1");
    expect(snap.cookies[0]).toMatchObject({ value: "r2" });
    expect(snap.cookies[0]!.expires).toBeGreaterThan(Date.now() / 1000 + 3000);
  });
});

/** A tab on which every request is held, as by Qwen's captcha, which ignores the abort. */
function heldTab(fetchImpl: (url: string) => Promise<Response> | Response = () => new Promise<Response>(() => {})) {
  const env = fakeBrowser((url) => fetchImpl(url));
  mockAcquireBrowser.mockResolvedValue(env.acquired);
  const backend = new BrowserQwenBackend();
  backend.abortGraceMs = 30;
  return { backend, env };
}
const abortSoon = (ms = 10) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
};
const video = { ...params, webMode: "video" as const };
const accepted = () => json({ success: true, data: { message_id: "r", messages: [{ extra: { wanx: { task_id: "job" } } }] } });

describe("14: cancel is noticed at once", () => {
  const soon = { timeout: 3_000 };

  it("by a video request Qwen holds", soon, async () => {
    await expect(heldTab().backend.streamTurn(video, {}, abortSoon())).resolves.toMatchObject({ aborted: true });
  });

  it("by a status poll Qwen holds", soon, async () => {
    const { backend } = heldTab((url) => (url.includes("/completions") ? accepted() : new Promise<Response>(() => {})));
    await expect(backend.streamTurn(video, {}, abortSoon())).resolves.toMatchObject({ aborted: true });
  });

  it("by a video request without losing the task Qwen accepted meanwhile", soon, async () => {
    const { backend } = heldTab(() => later(20, accepted()));
    backend.abortGraceMs = 500;
    await expect(backend.streamTurn(video, {}, abortSoon())).resolves.toMatchObject({ aborted: true });
    expect(await backend.listMediaJobs()).toEqual([expect.objectContaining({ taskId: "job", status: "running" })]);
  });

  it("by an upload waiting for its storage token", soon, async () => {
    const upload = heldTab().backend.uploadFile({ name: "a.png", mime: "image/png", data: Buffer.from("x"), signal: abortSoon() });
    await expect(upload).rejects.toThrow(/abort/i);
  });

  it("by a new chat for an image", soon, async () => {
    const chat = heldTab().backend.createChat("qwen3.7-plus", "t2i", undefined, abortSoon());
    await expect(chat).rejects.toThrow(/abort/i);
  });

  it("while Chrome is still starting", soon, async () => {
    mockAcquireBrowser.mockReturnValue(new Promise(() => {}));
    await expect(new BrowserQwenBackend().streamTurn(params, {}, abortSoon())).resolves.toMatchObject({ aborted: true });
  });

  it("while Qwen is asked whether the limit is reached", soon, async () => {
    const quota = 'data: {"error":{"code":"quota_limit","details":"high demand"}}\n\n';
    const { backend } = heldTab((url) => url.includes("/completions")
      ? new Response(quota, { status: 200, headers: { "content-type": "text/event-stream" } })
      : url.includes("sg-") ? new Promise<Response>(() => {}) : json({ success: true, data: {} }));
    await expect(backend.streamTurn(params, {}, abortSoon(200))).rejects.toThrow(/abort/i);
  });

  it("by the test browser tab", soon, async () => {
    const { backend, env } = heldTab();
    Object.assign(env.page, { on: () => {}, goto: () => new Promise(() => {}) });
    Object.assign(env.context, { newCDPSession: async () => { throw new Error("no CDP"); } });
    await expect(backend.browserAction("k", { action: "open", url: "http://localhost/" }, abortSoon())).rejects.toThrow(/abort/i);
  });

  it("by a page render cancelled before its tab opened", soon, async () => {
    const { backend, env } = heldTab();
    const goto = vi.fn(async () => null);
    Object.assign(env.page, { goto, close: async () => {} });
    const controller = new AbortController();
    env.context.newPage = async () => {
      controller.abort();
      return env.page;
    };
    await expect(backend.renderPage("http://localhost/", controller.signal)).rejects.toThrow(/abort/i);
    expect(goto).not.toHaveBeenCalled();
  });
});

describe("15: video and podcast jobs", () => {
  function jobs(status: (poll: number) => Response | Promise<Response>) {
    const calls = { submitted: 0, polls: 0 };
    const { backend } = heldTab((url) => {
      if (url.includes("/completions")) {
        calls.submitted += 1;
        return accepted();
      }
      return status(++calls.polls);
    });
    backend.mediaPollMs = 1;
    backend.overloadRetryDelaysMs = [1, 1];
    return { backend, calls };
  }
  const done = () => json({ success: true, data: { task_status: "success", content: "https://cdn.test/v.mp4" } });

  it("are not submitted again when Qwen is too busy to report on them", async () => {
    const run = jobs(() => Response.json({ message: "Too many requests" }, { status: 429 }));
    await expect(run.backend.streamTurn(video, {})).rejects.toThrow("429");
    expect(run.calls.submitted).toBe(1);
  });

  it("survive a status request that is lost", async () => {
    const run = jobs((n) => (n === 1 ? offline() : n === 2 ? new Response("bad gateway", { status: 502 }) : done()));
    await expect(run.backend.streamTurn(video, {})).resolves.toMatchObject({ answer: "https://cdn.test/v.mp4" });
  });

  it("report a reply without a task or a result instead of an empty answer", async () => {
    const { backend } = heldTab(() => json({ success: true, data: { message_id: "r", messages: [{}] } }));
    await expect(backend.streamTurn(video, {})).rejects.toThrow("no media task");
  });

  it("keep Chrome in use while they are polled", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const run = jobs((n) => {
      now += 60_000;
      return n < 3 ? json({ success: true, data: { task_status: "running" } }) : done();
    });
    const start = now;
    await run.backend.streamTurn(video, {});
    expect(Number(fs.readFileSync(path.join(home, "browser-activity"), "utf8"))).toBeGreaterThan(start);
  });

  it("are listed although one record is damaged", () => {
    const store = new QwenMediaJobStore(home);
    store.accept({ taskId: "a", chatId: "c", responseId: "r", chatType: "t2v", subChatType: "zaodian_generate_video" });
    fs.writeFileSync(path.join(home, "media-jobs", `${"0".repeat(64)}.json`), "");
    expect(store.list().map((j) => j.taskId)).toEqual(["a"]);
  });
});

describe("16: what a failed request says about the sign-in", () => {
  const failing = (status: number, body: string, type = "application/json") =>
    heldTab(() => new Response(body, { status, headers: { "content-type": type } })).backend;

  it("does not take the search text for a captcha", async () => {
    const err = await failing(500, "{}").apiRequest("GET", "/api/v2/chats/search?text=captcha").catch((e: Error) => e);
    expect(err).not.toBeInstanceOf(VerificationRequiredError);
  });

  it("does not take a gateway's error page for a sign-out", async () => {
    const err = await failing(502, "<html>Bad gateway. <a href=/login>Sign in</a></html>", "text/html")
      .apiRequest("GET", "/api/v2/projects/").catch((e: Error) => e);
    expect(err).not.toBeInstanceOf(AuthRequiredError);
    expect(err).toBeInstanceOf(QwenApiError);
  });
});

describe("17: ids that would address a whole collection", () => {
  it.each([".", ".."])("are refused: deleting chat %s would delete every chat", async (id) => {
    const apiRequest = vi.fn();
    await expect(deleteChat({ apiRequest } as unknown as QwenBackend, id)).rejects.toThrow("valid chat_id");
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it("finishes correcting a pin even when cancelled between the two toggles", async () => {
    const controller = new AbortController();
    let pinned = true;
    const apiRequest = vi.fn(async (_m: string, _p: string, _b: unknown, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      pinned = !pinned;
      controller.abort();
      return { pinned };
    });
    await setChatPinned({ apiRequest } as unknown as QwenBackend, "c", true, controller.signal);
    expect(pinned).toBe(true);
  });
});

describe("18: limits and statistics", () => {
  const pool = (resetAt: number): QwenUsageLimits => ({
    pools: [{ code: "gemini_5h", label: "5-hour usage", balance: 0, total: 40, resetAt, perModel: [{ model: "m", scope: "DAILY", usedPercent: 100, refreshAt: resetAt }] }],
    errors: [],
  });

  it("shows a window that has renewed since the last reading as unused", () => {
    const [account] = toT3Quota(pool(1_000), { now: 2_000 }).accounts;
    expect(account!.windows).toEqual([{ id: "pool:gemini_5h", kind: "session", label: "5-hour window 40/40", usedPercent: 0 }]);
  });

  it("starts a month's billing period on its last day when the renewal day does not exist", () => {
    const at = (month: number, day: number) => new Date(2027, month, day, 12).getTime();
    const report = formatUsageReport({
      records: [{ ts: at(2, 1), model: "m", kind: "t2t", input: 0, output: 0, cached: 0, reasoning: 0 }],
      days: 7,
      billing: { plan: { name: "Plus", price: 100, currency: "USD", unit: "MONTH", renewsAt: at(2, 31) }, creditHistory: [], errors: [] },
      now: at(2, 2),
    });
    expect(report).toContain("Billing period since 2027-02-28: 1 request from");
  });

  it("does not name Qwen Web when another service reports nothing", () => {
    expect(formatLimits({ pools: [], errors: [] })).not.toContain("Qwen");
  });

  it("replaces the cache in one step, so a reader never sees half of it", () => {
    saveLimitsCache(pool(1));
    const inode = () => fs.statSync(limitsCachePath()).ino;
    for (const write of [() => saveLimitsCache(pool(2)), () => markSignedOut()]) {
      const before = inode();
      write();
      expect(inode()).not.toBe(before);
    }
  });

  it("fails over to an account of another service that still has limits", () => {
    inService("gemini", () => {
      saveLimitsCache(pool(Date.now() + 3_600_000), Date.now(), "default");
    });
    const create = () => new MockQwenBackend();
    const pooled = new AccountPool(new MockQwenBackend(), {
      failover: true, create,
      accounts: (service) => (service === "gemini" ? ["default", "work"] : ["default"]),
    });
    expect(pooled.next({ service: "qwen", account: "default" }, "qwen3.7-plus", new Set())).toEqual({ service: "gemini", account: "work" });
  });
});

describe("19: the quota server and daemon", () => {
  it("refuses a host name a web page could have pointed at this machine", async () => {
    saveLimitsCache({ pools: [], errors: [] });
    const server = createQuotaServer({ fetchLimits: async () => undefined });
    try {
      const port = await listen(server);
      const as = (host: string) => new Promise<number>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: "/t3/quota", headers: { host }, agent: false }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode!));
        }).on("error", reject);
      });
      expect(await as("rebound.example.com:8788")).toBe(403);
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, "host.docker.internal"]) expect(await as(host)).toBe(200);
    } finally {
      server.close();
    }
  });

  it("does not count its own chat deletions as use of the browser", async () => {
    queueChatDeletions(["c1"]);
    const tab = heldTab(() => json({ success: false, data: { code: "Internal" } }));
    await cleanupDeletedChats({ stores: [], backend: async () => tab.backend });
    expect(mockAcquireBrowser).toHaveBeenCalled();
    expect(lastBrowserActivity()).toBe(0);
  });
});

describe("20: tabs", () => {
  const tab = (url: string) => ({ isClosed: () => false, url: () => url, evaluate: async () => "chatrig" }) as never;

  it("does not send requests from a site that only starts like Qwen's", async () => {
    expect(await findQwenTab([tab("https://chat.qwen.ai.example.com/")])).toBeUndefined();
  });

  it("opens no tab for an address it refuses", async () => {
    const getTab = vi.fn();
    await expect(runBrowserAction(getTab, { action: "open", url: "file:///etc/passwd" })).rejects.toThrow("http(s)");
    expect(getTab).not.toHaveBeenCalled();
  });

  it("does not put a password field's value into the snapshot", async () => {
    const field = {
      tagName: "INPUT", type: "password", value: "hunter2", innerText: "", placeholder: "",
      getBoundingClientRect: () => ({ width: 10, height: 10 }), getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
    };
    vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible", display: "block" }));
    vi.stubGlobal("document", { querySelectorAll: (s: string) => (s === "[data-qwen-ref]" ? [] : [field]), body: { innerText: "" } });
    const page = { on: () => {}, url: () => "http://localhost/", title: async () => "t", evaluate: async (fn: () => unknown) => fn() };
    const result = await runBrowserAction(async () => page as never, { action: "snapshot" });
    expect(result.text).toContain("type=password");
    expect(result.text).not.toContain("hunter2");
  });

  it("keeps the saved tabs whole while another process reads them", () => {
    const registry = new BrowserTabRegistry(path.join(home, "tabs.json"));
    registry.set("a", "1");
    const before = fs.statSync(path.join(home, "tabs.json")).ino;
    registry.set("b", "2");
    expect(fs.statSync(path.join(home, "tabs.json")).ino).not.toBe(before);
  });

  it("finds the session's tab again after Chrome was restarted", async () => {
    const stale = { isClosed: () => false, on: () => {}, goto: vi.fn(), title: async () => "old", url: () => "" };
    const env = fakeBrowser(() => json({}));
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    (backend as unknown as { sessionTabs: Map<string, unknown> }).sessionTabs.set("k", stale);
    await expect(backend.browserAction("k", { action: "snapshot" })).rejects.toThrow("No test browser tab");
  });
});

describe.skipIf(process.platform === "win32")("21: reusing and restarting Chrome", () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });
  const profile = () => getHarnessPaths().chromeProfileDir;
  const save = (pid: number, extra: object = {}) => fs.writeFileSync(path.join(home, "browser.json"), JSON.stringify({
    cdpUrl: "http://127.0.0.1:9", port: 9, pid, createdAt: new Date().toISOString(), ...extra,
  }));
  const noChrome = () => vi.stubEnv("CHATRIG_CHROME_PATH", path.join(home, "missing-chrome"));
  const answering = () => vi.stubGlobal("fetch", async () => json({ Browser: "other", webSocketDebuggerUrl: "ws://127.0.0.1:9/devtools/browser/abc" }));

  /** A process that looks like this profile's Chrome. */
  async function fakeChrome(script = "setInterval(() => {}, 1000)") {
    const child = spawn(process.execPath, ["-e", script, "--", `--user-data-dir=${profile()}`], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    await new Promise((resolve) => child.stdout!.once("data", resolve));
    return child;
  }

  it("does not connect to another profile's Chrome that took over the port", async () => {
    noChrome();
    answering();
    save(2_147_483_646);
    await expect(broker.acquireBrowser()).rejects.toThrow("non-existent binary");
  });

  it("still reuses a Chrome started through a launcher that has exited", async () => {
    noChrome();
    answering();
    save(2_147_483_646);
    fs.mkdirSync(profile(), { recursive: true });
    fs.writeFileSync(path.join(profile(), "DevToolsActivePort"), "9\n/devtools/browser/abc");
    await expect(broker.acquireBrowser()).rejects.not.toThrow("non-existent binary");
  });

  it("stops this profile's Chrome that no longer answers before starting another", { timeout: 15_000 }, async () => {
    noChrome();
    const hung = await fakeChrome("process.on('SIGTERM', () => setTimeout(() => process.exit(), 300)); console.log(1); setInterval(() => {}, 1000)");
    save(hung.pid!);
    await expect(broker.acquireBrowser()).rejects.toThrow("non-existent binary");
    // Gone, not only told to stop: a launch would hand itself to the dying process.
    expect(isRunning(hung.pid!)).toBe(false);
  });

  it("records a Chrome as soon as it starts, so an interrupted launch leaves no unknown one", async () => {
    silentChrome(30);
    const controller = new AbortController();
    const { launch, scope } = launchWithSignal(controller.signal);
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(path.join(home, "browser.json"), "utf8")).pid).toBe(scope.chrome?.pid));
    controller.abort(new Error("cancelled"));
    await expect(launch).rejects.toThrow("cancelled");
    expect(fs.existsSync(path.join(home, "browser.json"))).toBe(false);
  });
});

/** Whether a process is still running (an exited one that nobody has reaped is not). */
function isRunning(pid: number): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8") !== "";
  } catch {
    try {
      process.kill(pid, 0);
      return process.platform !== "linux";
    } catch {
      return false;
    }
  }
}

describe.skipIf(process.platform !== "linux")("22: pasting into the remote sign-in screen", () => {
  it("works while four viewer connections are open", async () => {
    const spawned = path.join(home, "vnc-spawns");
    vi.stubEnv("PATH", `${home}${path.delimiter}${process.env.PATH}`);
    fs.writeFileSync(path.join(home, "Xvfb"), `#!${process.execPath}\nconsole.log(73); setInterval(() => {}, 10000)\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(home, "x11vnc"), `#!/bin/sh\necho >> ${spawned}\nexec sleep 20\n`, { mode: 0o700 });
    const count = () => (fs.existsSync(spawned) ? fs.readFileSync(spawned, "utf8").length : 0);
    await withRemoteDisplay(randomBytes(16).toString("hex"), async (display) => {
      const open = (address: string) => net.connect(address).on("error", () => {});
      const clients = [1, 2, 3, 4].map(() => open(display.socket));
      await vi.waitFor(() => expect(count()).toBe(4));
      clients.push(open(path.join(path.dirname(display.socket), "keyboard")));
      await vi.waitFor(() => expect(count()).toBe(5));
      for (const client of clients) client.destroy();
    });
  });
});

describe("image download", () => {
  const url = "https://cdn.example.com/a.png";

  it("stops at a cancel and does not try through Chrome", { timeout: 3_000 }, async () => {
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const failed = expect(new BrowserQwenBackend().downloadImage(url, controller.signal)).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    controller.abort();
    await failed;
    expect(mockAcquireBrowser).not.toHaveBeenCalled();
  });

  it("refuses more than 25 MB without reading it all", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(stream) {
        // Ends by itself, so that reading without a limit fails the test instead of the machine.
        if (++sent > 40) return stream.close();
        stream.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(endless)));
    // Not the bytes themselves: a failure would print them all.
    await expect(new BrowserQwenBackend().downloadImage(url).then((data) => data.length)).rejects.toThrow("larger than 25 MB");
    expect(sent).toBeLessThan(35);
    expect(mockAcquireBrowser).not.toHaveBeenCalled();
  });
});
