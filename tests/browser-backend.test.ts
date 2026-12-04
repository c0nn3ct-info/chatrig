import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthRequiredError, QwenApiError } from "../src/errors.js";

const mockAcquireBrowser = vi.fn();

vi.mock("../src/browser/broker.js", () => ({
  acquireBrowser: (...args: unknown[]) => mockAcquireBrowser(...args),
}));

const { BrowserQwenBackend } = await import("../src/qwen/browser-backend.js");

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

afterEach(() => {
  mockAcquireBrowser.mockReset();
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

  it("generates distinct bindingName per instance and avoids exposeBinding collision on a shared page", async () => {
    const backendA = new BrowserQwenBackend();
    const backendB = new BrowserQwenBackend();

    expect(backendA.bindingName).not.toBe(backendB.bindingName);
    expect(backendA.bindingName.startsWith("__qwenHarnessEmit_")).toBe(true);

    const env = makeFakeBrowserEnv(async () => {
      const sse =
        'data: {"choices":[{"delta":{"role":"assistant","content":"ok","phase":"answer","status":"finished"}}]}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    mockAcquireBrowser.mockResolvedValue(env.acquired);

    const resA = await backendA.streamTurn(
      {
        chatId: "chat-a",
        parentId: null,
        model: "qwen3.7-plus",
        content: "hi",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    );
    const resB = await backendB.streamTurn(
      {
        chatId: "chat-b",
        parentId: null,
        model: "qwen3.7-plus",
        content: "hi",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    );

    expect(resA.answer).toBe("ok");
    expect(resB.answer).toBe("ok");
    expect(env.bindings.has(backendA.bindingName)).toBe(true);
    expect(env.bindings.has(backendB.bindingName)).toBe(true);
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
    (env.fakePage.evaluate as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        const prevWindow = (globalThis as Record<string, unknown>).window;
        const prevDocument = (globalThis as Record<string, unknown>).document;
        (globalThis as Record<string, unknown>).window = {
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
