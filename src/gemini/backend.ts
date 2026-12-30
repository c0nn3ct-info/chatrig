import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { acquireBrowser, type AcquiredBrowser } from "../browser/broker.js";
import { touchBrowserActivity } from "../browser/activity.js";
import { ensureHelperDaemon } from "../browser/daemon.js";
import {
  BrowserTabRegistry,
  findSessionTab,
  openSessionTab,
  runBrowserAction,
  type BrowserActionResult,
} from "../qwen/browser-tool.js";
import { currentAccount, DEFAULT_ACCOUNT, getHarnessPaths, isHeadlessMode, showsWindow } from "../config.js";
import { AuthRequiredError } from "../errors.js";
import { LIMIT_REACHED_PREFIX, WebChatError } from "../backend/types.js";
import { unlessAborted } from "../qwen/direct-client.js";
import { markSignedOut, readLimitsCache, saveLimitsCache } from "../qwen/limits.js";
import { UsageLedger, type UsageRecord } from "../qwen/usage-ledger.js";
import { geminiLimitReached, parseGeminiUsage, usageQueryPath } from "./limits.js";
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
import { cleanReplyText, couldBeCannedReply, GeminiReplyStream, isCannedReply, originalImageUrl, streamableReplyText, stripImagePlaceholders, type GeminiReplyFrame } from "./frames.js";
import { GEMINI_DEFAULT_MODEL, GEMINI_MODELS, geminiModelId, geminiModelInfos } from "./models.js";
import {
  batchRequestBody,
  chatListRequest,
  chatReadRequest,
  chatUpdateRequest,
  notebookChatsRequest,
  notebookCreateRequest,
  notebookListRequest,
  notebookUpdateRequest,
  parseBatchResponse,
  parseNotebook,
  parseNotebookList,
  researchState,
  turnMedia,
  parseChatHistory,
  parseChatList,
  parseConnectors,
  parseNotebookSources,
  notebookTextSourceRequest,
  notebookWebSourceRequest,
  parseSchedules,
  parseSkills,
  RPC,
  scheduleStatusRequest,
  scheduleUpdateRequest,
  type ScheduleChange,
  type GeminiNotebook,
  type GeminiConnector,
  type GeminiNotebookSource,
  type GeminiSchedule,
  type GeminiSkill,
} from "./rpc.js";

export { GEMINI_DEFAULT_MODEL, GEMINI_MODELS } from "./models.js";

export const GEMINI_ORIGIN = "https://gemini.google.com";

/** Prefix of chat ids handed out before Gemini has created the conversation. */
const NEW_CHAT_PREFIX = "new:";

const SELECTORS = {
  composer: 'rich-textarea [contenteditable="true"], [role="textbox"][contenteditable="true"]',
} as const;

/** In-page finders, by visible label (the UI language follows the Google account). */
const FIND = {
  send: `(document.querySelector('button.send-button:not([disabled])') || [...document.querySelectorAll('button')].find(b => /^(send message|отправить)/i.test(b.getAttribute('aria-label') || '')))`,
  stop: `[...document.querySelectorAll('button')].find(b => /^(stop response|остановить)/i.test(b.getAttribute('aria-label') || ''))`,
  picker: `[...document.querySelectorAll('button')].find(b => b.offsetWidth > 0 && (b.dataset.testId === 'bard-mode-menu-button' || /mode picker|selected model:|выбор режима/i.test(b.getAttribute('aria-label') || '')))`,
  // A dialog, not the picker menu: on paid plans the menu itself carries an upgrade banner.
  upsell: `[...document.querySelectorAll('[role="dialog"], mat-dialog-container')].find(d => d.offsetWidth > 0 && !d.closest('[role="menu"]') && /unlock more models|\\/month|\\/\\s*мес|в месяц/i.test(d.innerText || ''))`,
  tools: `[...document.querySelectorAll('button')].find(b => b.offsetWidth > 0 && /^(upload (&|and) tools|open input menu to select tools|загрузка)/i.test(b.getAttribute('aria-label') || ''))`,
  uploadItem: `[...document.querySelectorAll('[role="menuitem"]')].find(el => /^(upload files|загрузить файлы)/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()))`,
} as const;

/** A running task's stop control: the composer's, or one on the task's own reply. */
const TASK_STOP = `(${FIND.stop}) || [...([...document.querySelectorAll('model-response')].at(-1)?.querySelectorAll('button') ?? [])].find(b => b.offsetWidth > 0 && /^(stop|остановить)/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()))`;

/** The account button of a signed-in page: by its link, or by its label in an English or Russian UI. */
const ACCOUNT_LINK = `a[href*="accounts.google.com/SignOutOptions"], a[aria-label^="Google Account"], a[aria-label^="Аккаунт Google"]`;

/** Google's pages with English labels, for the parts found by their wording (turns keep the account's language). */
const ENGLISH = "?hl=en";

/** How far down the chat list a chat is looked for (30 chats a page). */
const CHAT_LIST_PAGES = 20;

