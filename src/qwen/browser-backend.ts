import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright-core";
import { acquireBrowser, type AcquiredBrowser } from "../browser/broker.js";
import { chatgptModelInfos } from "../chatgpt/models.js";
import { claudeModelInfos } from "../claude/models.js";
import { geminiModelInfos } from "../gemini/models.js";
import {
  currentAccount,
  currentProvider,
  DEFAULT_ACCOUNT,
  DEFAULT_FALLBACK_MODELS,
  DEFAULT_QWEN_ORIGIN,
  ensureHarnessDirs,
  getHarnessPaths,
  needsRemoteDisplay,
  type QwenModelInfo,
} from "../config.js";
import {
  AuthRequiredError,
  HarnessError,
  isQwenOverloaded,
  QWEN_LIMIT_REACHED_PREFIX,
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
  type QwenChatHistoryOptions,
  type QwenChatSummary,
  type QwenApiMethod,
  type QwenChatType,
  type QwenCompletionRequest,
  type QwenMediaJob,
  type QwenStreamCallbacks,
  type QwenStreamTurnParams,
  type QwenTurnResult,
  type QwenUploadedFile,
  QwenSseAccumulator,
} from "./protocol.js";
import { QwenMediaJobStore } from "./media-jobs.js";
import { WEB_MODES } from "./web-modes.js";
import { BrowserTabRegistry, findSessionTab, openSessionTab, runBrowserAction, type BrowserActionResult } from "./browser-tool.js";
import { buildUsageLimits, clearSignedOut, modelLimitReached, readLimitsCache, saveLimitsCache, type QwenUsageLimits } from "./limits.js";
import { touchBrowserActivity } from "../browser/activity.js";
import { ensureHelperDaemon } from "../browser/daemon.js";
import {
  DirectQwenClient,
  ENTITLEMENT_HOST,
  jwtExpiry,
  MEMBER_HOST,
  qwenCookies,
  readSessionSnapshot,
  USAGE_LIMIT_REQUESTS,
  writeSessionSnapshot,
  updateSessionSnapshot,
  jwtIssuedAt,
  unappliedCookieRotation,
  unlessAborted,
  type AccountServiceRequest,
  type JsonResponse,
  type SessionCookie,
} from "./direct-client.js";
import { parseBilling, UsageLedger, type QwenBilling, type UsageRecord } from "./usage-ledger.js";

import { putObjectWithSts, type OssStsCredentials } from "./oss.js";
import { deleteChat } from "./workspace-api.js";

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

