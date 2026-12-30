import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { CDPSession, Page } from "playwright-core";
import { acquireBrowser, type AcquiredBrowser } from "../browser/broker.js";
import { touchBrowserActivity } from "../browser/activity.js";
import { ensureHelperDaemon } from "../browser/daemon.js";
import { HumanPointer, waitForFinder } from "../browser/human-input.js";
import {
  BrowserTabRegistry,
  findSessionTab,
  openSessionTab,
  runBrowserAction,
  type BrowserActionResult,
} from "../qwen/browser-tool.js";
import { currentAccount, DEFAULT_ACCOUNT, getCdpUrlOverride, getHarnessPaths, isHeadlessMode, showsWindow } from "../config.js";
import { AuthRequiredError, replyFailed, VerificationRequiredError } from "../errors.js";
import { LIMIT_REACHED_PREFIX, WebChatError } from "../backend/types.js";
import type {
  AuthStatus,
  BackendProjects,
  ChatBackend,
  ChatHistory,
  ChatHistoryOptions,
  ChatSummary,
  ChatType,
  ModelInfo,
  TurnCallbacks,
  TurnParams,
  TurnResult,
  TurnUsage,
  UploadedFile,
  UsageLimits,
} from "../backend/types.js";
import { markSignedOut, readLimitsCache, saveLimitsCache } from "../qwen/limits.js";
import { UsageLedger, type UsageRecord } from "../qwen/usage-ledger.js";
import { readCachedModelsSync, writeCachedModelsSync } from "../qwen/browser-backend.js";
import {
  apiErrorText,
  CLAUDE_NEW_CHAT_PREFIX,
  CLAUDE_UUID,
  claudeChatId,
  claudeProjectId,
  claudeUuid,
  isClaudeChat,
  latestClaudeOutputs,
  parseChatList,
  parseClaudeConnectors,
  parseClaudeHistory,
  parseClaudeMemory,
  parseClaudePreferences,
  parseClaudeSkills,
  parseClaudeStyles,
  parseProject,
  parseProjectDocs,
  parseProjectList,
  type ClaudeAccountPreferences,
  type ClaudeConnectorInfo,
  type ClaudeMemoryInfo,
  type ClaudeProjectDoc,
  type ClaudeSkillInfo,
  type ClaudeStyleInfo,
} from "./api.js";
import { claudeLimitReached, parseClaudeMessageLimit, parseClaudeUsage } from "./limits.js";
import {
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_MODELS,
  claudeModel,
  claudeModelId,
  claudeModelInfos,
  effortFor,
  parseClaudeModels,
  type ClaudeModel,
  type EffortLevel,
} from "./models.js";
import { refusedTool, refusedToolNudge } from "../chatgpt/client-tools.js";
import { appendCitationSources, ClaudeReplyStream, type ClaudeArtifact, type ClaudeReply } from "./stream.js";
import { OWN_MESSAGE } from "../agent/history.js";

export { CLAUDE_DEFAULT_MODEL, CLAUDE_MODELS } from "./models.js";
export { CLAUDE_CHAT_PREFIX, CLAUDE_NEW_CHAT_PREFIX, claudeChatId, claudeProjectId, claudeUuid, isClaudeChat } from "./api.js";

export const CLAUDE_ORIGIN = "https://claude.ai";
const PROJECT_MARK = "@";

/** Web address of a Claude conversation (or the page a new one starts on). */
export function claudeChatUrl(chatId: string): string {
  if (chatId.startsWith(CLAUDE_NEW_CHAT_PREFIX)) {
    const project = chatId.split(PROJECT_MARK)[1];
    return project ? `${CLAUDE_ORIGIN}/project/${project}` : `${CLAUDE_ORIGIN}/new`;
  }
  return `${CLAUDE_ORIGIN}/chat/${claudeUuid(chatId)}`;
}

const visible = (list: string, test = "true") =>
  `[...${list}].find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (${test}); })`;

/** The composer's Research toggle button, as an in-page test of `el`. */
const RESEARCH_TOGGLE = `/^(research|исследование)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim())`;

const FIND = {
  composer: visible(
    `document.querySelectorAll('[data-testid="chat-input"][contenteditable="true"], [data-testid="chat-input"] [contenteditable="true"], .ProseMirror[contenteditable="true"]')`,
  ),
  send: `(${visible(`document.querySelectorAll('button[data-testid="chat-input-send"]')`, "!el.disabled")} || ${visible(
    `document.querySelectorAll('button')`,
    `!el.disabled && /^(send|send message|отправить)/i.test(el.getAttribute('aria-label') || '')`,
  )})`,
  stop: `(${visible(`document.querySelectorAll('button[data-testid="chat-input-stop"]')`)} || ${visible(
    `document.querySelectorAll('button')`,
    `/^(stop|stop response|остановить)/i.test(el.getAttribute('aria-label') || '')`,
  )})`,
  picker: `(${visible(`document.querySelectorAll('button[data-testid="model-selector-dropdown"]')`)} || ${visible(
    `document.querySelectorAll('button')`,
    `/^model:/i.test(el.getAttribute('aria-label') || '')`,
  )})`,
  attach: `(${visible(`document.querySelectorAll('button[data-testid="chat-input-attach"]')`)} || ${visible(
    `document.querySelectorAll('button')`,
    `/add files|upload|добавить файлы/i.test(el.getAttribute('aria-label') || '')`,
  )})`,
  signedIn: `!!document.querySelector('[data-testid="user-menu-button"], [aria-label="User menu"]')`,
  loginForm: visible(
    `document.querySelectorAll('input[type="email"], button[data-testid*="login"], button[data-testid*="google"]')`,
  ),
  pastedAttachment: visible(
    `document.querySelectorAll('[data-testid="file-thumbnail"], button[aria-label*="Pasted" i]')`,
    `/pasted/i.test((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || ''))`,
  ),
} as const;

export const CLAUDE_WEB_TOOLS = ["search", "research", "artifacts"] as const;
export type ClaudeWebToolName = (typeof CLAUDE_WEB_TOOLS)[number];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const STALL_MS = 120_000;
const LONG_STALL_MS = 15 * 60_000;
const NO_START_MS = 45_000;
/** How long the page may take to send a message that has left the composer. */
const SENDING_MS = 120_000;
/** Claude turns single pastes of ~2,500+ characters into a `paste.txt` attachment; smaller chunks stay inline. */
const PASTE_CHUNK = 1_800;
const MAX_LANES = Math.max(1, Number(process.env.CLAUDE_MAX_TABS) || 3);
const LANE_NAME = /^claude-lane:(\d+):/;

type ClaudeTurnParams = TurnParams & { nudged?: boolean };

/** An error about usage or rate limits; "will exceed the length limit for this chat" is about the message, not the account. */
const USAGE_LIMIT = /rate.?limit|usage.?(limit|cap)|\b(message|weekly|session|5.?hour|opus|sonnet|haiku|fable) limit|(reached|hit) your limit|out of (free )?messages|too many (requests|messages)|exceeded_limit/i;

const NATIVE_TOOLS_NUDGE =
  `${OWN_MESSAGE.claudeTools} the tools listed in <local_tools> or the user's local workspace. ` +
  "Call those tools only by writing raw <local_tool_call> blocks in your reply, as the instructions above show, and stop to wait for <local_tool_response>.";