/** Gemini saying it is making the video. */
const VIDEO_STARTED = /\bi(?:'|’)?m (?:now |currently )?(?:generating|creating|working on|rendering|making)\b|^(?:generating|creating)\b|\byour video is being\b|\btakes? (?:just )?(?:a )?(?:few|couple of) minutes\b|\bi(?:'|’)?ll (?:let you know|notify you)\b|(?:^|[.!]\s*)(?:генерирую|создаю)|займ[её]т несколько минут/i;
/** Gemini saying, after it announced a video, that there will be none. */
const VIDEO_FAILED = /\b(?:can(?:'|’)?t|couldn(?:'|’)?t|cannot|unable to|wasn(?:'|’)?t able to|failed to)\b[^.!?\n]{0,60}\b(?:generat|creat|mak|produc)\w*|(?:не (?:могу|смог|удалось))[^.!?\n]{0,60}(?:созда|сгенер|генер|сдела)/i;
/** Gemini's text in place of a video: a refusal or a used-up limit. */
const VIDEO_REFUSED = /\b(?:can(?:'|’)?t|couldn(?:'|’)?t|cannot|can not|unable to|not able to|won(?:'|’)t|will not)\b[^.!?\n]{0,80}\b(?:generat|creat|mak|produc|help|fulfil|complet|assist)\w*|\b(?:reached|hit|exceeded|used up|run out of)\b[^.!?\n]{0,60}\b(?:limit|quota)\b|\b(?:limit|quota)\b[^.!?\n]{0,60}\b(?:reached|exceeded|resets?)\b|\b(?:isn(?:'|’)t|is not|not yet|aren(?:'|’)t) available\b|(?:не (?:могу|смогу|удастся|получится)|не удалось)[^.!?\n]{0,80}(?:созда|генер|сгенер|сдела|помочь|выполн)|(?:достигли?|достигнут|исчерпа|превыс)[^.!?\n]{0,60}лимит|лимит[^.!?\n]{0,60}(?:достигнут|исчерпан|превышен)|пока недоступн/i;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A wait that a cancel ends at once. */
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
});

/** A skill's name as Gemini writes it: lowercase words joined by hyphens. */
const skillSlug = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** A model's name in the picker, as a pattern. A Russian UI translates Auto, not the model names. */
const modelPattern = (label: string) => (label === "Auto" ? "\\bauto\\b|^\\s*авто(?![а-яё])" : `\\b${label}\\b`);

/** The picker's thinking levels, in an English or a Russian UI. */
const THINKING_LEVELS = { Low: "\\blow\\b|^\\s*низк", Medium: "\\bmedium\\b|^\\s*средн", High: "\\bhigh\\b|^\\s*высок" } as const;
type ThinkingLevel = keyof typeof THINKING_LEVELS;

/** No reply data for this long while the page still shows the reply as running. */
const STALL_MS = 90_000;
/** Deep Research, video and music work quietly for minutes. */
const LONG_STALL_MS = 15 * 60_000;
/** How long to follow a Deep Research run for its report. */
const RESEARCH_MS = 65 * 60_000;
/** How long to wait for a generated video. */
const VIDEO_MS = 20 * 60_000;
/** The quiet that ends a reply without a completion mark when the page's stop button cannot be named. */
const UNKNOWN_UI_QUIET_MS = 30_000;

/** Gemini's page without an account: no account link, and a link to Google's sign-in. */
const GUEST_PAGE_JS = `!document.querySelector('${ACCOUNT_LINK}') && !!document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')`;

/** The error the page shows in place of a reply: one short line ending in Google's error number (1013, 1060 and so on). */
export function pageRefusal(shown: unknown): string | undefined {
  return String(shown ?? "").split("\n").map((l) => l.trim()).find((l) => l.length <= 200 && /\(1[01]\d{2}\)$/.test(l));
}

/** Reply text without the placeholder links of generated videos. */
function stripVideoPlaceholders(text: string): string {
  return text.replace(/\n?https?:\/\/googleusercontent\.com\/generated_video_content\/\d+\n?/g, "\n").trim();
}

/** A composer tool: its item in the tools menu and the chip it shows when on. */
interface ComposerTool {
  menu: RegExp;
  chip: RegExp;
}

const IMAGE_TOOL: ComposerTool = { menu: /create image|создать изображение/i, chip: /image|изображ/i };

/** The composer tools gemini_web switches on. */
const WEB_TOOLS: Record<string, ComposerTool> = {
  search: { menu: /search google|поиск в google/i, chip: /search|поиск/i },
  deep_research: { menu: /deep research|глубок[а-яё]* исследовани/i, chip: /research|исследовани/i },
  canvas: { menu: /\bcanvas\b/i, chip: /canvas/i },
  video: { menu: /create video|создать видео/i, chip: /video|видео/i },
  music: { menu: /create music|создать музыку/i, chip: /music|музык/i },
  learning: { menu: /guided learning|обучени/i, chip: /learning|обучени/i },
};

/** The "Deselect ..." chips of composer tools that are on. */
const TOOL_CHIPS = `[...document.querySelectorAll('button')].filter(b => /^(deselect|отключить|отменить выбор)(?![a-zа-яё])/i.test(b.getAttribute('aria-label') || '') && b.offsetWidth > 0)`;
/** No reply at all for this long after sending. */
const NO_START_MS = 45_000;

/** Gemini stopped sending a reply it had started (or never started one). */
class GeminiStallError extends WebChatError {
  constructor(message: string, readonly conversationId?: string, readonly canned = false) {
    super(message);
  }
}

function showWindow(): boolean {
  return showsWindow("gemini");
}

const arrOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Separates a new chat's notebook from its provisional id ("new:<uuid>@<notebook>"). */
const NOTEBOOK_MARK = "@";

export function geminiChatUrl(chatId: string): string {
  if (chatId.startsWith("c_")) return `${GEMINI_ORIGIN}/app/${chatId.slice(2)}`;
  const notebook = chatId.startsWith(NEW_CHAT_PREFIX) ? chatId.split(NOTEBOOK_MARK)[1] : undefined;
  return notebook ? `${GEMINI_ORIGIN}/notebook/${notebook}` : `${GEMINI_ORIGIN}/app`;
}

/** A turn's parameters inside the backend. */
type GeminiTurnParams = TurnParams & { retriedCanned?: boolean };

/** How long a task step may run before the harness stops waiting for it. */
const TASK_MS = 30 * 60_000;

interface TaskState {
  chatId?: string;
  /** Replies in the chat. */
  responses: number;
  /** The status line of the last reply's task ("Complete", "Waiting for your input", ...). */
  status: string;
  ended: boolean;
  waiting: boolean;
  options: string[];
  question: string;
  /** The last reply's text, without its step list. */
  text: string;
}

/** Reads the task state of the open chat from the page (see TaskState). */
const TASK_STATE_JS = String.raw`(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const resp = [...document.querySelectorAll('model-response')];
  const last = resp[resp.length - 1];
  const footer = last && last.querySelector('remy-goal-status-footer');
  const statusEl = footer && footer.querySelector('.processing-state-text');
  const status = statusEl ? (statusEl.innerText || '').trim() : '';
  const header = footer && footer.querySelector('[class*="status-"]');
  const cls = header ? String(header.className) : '';
  const waiting = /waiting for (your )?input|needs your input|(ожида[а-яё]*|жд[её]т) (ваш|ответ)|(нужен|требуется) ваш/i.test(status);
  const ended = !waiting && (/status-(done|error|fail|cancel|stop)/.test(cls) || /^(complete|completed|done|stopped|failed|cancell?ed|couldn|готово|заверш[её]н|выполнено|остановлен|отмен[её]н|не удалось)/i.test(status));
  const skip = /^(copy|share|more|redo|listen|show|hide|good|bad|edit|sources|take over|stop|regenerate|retry|копировать|поделиться|ещ[её]|повторить|прослушать|показать|скрыть|хорош|плох|изменить|источники|остановить|перегенерировать)/i;
  const buttons = last ? [...last.querySelectorAll('button')].filter((b) => vis(b) && !b.closest('spark-thinking-steps') && !b.closest('remy-goal-status-footer')) : [];
  const options = waiting ? buttons.map((b) => (b.innerText || '').trim()).filter((t) => t && t.length <= 40 && !/\n/.test(t) && !skip.test(t)) : [];
  let question = '';
  if (options.length) {
    let el = buttons.find((b) => (b.innerText || '').trim() === options[0]);
    while (el && el !== last && (el.innerText || '').length < options.join(' ').length + 30) el = el.parentElement;
    if (el) question = options.reduce((t, o) => t.split(o).join(' '), el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  }
  let text = '';
  const msg = last && last.querySelector('message-content');
  if (msg) text = msg.innerText || '';
  const id = (location.pathname.match(/\/app\/([a-f0-9]+)/) || [])[1];
  return { chatId: id ? 'c_' + id : undefined, responses: resp.length, status, ended, waiting, options, question, text };
})()`;

interface TurnState {
  startedAt: number;
  /** When the last frame of this reply arrived (or the turn started). */
  lastDataAt: number;
  /** Whether any frame of this reply arrived. */
  started: boolean;
  frames: GeminiReplyFrame[];
  onFrames: () => void;
  /** Replies on the page before this message was sent. */
  repliesBefore?: number;
}

/** A WebChannel downstream being read. */
interface Downstream {
  stream: GeminiReplyStream;
  decoder: TextDecoder;
}

/**
 * A gemini.google.com tab that one turn at a time works in. Each process
 * claims its own tabs (window.name), so several ACP clients and the proxy can use
 * one account at once without typing into each other's tab.
 */
interface Lane {
  page: Page;
  cdp: CDPSession;
  busy: boolean;
  turn?: TurnState;
  mouse: { x: number; y: number };
  /** Open downstreams. The page opens the next one before the next turn starts. */
  downstreams: Map<string, Downstream>;
}

/** Tabs a process may use at once (parallel sub-agents). */
const MAX_LANES = Math.max(1, Number(process.env.GEMINI_MAX_TABS) || 3);
const LANE_NAME = /^gemini-lane:(\d+):/;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Gemini Web (gemini.google.com) through the harness's own Chrome profile.
 *
 * Requests go in the way a person sends them: the prompt is inserted into the
 * page's composer and the send button is clicked with CDP input, so the page
 * itself builds the WebChannel request with its attestation. The reply is read
 * passively from the network (Network.streamResourceContent), so nothing is
 * injected into the page.
 */
export class GeminiBackend implements ChatBackend {
  readonly kind = "browser" as const;
  readonly provider = "gemini" as const;
  readonly account: string;
  /** A Gemini chat only continues from its last reply. */
  readonly canBranch = false;
  /** Gemini Web has no chat cloning. */
  readonly canFork = false;

  private readonly cdpUrl?: string;
  /** Headless Chrome (servers without a screen); otherwise a minimized window. */
  private readonly headless: boolean;
  private acquired: AcquiredBrowser | null = null;
  private connecting?: Promise<AcquiredBrowser>;
  private readonly lanes: Lane[] = [];
  private readonly laneByPage = new WeakMap<Page, Lane>();
  /** Turns waiting for a tab; each looks again when woken. */
  private readonly laneWaiters: Array<() => void> = [];
  /** Tabs being opened, which count towards MAX_LANES before they are lanes. */
  private openingLanes = 0;
  private laneSeq = 0;
  /** Responses already returned; their late frames (title and so on) are ignored. */
  private readonly finishedResponses = new Set<string>();
  private readonly sessionTabs = new Map<string, Page>();
  /** The thinking level last set in the picker. */
  private thinkingLevel?: ThinkingLevel;
  /** The account's own level, from before a turn changed it: an "auto" turn goes back to it. */
  private ownThinkingLevel?: ThinkingLevel;
  /** Whether an expired sign-in was already reported. */
  private expiredSignInReported = false;
  /** The model Gemini last reported, to mention it only when it changes. */
  private lastModel?: string;
  /** Files handed to uploadFile, attached in the composer when their turn is sent. */
  private readonly pendingFiles = new Map<string, { name: string; mime: string; data: Buffer }>();
  /** Chat list cursors by page (page 1 has none) and the titles seen. */
  private readonly listCursors = new Map<number, string>();
  private readonly chatTitles = new Map<string, string>();

  constructor(opts?: { cdpUrl?: string; account?: string; headless?: boolean }) {
    this.cdpUrl = opts?.cdpUrl;
    // GEMINI_SHOW_WINDOW keeps a window on screen for watching the page.
    this.headless = opts?.headless ?? (showWindow() ? false : isHeadlessMode());
    this.account = opts?.account ?? currentAccount();
  }

  chatUrl(chatId: string): string {
    return geminiChatUrl(chatId);
  }

  // ---------- browser and tab ----------

  private async ensureBrowser(opts?: { visible?: boolean; initialUrl?: string }): Promise<AcquiredBrowser> {
    // The helper daemon closes the harness Chrome after it has been idle.
    touchBrowserActivity(Date.now(), this.account);
    if (this.acquired?.browser.isConnected()) return this.acquired;
    this.connecting ??= acquireBrowser({
      cdpUrl: this.cdpUrl,
      // A window is needed to sign in by hand; everything else also works headless.
      headless: opts?.visible ? false : this.headless,
      initialUrl: opts?.initialUrl ?? `${GEMINI_ORIGIN}/app`,
      account: this.account,
    }).then(async (acquired) => {
      this.acquired = acquired;
      acquired.browser.on("disconnected", () => {
        this.acquired = null;
        this.lanes.length = 0;
        this.wakeLaneWaiters();
      });
      // Headless has no window to hide, and Chrome draws a minimized page once a second.
      if (acquired.launchedNew && !opts?.visible && !showWindow() && !this.headless) {
        await this.setWindowState(acquired, "minimized").catch(() => {});
      }
      if (acquired.launchedNew && !this.cdpUrl) void ensureHelperDaemon().catch(() => {});
      return acquired;
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** Minimized keeps the harness Chrome off the screen; the page still renders and gets input. */
  /**
   * A new tab, opened in the background. On macOS a tab opened in the
   * foreground brings the minimized harness window back on screen.
   */
  private async newTab(acquired: AcquiredBrowser): Promise<Page> {
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    // Without a window a background tab would open one anyway; headless has no window to keep hidden.
    if (this.headless || showWindow() || !context.pages().some((p) => !p.isClosed())) return context.newPage();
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
      await new Promise((r) => setTimeout(r, 100));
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

  /** Runs `fn` while holding the account's tab-claim lock (shared by all processes). */
  private async withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
    const file = path.join(getHarnessPaths(this.account).accountHome, "gemini-tabs.lock");
    const deadline = Date.now() + 10_000;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = fs.openSync(file, "wx", 0o600);
      } catch {
        // A lock left by a crashed process is dropped after a few seconds.
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 8_000) fs.rmSync(file, { force: true });
        } catch {
          // gone already
        }
        if (Date.now() > deadline) break;
        await sleep(50 + Math.random() * 50);
      }
    }
    try {
      return await fn();
    } finally {
      if (fd !== undefined) {
        fs.closeSync(fd);
        fs.rmSync(file, { force: true });
      }
    }
  }

  /** Claims a free gemini.google.com tab for this process, or opens a new one. */
  private async openLane(busy = false): Promise<Lane> {
    this.openingLanes++;
    try {
      return await this.claimLane(busy);
    } finally {
      this.openingLanes--;
      this.wakeLaneWaiters();
    }
  }

  private async claimLane(busy: boolean): Promise<Lane> {
    const acquired = await this.ensureBrowser();
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const name = `gemini-lane:${process.pid}:${++this.laneSeq}`;
    let claimed = false;
    const page = await this.withClaimLock(async () => {
      for (const candidate of context.pages()) {
        if (candidate.isClosed() || !candidate.url().startsWith(GEMINI_ORIGIN) || this.laneByPage.has(candidate)) continue;
        const current = await candidate.evaluate(() => window.name).catch(() => "");
        const owner = Number(current.match(LANE_NAME)?.[1] ?? 0);
        // Tabs of live processes (and this one) are taken; tabs of ended ones are free.
        if (owner && (owner === process.pid || processAlive(owner))) continue;
        await candidate.evaluate((n) => { window.name = n; }, name);
        claimed = true;
        return candidate;
      }
      const fresh = await this.newTab(acquired);
      await fresh.goto(`${GEMINI_ORIGIN}/app`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await fresh.evaluate((n) => { window.name = n; }, name);
      return fresh;
    });
    const cdp = await context.newCDPSession(page);
    // A minimized window is hidden and unfocused; the composer only takes
    // input while the page believes it has focus.
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Passkey requests (Google asking to sign in again) go to an empty virtual
    // authenticator instead of the system's passkey sheet, which would bring
    // Chrome on screen; they fail and the turn reports that sign-in is needed.
    await cdp.send("WebAuthn.enable", { enableUI: false }).catch(() => {});
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: false, automaticPresenceSimulation: false },
    }).catch(() => {});
    await cdp.send("Network.enable", { maxTotalBufferSize: 64_000_000, maxResourceBufferSize: 32_000_000 });
    const lane: Lane = {
      page, cdp, busy, downstreams: new Map(),
      mouse: { x: 420 + Math.random() * 200, y: 320 + Math.random() * 120 },
    };
    cdp.on("Network.requestWillBeSent", (event) => this.onRequest(lane, event));
    cdp.on("Network.responseReceived", (event) => void this.onResponse(lane, event));
    cdp.on("Network.dataReceived", (event) => this.onData(lane, event));
    cdp.on("Network.loadingFinished", (event) => lane.downstreams.delete(event.requestId));
    cdp.on("Network.loadingFailed", (event) => lane.downstreams.delete(event.requestId));
    page.on("close", () => {
      const i = this.lanes.indexOf(lane);
      if (i >= 0) this.lanes.splice(i, 1);
      this.wakeLaneWaiters();
    });
    // A claimed tab opened its downstream before Network.enable: a reply arriving there would go unseen.
    if (claimed) await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    this.lanes.push(lane);
    this.laneByPage.set(page, lane);
    return lane;
  }

  /** A tab for one turn; waits for one when this process already uses MAX_LANES. */
  private async acquireLane(signal?: AbortSignal): Promise<Lane> {
    touchBrowserActivity(Date.now(), this.account);
    for (;;) {
      signal?.throwIfAborted();
      const open = this.lanes.filter((l) => !l.page.isClosed());
      const free = open.find((l) => !l.busy);
      if (free) {
        free.busy = true;
        return free;
      }
      if (open.length + this.openingLanes < MAX_LANES) return this.openLane(true);
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal?.removeEventListener("abort", wake);
          const i = this.laneWaiters.indexOf(wake);
          if (i >= 0) this.laneWaiters.splice(i, 1);
          resolve();
        };
        this.laneWaiters.push(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
  }

  private releaseLane(lane: Lane): void {
    lane.turn = undefined;
    lane.busy = false;
    this.wakeLaneWaiters();
  }

  private wakeLaneWaiters(): void {
    for (const wake of [...this.laneWaiters]) wake();
  }

  /** The lane a page belongs to (for its pointer position and current turn). */
  private laneOf(page: Page): Lane {
    const lane = this.laneByPage.get(page);
    if (!lane) throw new WebChatError("Gemini Web: internal error (no tab state).");
    return lane;
  }

  /**
   * A gemini.google.com page to read from (chat list, history, limits). Reads
   * do not need a tab of their own; any Gemini tab of this Chrome serves.
   */
  private async ensurePage(): Promise<{ page: Page }> {
    touchBrowserActivity(Date.now(), this.account);
    // A tab left elsewhere (on Google's sign-in, on about:blank) cannot call the app's RPCs.
    const onGemini = (p: Page) => !p.isClosed() && p.url().startsWith(GEMINI_ORIGIN);
    const mine = this.lanes.find((l) => onGemini(l.page));
    if (mine) return { page: mine.page };
    const acquired = await this.ensureBrowser();
    const any = acquired.browser.contexts()[0]?.pages().find(onGemini);
    if (any) return { page: any };
    const left = this.lanes.find((l) => !l.page.isClosed());
    if (left) return { page: left.page };
    return { page: (await this.openLane()).page };
  }

  // ---------- reply stream ----------

  private onRequest(lane: Lane, event: { requestId: string; request: { url: string; method: string } }): void {
    const { url, method } = event.request;
    // The downstream of the WebChannel session carries the reply.
    if (method !== "GET" || !url.startsWith("https://geminiweb-pa.clients6.google.com/v1/")) return;
    const { pathname, searchParams } = new URL(url);
    if ((pathname === "/v1/processSession" || pathname === "/v1/executeGraphqlStream") && searchParams.get("RID") === "rpc") {
      lane.downstreams.set(event.requestId, { stream: new GeminiReplyStream(), decoder: new TextDecoder() });
    }
  }

  private async onResponse(lane: Lane, event: { requestId: string }): Promise<void> {
    const downstream = lane.downstreams.get(event.requestId);
    if (!downstream) return;
    try {
      const { bufferedData } = await lane.cdp.send("Network.streamResourceContent", { requestId: event.requestId });
      if (bufferedData) this.feed(lane, downstream, Buffer.from(bufferedData, "base64"));
    } catch {
      // The response finished before streaming could start.
    }
  }

  private onData(lane: Lane, event: { requestId: string; data?: string }): void {
    const downstream = lane.downstreams.get(event.requestId);
    if (downstream && event.data) this.feed(lane, downstream, Buffer.from(event.data, "base64"));
  }

  private feed(lane: Lane, downstream: Downstream, bytes: Uint8Array): void {
    const frames = downstream.stream.push(downstream.decoder.decode(bytes, { stream: true }));
    const turn = lane.turn;
    if (!turn) {
      debugFrames(frames, false);
      return;
    }
    const fresh = frames.filter((f) => !(f.responseId && this.finishedResponses.has(f.responseId)));
    debugFrames(frames, Boolean(turn));
    if (fresh.length === 0) return;
    turn.started = true;
    turn.lastDataAt = Date.now();
    turn.frames.push(...fresh);
    turn.onFrames();
  }

  // ---------- page input ----------

  private async rect(page: Page, finder: string): Promise<{ x: number; y: number; w: number; h: number } | null> {
    return page.evaluate(`(() => { const el = ${finder}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  }

  /** Moves the pointer along a curve and clicks, as a hand on a mouse would. */
  private async click(cdp: CDPSession, page: Page, finder: string, what: string, opts?: { sideways?: boolean }): Promise<void> {
    let { x: tx, y: ty } = await this.moveTo(cdp, page, finder, what, opts);
    await sleep(60 + Math.random() * 110);
    // A page that is still settling can slide the target away under the pointer: aim again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.rect(page, finder);
      if (!r || r.w === 0 || (tx >= r.x && tx <= r.x + r.w && ty >= r.y && ty <= r.y + r.h)) break;
      ({ x: tx, y: ty } = await this.moveTo(cdp, page, finder, what, opts));
      await sleep(60 + Math.random() * 110);
    }
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tx, y: ty, button: "left", clickCount: 1 });
    await sleep(45 + Math.random() * 70);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tx, y: ty, button: "left", clickCount: 1 });
  }

  /** Moves the pointer onto an element along a curve and returns where it rests. */
  /**
   * `sideways` first moves straight across into a submenu, then along it, so
   * the pointer never leaves the open submenu's trigger for another item.
   */
  private async moveTo(cdp: CDPSession, page: Page, finder: string, what: string, opts?: { sideways?: boolean }): Promise<{ x: number; y: number }> {
    const r = await this.rect(page, finder);
    if (!r || r.w === 0) throw new WebChatError(`Gemini Web: ${what} is not on the page.`);
    const tx = r.x + r.w * (0.3 + Math.random() * 0.4);
    const ty = r.y + r.h * (0.3 + Math.random() * 0.4);
    const lane = this.laneOf(page);
    const from = lane.mouse;
    if (opts?.sideways) {
      const legs: Array<[number, number, number, number]> = [[from.x, from.y, tx, from.y], [tx, from.y, tx, ty]];
      for (const [x0, y0, x1, y1] of legs) {
        const steps = 8 + Math.floor(Math.random() * 5);
        for (let k = 1; k <= steps; k++) {
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * k) / steps, y: y0 + ((y1 - y0) * k) / steps });
          await sleep(10 + Math.random() * 12);
        }
      }
      lane.mouse = { x: tx, y: ty };
      return { x: tx, y: ty };
    }
    const cx = (from.x + tx) / 2 + (Math.random() - 0.5) * 120;
    const cy = (from.y + ty) / 2 + (Math.random() - 0.5) * 120;
    const steps = 16 + Math.floor(Math.random() * 12);
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const x = (1 - e) ** 2 * from.x + 2 * (1 - e) * e * cx + e * e * tx;
      const y = (1 - e) ** 2 * from.y + 2 * (1 - e) * e * cy + e * e * ty;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await sleep(8 + Math.random() * 14);
    }
    lane.mouse = { x: tx, y: ty };
    return { x: tx, y: ty };
  }

  private async waitFor(page: Page, finder: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await page.evaluate(`!!(${finder})`).catch(() => false)) return true;
      await sleep(150);
    }
    return false;
  }

  /**
   * Clicks send and makes sure the message left the composer: a click that
   * lands while the app is still busy with the inserted text is ignored.
   */
  private async send(cdp: CDPSession, page: Page, signal?: AbortSignal): Promise<void> {
    const sent = `(() => { const c = document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}'); return !c || !(c.innerText || '').trim() || !!(${FIND.stop}); })()`;
    // A long message (the agent's instructions) takes the page a while to send.
    const patience = 4_000 + Math.min(20_000, (await this.composerText(page)).length / 2);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0 && (await this.waitFor(page, sent, 1_000))) return;
      signal?.throwIfAborted();
      if (attempt < 2) await this.click(cdp, page, FIND.send, "the send button");
      else {
        await this.click(cdp, page, `document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}')`, "the prompt box");
        await page.keyboard.press("Enter");
      }
      if (await this.waitFor(page, sent, patience)) return;
      await this.dismissDialogs(page);
    }
    throw new WebChatError("Gemini Web did not take the message (it stayed in the prompt box).");
  }

  private async composerText(page: Page): Promise<string> {
    return page.evaluate((sel) => (document.querySelector(sel) as HTMLElement | null)?.innerText ?? "", SELECTORS.composer).catch(() => "");
  }

  /** Types into the prompt box, first clearing what a failed or cancelled send left there. */
  private async typePrompt(cdp: CDPSession, page: Page, text: string): Promise<void> {
    await this.click(cdp, page, `document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}')`, "the prompt box");
    await sleep(150);
    if ((await this.composerText(page)).trim()) {
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Backspace");
      if ((await this.composerText(page)).trim()) throw new WebChatError("Gemini Web: the prompt box could not be cleared.");
    }
    await cdp.send("Input.insertText", { text });
  }

  /** Clicks the control that stops a running reply or task, when the page shows one. */
  private async stopReply(page: Page, finder: string = FIND.stop): Promise<void> {
    await page.evaluate(`(() => { const b = ${finder}; b && b.click(); })()`).catch(() => {});
  }

  /**
   * Switches the composer to Task (Gemini's agent for multi-step tasks). Its
   * first use asks the person to accept how tasks work on their behalf; the
   * harness never accepts that for them.
   */
  private async useTaskMode(cdp: CDPSession, page: Page): Promise<void> {
    const task = `[...document.querySelectorAll('button')].find(b => /^(task|задача)$/i.test((b.innerText || '').trim()) && b.offsetWidth > 0)`;
    if (!(await this.waitFor(page, task, 3_000))) throw new WebChatError("Gemini Web: Task mode is not available on this account.");
    if (!(await page.evaluate(`(${task}).getAttribute('aria-pressed') === 'true'`).catch(() => false))) {
      await this.click(cdp, page, task, "Task");
      await sleep(1_000);
    }
    // The consent by its wording, and in another language as whatever modal dialog the switch opened.
    const consent = `([...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].find(d => d.offsetWidth > 0 && /hand off tasks|tasks tailored|on your behalf|от вашего имени/i.test(d.innerText || '')) || [...document.querySelectorAll('mat-dialog-container')].find(d => d.offsetWidth > 0))`;
    const needsSetup = async () => (await this.waitFor(page, consent, 1_500)) || /\/login/.test(new URL(page.url()).pathname);
    if (await needsSetup()) {
      await page.evaluate(`(() => { const d = ${consent}; const b = d && [...d.querySelectorAll('button')].find(x => /^(no,? thanks|cancel|not now|нет(?![а-яё])|отмена|не сейчас)/i.test((x.innerText || '').trim())); b && b.click(); })()`).catch(() => {});
      if (/\/login/.test(new URL(page.url()).pathname)) await page.goto(`${GEMINI_ORIGIN}/app`).catch(() => {});
      throw new WebChatError(
        "Gemini Tasks needs a one-time consent: tasks use the account's connected apps, Personal Intelligence and signed-in sites, and may share details with third parties. " +
          "Open the harness Chrome (chatrig login gemini), switch the composer to Task and accept there if you want this (or close whatever other dialog is open there); the harness does not accept it for you.",
      );
    }
  }

  /** Makes the new chat a temporary one: Gemini keeps it out of the history (and Gemini Apps Activity). */
  private async useTemporaryChat(cdp: CDPSession, page: Page): Promise<void> {
    const on = `[...document.querySelectorAll('button')].find(b => /turn off temporary chat|выключить временный/i.test(b.getAttribute('aria-label') || ''))`;
    if (await page.evaluate(`!!(${on})`).catch(() => false)) return;
    const toggle = `[...document.querySelectorAll('button')].find(b => /turn on temporary chat|включить временный/i.test(b.getAttribute('aria-label') || ''))`;
    if (!(await this.waitFor(page, toggle, 3_000))) return; // not offered (signed out): an ordinary chat
    await this.click(cdp, page, toggle, "Temporary chat");
    await this.waitFor(page, on, 3_000);
    await sleep(400);
  }

  /** Closes dialogs left open (an upsell, a notice) that would catch the next clicks. */
  private async dismissDialogs(page: Page): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const open = await page.evaluate(`(() => {
        const dialogs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(d => d.offsetWidth > 0);
        if (dialogs.length === 0) return false;
        const close = [...dialogs[dialogs.length - 1].querySelectorAll('button')].find(b => /^(not now|no thanks|close|dismiss|cancel|got it|не сейчас|закрыть|отмена|понятно|нет, спасибо)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
        if (close) close.click();
        return true;
      })()`).catch(() => false);
      if (!open) return;
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(400);
    }
  }

  /** Opens the chat (or a new one) unless the tab already shows it. */
  private async openChat(page: Page, chatId: string): Promise<void> {
    const target = geminiChatUrl(chatId);
    const current = page.url().split(/[?#]/)[0];
    if (current !== target || chatId.startsWith(NEW_CHAT_PREFIX)) {
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    const composer = `document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}')`;
    if (!(await this.waitFor(page, composer, 20_000))) {
      if (/accounts\.google\.com/.test(page.url())) {
        // Leave Google's sign-in page at once: its passkey prompt would bring the window on screen.
        await page.goto("about:blank").catch(() => {});
        throw new AuthRequiredError(signInMessage());
      }
      throw new WebChatError(`Gemini Web: the chat page did not load (${page.url()}).`);
    }
    // The model picker renders after the composer; wait for the app to settle.
    await this.waitFor(page, FIND.picker, 10_000);
    await sleep(500);
    await this.dismissDialogs(page);
    // Gemini leaves a chat that is gone for a new one: the message would go there without any of its context.
    if (chatId.startsWith("c_") && !page.url().includes(chatId.slice(2))) {
      // A signed-out tab is sent to a new chat as well.
      if ((await page.evaluate(GUEST_PAGE_JS).catch(() => false)) === true) {
        await this.signInExpired(page);
        throw new AuthRequiredError(signInMessage());
      }
      throw new WebChatError(`Gemini Web: chat ${chatId} could not be opened (the page went to ${page.url()}); it may have been deleted.`);
    }
  }

  /**
   * Gemini also answers without an account. An account that had one before and now gets that page has lost its
   * sign-in: records it, so the cached plan is not shown as current.
   */
  private async signInExpired(page: Page): Promise<boolean> {
    if (!readLimitsCache(this.account)?.fetchedAt) return false;
    const guest = (await page.evaluate(GUEST_PAGE_JS).catch(() => false)) === true;
    if (guest) markSignedOut(this.account);
    return guest;
  }

  private async currentModelLabel(page: Page): Promise<string | undefined> {
    return page.evaluate<string | undefined>(`(() => {
      const b = ${FIND.picker};
      if (!b) return;
      const label = b.getAttribute('aria-label') || '';
      return label.match(/(?:currently\\s+|^selected model:\\s*)(.+)$/i)?.[1].trim() || b.innerText.split('\\n')[0].trim();
    })()`).catch(() => undefined);
  }

  /** Picks the model in the composer's model picker when another one is selected. */
  private async selectModel(cdp: CDPSession, page: Page, modelId: string): Promise<void> {
    // Ids of other services (a session moved from Qwen) or display names fall back sensibly.
    const model = GEMINI_MODELS.find((m) => m.id === geminiModelId(modelId));
    if (!model) throw new WebChatError(`Unknown Gemini model "${modelId}". Available: ${GEMINI_MODELS.map((m) => m.id).join(", ")}.`);
    if (!(await this.waitFor(page, `(() => { const b = ${FIND.picker}; return b && b.getBoundingClientRect().width > 0; })()`, 8_000))) {
      // Auto is what a new chat starts with; only another model needs the picker.
      if (model.id === GEMINI_DEFAULT_MODEL) return;
      throw new WebChatError("Gemini Web: the model picker did not appear.");
    }
    const current = await this.currentModelLabel(page);
    if (current && showsModel(current, model.label)) return;
    await this.click(cdp, page, FIND.picker, "the model picker");
    const item = `[...document.querySelectorAll('[role="menuitemradio"]')].find(el => new RegExp(${JSON.stringify(modelPattern(model.label))}, 'i').test(el.innerText || ''))`;
    if (!(await this.waitFor(page, item, 4_000))) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new WebChatError(`Gemini Web: the model picker has no "${model.label}".`);
    }
    const disabled = await page.evaluate(`(${item}).getAttribute('aria-disabled') === 'true'`).catch(() => false);
    if (disabled) {
      await page.keyboard.press("Escape").catch(() => {});
      const signedIn = (await this.checkAuthStatus().catch(() => undefined))?.reason === undefined;
      throw new WebChatError(signedIn
        ? `${model.name} is not available on this Google account (it needs a Google AI plan). Use ${GEMINI_DEFAULT_MODEL}.`
        : `${model.name} needs a signed-in Google account: run \`chatrig login gemini\`, or use ${GEMINI_DEFAULT_MODEL}.`);
    }
    await this.click(cdp, page, item, `the ${model.label} model`);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (showsModel(await this.currentModelLabel(page), model.label)) return;
      if (await page.evaluate(`!!(${FIND.upsell})`).catch(() => false)) {
        await this.dismissDialogs(page);
        throw new WebChatError(`${model.name} is not included in this account's plan (Gemini offers an upgrade instead). Use another model, or ${GEMINI_DEFAULT_MODEL}, which picks one itself.`);
      }
    }
    await this.dismissDialogs(page);
    await page.keyboard.press("Escape").catch(() => {});
    throw new WebChatError(`Gemini Web: could not switch the model to ${model.name}.`);
  }

  /**
   * Sets the picker's thinking level: "disabled" is Low, "enabled" is High and
   * "auto" keeps the account's own setting, going back to it after another
   * turn changed it. Applied once per backend.
   */
  private async selectThinking(cdp: CDPSession, page: Page, thinking: TurnParams["thinking"]): Promise<void> {
    const wanted = thinking === "disabled" ? "Low" : thinking === "enabled" ? "High" : undefined;
    const level = wanted ?? this.ownThinkingLevel;
    if (!level || this.thinkingLevel === level) return;
    // A guest page has no model picker, and so no thinking level.
    if (!(await page.evaluate(`!!(${FIND.picker})`).catch(() => false))) return;
    await this.click(cdp, page, FIND.picker, "the model picker");
    const item = `[...document.querySelectorAll('[role="menuitemradio"]')].find(el => new RegExp(${JSON.stringify(THINKING_LEVELS[level])}, 'i').test(el.innerText || '') && el.offsetWidth > 0)`;
    let found = await this.waitFor(page, item, 1_500);
    let nested = false;
    if (!found) {
      // Some accounts fold the levels under a "Thinking level" entry that opens on hover.
      const submenu = `[...document.querySelectorAll('[role="menuitem"]')].find(el => /thinking level|уровень/i.test(el.innerText || ''))`;
      if (await this.waitFor(page, submenu, 1_000)) {
        await this.moveTo(cdp, page, submenu, "the thinking level menu");
        found = await this.waitFor(page, item, 2_500);
        nested = found;
      }
    }
    if (found) {
      const state = await page.evaluate(`(() => { const el = ${item}; return { checked: el.getAttribute('aria-checked') === 'true', disabled: el.getAttribute('aria-disabled') === 'true' }; })()`) as { checked: boolean; disabled: boolean };
      if (!state.checked && !state.disabled) {
        if (wanted) this.ownThinkingLevel ??= await this.checkedThinkingLevel(page);
        await this.click(cdp, page, item, `thinking level ${level}`, { sideways: nested });
      }
    }
    // One try at going back: a model without levels would otherwise have the picker opened on every turn.
    if (!wanted) this.ownThinkingLevel = undefined;
    await sleep(300);
    if (await page.evaluate(`!!document.querySelector('[role="menuitemradio"]')`).catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
    }
    // An account or model without thinking levels keeps its own behavior.
    if (found || wanted) this.thinkingLevel = level;
  }

  /** The thinking level ticked in the open picker menu. */
  private async checkedThinkingLevel(page: Page): Promise<ThinkingLevel | undefined> {
    const ticked = await page.evaluate(`[...document.querySelectorAll('[role="menuitemradio"]')].filter(el => el.getAttribute('aria-checked') === 'true').map(el => (el.innerText || '').trim())`).catch(() => []);
    return (Object.keys(THINKING_LEVELS) as ThinkingLevel[]).find((l) => arrOf(ticked).some((t) => new RegExp(`^(?:${THINKING_LEVELS[l]})`, "i").test(String(t))));
  }

  // ---------- ChatBackend ----------

  async checkAuthStatus(): Promise<AuthStatus> {
    // While Google's sign-in is open (chatrig login gemini), do not open Gemini next to it.
    const acquired = await this.ensureBrowser();
    const pages = acquired.browser.contexts()[0]?.pages().filter((p) => !p.isClosed()) ?? [];
    if (!pages.some((p) => p.url().startsWith(GEMINI_ORIGIN)) && pages.some((p) => /accounts\.google\.com/.test(p.url()))) {
      return { authenticated: false, reason: signInMessage() };
    }
    const { page } = await this.ensurePage();
    if (/accounts\.google\.com/.test(page.url())) return { authenticated: false, reason: signInMessage(), signedOut: true };
    await this.signInExpired(page);
    const state = await page.evaluate((account) => ({
      signedIn: Boolean(document.querySelector(account)),
      composer: Boolean(document.querySelector('rich-textarea, [role="textbox"]')),
    }), ACCOUNT_LINK);
    if (state.signedIn) return { authenticated: true };
    if (state.composer) {
      return { authenticated: true, reason: "Not signed in: Gemini answers without an account, with fewer models and lower limits. Run `chatrig login gemini` to sign in." };
    }
    // Neither an account nor a composer: the page may still be loading, unless it offers Google's sign-in.
    const signedOut = (await page.evaluate(GUEST_PAGE_JS).catch(() => false)) === true;
    return { authenticated: false, reason: signInMessage(), ...(signedOut ? { signedOut } : {}) };
  }

  /** Opens the harness Chrome with a window on Google's sign-in page. */
  async openLoginWindow(): Promise<{ url: string }> {
    const url = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(`${GEMINI_ORIGIN}/app`)}`;
    const acquired = await this.ensureBrowser({ visible: true, initialUrl: url });
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const page = context.pages().find((p) => !p.isClosed()) ?? await context.newPage();
    // A tab used for turns has a virtual authenticator; signing in by hand uses the real one.
    const lane = this.laneByPage.get(page);
    if (lane) await lane.cdp.send("WebAuthn.disable").catch(() => {});
    if (!/accounts\.google\.com/.test(page.url())) await page.goto(url).catch(() => {});
    // A Chrome the harness started earlier is minimized: bring its window back.
    await this.setWindowState(acquired, "normal").catch(() => {});
    await page.bringToFront().catch(() => {});
    return { url };
  }

  /**
   * Signs in to Google with the person's own email, password and (when asked)
   * authenticator code, typed into the sign-in page like a person would. A
   * passkey prompt is skipped for the password; a captcha or any step this
   * does not know stops it, for the person to finish in the window.
   */
  /** `code` may be a function, read only when Google asks, so an authenticator code is still fresh then. */
  async signInWithPassword(creds: { email: string; password: string; code?: string | (() => string | undefined) }): Promise<void> {
    // English sign-in pages: their buttons are found by wording.
    const url = `https://accounts.google.com/ServiceLogin${ENGLISH}&continue=${encodeURIComponent(`${GEMINI_ORIGIN}/app`)}`;
    const acquired = await this.ensureBrowser({ initialUrl: url });
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const page = await this.newTab(acquired);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Google offers a passkey first. With no authenticator Chrome covers the page with its own
    // "No passkeys available" dialog, which no click on the page closes. A virtual authenticator
    // without credentials answers instead, and "Try another way" stays reachable.
    await cdp.send("WebAuthn.enable", { enableUI: false });
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });
    const lane: Lane = { page, cdp, busy: true, downstreams: new Map(), mouse: { x: 300, y: 300 } };
    this.laneByPage.set(page, lane);
    const typeInto = async (selector: string, value: string, what: string) => {
      const finder = `document.querySelector(${JSON.stringify(selector)})`;
      if (!(await this.waitFor(page, `(() => { const e = ${finder}; return e && e.offsetWidth > 0; })()`, 15_000))) throw new WebChatError(`Google sign-in: the ${what} field did not appear (${new URL(page.url()).pathname}).`);
      await this.click(cdp, page, finder, what);
      for (const ch of value) {
        await cdp.send("Input.insertText", { text: ch });
        await sleep(35 + Math.random() * 60);
      }
      await sleep(300);
      await page.keyboard.press("Enter");
      await sleep(4_000);
    };
    const clickText = async (pattern: RegExp, what: string) => {
      const finder = `[...document.querySelectorAll('button, [role=button], [role=link], li')].find(b => b.offsetWidth > 0 && ${pattern}.test((b.innerText || b.getAttribute('aria-label') || '').trim()))`;
      if (!(await this.waitFor(page, finder, 8_000))) return false;
      await this.click(cdp, page, finder, what);
      await sleep(3_500);
      return true;
    };
    const captcha = () => page.evaluate(`(document.querySelector('#captchaimg')?.offsetWidth || 0) > 0 || [...document.querySelectorAll('iframe[src*="recaptcha"]')].some(f => f.offsetWidth > 30)`).catch(() => false) as Promise<boolean>;
    const at = (re: RegExp) => re.test(new URL(page.url()).pathname);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      // A profile that is signed in goes straight on to Gemini.
      if (page.url().startsWith(GEMINI_ORIGIN)) return;
      await typeInto("#identifierId, input[type=email]", creds.email, "email");
      // Typed once: a refused one typed again and again could lock the account.
      let passwordTyped = false;
      let codeTyped = false;
      // Passkey, choice, password, choice, code: up to five pages, plus waits while one loads.
      for (let step = 0; step < 12 && !page.url().startsWith(GEMINI_ORIGIN); step++) {
        if (await captcha()) throw new WebChatError("Google asks for a captcha: finish the sign-in yourself with `chatrig login gemini`.");
        if (at(/challenge\/pk/)) {
          // A passkey prompt: use the password instead.
          if (!(await clickText(/^(try another way|другой способ)$/i, "Try another way"))) throw new WebChatError("Google sign-in: could not leave the passkey prompt.");
          continue;
        }
        if (at(/challenge\/selection/)) {
          if (await clickText(/^(enter your password|введите пароль)$/i, "Enter your password")) continue;
          if (await clickText(/google authenticator/i, "Authenticator code")) continue;
          throw new WebChatError("Google sign-in asks for a verification method the harness does not use: finish it with `chatrig login gemini`.");
        }
        if (at(/challenge\/pwd/) && !passwordTyped) {
          passwordTyped = true;
          await typeInto('input[name="Passwd"]', creds.password, "password");
          continue;
        }
        if (at(/challenge\/totp/) && !codeTyped) {
          codeTyped = true;
          const code = typeof creds.code === "function" ? creds.code() : creds.code;
          if (!code) throw new WebChatError("Google asks for an authenticator code: run again with --code-file.");
          await typeInto('input[type="tel"], input[name="totpPin"], #totpPin', code, "code");
          continue;
        }
        await sleep(2_000);
      }
      if (!page.url().startsWith(GEMINI_ORIGIN)) {
        throw new WebChatError(`Google sign-in did not finish (${new URL(page.url()).pathname}): finish it with \`chatrig login gemini\`.`);
      }
    } finally {
      await cdp.detach().catch(() => {});
      this.laneByPage.delete(page);
      await page.close().catch(() => {});
    }
  }

  /**
   * Waits until a gemini.google.com tab shows a signed-in account (the sign-in
   * page continues there), then minimizes the window again. Opens no tabs.
   */
  async waitForSignIn(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(2000);
      const acquired = this.acquired;
      if (!acquired?.browser.isConnected()) continue;
      for (const page of acquired.browser.contexts()[0]?.pages() ?? []) {
        if (page.isClosed() || !page.url().startsWith(GEMINI_ORIGIN)) continue;
        const signedIn = await page.evaluate((account) => Boolean(document.querySelector(account)), ACCOUNT_LINK).catch(() => false);
        if (signedIn) {
          if (!showWindow()) await this.setWindowState(acquired, "minimized").catch(() => {});
          return true;
        }
      }
    }
    return false;
  }

  /** The models the account's plan offers (all of them until its plan is known). */
  async listModels(): Promise<ModelInfo[]> {
    return geminiModelInfos(readLimitsCache(this.account)?.limits.plan?.type);
  }

  async createChat(_modelId: string, chatType: ChatType = "t2t", projectId?: string): Promise<string> {
    if (!["t2t", "t2i", "image_edit"].includes(chatType)) throw new WebChatError(`Gemini Web: ${chatType} chats are not supported.`);
    // Gemini creates the conversation with its first message; a project's chat
    // starts on the notebook's page.
    const notebook = projectId?.replace(/^notebooks\//, "").trim();
    return `${NEW_CHAT_PREFIX}${randomUUID()}${notebook ? `${NOTEBOOK_MARK}${notebook}` : ""}`;
  }

  /** Gemini notebooks as the harness's projects: an instruction and chats grouped together. */
  readonly projectsApi: BackendProjects = {
    list: async (signal) => (await this.notebooks(signal)).map((n) => ({ id: n.id, name: n.name, icon: "", instruction: n.instruction })),
    get: async (id, signal) => {
      const n = parseNotebook(await this.rpc(RPC.readNotebook, [`notebooks/${id}`], signal));
      if (!n) throw new WebChatError(`Gemini notebook ${id} was not found.`);
      return { id: n.id, name: n.name, icon: "", instruction: n.instruction };
    },
    create: async ({ name, instruction }, signal) => {
      const res = arrOf(await this.rpc(RPC.createNotebook, notebookCreateRequest(name, instruction), signal));
      const ref = typeof res[0] === "string" ? res[0] : "";
      if (!ref.startsWith("notebooks/")) throw new WebChatError("Gemini Web did not create the notebook.");
      return ref.slice("notebooks/".length);
    },
    update: async (id, changes, signal) => {
      const current = await this.projectsApi.get(id, signal);
      await this.rpc(RPC.updateNotebook, notebookUpdateRequest(id, changes.name ?? current.name, changes.instruction ?? current.instruction), signal);
    },
    remove: async (id, signal) => {
      // Deletes the notebook with its chats, in Gemini and Gemini Notebook.
      await this.rpc(RPC.deleteNotebook, [`notebooks/${id}`], signal);
    },
    chats: async (id, page, signal) => {
      // All of them as the first page: the web app pages them by cursor.
      if (page > 1) return [];
      const chats: ChatSummary[] = [];
      let cursor: string | undefined;
      for (let p = 0; p < CHAT_LIST_PAGES; p++) {
        const result = parseChatList(await this.rpc(RPC.listChats, notebookChatsRequest(id, 50, cursor), signal));
        chats.push(...result.chats);
        cursor = result.next;
        if (!cursor) break;
      }
      return chats;
    },
  };

  private async notebooks(signal?: AbortSignal): Promise<GeminiNotebook[]> {
    return parseNotebookList(await this.rpc(RPC.listNotebooks, notebookListRequest(), signal));
  }

  async streamTurn(params: TurnParams, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    // Each turn works in a tab of its own, so parallel sessions and sub-agents
    // run side by side (up to MAX_LANES tabs per process).
    const lane = await this.acquireLane(signal);
    try {
      const result = await this.streamTurnOnce(lane, params, callbacks, signal);
      if (!result.aborted && result.chatId) {
        try {
          // A new chat replaces its provisional id; a tool's chat of its own (task, video) keeps the session's chat apart.
          result.usage = this.estimateUsage(result.chatId, params.content, result.answer, params.chatId.startsWith(NEW_CHAT_PREFIX) ? params.chatId : undefined);
          callbacks.onUsage?.(result.usage);
        } catch {
          // best effort
        }
      }
      if (!result.aborted) {
        // Gemini reports no token counts: the statistics count requests.
        const kind = params.webTool ?? params.chatType ?? "t2t";
        try {
          new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).record(params.model, kind, result.usage, Date.now(), this.account);
        } catch {
          // statistics are best effort
        }
      }
      return result;
    } finally {
      this.releaseLane(lane);
    }
  }

  /**
   * Gemini reports no token counts. The size of each chat is tracked in
   * characters (in the account's home, so it survives T3 Code restarting the
   * agent) and reported as an estimate of about four characters per token,
   * which drives context-usage display and automatic compaction.
   */
  private estimateUsage(chatId: string, sent: string, answer: string, previousChatId?: string): TurnUsage {
    const file = path.join(getHarnessPaths(this.account).accountHome, "gemini-chat-sizes.json");
    let sizes: Record<string, number> = {};
    try {
      sizes = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>;
    } catch {
      // first use
    }
    const before = sizes[chatId] ?? (previousChatId ? sizes[previousChatId] ?? 0 : 0);
    const total = before + sent.length + answer.length;
    sizes[chatId] = total;
    if (previousChatId && previousChatId !== chatId) delete sizes[previousChatId];
    const entries = Object.entries(sizes);
    if (entries.length > 500) sizes = Object.fromEntries(entries.slice(-400));
    try {
      fs.writeFileSync(file, JSON.stringify(sizes), { mode: 0o600 });
    } catch {
      // the estimate is best effort
    }
    return {
      input_tokens: Math.ceil((before + sent.length) / 4),
      output_tokens: Math.ceil(answer.length / 4),
      total_tokens: Math.ceil(total / 4),
    };
  }

  /** Local record of this machine's Gemini Web requests, for usage statistics. */
  readUsage(sinceMs = 0): UsageRecord[] {
    return new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).read(sinceMs)
      .filter((r) => (r.account ?? DEFAULT_ACCOUNT) === this.account);
  }

  private async streamTurnOnce(lane: Lane, params: TurnParams, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    signal?.throwIfAborted();
    if (params.chatType && !["t2t", "t2i", "image_edit"].includes(params.chatType)) {
      throw new WebChatError(`Gemini Web: ${params.chatType} is not supported.`);
    }
    const { page, cdp } = lane;
    let chatId = params.chatId;
    let shown = false;
    const relay: TurnCallbacks = {
      ...callbacks,
      onTextDelta: (delta) => {
        shown = true;
        callbacks.onTextDelta?.(delta);
      },
    };
    // Gemini Web sometimes stalls on a reply, which its own page recovers from
    // when the message is sent again; do that once.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.sendAndCollect(page, cdp, { ...params, chatId, retriedCanned: attempt > 1 }, relay, signal);
      } catch (err) {
        if (!(err instanceof GeminiStallError) || signal?.aborted) throw err;
        // A task acts on the account: the same message would start a second one.
        if (params.webTool === "task") {
          throw new WebChatError(`${err.message} The message was not sent again, because the task may already be running: check gemini.google.com.`);
        }
        // A stalled reply left running would make the next message look sent.
        await this.stopReply(page);
        // Part of the reply is already shown: a second one would follow it.
        if (shown || attempt >= 2) throw err;
        await sleep(1500);
        // A temporary chat cannot be opened again by its id: it would become a chat in the history.
        if (err.conversationId && !params.temporary) chatId = err.conversationId;
        callbacks.onNotice?.(err.canned
          ? "Gemini answered with a stock refusal; sending the message again."
          : "Gemini Web stopped sending the reply; sending the message again.");
      }
    }
  }

  private async sendAndCollect(
    page: Page,
    cdp: CDPSession,
    params: GeminiTurnParams,
    callbacks: TurnCallbacks,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    if (params.webTool === "task" && params.taskAnswer !== undefined) return this.answerTask(page, cdp, params, callbacks, signal);
    // Task mode is offered only on a new chat: a task runs in a chat of its own.
    await this.openChat(page, params.webTool === "task" ? `${NEW_CHAT_PREFIX}task` : params.chatId);
    if (await this.signInExpired(page) && !this.expiredSignInReported) {
      this.expiredSignInReported = true;
      callbacks.onNotice?.(`The Google sign-in of account "${this.account}" has expired: Gemini answers without an account, with fewer models and lower limits. Run \`chatrig login gemini --account ${this.account}\` to sign in again.`);
    }
    if (params.temporary && params.chatId.startsWith(NEW_CHAT_PREFIX)) await this.useTemporaryChat(cdp, page);
    await this.selectModel(cdp, page, params.model);
    await this.selectThinking(cdp, page, params.thinking);
    signal?.throwIfAborted();

    let wake: () => void = () => {};
    const turn: TurnState = {
      startedAt: Date.now(),
      lastDataAt: Date.now(),
      started: false,
      frames: [],
      onFrames: () => wake(),
    };

    const attachments = this.takeFiles(params);
    // Until the message is sent, a failure or a cancel leaves the files in the prompt box for the next one.
    const dropFiles = async (err: unknown): Promise<never> => {
      if (attachments.length) await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      throw err;
    };
    const imageTurn = params.chatType === "t2i" || params.chatType === "image_edit";
    const taskMode = params.webTool === "task";
    const tool = params.webTool && !taskMode ? WEB_TOOLS[params.webTool] : imageTurn ? IMAGE_TOOL : undefined;
    if (params.webTool && !taskMode && !tool) throw new WebChatError(`Unknown Gemini web tool "${params.webTool}".`);
    const content = imageTurn && params.imageSize && /^\d+:\d+$/.test(params.imageSize)
      ? `${params.content}\n\nAspect ratio: ${params.imageSize}.`
      : params.content;

    try {
      if (attachments.length) await this.attachFiles(cdp, page, attachments, signal);
      if (taskMode) await this.useTaskMode(cdp, page);
      // A tool left on from an earlier turn would change this one.
      await this.disableTools(cdp, page, tool);
      if (tool) await this.enableTool(cdp, page, tool);

      // Type the prompt: click into the composer, insert the text, click send.
      await this.typePrompt(cdp, page, content);
      if (!(await this.composerText(page)).trim()) {
        throw new WebChatError("Gemini Web: the prompt did not reach the composer.");
      }
      if (!(await this.waitFor(page, FIND.send, 5_000))) throw new WebChatError("Gemini Web: the send button did not appear.");
      await sleep(250 + Math.random() * 350);
      // What the page shows now is not this turn's: an error is read only from a reply added after it.
      turn.repliesBefore = Number(await page.evaluate(`document.querySelectorAll('model-response').length`).catch(() => Number.MAX_SAFE_INTEGER));
    } catch (err) {
      return dropFiles(err);
    }
    const stallMs = params.webTool && ["deep_research", "video", "music", "task"].includes(params.webTool) ? LONG_STALL_MS : STALL_MS;
    const lane = this.laneOf(page);
    lane.turn = turn;
    try {
      if (taskMode && /\/login/.test(new URL(page.url()).pathname)) {
        await page.goto(`${GEMINI_ORIGIN}/app`).catch(() => {});
        throw new WebChatError("Gemini Tasks asks for a separate sign-in or setup on this account. Open the harness Chrome (chatrig login gemini), switch the composer to Task and finish it there; the harness does not do that for you.");
      }
      try {
        signal?.throwIfAborted();
        await this.send(cdp, page, signal);
      } catch (err) {
        if (signal?.aborted) return await dropFiles(err);
        if (taskMode) {
          // Without its one-time setup, Tasks sends the page to a sign-in step instead.
          await sleep(2_000);
          await page.goto(`${GEMINI_ORIGIN}/app`).catch(() => {});
          throw new WebChatError("Gemini did not start the task: Tasks needs a one-time sign-in or consent on this account. Open the harness Chrome (chatrig login gemini), switch the composer to Task and finish it there; the harness does not do that for you.");
        }
        return await dropFiles(err);
      }
      // The wait for the reply starts now, however long attaching and sending took.
      if (!turn.started) turn.lastDataAt = Date.now();
      if (params.webTool === "video") {
        return await this.stopOnCancel(page, callbacks, signal, () => this.followVideo(page, turn, (fn) => { wake = fn; }, params, callbacks, signal));
      }
      const first = await this.collectReply(page, turn, params, callbacks, signal, (fn) => { wake = fn; }, stallMs);
      if (taskMode && !first.aborted) return await this.followTask(page, first, undefined, signal);
      if (params.webTool !== "deep_research" || first.aborted) return first;
      return await this.stopOnCancel(page, callbacks, signal, () => this.startResearch(page, cdp, params, callbacks, signal, first, turn.repliesBefore));
    } finally {
      lane.turn = undefined;
    }
  }

  /**
   * Waits for work Gemini goes on with by itself (research, video). A cancel presses the page's stop control for it
   * when there is one, so that it does not run on; the notice says where to look in case it does.
   */
  private async stopOnCancel<T>(page: Page, callbacks: TurnCallbacks, signal: AbortSignal | undefined, follow: () => Promise<T>): Promise<T> {
    try {
      return await follow();
    } catch (err) {
      if (signal?.aborted) {
        await this.stopReply(page, TASK_STOP);
        await sleep(500);
        // Stopping may ask to be confirmed.
        await page.evaluate(`(() => { const b = [...document.querySelectorAll('mat-dialog-container button, [role="dialog"] button')].find(x => /^(stop|остановить)/i.test((x.innerText || '').trim())); b && b.click(); })()`).catch(() => {});
        callbacks.onNotice?.(`Cancelled here. If Gemini is still working on it, stop it in the chat: ${page.url()}`);
      }
      throw err;
    }
  }

  /**
   * The state of the task in the chat open in `page`, from its last reply: the
   * status line ("Working", "Waiting for your input", "Complete") and, when
   * the task waits, its question and the options it offers.
   */
  private async taskState(page: Page): Promise<TaskState> {
    return await page.evaluate(TASK_STATE_JS).catch(() => ({ responses: 0, status: "", ended: false, waiting: false, options: [], question: "", text: "" })) as TaskState;
  }

  /**
   * Follows a task until it ends or waits for the person: Gemini's agent keeps
   * working after its first reply and shows its progress in the page.
   * `answered` is the waiting state the person just answered.
   */
  private async followTask(page: Page, first: TurnResult, answered?: TaskState, signal?: AbortSignal): Promise<TurnResult> {
    const deadline = Date.now() + TASK_MS;
    const quietUntil = Date.now() + 30_000;
    let state = await this.taskState(page);
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        // Gemini's agent keeps acting on the account until it is stopped.
        await this.stopReply(page, TASK_STOP);
        signal.throwIfAborted();
      }
      // After an answer, only a later reply or another question counts.
      const moved = !answered || state.responses > answered.responses || state.question !== answered.question || !state.waiting;
      if (moved && (state.waiting || state.ended)) break;
      // A reply without a task status line after a while: Gemini answered without starting a task. A look at the
      // page that failed shows no reply at all, and is not that.
      if (!answered && !state.status && Date.now() > quietUntil && (state.responses > 0 || Date.now() > quietUntil + 60_000)) return first;
      if (page.isClosed()) throw new WebChatError(`Gemini Web: the tab was closed while the task ran; see ${geminiChatUrl(first.chatId)}.`);
      await sleep(2_500);
      state = await this.taskState(page);
    }
    // The question card's buttons are listed below as options.
    const text = cleanReplyText(state.text.split("\n").filter((l) => !state.options.includes(l.trim())).join("\n").trim()) || first.answer;
    const lines = [text];
    if (state.waiting) {
      lines.push(
        "",
        `Gemini's task is waiting for an answer${state.question ? `: ${state.question}` : "."}`,
        ...(state.options.length ? [`Options: ${state.options.join(" | ")}`] : []),
        `To answer, call gemini_web with tool "task", chat "${first.chatId}" and answer (one of the options, or text).`,
      );
    } else if (!state.ended) {
      lines.push("", `The task is still running (${state.status || "no status"}); see ${geminiChatUrl(first.chatId)}.`);
    }
    return { ...first, answer: lines.join("\n") };
  }

  /** Answers the question a waiting task asked: clicks the offered option, or sends the text. */
  private async answerTask(page: Page, cdp: CDPSession, params: GeminiTurnParams, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    const given = params.taskChatId?.trim() ?? "";
    // A link may name the Google account slot (/u/1/) and carry a query.
    const chatId = given.match(/\/app\/([A-Za-z0-9_]+)/)?.[1] ?? given.split(/[?#]/)[0]!;
    if (!chatId) throw new WebChatError("Answering a task needs the task's chat id.");
    await this.openChat(page, chatId.startsWith("c_") ? chatId : `c_${chatId}`);
    await this.waitFor(page, `document.querySelector('model-response remy-goal-status-footer')`, 20_000);
    await sleep(1_500);
    const before = await this.taskState(page);
    if (!before.waiting) {
      throw new WebChatError(`The task in ${chatId} is not waiting for an answer (${before.status || "no status"}).`);
    }
    const answer = (params.taskAnswer ?? "").trim();
    const option = before.options.find((o) => o.toLowerCase() === answer.toLowerCase());
    signal?.throwIfAborted();
    if (option) {
      const button = `[...(document.querySelectorAll('model-response')[document.querySelectorAll('model-response').length - 1] || document).querySelectorAll('button')].find(b => (b.innerText || '').trim() === ${JSON.stringify(option)} && b.offsetWidth > 0)`;
      await this.click(cdp, page, button, option);
    } else {
      if (!answer) throw new WebChatError(`Answer with one of: ${before.options.join(", ")}.`);
      await this.typePrompt(cdp, page, answer);
      if (!(await this.waitFor(page, FIND.send, 5_000))) throw new WebChatError("Gemini Web: the send button did not appear.");
      await this.send(cdp, page, signal);
    }
    callbacks.onNotice?.(`Answered the task: ${option ?? answer.slice(0, 80)}`);
    const base: TurnResult = { chatId: before.chatId || (chatId.startsWith("c_") ? chatId : `c_${chatId}`), thought: "", answer: "" };
    return this.followTask(page, base, before, signal);
  }

  /**
   * Waits for the first frames of a reply that keeps working in the background
   * (Deep Research, video): its ids and the acknowledgement text. With `whole`,
   * waits for the text to be complete (or to stop growing).
   */
  private async waitForAck(
    turn: TurnState,
    setWake: (fn: () => void) => void,
    chatId: string,
    signal?: AbortSignal,
    whole = false,
  ): Promise<{ chatId: string; responseId: string; ack: string; raw: string; media: boolean }> {
    let responseId: string | undefined;
    let ack = "";
    let raw = "";
    let media = false;
    let done = false;
    const deadline = Date.now() + 90_000;
    const enough = () => Boolean(responseId) && (whole ? done || (ack !== "" && Date.now() - turn.lastDataAt > 5_000) : ack !== "");
    while (Date.now() < deadline && !enough()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500);
        setWake(() => { clearTimeout(timer); resolve(); });
      });
      for (const frame of turn.frames.splice(0)) {
        chatId = frame.conversationId ?? chatId;
        responseId = frame.responseId ?? responseId;
        if (frame.text) {
          raw = frame.text;
          ack = cleanReplyText(frame.text);
        }
        if (frame.media?.length) media = true;
        if (frame.done) done = true;
      }
      signal?.throwIfAborted();
    }
    if (!responseId) throw new GeminiStallError("Gemini Web did not start the reply.", chatId.startsWith("c_") ? chatId : undefined);
    this.finishedResponses.add(responseId);
    return { chatId, responseId, ack, raw, media };
  }

  /** Reads the chat every `everyMs` until `ready` gives a result or time runs out. */
  private async followTurn<T>(
    chatId: string,
    limitMs: number,
    everyMs: number,
    ready: (payload: unknown) => T | undefined,
    progress: (payload: unknown) => string | undefined,
    callbacks: TurnCallbacks,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const deadline = Date.now() + limitMs;
    let lastNotice = Date.now();
    while (Date.now() < deadline) {
      await pause(everyMs, signal);
      signal?.throwIfAborted();
      touchBrowserActivity(Date.now(), this.account);
      const payload = await this.rpc(RPC.readChat, chatReadRequest(chatId, 3), signal).catch(() => undefined);
      if (payload === undefined) continue;
      const result = ready(payload);
      if (result !== undefined) return result;
      if (Date.now() - lastNotice > 3 * 60_000) {
        lastNotice = Date.now();
        const note = progress(payload);
        if (note) callbacks.onNotice?.(note);
      }
    }
    return undefined;
  }

  /**
   * Deep Research first replies with a plan and waits for "Start research".
   * This starts it, then follows the research through the chat (it runs in
   * the background for up to an hour) and returns the report.
   */
  private async startResearch(
    page: Page,
    cdp: CDPSession,
    params: TurnParams,
    callbacks: TurnCallbacks,
    signal: AbortSignal | undefined,
    plan: TurnResult,
    repliesBefore?: number,
  ): Promise<TurnResult> {
    // Not the button of a plan from before this message, left unpressed in an earlier reply.
    const old = repliesBefore !== undefined && repliesBefore < Number.MAX_SAFE_INTEGER ? repliesBefore : 0;
    const start = `[...document.querySelectorAll('button')].filter(b => { if (!/start research|начать исследование/i.test(b.innerText || b.getAttribute('aria-label') || '')) return false; const reply = b.closest?.('model-response'); return !reply || [...document.querySelectorAll('model-response')].indexOf(reply) >= ${old}; }).pop()`;
    if (!(await this.waitFor(page, start, 15_000))) return plan;
    signal?.throwIfAborted();
    let wake: () => void = () => {};
    const turn: TurnState = { startedAt: Date.now(), lastDataAt: Date.now(), started: false, frames: [], onFrames: () => wake() };
    const lane = this.laneOf(page);
    lane.turn = turn;
    let started;
    try {
      await this.click(cdp, page, start, "Start research");
      started = await this.waitForAck(turn, (fn) => { wake = fn; }, plan.chatId, signal, true);
    } catch (err) {
      if (!(err instanceof GeminiStallError)) throw err;
      // Sending the request again would plan, and start, a second research.
      throw new WebChatError(`Gemini Web: Start research was pressed, but Gemini did not confirm it. The request was not sent again, so as not to start a second research: see ${geminiChatUrl(plan.chatId)}.`);
    } finally {
      lane.turn = undefined;
    }
    const { chatId, responseId, ack } = started;
    callbacks.onResponseCreated?.({ chatId, responseId });
    callbacks.onNotice?.("Deep Research started; it runs for several minutes (up to an hour). The report follows when it is ready.");
    const report = await this.followTurn(
      chatId, RESEARCH_MS, 30_000,
      (payload) => {
        const state = researchState(payload, responseId, ack);
        if (!state.report) return undefined;
        // The report cites its sources by number; list them after it.
        const seen = new Set<string>();
        const sources = state.sourceList.filter((s) => !seen.has(s.url) && seen.add(s.url));
        return sources.length
          ? `${state.report}\n\n## Sources\n${sources.map((s, i) => `${i + 1}. ${s.title ? `${s.title}: ` : ""}${s.url}`).join("\n")}`
          : state.report;
      },
      (payload) => `Deep Research is still running (${researchState(payload, responseId, ack).sources} sources so far).`,
      callbacks, signal,
    );
    if (!report) {
      return {
        chatId, responseId, thought: plan.thought,
        answer: `${ack}\n\nThe report was not ready within ${RESEARCH_MS / 60_000} minutes; it will appear in the chat: ${geminiChatUrl(chatId)}`,
      };
    }
    const text = cleanReplyText(report);
    callbacks.onTextDelta?.(plan.answer ? `\n\n${text}` : text);
    return { chatId, responseId, thought: plan.thought, answer: text };
  }

  /** Video generation acknowledges at once and finishes in the background; this waits for the video. */
  private async followVideo(
    page: Page,
    turn: TurnState,
    setWake: (fn: () => void) => void,
    params: TurnParams,
    callbacks: TurnCallbacks,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    const { chatId, responseId, ack, raw, media } = await this.waitForAck(turn, setWake, params.chatId, signal, true)
      .catch(async (err) => {
        // No reply at all: a used-up limit or the page's own error says why, and sending again would not help.
        if (err instanceof GeminiStallError) await this.throwPageError(page, turn);
        throw err;
      });
    callbacks.onResponseCreated?.({ chatId, responseId });
    const started = media || raw.includes("generated_video_content") || VIDEO_STARTED.test(ack);
    if (!started) {
      // A refusal or a used-up limit in words: no video will come.
      const refused = isCannedReply(ack) || VIDEO_REFUSED.test(ack);
      if (refused || !ack) {
        const limit = await this.limitError();
        if (limit) throw limit;
      }
      // A question back ("which style?") starts nothing either.
      if (refused || ack.endsWith("?")) {
        callbacks.onTextDelta?.(ack);
        return { chatId, responseId, thought: "", answer: ack };
      }
    }
    callbacks.onNotice?.("Gemini is generating the video; this takes a few minutes.");
    // Failure words the announcement already has ("I can't add speech") say nothing about the video itself.
    const failures = (text: string) =>
      [...text.matchAll(new RegExp(VIDEO_FAILED.source, "gi"))].map((m) => m[0].replace(/’/g, "'").replace(/\s+/g, " ").toLowerCase());
    const announced = new Set(failures(ack));
    const done = await this.followTurn(
      chatId, VIDEO_MS, 15_000,
      (payload) => {
        const state = turnMedia(payload, responseId);
        if (state.media.length) return state;
        // It may fail after it was announced: the text then says so in place of the video.
        return failures(cleanReplyText(state.text)).some((words) => !announced.has(words)) ? state : undefined;
      },
      () => "Gemini is still generating the video.",
      callbacks, signal,
    );
    if (!done) {
      return { chatId, responseId, thought: "", answer: `${ack}\n\nThe video was not ready within ${VIDEO_MS / 60_000} minutes; it will appear in the chat: ${geminiChatUrl(chatId)}` };
    }
    const text = stripVideoPlaceholders(cleanReplyText(done.text));
    callbacks.onTextDelta?.(text);
    return { chatId, responseId, thought: "", answer: text, media: done.media };
  }

  private async collectReply(
    page: Page,
    turn: TurnState,
    params: GeminiTurnParams,
    callbacks: TurnCallbacks,
    signal: AbortSignal | undefined,
    setWake: (fn: () => void) => void,
    stallMs = STALL_MS,
  ): Promise<TurnResult> {
    let conversationId: string | undefined;
    let responseId: string | undefined;
    let text = "";
    let thought = "";
    let model: string | undefined;
    let images: string[] = [];
    let media: string[] = [];
    let done = false;
    let announced = false;
    let lastTitle: string | undefined;
    // What has gone out through onTextDelta; it trails `text` while the end of the reply may still change.
    let shown = "";
    const show = (next: string) => {
      if (next.startsWith(shown)) {
        if (next.length > shown.length) callbacks.onTextDelta?.(next.slice(shown.length));
        shown = next;
      } else if (!shown.startsWith(next)) {
        shown = next; // Gemini rewrote earlier text: go on from the new one.
      }
    };

    const consume = () => {
      for (const frame of turn.frames.splice(0)) {
        conversationId = frame.conversationId ?? conversationId;
        responseId = frame.responseId ?? responseId;
        model = frame.model ?? model;
        if (!announced && conversationId && responseId) {
          announced = true;
          callbacks.onResponseCreated?.({ chatId: conversationId, responseId });
        }
        if (frame.thoughtTitle && frame.thoughtTitle !== lastTitle) {
          lastTitle = frame.thoughtTitle;
          const line = `${frame.thoughtTitle}\n`;
          thought += line;
          callbacks.onThoughtDelta?.(line);
        }
        if (frame.text !== undefined) {
          // Each frame repeats the whole reply; pass on what is new. A reply that may
          // still be a stock refusal waits, as the message is then sent again.
          text = cleanReplyText(frame.text);
          if (!couldBeCannedReply(text)) show(streamableReplyText(frame.text));
        }
        if (frame.images?.length) images = frame.images;
        if (frame.media?.length) media = frame.media;
        if (frame.done) done = true;
      }
    };

    const onAbort = () => setWake(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    const hardDeadline = Date.now() + 15 * 60_000;
    try {
      for (;;) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          setWake(() => { clearTimeout(timer); resolve(); });
        });
        consume();
        if (signal?.aborted) {
          await this.stopReply(page, params.webTool === "task" ? TASK_STOP : FIND.stop);
          show(text);
          return { chatId: conversationId ?? params.chatId, responseId, thought, answer: text, aborted: true };
        }
        if (done) break;
        if (page.isClosed()) {
          throw new WebChatError("Gemini Web: the tab was closed while the reply was running. The message was sent: look at the chat on gemini.google.com.");
        }
        const quiet = Date.now() - turn.lastDataAt;
        if (!turn.started && quiet > NO_START_MS) {
          await this.throwPageError(page, turn);
          throw new GeminiStallError(`Gemini Web did not start a reply within ${NO_START_MS / 1000}s. If it keeps happening, look at the page: run \`chatrig login gemini\`.`);
        }
        if (turn.started && quiet > 3_000 && (text || images.length || media.length)) {
          // No completion marker, but the page shows the reply as finished.
          // The stop button is known by name in English and Russian only: in another UI its absence says little.
          const unknownUi = quiet <= UNKNOWN_UI_QUIET_MS ? `|| !/^(en|ru)\\b/i.test(document.documentElement?.lang || 'en')` : "";
          const busy = await page.evaluate(`!!(${FIND.stop}) ${unknownUi}`).catch(() => true);
          if (!busy) break;
        }
        if (turn.started && quiet > stallMs) {
          throw new GeminiStallError(`Gemini Web stopped sending the reply (no data for ${stallMs / 1000}s).`, conversationId);
        }
        if (Date.now() > hardDeadline) {
          await this.stopReply(page, params.webTool === "task" ? TASK_STOP : FIND.stop);
          throw new WebChatError("Gemini Web reply took longer than 15 minutes.");
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Late frames of this reply (the chat title, the end of a stalled one) are not the next one's.
      if (responseId) this.finishedResponses.add(responseId);
    }
    if ((!text.trim() && !images.length && !media.length) || isCannedReply(text)) {
      const limit = await this.limitError();
      if (limit) throw limit;
    }
    // Not sent again: a task, or a reply Gemini turned into a refusal after part of it was shown.
    if (isCannedReply(text) && !params.retriedCanned && !shown && params.webTool !== "task") {
      // A stock refusal often goes away when the message is sent once more.
      throw new GeminiStallError("Gemini Web answered with a stock refusal.", conversationId, true);
    }
    if (isCannedReply(text)) {
      callbacks.onNotice?.(
        `Gemini answered with a stock refusal (${JSON.stringify(text.trim().slice(0, 80))}). ` +
          "It sometimes does this for automated-looking requests; sending again or starting a new chat usually helps.",
      );
    }
    show(text);
    this.lastModel = model ?? this.lastModel;
    const answer = images.length ? stripImagePlaceholders(text) : text;
    return {
      chatId: conversationId ?? params.chatId, responseId, thought, answer,
      ...(images.length ? { images } : {}),
      ...(media.length ? { media } : {}),
    };
  }

  /** Throws what tells why no reply started: a used-up limit, or the error the page shows in its place. */
  private async throwPageError(page: Page, turn: TurnState): Promise<void> {
    const limit = await this.limitError();
    if (limit) throw limit;
    // A refusal the page shows without a reply stream ("Gemini isn't available in your region yet. (1060)").
    const refusal = await page.evaluate(`[...document.querySelectorAll('model-response')].slice(${turn.repliesBefore}).at(-1)?.innerText ?? ''`).then(pageRefusal, () => undefined);
    if (refusal) throw new WebChatError(`Gemini Web: ${refusal}`);
  }

  // ---------- limits ----------

  /** The 5-hour and weekly usage windows (also cached for T3 Code's usage bars). */
  async getUsageLimits(signal?: AbortSignal): Promise<UsageLimits> {
    signal?.throwIfAborted();
    const { page } = await this.ensurePage();
    const res = await page.evaluate(async (url) => {
      const r = await fetch(url, { credentials: "include", headers: { "x-same-domain": "1" } });
      return { status: r.status, text: await r.text() };
    }, usageQueryPath());
    if (res.status !== 200) throw new WebChatError(`Gemini Web usage query failed: HTTP ${res.status}.`, { status: res.status });
    let json: unknown;
    try {
      json = JSON.parse(res.text.replace(/^\)\]\}'\s*/, ""));
    } catch {
      throw new WebChatError("Gemini Web usage query returned something other than JSON.");
    }
    const limits = parseGeminiUsage(json);
    if (limits.pools.length) {
      try {
        saveLimitsCache(limits, Date.now(), this.account);
      } catch {
        // the cache is best effort
      }
    }
    return limits;
  }

  /** After a reply without content, tells a used-up limit apart from a refusal. */
  private async limitError(): Promise<WebChatError | undefined> {
    const limits = await this.getUsageLimits().catch(() => undefined);
    const reason = limits && geminiLimitReached(limits);
    return reason ? new WebChatError(`${LIMIT_REACHED_PREFIX} ${reason}`) : undefined;
  }

  // ---------- chats (batchexecute) ----------

  /** Calls one of the web app's batchexecute RPCs from the Gemini tab. */
  private async rpc(rpcId: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const { page } = await this.ensurePage();
    if (!page.url().startsWith(GEMINI_ORIGIN)) throw new AuthRequiredError(signInMessage());
    const res = await page.evaluate(async ({ rpcId: id, body }) => {
      const w = (window as unknown as { WIZ_global_data?: Record<string, string> }).WIZ_global_data ?? {};
      if (!w.SNlM0e) return { status: 401, text: "" };
      const query = new URLSearchParams({
        rpcids: id,
        "source-path": location.pathname,
        bl: w.cfb2h ?? "",
        "f.sid": w.FdrFJe ?? "",
        hl: document.documentElement.lang || "en",
        _reqid: String(100000 + Math.floor(Math.random() * 900000)),
        rt: "c",
      });
      const form = new URLSearchParams({ "f.req": body, at: w.SNlM0e });
      const r = await fetch(`/_/BardChatUi/data/batchexecute?${query}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", "x-same-domain": "1" },
        body: form.toString(),
      });
      return { status: r.status, text: await r.text() };
    }, { rpcId, body: batchRequestBody(rpcId, payload) });
    if (res.status === 401) throw new AuthRequiredError(signInMessage());
    if (res.status !== 200) throw new WebChatError(`Gemini Web ${rpcId} failed: HTTP ${res.status}.`, { status: res.status });
    return parseBatchResponse(res.text, rpcId);
  }

  async listChats(opts?: { page?: number; signal?: AbortSignal }): Promise<ChatSummary[]> {
    const page = Math.max(1, Math.floor(opts?.page ?? 1));
    const pageSize = 30;
    let chats: ChatSummary[] = [];
    // Pages are reached through the cursors of the pages before them.
    for (let p = 1; p <= page; p++) {
      const cursor = p === 1 ? undefined : this.listCursors.get(p);
      if (p > 1 && !cursor) return [];
      if (p < page && this.listCursors.has(p + 1)) continue;
      const result = parseChatList(await this.rpc(RPC.listChats, chatListRequest(pageSize, cursor), opts?.signal));
      if (result.next) this.listCursors.set(p + 1, result.next);
      else this.listCursors.delete(p + 1);
      chats = result.chats;
    }
    for (const chat of chats) this.chatTitles.set(chat.id, chat.title);
    return chats;
  }

  async getChatHistory(chatId: string, opts?: ChatHistoryOptions): Promise<ChatHistory> {
    if (!chatId.startsWith("c_")) throw new WebChatError(`Not a Gemini chat id: ${chatId} (Gemini chat ids start with c_).`);
    const turns = Math.max(1, Math.min(50, opts?.turns ?? 10));
    const payload = await this.rpc(RPC.readChat, chatReadRequest(chatId, turns, opts?.olderCursor));
    if (!this.chatTitles.has(chatId)) await this.listChats().catch(() => []);
    const parsed = parseChatHistory(chatId, payload, this.chatTitles.get(chatId) ?? "");
    // Sessions continue with a harness model id, not the name Gemini shows.
    const history = {
      ...parsed,
      models: [...new Set(parsed.models.map(geminiModelId))],
      // Replies carry the web app's placeholders and citation marks; read them as the reply text.
      messages: parsed.messages.map((m) => (m.role === "assistant" ? { ...m, content: cleanReplyText(m.content) } : m)),
    };
    if (history.messages.length === 0 && !opts?.olderCursor) throw new WebChatError(`Gemini chat ${chatId} was not found.`);
    return history;
  }

  /** The chat list as it is now, page by page. */
  private async allChats(signal?: AbortSignal, until?: string): Promise<ChatSummary[]> {
    const all: ChatSummary[] = [];
    for (let page = 1; page <= CHAT_LIST_PAGES; page++) {
      const chats = await this.listChats({ page, signal });
      all.push(...chats);
      if (chats.length === 0 || chats.some((c) => c.id === until)) break;
    }
    return all;
  }

  /** Renames a chat, or pins or unpins it (keeping its title). */
  async updateChat(chatId: string, change: { title?: string; pinned?: boolean }, signal?: AbortSignal): Promise<void> {
    if (!chatId.startsWith("c_")) throw new WebChatError(`Not a Gemini chat id: ${chatId}.`);
    // Read the title again: pinning sends it back, and a cached one would undo a rename made in the web app.
    const title = change.title
      ?? (await this.allChats(signal, chatId)).find((c) => c.id === chatId)?.title
      ?? this.chatTitles.get(chatId);
    if (title === undefined) throw new WebChatError(`Gemini chat ${chatId} was not found in the chat list.`);
    await this.rpc(RPC.updateChat, chatUpdateRequest(chatId, title, change.pinned), signal);
    this.chatTitles.set(chatId, title);
  }

  /**
   * Creates (or reads) the public link of a chat, as "Share conversation" in
   * the chat's menu does. Anyone with the link can read the chat.
   */
  async shareChat(chatId: string, signal?: AbortSignal): Promise<string> {
    if (!chatId.startsWith("c_")) throw new WebChatError(`Not a Gemini chat id: ${chatId}.`);
    const lane = await this.acquireLane(signal);
    try {
      const { page, cdp } = lane;
      await this.openChat(page, chatId);
      signal?.throwIfAborted();
      await this.click(cdp, page, `[...document.querySelectorAll('button')].find(b => /conversation actions|действия с чатом/i.test(b.getAttribute('aria-label') || ''))`, "the chat menu");
      const share = `[...document.querySelectorAll('[role="menuitem"]')].find(el => /share conversation|поделиться/i.test(el.innerText || ''))`;
      if (!(await this.waitFor(page, share, 3_000))) throw new WebChatError("Gemini Web: this chat cannot be shared.");
      await this.click(cdp, page, share, "Share conversation");
      const link = `(() => { const d = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].find(x => /share\\.gemini\\.google\\/\\S+/.test(x.innerText || '')); return d ? d.innerText.match(/share\\.gemini\\.google\\/[A-Za-z0-9_-]+/)[0] : null; })()`;
      if (!(await this.waitFor(page, link, 10_000))) throw new WebChatError("Gemini Web did not create the public link.");
      const url = await page.evaluate(link) as string;
      await this.dismissDialogs(page);
      return `https://${url}`;
    } finally {
      this.releaseLane(lane);
    }
  }

  /** Deletes the public link of a chat (on the "Your public links" page). Returns false when it has none. */
  async unshareChat(chatId: string, signal?: AbortSignal): Promise<boolean> {
    // The sharing page names links by title only: read every title to know whether this one is unique.
    const chats = await this.allChats(signal);
    const title = chats.find((c) => c.id === chatId)?.title;
    if (!title) throw new WebChatError(`Gemini chat ${chatId} was not found in the chat list.`);
    const lane = await this.acquireLane(signal);
    try {
      const { page, cdp } = lane;
      await page.goto(`${GEMINI_ORIGIN}/sharing${ENGLISH}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      // A link's button reads "Delete public link: <title>", or its translation should the page keep the account's
      // language: it is told by the title after the colon and by words for deleting a link before it.
      const named = `[...document.querySelectorAll('button')].filter(b => { const m = (b.getAttribute('aria-label') || '').match(/^[^:：]*[:：]\\s*([\\s\\S]*)$/); return m && m[1].trim() === ${JSON.stringify(title.trim())}; })`;
      const buttons = `${named}.filter(b => /delete[^:：]*link|удал[^:：]*ссылк/i.test((b.getAttribute('aria-label') || '').split(/[:：]/)[0]))`;
      const button = `${buttons}[0]`;
      if (!(await this.waitFor(page, button, 8_000))) {
        if (await page.evaluate(`${named}.length > 0`)) {
          throw new WebChatError(`Gemini Web: the sharing page has a button for "${title}", but it could not tell whether it deletes the link. Nothing was deleted; delete it at ${GEMINI_ORIGIN}/sharing.`);
        }
        return false;
      }
      const links = Number(await page.evaluate(`${buttons}.length`));
      if (links > 1 || chats.some((c) => c.id !== chatId && c.title === title)) {
        throw new WebChatError(`Gemini Web: more than one chat or link is titled "${title}", so the link of ${chatId} cannot be told apart. Nothing was deleted; delete it at ${GEMINI_ORIGIN}/sharing.`);
      }
      signal?.throwIfAborted();
      await this.click(cdp, page, button, "Delete public link");
      const confirm = `[...document.querySelectorAll('mat-dialog-container button, [role="dialog"] button')].find(b => /^(delete|удалить)$/i.test((b.innerText || '').trim()))`;
      if (!(await this.waitFor(page, confirm, 4_000))) throw new WebChatError("Gemini Web did not ask to confirm deleting the link.");
      await this.click(cdp, page, confirm, "Delete");
      await sleep(1_500);
      return true;
    } finally {
      this.releaseLane(lane);
    }
  }

  /**
   * Reads, and with `on` sets, the account's Personal Intelligence switch
   * (answers that draw on Gmail, Photos and other Google data).
   */
  async personalIntelligence(on?: boolean): Promise<boolean> {
    const lane = await this.acquireLane();
    try {
      const { page, cdp } = lane;
      await this.openChat(page, `${NEW_CHAT_PREFIX}settings`);
      const more = `[...document.querySelectorAll('[role="menuitem"]')].find(el => /more tools|другие инструменты/i.test(el.innerText || ''))`;
      const toggle = `[...document.querySelectorAll('[role="switch"], [role="menuitemcheckbox"]')].find(el => /personal intelligence|персональный интеллект/i.test(el.innerText || el.getAttribute('aria-label') || ''))`;
      /** Opens the tools menu down to the switch. */
      const open = async () => {
        await this.click(cdp, page, FIND.tools, "the tools menu");
        if (!(await this.waitFor(page, toggle, 1_500)) && (await this.waitFor(page, more, 2_000))) {
          await this.moveTo(cdp, page, more, "More tools");
        }
        return this.waitFor(page, toggle, 3_000);
      };
      const escape = async () => {
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(150);
        await page.keyboard.press("Escape").catch(() => {});
      };
      if (!(await open())) {
        await page.keyboard.press("Escape").catch(() => {});
        throw new WebChatError("Gemini Web: this account has no Personal Intelligence switch.");
      }
      const state = () => page.evaluate(`(${toggle}).getAttribute('aria-checked') === 'true'`) as Promise<boolean>;
      let current = await state();
      if (on !== undefined && on !== current) {
        await this.click(cdp, page, toggle, "Personal Intelligence", { sideways: true });
        await sleep(800);
        let now = await state().catch(() => undefined);
        if (now === undefined) {
          // The menu closed, with the change made or to ask for a confirmation: look again.
          await this.dismissDialogs(page);
          if (await open()) now = await state().catch(() => undefined);
        }
        if (now !== on) {
          await escape();
          throw new WebChatError("Gemini Web did not switch Personal Intelligence (it may ask for a confirmation: switch it in the web app).");
        }
        current = now;
      }
      await escape();
      return current;
    } finally {
      this.releaseLane(lane);
    }
  }

  /** The media (video, music, image originals) of a chat's latest reply, with its text. */
  async chatMedia(chatId: string, signal?: AbortSignal): Promise<{ text: string; media: string[]; previews: string[] }> {
    if (!chatId.startsWith("c_")) throw new WebChatError(`Not a Gemini chat id: ${chatId}.`);
    const payload = await this.rpc(RPC.readChat, chatReadRequest(chatId, 6), signal);
    // The newest reply with media (later turns may be plain text about it).
    for (const turn of arrOf(arrOf(payload)[0])) {
      const responseId = arrOf(arrOf(turn)[0])[1];
      if (typeof responseId !== "string") continue;
      const state = turnMedia(payload, responseId);
      if (state.media.length || state.previews.length) {
        return { text: stripVideoPlaceholders(cleanReplyText(state.text)), media: state.media, previews: state.previews };
      }
    }
    return { text: "", media: [], previews: [] };
  }

  /**
   * Checks that the parts of the web app the harness drives are where it
   * expects them (they change with Gemini's web builds).
   */
  async checkUi(): Promise<Array<{ name: string; ok: boolean }>> {
    const lane = await this.acquireLane();
    try {
      const { page } = lane;
      await this.openChat(page, `${NEW_CHAT_PREFIX}doctor`);
      const checks: Array<[string, string]> = [
        ["prompt box", `document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}')`],
        ["model picker", FIND.picker],
        ["tools menu button", FIND.tools],
        ["temporary chat toggle", `[...document.querySelectorAll('button')].find(b => /temporary chat|временный/i.test(b.getAttribute('aria-label') || ''))`],
        ["account link (signed in)", `document.querySelector('${ACCOUNT_LINK}')`],
        ["batchexecute token", `(window.WIZ_global_data || {}).SNlM0e`],
      ];
      const out: Array<{ name: string; ok: boolean }> = [];
      for (const [name, finder] of checks) out.push({ name, ok: Boolean(await page.evaluate(`!!(${finder})`).catch(() => false)) });
      return out;
    } finally {
      this.releaseLane(lane);
    }
  }

  /** The text of the Scheduled page (routines Gemini runs for the account). */
  // ---------- connectors and daily brief ----------

  async listConnectors(signal?: AbortSignal): Promise<GeminiConnector[]> {
    return parseConnectors(await this.rpc(RPC.listConnectors, ["en", null, null, 2], signal));
  }

  /** The Daily brief page's text: today's brief, or what it needs before Gemini makes one. */
  async dailyBrief(): Promise<string> {
    const lane = await this.acquireLane();
    try {
      await lane.page.goto(`${GEMINI_ORIGIN}/daily-brief`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await sleep(5_000);
      // An account without the brief is sent to the chat page, whose greeting is not a brief.
      if (!lane.page.url().includes("daily-brief")) return "This Gemini account has no Daily brief page.";
      const text = await lane.page.evaluate(() => (document.querySelector("main")?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim());
      if (!text) return "The Daily brief page showed no text; open it in the web app.";
      if (/generate now/i.test(text) && /personalized overview|your day, summarized/i.test(text)) {
        return "No daily brief yet. Gemini makes one from Gmail, Calendar and chats once the Google Workspace connector is on (it needs 'Smart features in other Google products' in the Google account); start it in the web app under Daily brief.";
      }
      return text.length > 8_000 ? `${text.slice(0, 8_000)}\n[cut: ${text.length} characters in all]` : text;
    } finally {
      await lane.page.goto(`${GEMINI_ORIGIN}/app`, { waitUntil: "domcontentloaded" }).catch(() => {});
      this.releaseLane(lane);
    }
  }

  // ---------- scheduled tasks ----------

  async listSchedules(signal?: AbortSignal): Promise<GeminiSchedule[]> {
    return parseSchedules(await this.rpc(RPC.listSchedules, [], signal));
  }

  private async findSchedule(key: string, signal?: AbortSignal): Promise<GeminiSchedule> {
    const schedules = await this.listSchedules(signal);
    const named = schedules.filter((s) => s.name.toLowerCase() === key.toLowerCase());
    const byId = schedules.find((s) => s.id === key);
    if (!byId && named.length > 1) {
      throw new WebChatError(`${named.length} scheduled tasks are named "${key}"; name one by id: ${named.map((s) => s.id).join(", ")}.`);
    }
    const found = byId ?? named[0];
    if (!found) throw new WebChatError(`No scheduled task "${key}". Scheduled tasks: ${schedules.map((s) => s.name).join(", ") || "none"}.`);
    return found;
  }

  /** Pauses or resumes a scheduled task (by id or name). */
  async setScheduleActive(key: string, active: boolean, signal?: AbortSignal): Promise<GeminiSchedule> {
    const schedule = await this.findSchedule(key, signal);
    await this.rpc(RPC.updateSchedule, scheduleStatusRequest(schedule, active), signal);
    return { ...schedule, active };
  }

  /** Renames a scheduled task or changes its plan, hour or weekdays; returns it as Gemini now lists it. */
  async updateSchedule(key: string, change: ScheduleChange, signal?: AbortSignal): Promise<GeminiSchedule> {
    const schedule = await this.findSchedule(key, signal);
    await this.rpc(RPC.updateSchedule, scheduleUpdateRequest(schedule, change), signal);
    return (await this.listSchedules(signal)).find((s) => s.id === schedule.id) ?? schedule;
  }

  /** Runs a scheduled task now; its result is posted to the task's chat. */
  async runSchedule(key: string, signal?: AbortSignal): Promise<GeminiSchedule> {
    const schedule = await this.findSchedule(key, signal);
    if (!schedule.chatId) throw new WebChatError(`The scheduled task "${schedule.name}" has no chat to run in.`);
    await this.rpc(RPC.runSchedule, [schedule.chatId, null, null, 0], signal);
    return schedule;
  }

  async deleteSchedule(key: string, signal?: AbortSignal): Promise<GeminiSchedule> {
    const schedule = await this.findSchedule(key, signal);
    await this.rpc(RPC.deleteSchedule, [schedule.id], signal);
    return schedule;
  }

  // ---------- notebook sources ----------

  async notebookSources(notebookId: string, signal?: AbortSignal): Promise<GeminiNotebookSource[]> {
    return parseNotebookSources(await this.rpc(RPC.readNotebook, [`notebooks/${notebookId}`], signal));
  }

  /** Adds websites as sources of a notebook. */
  async addNotebookWebSources(notebookId: string, urls: string[], signal?: AbortSignal): Promise<void> {
    for (const url of urls) await this.rpc(RPC.addNotebookSource, notebookWebSourceRequest(notebookId, url), signal);
  }

  /** Adds text as a source of a notebook (the web app's "Copied text"). */
  async addNotebookTextSource(notebookId: string, title: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.rpc(RPC.addNotebookSource, notebookTextSourceRequest(notebookId, title, text), signal);
  }

  async removeNotebookSource(ref: string, signal?: AbortSignal): Promise<void> {
    await this.rpc(RPC.removeNotebookSource, [ref, [1, 3]], signal);
  }

  /**
   * Uploads local files as sources of a notebook with the notebook page's own
   * upload (the page sends the files and adds them), then waits until Gemini
   * lists them.
   */
  async addNotebookFileSources(notebookId: string, files: string[], signal?: AbortSignal): Promise<GeminiNotebookSource[]> {
    const before = new Set((await this.notebookSources(notebookId, signal)).map((s) => s.ref));
    const lane = await this.acquireLane(signal);
    const { page, cdp } = lane;
    try {
      await page.goto(`${GEMINI_ORIGIN}/notebook/${notebookId}${ENGLISH}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      // "Add sources" on an empty notebook, a chip such as "2 Sources" otherwise.
      const panel = `[...document.querySelectorAll('button, [role="button"]')].find(b => /^(add sources|\\d+ sources?|добавить источники|\\d+ источник(а|ов)?)$/i.test((b.getAttribute('aria-label') || b.innerText || '').replace(/\\s+/g, ' ').trim()) && b.offsetWidth > 0)`;
      if (!(await this.waitFor(page, panel, 20_000))) throw new WebChatError("Gemini Web: the notebook's sources button is not on the page.");
      await this.click(cdp, page, panel, "Sources");
      const upload = `[...document.querySelectorAll('.cdk-overlay-container button')].find(b => /^(upload files|загрузить файлы)/i.test(b.getAttribute('aria-label') || b.innerText || '') && b.offsetWidth > 0)`;
      if (!(await this.waitFor(page, upload, 10_000))) throw new WebChatError("Gemini Web: the notebook's Upload files button did not appear.");
      const chooser = page.waitForEvent("filechooser", { timeout: 15_000 });
      // A failed click leaves this to time out unawaited, which would end the process.
      chooser.catch(() => {});
      await this.click(cdp, page, upload, "Upload files");
      await (await chooser).setFiles(files);
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        await sleep(2_000);
        const added = (await this.notebookSources(notebookId, signal).catch(() => [])).filter((s) => !before.has(s.ref));
        if (added.length >= files.length && added.every((s) => s.ready)) return added;
      }
      return (await this.notebookSources(notebookId, signal)).filter((s) => !before.has(s.ref));
    } finally {
      await page.keyboard.press("Escape").catch(() => {});
      await page.goto(`${GEMINI_ORIGIN}/app`, { waitUntil: "domcontentloaded" }).catch(() => {});
      this.releaseLane(lane);
    }
  }

  // ---------- skills ----------

  /** The account's skills (Gemini's Agent Skills, which replaced Gems). */
  async listSkills(signal?: AbortSignal): Promise<GeminiSkill[]> {
    return parseSkills(await this.rpc(RPC.listSkills, [], signal));
  }

  /** Installs one of Google's ready-made skills (by slug or name, e.g. "Generate fresh ideas"). */
  /** Skills this process added, until the account's list catches up (a few seconds later). */
  private readonly addedSkills = new Map<string, { skill: GeminiSkill; at: number }>();

  async addSkill(slugOrName: string, signal?: AbortSignal): Promise<GeminiSkill | undefined> {
    const slug = skillSlug(slugOrName);
    if (!slug) return undefined;
    const mine = this.addedSkills.get(slug);
    // Later than that the list is right, also about a skill deleted in the web app since.
    const recent = mine && Date.now() - mine.at < 60_000 ? mine.skill : undefined;
    if (recent) {
      if (!recent.enabled) await this.setSkillEnabled(recent.id, true, signal);
      return { ...recent, enabled: true };
    }
    // Installed before (and maybe turned off): turn it on rather than add a second copy.
    const existing = (await this.listSkills(signal)).find((s) => s.name === slug);
    if (existing) {
      if (!existing.enabled) await this.setSkillEnabled(existing.id, true, signal);
      return { ...existing, enabled: true };
    }
    // The reply carries the installed skill; the list catches up a moment later.
    const added = parseSkills([await this.rpc(RPC.addSkill, [slug], signal)])[0];
    if (added) this.addedSkills.set(slug, { skill: added, at: Date.now() });
    return added ?? (await this.listSkills(signal)).find((s) => s.name === slug);
  }

  /** Turns a skill on or off ("Uninstall" in the web app keeps it listed, off). */
  async setSkillEnabled(id: string, enabled: boolean, signal?: AbortSignal): Promise<void> {
    await this.rpc(RPC.setSkill, ["", id, 2, enabled ? 1 : 0], signal);
    for (const [slug, { skill }] of this.addedSkills) if (skill.id === id) this.addedSkills.set(slug, { skill: { ...skill, enabled }, at: Date.now() });
  }

  async deleteSkill(id: string, signal?: AbortSignal): Promise<void> {
    await this.rpc(RPC.deleteSkill, [id], signal);
    for (const [slug, { skill }] of this.addedSkills) if (skill.id === id) this.addedSkills.delete(slug);
    // The list catches up a moment later.
    for (let i = 0; i < 8; i++) {
      if (!(await this.listSkills(signal).catch(() => [])).some((s) => s.id === id)) return;
      await sleep(1_000);
    }
  }

  /**
   * Creates a skill with the web app's skill editor (the app packs and uploads
   * the skill itself), and returns it once it is listed.
   */
  async createSkill(skill: { name: string; description: string; instructions: string }, signal?: AbortSignal): Promise<GeminiSkill> {
    // A skill of this name that is already there does not mean this one was saved.
    const before = new Map((await this.listSkills(signal)).map((s) => [s.id, s.skillMd]));
    const names = new Set([skill.name, skillSlug(skill.name)]);
    const lane = await this.acquireLane(signal);
    const { page, cdp } = lane;
    try {
      await page.goto(`${GEMINI_ORIGIN}/gems/create${ENGLISH}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const field = (label: string) => `document.querySelector('[aria-label="${label}"]')`;
      if (!(await this.waitFor(page, field("Skill name"), 20_000))) throw new WebChatError("Gemini Web: the skill editor did not open.");
      await sleep(800);
      for (const [label, text] of [["Skill name", skill.name], ["Skill description", skill.description], ["Skill instructions", skill.instructions]] as const) {
        await page.evaluate(`${field(label)}.scrollIntoView({ block: "center" })`);
        await this.click(cdp, page, field(label), label);
        await sleep(150);
        await cdp.send("Input.insertText", { text });
        await sleep(200);
      }
      const save = `[...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Save skill' && b.offsetWidth > 0)`;
      await page.evaluate(`(${save}) && (${save}).scrollIntoView({ block: "center" })`);
      await sleep(300);
      await this.click(cdp, page, save, "Create");
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        await sleep(1_500);
        const found = (await this.listSkills(signal).catch(() => [])).find((s) => names.has(s.name) && before.get(s.id) !== s.skillMd);
        if (found) return found;
      }
      const problem = await page.evaluate(`(() => { const e = document.querySelector('skill-editor [role="alert"], skill-editor .error, mat-error'); return e ? e.innerText.trim() : ""; })()`).catch(() => "");
      throw new WebChatError(`Gemini Web did not create the skill${problem ? `: ${problem}` : "."}`);
    } finally {
      await page.goto(`${GEMINI_ORIGIN}/app`, { waitUntil: "domcontentloaded" }).catch(() => {});
      this.releaseLane(lane);
    }
  }

  async deleteChat(chatId: string, signal?: AbortSignal): Promise<void> {
    // A chat that never got its first reply does not exist on Gemini.
    if (!chatId.startsWith("c_")) return;
    await this.rpc(RPC.deleteChat, [chatId], signal);
    await this.rpc(RPC.deleteChatActivity, [chatId, [1, null, 0, 1]], signal).catch(() => {});
    this.chatTitles.delete(chatId);
  }

  // ---------- files and images ----------

  /**
   * Keeps a file for the next turn that lists it: Gemini Web uploads files from
   * the composer, so the upload happens when the turn is sent.
   */
  async uploadFile(file: { name: string; mime: string; data: Buffer; signal?: AbortSignal }): Promise<UploadedFile> {
    const id = `gemini-file:${randomUUID()}`;
    this.pendingFiles.set(id, { name: file.name, mime: file.mime, data: file.data });
    return { id, url: id, name: file.name, fileType: file.mime, size: file.data.length };
  }

  private takeFiles(params: TurnParams): Array<{ name: string; mime: string; data: Buffer }> {
    const out: Array<{ name: string; mime: string; data: Buffer }> = [];
    for (const f of params.files ?? []) {
      const key = f.id && this.pendingFiles.has(f.id) ? f.id : f.url;
      const file = this.pendingFiles.get(key);
      if (!file) throw new WebChatError(`Gemini Web: the file ${f.name} was not prepared in this process; attach it again.`);
      out.push(file);
    }
    return out;
  }

  /**
   * Attaches files to the composer through the app's own hidden upload input
   * (what its upload menu fills from the file picker) and waits for the uploads.
   */
  private async attachFiles(cdp: CDPSession, page: Page, files: Array<{ name: string; mime: string; data: Buffer }>, signal?: AbortSignal): Promise<void> {
    const inputs = page.locator("images-files-uploader input[type=file], uploader input[type=file]");
    const present = `!!document.querySelector('images-files-uploader input[type=file], uploader input[type=file]')`;
    if (!(await this.waitFor(page, present, 2_000))) {
      // In an open chat the upload inputs appear with the upload menu.
      await this.click(cdp, page, FIND.tools, "the upload menu");
      const found = await this.waitFor(page, present, 4_000);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(300);
      if (!found) throw new WebChatError("Gemini Web: this account cannot upload files here (no upload input).");
    }
    const previews = `document.querySelectorAll('uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], .attachment-preview, img[src^="blob:"]').length`;
    const before = Number(await page.evaluate(previews).catch(() => 0));
    await inputs.first().setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: f.data })));
    // A one-time notice about uploads may ask for consent.
    await sleep(800);
    await page.evaluate(`(() => { const b = [...document.querySelectorAll('[role="dialog"] button, mat-dialog-container button')].find(x => /^(agree|i agree|got it|continue|accept|ok|принять|принимаю|согласен|согласна|понятно|продолжить|ок)$/i.test(x.innerText.trim())); b && b.click(); })()`).catch(() => {});
    // Wait for the previews, then for the uploads to finish (no progress shown).
    const shown = `${previews} >= ${before + files.length}`;
    if (!(await this.waitFor(page, shown, 20_000))) throw new WebChatError("Gemini Web: the attachment did not appear in the prompt box.");
    const busy = `!!document.querySelector('uploader-file-preview [role="progressbar"], uploader-file-preview mat-progress-spinner, .file-preview-container [role="progressbar"], [data-test-id="file-upload-progress"]')`;
    const deadline = Date.now() + 120_000;
    await sleep(500);
    while (Date.now() < deadline && !signal?.aborted && await page.evaluate(busy).catch(() => false)) await sleep(400);
    signal?.throwIfAborted();
    if (Date.now() >= deadline && await page.evaluate(busy).catch(() => false)) {
      throw new WebChatError("Gemini Web: the files were still uploading after two minutes; the message was not sent.");
    }
  }

  /** Turns off composer tools that are on, except `keep`. */
  private async disableTools(cdp: CDPSession, page: Page, keep?: ComposerTool): Promise<void> {
    const keepPattern = keep ? JSON.stringify(keep.chip.source) : "null";
    const other = `${TOOL_CHIPS}.find(b => { const k = ${keepPattern}; return !k || !new RegExp(k, 'i').test(b.getAttribute('aria-label') || ''); })`;
    for (let i = 0; i < 4 && await page.evaluate(`!!(${other})`).catch(() => false); i++) {
      await this.click(cdp, page, other, "a tool chip");
      await sleep(400);
    }
  }

  /** Turns on one of the composer's tools (Create image, Deep Research, ...). */
  private async enableTool(cdp: CDPSession, page: Page, tool: ComposerTool): Promise<void> {
    const menu = JSON.stringify(tool.menu.source);
    const chipPattern = JSON.stringify(tool.chip.source);
    const item = `[...document.querySelectorAll('[role="menuitemcheckbox"]')].find(el => new RegExp(${menu}, 'i').test(el.innerText || el.getAttribute('aria-label') || ''))`;
    const chip = `${TOOL_CHIPS}.find(b => new RegExp(${chipPattern}, 'i').test(b.getAttribute('aria-label') || ''))`;
    if (await page.evaluate(`!!(${chip})`).catch(() => false)) return;
    await this.click(cdp, page, FIND.tools, "the tools menu");
    let found = await this.waitFor(page, item, 3_000);
    if (!found) {
      // Less common tools sit under "More tools".
      const more = `[...document.querySelectorAll('[role="menuitem"]')].find(el => /more tools|другие инструменты/i.test(el.innerText || ''))`;
      if (await this.waitFor(page, more, 1_500)) {
        // The submenu opens when the pointer rests on it (a click closes it again).
        await this.moveTo(cdp, page, more, "More tools");
        found = await this.waitFor(page, item, 3_000);
      }
    }
    if (!found) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new WebChatError(`Gemini Web: the tool ${tool.menu.source} is not available on this account.`);
    }
    // The menu slides in: let it settle before aiming at the item.
    await sleep(350);
    await this.click(cdp, page, item, tool.menu.source, { sideways: true });
    await sleep(400);
    if (!(await page.evaluate(`!!(${chip})`).catch(() => false)) && await page.evaluate(`!!(${item})`).catch(() => false)) {
      await this.click(cdp, page, item, tool.menu.source);
      await sleep(400);
    }
    // Some tools (video) only run in a new chat and ask first.
    const newChat = `[...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(d => d.offsetWidth > 0 && /start a new chat|новый чат/i.test(d.innerText || '')).map(d => [...d.querySelectorAll('button')].find(b => /^(new chat|новый чат)$/i.test((b.innerText || '').trim()))).find(Boolean)`;
    if (await this.waitFor(page, newChat, 1_200)) {
      await this.click(cdp, page, newChat, "New chat");
      await sleep(1_500);
      await this.waitFor(page, `document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}')`, 10_000);
    }
    if (await page.evaluate(`!!document.querySelector('[role="menu"]')`).catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
    }
    // The chosen tool shows as a chip next to the prompt box.
    if (!(await this.waitFor(page, chip, 2_500))) {
      throw new WebChatError(`Gemini Web: could not switch on the tool ${tool.menu.source}.`);
    }
  }

  /** Downloads a generated image with the browser's cookies (the links need the account). */
  async downloadImage(url: string, signal?: AbortSignal): Promise<Buffer> {
    const acquired = await unlessAborted(this.ensureBrowser(), signal);
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    // The original size first; the link as given and its alr=yes form are the fallbacks.
    for (const candidate of new Set([originalImageUrl(url), url, `${url}${url.includes("?") ? "&" : "?"}alr=yes`])) {
      let target = candidate;
      // Audio and video links answer with the address of the file as text first.
      for (let hop = 0; hop < 3; hop++) {
        signal?.throwIfAborted();
        // A request that fails leaves the other addresses to try.
        const res = await unlessAborted(context.request.get(target, { timeout: 120_000, maxRedirects: 10 }).catch(() => undefined), signal);
        // A sign-in or error page is answered with 200 as well.
        if (!res?.ok() || /^text\/html/i.test(res.headers()["content-type"] ?? "")) break;
        const bytes = await unlessAborted(res.body().catch(() => undefined), signal);
        if (!bytes) break;
        const body = Buffer.from(bytes);
        const next = body.length < 4096 ? body.toString("utf8").trim() : "";
        if (/^https:\/\/[^\s]+$/.test(next)) {
          target = next;
          continue;
        }
        return body;
      }
    }
    throw new WebChatError(`Could not download the image ${url.slice(0, 80)}...`);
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
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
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

  async close(): Promise<void> {
    // Hand the tabs back: other processes may claim them; extra tabs are closed.
    const lanes = this.lanes.splice(0);
    for (const [i, lane] of lanes.entries()) {
      await lane.cdp.detach().catch(() => {});
      if (lane.page.isClosed()) continue;
      if (i === 0) await lane.page.evaluate(() => { window.name = ""; }).catch(() => {});
      else await lane.page.close().catch(() => {});
    }
    const acquired = this.acquired;
    this.acquired = null;
    await acquired?.close();
  }
}

/** GEMINI_DEBUG_FRAMES=<file>: appends a summary of every reply frame (local debugging only). */
function debugFrames(frames: GeminiReplyFrame[], inTurn: boolean): void {
  const file = process.env.GEMINI_DEBUG_FRAMES?.trim();
  if (!file || frames.length === 0) return;
  const lines = frames.map((f) => JSON.stringify({ t: Date.now(), inTurn, ...f, text: f.text?.slice(0, 120) }));
  fs.appendFileSync(file, `${lines.join("\n")}\n`);
}

/** Whether the picker's label ("Neon", "Neon High") names this model. */
function showsModel(label: string | undefined, model: string): boolean {
  return Boolean(label) && new RegExp(modelPattern(model), "i").test(label!);
}

function signInMessage(): string {
  return "Sign in to Google for Gemini Web: run `chatrig login gemini` and sign in in the Chrome window.";
}
