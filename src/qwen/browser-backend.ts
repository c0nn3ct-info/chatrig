import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright-core";
import { acquireBrowser, type AcquiredBrowser } from "../browser/broker.js";
import {
  DEFAULT_FALLBACK_MODELS,
  DEFAULT_QWEN_ORIGIN,
  ensureHarnessDirs,
  getHarnessPaths,
  type QwenModelInfo,
} from "../config.js";
import {
  AuthRequiredError,
  QwenApiError,
  VerificationRequiredError,
} from "../errors.js";
import {
  buildCompletionRequest,
  buildNewChatRequest,
  parseAsyncCompletion,
  parseChatHistoryResponse,
  parseChatsResponse,
  parseModelsResponse,
  QWEN_WEB_CLIENT_VERSION,
  type QwenAuthStatus,
  type QwenBackend,
  type QwenChatHistory,
  type QwenChatSummary,
  type QwenApiMethod,
  type QwenChatType,
  type QwenCompletionRequest,
  type QwenStreamCallbacks,
  type QwenStreamTurnParams,
  type QwenTurnResult,
  type QwenUploadedFile,
  QwenSseAccumulator,
} from "./protocol.js";
import { putObjectWithSts, type OssStsCredentials } from "./oss.js";

const MODELS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface ModelsCacheFile {
  updatedAt: string;
  models: QwenModelInfo[];
}

type StreamBridgeEvent =
  | { reqId: string; type: "line"; line: string }
  | { reqId: string; type: "end" }
  | { reqId: string; type: "http_error"; status: number; contentType: string; body: string }
  | { reqId: string; type: "error"; message: string; aborted?: boolean };

export function readCachedModelsSync(): { models: QwenModelInfo[]; fresh: boolean } {
  const { modelsCachePath } = getHarnessPaths();
  if (!fs.existsSync(modelsCachePath)) {
    return { models: [...DEFAULT_FALLBACK_MODELS], fresh: false };
  }
  try {
    const raw = fs.readFileSync(modelsCachePath, "utf8");
    const parsed = JSON.parse(raw) as ModelsCacheFile;
    if (Array.isArray(parsed.models) && parsed.models.length > 0) {
      const updatedMs = Date.parse(parsed.updatedAt);
      const fresh = Number.isFinite(updatedMs) && Date.now() - updatedMs < MODELS_CACHE_TTL_MS;
      return { models: parsed.models, fresh };
    }
  } catch {
    // ignore corrupt cache
  }
  return { models: [...DEFAULT_FALLBACK_MODELS], fresh: false };
}