function showWindow(): boolean {
  return showsWindow("claude");
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signInMessage(): string {
  return "Sign in to Claude: run `chatrig login claude` and sign in in the Chrome window.";
}

/** Where claude.ai sends a tab when Cloudflare wants to check the browser. */
const CHALLENGE_PAGE = /\/api\/challenge_redirect|\/recaptcha\b/i;

function verificationMessage(): string {
  return "Claude requires security verification in the browser. Run `chatrig login claude` and complete the check in the Chrome window.";
}

/** Splits text into pieces of at most `size` characters, cutting at newlines when practical and never inside a surrogate pair. */
export function pasteChunks(text: string, size = PASTE_CHUNK): string[] {
  if (!Number.isSafeInteger(size) || size < 2) throw new RangeError("Claude paste chunks must hold at least two characters.");
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size - 1);
    if (cut < size / 2) cut = size;
    else cut += 1;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

interface TurnState {
  startedAt: number;
  lastDataAt: number;
  requestId?: string;
  conversationUuid?: string;
  body?: Record<string, unknown>;
  status?: number;
  stream: ClaudeReplyStream;
  decoder: TextDecoder;
  streamReady?: Promise<void>;
  finished: boolean;
  failure?: string;
  onUpdate: () => void;
}

interface Lane {
  page: Page;
  sharedTab: boolean;
  cdp: CDPSession;
  pointer: HumanPointer;
  busy: boolean;
  turn?: TurnState;
  /** The temporary chat the tab shows, which has no address to open it by. */
  showing?: string;
}

/**
 * Claude (claude.ai) driven through the harness's dedicated Chrome profile.
 *
 * Prompts enter through the page's ProseMirror composer and the send button is
 * clicked over CDP, so claude.ai creates conversations, compresses and sends
 * `/completion` requests with its own client headers and cookies. Reply SSE
 * events are read passively via `Network.streamResourceContent`. Read-only and
 * chat/project management requests call `/api/organizations/<org>/...` from the
 * signed-in tab with `web_claude_ai` headers.
 */
export class ClaudeBackend implements ChatBackend {
  readonly kind = "browser" as const;
  readonly provider = "claude" as const;
  readonly account: string;
  readonly canBranch = false;
  readonly canFork = false;

  private readonly cdpUrl?: string;
  private readonly headless: boolean;
  private acquired: AcquiredBrowser | null = null;
  private connecting?: Promise<AcquiredBrowser>;
  private readonly lanes: Lane[] = [];
  private readonly laneByPage = new WeakMap<Page, Lane>();
  /** Turns waiting for a tab: given a released one, or nothing when there is room to open one. */
  private readonly laneWaiters: Array<(lane?: Lane) => void> = [];
  private laneSeq = 0;
  private openingLanes = 0;
  private readonly sessionTabs = new Map<string, Page>();
  private cachedOrg?: { id: string; org: Record<string, unknown>; expiresAt: number };
  private readonly pendingFiles = new Map<string, { name: string; mime: string; data: Buffer }>();

  constructor(opts?: { cdpUrl?: string; account?: string; headless?: boolean }) {
    this.account = opts?.account ?? currentAccount();
    this.cdpUrl = opts?.cdpUrl || (this.account === currentAccount() ? getCdpUrlOverride() : undefined);
    this.headless = opts?.headless ?? (showWindow() ? false : isHeadlessMode());
  }

  chatUrl(chatId: string): string {
    return claudeChatUrl(chatId);
  }

  async close(): Promise<void> {
    const lanes = this.lanes.splice(0);
    for (const [i, lane] of lanes.entries()) {
      await lane.cdp.detach().catch(() => {});
      if (lane.page.isClosed()) continue;
      if (lane.sharedTab) continue;
      if (i === 0 && !this.cdpUrl) await lane.page.evaluate(() => { window.name = ""; }).catch(() => {});
      else await lane.page.close().catch(() => {});
    }
    const acquired = this.acquired;
    this.acquired = null;
    await acquired?.close();
  }

  async renderPage(url: string, signal?: AbortSignal): Promise<{ title: string; text: string; status?: number; urls?: string[] }> {
    const acquired = await this.ensureBrowser();
    const page = await this.newTab(acquired);
    const onAbort = () => void page.close().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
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

  async browserAction(key: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserActionResult> {
    const acquired = await this.ensureBrowser();
    const context = acquired.browser.contexts()[0] ?? (await acquired.browser.newContext());
    const registry = new BrowserTabRegistry(path.join(getHarnessPaths(this.account).accountHome, "browser-tabs.json"));
    signal?.throwIfAborted();
    return runBrowserAction(async (create) => {
      let page = this.sessionTabs.get(key);
      if (!page || page.isClosed()) page = await findSessionTab(context, registry, key);
      if ((!page || page.isClosed()) && create) page = await openSessionTab(context, registry, key, () => this.newTab(acquired));
      if (page && !page.isClosed()) this.sessionTabs.set(key, page);
      else this.sessionTabs.delete(key);
      return page;
    }, args);
  }

  // ---------- browser and tab lanes ----------

  private async ensureBrowser(opts?: { visible?: boolean; initialUrl?: string }): Promise<AcquiredBrowser> {
    touchBrowserActivity(Date.now(), this.account);
    if (this.acquired?.browser.isConnected()) return this.acquired;
    this.connecting ??= acquireBrowser({
      cdpUrl: this.cdpUrl,
      headless: opts?.visible ? false : this.headless,
      initialUrl: opts?.initialUrl ?? `${CLAUDE_ORIGIN}/new`,
      account: this.account,
    })
      .then(async (acquired) => {
        this.acquired = acquired;
        acquired.browser.on("disconnected", () => {
          this.acquired = null;
          this.lanes.length = 0;
        });
        if (acquired.launchedNew && !opts?.visible && !showWindow() && !this.headless) {
          await this.setWindowState(acquired, "minimized").catch(() => {});
        }
        if (acquired.launchedNew && !this.cdpUrl) void ensureHelperDaemon().catch(() => {});
        return acquired;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  private async newTab(acquired: AcquiredBrowser): Promise<Page> {
    const context = acquired.browser.contexts()[0] ?? (await acquired.browser.newContext());
    if (this.cdpUrl || this.headless || showWindow() || !context.pages().some((p) => !p.isClosed())) return context.newPage();
    const marker = `about:blank#chatrig-${randomUUID()}`;
    const session = await acquired.browser.newBrowserCDPSession();
    try {
      await session.send("Target.createTarget", { url: marker, background: true, focus: false });
    } finally {
      await session.detach().catch(() => {});
    }
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const page = context.pages().find((p) => p.url() === marker);
      if (page) return page;
      await sleep(100);
    }
    throw new WebChatError("Chrome did not open a new tab.");
  }

  private async setWindowState(acquired: AcquiredBrowser, state: "minimized" | "normal"): Promise<void> {
    const context = acquired.browser.contexts()[0];
    const page = context?.pages()[0];
    if (!page) return;
    const pageSession = await context.newCDPSession(page);
    const { targetInfo } = await pageSession.send("Target.getTargetInfo");
    await pageSession.detach().catch(() => {});
    const browserSession = await acquired.browser.newBrowserCDPSession();
    const { windowId } = await browserSession.send("Browser.getWindowForTarget", { targetId: targetInfo.targetId });
    await browserSession.send("Browser.setWindowBounds", { windowId, bounds: { windowState: state } });
    await browserSession.detach().catch(() => {});
  }

  private async withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
    const file = path.join(getHarnessPaths(this.account).accountHome, "claude-tabs.lock");
    // A holder opens and loads a tab (about a minute at worst) and keeps the lock fresh meanwhile: only a dead one's
    // goes stale.
    const deadline = Date.now() + 180_000;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = fs.openSync(file, "wx", 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") break;
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 8_000) fs.rmSync(file, { force: true });
        } catch {
          // already removed
        }
        if (Date.now() > deadline) break;
        await sleep(50 + Math.random() * 50);
      }
    }
    const beat = fd === undefined ? undefined : setInterval(() => {
      try {
        const now = new Date();
        fs.utimesSync(file, now, now);
      } catch {
        // the lock is best effort
      }
    }, 2_000);
    try {
      return await fn();
    } finally {
      clearInterval(beat);
      if (fd !== undefined) {
        fs.closeSync(fd);
        fs.rmSync(file, { force: true });
      }
    }
  }

  private async openLane(): Promise<Lane> {
    const acquired = await this.ensureBrowser();
    const context = acquired.browser.contexts()[0] ?? (await acquired.browser.newContext());
    const name = `claude-lane:${process.pid}:${++this.laneSeq}`;
    const sharedTab = this.cdpUrl ? context.pages().find((p) => !p.isClosed() && p.url().startsWith(`${CLAUDE_ORIGIN}/`)) : undefined;
    const page = sharedTab ?? await this.withClaimLock(async () => {
      for (const candidate of context.pages()) {
        if (candidate.isClosed() || !candidate.url().startsWith(`${CLAUDE_ORIGIN}/`) || this.laneByPage.has(candidate)) continue;
        const current = await candidate.evaluate(() => window.name).catch(() => "");
        const owner = Number(current.match(LANE_NAME)?.[1] ?? 0);
        if (owner && (owner === process.pid || processAlive(owner))) continue;
        await candidate.evaluate((n) => { window.name = n; }, name);
        return candidate;
      }
      const fresh = await this.newTab(acquired);
      await fresh.goto(`${CLAUDE_ORIGIN}/new`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await fresh.evaluate((n) => { window.name = n; }, name);
      return fresh;
    });
    const cdp = await context.newCDPSession(page);
    if (!this.cdpUrl) await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Network.enable", {
      maxTotalBufferSize: 64_000_000,
      maxResourceBufferSize: 32_000_000,
      maxPostDataSize: 4_000_000,
    });
    const lane: Lane = { page, sharedTab: Boolean(sharedTab), cdp, pointer: new HumanPointer(cdp, page), busy: false };
    cdp.on("Network.requestWillBeSent", (event) => void this.onRequest(lane, event));
    cdp.on("Network.responseReceived", (event) => void this.onResponse(lane, event));
    cdp.on("Network.dataReceived", (event) => this.onData(lane, event));
    cdp.on("Network.loadingFinished", (event) => void this.onFinished(lane, event.requestId));
    cdp.on("Network.loadingFailed", (event) => this.onFailed(lane, event.requestId, event.errorText, event.canceled));
    page.on("close", () => {
      const i = this.lanes.indexOf(lane);
      if (i >= 0) this.lanes.splice(i, 1);
    });
    this.lanes.push(lane);
    this.laneByPage.set(page, lane);
    return lane;
  }

  private async acquireLane(signal?: AbortSignal): Promise<Lane> {
    touchBrowserActivity(Date.now(), this.account);
    for (;;) {
      if (signal?.aborted) {
        // Another waiter may take the place this one was woken for.
        this.laneWaiters.shift()?.();
        signal.throwIfAborted();
      }
      const free = this.lanes.find((l) => !l.busy && !l.page.isClosed());
      if (free) {
        free.busy = true;
        return free;
      }
      const limit = this.cdpUrl ? 1 : MAX_LANES;
      if (this.lanes.length + this.openingLanes < limit) {
        this.openingLanes++;
        let opened = false;
        try {
          const lane = await this.openLane();
          lane.busy = true;
          opened = true;
          return lane;
        } finally {
          this.openingLanes--;
          if (!opened) this.laneWaiters.shift()?.();
        }
      }
      const handed = await this.waitForLane(signal);
      if (handed) return handed;
    }
  }

  private waitForLane(signal?: AbortSignal): Promise<Lane | undefined> {
    return new Promise((resolve, reject) => {
      const wake = (lane?: Lane) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(lane);
      };
      const onAbort = () => {
        this.laneWaiters.splice(this.laneWaiters.indexOf(wake), 1);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.laneWaiters.push(wake);
    });
  }

  private releaseLane(lane: Lane): void {
    lane.turn = undefined;
    const next = this.laneWaiters.shift();
    if (lane.page.isClosed()) {
      lane.busy = false;
      const i = this.lanes.indexOf(lane);
      if (i >= 0) this.lanes.splice(i, 1);
      next?.();
    } else if (next) next(lane);
    else lane.busy = false;
  }

  /** A claude.ai page to read from. A tab typing a turn may navigate at any moment, so it is the last choice. */
  private async ensurePage(): Promise<Page> {
    touchBrowserActivity(Date.now(), this.account);
    const usable = (p: Page) => !p.isClosed() && p.url().startsWith(`${CLAUDE_ORIGIN}/`);
    const idle = this.lanes.find((l) => !l.busy && usable(l.page));
    if (idle) return idle.page;
    const busy = new Set(this.lanes.map((l) => l.page));
    const acquired = await this.ensureBrowser().catch((err) => {
      if (this.lanes.some((l) => usable(l.page))) return undefined;
      throw err;
    });
    const other = acquired?.browser.contexts()[0]?.pages().find((p) => !busy.has(p) && usable(p));
    if (other) return other;
    const mine = this.lanes.find((l) => usable(l.page));
    return mine ? mine.page : (await this.openLane()).page;
  }

  // ---------- reply stream (network) ----------

  private matchCompletionUrl(url: string, method: string): string | undefined {
    if (method !== "POST" || !url.startsWith(`${CLAUDE_ORIGIN}/`)) return undefined;
    const clean = url.split("?")[0];
    const m = /\/api\/organizations\/[^/]+\/chat_conversations\/([0-9a-f-]{36})\/(?:completion|retry_completion)$/i.exec(clean);
    return m?.[1]?.toLowerCase();
  }

  private decodeRequestBody(raw: string): Record<string, unknown> | undefined {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // claude.ai gzip-compresses `/completion` request bodies; CDP may expose latin1/utf8 bytes or partial JSON prefix.
    }
    try {
      const buf = Buffer.from(raw, "latin1");
      if (buf[0] === 0x1f && buf[1] === 0x8b) {
        return JSON.parse(zlib.gunzipSync(buf).toString("utf8")) as Record<string, unknown>;
      }
    } catch {
      // fall back to lightweight field extraction from uncompressed deflate literals
    }
    const model = /"model"\s*:\s*"([^"]+)"/.exec(raw)?.[1];
    const effort = /"effort"\s*:\s*"([^"]+)"/.exec(raw)?.[1];
    return model || effort ? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : undefined;
  }

  private async onRequest(
    lane: Lane,
    event: { requestId: string; request: { url: string; method: string; postData?: string; hasPostData?: boolean } },
  ): Promise<void> {
    const turn = lane.turn;
    if (!turn || turn.requestId) return;
    const convUuid = this.matchCompletionUrl(event.request.url, event.request.method);
    if (!convUuid) return;
    turn.requestId = event.requestId;
    turn.conversationUuid = convUuid;
    turn.lastDataAt = Date.now();
    let body = event.request.postData;
    if (!body && event.request.hasPostData) {
      body = (await lane.cdp.send("Network.getRequestPostData", { requestId: event.requestId }).catch(() => undefined))?.postData;
    }
    if (body) turn.body = this.decodeRequestBody(body);
    turn.onUpdate();
  }

  private async onResponse(
    lane: Lane,
    event: { requestId: string; response: { status: number; mimeType?: string } },
  ): Promise<void> {
    const turn = lane.turn;
    if (!turn || event.requestId !== turn.requestId) return;
    turn.status = event.response.status;
    turn.lastDataAt = Date.now();
    if (event.response.status >= 400) return;
    turn.streamReady = lane.cdp.send("Network.streamResourceContent", { requestId: event.requestId })
      .then(({ bufferedData }) => {
        if (bufferedData) this.feedBytes(turn, bufferedData);
      })
      .catch(() => {
        // loadingFinished reads the body if the stream ended before the observer attached.
      });
    await turn.streamReady;
    turn.onUpdate();
  }

  private async onData(lane: Lane, event: { requestId: string; data?: string }): Promise<void> {
    const turn = lane.turn;
    if (!turn || event.requestId !== turn.requestId || !event.data) return;
    await turn.streamReady;
    this.feedBytes(turn, event.data);
  }

  private feedBytes(turn: TurnState, base64: string): void {
    this.feed(turn, turn.decoder.decode(Buffer.from(base64, "base64"), { stream: true }));
  }

  private feed(turn: TurnState, text: string): void {
    if (!text) return;
    turn.lastDataAt = Date.now();
    if (turn.stream.push(text)) turn.onUpdate();
  }

  private async onFinished(lane: Lane, requestId: string): Promise<void> {
    const turn = lane.turn;
    if (!turn || requestId !== turn.requestId) return;
    await turn.streamReady;
    this.feed(turn, turn.decoder.decode());
    if ((turn.status ?? 200) >= 400) {
      const res = await lane.cdp.send("Network.getResponseBody", { requestId }).catch(() => undefined);
      const body = res ? (res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body) : "";
      turn.failure = apiErrorText(turn.status!, body);
    } else if (!turn.stream.reply().text && !turn.stream.reply().done) {
      const res = await lane.cdp.send("Network.getResponseBody", { requestId }).catch(() => undefined);
      if (res) turn.stream.push(res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body);
    }
    turn.stream.end();
    turn.finished = true;
    // A body that stops in the middle of the reply is a dropped one, not a short one.
    if (turn.stream.cut()) turn.failure ??= "the reply stream ended before the reply was complete";
    turn.onUpdate();
  }

  private onFailed(lane: Lane, requestId: string, errorText: string, canceled?: boolean): void {
    const turn = lane.turn;
    if (!turn || requestId !== turn.requestId) return;
    turn.stream.end();
    turn.finished = true;
    if (!canceled && !turn.stream.reply().done) turn.failure = `the reply stream failed (${errorText})`;
    turn.onUpdate();
  }

  // ---------- in-page API reads ----------

  private async checkNotGated(page: Page): Promise<void> {
    if (CHALLENGE_PAGE.test(page.url())) throw new VerificationRequiredError(verificationMessage());
    // A chat's title or text can say the same words: they count only without the composer and the signed-in marker.
    const gated = await page
      .evaluate(`(() => /just a moment|performing security verification|verify you are human/i.test(document.title + " " + (document.body?.innerText ?? "").slice(0, 500)) && !(${FIND.composer}) && !(${FIND.signedIn}))()`)
      .catch(() => false);
    if (!gated) return;
    // A signed-out tab is sent to /login, where Cloudflare may check the browser first: the sign-in is what is missing.
    if (/^\/(login|magic-link)\b/.test(new URL(page.url()).pathname)) throw new AuthRequiredError(signInMessage());
    throw new VerificationRequiredError(verificationMessage());
  }

  /** Calls a claude.ai `/api/...` endpoint from the signed-in tab with web client headers. */
  async rawApi<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    apiPath: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const page = await this.ensurePage();
    if (!page.url().startsWith(`${CLAUDE_ORIGIN}/`)) {
      await page.goto(`${CLAUDE_ORIGIN}/new`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    }
    await this.checkNotGated(page);

    const call = () => page.evaluate(
      async ({ origin, method: m, url, body: b }) => {
        if (location.origin !== origin || !url.startsWith("/api/")) throw new Error("Expected the Claude web app.");
        const cookie = (name: string) => {
          const hit = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
          return hit ? decodeURIComponent(hit[1]).replace(/^"|"$/g, "") : "";
        };
        const headers: Record<string, string> = {
          "anthropic-client-platform": "web_claude_ai",
          "content-type": "application/json",
        };
        const deviceId = cookie("anthropic-device-id");
        const anonId = cookie("ajs_anonymous_id");
        if (deviceId) headers["anthropic-device-id"] = deviceId;
        if (anonId) headers["anthropic-anonymous-id"] = anonId;
        const r = await fetch(url, {
          method: m,
          credentials: "include",
          headers,
          body: b === undefined ? undefined : JSON.stringify(b),
        });
        return { status: r.status, text: await r.text() };
      },
      { origin: CLAUDE_ORIGIN, method, url: apiPath, body },
    );
    let res: Awaited<ReturnType<typeof call>>;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await call();
        break;
      } catch (err) {
        // The page moved on while the call ran: a read is made again, a change may have gone through.
        if (!/execution context was destroyed|navigat|context.*(destroyed|closed)|frame was detached/i.test((err as Error).message)) throw err;
        if (method !== "GET") throw new WebChatError("Claude: the page moved on while the change was being made. It may have gone through: check before doing it again.");
        if (attempt >= 3) throw err;
        await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
        await sleep(500);
      }
    }

    if (res.status === 403 && /just a moment|performing security verification/i.test(res.text.slice(0, 600))) {
      throw new VerificationRequiredError(verificationMessage());
    }
    if (res.status === 401 || (res.status === 403 && /unauth|login|session_invalid|not_authenticated/i.test(res.text))) {
      this.cachedOrg = undefined;
      throw new AuthRequiredError(signInMessage());
    }
    if (res.status >= 400) {
      const text = apiErrorText(res.status, res.text);
      throw new WebChatError(`Claude ${method} ${apiPath.split("?")[0]} failed: ${text}`, { status: res.status });
    }
    if (!res.text) return undefined as T;
    try {
      return JSON.parse(res.text) as T;
    } catch {
      return res.text as unknown as T;
    }
  }

  /** Resolves the active organization UUID and record (cached briefly). */
  private async activeOrg(signal?: AbortSignal): Promise<{ id: string; org: Record<string, unknown> }> {
    if (this.cachedOrg && this.cachedOrg.expiresAt > Date.now()) {
      return { id: this.cachedOrg.id, org: this.cachedOrg.org };
    }
    const page = await this.ensurePage();
    const preferred = await page
      .evaluate(() => {
        const hit = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
        return hit ? decodeURIComponent(hit[1]).trim() : "";
      })
      .catch(() => "");
    const orgs = await this.rawApi<Array<Record<string, unknown>>>("GET", "/api/organizations", undefined, signal);
    if (!Array.isArray(orgs) || orgs.length === 0) throw new AuthRequiredError(signInMessage());
    const chatOrgs = orgs.filter((o) => !Array.isArray(o.capabilities) || o.capabilities.includes("chat"));
    const candidates = chatOrgs.length ? chatOrgs : orgs;
    const chosen = candidates.find((o) => o.uuid === preferred) ?? candidates[0];
    const id = typeof chosen?.uuid === "string" ? chosen.uuid : "";
    if (!CLAUDE_UUID.test(id)) throw new AuthRequiredError(signInMessage());
    this.cachedOrg = { id, org: chosen, expiresAt: Date.now() + 5 * 60_000 };
    return { id, org: chosen };
  }

  /** Calls `/api/organizations/<activeOrg>/<subPath>`. */
  async orgApi<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    subPath: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const { id } = await this.activeOrg(signal);
    const clean = subPath.replace(/^\/+/, "");
    return this.rawApi<T>(method, `/api/organizations/${id}/${clean}`, body, signal);
  }

  /** Downloads a file generated in Claude's wiggle code-execution sandbox. */
  async downloadWiggleFile(chatId: string, sandboxPath: string, signal?: AbortSignal): Promise<{ name: string; data: Buffer }> {
    signal?.throwIfAborted();
    const convUuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(convUuid)) throw new WebChatError(`Not a Claude chat id: ${chatId}.`);
    const { id: orgId } = await this.activeOrg(signal);
    const url = `/api/organizations/${orgId}/conversations/${convUuid}/wiggle/download-file?path=${encodeURIComponent(sandboxPath)}`;
    const page = await this.ensurePage();
    const res = await page.evaluate(async (target) => {
      const r = await fetch(target, { credentials: "include", headers: { "anthropic-client-platform": "web_claude_ai" } });
      if (!r.ok) return { error: `HTTP ${r.status}` };
      const bytes = new Uint8Array(await r.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { data: btoa(binary) };
    }, url);
    if ("error" in res && res.error) throw new WebChatError(`Could not download ${sandboxPath}: ${res.error}`);
    return { name: path.basename(sandboxPath) || "file", data: Buffer.from((res as { data: string }).data, "base64") };
  }

  // ---------- page composer input ----------

  private async composerText(page: Page): Promise<string> {
    return page
      .evaluate(`(() => { const c = ${FIND.composer}; return c ? (c.innerText || '') : ''; })()`)
      .catch(() => "") as Promise<string>;
  }

  private async dismissDialogs(lane: Lane): Promise<void> {
    const { page } = lane;
    for (let i = 0; i < 3; i++) {
      const button = `(() => {
        const ds = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(d => d.offsetWidth > 0 && !d.closest('[role="menu"]'));
        const d = ds[ds.length - 1];
        if (!d) return null;
        return [...d.querySelectorAll('button')].find(b => /^(continue|got it|okay|ok|not now|maybe later|dismiss|close|skip|продолжить|понятно|закрыть)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()))
          || d.querySelector('button[aria-label="Close"], button[data-testid="close-button"]');
      })()`;
      const hasBtn = await page.evaluate(`!!(${button})`).catch(() => false);
      if (!hasBtn) {
        const anyDialog = await page
          .evaluate(`[...document.querySelectorAll('[role="dialog"]')].some(d => d.offsetWidth > 0 && !d.closest('[role="menu"]'))`)
          .catch(() => false);
        if (!anyDialog) return;
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(250);
        continue;
      }
      await lane.pointer.click(button, "the dialog close button").catch(() => page.keyboard.press("Escape").catch(() => {}));
      await sleep(400);
    }
  }

  private async openChat(lane: Lane, chatId: string, opts?: { temporary?: boolean }): Promise<void> {
    const { page } = lane;
    const isNew = chatId.startsWith(CLAUDE_NEW_CHAT_PREFIX);
    const hasProject = isNew && chatId.includes(PROJECT_MARK);
    const target = opts?.temporary && isNew && !hasProject
      ? `${CLAUDE_ORIGIN}/new?incognito=true`
      : claudeChatUrl(chatId);

    const shownUuid = /\/chat\/([0-9a-f-]{36})/i.exec(page.url())?.[1]?.toLowerCase();
    const alreadyOnNew = isNew && !hasProject && !opts?.temporary && /\/new\/?(?:\?|$)/.test(page.url()) && !/incognito=true/.test(page.url());
    const temporary = lane.showing === chatId && /incognito=true/.test(page.url());
    const same = temporary || (isNew ? alreadyOnNew : shownUuid === claudeUuid(chatId));
    if (!same) {
      lane.showing = undefined;
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
    }
    await this.checkNotGated(page);
    if (/\/login\b|\/magic-link\b/i.test(page.url())) throw new AuthRequiredError(signInMessage());
    if (!(await waitForFinder(page, FIND.composer, 25_000))) {
      await this.checkNotGated(page);
      if (await page.evaluate(`!!(${FIND.loginForm}) && !(${FIND.signedIn})`).catch(() => false)) {
        throw new AuthRequiredError(signInMessage());
      }
      throw new WebChatError(`Claude: the chat composer did not load (${page.url()}).`);
    }
    await waitForFinder(page, FIND.picker, 8_000);
    await sleep(300);
    await this.dismissDialogs(lane);
    if (!temporary && !isNew && !/\/chat\/[0-9a-f-]{36}/i.test(page.url())) {
      throw new WebChatError(`Claude chat ${chatId} was not found (redirected to ${page.url()}).`);
    }
  }

  /** Reads the currently selected model id and effort level from the picker button. */
  private async pickerState(page: Page): Promise<{ model?: string; effort?: EffortLevel }> {
    const raw = (await page
      .evaluate(
        `(() => { const b = ${FIND.picker}; return b ? JSON.stringify([b.getAttribute('aria-label') || '', b.innerText || '']) : '["",""]'; })()`,
      )
      .catch(() => '["",""]')) as string;
    const [aria, text] = JSON.parse(raw) as [string, string];
    const label = (aria || text.replace(/\s+/g, " ")).trim();
    if (!label) return {};
    const effortMatch = /\b(low|medium|high|extra|xhigh|max)\b/i.exec(label);
    let effort: EffortLevel | undefined;
    if (effortMatch) {
      const e = effortMatch[1].toLowerCase();
      effort = e === "extra" ? "xhigh" : (e as EffortLevel);
    }
    // The button may say more than the model ("Extended thinking"): the family and version name it. A label without
    // one is not taken for the default model, which would then not be picked.
    const named = /\b(sonnet|opus|haiku|fable)\s+(\d+(?:\.\d+)?)/i.exec(label);
    return { model: named ? claudeModelId(`${named[1]} ${named[2]}`) : undefined, effort };
  }

  private async selectModel(lane: Lane, model: ClaudeModel, effort: EffortLevel): Promise<void> {
    const { page, pointer } = lane;
    if (!(await waitForFinder(page, FIND.picker, 8_000))) throw new WebChatError("Claude: the model picker did not appear.");
    const before = await this.pickerState(page);
    if (before.model === model.id && (!before.effort || before.effort === effort)) return;

    const menuOpen = `[...document.querySelectorAll('[role="menu"]')].some(m => m.offsetWidth > 0)`;
    const modelRow = (id: string) => visible(`document.querySelectorAll('[data-model-id="${id}"]')`);
    const moreModelsItem = visible(`document.querySelectorAll('[role="menuitem"]')`, `/^more models\\b/i.test((el.innerText || '').trim())`);
    const effortItem = visible(`document.querySelectorAll('[role="menuitem"]')`, `/^effort\\b/i.test((el.innerText || '').trim())`);
    const effortRadio = (lvl: EffortLevel) => visible(`document.querySelectorAll('[role="menuitemradio"][data-effort-id="${lvl}"]')`);

    const openPicker = async () => {
      if (await page.evaluate(menuOpen).catch(() => false)) return;
      await pointer.click(FIND.picker, "the model picker");
      if (!(await waitForFinder(page, menuOpen, 4_000))) throw new WebChatError("Claude: the model picker did not open.");
      await sleep(250);
    };

    // A submenu by its English name; on a UI in another language, each of the menu's submenus until it shows `target`.
    const openSubmenu = async (item: string, name: string, target: string): Promise<boolean> => {
      if (await waitForFinder(page, item, 1_500)) {
        await pointer.click(item, name);
        return waitForFinder(page, target, 2_500);
      }
      for (let i = 0; i < 4; i++) {
        const nth = `[...document.querySelectorAll('[role="menuitem"][aria-haspopup]')].filter(el => el.getBoundingClientRect().width > 0)[${i}]`;
        if (!(await page.evaluate(`!!(${nth})`).catch(() => false))) break;
        await pointer.click(nth, name);
        if (await waitForFinder(page, target, 1_000)) return true;
      }
      return false;
    };

    try {
      if (before.model !== model.id) {
        await openPicker();
        let rowFinder = modelRow(model.id);
        if (!(await waitForFinder(page, rowFinder, 400))) await openSubmenu(moreModelsItem, "More models", rowFinder);
        if (!(await waitForFinder(page, rowFinder, 2_500))) {
          throw new WebChatError(`Claude: model ${model.name} (${model.id}) is not listed in this account's picker.`);
        }
        const selectable = await page
          .evaluate<{ ok: boolean; upgrade: boolean }>(`(() => {
            const el = ${rowFinder};
            if (!el) return { ok: false, upgrade: false };
            const role = el.getAttribute('role') || '';
            const upgrade = el.hasAttribute('data-cds-needs-page') || /\\bupgrade\\b/i.test(el.innerText || '');
            return { ok: role === 'menuitemradio' && !upgrade, upgrade };
          })()`)
          .catch(() => ({ ok: false, upgrade: false }));
        if (!selectable.ok) {
          throw new WebChatError(
            selectable.upgrade
              ? `Claude: ${model.name} requires a paid plan (Pro, Max, or Ultra) on this account.`
              : `Claude: ${model.name} cannot be selected on this account.`,
          );
        }
        await pointer.click(rowFinder, model.name);
        await sleep(450);
      }

      const mid = await this.pickerState(page);
      if (mid.effort !== effort) {
        await openPicker();
        const targetRadio = effortRadio(effort);
        if (await openSubmenu(effortItem, "Effort", targetRadio)) {
          await pointer.click(targetRadio, `Effort ${effort}`);
          await sleep(350);
        }
      }
    } finally {
      for (let i = 0; i < 2; i++) {
        if (!(await page.evaluate(menuOpen).catch(() => false))) break;
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(200);
      }
    }
  }

  /** Ensures Web search (or Research when present) is switched on in the composer's `+` menu. */
  private async configureWebTool(lane: Lane, webTool: ClaudeWebToolName): Promise<void> {
    if (webTool === "artifacts") return;
    const { page, pointer } = lane;
    if (!(await waitForFinder(page, FIND.attach, 5_000))) throw new WebChatError("Claude: the tools menu is unavailable.");
    await pointer.click(FIND.attach, "the tools menu");
    await sleep(300);
    try {
      const searchBox = visible(`document.querySelectorAll('[data-testid="add-menu-web-search"], [role="menuitemcheckbox"]')`, `el.getAttribute('data-testid') === 'add-menu-web-search' || /web search/i.test(el.innerText || '')`);
      if (!(await waitForFinder(page, searchBox, 2_500))) throw new WebChatError("Claude: Web search is unavailable on this account.");
      const checked = await page.evaluate(`(${searchBox})?.getAttribute('aria-checked') === 'true'`).catch(() => false);
      if (!checked) {
        await pointer.click(searchBox, "Web search");
        await sleep(250);
      }
    } finally {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(200);
    }

    if (webTool === "research") {
      // On plans with the Research toggle button in the composer bar, turn it on if currently off.
      const researchToggle = visible(`document.querySelectorAll('button')`, RESEARCH_TOGGLE);
      if (!(await waitForFinder(page, researchToggle, 2_500))) throw new WebChatError("Claude: Research is unavailable on this account.");
      const pressed = await page.evaluate(`(() => { const b = ${researchToggle}; return b?.getAttribute('aria-pressed') === 'true' || b?.getAttribute('data-state') === 'on'; })()`);
      if (!pressed) {
        await pointer.click(researchToggle, "Research");
        await sleep(250);
      }
    }
  }

  /** Switches Research off: the composer keeps it on for later messages. */
  private async releaseResearch(lane: Lane): Promise<void> {
    const pressed = visible(`document.querySelectorAll('button')`, `${RESEARCH_TOGGLE} && (el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-state') === 'on')`);
    if (!(await lane.page.evaluate(`!!(${pressed})`).catch(() => false))) return;
    await lane.pointer.click(pressed, "Research");
    await sleep(250);
  }

  private async clearComposer(lane: Lane): Promise<void> {
    const { page } = lane;
    const hasText = await page
      .evaluate(`(() => { const c = ${FIND.composer}; return !!(c && (c.innerText || '').trim()); })()`)
      .catch(() => false);
    if (hasText) {
      await lane.pointer.click(FIND.composer, "the prompt box");
      await page
        .evaluate(`(() => {
          const c = ${FIND.composer};
          if (!c) return;
          c.focus();
          const r = document.createRange();
          r.selectNodeContents(c);
          const s = getSelection();
          s.removeAllRanges();
          s.addRange(r);
        })()`)
        .catch(() => {});
      await page.keyboard.press("Backspace");
      await sleep(150);
    }
    for (let i = 0; i < 10; i++) {
      const removeBtn = visible(
        `document.querySelectorAll('button')`,
        `/^(remove|delete|удалить)(?![a-zа-яё])/i.test(el.getAttribute('aria-label') || '') && !!el.closest('fieldset, form, [data-testid="file-thumbnail"], main')`,
      );
      if (!(await page.evaluate(`!!(${removeBtn})`).catch(() => false))) break;
      await lane.pointer.click(removeBtn, "Remove attachment").catch(() => {});
      await sleep(250);
    }
  }

  private async pastePrompt(lane: Lane, text: string): Promise<void> {
    const { page } = lane;
    await lane.pointer.click(FIND.composer, "the prompt box");
    await sleep(100);
    for (const chunk of pasteChunks(text, PASTE_CHUNK)) {
      const ok = await page
        .evaluate(
          `((piece) => {
            const c = ${FIND.composer};
            if (!c) return false;
            c.focus();
            const r = document.createRange();
            r.selectNodeContents(c);
            r.collapse(false);
            const s = getSelection();
            s.removeAllRanges();
            s.addRange(r);
            const dt = new DataTransfer();
            dt.setData('text/plain', piece);
            c.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
            return true;
          })(${JSON.stringify(chunk)})`,
        )
        .catch(() => false);
      if (!ok) throw new WebChatError("Claude: the prompt box is not on the page.");
      await sleep(50 + Math.random() * 50);
    }
    if (await page.evaluate(`!!(${FIND.pastedAttachment})`).catch(() => false)) {
      throw new WebChatError("Claude converted the prompt into a pasted-text attachment.");
    }
    // Claude virtualizes long drafts. innerText can omit lines outside the visible area.
    const inserted = await page.evaluate(`(() => { const c = ${FIND.composer}; return c?.textContent ?? ''; })()`) as string;
    if (inserted.replace(/\s+/g, "") !== text.replace(/\s+/g, "")) {
      throw new WebChatError("Claude: the composer did not retain the full prompt.");
    }
  }

  private async attachFiles(lane: Lane, files: Array<{ name: string; mime: string; data: Buffer }>): Promise<void> {
    const { page } = lane;
    const input = page.locator('input[data-testid="file-upload"], input[type="file"]').first();
    if ((await input.count()) === 0) throw new WebChatError("Claude: this page has no file upload input.");
    await input.setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: f.data })));
    await sleep(700);
    await this.dismissDialogs(lane);
    const busy = `!!document.querySelector('[role="progressbar"], [aria-busy="true"], [data-testid="file-thumbnail"] svg.animate-spin')`;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline && (await page.evaluate(busy).catch(() => false))) {
      await sleep(400);
    }
  }

  private async send(lane: Lane, turn: TurnState, signal?: AbortSignal): Promise<void> {
    const { page } = lane;
    if (!(await waitForFinder(page, FIND.send, 60_000, 250))) {
      throw new WebChatError("Claude: the send button did not become enabled.");
    }
    await sleep(200 + Math.random() * 250);
    const taken = async () => Boolean(turn.requestId) || Boolean(await page.evaluate(`(() => { const c = ${FIND.composer}; return !c || !(c.innerText || '').trim() || !!(${FIND.stop}); })()`).catch(() => false));
    let left = false;
    let ready = true;
    for (let attempt = 0; attempt < 3 && !left; attempt++) {
      // A button gone or disabled after a click means the page is busy sending: nothing more is pressed.
      ready = attempt === 0 || Boolean(await page.evaluate(`!!(${FIND.send})`).catch(() => false));
      if (ready && attempt < 2) await lane.pointer.click(FIND.send, "the send button");
      else if (ready) {
        await lane.pointer.click(FIND.composer, "the prompt box");
        await page.keyboard.press("Enter");
      }
      const deadline = Date.now() + 8_000;
      while (!(left = await taken()) && Date.now() < deadline) await sleep(200);
      if (!left) {
        await this.dismissDialogs(lane);
        left = await taken();
      }
    }
    if (!left && ready) throw new WebChatError("Claude did not send the message (it remained in the prompt box).");
    // The composer has emptied, so the page is sending it: another click would find no button. A cancel is left to
    // the reply's reader, which presses stop.
    const deadline = Date.now() + SENDING_MS;
    while (!turn.requestId && !signal?.aborted) {
      if (Date.now() >= deadline) {
        // A click that did nothing can leave the button disabled: the text is then still there.
        if (!left && (await this.composerText(page)).trim()) throw new WebChatError("Claude did not send the message (it remained in the prompt box).");
        throw new WebChatError("Claude took the message but had not sent it after two minutes. Look in the chat before sending it again.");
      }
      await sleep(200);
    }
  }

  // ---------- ChatBackend ----------

  async checkAuthStatus(): Promise<AuthStatus> {
    const acquired = await this.ensureBrowser();
    const pages = acquired.browser.contexts()[0]?.pages().filter((p) => !p.isClosed()) ?? [];
    if (!pages.some((p) => p.url().startsWith(`${CLAUDE_ORIGIN}/`)) && pages.some((p) => /\/login\b|accounts\.google\.com/.test(p.url()))) {
      return { authenticated: false, reason: signInMessage() };
    }
    this.cachedOrg = undefined;
    try {
      await this.activeOrg();
      if (!readLimitsCache(this.account)) await this.getUsageLimits().catch(() => {});
      return { authenticated: true };
    } catch (err) {
      if (err instanceof AuthRequiredError) markSignedOut(this.account);
      return { authenticated: false, reason: err instanceof Error ? err.message : signInMessage() };
    }
  }

  async openLoginWindow(): Promise<{ url: string }> {
    const url = `${CLAUDE_ORIGIN}/login`;
    const acquired = await this.ensureBrowser({ visible: true, initialUrl: url });
    const context = acquired.browser.contexts()[0] ?? (await acquired.browser.newContext());
    const page = context.pages().find((p) => !p.isClosed() && p.url().startsWith(`${CLAUDE_ORIGIN}/`)) ?? (await context.newPage());
    if (!page.url().startsWith(`${CLAUDE_ORIGIN}/`)) await page.goto(url).catch(() => {});
    if (!this.cdpUrl) await this.setWindowState(acquired, "normal").catch(() => {});
    await page.bringToFront().catch(() => {});
    return { url };
  }

  async waitForSignIn(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(2_000);
      const acquired = this.acquired;
      if (!acquired?.browser.isConnected()) continue;
      for (const page of acquired.browser.contexts()[0]?.pages() ?? []) {
        if (page.isClosed() || !page.url().startsWith(`${CLAUDE_ORIGIN}/`) || /\/login\b|\/api\/challenge_redirect/.test(page.url())) continue;
        const ok = await page
          .evaluate(async () => {
            const r = await fetch("/api/organizations", {
              credentials: "include",
              headers: { "anthropic-client-platform": "web_claude_ai" },
            }).catch(() => null);
            if (!r || !r.ok) return false;
            const j = await r.json().catch(() => []);
            return Array.isArray(j) && j.length > 0 && typeof j[0]?.uuid === "string";
          })
          .catch(() => false);
        if (ok) {
          this.cachedOrg = undefined;
          await this.getUsageLimits().catch(() => {});
          await this.listModels(true).catch(() => {});
          if (!this.cdpUrl && !showWindow()) await this.setWindowState(acquired, "minimized").catch(() => {});
          return true;
        }
      }
    }
    return false;
  }

  async listModels(forceRefresh = false): Promise<ModelInfo[]> {
    const cached = readCachedModelsSync(this.account);
    if (!forceRefresh && cached.fresh) return cached.models;
    try {
      const bootstrap = await this.rawApi("GET", "/api/bootstrap");
      const planType = readLimitsCache(this.account)?.limits.plan?.type;
      const orgId = this.cachedOrg?.id ?? (await this.activeOrg().then((o) => o.id, () => undefined));
      const models = claudeModelInfos(parseClaudeModels(bootstrap, orgId), planType);
      writeCachedModelsSync(models, this.account);
      return models;
    } catch (err) {
      if (forceRefresh) throw err;
      return cached.models;
    }
  }

  async createChat(_modelId: string, chatType: ChatType = "t2t", projectId?: string): Promise<string> {
    if (chatType !== "t2t") {
      throw new WebChatError(`Claude does not support ${chatType} chats (for images, use Qwen Web, Gemini Web or ChatGPT).`);
    }
    const project = projectId ? claudeProjectId(projectId) : "";
    return `${CLAUDE_NEW_CHAT_PREFIX}${randomUUID()}${project ? `${PROJECT_MARK}${project}` : ""}`;
  }

  async streamTurn(params: TurnParams, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    const attachments = this.takeFiles(params);
    const lane = await this.acquireLane(signal);
    try {
      const result = await this.sendAndCollect(lane, params, callbacks, signal, attachments);
      if (!result.aborted && result.chatId) {
        try {
          result.usage = this.estimateUsage(
            result.chatId,
            params.content,
            result.answer,
            params.chatId.startsWith(CLAUDE_NEW_CHAT_PREFIX) ? params.chatId : undefined,
          );
          callbacks.onUsage?.(result.usage);
        } catch {
          // best effort
        }
        try {
          new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).record(
            params.model,
            params.webTool ?? params.chatType ?? "t2t",
            result.usage,
            Date.now(),
            this.account,
          );
        } catch {
          // best effort
        }
      }
      return result;
    } finally {
      this.releaseLane(lane);
    }
  }

  private async sendAndCollect(
    lane: Lane,
    params: TurnParams,
    callbacks: TurnCallbacks,
    signal?: AbortSignal,
    attachments: Array<{ name: string; mime: string; data: Buffer }> = [],
  ): Promise<TurnResult> {
    signal?.throwIfAborted();
    if (params.chatType && params.chatType !== "t2t") {
      throw new WebChatError(`Claude: ${params.chatType} is not supported.`);
    }
    const webTool = params.webTool as ClaudeWebToolName | undefined;
    if (webTool && !CLAUDE_WEB_TOOLS.includes(webTool)) {
      throw new WebChatError(`Unknown Claude tool "${params.webTool}". Tools: ${CLAUDE_WEB_TOOLS.join(", ")}.`);
    }
    if (!params.chatId.startsWith(CLAUDE_NEW_CHAT_PREFIX) && !isClaudeChat(params.chatId, true)) {
      throw new WebChatError(`Not a Claude chat id: ${params.chatId}.`);
    }

    const model = claudeModel(params.model) ?? claudeModel(CLAUDE_DEFAULT_MODEL)!;
    const effort = effortFor(params.thinking);
    if (lane.sharedTab && (await this.composerText(lane.page)).trim()) {
      throw new WebChatError("Claude: the attached tab has an unsent draft. Use an empty Claude tab.");
    }
    await this.openChat(lane, params.chatId, { temporary: params.temporary });
    await this.clearComposer(lane);
    await this.selectModel(lane, model, effort);
    if (webTool !== "research") await this.releaseResearch(lane);
    if (webTool) await this.configureWebTool(lane, webTool);
    signal?.throwIfAborted();

    let wake: () => void = () => {};
    const turn: TurnState = {
      startedAt: Date.now(),
      lastDataAt: Date.now(),
      stream: new ClaudeReplyStream(),
      decoder: new TextDecoder(),
      finished: false,
      onUpdate: () => wake(),
    };

    await this.pastePrompt(lane, params.content);
    if (attachments.length) await this.attachFiles(lane, attachments);
    signal?.throwIfAborted();

    lane.turn = turn;
    try {
      await this.send(lane, turn, signal);
      const longTurn = webTool === "research" || webTool === "artifacts";
      const result = await this.collectReply(
        lane,
        turn,
        params,
        callbacks,
        signal,
        (fn) => { wake = fn; },
        longTurn ? LONG_STALL_MS : STALL_MS,
      );
      this.checkModel(turn, model, effort, callbacks);
      // A temporary chat cannot be opened by its address: the tab that has it keeps it.
      if (params.temporary && result.chatId) lane.showing = result.chatId;
      if (result.aborted) return result;

      const reply = turn.stream.reply();
      if (reply.messageLimit) this.recordMessageLimit(reply.messageLimit);

      const agentTurn = /<local_tool_(call|response)>/.test(params.content);
      if (
        reply.nativeTools.length &&
        agentTurn &&
        !webTool &&
        !(params as ClaudeTurnParams).nudged &&
        !result.answer.includes("<local_tool_call>") &&
        result.chatId &&
        isClaudeChat(result.chatId)
      ) {
        callbacks.onNotice?.(`Claude used its own web tools (${reply.nativeTools.join(", ")}) instead of the harness's; asking it again.`);
        // What streamed already stays apart from the next reply.
        if (result.answer) callbacks.onTextDelta?.("\n\n");
        lane.turn = undefined;
        const retry: ClaudeTurnParams = {
          ...params,
          chatId: result.chatId,
          content: NATIVE_TOOLS_NUDGE,
          files: undefined,
          nudged: true,
        };
        return await this.sendAndCollect(lane, retry, callbacks, signal);
      }

      // A reply that only says it cannot use one of the client's tools: ask once more for the call.
      const refused = !webTool && !(params as ClaudeTurnParams).nudged && result.chatId && isClaudeChat(result.chatId)
        ? refusedTool(params.content, result.answer) : undefined;
      if (refused) {
        callbacks.onNotice?.(`Claude said it cannot use ${refused}; asking it again.`);
        callbacks.onTextDelta?.("\n\n");
        lane.turn = undefined;
        const retry: ClaudeTurnParams = { ...params, chatId: result.chatId, content: refusedToolNudge(refused), files: undefined, nudged: true };
        return await this.sendAndCollect(lane, retry, callbacks, signal);
      }

      if (webTool && reply.citations.length) {
        const cited = appendCitationSources(result.answer, reply.citations);
        if (cited !== result.answer) callbacks.onTextDelta?.(cited.slice(result.answer.trimEnd().length));
        result.answer = cited;
      }
      return result;
    } finally {
      lane.turn = undefined;
    }
  }

  private checkModel(turn: TurnState, model: ClaudeModel, effort: EffortLevel, callbacks: TurnCallbacks): void {
    const sent = typeof turn.body?.model === "string" ? turn.body.model : turn.stream.reply().model;
    if (!sent) return;
    const sentId = claudeModelId(sent);
    const sentEffort = typeof turn.body?.effort === "string" ? turn.body.effort.toLowerCase() : undefined;
    if (sentId === model.id && (!sentEffort || sentEffort === effort)) return;
    callbacks.onNotice?.(
      `Claude sent this turn with ${sent}${sentEffort ? ` (${sentEffort} effort)` : ""} instead of ${model.name} at ${effort}.`,
    );
  }

  private recordMessageLimit(raw: Record<string, unknown>): void {
    try {
      const prev = readLimitsCache(this.account)?.limits;
      const next = parseClaudeMessageLimit(raw, prev);
      if (next) saveLimitsCache(next, Date.now(), this.account);
    } catch {
      // best effort
    }
  }

  private async collectReply(
    lane: Lane,
    turn: TurnState,
    params: TurnParams,
    callbacks: TurnCallbacks,
    signal: AbortSignal | undefined,
    setWake: (fn: () => void) => void,
    stallMs: number,
  ): Promise<TurnResult> {
    const { page } = lane;
    let text = "";
    let thought = "";
    let announced = false;
    let reply: ClaudeReply = turn.stream.reply();
    let wakeForAbort: (() => void) | undefined;
    const onAbort = () => wakeForAbort?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    const hardDeadline = Date.now() + 30 * 60_000;

    const currentChatId = () => {
      if (turn.conversationUuid) return claudeChatId(turn.conversationUuid);
      const fromUrl = /\/chat\/([0-9a-f-]{36})/i.exec(page.url())?.[1];
      return fromUrl ? claudeChatId(fromUrl) : params.chatId;
    };

    try {
      for (;;) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          wakeForAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          setWake(wakeForAbort);
          if (signal?.aborted) wakeForAbort();
        });
        reply = turn.stream.reply();
        const cid = currentChatId();
        if (!announced && isClaudeChat(cid) && reply.responseId) {
          announced = true;
          callbacks.onResponseCreated?.({ chatId: cid, responseId: reply.responseId });
        }
        const nextThought = reply.thinkingText || reply.thoughts.join("\n");
        if (nextThought.length > thought.length && nextThought.startsWith(thought)) {
          const delta = nextThought.slice(thought.length);
          thought = nextThought;
          callbacks.onThoughtDelta?.(delta);
        }
        if (reply.text !== text) {
          if (reply.text.startsWith(text)) callbacks.onTextDelta?.(reply.text.slice(text.length));
          text = reply.text;
        }
        if (signal?.aborted) {
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          return { chatId: cid, responseId: reply.responseId, thought, answer: text, aborted: true };
        }
        // Cloudflare can replace the chat page with its check mid-reply; the stream then goes quiet.
        if (CHALLENGE_PAGE.test(page.url())) throw new VerificationRequiredError(verificationMessage());
        // The windows a limit reports are kept also when it fails the turn.
        const errored = Boolean(reply.error) && ((!reply.text && !reply.artifacts.length && !reply.wiggleFiles.length) || reply.failed);
        if ((turn.failure || errored) && reply.messageLimit) this.recordMessageLimit(reply.messageLimit);
        if (turn.failure) throw await this.failure(turn.failure, turn.status, params.model, turn.conversationUuid, reply.errorType);
        // Part of a reply before an error event is not an answer; what streamed stays on screen.
        if (errored) throw replyFailed(await this.failure(reply.error!, turn.status, params.model, turn.conversationUuid, reply.errorType));
        if (reply.done || turn.finished) break;

        const quiet = Date.now() - turn.lastDataAt;
        if (quiet > Math.min(NO_START_MS, stallMs)) await this.checkNotGated(page);
        // send() saw the request leave, so the message is never sent again: it would be in the chat twice.
        if (turn.status === undefined && quiet > NO_START_MS) {
          const limit = await this.limitError(params.model);
          if (limit) throw limit;
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          throw new WebChatError(`Claude took the message but did not start a reply within ${NO_START_MS / 1000}s. Look in the chat before sending it again.`);
        }
        if (quiet > stallMs) {
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          throw new WebChatError(`Claude stopped sending the reply (no data for ${stallMs / 1000}s).`);
        }
        if (Date.now() > hardDeadline) throw new WebChatError("Claude's reply took longer than 30 minutes.");
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    reply = turn.stream.reply();
    if (reply.text !== text && reply.text.startsWith(text)) callbacks.onTextDelta?.(reply.text.slice(text.length));
    text = reply.text;
    const chatId = currentChatId();
    if (!announced && isClaudeChat(chatId) && reply.responseId) {
      callbacks.onResponseCreated?.({ chatId, responseId: reply.responseId });
    }
    if (!text.trim() && !reply.artifacts.length && !reply.wiggleFiles.length) {
      if (reply.messageLimit) this.recordMessageLimit(reply.messageLimit);
      const limit = await this.limitError(params.model);
      if (limit) throw limit;
      if (reply.error) throw await this.failure(reply.error, turn.status, params.model, turn.conversationUuid, reply.errorType);
    }
    if (reply.limitNotice) callbacks.onNotice?.(`Claude: ${reply.limitNotice}`);
    return {
      chatId,
      responseId: reply.responseId,
      thought,
      answer: text,
    };
  }

  private async failure(
    message: string,
    status: number | undefined,
    model: string,
    conversationUuid?: string,
    errorType?: string,
  ): Promise<Error> {
    if (status === 401 || errorType === "authentication_error") return new AuthRequiredError(signInMessage());
    if (status === 403 && /security verification|just a moment|cloudflare/i.test(message)) {
      return new VerificationRequiredError(verificationMessage());
    }
    if (status === 529 || errorType === "overloaded_error" || /overloaded|temporarily unavailable/i.test(message)) {
      return new WebChatError(`Claude is temporarily overloaded: ${message}`, { status: status ?? 529 });
    }
    if (status === 429 || errorType === "rate_limit_error" || USAGE_LIMIT.test(message)) {
      const limit = await this.limitError(model);
      if (limit) return limit;
      return new WebChatError(`${LIMIT_REACHED_PREFIX} Claude: ${message}`, { status: status ?? 429 });
    }
    return new WebChatError(
      `Claude: ${message}${conversationUuid ? ` (chat ${claudeChatUrl(conversationUuid)})` : ""}`,
      { status },
    );
  }

  private estimateUsage(chatId: string, sent: string, answer: string, previousChatId?: string): TurnUsage {
    const file = path.join(getHarnessPaths(this.account).accountHome, "claude-chat-sizes.json");
    let sizes: Record<string, number> = {};
    try {
      sizes = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>;
    } catch {
      // first turn
    }
    const before = sizes[chatId] ?? (previousChatId ? sizes[previousChatId] ?? 0 : 0);
    const total = before + sent.length + answer.length;
    // Set anew, so the chats used last are the ones kept.
    delete sizes[chatId];
    sizes[chatId] = total;
    if (previousChatId && previousChatId !== chatId) delete sizes[previousChatId];
    const entries = Object.entries(sizes);
    if (entries.length > 500) sizes = Object.fromEntries(entries.slice(-400));
    try {
      fs.writeFileSync(file, JSON.stringify(sizes), { mode: 0o600 });
    } catch {
      // best effort
    }
    return {
      input_tokens: Math.ceil((before + sent.length) / 4),
      output_tokens: Math.ceil(answer.length / 4),
      total_tokens: Math.ceil(total / 4),
    };
  }

  readUsage(sinceMs = 0): UsageRecord[] {
    return new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson"))
      .read(sinceMs)
      .filter((r) => (r.account ?? DEFAULT_ACCOUNT) === this.account);
  }

  async checkUi(): Promise<Array<{ name: string; ok: boolean }>> {
    const lane = await this.acquireLane();
    try {
      if (!lane.sharedTab) await this.openChat(lane, `${CLAUDE_NEW_CHAT_PREFIX}doctor`);
      else await this.checkNotGated(lane.page);
      const checks: Array<[string, string]> = [
        ["prompt box", FIND.composer],
        ["model picker", FIND.picker],
        ["attach / tools menu button", FIND.attach],
        ["file upload input", `document.querySelector('input[data-testid="file-upload"], input[type="file"]')`],
        ["account menu (signed in)", FIND.signedIn],
      ];
      const out: Array<{ name: string; ok: boolean }> = [];
      for (const [name, finder] of checks) {
        out.push({ name, ok: Boolean(await lane.page.evaluate(`!!(${finder})`).catch(() => false)) });
      }
      out.push({ name: "organization session", ok: await this.activeOrg().then(() => true, () => false) });
      return out;
    } finally {
      this.releaseLane(lane);
    }
  }

  // ---------- limits ----------

  async getUsageLimits(signal?: AbortSignal): Promise<UsageLimits> {
    const { org } = await this.activeOrg(signal);
    const usage = await this.orgApi("GET", "usage", undefined, signal).catch((error: unknown) => {
      if (error instanceof WebChatError && error.status === 404) return undefined;
      throw error;
    });
    const cached = readLimitsCache(this.account)?.limits;
    const limits = parseClaudeUsage(usage, { org, cached });
    if (limits.plan || limits.pools.length) saveLimitsCache(limits, Date.now(), this.account);
    return limits;
  }

  private async limitError(model?: string): Promise<WebChatError | undefined> {
    const cached = readLimitsCache(this.account)?.limits;
    // A used-up window of the cache counts while it has a time to run out; without one it is read again.
    const cachedReason = cached && claudeLimitReached({ ...cached, pools: cached.pools.filter((p) => p.resetAt) }, model);
    if (cachedReason) return new WebChatError(`${LIMIT_REACHED_PREFIX} ${cachedReason}`);
    const limits = await this.getUsageLimits().catch(() => undefined);
    const reason = limits && claudeLimitReached(limits, model);
    return reason ? new WebChatError(`${LIMIT_REACHED_PREFIX} ${reason}`) : undefined;
  }

  // ---------- chats ----------

  async listChats(opts?: { page?: number; signal?: AbortSignal; archived?: boolean }): Promise<ChatSummary[]> {
    const page = Math.max(1, Math.floor(opts?.page ?? 1));
    const limit = 30;
    const offset = (page - 1) * limit;
    const archived = opts?.archived ? "true" : "false";
    const [regular, starred] = await Promise.all([
      this.orgApi("GET", `chat_conversations_v2?limit=${limit}&offset=${offset}&archived=${archived}&consistency=eventual`, undefined, opts?.signal),
      page === 1 && !opts?.archived
        ? this.orgApi("GET", `chat_conversations_v2?limit=20&offset=0&starred=true&archived=false&consistency=eventual`, undefined, opts?.signal).catch(() => ({ data: [] }))
        : Promise.resolve({ data: [] }),
    ]);
    const merged = [
      ...parseChatList(starred).chats.map((c) => ({ ...c, pinned: true })),
      ...parseChatList(regular).chats,
    ];
    const seen = new Set<string>();
    return merged.filter((c) => !seen.has(c.id) && seen.add(c.id));
  }

  async getChatHistory(chatId: string, opts?: ChatHistoryOptions): Promise<ChatHistory> {
    const uuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(uuid)) throw new WebChatError(`Not a Claude chat id: ${chatId}.`);
    const conversation = await this.orgApi(
      "GET",
      `chat_conversations/${uuid}?tree=True&rendering_mode=messages&render_all_tools=true`,
    );
    const history = parseClaudeHistory(uuid, conversation, { turns: opts?.turns ?? 10, olderCursor: opts?.olderCursor });
    if (history.messages.length === 0 && !opts?.olderCursor) throw new WebChatError(`Claude chat ${claudeChatId(uuid)} has no messages.`);
    return history;
  }

  async updateChat(
    chatId: string,
    change: { title?: string; pinned?: boolean; archived?: boolean; projectId?: string | null },
    signal?: AbortSignal,
  ): Promise<void> {
    const uuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(uuid)) throw new WebChatError(`Not a Claude chat id: ${chatId}.`);
    const payload: Record<string, unknown> = {};
    if (change.title !== undefined) payload.name = change.title;
    if (change.pinned !== undefined) payload.is_starred = change.pinned;
    if (change.archived !== undefined) payload.is_archived = change.archived;
    if (change.projectId !== undefined) payload.project_uuid = change.projectId ? claudeProjectId(change.projectId) : null;
    if (Object.keys(payload).length === 0) return;
    await this.orgApi("PUT", `chat_conversations/${uuid}`, payload, signal);
  }

  async shareChat(chatId: string, signal?: AbortSignal): Promise<string> {
    const uuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(uuid)) throw new WebChatError(`Not a Claude chat id: ${chatId}.`);
    const res = await this.orgApi<Record<string, unknown>>("POST", `chat_conversations/${uuid}/share`, {}, signal);
    const snap = String(res?.uuid ?? (res?.snapshot as Record<string, unknown> | undefined)?.uuid ?? "");
    const url = typeof res?.share_url === "string" ? res.share_url : snap ? `${CLAUDE_ORIGIN}/share/${snap}` : "";
    if (!url) throw new WebChatError("Claude did not create a public share link (sharing may be disabled on this organization).");
    return url;
  }

  async unshareChat(chatId: string, signal?: AbortSignal): Promise<boolean> {
    const uuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(uuid)) throw new WebChatError(`Not a Claude chat id: ${chatId}.`);
    // 404 says there is no such list or snapshot; any other failure says nothing about the link.
    const missing = (err: unknown) => {
      if ((err as { status?: number }).status !== 404) throw err;
      return undefined;
    };
    const shares = await this.orgApi<unknown>("GET", "shares", undefined, signal).catch(missing);
    const list = Array.isArray(shares)
      ? shares
      : Array.isArray((shares as { data?: unknown[] } | undefined)?.data)
        ? (shares as { data: unknown[] }).data
        : [];
    const matching = list.filter((s) => {
      const o = s && typeof s === "object" ? (s as Record<string, unknown>) : {};
      return (o.conversation_uuid ?? o.chat_conversation_uuid) === uuid && typeof o.uuid === "string";
    }) as Array<{ uuid: string }>;
    if (matching.length === 0) {
      const latest = await this.orgApi<Record<string, unknown>>("GET", `chat_conversations/${uuid}/latest`, undefined, signal).catch(missing);
      const snapUuid = String((latest?.snapshot as Record<string, unknown> | undefined)?.uuid ?? latest?.uuid ?? "");
      // The chat's own id there is the conversation, not a snapshot of it.
      if (CLAUDE_UUID.test(snapUuid) && snapUuid.toLowerCase() !== uuid) matching.push({ uuid: snapUuid });
    }
    for (const item of matching) {
      await this.orgApi("DELETE", `share/${item.uuid}`, undefined, signal);
    }
    return matching.length > 0;
  }

  async deleteChat(chatId: string, signal?: AbortSignal): Promise<void> {
    if (chatId.startsWith(CLAUDE_NEW_CHAT_PREFIX)) return;
    const uuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(uuid)) return;
    try {
      await this.orgApi("DELETE", `chat_conversations/${uuid}`, undefined, signal);
    } catch (err) {
      if ((err as { status?: number }).status === 404) return;
      throw err;
    }
  }

  /** The wiggle files and inline/tool artifacts a conversation's latest reply made. */
  async chatOutputs(
    chatId: string,
    signal?: AbortSignal,
    opts?: { recent?: boolean },
  ): Promise<{ text: string; wiggleFiles: string[]; artifacts: ClaudeArtifact[] }> {
    const uuid = claudeUuid(chatId);
    if (!CLAUDE_UUID.test(uuid)) throw new WebChatError(`Not a Claude chat id: ${chatId}.`);
    const conv = await this.orgApi(
      "GET",
      `chat_conversations/${uuid}?tree=True&rendering_mode=messages&render_all_tools=true`,
      undefined,
      signal,
    );
    // The last turn's; asked for recent files, the newest of the last few that made any.
    return latestClaudeOutputs(conv, opts?.recent ? 6 : 1);
  }

  // ---------- projects and knowledge docs ----------

  readonly projectsApi: BackendProjects = {
    list: async (signal) => {
      const out = [];
      for (let offset = 0; offset < 200; offset += 50) {
        const res = parseProjectList(
          await this.orgApi(
            "GET",
            `projects_v2?limit=50&offset=${offset}&order_by=latest_activity&is_archived=false`,
            undefined,
            signal,
          ),
        );
        out.push(...res.projects);
        if (!res.hasMore || res.projects.length === 0) break;
      }
      return out;
    },
    get: async (id, signal) => {
      const pid = claudeProjectId(id);
      const project = parseProject(await this.orgApi("GET", `projects/${pid}`, undefined, signal));
      if (!project) throw new WebChatError(`Claude project ${id} was not found.`);
      return project;
    },
    create: async ({ name, instruction }, signal) => {
      const res = await this.orgApi<Record<string, unknown>>(
        "POST",
        "projects",
        { name, description: "", is_private: true },
        signal,
      );
      const id = String(res?.uuid ?? parseProject(res)?.id ?? "").toLowerCase();
      if (!CLAUDE_UUID.test(id)) throw new WebChatError("Claude did not create the project.");
      if (instruction?.trim()) {
        await this.orgApi("PUT", `projects/${id}`, { name, description: "", prompt_template: instruction }, signal).catch((err) => {
          // The project exists by now: its id is not to be lost, or it would be made again.
          throw new WebChatError(`Claude created the project ${id} but did not set its instructions (${(err as Error).message}). Set them on that project.`);
        });
      }
      return id;
    },
    update: async (id, changes, signal) => {
      const pid = claudeProjectId(id);
      const current = parseProject(await this.orgApi("GET", `projects/${pid}`, undefined, signal));
      if (!current) throw new WebChatError(`Claude project ${id} was not found.`);
      await this.orgApi(
        "PUT",
        `projects/${pid}`,
        {
          name: changes.name ?? current.name,
          description: current.description ?? "",
          prompt_template: changes.instruction ?? current.instruction ?? "",
        },
        signal,
      );
    },
    remove: async (id, signal) => {
      await this.orgApi("DELETE", `projects/${claudeProjectId(id)}`, undefined, signal);
    },
    chats: async (id, page, signal) => {
      const pid = claudeProjectId(id);
      const limit = 50;
      const offset = Math.max(0, (page - 1) * limit);
      const res = await this.orgApi(
        "GET",
        `projects/${pid}/conversations_v2?limit=${limit}&offset=${offset}`,
        undefined,
        signal,
      ).catch((err) => {
        // Only an organization without the paged list answers 404: any other failure is not an empty project.
        if ((err as { status?: number }).status !== 404) throw err;
        return page === 1 ? this.orgApi("GET", `projects/${pid}/conversations`, undefined, signal) : { data: [] };
      });
      return parseChatList(res).chats.map((c) => ({ ...c, projectId: pid }));
    },
  };

  async listProjectDocs(projectId: string, signal?: AbortSignal): Promise<ClaudeProjectDoc[]> {
    return parseProjectDocs(await this.orgApi("GET", `projects/${claudeProjectId(projectId)}/docs`, undefined, signal));
  }

  async addProjectDoc(projectId: string, fileName: string, content: string, signal?: AbortSignal): Promise<ClaudeProjectDoc> {
    const pid = claudeProjectId(projectId);
    const res = await this.orgApi("POST", `projects/${pid}/docs`, { file_name: fileName, content }, signal);
    const parsed = parseProjectDocs([res])[0];
    if (!parsed) throw new WebChatError("Claude did not add the project document.");
    return parsed;
  }

  async removeProjectDoc(projectId: string, docId: string, signal?: AbortSignal): Promise<void> {
    await this.orgApi("DELETE", `projects/${claudeProjectId(projectId)}/docs/${encodeURIComponent(docId)}`, undefined, signal);
  }

  // ---------- account features ----------

  async memory(signal?: AbortSignal): Promise<ClaudeMemoryInfo> {
    return parseClaudeMemory(await this.orgApi("GET", "memory", undefined, signal));
  }

  async preferences(signal?: AbortSignal): Promise<ClaudeAccountPreferences> {
    return parseClaudePreferences(await this.rawApi("GET", "/api/account_profile", undefined, signal));
  }

  async skills(signal?: AbortSignal): Promise<ClaudeSkillInfo[]> {
    return parseClaudeSkills(await this.orgApi("GET", "skills/list-skills", undefined, signal));
  }

  async connectors(signal?: AbortSignal): Promise<ClaudeConnectorInfo[]> {
    return parseClaudeConnectors(await this.orgApi("GET", "mcp/remote_servers_with_connection", undefined, signal));
  }

  async styles(signal?: AbortSignal): Promise<ClaudeStyleInfo[]> {
    return parseClaudeStyles(await this.orgApi("GET", "list_styles", undefined, signal));
  }

  // ---------- files ----------

  async uploadFile(file: { name: string; mime: string; data: Buffer; signal?: AbortSignal }): Promise<UploadedFile> {
    const id = `claude-file:${randomUUID()}`;
    this.pendingFiles.set(id, { name: file.name, mime: file.mime, data: file.data });
    return { id, url: id, name: file.name, fileType: file.mime, size: file.data.length };
  }

  private takeFiles(params: TurnParams): Array<{ name: string; mime: string; data: Buffer }> {
    const out: Array<{ name: string; mime: string; data: Buffer }> = [];
    for (const f of params.files ?? []) {
      const key = f.id && this.pendingFiles.has(f.id) ? f.id : f.url;
      const file = this.pendingFiles.get(key);
      if (!file) throw new WebChatError(`Claude: the file ${f.name} was not prepared in this process; attach it again.`);
      this.pendingFiles.delete(key);
      out.push(file);
    }
    return out;
  }
}
