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
});