export function writeCachedModelsSync(models: QwenModelInfo[]): void {
  if (models.length === 0) return;
  const paths = ensureHarnessDirs();
  const payload: ModelsCacheFile = {
    updatedAt: new Date().toISOString(),
    models,
  };
  fs.writeFileSync(paths.modelsCachePath, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

function classifyHttpFailure(status: number, contentType: string, bodyText: string, url = ""): Error {
  const lower = `${url}\n${bodyText.slice(0, 2000)}`.toLowerCase();
  const looksLikeChallenge =
    lower.includes("baxia") ||
    lower.includes("captcha") ||
    lower.includes("nc_1_") ||
    lower.includes("punish") ||
    lower.includes("verify") ||
    lower.includes("security verification") ||
    lower.includes("_____tmd_____");

  if (looksLikeChallenge) {
    return new VerificationRequiredError();
  }

  if (
    status === 401 ||
    status === 403 ||
    status === 307 ||
    lower.includes("unauthorized") ||
    lower.includes("not login") ||
    lower.includes("please login") ||
    (contentType.includes("text/html") && (lower.includes("login") || lower.includes("sign in")))
  ) {
    return new AuthRequiredError();
  }

  return new QwenApiError(
    `Qwen API returned HTTP ${status} (${contentType || "unknown"}): ${bodyText.slice(0, 300)}`,
    { status },
  );
}

function isChatInProgress(err: unknown): boolean {
  return err instanceof QwenApiError && err.message.includes("CHAT_IN_PROGRESS");
}

export class BrowserQwenBackend implements QwenBackend {
  readonly kind = "browser" as const;
  readonly bindingName = `__qwenHarnessEmit_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

  private readonly cdpUrl?: string;
  private readonly headless?: boolean;
  private acquired: AcquiredBrowser | null = null;
  private connecting?: Promise<AcquiredBrowser>;
  private boundPages = new WeakSet<Page>();
  private streamListeners = new Map<string, (evt: StreamBridgeEvent) => void>();

  constructor(opts?: { cdpUrl?: string; headless?: boolean }) {
    this.cdpUrl = opts?.cdpUrl;
    this.headless = opts?.headless;
  }

  private async ensureBrowser(): Promise<AcquiredBrowser> {
    if (this.acquired && this.acquired.browser.isConnected()) {
      return this.acquired;
    }
    this.connecting ??= acquireBrowser({
      cdpUrl: this.cdpUrl,
      headless: this.headless,
      initialUrl: `${DEFAULT_QWEN_ORIGIN}/`,
    }).then((acquired) => {
      this.acquired = acquired;
      return acquired;
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async ensureQwenContextAndPage(opts?: {
    createIfOnlyAuthPage?: boolean;
  }): Promise<{ context: BrowserContext; page: Page }> {
    const acquired = await this.ensureBrowser();
    let context = acquired.browser.contexts()[0];
    if (!context) {
      context = await acquired.browser.newContext();
    }

    const pages = context.pages();
    const isAuthPath = (u: string) => /\/(login|auth|signin|register|verify)/i.test(u);

    let candidate = pages.find(
      (p) => !p.isClosed() && p.url().startsWith(DEFAULT_QWEN_ORIGIN) && !isAuthPath(p.url()),
    );

    if (!candidate && !opts?.createIfOnlyAuthPage) {
      candidate = pages.find((p) => !p.isClosed() && p.url().startsWith(DEFAULT_QWEN_ORIGIN));
    }

    const isFreshNavigation = !candidate;
    if (!candidate) {
      candidate = await context.newPage();
      await candidate.goto(`${DEFAULT_QWEN_ORIGIN}/`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } else {
      await candidate.waitForLoadState("domcontentloaded").catch(() => {});
    }

    const readyState = await candidate.evaluate(() => document.readyState).catch(() => "complete");
    if (isFreshNavigation || readyState !== "complete") {
      await candidate.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
      await candidate
        .waitForFunction(() => document.readyState === "complete", undefined, { timeout: 5_000 })
        .catch(() => {});
      if (isFreshNavigation) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }

    await this.assertPageNotBlocked(candidate);
    return { context, page: candidate };
  }

  private async assertPageNotBlocked(page: Page): Promise<void> {
    const url = page.url();
    if (/\/(login|auth|signin|register)/i.test(url)) {
      throw new AuthRequiredError(
        `Chrome tab is currently at ${url}. Please finish signing in manually in Chrome (or run \`qwen-web login\`).`,
      );
    }

    const challengeDetected = await page
      .evaluate(() => {
        const href = window.location.href.toLowerCase();
        if (href.includes("punish") || href.includes("captcha") || href.includes("baxia")) {
          return true;
        }
        const el = document.querySelector(
          '#nc_1_wrapper, .baxia-dialog, iframe[src*="captcha"], iframe[src*="baxia"], iframe[src*="punish"]',
        );
        if (!el) return false;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .catch(() => false);

    if (challengeDetected) {
      throw new VerificationRequiredError();
    }
  }

  private async ensureStreamBinding(page: Page): Promise<void> {
    if (this.boundPages.has(page)) return;
    await page.exposeBinding(this.bindingName, (_source, raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const evt = raw as StreamBridgeEvent;
      if (typeof evt.reqId !== "string") return;
      const listener = this.streamListeners.get(evt.reqId);
      listener?.(evt);
    });
    this.boundPages.add(page);
  }

  private async fetchJsonInPage(
    page: Page,
    apiPath: string,
    init?: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal },
  ): Promise<{
    status: number;
    contentType: string;
    url: string;
    json?: unknown;
    text: string;
  }> {
    const requestId = randomUUID();
    const retryRequestId = randomUUID();
    const refreshRequestId = randomUUID();

    const signal = init?.signal;
    signal?.throwIfAborted();
    const onAbort = () => {
      void page.evaluate((id) => {
        const w = window as unknown as { __qwenAborts?: Map<string, AbortController> };
        w.__qwenAborts?.get(id)?.abort();
      }, requestId).catch(() => {});
    };

    const result = page.evaluate(
      async ({
        apiPath: targetPath,
        method,
        body,
        requestId: reqId1,
        retryRequestId: reqId2,
        refreshRequestId: refreshReqId,
        clientVersion,
      }) => {
        const w = window as unknown as { __qwenAborts?: Map<string, AbortController> };
        const controller = new AbortController();
        const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
        (w.__qwenAborts ??= new Map()).set(reqId1, controller);
        try {
          let forceRefresh = false;

          for (let attempt = 0; attempt < 2; attempt += 1) {
            let token = "";
            let expiresAtMs: number | null = null;

            try {
              const rawToken = window.localStorage?.getItem("token")?.trim() ?? "";
              if (rawToken && rawToken !== "null" && rawToken !== "undefined") {
                token =
                  rawToken.startsWith('"') && rawToken.endsWith('"') && rawToken.length > 2
                    ? rawToken.slice(1, -1).trim()
                    : rawToken;
              }
              const stateRaw = window.localStorage?.getItem("qwen_access_token_state");
              if (stateRaw) {
                const parsed = JSON.parse(stateRaw) as { token?: unknown; expiresAt?: unknown };
                if (!token && typeof parsed?.token === "string") {
                  token = parsed.token.trim();
                }
                if (typeof parsed?.expiresAt === "number" && Number.isFinite(parsed.expiresAt)) {
                  expiresAtMs = parsed.expiresAt;
                }
              }
              if (expiresAtMs === null) {
                const rawAtExp = Number(window.localStorage?.getItem("at_expire_time"));
                if (Number.isFinite(rawAtExp) && rawAtExp > 0) {
                  expiresAtMs = rawAtExp;
                }
              }
              if (expiresAtMs === null && token && token.split(".").length === 3) {
                const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
                const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=");
                const jwtPayload = JSON.parse(atob(padded)) as { exp?: unknown };
                if (typeof jwtPayload?.exp === "number" && Number.isFinite(jwtPayload.exp)) {
                  expiresAtMs = jwtPayload.exp * 1000;
                }
              }
            } catch {
              // ignore storage/JWT decode errors
            }

            const cookieStr =
              typeof document !== "undefined" && typeof document.cookie === "string"
                ? document.cookie
                : "";
            const hasAuthCookie = /(?:^|;\s*)(?:aui|cnaui)=/.test(cookieStr);
            const isExpiringSoon =
              Boolean(token) && expiresAtMs !== null && expiresAtMs - Date.now() < 180_000;

            if (forceRefresh || isExpiringSoon || (!token && hasAuthCookie)) {
              try {
                const host = window.location?.hostname ?? "chat.qwen.ai";
                const authOrigin = host.endsWith(".com")
                  ? "https://auth.qwen.com"
                  : "https://auth.qwen.ai";
                const reqOrigin = window.location?.origin ?? "https://chat.qwen.ai";
                const rRes = await window.fetch(`${authOrigin}/api/v2/auths/refresh`, {
                  method: "GET",
                  credentials: "include",
                  signal: requestSignal,
                  headers: {
                    accept: "application/json",
                    version: clientVersion,
                    source: "web",
                    timezone: new Date().toString().replace(/\s*\(.+\)$/, ""),
                    "x-request-id": refreshReqId,
                    "x-request-origin": reqOrigin,
                  },
                });
                if (rRes.ok) {
                  const rJson = (await rRes.json()) as {
                    success?: unknown;
                    data?: { access_token?: unknown; expires_at?: unknown };
                  };
                  const newToken =
                    rJson?.success === true && typeof rJson?.data?.access_token === "string"
                      ? rJson.data.access_token.trim()
                      : "";
                  if (newToken) {
                    token = newToken;
                    let newExpMs =
                      typeof rJson?.data?.expires_at === "number"
                        ? rJson.data.expires_at * 1000
                        : 0;
                    if (!newExpMs && newToken.split(".").length === 3) {
                      try {
                        const b64 = newToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
                        const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=");
                        const jwtPayload = JSON.parse(atob(padded)) as { exp?: unknown };
                        if (typeof jwtPayload?.exp === "number") {
                          newExpMs = jwtPayload.exp * 1000;
                        }
                      } catch {
                        // ignore
                      }
                    }
                    if (!newExpMs) newExpMs = Date.now() + 900_000;
                    window.localStorage?.setItem("token", newToken);
                    window.localStorage?.setItem("at_expire_time", String(newExpMs));
                    window.localStorage?.setItem(
                      "qwen_access_token_state",
                      JSON.stringify({
                        version: 1,
                        stateId: refreshReqId,
                        token: newToken,
                        expiresAt: newExpMs,
                        updatedAt: Date.now(),
                        sourceId: "qwen-browser-harness",
                      }),
                    );
                  }
                }
              } catch {
                // ignore refresh network errors
              }
            }

            const headers: Record<string, string> = {
              accept: "application/json, text/plain, */*",
              version: clientVersion,
              source: "web",
              timezone: new Date().toString().replace(/\s*\(.+\)$/, ""),
              "x-request-id": attempt === 0 ? reqId1 : reqId2,
            };

            if (token && token !== "null" && token !== "undefined") {
              headers.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
            }
            if (method === "POST" || body !== undefined) {
              headers["content-type"] = "application/json";
            }

            const res = await window.fetch(targetPath, {
              method: method ?? "GET",
              credentials: "include",
              headers,
              body: body !== undefined ? JSON.stringify(body) : undefined,
              signal: requestSignal,
            });

            const contentType = res.headers.get("content-type") ?? "";
            const text = await res.text();
            if (attempt === 0 && text.toLowerCase().includes("token has expired")) {
              forceRefresh = true;
              continue;
            }

            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            return {
              status: res.status,
              contentType,
              url: res.url,
              json,
              text,
            };
          }

          throw new Error("Unreachable fetch loop exit");
        } finally {
          w.__qwenAborts.delete(reqId1);
        }
      },
      {
        apiPath,
        method: init?.method ?? "GET",
        body: init?.body,
        requestId,
        retryRequestId,
        refreshRequestId,
        clientVersion: QWEN_WEB_CLIENT_VERSION,
      },
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await result;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async openLoginWindow(): Promise<{ cdpUrl: string; url: string }> {
    const acquired = await this.ensureBrowser();
    let context = acquired.browser.contexts()[0];
    if (!context) {
      context = await acquired.browser.newContext();
    }
    let page = context.pages().find((p) => !p.isClosed() && p.url().startsWith(DEFAULT_QWEN_ORIGIN));
    if (!page) {
      page = await context.newPage();
      await page.goto(`${DEFAULT_QWEN_ORIGIN}/`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    }
    await page.bringToFront().catch(() => {});
    return { cdpUrl: acquired.cdpUrl, url: page.url() };
  }

  async checkAuthStatus(opts?: { createTabIfMissing?: boolean }): Promise<QwenAuthStatus> {
    const createTabIfMissing = opts?.createTabIfMissing ?? true;
    try {
      const acquired = await this.ensureBrowser();
      const context = acquired.browser.contexts()[0];
      if (!context) {
        return { authenticated: false, reason: "No browser context open." };
      }
      let page = context.pages().find((p) => !p.isClosed() && p.url().startsWith(DEFAULT_QWEN_ORIGIN));
      if (!page) {
        if (!createTabIfMissing) {
          return {
            authenticated: false,
            reason: "Waiting for browser tab on chat.qwen.ai (OAuth/login in progress).",
          };
        }
        page = await context.newPage();
        await page.goto(`${DEFAULT_QWEN_ORIGIN}/`, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }

      const url = page.url();
      if (/\/(login|auth|signin|register)/i.test(url)) {
        return { authenticated: false, reason: `Tab is on login page (${url}).` };
      }

      const challenge = await page
        .evaluate(() => {
          const el = document.querySelector(
            '#nc_1_wrapper, .baxia-dialog, iframe[src*="captcha"], iframe[src*="baxia"], iframe[src*="punish"]',
          );
          if (!el) return false;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .catch(() => false);
      if (challenge) {
        return {
          authenticated: false,
          reason: "Verification challenge visible in browser window.",
        };
      }

      const chatsRes = await this.fetchJsonInPage(
        page,
        "/api/v2/chats/?page=1&exclude_project=true",
      );
      if (chatsRes.status === 200 && chatsRes.json && typeof chatsRes.json === "object") {
        const data = chatsRes.json as Record<string, unknown>;
        if (data.success === true) {
          const list = Array.isArray(data.data) ? data.data : [];
          return {
            authenticated: true,
            chatCount: list.length,
          };
        }
        if (data.success === false) {
          const errData =
            data.data && typeof data.data === "object"
              ? (data.data as Record<string, unknown>)
              : undefined;
          const detail =
            (typeof errData?.details === "string" && errData.details) ||
            (typeof errData?.code === "string" && errData.code) ||
            "Unauthenticated";
          return {
            authenticated: false,
            reason: detail,
          };
        }
      }

      if (chatsRes.status === 401 || chatsRes.status === 403 || chatsRes.status === 307) {
        return {
          authenticated: false,
          reason: `HTTP ${chatsRes.status} from /api/v2/chats/`,
        };
      }

      // Also try /api/v1/auths/ as secondary probe
      const authRes = await this.fetchJsonInPage(page, "/api/v1/auths/");
      if (authRes.status === 200 && authRes.json && typeof authRes.json === "object") {
        const obj = authRes.json as Record<string, unknown>;
        const userId =
          (typeof obj.id === "string" && obj.id) ||
          (obj.data && typeof (obj.data as Record<string, unknown>).id === "string"
            ? ((obj.data as Record<string, unknown>).id as string)
            : undefined);
        if (userId) {
          return { authenticated: true, userId };
        }
      }

      return {
        authenticated: false,
        reason: `Unexpected auth check response (${chatsRes.status} ${chatsRes.contentType}).`,
      };
    } catch (err) {
      return {
        authenticated: false,
        reason: (err as Error).message,
      };
    }
  }

  async listModels(forceRefresh = false): Promise<QwenModelInfo[]> {
    const cached = readCachedModelsSync();
    if (!forceRefresh && cached.fresh) {
      return cached.models;
    }

    try {
      const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
      for (const endpoint of ["/api/models", "/api/v2/models"]) {
        const res = await this.fetchJsonInPage(page, endpoint);
        if (
          res.json &&
          typeof res.json === "object" &&
          (res.json as Record<string, unknown>).success === false
        ) {
          if (forceRefresh) {
            throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
          }
          break;
        }
        if (res.status === 200 && res.json) {
          const parsed = parseModelsResponse(res.json);
          if (parsed.length > 0) {
            writeCachedModelsSync(parsed);
            return parsed;
          }
        }
        if (res.status === 401 || res.status === 403) {
          if (forceRefresh) {
            throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
          }
          break;
        }
      }
    } catch (err) {
      if (forceRefresh) {
        throw err;
      }
    }

    return cached.models;
  }

  async apiRequest(
    method: QwenApiMethod,
    apiPath: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!apiPath.startsWith("/api/v2/")) {
      throw new QwenApiError(`Refusing to call a non-/api/v2 path: ${apiPath}`);
    }
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const res = await this.fetchJsonInPage(page, apiPath, { method, body, signal });
    if (res.status !== 200 || !res.json || typeof res.json !== "object") {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    const obj = res.json as { success?: unknown; data?: unknown; request_id?: unknown };
    if (obj.success !== true) {
      const classified = classifyHttpFailure(res.status, res.contentType, res.text, res.url);
      if (classified instanceof AuthRequiredError || classified instanceof VerificationRequiredError) {
        throw classified;
      }
      const info = (obj.data ?? {}) as { code?: unknown; details?: unknown };
      const reason = [info.code, info.details].filter((v) => typeof v === "string" && v).join(": ");
      throw new QwenApiError(`Qwen Web ${method} ${apiPath.split("?")[0]} failed: ${reason || res.text.slice(0, 300)}`, {
        status: res.status,
        requestId: typeof obj.request_id === "string" ? obj.request_id : undefined,
        details: obj,
      });
    }
    return obj.data;
  }

  async createChat(modelId: string, chatType: QwenChatType = "t2t", projectId?: string): Promise<string> {
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const reqBody = buildNewChatRequest(modelId, Date.now(), chatType, projectId);
    const res = await this.fetchJsonInPage(page, "/api/v2/chats/new", {
      method: "POST",
      body: reqBody,
    });

    if (res.status !== 200 || !res.json || typeof res.json !== "object") {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }

    const obj = res.json as Record<string, unknown>;
    const data = obj.data as Record<string, unknown> | undefined;
    const chatId = typeof data?.id === "string" ? data.id : "";
    if (obj.success !== true || !chatId) {
      const classified = classifyHttpFailure(res.status, res.contentType, res.text, res.url);
      if (
        classified instanceof AuthRequiredError ||
        classified instanceof VerificationRequiredError
      ) {
        throw classified;
      }
      throw new QwenApiError(`Failed to create Qwen chat: ${res.text.slice(0, 300)}`, {
        status: res.status,
        requestId: typeof obj.request_id === "string" ? obj.request_id : undefined,
        details: obj,
      });
    }

    return chatId;
  }

  async listChats(opts?: { page?: number; signal?: AbortSignal }): Promise<QwenChatSummary[]> {
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const pageNum = Math.max(1, Math.trunc(opts?.page ?? 1));
    const res = await this.fetchJsonInPage(
      page,
      `/api/v2/chats/?page=${pageNum}&exclude_project=true`,
      { signal: opts?.signal },
    );
    if (res.status !== 200 || !res.json || typeof res.json !== "object") {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    if ((res.json as Record<string, unknown>).success === false) {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    return parseChatsResponse(res.json);
  }

  async getChatHistory(chatId: string): Promise<QwenChatHistory> {
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const res = await this.fetchJsonInPage(
      page,
      `/api/v2/chats/${encodeURIComponent(chatId)}`,
    );
    if (res.status !== 200 || !res.json || typeof res.json !== "object") {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    if ((res.json as Record<string, unknown>).success === false) {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    return parseChatHistoryResponse(res.json, chatId);
  }

  async downloadImage(url: string): Promise<Buffer> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > 0) {
          return buf;
        }
      }
    } catch {
      // fall through to in-page fetch (CDN may require browser cookies/referer)
    }

    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const base64 = await page.evaluate(async (target: string) => {
      const res = await window.fetch(target, {
        credentials: "include",
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        throw new Error(`Image download failed: HTTP ${res.status}`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 25 * 1024 * 1024) {
        throw new Error("Image is larger than 25 MB.");
      }
      let binary = "";
      const chunkSize = 0x8000;
      for (let i = 0; i < buf.length; i += chunkSize) {
        binary += String.fromCharCode(...buf.subarray(i, i + chunkSize));
      }
      return btoa(binary);
    }, url);
    return Buffer.from(base64, "base64");
  }

  async uploadFile(file: { name: string; mime: string; data: Buffer; signal?: AbortSignal }): Promise<QwenUploadedFile> {
    file.signal?.throwIfAborted();
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const filetype = file.mime.startsWith("image/")
      ? "image"
      : file.mime.startsWith("video/")
        ? "video"
        : file.mime.startsWith("audio/")
          ? "audio"
          : "file";
    const res = await this.fetchJsonInPage(page, "/api/v2/files/getstsToken", {
      method: "POST",
      body: {
        filename: file.name,
        filesize: String(file.data.byteLength),
        filetype,
      },
    });
    if (res.status !== 200 || !res.json || typeof res.json !== "object") {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    const obj = res.json as Record<string, unknown>;
    const data = obj.data as Record<string, unknown> | undefined;
    if (obj.success !== true || !data) {
      throw new QwenApiError(`Failed to get OSS STS token: ${res.text.slice(0, 300)}`, {
        status: res.status,
      });
    }
    const credentials: OssStsCredentials = {
      accessKeyId: String(data.access_key_id ?? ""),
      accessKeySecret: String(data.access_key_secret ?? ""),
      securityToken: String(data.security_token ?? ""),
      bucket: String(data.bucketname ?? ""),
      region: String(data.region ?? ""),
      endpoint: String(data.endpoint ?? ""),
      filePath: String(data.file_path ?? ""),
      fileUrl: String(data.file_url ?? ""),
      fileId: String(data.file_id ?? ""),
    };
    if (!credentials.accessKeyId || !credentials.bucket || !credentials.filePath) {
      throw new QwenApiError(`Incomplete OSS STS response: ${res.text.slice(0, 300)}`);
    }
    await putObjectWithSts(credentials, file.data, file.mime);
    file.signal?.throwIfAborted();
    if (filetype === "file") await this.parseUploadedDocument(page, credentials.fileId, file.signal);
    return {
      id: credentials.fileId,
      url: credentials.fileUrl,
      name: file.name,
      fileType: file.mime,
      size: file.data.byteLength,
    };
  }

  private async parseUploadedDocument(page: Page, fileId: string, signal?: AbortSignal): Promise<void> {
    const submit = await this.fetchJsonInPage(page, "/api/v2/files/parse", {
      method: "POST", body: { file_id: fileId }, signal,
    });
    if (submit.status !== 200 || (submit.json as { success?: boolean } | null)?.success !== true) {
      throw classifyHttpFailure(submit.status, submit.contentType, submit.text, submit.url);
    }
    const deadline = Date.now() + 90_000;
    do {
      await delay(2_000, undefined, { signal });
      const poll = await this.fetchJsonInPage(page, "/api/v2/files/parse/status", {
        method: "POST", body: { file_id_list: [fileId] }, signal,
      });
      if (poll.status !== 200 || (poll.json as { success?: boolean } | null)?.success !== true) {
        throw classifyHttpFailure(poll.status, poll.contentType, poll.text, poll.url);
      }
      const files = (poll.json as { data?: Array<{ file_id: string; status: string }> }).data;
      const status = Array.isArray(files) ? files.find((file) => file.file_id === fileId)?.status : undefined;
      if (status === "success") return;
      if (status === "failed") throw new QwenApiError("Qwen could not parse the uploaded document.");
    } while (Date.now() < deadline);
    throw new QwenApiError("Timed out waiting for Qwen to parse the uploaded document.");
  }

  private async runAsyncTurn(
    page: Page,
    chatId: string,
    body: QwenCompletionRequest,
    callbacks: QwenStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<QwenTurnResult> {
    let responseId: string | undefined;
    let answer = "";
    const result = () => ({ chatId, responseId, thought: "", answer, aborted: signal?.aborted });
    if (signal?.aborted) return result();

    let res;
    try {
      res = await this.fetchJsonInPage(page, `/api/v2/chat/completions?chat_id=${encodeURIComponent(chatId)}`, {
        method: "POST", body, signal,
      });
    } catch (err) {
      if (signal?.aborted) return result();
      throw err;
    }
    if (res.status !== 200 || (res.json as { success?: boolean } | null)?.success !== true) {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    const submitted = parseAsyncCompletion(res.json);
    responseId = submitted.responseId;
    callbacks.onResponseCreated?.({ chatId, responseId, parentId: submitted.parentId });
    answer = submitted.answer;

    if (submitted.taskId) {
      const deadline = Date.now() + 12 * 60_000;
      try {
        while (!signal?.aborted) {
          const status = await this.fetchJsonInPage(page, `/api/v2/task/status/${encodeURIComponent(submitted.taskId)}`, { signal });
          if (signal?.aborted) return result();
          if (status.status !== 200 || (status.json as { success?: boolean } | null)?.success !== true) {
            throw classifyHttpFailure(status.status, status.contentType, status.text, status.url);
          }
          const task = (status.json as { data?: { task_status?: string; content?: unknown; message?: string } }).data;
          if (task?.task_status === "success") {
            answer = typeof task.content === "string" ? task.content : JSON.stringify(task.content ?? {});
            break;
          }
          if (task?.task_status !== "running") {
            throw new QwenApiError(task?.message ?? "Qwen media task failed.");
          }
          if (Date.now() >= deadline) {
            throw new QwenApiError(`Qwen media task is still running. View progress at https://chat.qwen.ai/c/${chatId}`);
          }
          await delay(5_000, undefined, { signal });
        }
      } catch (err) {
        if (!signal?.aborted) throw err;
      }
    }
    if (answer && !signal?.aborted) callbacks.onTextDelta?.(answer);
    return result();
  }

  async streamTurn(
    params: QwenStreamTurnParams,
    callbacks: QwenStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<QwenTurnResult> {
    // After a stop, Qwen Web needs a moment to close the previous response and
    // rejects the next message with CHAT_IN_PROGRESS. Nothing was streamed yet.
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        return await this.streamTurnOnce(params, callbacks, signal);
      } catch (err) {
        if (!isChatInProgress(err) || Date.now() > deadline || signal?.aborted) throw err;
        await delay(1_500, undefined, { signal }).catch(() => {});
        signal?.throwIfAborted();
      }
    }
  }

  private async streamTurnOnce(
    params: QwenStreamTurnParams,
    callbacks: QwenStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<QwenTurnResult> {
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    const body = buildCompletionRequest(params);
    if (!body.stream) return this.runAsyncTurn(page, params.chatId, body, callbacks, signal);

    await this.ensureStreamBinding(page);
    const reqId = randomUUID();
    const requestId = randomUUID();
    const retryRequestId = randomUUID();
    const refreshRequestId = randomUUID();
    const acc = new QwenSseAccumulator(params.chatId);
    acc.imageMode = params.chatType === "t2i" || params.chatType === "image_edit" ||
      (params.webMode !== undefined && params.webMode !== "chat");
    acc.waitForStreamEnd = params.autoSearch || (params.webMode !== undefined && params.webMode !== "chat");

    const onAbort = () => {
      page
        .evaluate((id) => {
          const map = (window as unknown as { __qwenAborts?: Map<string, AbortController> })
            .__qwenAborts;
          map?.get(id)?.abort();
        }, reqId)
        .catch(() => {});
    };

    if (signal?.aborted) {
      return acc.result(true);
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    let bridgeError: Error | null = null;
    let wasAborted = false;
    let resolveStreamDone!: () => void;

    // Some responses (e.g. held/baxed streams) never close after the final frame;
    // once the accumulator is done, give the stream a short grace period then abort.
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let graceCompleted = false;
    const armGrace = () => {
      if (graceTimer || graceCompleted) return;
      graceTimer = setTimeout(() => {
        graceCompleted = true;
        onAbort();
      }, 5000);
    };
    const clearGrace = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    const streamDone = new Promise<void>((resolve) => {
      resolveStreamDone = resolve;
      this.streamListeners.set(reqId, (evt) => {
        if (evt.type === "line") {
          acc.feedLine(evt.line, callbacks);
          if (acc.stoppedForNativeCall && !graceCompleted) {
            clearGrace();
            graceCompleted = true;
            onAbort();
          } else if (acc.done) {
            armGrace();
          }
          return;
        }
        if (evt.type === "http_error") {
          bridgeError = classifyHttpFailure(evt.status, evt.contentType, evt.body);
          this.streamListeners.delete(reqId);
          clearGrace();
          resolve();
          return;
        }
        if (evt.type === "error") {
          if (signal?.aborted) {
            wasAborted = true;
          } else if (evt.aborted && graceCompleted) {
            // grace abort after a complete response: treat as normal end
          } else if (evt.aborted) {
            wasAborted = true;
          } else {
            bridgeError = new QwenApiError(evt.message);
          }
          this.streamListeners.delete(reqId);
          clearGrace();
          resolve();
          return;
        }
        if (evt.type === "end") {
          this.streamListeners.delete(reqId);
          clearGrace();
          resolve();
        }
      });
    });

    // Kick off in-page streaming fetch (do not await reader inside evaluate return; it streams via binding)
    const evalPromise = page
      .evaluate(
        async ({
          reqId: id,
          requestId: reqId1,
          retryRequestId: reqId2,
          refreshRequestId: refreshReqId,
          chatId,
          payload,
          bindingName,
          clientVersion,
        }) => {
          const w = window as unknown as Record<string, unknown> & {
            __qwenAborts?: Map<string, AbortController>;
          };
          const emit = w[bindingName] as (msg: unknown) => Promise<void> | void;
          if (!w.__qwenAborts) {
            w.__qwenAborts = new Map();
          }
          const ac = new AbortController();
          w.__qwenAborts.set(id, ac);

          try {
            if (window.location.pathname !== `/c/${chatId}`) {
              window.history.replaceState(null, "", `/c/${chatId}`);
            }

            let res: Response | null = null;
            let contentType = "";
            let forceRefresh = false;

            for (let attempt = 0; attempt < 2; attempt += 1) {
              let token = "";
              let expiresAtMs: number | null = null;

              try {
                const rawToken = window.localStorage?.getItem("token")?.trim() ?? "";
                if (rawToken && rawToken !== "null" && rawToken !== "undefined") {
                  token =
                    rawToken.startsWith('"') && rawToken.endsWith('"') && rawToken.length > 2
                      ? rawToken.slice(1, -1).trim()
                      : rawToken;
                }
                const stateRaw = window.localStorage?.getItem("qwen_access_token_state");
                if (stateRaw) {
                  const parsedState = JSON.parse(stateRaw) as {
                    token?: unknown;
                    expiresAt?: unknown;
                  };
                  if (!token && typeof parsedState?.token === "string") {
                    token = parsedState.token.trim();
                  }
                  if (
                    typeof parsedState?.expiresAt === "number" &&
                    Number.isFinite(parsedState.expiresAt)
                  ) {
                    expiresAtMs = parsedState.expiresAt;
                  }
                }
                if (expiresAtMs === null) {
                  const rawAtExp = Number(window.localStorage?.getItem("at_expire_time"));
                  if (Number.isFinite(rawAtExp) && rawAtExp > 0) {
                    expiresAtMs = rawAtExp;
                  }
                }
                if (expiresAtMs === null && token && token.split(".").length === 3) {
                  const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
                  const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=");
                  const jwtPayload = JSON.parse(atob(padded)) as { exp?: unknown };
                  if (typeof jwtPayload?.exp === "number" && Number.isFinite(jwtPayload.exp)) {
                    expiresAtMs = jwtPayload.exp * 1000;
                  }
                }
              } catch {
                // ignore
              }

              const cookieStr =
                typeof document !== "undefined" && typeof document.cookie === "string"
                  ? document.cookie
                  : "";
              const hasAuthCookie = /(?:^|;\s*)(?:aui|cnaui)=/.test(cookieStr);
              const isExpiringSoon =
                Boolean(token) && expiresAtMs !== null && expiresAtMs - Date.now() < 180_000;

              if (forceRefresh || isExpiringSoon || (!token && hasAuthCookie)) {
                try {
                  const host = window.location?.hostname ?? "chat.qwen.ai";
                  const authOrigin = host.endsWith(".com")
                    ? "https://auth.qwen.com"
                    : "https://auth.qwen.ai";
                  const reqOrigin = window.location?.origin ?? "https://chat.qwen.ai";
                  const rRes = await window.fetch(`${authOrigin}/api/v2/auths/refresh`, {
                    method: "GET",
                    credentials: "include",
                    headers: {
                      accept: "application/json",
                      version: clientVersion,
                      source: "web",
                      timezone: new Date().toString().replace(/\s*\(.+\)$/, ""),
                      "x-request-id": refreshReqId,
                      "x-request-origin": reqOrigin,
                    },
                    signal: ac.signal,
                  });
                  if (rRes.ok) {
                    const rJson = (await rRes.json()) as {
                      success?: unknown;
                      data?: { access_token?: unknown; expires_at?: unknown };
                    };
                    const newToken =
                      rJson?.success === true && typeof rJson?.data?.access_token === "string"
                        ? rJson.data.access_token.trim()
                        : "";
                    if (newToken) {
                      token = newToken;
                      let newExpMs =
                        typeof rJson?.data?.expires_at === "number"
                          ? rJson.data.expires_at * 1000
                          : 0;
                      if (!newExpMs && newToken.split(".").length === 3) {
                        try {
                          const b64 = newToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
                          const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=");
                          const jwtPayload = JSON.parse(atob(padded)) as { exp?: unknown };
                          if (typeof jwtPayload?.exp === "number") {
                            newExpMs = jwtPayload.exp * 1000;
                          }
                        } catch {
                          // ignore
                        }
                      }
                      if (!newExpMs) newExpMs = Date.now() + 900_000;
                      window.localStorage?.setItem("token", newToken);
                      window.localStorage?.setItem("at_expire_time", String(newExpMs));
                      window.localStorage?.setItem(
                        "qwen_access_token_state",
                        JSON.stringify({
                          version: 1,
                          stateId: refreshReqId,
                          token: newToken,
                          expiresAt: newExpMs,
                          updatedAt: Date.now(),
                          sourceId: "qwen-browser-harness",
                        }),
                      );
                    }
                  }
                } catch {
                  // ignore refresh errors
                }
              }

              const headers: Record<string, string> = {
                accept: "application/json",
                "content-type": "application/json",
                version: clientVersion,
                source: "web",
                "x-accel-buffering": "no",
                timezone: new Date().toString().replace(/\s*\(.+\)$/, ""),
                "x-request-id": attempt === 0 ? reqId1 : reqId2,
              };

              if (token && token !== "null" && token !== "undefined") {
                headers.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
              }

              res = await window.fetch(
                `/api/v2/chat/completions?chat_id=${encodeURIComponent(chatId)}`,
                {
                  method: "POST",
                  credentials: "include",
                  headers,
                  body: JSON.stringify(payload),
                  signal: ac.signal,
                },
              );

              contentType = res.headers.get("content-type") ?? "";
              if (!res.ok || contentType.includes("text/html")) {
                const text = await res.text();
                await emit({
                  reqId: id,
                  type: "http_error",
                  status: res.status,
                  contentType,
                  body: text.slice(0, 4000),
                });
                return;
              }

              if (contentType.includes("application/json")) {
                const text = await res.text();
                if (attempt === 0 && text.toLowerCase().includes("token has expired")) {
                  forceRefresh = true;
                  continue;
                }
                let parsed: Record<string, unknown> | undefined;
                try {
                  parsed = JSON.parse(text) as Record<string, unknown>;
                } catch {
                  parsed = undefined;
                }
                if (!parsed || parsed.success === false || parsed.error || parsed.code) {
                  await emit({
                    reqId: id,
                    type: "http_error",
                    status: res.status,
                    contentType,
                    body: text.slice(0, 4000),
                  });
                  return;
                }
                await emit({ reqId: id, type: "line", line: `data: ${text}` });
                await emit({ reqId: id, type: "end" });
                return;
              }

              break;
            }

            if (!res || !res.body) {
              await emit({
                reqId: id,
                type: "error",
                message: "Response body stream was empty.",
              });
              return;
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";

            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split(/\r?\n/);
              buf = lines.pop() ?? "";
              for (const line of lines) {
                if (line.trim().length > 0) {
                  await emit({ reqId: id, type: "line", line });
                }
              }
            }

            const tail = buf + decoder.decode();
            for (const line of tail.split(/\r?\n/)) {
              if (line.trim().length > 0) {
                await emit({ reqId: id, type: "line", line });
              }
            }

            await emit({ reqId: id, type: "end" });
          } catch (err) {
            const name = (err as Error)?.name ?? "";
            const message = (err as Error)?.message ?? String(err);
            await emit({
              reqId: id,
              type: "error",
              message,
              aborted: name === "AbortError",
            });
          } finally {
            w.__qwenAborts.delete(id);
          }
        },
        {
          reqId,
          requestId,
          retryRequestId,
          refreshRequestId,
          chatId: params.chatId,
          payload: body,
          bindingName: this.bindingName,
          clientVersion: QWEN_WEB_CLIENT_VERSION,
        },
      )
      .catch((err: Error) => {
        if (this.streamListeners.has(reqId)) {
          bridgeError = new QwenApiError(`Browser execution failed: ${err.message}`);
          this.streamListeners.delete(reqId);
        }
        clearGrace();
        resolveStreamDone();
      });

    await Promise.all([streamDone, evalPromise]);
    clearGrace();
    signal?.removeEventListener("abort", onAbort);

    if (acc.stoppedForNativeCall && acc.responseId && !wasAborted && !signal?.aborted) {
      // The model would keep generating after the server rejects its call.
      await this.fetchJsonInPage(
        page,
        `/api/v2/chat/completions/stop?chat_id=${encodeURIComponent(params.chatId)}`,
        {
          method: "POST",
          body: { chat_id: params.chatId, response_id: acc.responseId },
          signal: AbortSignal.timeout(3_000),
        },
      ).catch(() => {});
    }
    if (wasAborted || signal?.aborted) {
      if (acc.responseId && !acc.done) {
        await this.fetchJsonInPage(
          page,
          `/api/v2/chat/completions/stop?chat_id=${encodeURIComponent(params.chatId)}`,
          {
            method: "POST",
            body: { chat_id: params.chatId, response_id: acc.responseId },
            signal: AbortSignal.timeout(3_000),
          },
        ).catch(() => {});
      }
      return acc.result(true);
    }
    if (bridgeError) {
      throw bridgeError;
    }
    if (acc.error) {
      throw new QwenApiError(`Qwen stream error: ${acc.error}`);
    }
    return acc.result(false);
  }

  async close(): Promise<void> {
    await this.connecting?.catch(() => undefined);
    if (this.acquired) {
      await this.acquired.close();
      this.acquired = null;
    }
  }
}
