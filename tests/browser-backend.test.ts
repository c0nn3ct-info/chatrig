import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthRequiredError, QwenApiError, VerificationRequiredError } from "../src/errors.js";

const mockAcquireBrowser = vi.fn();

vi.mock("../src/browser/broker.js", () => ({
  acquireBrowser: (...args: unknown[]) => mockAcquireBrowser(...args),
}));

const { BrowserQwenBackend, readCachedModelsSync, writeCachedModelsSync } = await import("../src/qwen/browser-backend.js");

let temporaryHarnessHome: string | undefined;

function useTemporaryHarnessHome(): string {
  if (temporaryHarnessHome) return temporaryHarnessHome;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-media-jobs-"));
  temporaryHarnessHome = home;
  vi.stubEnv("CHATRIG_HOME", home);
  return home;
}

function makeFakeBrowserEnv(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const bindings = new Map<string, (...args: unknown[]) => unknown>();
  const fakeLocation = {
    href: "https://chat.qwen.ai/",
    pathname: "/",
  };
  const fakeHistory = {
    replaceState: vi.fn((_state: unknown, _title: string, nextPath: string) => {
      fakeLocation.pathname = nextPath;
      fakeLocation.href = `https://chat.qwen.ai${nextPath}`;
    }),
  };
  const fakeWindow: Record<string, unknown> = {
    location: fakeLocation,
    history: fakeHistory,
    localStorage: {
      getItem: () => null,
    },
    fetch: fetchImpl,
  };
  const fakeDocument = {
    readyState: "complete",
    querySelector: () => null,
  };

  const fakePage = {
    isClosed: () => false,
    url: () => fakeLocation.href,
    waitForLoadState: vi.fn(async () => {}),
    waitForFunction: vi.fn(async () => {}),
    exposeBinding: vi.fn(async (name: string, fn: (src: unknown, msg: unknown) => unknown) => {
      if (bindings.has(name)) {
        throw new Error(`Binding "${name}" has already been registered`);
      }
      bindings.set(name, (msg: unknown) => fn({}, msg));
      fakeWindow[name] = (msg: unknown) => fn({}, msg);
    }),
    evaluate: vi.fn(async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
      const prevWindow = (globalThis as Record<string, unknown>).window;
      const prevDocument = (globalThis as Record<string, unknown>).document;
      (globalThis as Record<string, unknown>).window = fakeWindow;
      (globalThis as Record<string, unknown>).document = fakeDocument;
      try {
        return await fn(arg);
      } finally {
        if (prevWindow === undefined) {
          delete (globalThis as Record<string, unknown>).window;
        } else {
          (globalThis as Record<string, unknown>).window = prevWindow;
        }
        if (prevDocument === undefined) {
          delete (globalThis as Record<string, unknown>).document;
        } else {
          (globalThis as Record<string, unknown>).document = prevDocument;
        }
      }
    }),
  };

  const fakeContext = {
    pages: () => [fakePage],
    newPage: vi.fn(async () => fakePage),
  };

  const fakeBrowser = {
    isConnected: () => true,
    contexts: () => [fakeContext],
    newContext: vi.fn(async () => fakeContext),
    close: vi.fn(async () => {}),
  };

  return {
    bindings,
    fakeWindow,
    fakeDocument,
    fakeLocation,
    fakeContext,
    fakePage,
    acquired: {
      browser: fakeBrowser,
      cdpUrl: "http://127.0.0.1:9999",
      launchedNew: false,
      close: async () => {},
    },
  };
}

// Every test gets its own harness home, so the usage log and media jobs never touch the real one.
beforeEach(() => {
  useTemporaryHarnessHome();
});

afterEach(() => {
  mockAcquireBrowser.mockReset();
  if (temporaryHarnessHome) {
    vi.unstubAllEnvs();
    fs.rmSync(temporaryHarnessHome, { recursive: true, force: true });
    temporaryHarnessHome = undefined;
  }
});