export function readCachedModelsSync(account?: string): { models: QwenModelInfo[]; fresh: boolean } {
  // Gemini Web's model list is fixed by the harness, not cached from the service.
  if (currentProvider() === "gemini") return { models: geminiModelInfos(readLimitsCache(account)?.limits.plan?.type), fresh: true };
  // ChatGPT's and Claude's lists are cached from the web app; the built-in list stands in until then.
  const provider = currentProvider();
  const planType = provider === "claude" ? readLimitsCache(account)?.limits.plan?.type : undefined;
  const fallback = provider === "chatgpt"
    ? chatgptModelInfos()
    : provider === "claude"
      ? claudeModelInfos(undefined, planType)
      : DEFAULT_FALLBACK_MODELS;
  const { modelsCachePath } = getHarnessPaths(account);
  if (!fs.existsSync(modelsCachePath)) {
    return { models: [...fallback], fresh: false };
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
  return { models: [...fallback], fresh: false };
}

export function writeCachedModelsSync(models: QwenModelInfo[], account?: string): void {
  if (models.length === 0) return;
  const paths = ensureHarnessDirs(account);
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
  // The address without its query: that holds the person's words, such as a search for "captcha".
  const lower = `${url.split(/[?#]/)[0]}\n${bodyText.slice(0, 2000)}`.toLowerCase();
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

  // A failing server says nothing about the sign-in: a gateway's error page links to "sign in" as any page does.
  if (
    status < 500 && (
      status === 401 ||
      status === 403 ||
      status === 307 ||
      lower.includes("unauthorized") ||
      lower.includes("not login") ||
      lower.includes("please login") ||
      (contentType.includes("text/html") && (lower.includes("login") || lower.includes("sign in")))
    )
  ) {
    return new AuthRequiredError();
  }

  return new QwenApiError(
    `Qwen API returned HTTP ${status} (${contentType || "unknown"}): ${bodyText.slice(0, 300)}`,
    { status },
  );
}

const EMPTY_STREAM_MESSAGE = "Qwen Web closed the stream before starting a reply";
const RENEW_FAILED_MESSAGE =
  "Qwen Web rejected the request and its sign-in token could not be renewed (network or server error). " +
  "Send it again; if this keeps happening, run `chatrig login qwen`.";


function isChatInProgress(err: unknown): boolean {
  return err instanceof QwenApiError && err.message.includes("CHAT_IN_PROGRESS");
}

/**
 * The harness marks its own chat.qwen.ai tab with this window.name (it survives
 * navigation). Other chat.qwen.ai tabs in the same Chrome, opened by the person
 * or by other tools, are never used while the marked tab exists: reloading such
 * a tab would otherwise cut the harness's requests.
 */
const HARNESS_TAB_NAME = "chatrig";
const markedTabs = new WeakSet<Page>();

export async function findQwenTab(pages: Page[], accept: (url: string) => boolean = () => true): Promise<Page | undefined> {
  // The whole origin: the test browser tab may be anywhere, such as chat.qwen.ai.example.com.
  const onQwen = (url: string) => URL.canParse(url) && new URL(url).origin === DEFAULT_QWEN_ORIGIN;
  const candidates = pages.filter((p) => !p.isClosed() && onQwen(p.url()) && accept(p.url()));
  if (candidates.length <= 1) return candidates[0];
  for (const page of candidates) {
    if (markedTabs.has(page)) return page;
    const name = await page.evaluate(() => window.name).catch(() => "");
    if (name === HARNESS_TAB_NAME) return page;
  }
  return candidates[0];
}

async function markQwenTab(page: Page): Promise<void> {
  if (markedTabs.has(page)) return;
  await page.evaluate((name) => { window.name = name; }, HARNESS_TAB_NAME).catch(() => {});
  markedTabs.add(page);
}

export class BrowserQwenBackend implements QwenBackend {
  readonly kind = "browser" as const;
  readonly provider = "qwen" as const;

  private readonly cdpUrl?: string;
  private readonly headless?: boolean;
  private readonly mediaJobs: QwenMediaJobStore;
  private acquired: AcquiredBrowser | null = null;
  private connecting?: Promise<AcquiredBrowser>;
  private streamListeners = new Map<string, (evt: StreamBridgeEvent) => void>();

  /** The Qwen account this backend signs in as; each account has its own Chrome. */
  readonly account: string;

  constructor(opts?: { cdpUrl?: string; headless?: boolean; account?: string }) {
    this.cdpUrl = opts?.cdpUrl;
    this.headless = opts?.headless;
    this.account = opts?.account ?? currentAccount();
    this.mediaJobs = new QwenMediaJobStore(getHarnessPaths(this.account).accountHome);
  }

  private async ensureBrowser(): Promise<AcquiredBrowser> {
    touchBrowserActivity(Date.now(), this.account);
    if (this.acquired && this.acquired.browser.isConnected()) {
      return this.acquired;
    }
    this.connecting ??= acquireBrowser({
      cdpUrl: this.cdpUrl,
      headless: this.headless,
      // A page opened with a replaced refresh token would sign itself out before the new one is in place.
      initialUrl: unappliedCookieRotation(readSessionSnapshot(this.account)) ? "about:blank" : `${DEFAULT_QWEN_ORIGIN}/`,
      account: this.account,
    }).then(async (acquired) => {
      this.acquired = acquired;
      // The helper daemon closes this Chrome again once it is idle.
      if (acquired.launchedNew) void ensureHelperDaemon().catch(() => {});
      const context = acquired.browser.contexts()[0];
      if (context) await this.restoreRotatedCookies(context).catch(() => {});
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

    let candidate = await findQwenTab(pages, (u) => !isAuthPath(u));

    if (!candidate && !opts?.createIfOnlyAuthPage) {
      candidate = await findQwenTab(pages);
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

    try {
      await this.assertPageNotBlocked(candidate);
    } catch (err) {
      throw await this.showWindowForUser(err as Error, candidate.url());
    }
    await markQwenTab(candidate);
    await this.saveSession(context, candidate).catch(() => {});
    return { context, page: candidate };
  }

  private sessionSavedAt = 0;

  /**
   * A sign-in or verification page needs a person. A headless harness Chrome is
   * reopened with a window on the same profile so it can be completed there.
   */
  private async showWindowForUser(err: Error, url: string): Promise<Error> {
    if (!(err instanceof VerificationRequiredError || err instanceof AuthRequiredError)) return err;
    if (this.cdpUrl || !this.acquired?.headless) return err;
    if (needsRemoteDisplay()) {
      const what = err instanceof VerificationRequiredError
        ? "chat.qwen.ai asks for a verification."
        : "Authentication required for chat.qwen.ai.";
      return new (err.constructor as new (message: string) => Error)(
        `${what} This server has no screen: run \`chatrig login qwen --remote --account ${this.account}\` here ` +
          "(from your computer: `chatrig login qwen --ssh user@host`), complete it in the viewer, then retry.",
      );
    }
    try {
      await this.close();
      this.acquired = await acquireBrowser({ headless: false, initialUrl: url, account: this.account });
    } catch {
      return err;
    }
    return new (err.constructor as new (message: string) => Error)(
      `${err.message} A Chrome window is open now: complete the check there, then retry.`,
    );
  }

  /**
   * Saves the sign-in cookies and access token so limits, chat lists and history
   * can be read without Chrome (see direct-client.ts). At most every 5 minutes.
   */
  private async saveSession(context: BrowserContext, page: Page): Promise<void> {
    // Not only on connecting: Node may renew while this Chrome is open, and saving its old cookie would lose the new one.
    await this.restoreRotatedCookies(context);
    if (Date.now() - this.sessionSavedAt < 5 * 60_000) return;
    const cookies = qwenCookies(await context.cookies());
    if (!cookies.some((c) => c.name === "refresh_token")) return;
    const { userAgent, token } = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      token: (window.localStorage?.getItem("token") ?? "").replace(/^"|"$/g, ""),
    }));
    const previous = readSessionSnapshot(this.account);
    const pageExpiry = token ? jwtExpiry(token) ?? 0 : 0;
    // Keep whichever access token was issued last: the page's or one renewed from Node. Not the one that lives
    // longer, since Qwen revokes older tokens well before they expire.
    const keepPrevious = Boolean(previous?.token) && (!token || (jwtIssuedAt(previous!.token!) ?? 0) > (jwtIssuedAt(token) ?? 0));
    // A guest page keeps the dead refresh token. A newer savedAt would count the account as signed in again.
    const refreshToken = (list: SessionCookie[]) => list.find((c) => c.name === "refresh_token")?.value;
    const stillDead = previous !== undefined && Boolean(readLimitsCache(this.account)?.signedOutAt) &&
      refreshToken(previous.cookies) === refreshToken(cookies);
    writeSessionSnapshot({
      version: 1,
      savedAt: stillDead ? previous.savedAt : Date.now(),
      userAgent,
      cookies,
      ...(keepPrevious
        ? { token: previous?.token, tokenExpiresAt: previous?.tokenExpiresAt }
        : token ? { token, tokenExpiresAt: pageExpiry || undefined } : {}),
      ...(previous?.chatApiBlockedUntil ? { chatApiBlockedUntil: previous.chatApiBlockedUntil } : {}),
    }, this.account);
    this.sessionSavedAt = Date.now();
  }

  /** Copies a refresh token that Node renewed back into Chrome, so both stay signed in. */
  private async restoreRotatedCookies(context: BrowserContext): Promise<void> {
    const snap = readSessionSnapshot(this.account);
    if (!unappliedCookieRotation(snap)) return;
    const cookie = snap.cookies.find((c) => c.name === "refresh_token");
    if (!cookie) return;
    let held = false;
    if (snap.cookiesRotatedFrom !== undefined) {
      const inChrome = (await context.cookies()).find((c) => c.name === "refresh_token")?.value;
      held = inChrome === cookie.value;
      // Chrome holds neither the replaced token nor the new one: a later sign-in, which stays.
      if (!held && inChrome !== undefined && inChrome !== snap.cookiesRotatedFrom) return;
    }
    if (!held) {
      await context.addCookies([{
        name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path ?? "/",
        expires: cookie.expires && cookie.expires > 0 ? cookie.expires : -1, httpOnly: true, secure: true, sameSite: "Lax",
      }]);
    }
    // Chrome has it: a later renewal replaces this one, not the one before it. Unless Node has renewed again meanwhile.
    if (readSessionSnapshot(this.account)?.cookies.find((c) => c.name === "refresh_token")?.value === cookie.value) {
      updateSessionSnapshot({ cookiesChangedAt: undefined, cookiesRotatedFrom: undefined }, this.account);
    }
  }

  /** Read-only chat API request: without Chrome when Qwen allows it, otherwise from the Qwen tab. */
  private async fetchJson(
    apiPath: string,
    init?: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal },
  ): Promise<JsonResponse> {
    if ((init?.method ?? "GET") === "GET" && init?.body === undefined && !this.cdpUrl) {
      const direct = await DirectQwenClient.load(undefined, this.account)?.chatApiGet(apiPath, init?.signal).catch(() => undefined);
      if (direct) return direct;
      init?.signal?.throwIfAborted();
    }
    const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
    return this.fetchJsonInPage(page, apiPath, init);
  }

  private async assertPageNotBlocked(page: Page): Promise<void> {
    const url = page.url();
    if (/\/(login|auth|signin|register)/i.test(url)) {
      throw new AuthRequiredError(
        `Chrome tab is currently at ${url}. Please finish signing in manually in Chrome (or run \`chatrig login\`).`,
      );
    }

    if (await this.challengeVisible(page)) {
      throw new VerificationRequiredError();
    }
  }

  /** Whether Qwen's captcha is on the page. It holds the page's requests until a person solves it. */
  private challengeVisible(page: Page): Promise<boolean> {
    return page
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
      .then(Boolean)
      .catch(() => false);
  }

  /**
   * Streams events out of the tab by polling a per-request queue. CDP bindings
   * (exposeBinding) break when several chatrig processes share the tab: a call
   * reaches every attached client and the ones without that binding reject it.
   */
  private async pumpStreamQueue(
    page: Page,
    reqId: string,
    isEvaluateSettled: () => boolean,
    fail: (err: Error) => void,
    stall: (err: Error) => void,
    notify?: (text: string) => void,
  ): Promise<void> {
    let heardAt = Date.now();
    let checkedAt = heardAt;
    let asked = false;
    try {
      while (this.streamListeners.has(reqId)) {
        touchBrowserActivity(Date.now(), this.account);
        const settledBeforeDrain = isEvaluateSettled();
        let events: unknown[];
        try {
          events = await page.evaluate((id) => {
            const w = window as unknown as { __qwenStreamQueues?: Map<string, unknown[]> };
            const queue = w.__qwenStreamQueues?.get(id);
            return queue ? queue.splice(0, queue.length) : [];
          }, reqId);
        } catch (err) {
          if (this.streamListeners.has(reqId)) {
            fail(new QwenApiError(`Browser stream polling failed: ${(err as Error).message}`));
          }
          return;
        }
        for (const raw of events) {
          if (!raw || typeof raw !== "object") continue;
          this.streamListeners.get(reqId)?.(raw as StreamBridgeEvent);
        }
        if (events.length > 0) {
          heardAt = Date.now();
          continue;
        }
        if (settledBeforeDrain) {
          if (this.streamListeners.has(reqId)) fail(new QwenApiError("Qwen Web stream ended unexpectedly."));
          return;
        }
        const now = Date.now();
        if (now - heardAt >= this.stallCheckMs && now - checkedAt >= this.stallCheckMs) {
          checkedAt = now;
          if (await this.challengeVisible(page)) {
            // In a window someone can see, the person completes the check and the request goes on.
            // A Chrome reached over CDP does not say whether it has one; at sign-in the person is at it.
            const headless = this.acquired?.headless;
            if (headless === true || (headless === undefined && !this.signingIn)) {
              stall(new VerificationRequiredError());
              return;
            }
            if (!asked) {
              asked = true;
              notify?.("Qwen Web asks for a verification. Complete it in the Chrome window.");
            }
          }
          if (now - heardAt >= this.streamStallTimeoutMs) {
            stall(new QwenApiError(`Qwen Web sent nothing for ${Math.round(this.streamStallTimeoutMs / 1000)} s, so the request was stopped. Send it again.`));
            return;
          }
        }
        await delay(Math.min(60, this.stallCheckMs));
      }
    } finally {
      await page.evaluate((id) => {
        (window as unknown as { __qwenStreamQueues?: Map<string, unknown[]> }).__qwenStreamQueues?.delete(id);
      }, reqId).catch(() => {});
    }
  }

  private async fetchJsonInPage(
    page: Page,
    apiPath: string,
    /** `settle`: on cancel, let the request answer for a moment before cutting it off. */
    init?: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal; settle?: boolean },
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

    // A long media job is followed by these requests alone, and Chrome must stay open for them.
    touchBrowserActivity(Date.now(), this.account);
    const signal = init?.signal;
    signal?.throwIfAborted();
    const abortInPage = () => {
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
        authRetryDelayMs,
      }) => {
        const w = window as unknown as { __qwenAborts?: Map<string, AbortController> };
        const controller = new AbortController();
        const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
        (w.__qwenAborts ??= new Map()).set(reqId1, controller);
        try {
          let forceRefresh = false;
          let rejectedToken: string | undefined;

          for (let attempt = 0; attempt < 3; attempt += 1) {
            let token = "";
            let expiresAtMs: number | null = null;
            let renewFailed = false;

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

            // The web app or another chatrig process may have renewed since the rejection; renewing again
            // would revoke that token.
            const renewedMeanwhile = rejectedToken !== undefined && token !== "" && token !== rejectedToken && !isExpiringSoon;

            if (!renewedMeanwhile && (forceRefresh || isExpiringSoon || (!token && hasAuthCookie))) {
              try {
                const host = window.location?.hostname ?? "chat.qwen.ai";
                const authOrigin = host.endsWith(".com")
                  ? "https://auth.qwen.com"
                  : "https://auth.qwen.ai";
                const reqOrigin = window.location?.origin ?? "https://chat.qwen.ai";
                const rRes = await window.fetch(`${authOrigin}/api/v2/auths/refresh`, {
                  method: "GET",
                  credentials: "include",
                  signal: AbortSignal.any([requestSignal, AbortSignal.timeout(10_000)]),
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
                        sourceId: "chatrig",
                      }),
                    );
                  }
                } else {
                  renewFailed = rRes.status >= 500 || rRes.status === 429;
                }
              } catch {
                renewFailed = true;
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
            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }

            // A tab that has just loaded may not hold a usable token yet: Qwen's own app
            // gets "Unauthorized" there and renews it. Do the same before calling it signed out.
            const answer = json as { success?: unknown; data?: { code?: unknown } } | undefined;
            const rejected = res.status === 401 ||
              (answer?.success === false && String(answer.data?.code).toLowerCase() === "unauthorized");
            // An accepted request may well talk about an expired token, and must not be sent twice.
            const expired = !(res.ok && answer?.success === true) && text.toLowerCase().includes("token has expired");
            // A third try only where it can help: a renewal elsewhere may land, or ours could not be asked for. A
            // page with no token at all is signed out after two.
            const again = attempt === 0 || (attempt === 1 && (renewFailed || token !== ""));
            if (again && (rejected || expired)) {
              if (rejected) await new Promise((resolve) => setTimeout(resolve, authRetryDelayMs * (attempt + 1)));
              rejectedToken = token;
              forceRefresh = true;
              continue;
            }

            return {
              status: res.status,
              contentType,
              url: res.url,
              json,
              text,
              ...(renewFailed && (rejected || expired) ? { renewFailed: true } : {}),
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
        authRetryDelayMs: this.authRetryDelayMs,
      },
    );
    // A request held by Qwen's captcha ignores the abort: after a short grace, stop waiting for it.
    let onAbort = () => {};
    let grace: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<"cancelled">((resolve) => {
      onAbort = () => {
        if (!init?.settle) abortInPage();
        grace = setTimeout(() => {
          abortInPage();
          resolve("cancelled");
        }, this.abortGraceMs);
      };
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    // The page's own 30 s timeout does not reach a request that Qwen's captcha is holding.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<"unanswered">((resolve) => {
      deadline = setTimeout(() => resolve("unanswered"), this.requestDeadlineMs);
    });
    try {
      const answer = await Promise.race([result, unanswered, cancelled]);
      if (typeof answer === "object") {
        // Not a sign-out: the account must not be marked as one.
        if ("renewFailed" in answer) throw new QwenApiError(RENEW_FAILED_MESSAGE);
        return answer;
      }
      result.catch(() => {});
      if (answer === "cancelled") throw signal!.reason;
      abortInPage();
      if (await this.challengeVisible(page)) {
        throw await this.showWindowForUser(new VerificationRequiredError(), page.url());
      }
      throw new QwenApiError(`Qwen Web did not answer ${apiPath.split("?")[0]} within ${Math.round(this.requestDeadlineMs / 1000)} s.`, { status: 504 });
    } finally {
      clearTimeout(deadline);
      clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private signingIn = false;

  /**
   * Qwen shows its captcha only when a message is sent, so a sign-in that stops at the
   * saved session leaves nothing to complete. Sends one short message in the window,
   * waits while the person answers the check, then deletes the chat.
   */
  async completePendingCheck(timeoutMs: number, notify: (text: string) => void): Promise<void> {
    const limits = [this.requestDeadlineMs, this.streamStallTimeoutMs] as const;
    this.requestDeadlineMs = this.streamStallTimeoutMs = timeoutMs;
    this.signingIn = true;
    try {
      const model = (await this.listModels(false))[0]!.id;
      const chatId = await this.createChat(model);
      try {
        await this.streamTurn(
          { chatId, parentId: null, model, content: "Reply with OK", thinking: "disabled", autoSearch: false },
          { onNotice: notify },
        );
      } finally {
        await deleteChat(this, chatId).catch(() => {});
      }
    } finally {
      this.signingIn = false;
      [this.requestDeadlineMs, this.streamStallTimeoutMs] = limits;
    }
  }

  async openLoginWindow(): Promise<{ cdpUrl: string; url: string }> {
    const acquired = await this.ensureBrowser();
    let context = acquired.browser.contexts()[0];
    if (!context) {
      context = await acquired.browser.newContext();
    }
    let page = await findQwenTab(context.pages());
    if (!page) {
      page = await context.newPage();
      await page.goto(`${DEFAULT_QWEN_ORIGIN}/`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    }
    await markQwenTab(page);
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
      let page = await findQwenTab(context.pages());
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
          clearSignedOut(this.account);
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
          clearSignedOut(this.account);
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
    const cached = readCachedModelsSync(this.account);
    if (!forceRefresh && cached.fresh) {
      return cached.models;
    }

    try {
      const { page } = await this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true });
      // A guest gets HTTP 200 and two models, so ask who is signed in before keeping a list.
      const session = await this.fetchJsonInPage(page, "/api/v2/users/user/settings");
      if (session.status !== 200 || (session.json as { success?: unknown } | undefined)?.success !== true) {
        if (forceRefresh) {
          throw classifyHttpFailure(session.status, session.contentType, session.text, session.url);
        }
        return cached.models;
      }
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
            writeCachedModelsSync(parsed, this.account);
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
    const res = await this.fetchJson(apiPath, { method, body, signal });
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

  private readonly sessionTabs = new Map<string, Page>();
  /** Pauses before resending a request that failed because Qwen Web was overloaded. */
  overloadRetryDelaysMs = [3_000, 6_000, 12_000, 20_000, 30_000, 30_000];

  async browserAction(key: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserActionResult> {
    const acquired = await unlessAborted(this.ensureBrowser(), signal);
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const registry = new BrowserTabRegistry(path.join(getHarnessPaths(this.account).accountHome, "browser-tabs.json"));
    signal?.throwIfAborted();
    return unlessAborted(runBrowserAction(async (create) => {
      let page = this.sessionTabs.get(key);
      // A tab of an earlier connection (Chrome was restarted) is gone with it.
      if (!page || page.isClosed() || !context.pages().includes(page)) page = await findSessionTab(context, registry, key);
      if ((!page || page.isClosed()) && create) page = await openSessionTab(context, registry, key);
      if (page && !page.isClosed()) this.sessionTabs.set(key, page);
      else this.sessionTabs.delete(key);
      return page;
    }, args), signal);
  }

  /**
   * Calls Qwen's account services (entitlement and member hosts) from the Qwen
   * tab. They accept only the token and the web client's query parameters (CORS).
   */
  private async accountServiceRequests(
    requests: AccountServiceRequest[],
    signal?: AbortSignal,
  ): Promise<Array<{ name: string; data?: unknown; error?: string }>> {
    // These services need only the token, so try without Chrome first.
    const direct = this.cdpUrl ? undefined : DirectQwenClient.load(undefined, this.account);
    if (direct) {
      try {
        return await direct.accountServiceRequests(requests, signal);
      } catch {
        signal?.throwIfAborted();
        // renew the session through the browser below
      }
    }
    const { page } = await unlessAborted(this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true }), signal);
    // Refreshes the access token when it is about to expire.
    await this.fetchJsonInPage(page, "/api/v2/users/user/settings", { signal }).catch(() => {});
    signal?.throwIfAborted();
    return unlessAborted(page.evaluate(async ({ requests: list, clientVersion }) => {
      const token = (window.localStorage?.getItem("token") ?? "").replace(/^"|"$/g, "");
      const base = {
        biz_id: "ai_qwen", chat_client: "h5", device: "pc", fr: "pc", pr: "qwen-i18n",
        la: window.localStorage?.getItem("locale") || window.navigator?.language || "en-US",
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", wv: clientVersion,
      };
      return Promise.all(list.map(async ({ name, url, method, params, body }) => {
        try {
          const res = await window.fetch(`${url}?${new URLSearchParams({ ...base, ...(params ?? {}) })}`, {
            method, credentials: "include", signal: AbortSignal.timeout(15_000),
            headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
            body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
          });
          const json = await res.json().catch(() => undefined) as { success?: boolean; data?: unknown; errorMsg?: string } | undefined;
          return json?.success ? { name, data: json.data } : { name, error: json?.errorMsg || `HTTP ${res.status}` };
        } catch (err) {
          return { name, error: (err as Error).message };
        }
      }));
    }, { requests, clientVersion: QWEN_WEB_CLIENT_VERSION }), signal);
  }

  async getUsageLimits(signal?: AbortSignal): Promise<QwenUsageLimits> {
    const limits = buildUsageLimits(await this.accountServiceRequests(USAGE_LIMIT_REQUESTS, signal));
    if (limits.pools.length) saveLimitsCache(limits, Date.now(), this.account);
    return limits;
  }

  async getBilling(signal?: AbortSignal): Promise<QwenBilling> {
    const raw = await this.accountServiceRequests([
      { name: "plan", url: `${MEMBER_HOST}/api/member/level/query`, method: "POST" },
      { name: "prices", url: `${MEMBER_HOST}/api/member/product/query`, method: "POST", body: { platform: "web" } },
      { name: "credits", url: `${ENTITLEMENT_HOST}/api/entitlement/credits/credits/history`, method: "GET", params: { pageNum: "1", pageSize: "20" } },
    ], signal);
    return parseBilling(raw);
  }

  /** Local record of this machine's Qwen Web requests, for usage statistics. */
  readUsage(sinceMs = 0): UsageRecord[] {
    // Each account has its own plan, so its statistics are its own.
    return new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).read(sinceMs)
      .filter((r) => (r.account ?? DEFAULT_ACCOUNT) === this.account);
  }

  async renderPage(url: string, signal?: AbortSignal): Promise<{ title: string; text: string; status?: number; urls?: string[] }> {
    const acquired = await unlessAborted(this.ensureBrowser(), signal);
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const page = await context.newPage();
    const onAbort = () => void page.close().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // An abort that came before the listener was added does not call it.
      signal?.throwIfAborted();
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
      signal?.throwIfAborted();
      const { title, text } = await page.evaluate(() => ({ title: document.title, text: document.body?.innerText ?? "" }));
      // Every address the page went through: its redirects, and where it is now.
      const urls = [page.url()];
      for (let request = response?.request(); request; request = request.redirectedFrom() ?? undefined) urls.push(request.url());
      return { title, text, status: response?.status(), urls };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await page.close().catch(() => {});
    }
  }

  async createChat(modelId: string, chatType: QwenChatType = "t2t", projectId?: string, signal?: AbortSignal): Promise<string> {
    const { page } = await unlessAborted(this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true }), signal);
    const reqBody = buildNewChatRequest(modelId, Date.now(), chatType, projectId);
    // A chat Qwen has made is still returned after a cancel, so that the caller knows of it.
    const res = await this.fetchJsonInPage(page, "/api/v2/chats/new", {
      method: "POST",
      body: reqBody,
      signal,
      settle: true,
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
    const pageNum = Math.max(1, Math.trunc(opts?.page ?? 1));
    const res = await this.fetchJson(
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

  async getChatHistory(chatId: string, opts?: QwenChatHistoryOptions): Promise<QwenChatHistory> {
    // Same pagination the web client uses on open; long chats are megabytes otherwise.
    const turns = Math.trunc(opts?.turns ?? 0);
    const hasLimit = Number.isFinite(turns) && turns > 0;
    const query = new URLSearchParams();
    if (hasLimit || opts?.olderCursor) {
      query.set("limit", String(hasLimit ? turns : 10));
      query.set("direction", "up");
      if (opts?.olderCursor) query.set("cursor", opts.olderCursor);
    }
    const suffix = query.size ? `?${query}` : "";
    const res = await this.fetchJson(`/api/v2/chats/${encodeURIComponent(chatId)}${suffix}`);
    if (res.status !== 200 || !res.json || typeof res.json !== "object") {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    if ((res.json as Record<string, unknown>).success === false) {
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    return parseChatHistoryResponse(res.json, chatId, opts);
  }

  async downloadImage(url: string, signal?: AbortSignal): Promise<Buffer> {
    const tooLarge = "Image is larger than 25 MB.";
    let oversized = false;
    try {
      const limit = AbortSignal.timeout(60_000);
      const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
      const reader = res.ok ? res.body?.getReader() : undefined;
      if (reader) {
        const parts: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 25 * 1024 * 1024) {
            oversized = true;
            await reader.cancel();
            break;
          }
          parts.push(value);
        }
        if (!oversized && size > 0) return Buffer.concat(parts);
      }
    } catch {
      // fall through to in-page fetch (CDN may require browser cookies/referer)
    }
    signal?.throwIfAborted();
    if (oversized) throw new Error(tooLarge);

    const { page } = await unlessAborted(this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true }), signal);
    const base64 = await unlessAborted(page.evaluate(async (target: string) => {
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
    }, url), signal);
    return Buffer.from(base64, "base64");
  }

  async uploadFile(file: { name: string; mime: string; data: Buffer; signal?: AbortSignal }): Promise<QwenUploadedFile> {
    file.signal?.throwIfAborted();
    const { page } = await unlessAborted(this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true }), file.signal);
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
      signal: file.signal,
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
    await putObjectWithSts(credentials, file.data, file.mime, file.signal);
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

  async listMediaJobs(): Promise<QwenMediaJob[]> {
    return this.mediaJobs.list();
  }

  async refreshMediaJob(taskId: string, signal?: AbortSignal): Promise<QwenMediaJob | undefined> {
    const job = this.mediaJobs.get(taskId);
    if (job?.status !== "running") return job;

    signal?.throwIfAborted();
    const { page } = await unlessAborted(this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true }), signal);
    return this.pollMediaJob(page, job, signal);
  }

  private async pollMediaJob(page: Page, job: QwenMediaJob, signal?: AbortSignal): Promise<QwenMediaJob> {
    const status = await this.fetchJsonInPage(page, `/api/v2/task/status/${encodeURIComponent(job.taskId)}`, { signal });
    if (status.status !== 200 || (status.json as { success?: boolean } | null)?.success !== true) {
      throw classifyHttpFailure(status.status, status.contentType, status.text, status.url);
    }
    const task = (status.json as { data?: { task_status?: unknown; content?: unknown; message?: unknown } }).data;
    const message = typeof task?.message === "string" && task.message ? task.message : undefined;
    switch (task?.task_status) {
      case "running":
        return this.mediaJobs.get(job.taskId) ?? job;
      case "success": {
        const answer = typeof task.content === "string" ? task.content : JSON.stringify(task.content ?? {});
        return this.mediaJobs.finish(job, { status: "success", answer });
      }
      case "fail":
      case "failed":
      case "failure":
      case "error":
        return this.mediaJobs.finish(job, { status: "failed", error: message ?? "Qwen media task failed." });
      default:
        throw new QwenApiError(message ?? "Qwen returned an unrecognized media task status.");
    }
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
      // Cutting off a submission at once would lose the id of a task Qwen has already accepted.
      res = await this.fetchJsonInPage(page, `/api/v2/chat/completions?chat_id=${encodeURIComponent(chatId)}`, {
        method: "POST", body, signal, settle: true,
      });
    } catch (err) {
      if (signal?.aborted) return result();
      throw err;
    }
    if (res.status !== 200 || (res.json as { success?: boolean } | null)?.success !== true) {
      if (signal?.aborted) return result();
      throw classifyHttpFailure(res.status, res.contentType, res.text, res.url);
    }
    const submitted = parseAsyncCompletion(res.json);
    responseId = submitted.responseId;
    let job: QwenMediaJob | undefined;
    if (submitted.taskId) {
      try {
        job = this.mediaJobs.accept({
          taskId: submitted.taskId, chatId, responseId,
          chatType: body.messages[0].chat_type, subChatType: body.messages[0].sub_chat_type,
        });
      } catch (cause) {
        throw new Error(`Qwen accepted media task ${submitted.taskId} in chat ${chatId}, but its recovery record could not be saved.`, { cause });
      }
    }
    callbacks.onResponseCreated?.({ chatId, responseId, parentId: submitted.parentId });
    answer = submitted.answer;

    if (job) {
      const deadline = Date.now() + 12 * 60_000;
      let lost = 0;
      try {
        while (!signal?.aborted) {
          if (job.status === "running") {
            try {
              job = await this.pollMediaJob(page, job, signal);
              lost = 0;
            } catch (err) {
              // A lost connection or a failing server does not end a job Qwen is still working on.
              const transient = !(err instanceof HarnessError) || (err instanceof QwenApiError && (err.status ?? 0) >= 500);
              if (signal?.aborted || !transient || ++lost > 3) throw err;
            }
          }
          if (signal?.aborted) return result();
          if (job.status === "success") {
            answer = job.answer ?? "";
            break;
          }
          if (job.status === "failed") {
            throw new QwenApiError(job.error ?? "Qwen media task failed.");
          }
          if (Date.now() >= deadline) {
            throw new QwenApiError(`Qwen media task is still running. View progress at https://chat.qwen.ai/c/${chatId}`);
          }
          await delay(this.mediaPollMs, undefined, { signal });
        }
      } catch (err) {
        if (!signal?.aborted) throw err;
      }
    }
    if (!job && !answer && !signal?.aborted) {
      throw new QwenApiError("Qwen Web accepted the request but returned no media task and no reply.");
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
    let deadline = Date.now() + 30_000;
    let responseCreated = false;
    let emitted = false;
    const trackedCallbacks: QwenStreamCallbacks = {
      ...callbacks,
      onResponseCreated: (info) => {
        responseCreated = true;
        callbacks.onResponseCreated?.(info);
      },
      onTextDelta: (delta) => {
        if (delta) emitted = true;
        callbacks.onTextDelta?.(delta);
      },
      onThoughtDelta: (delta) => {
        if (delta) emitted = true;
        callbacks.onThoughtDelta?.(delta);
      },
    };
    // A stream that closed before a reply started was not accepted, so one retry is safe.
    let emptyRetries = 1;
    let overloadRetry = 0;
    const mode = params.webMode ? WEB_MODES[params.webMode] : undefined;
    const startsTask = Boolean(mode && "async" in mode);
    for (;;) {
      try {
        const result = await this.streamTurnOnce(params, trackedCallbacks, signal);
        if (!result.aborted) {
          const kind = params.webMode && params.webMode !== "chat" ? params.webMode : params.chatType ?? "t2t";
          new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).record(params.model, kind, result.usage, Date.now(), this.account);
        }
        return result;
      } catch (err) {
        const empty = err instanceof QwenApiError && err.message.startsWith(EMPTY_STREAM_MESSAGE);
        if (empty && !responseCreated && emptyRetries-- > 0 && !signal?.aborted) continue;
        // A busy model fails before writing anything; sending the same request again
        // after a pause usually works. The failed response is left as an abandoned branch.
        const wait = this.overloadRetryDelaysMs[overloadRetry];
        // A video or podcast Qwen has accepted is being made (and paid for): sending it again would make a second.
        if (isQwenOverloaded(err) && !emitted && wait !== undefined && !(startsTask && responseCreated) && !signal?.aborted) {
          // quota_limit also covers a truly used-up allowance; retrying would not help then.
          if (overloadRetry === 0) {
            const limitsSignal = AbortSignal.timeout(10_000);
            const reached = await this.getUsageLimits(signal ? AbortSignal.any([signal, limitsSignal]) : limitsSignal)
              .then((limits) => modelLimitReached(limits, params.model))
              .catch(() => undefined);
            signal?.throwIfAborted();
            if (reached) throw new QwenApiError(`${QWEN_LIMIT_REACHED_PREFIX} ${reached}`);
          }
          overloadRetry += 1;
          callbacks.onNotice?.(`Qwen Web is busy (${params.model}); retrying in ${Math.round(wait / 1000)} s (attempt ${overloadRetry + 1}).`);
          await delay(wait, undefined, { signal }).catch(() => {});
          signal?.throwIfAborted();
          responseCreated = false;
          deadline = Date.now() + 30_000;
          continue;
        }
        if (responseCreated || !isChatInProgress(err) || Date.now() > deadline || signal?.aborted) throw err;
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
    let page: Page;
    try {
      ({ page } = await unlessAborted(this.ensureQwenContextAndPage({ createIfOnlyAuthPage: true }), signal));
    } catch (err) {
      if (!signal?.aborted) throw err;
      return new QwenSseAccumulator(params.chatId).result(true);
    }
    const body = buildCompletionRequest(params);
    if (!body.stream) return this.runAsyncTurn(page, params.chatId, body, callbacks, signal);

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
    // A request held by Qwen's captcha ignores the abort: after a short grace, stop waiting for it.
    let abandoned = false;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const onCallerAbort = () => {
      onAbort();
      giveUp = setTimeout(() => {
        abandoned = true;
        wasAborted = true;
        this.streamListeners.delete(reqId);
        clearGrace();
        resolveStreamDone();
      }, this.abortGraceMs);
    };
    signal?.addEventListener("abort", onCallerAbort, { once: true });

    let bridgeError: Error | null = null;
    let evaluateSettled = false;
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
          clientVersion,
          authRetryDelayMs,
          renewFailedMessage,
        }) => {
          const w = window as unknown as Record<string, unknown> & {
            __qwenAborts?: Map<string, AbortController>;
            __qwenStreamQueues?: Map<string, unknown[]>;
          };
          if (!w.__qwenStreamQueues) {
            w.__qwenStreamQueues = new Map();
          }
          const queue: unknown[] = [];
          w.__qwenStreamQueues.set(id, queue);
          const emit = (msg: unknown): void => {
            queue.push(msg);
          };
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
            let rejectedToken: string | undefined;
            let renewFailed = false;

            for (let attempt = 0; attempt < 3; attempt += 1) {
              let token = "";
              let expiresAtMs: number | null = null;
              renewFailed = false;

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

              // As in fetchJsonInPage: a token renewed by someone else since the rejection is used as it is.
              const renewedMeanwhile = rejectedToken !== undefined && token !== "" && token !== rejectedToken && !isExpiringSoon;

              if (!renewedMeanwhile && (forceRefresh || isExpiringSoon || (!token && hasAuthCookie))) {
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
                    signal: AbortSignal.any([ac.signal, AbortSignal.timeout(10_000)]),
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
                          sourceId: "chatrig",
                        }),
                      );
                    }
                  } else {
                    renewFailed = rRes.status >= 500 || rRes.status === 429;
                  }
                } catch {
                  renewFailed = true;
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
              const again = attempt === 0 || (attempt === 1 && (renewFailed || token !== ""));
              if (again && res.status === 401) {
                await new Promise((resolve) => setTimeout(resolve, authRetryDelayMs * (attempt + 1)));
                rejectedToken = token;
                forceRefresh = true;
                continue;
              }
              if (renewFailed && res.status === 401) {
                await emit({ reqId: id, type: "error", message: renewFailedMessage });
                return;
              }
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
                let parsed: Record<string, unknown> | undefined;
                try {
                  parsed = JSON.parse(text) as Record<string, unknown>;
                } catch {
                  parsed = undefined;
                }
                const code = (parsed?.data as { code?: unknown } | undefined)?.code;
                const rejected = parsed?.success === false && String(code).toLowerCase() === "unauthorized";
                const expired = parsed?.success !== true && text.toLowerCase().includes("token has expired");
                if (again && (rejected || expired)) {
                  if (rejected) await new Promise((resolve) => setTimeout(resolve, authRetryDelayMs * (attempt + 1)));
                  rejectedToken = token;
                  forceRefresh = true;
                  continue;
                }
                if (renewFailed && (rejected || expired)) {
                  await emit({ reqId: id, type: "error", message: renewFailedMessage });
                  return;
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
          clientVersion: QWEN_WEB_CLIENT_VERSION,
          authRetryDelayMs: this.authRetryDelayMs,
          renewFailedMessage: RENEW_FAILED_MESSAGE,
        },
      )
      .catch((err: Error) => {
        if (this.streamListeners.has(reqId)) {
          bridgeError = new QwenApiError(`Browser execution failed: ${err.message}`);
          this.streamListeners.delete(reqId);
        }
        clearGrace();
        resolveStreamDone();
      })
      .finally(() => {
        evaluateSettled = true;
      });
    let stalled = false;
    const fail = (err: Error) => {
      bridgeError = err;
      this.streamListeners.delete(reqId);
      clearGrace();
      resolveStreamDone();
    };
    const pump = this.pumpStreamQueue(page, reqId, () => evaluateSettled, fail, (err) => {
      stalled = true;
      onAbort();
      fail(err);
    }, callbacks.onNotice);

    await Promise.all([streamDone, pump]);
    // A held request may ignore the abort, so a stalled or abandoned turn does not wait for it.
    if (!stalled && !abandoned) await evalPromise;
    clearGrace();
    clearTimeout(giveUp);
    signal?.removeEventListener("abort", onCallerAbort);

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
      // Qwen keeps closing the rejected call for a moment. A text request sent in that
      // window gets CHAT_IN_PROGRESS, but an image or video request is accepted and
      // stored with no parent, which breaks every later turn in the chat.
      await this.waitForResponseClosed(page, params.chatId, acc.responseId);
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
      throw stalled ? await this.showWindowForUser(bridgeError, page.url()) : bridgeError;
    }
    if (acc.error) {
      throw new QwenApiError(`Qwen stream error: ${acc.error}`);
    }
    const result = acc.result(false);
    // A stream that never started a reply (seen around token refreshes) must not
    // pass for an empty answer: the chat on Qwen Web stays empty.
    if (!acc.responseId && !result.answer && !result.thought && !result.images?.length) {
      throw new QwenApiError(`${EMPTY_STREAM_MESSAGE}. Try again.`);
    }
    return result;
  }

  /** Polls the chat until Qwen marks `responseId` as finished (or the timeout passes). */
  private async waitForResponseClosed(page: Page, chatId: string, responseId: string, timeoutMs = this.responseCloseTimeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.fetchJsonInPage(
        page,
        `/api/v2/chats/${encodeURIComponent(chatId)}?limit=2&direction=up`,
        { signal: AbortSignal.timeout(5_000) },
      ).catch(() => undefined);
      const messages = (res?.json as { data?: { chat?: { history?: { messages?: Record<string, { done?: unknown }> } } } } | undefined)
        ?.data?.chat?.history?.messages;
      if (messages?.[responseId]?.done === true) return;
      await delay(this.responseClosePollMs);
    }
  }

  /** Pause before renewing a rejected token, so the page's own renewal can land first. */
  authRetryDelayMs = 1_500;
  /** A read or setup request unanswered this long is given up. */
  requestDeadlineMs = 45_000;
  /** How long after a cancel the page may take to end its request. */
  abortGraceMs = 2_000;
  /** How often a silent turn is checked for a captcha, and how long silence is allowed. */
  stallCheckMs = 5_000;
  streamStallTimeoutMs = 5 * 60_000;

  /** Pause between status requests of a video or podcast job. */
  mediaPollMs = 5_000;

  /** How long to wait for Qwen to close a reply after a rejected native call. */
  responseCloseTimeoutMs = 8_000;
  responseClosePollMs = 400;

  async close(): Promise<void> {
    await this.connecting?.catch(() => undefined);
    if (this.acquired) {
      await this.acquired.close();
      this.acquired = null;
    }
  }
}