describe("BrowserQwenBackend CDP edge cases", () => {
  it("uses one browser connection for simultaneous project and chat reads", async () => {
    const env = makeFakeBrowserEnv(async () => Response.json({ success: true, data: [] }));
    env.fakePage.evaluate.mockImplementation(async (fn, params) => {
      if (typeof params !== "object" || params === null || !("apiPath" in params)) {
        return fn.toString().includes("readyState") ? "complete" : false;
      }
      return { status: 200, contentType: "application/json", url: params.apiPath, json: { success: true, data: [] } };
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    await Promise.all([backend.listChats(), backend.apiRequest("GET", "/api/v2/projects/")]);
    expect(mockAcquireBrowser).toHaveBeenCalledTimes(1);
    await backend.close();
  });

  it("submits video to the existing chat and polls the asynchronous task", async () => {
    useTemporaryHarnessHome();
    const calls: string[] = [];
    const env = makeFakeBrowserEnv(async (url, init) => {
      calls.push(url);
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body));
        expect(body.stream).toBe(false);
        expect(body.parent_id).toBe("previous-turn");
        expect(body.messages[0]).toMatchObject({ chat_type: "t2v", sub_chat_type: "zaodian_generate_video" });
        const { req } = JSON.parse(body.messages[0].extra.meta.biz_data);
        expect(req).toMatchObject({ rootModel: "happyhorse11", params: { size: "16:9", duration: 5 } });
        return Response.json({
          success: true,
          data: { message_id: "video-response", messages: [{ extra: { wanx: { task_id: "video-job" } } }] },
        });
      }
      expect(url).toContain("/api/v2/task/status/video-job");
      return Response.json({ success: true, data: { task_status: "success", content: "https://example.test/video.mp4" } });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const onResponseCreated = vi.fn();
    const onTextDelta = vi.fn();
    const backend = new BrowserQwenBackend();
    const result = await backend.streamTurn({
      chatId: "existing-chat",
      parentId: "previous-turn",
      model: "qwen3.7-plus",
      content: "A clover swaying in the wind",
      thinking: "disabled",
      autoSearch: false,
      webMode: "video",
    }, { onResponseCreated, onTextDelta });
    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ responseId: "video-response", answer: "https://example.test/video.mp4" });
    expect(onResponseCreated).toHaveBeenCalledWith(expect.objectContaining({ chatId: "existing-chat", responseId: "video-response" }));
    expect(onTextDelta).toHaveBeenCalledWith("https://example.test/video.mp4");
  });

  it("recovers a video accepted before local cancellation without submitting it again", async () => {
    const home = useTemporaryHarnessHome();
    const calls: string[] = [];
    const env = makeFakeBrowserEnv(async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      if (url === "/api/v2/chat/completions?chat_id=existing-chat") {
        return Response.json({ success: true, data: {
          message_id: "video-response",
          messages: [{ extra: { wanx: { task_id: "media/job" } } }],
        } });
      }
      expect(url).toBe("/api/v2/task/status/media%2Fjob");
      return Response.json({ success: true, data: {
        task_status: "success", content: { video: "https://example.test/done.mp4" },
      } });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    const controller = new AbortController();
    const result = await backend.streamTurn({
      chatId: "existing-chat", parentId: null, model: "qwen3.7-plus", content: "private prompt",
      thinking: "disabled", autoSearch: false, webMode: "video",
    }, { onResponseCreated: () => controller.abort() }, controller.signal);
    expect(result).toMatchObject({ responseId: "video-response", aborted: true });
    await backend.close();

    const restarted = new BrowserQwenBackend();
    expect(await restarted.listMediaJobs()).toEqual([expect.objectContaining({
      taskId: "media/job", chatId: "existing-chat", responseId: "video-response", status: "running",
      chatType: "t2v", subChatType: "zaodian_generate_video",
    })]);
    expect(await restarted.refreshMediaJob("unknown")).toBeUndefined();
    expect(mockAcquireBrowser).toHaveBeenCalledTimes(1);
    expect(await restarted.refreshMediaJob("media/job")).toMatchObject({
      status: "success", answer: '{"video":"https://example.test/done.mp4"}',
    });
    const reopened = new BrowserQwenBackend();
    expect(await reopened.refreshMediaJob("media/job")).toMatchObject({ status: "success" });
    expect(calls).toEqual([
      "POST /api/v2/chat/completions?chat_id=existing-chat",
      "GET /api/v2/task/status/media%2Fjob",
    ]);

    const directory = path.join(home, "media-jobs");
    const files = fs.readdirSync(directory);
    expect(files).toHaveLength(1);
    const file = path.join(directory, files[0]);
    expect(fs.readFileSync(file, "utf8")).not.toContain("private prompt");
    if (process.platform !== "win32") {
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("does not resubmit an accepted podcast when its status request returns CHAT_IN_PROGRESS", async () => {
    useTemporaryHarnessHome();
    const completions = vi.fn(() => Response.json({ success: true, data: {
      message_id: "podcast-response",
      messages: [{ extra: { aipodcast: { task_id: "podcast-job" } } }],
    } }));
    let polls = 0;
    const env = makeFakeBrowserEnv(async (url) => {
      if (url.includes("/chat/completions")) return completions();
      expect(url).toBe("/api/v2/task/status/podcast-job");
      polls++;
      if (polls === 1) return Response.json({ success: false, code: "CHAT_IN_PROGRESS" }, { status: 409 });
      return Response.json({ success: true, data: { task_status: "failed", message: "Podcast processing failed" } });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    await expect(backend.streamTurn({
      chatId: "existing-chat", parentId: null, model: "qwen3.7-plus", content: "private prompt",
      thinking: "disabled", autoSearch: false, webMode: "podcast",
    }, {})).rejects.toThrow("CHAT_IN_PROGRESS");
    expect(completions).toHaveBeenCalledTimes(1);
    expect(await backend.listMediaJobs()).toEqual([expect.objectContaining({
      taskId: "podcast-job", subChatType: "aipodcast", status: "running",
    })]);

    const restarted = new BrowserQwenBackend();
    expect(await restarted.refreshMediaJob("podcast-job")).toMatchObject({
      status: "failed", error: "Podcast processing failed",
    });
    expect(await new BrowserQwenBackend().listMediaJobs()).toEqual([expect.objectContaining({
      taskId: "podcast-job", status: "failed", error: "Podcast processing failed",
    })]);
    expect(completions).toHaveBeenCalledTimes(1);
  });

  it("streams from several backends on a shared page without CDP bindings", async () => {
    const backendA = new BrowserQwenBackend();
    const backendB = new BrowserQwenBackend();

    const env = makeFakeBrowserEnv(async () => {
      const sse =
        'data: {"choices":[{"delta":{"role":"assistant","content":"ok","phase":"answer","status":"finished"}}]}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const [resA, resB] = await Promise.all([backendA.streamTurn(
      {
        chatId: "chat-a",
        parentId: null,
        model: "qwen3.7-plus",
        content: "hi",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    ), backendB.streamTurn(
      {
        chatId: "chat-b",
        parentId: null,
        model: "qwen3.7-plus",
        content: "hi",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    )]);

    expect(resA.answer).toBe("ok");
    expect(resB.answer).toBe("ok");
    expect(env.bindings.size).toBe(0);
  });

  it("handles application/json error payloads without reading res.body twice", async () => {
    const bodyText = JSON.stringify({ success: false, details: "Unauthorized user" });
    let consumedText = false;
    let getReaderCalled = false;

    const fakeJsonErrorResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
      text: async () => {
        consumedText = true;
        return bodyText;
      },
      body: {
        getReader: () => {
          getReaderCalled = true;
          throw new Error("Body stream already consumed");
        },
      },
    } as unknown as Response;

    const env = makeFakeBrowserEnv(async () => fakeJsonErrorResponse);
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const backend = new BrowserQwenBackend();
    await expect(
      backend.streamTurn(
        {
          chatId: "chat-err",
          parentId: null,
          model: "qwen3.7-plus",
          content: "hi",
          thinking: "disabled",
          autoSearch: false,
        },
        {},
      ),
    ).rejects.toBeInstanceOf(AuthRequiredError);

    expect(consumedText).toBe(true);
    expect(getReaderCalled).toBe(false);
  });

  it("handles non-SSE application/json completion response cleanly without touching getReader", async () => {
    const payload = JSON.stringify({
      response_id: "resp-json-1",
      choices: [
        {
          delta: {
            role: "assistant",
            content: "Single JSON reply",
            phase: "answer",
            status: "finished",
          },
        },
      ],
    });
    let getReaderCalled = false;

    const fakeJsonOkResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => payload,
      body: {
        getReader: () => {
          getReaderCalled = true;
          throw new Error("Should not call getReader after res.text()");
        },
      },
    } as unknown as Response;

    const env = makeFakeBrowserEnv(async () => fakeJsonOkResponse);
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const backend = new BrowserQwenBackend();
    const res = await backend.streamTurn(
      {
        chatId: "chat-ok",
        parentId: null,
        model: "qwen3.7-plus",
        content: "hi",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    );

    expect(getReaderCalled).toBe(false);
    expect(res.responseId).toBe("resp-json-1");
    expect(res.answer).toBe("Single JSON reply");
  });

  it("throws QwenApiError on malformed application/json 200 response without hanging", async () => {
    const fakeBrokenJsonResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => "not valid json",
      body: {
        getReader: () => {
          throw new Error("Should not call getReader");
        },
      },
    } as unknown as Response;

    const env = makeFakeBrowserEnv(async () => fakeBrokenJsonResponse);
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const backend = new BrowserQwenBackend();
    await expect(
      backend.streamTurn(
        {
          chatId: "chat-bad-json",
          parentId: null,
          model: "qwen3.7-plus",
          content: "hi",
          thinking: "disabled",
          autoSearch: false,
        },
        {},
      ),
    ).rejects.toBeInstanceOf(QwenApiError);
  });

  it("passes UUID x-request-id from Node and has zero crypto*.randomUUID leaks in built dist/cli.js", async () => {
    let seenRequestId: string | null = null;
    const env = makeFakeBrowserEnv(async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenRequestId = headers.get("x-request-id");
      const sse =
        'data: {"choices":[{"delta":{"role":"assistant","content":"ok","phase":"answer","status":"finished"}}]}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const backend = new BrowserQwenBackend();
    await backend.streamTurn(
      {
        chatId: "chat-req-id",
        parentId: null,
        model: "qwen3.7-plus",
        content: "hi",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    );

    expect(seenRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const distCliPath = path.resolve(import.meta.dirname, "../dist/cli.js");
    expect(fs.existsSync(distCliPath)).toBe(true);
    const bundled = fs.readFileSync(distCliPath, "utf8");
    const evalSlices = bundled
      .split(".evaluate(")
      .slice(1)
      .map((s) => s.slice(0, 1800));
    expect(evalSlices.length).toBeGreaterThanOrEqual(4);
    for (const slice of evalSlices) {
      expect(slice).not.toMatch(/\bcrypto\d*\b/);
      expect(slice).not.toMatch(/\b__name\b/);
    }
  });

  it("throws AuthRequiredError on HTTP 200 Unauthorized payloads in createChat and surfaces reason in checkAuthStatus", async () => {
    const unauthorizedJson = JSON.stringify({
      success: false,
      request_id: "req-unauth-1",
      data: { code: "Unauthorized", details: "401 Unauthorized" },
    });
    const env = makeFakeBrowserEnv(
      async () =>
        new Response(unauthorizedJson, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const backend = new BrowserQwenBackend();
    const auth = await backend.checkAuthStatus();
    expect(auth).toEqual({
      authenticated: false,
      reason: "401 Unauthorized",
    });

    await expect(backend.createChat("qwen3.7-plus")).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("does not open a new tab during OAuth redirect and survives transient evaluate destruction", async () => {
    const env = makeFakeBrowserEnv(async () => new Response("{}", { status: 200 }));
    env.fakeLocation.href = "https://accounts.google.com/o/oauth2/auth";
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const backend = new BrowserQwenBackend();
    const oauthStatus = await backend.checkAuthStatus({ createTabIfMissing: false });
    expect(oauthStatus.authenticated).toBe(false);
    expect(oauthStatus.reason).toContain("OAuth/login in progress");
    expect(env.fakeContext.newPage).not.toHaveBeenCalled();

    // Now simulate tab returning to chat.qwen.ai while a navigation destroys execution context
    env.fakeLocation.href = "https://chat.qwen.ai/";
    env.fakePage.evaluate.mockRejectedValueOnce(
      new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation."),
    );
    // First evaluate is inside challenge check (.catch(() => false)), so also reject fetchJsonInPage's evaluate
    env.fakePage.evaluate.mockRejectedValueOnce(
      new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation."),
    );

    const navStatus = await backend.checkAuthStatus({ createTabIfMissing: false });
    expect(navStatus.authenticated).toBe(false);
    expect(navStatus.reason).toContain("Execution context was destroyed");
  });

  it("sends version 0.3.55, stripped timezone header, and qwen_access_token_state fallback token", async () => {
    const seenHeaders: Headers[] = [];
    const env = makeFakeBrowserEnv(async (_url, init) => {
      seenHeaders.push(new Headers(init?.headers));
      if (String(_url).includes("/api/v2/chats/new")) {
        return new Response(
          JSON.stringify({ success: true, data: { id: "chat-hdr-1" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const sse =
        'data: {"choices":[{"delta":{"role":"assistant","content":"pong","phase":"answer","status":"finished"}}]}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    // Inject token only in qwen_access_token_state (simulating TokenManager state)
    const storageMap = new Map<string, string>([
      [
        "qwen_access_token_state",
        JSON.stringify({ version: 1, token: "jwt-from-state-123", expiresAt: Date.now() + 600_000 }),
      ],
    ]);
    let tabWindow: Record<string, unknown> | undefined;
    (env.fakePage.evaluate as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        const prevWindow = (globalThis as Record<string, unknown>).window;
        const prevDocument = (globalThis as Record<string, unknown>).document;
        (globalThis as Record<string, unknown>).window = tabWindow ??= {
          location: env.fakeLocation,
          history: { replaceState: vi.fn() },
          localStorage: {
            getItem: (k: string) => storageMap.get(k) ?? null,
          },
          fetch: async (u: string, init?: RequestInit) => {
            seenHeaders.push(new Headers(init?.headers));
            if (u.includes("/api/v2/chats/new")) {
              return new Response(
                JSON.stringify({ success: true, data: { id: "chat-hdr-1" } }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              'data: {"choices":[{"delta":{"role":"assistant","content":"pong","phase":"answer","status":"finished"}}]}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          },
          ...Object.fromEntries(env.bindings.entries()),
        };
        (globalThis as Record<string, unknown>).document = {
          readyState: "complete",
          querySelector: () => null,
        };
        try {
          return await fn(arg);
        } finally {
          (globalThis as Record<string, unknown>).window = prevWindow;
          (globalThis as Record<string, unknown>).document = prevDocument;
        }
      },
    );

    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    const chatId = await backend.createChat("qwen3.7-plus");
    expect(chatId).toBe("chat-hdr-1");

    const turn = await backend.streamTurn(
      {
        chatId,
        parentId: null,
        model: "qwen3.7-plus",
        content: "ping",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    );
    expect(turn.answer).toBe("pong");
    expect(seenHeaders.length).toBe(2);

    for (const h of seenHeaders) {
      expect(h.get("version")).toBe("0.3.55");
      expect(h.get("source")).toBe("web");
      expect(h.get("authorization")).toBe("Bearer jwt-from-state-123");
      const tz = h.get("timezone") ?? "";
      expect(tz).toMatch(/GMT[+-]\d{4}$/);
      expect(tz).not.toContain("(");
      expect(tz).not.toContain(")");
    }
  });

  it("proactively refreshes expired 15-minute access token via https://auth.qwen.ai/api/v2/auths/refresh", async () => {
    const requestedUrls: string[] = [];
    const seenAuthHeaders: Array<string | null> = [];
    const env = makeFakeBrowserEnv(async () => new Response("{}", { status: 200 }));

    const storageMap = new Map<string, string>([
      ["token", "expired-jwt-old"],
      [
        "qwen_access_token_state",
        JSON.stringify({ version: 1, token: "expired-jwt-old", expiresAt: Date.now() - 10_000 }),
      ],
    ]);

    (env.fakePage.evaluate as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        const prevWindow = (globalThis as Record<string, unknown>).window;
        const prevDocument = (globalThis as Record<string, unknown>).document;
        (globalThis as Record<string, unknown>).window = {
          location: {
            href: "https://chat.qwen.ai/",
            pathname: "/",
            hostname: "chat.qwen.ai",
            origin: "https://chat.qwen.ai",
          },
          history: { replaceState: vi.fn() },
          localStorage: {
            getItem: (k: string) => storageMap.get(k) ?? null,
            setItem: (k: string, v: string) => {
              storageMap.set(k, v);
            },
          },
          fetch: async (u: string, init?: RequestInit) => {
            requestedUrls.push(u);
            const h = new Headers(init?.headers);
            seenAuthHeaders.push(h.get("authorization"));
            if (u === "https://auth.qwen.ai/api/v2/auths/refresh") {
              expect(h.get("x-request-origin")).toBe("https://chat.qwen.ai");
              return new Response(
                JSON.stringify({
                  success: true,
                  data: {
                    access_token: "refreshed-jwt-new",
                    expires_at: Math.floor(Date.now() / 1000) + 900,
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              JSON.stringify({ success: true, data: [{ id: "c1" }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        };
        (globalThis as Record<string, unknown>).document = {
          readyState: "complete",
          cookie: "aui=user-1",
          querySelector: () => null,
        };
        try {
          return await fn(arg);
        } finally {
          (globalThis as Record<string, unknown>).window = prevWindow;
          (globalThis as Record<string, unknown>).document = prevDocument;
        }
      },
    );

    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    const auth = await backend.checkAuthStatus();
    expect(auth).toEqual({ authenticated: true, chatCount: 1 });
    expect(requestedUrls[0]).toBe("https://auth.qwen.ai/api/v2/auths/refresh");
    expect(seenAuthHeaders[0]).toBeNull();
    expect(seenAuthHeaders[1]).toBe("Bearer refreshed-jwt-new");
    expect(storageMap.get("token")).toBe("refreshed-jwt-new");
  });
});

describe("empty streams", () => {
  it("reports a stream that never started a reply instead of returning an empty answer", async () => {
    let calls = 0;
    const env = makeFakeBrowserEnv(async () => {
      calls++;
      return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    await expect(backend.streamTurn(
      { chatId: "empty-chat", parentId: null, model: "qwen3.7-plus", content: "hi", thinking: "disabled", autoSearch: false },
      {},
    )).rejects.toThrow("before starting a reply");
    expect(calls).toBe(2);
  });
});

describe("overloaded model", () => {
  const quota = 'data: {"error":{"code":"quota_limit","details":"The service is currently experiencing high demand. Please try again later."}}\n\n';
  const ok = 'data: {"response.created":{"chat_id":"c","response_id":"r-ok"}}\n\ndata: {"choices":[{"delta":{"role":"assistant","content":"done","phase":"answer","status":"finished"}}],"response_id":"r-ok"}\n\n';
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const credits = (usedPercent: number) => json({ success: true, data: { entitlements: [{
    entitlementCode: "model_shared_usage", balance: 10, total: 500,
    frequency: [{ frequencyEntitlementCode: "qwen4-max", scope: "DAILY", usedPercent, refreshAt: Date.now() + 3_600_000 }],
  }] } });

  function env(completion: (call: number) => string, usedPercent = 0) {
    let calls = 0;
    const e = makeFakeBrowserEnv(async (url) => {
      const u = String(url);
      if (u.includes("credits/query")) return credits(usedPercent);
      if (u.includes("sg-entitlement") || u.includes("sg-member") || u.includes("/users/user/settings")) return json({ success: true, data: {} });
      calls++;
      return new Response(completion(calls), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    mockAcquireBrowser.mockResolvedValue(e.acquired);
    return { calls: () => calls };
  }
  const params = { chatId: "c", parentId: "p0", model: "qwen4-max", content: "hi", thinking: "disabled" as const, autoSearch: false };

  it("sends the same request again after quota_limit until Qwen answers", async () => {
    const counter = env((n) => (n < 3 ? quota : ok));
    const backend = new BrowserQwenBackend();
    backend.overloadRetryDelaysMs = [1, 1, 1];
    const notices: string[] = [];
    const res = await backend.streamTurn(params, { onNotice: (t) => notices.push(t) });
    expect(res.answer).toBe("done");
    expect(counter.calls()).toBe(3);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("Qwen Web is busy");
  });

  it("gives up after the configured retries", async () => {
    const counter = env(() => quota);
    const backend = new BrowserQwenBackend();
    backend.overloadRetryDelaysMs = [1, 1];
    await expect(backend.streamTurn(params, {})).rejects.toThrow("quota_limit");
    expect(counter.calls()).toBe(3);
  });

  it("stops retrying when the model's daily limit is used up", async () => {
    const counter = env(() => quota, 100);
    const backend = new BrowserQwenBackend();
    backend.overloadRetryDelaysMs = [1, 1, 1];
    await expect(backend.streamTurn(params, {})).rejects.toThrow(/usage limit reached: qwen4-max reached its daily limit; it resets/);
    expect(counter.calls()).toBe(1);
  });

  it("reads plan, pools and agent credits", async () => {
    const e = makeFakeBrowserEnv(async (url) => {
      const u = String(url);
      if (u.includes("credits/query")) return credits(40);
      if (u.includes("agent/usage")) return json({ success: true, data: { status: "ACTIVE", remainingPercent: 0, resetAt: 1, lowCredits: { agent: true, coder: false, zeroCredits: true } } });
      if (u.includes("level/query")) return json({ success: true, data: { memberType: "plus", memberName: "Plus", expireTime: 2 } });
      return json({ success: true, data: {} });
    });
    mockAcquireBrowser.mockResolvedValue(e.acquired);
    const limits = await new BrowserQwenBackend().getUsageLimits();
    expect(limits.plan).toEqual({ name: "Plus", type: "plus", expiresAt: 2 });
    expect(limits.pools[0]).toMatchObject({ code: "model_shared_usage", balance: 10, total: 500 });
    expect(limits.pools[0].perModel[0]).toMatchObject({ model: "qwen4-max", usedPercent: 40 });
    expect(limits.agent).toMatchObject({ remainingPercent: 0, exhausted: ["agent"] });
    expect(limits.errors).toEqual([]);
  });
});

describe("native function call rejected by the server", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const delta = (d: Record<string, unknown>) =>
    `data: ${JSON.stringify({ choices: [{ delta: { phase: "answer", status: "typing", ...d } }], response_id: "r1" })}\n\n`;
  const sse = [
    'data: {"response.created":{"chat_id":"c1","parent_id":"p0","response_id":"r1"}}\n\n',
    delta({ role: "assistant", content: "", function_call: { name: "generate_image", arguments: '{"prompt": "a kiwi"}' } }),
    delta({ role: "function", content: "Tool generate_image does not exists.", name: "generate_image" }),
  ].join("");

  it("waits until Qwen closes the reply before the chat is used again", async () => {
    const order: string[] = [];
    let polls = 0;
    const env = makeFakeBrowserEnv(async (url) => {
      const u = String(url);
      if (u.includes("/completions/stop")) { order.push("stop"); return json({ success: true, data: {} }); }
      if (u.includes("/api/v2/chats/c1?")) {
        polls++;
        order.push(`poll${polls}`);
        return json({ success: true, data: { chat: { history: { messages: { r1: { id: "r1", done: polls >= 3 } } } } } });
      }
      if (u.includes("/users/user/settings")) return json({ success: true, data: {} });
      order.push("completion");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    const backend = new BrowserQwenBackend();
    backend.responseClosePollMs = 1;
    const res = await backend.streamTurn(
      { chatId: "c1", parentId: "p0", model: "qwen3.7-plus", content: "draw", thinking: "disabled", autoSearch: false },
      {},
    );
    expect(res.responseId).toBe("r1");
    expect(order).toEqual(["completion", "stop", "poll1", "poll2", "poll3"]);
  });
});

describe("a tab whose sign-in is not ready", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  // Qwen capitalizes the code differently from one endpoint to another.
  const unauthorized = (code = "Unauthorized") => json({ success: false, data: { code, details: code } });
  const refreshed = () => json({ success: true, data: { access_token: "new-token", expires_at: Math.floor(Date.now() / 1000) + 900 } });
  const reply = 'data: {"response.created":{"chat_id":"c","response_id":"r"}}\n\ndata: {"choices":[{"delta":{"role":"assistant","content":"done","phase":"answer","status":"finished"}}],"response_id":"r"}\n\n';
  const account = ["qwen3.7-plus", "qwen4-max", "qwen3.7-max"].map((id) => ({ id, name: id, supportsThinking: true, supportsVision: false, supportsSearch: true }));
  const guest = { data: [{ id: "qwen3.7-plus", name: "Qwen3.7-Plus" }] };
  const params = { chatId: "c", parentId: "p0", model: "qwen4-max", content: "hi", thinking: "disabled" as const, autoSearch: false };

  /** A tab that holds no token until `auths/refresh` hands one out. */
  function signedInTab(fetchImpl: (url: string, token: string | null, init?: RequestInit) => Promise<Response> | Response) {
    const seen: string[] = [];
    const env = makeFakeBrowserEnv(async (url, init) => {
      const u = String(url);
      seen.push(u);
      return fetchImpl(u, new Headers(init?.headers).get("authorization"), init);
    });
    const storage = new Map<string, string>();
    env.fakeWindow.localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) };
    mockAcquireBrowser.mockResolvedValue(env.acquired);
    return { env, seen };
  }

  it("renews the token and asks again when a request comes back Unauthorized", async () => {
    const tab = signedInTab((u, token) => {
      if (u.includes("/auths/refresh")) return refreshed();
      return token === "Bearer new-token" ? json({ success: true, data: [] }) : unauthorized("unauthorized");
    });
    const backend = new BrowserQwenBackend();
    backend.authRetryDelayMs = 1;
    await expect(backend.apiRequest("GET", "/api/v2/projects/")).resolves.toEqual([]);
    expect(tab.seen.filter((u) => u.includes("/auths/refresh"))).toHaveLength(1);
  });

  it("does the same for a turn", async () => {
    signedInTab((u, token) => {
      if (u.includes("/auths/refresh")) return refreshed();
      if (token !== "Bearer new-token") return unauthorized();
      return new Response(reply, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const backend = new BrowserQwenBackend();
    backend.authRetryDelayMs = 1;
    await expect(backend.streamTurn(params, {})).resolves.toMatchObject({ answer: "done" });
  });

  it("does not cache the model list Qwen gives a guest", async () => {
    signedInTab((u) => (u.includes("/api/models") ? json(guest) : unauthorized()));
    const backend = new BrowserQwenBackend();
    backend.authRetryDelayMs = 1;
    writeCachedModelsSync(account);
    await backend.listModels(false);
    await expect(backend.listModels(true)).rejects.toThrow(AuthRequiredError);
    expect(readCachedModelsSync().models.map((m) => m.id)).toEqual(account.map((m) => m.id));
  });

  it("caches the list of a signed-in account", async () => {
    signedInTab((u) => (u.includes("/api/models") ? json(guest) : json({ success: true, data: {} })));
    await new BrowserQwenBackend().listModels(true);
    expect(readCachedModelsSync().models.map((m) => m.id)).toEqual(["qwen3.7-plus"]);
  });
});

describe("a request the page never answers", () => {
  const params = { chatId: "c", parentId: "p0", model: "qwen4-max", content: "hi", thinking: "disabled" as const, autoSearch: false };
  const never = () => new Promise<Response>(() => {});

  /** A page on which Qwen's captcha appears once a request has been sent. */
  function captchaOnRequest() {
    let sent = false;
    const env = makeFakeBrowserEnv(() => {
      sent = true;
      return never();
    });
    env.fakeDocument.querySelector = () => (sent ? ({ getBoundingClientRect: () => ({ width: 300, height: 200 }) } as never) : null);
    vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
    mockAcquireBrowser.mockResolvedValue(env.acquired);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails a turn held by a captcha instead of waiting for ever", async () => {
    captchaOnRequest();
    const backend = new BrowserQwenBackend();
    backend.stallCheckMs = 5;
    await expect(backend.streamTurn(params, {})).rejects.toThrow(VerificationRequiredError);
  });

  it("fails a read held by a captcha", async () => {
    captchaOnRequest();
    const backend = new BrowserQwenBackend();
    backend.requestDeadlineMs = 20;
    await expect(backend.apiRequest("GET", "/api/v2/projects/")).rejects.toThrow(VerificationRequiredError);
  });

  it("gives up on a turn that stays silent", async () => {
    mockAcquireBrowser.mockResolvedValue(makeFakeBrowserEnv(never).acquired);
    const backend = new BrowserQwenBackend();
    backend.stallCheckMs = 5;
    backend.streamStallTimeoutMs = 20;
    await expect(backend.streamTurn(params, {})).rejects.toThrow("sent nothing");
  });
});

describe("a captcha in a window someone can see", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const reply = () => new Response(
    'data: {"response.created":{"chat_id":"c","response_id":"r"}}\n\ndata: {"choices":[{"delta":{"role":"assistant","content":"OK","phase":"answer","status":"finished"}}],"response_id":"r"}\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A window where the person answers the captcha a moment after a message is sent. */
  function solvedByPerson(seen: string[] = []) {
    let held = false;
    const env = makeFakeBrowserEnv(async (url, init) => {
      const u = String(url);
      seen.push(`${init?.method ?? "GET"} ${u}`);
      if (u.includes("/chat/completions?")) {
        held = true;
        await new Promise((resolve) => setTimeout(resolve, 40));
        held = false;
        return reply();
      }
      if (u.includes("/chats/new")) return json({ success: true, data: { id: "check-chat" } });
      if (u.includes("/api/models")) return json({ data: [{ id: "qwen3.7-plus", name: "Qwen3.7-Plus" }] });
      return json({ success: true, data: {} });
    });
    env.fakeDocument.querySelector = () => (held ? ({ getBoundingClientRect: () => ({ width: 300, height: 200 }) } as never) : null);
    vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
    mockAcquireBrowser.mockResolvedValue({ ...env.acquired, headless: false });
    return seen;
  }

  it("waits for the person and says so once", async () => {
    solvedByPerson();
    const backend = new BrowserQwenBackend();
    backend.stallCheckMs = 5;
    const notices: string[] = [];
    const turn = await backend.streamTurn(
      { chatId: "c", parentId: "p0", model: "qwen3.7-plus", content: "hi", thinking: "disabled", autoSearch: false },
      { onNotice: (text) => notices.push(text) },
    );
    expect(turn.answer).toBe("OK");
    expect(notices).toEqual([expect.stringContaining("Complete it in the Chrome window")]);
  });

  it("sends one message at sign-in so there is a captcha to complete, then deletes the chat", async () => {
    const seen = solvedByPerson();
    const backend = new BrowserQwenBackend();
    backend.stallCheckMs = 5;
    const notices: string[] = [];
    await backend.completePendingCheck(2_000, (text) => notices.push(text));
    expect(notices).toHaveLength(1);
    expect(seen.some((line) => line.startsWith("DELETE ") && line.includes("/api/v2/chats/check-chat"))).toBe(true);
  });
});
