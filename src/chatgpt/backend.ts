import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
import { currentAccount, DEFAULT_ACCOUNT, getHarnessPaths, inService, isHeadlessMode, showsWindow } from "../config.js";
import { AuthRequiredError, replyFailed } from "../errors.js";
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
import { unlessAborted } from "../qwen/direct-client.js";
import { readLimitsCache, saveLimitsCache } from "../qwen/limits.js";
import { UsageLedger, type UsageRecord } from "../qwen/usage-ledger.js";
import { readCachedModelsSync, writeCachedModelsSync } from "../qwen/browser-backend.js";
import {
  apiErrorText,
  CHATGPT_CHAT_ID,
  customInstructionsPatch,
  parseApps,
  parseProjectFiles,
  scheduleIcs,
  scheduleLoses,
  scheduleOf,
  scheduleProblem,
  timingModeFor,
  type ChatGptApp,
  type ChatGptProjectFile,
  type TaskSchedule,
  conversationPath,
  turnFromEnd,
  chatgptChatId,
  chatgptProjectId,
  deepResearchState,
  latestImages,
  latestReply,
  parseChatGptHistory,
  parseChatList,
  parseCustomInstructions,
  parseMemories,
  parseProject,
  parseProjectList,
  parseTasks,
  type ChatGptCustomInstructions,
  type ChatGptMemory,
  type ChatGptTask,
} from "./api.js";
import { CHATGPT_USAGE_PATH, chatgptLimitReached, parseChatGptUsage } from "./limits.js";
import {
  CHATGPT_DEFAULT_MODEL,
  CHATGPT_MODELS,
  chatgptModel,
  chatgptModelId,
  chatgptModelInfos,
  expectedSlugs,
  parseChatGptModels,
  POWER_LEVELS,
  powerFor,
  type ChatGptModel,
  type PowerLevel,
} from "./models.js";
import { offeredTools, refusedTool, refusedToolNudge } from "./client-tools.js";
import { ChatGptReplyStream, resumeAt, streamableText, type ChatGptReply } from "./stream.js";

export { CHATGPT_DEFAULT_MODEL, CHATGPT_MODELS } from "./models.js";

export const CHATGPT_ORIGIN = "https://chatgpt.com";

/** Prefix of chat ids handed out before ChatGPT has created the conversation ("chatgpt-new-<uuid>[@<project>]"; no colon, which separates the account in chat refs). */
export const CHATGPT_NEW_CHAT_PREFIX = "chatgpt-new-";
const PROJECT_MARK = "@";

/** The web address of a chat (or of the page a new one starts on). */
export function chatgptChatUrl(chatId: string): string {
  if (chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX)) {
    const branch = parseBranchChatId(chatId);
    if (branch) return `${CHATGPT_ORIGIN}/c/${branch.chatId}`;
    const project = chatId.split(PROJECT_MARK)[1];
    return project ? `${CHATGPT_ORIGIN}/g/${project}/project` : `${CHATGPT_ORIGIN}/`;
  }
  return `${CHATGPT_ORIGIN}/c/${chatgptChatId(chatId)}`;
}

/** Separates the parts of a branch's provisional id ("chatgpt-new-<uuid>~<chat>~<message>"). */
const BRANCH_MARK = "~";

/** The provisional id of a branch of a chat from one of its messages; the branch's first turn makes it a chat. */
export function branchChatId(chatId: string, messageId: string): string {
  return `${CHATGPT_NEW_CHAT_PREFIX}${randomUUID()}${BRANCH_MARK}${chatgptChatId(chatId)}${BRANCH_MARK}${messageId}`;
}

/** The source chat and message of a branch's provisional id. */
export function parseBranchChatId(chatId: string): { chatId: string; messageId: string } | undefined {
  if (!chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX)) return undefined;
  const [, source, messageId] = chatId.split(BRANCH_MARK);
  return source && messageId ? { chatId: source, messageId } : undefined;
}

/** Whether a chat id is a real ChatGPT conversation (not a provisional one). */
export function isChatGptChat(chatId: string): boolean {
  return CHATGPT_CHAT_ID.test(chatgptChatId(chatId));
}

/** The first element of a list that is on screen (the page keeps hidden copies of the composer) and matches `test`. */
const visible = (list: string, test = "true") =>
  `[...${list}].find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (${test}); })`;

const COMPOSER = visible(`document.querySelectorAll('[contenteditable="true"][data-composer-markdown], #prompt-textarea[contenteditable="true"], form [contenteditable="true"][role="textbox"]')`);

/** In-page finders, by attribute or visible label (the UI language follows the account). */
const FIND = {
  composer: COMPOSER,
  send: `(${visible(`document.querySelectorAll('button[data-testid="send-button"]')`, "!el.disabled")} || ${visible(`document.querySelectorAll('button')`, `!el.disabled && /^(send|send prompt|send message|отправить)/i.test(el.getAttribute('aria-label') || '')`)})`,
  stop: `(${visible(`document.querySelectorAll('button[data-testid="stop-button"]')`)} || ${visible(`document.querySelectorAll('button')`, `/^(stop|stop streaming|stop generating|остановить)/i.test(el.getAttribute('aria-label') || '')`)})`,
  picker: visible(`document.querySelectorAll('button')`, `/select chatgpt model|model selector|выбрать модель/i.test(el.getAttribute('aria-label') || '') || el.getAttribute('data-composer-navigation-target') === 'reasoning'`),
  // Accounts without a model picker (Free) get a "Think" toggle in its place.
  think: visible(`document.querySelectorAll('button[aria-pressed]')`, `/^(think|think longer|думать|подумать)$/i.test((el.innerText || '').trim())`),
  tools: visible(`document.querySelectorAll('button')`, `/^(add files and more|add files|добавить файлы)/i.test(el.getAttribute('aria-label') || '')`),
  signedIn: `!!document.querySelector('[aria-label="Open profile menu"], [data-testid="accounts-profile-button"], [aria-label="Открыть меню профиля"]')`,
  loginButton: visible(`document.querySelectorAll('button, a')`, `/^(log in|sign up for free|войти)$/i.test((el.innerText || '').trim())`),
  // Only the composer's own form: an earlier message or a chat's title may say the same words.
  bigPaste: visible(`(${COMPOSER})?.closest('form')?.querySelectorAll('button[aria-label]') ?? []`, `/pasted text|вставленн/i.test(el.getAttribute('aria-label') || '')`),
} as const;

/** The composer tools chatgpt_web and image turns switch on: the menu item and the hint the composer shows. */
interface ComposerTool {
  /** The tools menu item's label (its first line). */
  label: RegExp;
  /** The tool's system hint ("search", or "plugin:<connector>" for a plugin); the composer's pill links to it. */
  hint: string;
  /** The label to search for among the menu's plugins when it is not listed. */
  search?: string;
  /** The composer's slash command that turns it on ("/study"), for tools the menu does not list. */
  slash?: string;
}

const IMAGE_TOOL: ComposerTool = { label: /^(create image|создать изображение)/i, hint: "picture_v2", search: "image" };

/** chatgpt_web's tools. */
export const CHATGPT_WEB_TOOLS: Record<string, ComposerTool> = {
  search: { label: /^(web search|search the web|поиск в интернете)/i, hint: "search", search: "search" },
  deep_research: { label: /^(deep research|глубокое исследование)/i, hint: "plugin:connector_openai_deep_research", search: "deep research" },
  study: { label: /^(study|учеба|учёба)/i, hint: "tatertot", slash: "study" },
  documents: { label: /^(documents|документы)/i, hint: "plugin:connector_openai_documents", search: "documents" },
  spreadsheets: { label: /^(spreadsheets|таблицы)/i, hint: "plugin:connector_openai_spreadsheets", search: "spreadsheets" },
  presentations: { label: /^(presentations|презентации)/i, hint: "plugin:connector_openai_presentations", search: "presentations" },
  pdf: { label: /^pdf$/i, hint: "plugin:connector_openai_pdf", search: "pdf" },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A picker must stay this long to count: a page without one shows it while the account loads. */
const CONTROL_SETTLE_MS = 1_500;

/** How the composer chooses the model: the model picker, or the "Think" toggle of an account without one. */
export async function modelControl(page: Pick<Page, "evaluate">, timeoutMs = 8_000, settleMs = CONTROL_SETTLE_MS): Promise<"picker" | "think" | undefined> {
  const deadline = Date.now() + timeoutMs;
  let pickerSince = 0;
  for (;;) {
    const seen = await page.evaluate(`(() => (${FIND.think}) ? "think" : (${FIND.picker}) ? "picker" : "")()`).catch(() => "") as string;
    if (seen === "think") return "think";
    pickerSince = seen === "picker" ? pickerSince || Date.now() : 0;
    if (pickerSince && Date.now() - pickerSince >= settleMs) return "picker";
    if (Date.now() >= deadline) return pickerSince ? "picker" : undefined;
    await sleep(100);
  }
}

/** No reply data for this long while the page still shows the reply as running. */
const STALL_MS = 120_000;
/** Deep research, image generation and documents work quietly for longer. */
const LONG_STALL_MS = 15 * 60_000;
/** No reply at all for this long after sending. */
const NO_START_MS = 45_000;
/** How long the page may take to send a message that has left the composer. */
const SENDING_MS = 120_000;
/** How long to follow a reply that continues after its stream (images, deep research). */
const FOLLOW_MS = 65 * 60_000;
/** How long to follow a Work turn. */
const WORK_MS = 30 * 60_000;
/** The composer turns a single paste of 10,000 characters or more into an attachment; smaller pastes stay text. */
const PASTE_CHUNK = 7_000;
/** Tabs a process may use at once (parallel sub-agents). */
const MAX_LANES = Math.max(1, Number(process.env.CHATGPT_MAX_TABS) || 3);
const LANE_NAME = /^chatgpt-lane:(\d+):/;

/** A turn's parameters inside the backend. */
type ChatGptTurnParams = TurnParams & { nudged?: boolean };

/** A turn's result inside the backend: ownTools when the turn was stopped because the model reached for ChatGPT's own tools. */
type ChatGptTurnResult = TurnResult & { ownTools?: string[] };

/** Sent when the model reached for its own web search or widgets in a turn that offers the client's tools (named from its <local_tools>). */
function clientToolsNudge(content: string): string {
  const names = offeredTools(content);
  return `Your own web search, widgets and code tools are off for anything the client's functions${names.length ? ` (${names.join(", ")})` : ""} in <local_tools> can do. ` +
    "If one of them can do what was asked, call it now with a raw <local_tool_call> block and stop to wait for its result. " +
    "Only for a request none of them can do at all, answer it yourself; your own web search is allowed for that.";
}

/** Sent when the model reached for ChatGPT's own tools in an agent turn. */
const NATIVE_TOOLS_NUDGE =
  "Your built-in tools (python, functions.*, the code sandbox) cannot reach the tools listed in <local_tools> or the user's workspace. " +
  "Call those tools only by writing raw <local_tool_call> blocks in your reply, as the instructions above show, and stop to wait for <local_tool_response>.";

function showWindow(): boolean {
  return showsWindow("chatgpt");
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
  return "Sign in to ChatGPT: run `chatrig login chatgpt` and sign in in the Chrome window.";
}

/** Splits text into pieces of at most `size` characters, at line ends where it can. */
export function pasteChunks(text: string, size = PASTE_CHUNK): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) cut = size;
    else cut += 1;
    // Never split a surrogate pair.
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/** A conversation request the page sent and its reply stream. */
interface TurnState {
  startedAt: number;
  lastDataAt: number;
  /** The /backend-api/f/conversation request of this turn. */
  requestId?: string;
  /** The JSON body the page sent (model, thinking effort, tool hints). */
  body?: Record<string, unknown>;
  status?: number;
  stream: ChatGptReplyStream;
  decoder: TextDecoder;
  /** Set once the reply stream is being read; its first bytes go in before later chunks. */
  streamReady?: Promise<void>;
  finished: boolean;
  failure?: string;
  onUpdate: () => void;
}

/**
 * A chatgpt.com tab that one turn at a time works in. Each process claims its
 * own tabs (window.name plus a lock file), so several ACP clients and the proxy
 * can use one account at once without typing into each other's tab.
 */
interface Lane {
  page: Page;
  cdp: CDPSession;
  pointer: HumanPointer;
  busy: boolean;
  turn?: TurnState;
  /** The temporary chat the tab shows, which has no address to open it by. */
  showing?: string;
}

/** The current account's access token, read from the page's own session endpoint. */
interface SessionToken {
  token: string;
  expiresAt: number;
}

/** Deletes one by one; a failure part way says what is gone already. */
async function deleteEach<T>(items: T[], name: (item: T) => string, remove: (item: T) => Promise<unknown>): Promise<void> {
  for (const [i, item] of items.entries()) {
    try {
      await remove(item);
    } catch (err) {
      // A cancellation (a DOMException) is passed on as it is; its message cannot be changed.
      if (i && err instanceof Error && !(err instanceof DOMException)) {
        err.message += ` Already removed: ${items.slice(0, i).map(name).join(", ")}. Not confirmed removed: ${items.slice(i).map(name).join(", ")}.`;
      }
      throw err;
    }
  }
}

/**
 * ChatGPT (chatgpt.com) through the harness's own Chrome profile.
 *
 * Turns go in the way a person sends them: the page's composer gets the prompt
 * as a paste (ChatGPT keeps pasted text literal; typed or inserted text is
 * taken as Markdown and escaped), and the send button is clicked with CDP
 * input, so the page builds the request with its own sentinel and Turnstile
 * tokens. The reply is read passively from the network
 * (Network.streamResourceContent). Reads (chat list, history, limits,
 * projects) call the web app's backend-api from the page with the session's
 * token, as the page does.
 */
export class ChatGptBackend implements ChatBackend {
  readonly kind = "browser" as const;
  readonly provider = "chatgpt" as const;
  readonly account: string;
  /** A turn from an earlier reply continues in a branch of the chat ("Branch in new chat"). */
  readonly canBranch = true;
  /** A "fork" sub-agent continues in a branch of the chat from its latest reply. */
  readonly canFork = true;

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
  private session?: SessionToken;
  /** Files handed to uploadFile, attached in the composer when their turn is sent. */
  private readonly pendingFiles = new Map<string, { name: string; mime: string; data: Buffer }>();
  /** Project chat cursors by project and page. */
  private readonly projectCursors = new Map<string, string>();

  constructor(opts?: { cdpUrl?: string; account?: string; headless?: boolean }) {
    this.cdpUrl = opts?.cdpUrl;
    this.headless = opts?.headless ?? (showWindow() ? false : isHeadlessMode());
    this.account = opts?.account ?? currentAccount();
  }

  chatUrl(chatId: string): string {
    return chatgptChatUrl(chatId);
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

  // ---------- browser and tabs ----------

  private async ensureBrowser(opts?: { visible?: boolean; initialUrl?: string }): Promise<AcquiredBrowser> {
    touchBrowserActivity(Date.now(), this.account);
    if (this.acquired?.browser.isConnected()) return this.acquired;
    // ChatGPT's own Chrome profile, whichever service the caller works in.
    this.connecting ??= inService("chatgpt", () => acquireBrowser({
      cdpUrl: this.cdpUrl,
      // A window is needed to sign in by hand; everything else works headless.
      headless: opts?.visible ? false : this.headless,
      initialUrl: opts?.initialUrl ?? `${CHATGPT_ORIGIN}/`,
      account: this.account,
    })).then(async (acquired) => {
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
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** A new tab, opened in the background (a foreground tab would bring a minimized window back on screen). */
  private async newTab(acquired: AcquiredBrowser): Promise<Page> {
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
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

  /** Runs `fn` while holding the account's tab-claim lock (shared by all processes). */
  private async withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
    const file = path.join(getHarnessPaths(this.account).accountHome, "chatgpt-tabs.lock");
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
          // gone already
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

  /** Claims a free chatgpt.com tab for this process, or opens a new one. */
  private async openLane(): Promise<Lane> {
    const acquired = await this.ensureBrowser();
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const name = `chatgpt-lane:${process.pid}:${++this.laneSeq}`;
    const page = await this.withClaimLock(async () => {
      for (const candidate of context.pages()) {
        if (candidate.isClosed() || !candidate.url().startsWith(CHATGPT_ORIGIN) || this.laneByPage.has(candidate)) continue;
        const current = await candidate.evaluate(() => window.name).catch(() => "");
        const owner = Number(current.match(LANE_NAME)?.[1] ?? 0);
        if (owner && (owner === process.pid || processAlive(owner))) continue;
        await candidate.evaluate((n) => { window.name = n; }, name);
        return candidate;
      }
      const fresh = await this.newTab(acquired);
      await fresh.goto(`${CHATGPT_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await fresh.evaluate((n) => { window.name = n; }, name);
      return fresh;
    });
    const cdp = await context.newCDPSession(page);
    // A minimized or headless window is unfocused; the composer takes input only while the page believes it has focus.
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Passkey prompts go to an empty virtual authenticator instead of the system sheet (which would show a window).
    await cdp.send("WebAuthn.enable", { enableUI: false }).catch(() => {});
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: false, automaticPresenceSimulation: false },
    }).catch(() => {});
    await cdp.send("Network.enable", { maxTotalBufferSize: 64_000_000, maxResourceBufferSize: 32_000_000, maxPostDataSize: 4_000_000 });
    const lane: Lane = { page, cdp, pointer: new HumanPointer(cdp, page), busy: false };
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

  /** A tab for one turn; waits for one when this process already uses MAX_LANES. */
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
      // Tabs still opening count, or turns that start together would open one each.
      if (this.lanes.length + this.openingLanes < MAX_LANES) {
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

  /**
   * A chatgpt.com page to read from (backend-api calls). A tab that is typing
   * a turn may navigate at any moment, so reads use an idle tab of this
   * process, another ChatGPT tab of this Chrome, or a tab of their own.
   */
  private async ensurePage(): Promise<Page> {
    touchBrowserActivity(Date.now(), this.account);
    const idle = this.lanes.find((l) => !l.busy && !l.page.isClosed() && l.page.url().startsWith(CHATGPT_ORIGIN));
    if (idle) return idle.page;
    const acquired = await this.ensureBrowser();
    const busy = new Set(this.lanes.filter((l) => l.busy).map((l) => l.page));
    const other = acquired.browser.contexts()[0]?.pages().find((p) => !p.isClosed() && !busy.has(p) && p.url().startsWith(CHATGPT_ORIGIN));
    if (other) return other;
    return (await this.openLane()).page;
  }

  /**
   * Evaluates in the page, again after a navigation that destroyed the
   * context (the page moved on while the call ran). A call that changes
   * something is not made again: it may have gone through.
   */
  private async evaluateStable<A, R>(page: Page, fn: (arg: A) => R | Promise<R>, arg: A, repeatable = true): Promise<R> {
    const evaluate = page.evaluate as unknown as (f: unknown, a: unknown) => Promise<R>;
    for (let attempt = 0; ; attempt++) {
      try {
        return await evaluate.call(page, fn, arg);
      } catch (err) {
        const transient = /execution context was destroyed|navigat|context.*(destroyed|closed)|frame was detached/i.test((err as Error).message);
        if (!transient) throw err;
        if (!repeatable) throw new WebChatError("ChatGPT: the page moved on while the change was being made. It may have gone through: check before doing it again.");
        if (attempt >= 3) throw err;
        await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
        await sleep(500);
      }
    }
  }

  // ---------- reply stream (network) ----------

  private isConversationPost(url: string, method: string): boolean {
    if (method !== "POST") return false;
    const p = url.split("?")[0];
    return p.endsWith("/backend-api/f/conversation") || p.endsWith("/backend-api/conversation");
  }

  private async onRequest(lane: Lane, event: { requestId: string; request: { url: string; method: string; postData?: string; hasPostData?: boolean } }): Promise<void> {
    const turn = lane.turn;
    if (!turn || turn.requestId || !this.isConversationPost(event.request.url, event.request.method)) return;
    turn.requestId = event.requestId;
    turn.lastDataAt = Date.now();
    let body = event.request.postData;
    if (!body && event.request.hasPostData) {
      body = (await lane.cdp.send("Network.getRequestPostData", { requestId: event.requestId }).catch(() => undefined))?.postData;
    }
    try {
      if (body) turn.body = JSON.parse(body) as Record<string, unknown>;
    } catch {
      // not JSON
    }
    turn.onUpdate();
  }

  private async onResponse(lane: Lane, event: { requestId: string; response: { status: number; mimeType?: string } }): Promise<void> {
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
        // The response finished before streaming could start; loadingFinished reads the body.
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

  /** A chunk may end inside a character; the turn's decoder keeps the rest for the next one. */
  private feedBytes(turn: TurnState, base64: string): void {
    this.feed(turn, turn.decoder.decode(Buffer.from(base64, "base64"), { stream: true }));
  }

  private feed(turn: TurnState, text: string): void {
    if (!text) return;
    debugStream(text);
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
      // Nothing streamed (a short reply that ended before streaming started): read the whole body.
      const res = await lane.cdp.send("Network.getResponseBody", { requestId }).catch(() => undefined);
      if (res) turn.stream.push(res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body);
    }
    turn.stream.end();
    turn.finished = true;
    // A body that stops in the middle of a message is a dropped reply, not a short one.
    if (turn.stream.cut() && !turn.stream.reply().error) turn.failure ??= "the reply stream ended before the reply was complete";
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

  // ---------- backend-api reads ----------

  /** The session's access token, from the page's own /api/auth/session (kept for a few minutes). */
  private async accessToken(page: Page): Promise<string> {
    if (this.session && this.session.expiresAt > Date.now()) return this.session.token;
    // Only 401, 403 or an answer without a token mean signed out; a server error or a page that could not answer
    // is an error of its own.
    const res = await this.evaluateStable(page, async () => {
      const r = await fetch("/api/auth/session", { credentials: "include" });
      if (!r.ok) return { status: r.status, token: "" };
      const j = await r.json().catch(() => ({})) as { accessToken?: string };
      return { status: r.status, token: j.accessToken ?? "" };
    }, undefined);
    if (!res.token) {
      if (![200, 401, 403].includes(res.status)) {
        throw new WebChatError(`ChatGPT did not answer the session check (HTTP ${res.status}).`, { status: res.status });
      }
      throw new AuthRequiredError(signInMessage());
    }
    this.session = { token: res.token, expiresAt: Date.now() + 5 * 60_000 };
    return res.token;
  }

  /** Calls a /backend-api endpoint from the ChatGPT page and returns its JSON. */
  async api<T = unknown>(method: "GET" | "POST" | "PATCH" | "DELETE", apiPath: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    return this.apiFrom<T>(await this.ensurePage(), method, apiPath, body);
  }

  /** `api` from a given ChatGPT page (the tab a turn or an upload holds, which other calls leave alone). */
  private async apiFrom<T = unknown>(page: Page, method: "GET" | "POST" | "PATCH" | "DELETE", apiPath: string, body?: unknown): Promise<T> {
    if (!page.url().startsWith(CHATGPT_ORIGIN)) await page.goto(`${CHATGPT_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken(page);
      const res = await this.evaluateStable(page, async ({ method: m, url, body: b, token: t }) => {
        const did = (document.cookie.match(/(?:^|;\s*)oai-did=([^;]+)/) || [])[1];
        const headers: Record<string, string> = { authorization: `Bearer ${t}` };
        if (did) headers["oai-device-id"] = decodeURIComponent(did);
        if (b !== undefined) headers["content-type"] = "application/json";
        const r = await fetch(url, { method: m, credentials: "include", headers, body: b === undefined ? undefined : JSON.stringify(b) });
        return { status: r.status, text: await r.text() };
      }, { method, url: apiPath, body, token }, method === "GET");
      if (res.status === 401 && attempt === 0) {
        this.session = undefined;
        continue;
      }
      if (res.status === 401 || (res.status === 403 && /login|auth/i.test(res.text))) throw new AuthRequiredError(signInMessage());
      if (res.status >= 400) {
        const text = apiErrorText(res.status, res.text);
        throw new WebChatError(`ChatGPT ${method} ${apiPath.split("?")[0]} failed: ${text}`, { status: res.status });
      }
      if (!res.text) return undefined as T;
      try {
        return JSON.parse(res.text) as T;
      } catch {
        return res.text as unknown as T;
      }
    }
    throw new AuthRequiredError(signInMessage());
  }

  /**
   * Downloads a generated image or file: a /backend-api/files/download link
   * resolves to a signed address, read with the account's session.
   */
  async downloadImage(url: string, signal?: AbortSignal): Promise<Buffer> {
    let target = url;
    const fileMatch = /\/backend-api\/files\/download\/([^?#]+)(\?[^#]*)?/.exec(url) ?? /^(?:sediment|file-service):\/\/(.+)$/.exec(url);
    if (fileMatch) {
      const res = await unlessAborted(this.api<Record<string, unknown>>("GET", `/backend-api/files/download/${fileMatch[1]}${fileMatch[2] ?? "?inline=false"}`, undefined, signal), signal);
      const link = String(res.download_url ?? "");
      if (!link) throw new WebChatError(`ChatGPT gave no download address for ${fileMatch[1]}.`);
      target = link.startsWith("/") ? `${CHATGPT_ORIGIN}${link}` : link;
    }
    signal?.throwIfAborted();
    return unlessAborted(this.fetchBytes(target, url), signal);
  }

  /**
   * Downloads a file ChatGPT made and linked in a reply ("sandbox:/mnt/data/report.docx"),
   * as the page's download link does.
   */
  async downloadReplyFile(chatId: string, messageId: string | undefined, link: string, signal?: AbortSignal): Promise<{ name: string; data: Buffer }> {
    const id = chatgptChatId(chatId);
    const written = link.replace(/^sandbox:/, "");
    let sandboxPath = written;
    try {
      sandboxPath = decodeURIComponent(written);
    } catch {
      // a "%" of the name itself
    }
    const mentions: string[] = [];
    // The link sits in one of the turn's messages; try the reply first, then every message that mentions it.
    const conversation = await this.api<Record<string, unknown>>("GET", `/backend-api/conversation/${id}`).catch(() => undefined);
    const mapping = (conversation?.mapping ?? {}) as Record<string, { message?: { id?: string; content?: { parts?: unknown[] } } }>;
    for (const node of Object.values(mapping)) {
      const parts = node.message?.content?.parts ?? [];
      if (node.message?.id && parts.some((p) => typeof p === "string" && p.includes(link))) mentions.push(node.message.id);
    }
    const ids = [...new Set([...(messageId ? [messageId] : []), ...mentions.reverse()])];
    let lastError: unknown;
    for (const mid of ids) {
      // A link may spell the name with %20 and the like; the file itself seldom has them.
      for (const file of new Set([sandboxPath, written])) {
        try {
          const res = await this.api<Record<string, unknown>>("GET", `/backend-api/conversation/${id}/interpreter/download?message_id=${encodeURIComponent(mid)}&sandbox_path=${encodeURIComponent(file)}`);
          const address = String(res.download_url ?? "");
          if (!address) continue;
          return { name: path.basename(file) || "file", data: await unlessAborted(this.fetchBytes(address.startsWith("/") ? `${CHATGPT_ORIGIN}${address}` : address, link), signal) };
        } catch (err) {
          signal?.throwIfAborted();
          lastError = err;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new WebChatError(`ChatGPT gave no download for ${link}.`);
  }

  /** The bytes at an address, fetched from the ChatGPT page (with the session's token on chatgpt.com). */
  private async fetchBytes(target: string, label: string): Promise<Buffer> {
    const page = await this.ensurePage();
    const token = await this.accessToken(page);
    const base64 = await this.evaluateStable(page, async ({ address, t }) => {
      const sameOrigin = new URL(address, location.href).origin === location.origin;
      const r = await fetch(address, { credentials: sameOrigin ? "include" : "omit", headers: sameOrigin ? { authorization: `Bearer ${t}` } : {} });
      if (!r.ok) return { error: `HTTP ${r.status}` };
      const bytes = new Uint8Array(await r.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { data: btoa(binary) };
    }, { address: target, t: token });
    if ("error" in base64 && base64.error) throw new WebChatError(`Could not download ${label.slice(0, 80)}: ${base64.error}`);
    return Buffer.from((base64 as { data: string }).data, "base64");
  }

  // ---------- page input ----------

  private async composerText(page: Page): Promise<string> {
    return page.evaluate(`(() => { const c = ${FIND.composer}; return c ? (c.innerText || '') : ''; })()`).catch(() => "") as Promise<string>;
  }

  /**
   * Waits out Cloudflare's "Just a moment" check, which the page passes on its own. A chat's title or text can say the
   * same words, so they count only on a page with neither the composer nor the signed-in marker.
   */
  private async passChallenge(page: Page): Promise<void> {
    const challenged = () => page.evaluate(`(() => /just a moment|checking your browser|verify you are human/i.test(document.title + " " + (document.body?.innerText ?? "").slice(0, 400)) && !(${FIND.composer}) && !(${FIND.signedIn}))()`).catch(() => false);
    const deadline = Date.now() + 40_000;
    while (await challenged()) {
      if (Date.now() > deadline) {
        throw new WebChatError("ChatGPT shows a Cloudflare check that did not pass on its own. Open the harness Chrome with `chatrig login chatgpt` and complete it there.");
      }
      await sleep(1_000);
    }
  }

  /** Closes dialogs left open (a notice, an upsell, the temporary chat intro) that would catch the next clicks. */
  private async dismissDialogs(lane: Lane): Promise<void> {
    const { page } = lane;
    for (let i = 0; i < 4; i++) {
      const button = `(() => { const ds = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(d => d.offsetWidth > 0 && !d.closest('[role="menu"]')); const d = ds[ds.length - 1]; if (!d) return null; return [...d.querySelectorAll('button, a[role="button"]')].find(b => /^(continue|got it|okay|ok|not now|maybe later|no thanks|dismiss|close|stay logged out|продолжить|понятно|не сейчас|закрыть)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())) || d.querySelector('button[aria-label="Close"], button[data-testid="close-button"]'); })()`;
      const open = await page.evaluate(`!!(${button})`).catch(() => false);
      if (!open) {
        const anyDialog = await page.evaluate(`[...document.querySelectorAll('[role="dialog"]')].some(d => d.offsetWidth > 0 && !d.closest('[role="menu"]'))`).catch(() => false);
        if (!anyDialog) return;
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(300);
        continue;
      }
      await lane.pointer.click(button, "the dialog's button").catch(() => page.keyboard.press("Escape").catch(() => {}));
      await sleep(500);
    }
  }

  /** Opens the chat (or the page a new one starts on) unless the tab already shows it. */
  private async openChat(lane: Lane, chatId: string, opts?: { temporary?: boolean }): Promise<void> {
    const { page } = lane;
    // A branch: the source chat, then its reply's "Branch in new chat".
    const branch = parseBranchChatId(chatId);
    if (branch) {
      await this.openChat(lane, branch.chatId);
      await this.branchInPage(lane, branch.chatId, branch.messageId);
      return;
    }
    const base = chatgptChatUrl(chatId);
    const target = opts?.temporary && chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) && !chatId.includes(PROJECT_MARK)
      ? `${CHATGPT_ORIGIN}/?temporary-chat=true`
      : base;
    // A project's chat lives at /g/<project>/c/<id>; any address with the chat's id shows it.
    const shownId = /\/c\/([0-9a-f-]{36})/i.exec(page.url())?.[1]?.toLowerCase();
    const temporary = lane.showing === chatId && page.url().includes("temporary-chat=true");
    const same = temporary || (chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) ? false : shownId === chatgptChatId(chatId));
    if (!same) {
      lane.showing = undefined;
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
    }
    await this.passChallenge(page);
    if (/\/auth\/login|auth\.openai\.com/.test(page.url())) throw new AuthRequiredError(signInMessage());
    let loaded = await waitForFinder(page, FIND.composer, 25_000);
    if (!loaded) {
      if (await page.evaluate(`!!(${FIND.loginButton}) && !(${FIND.signedIn})`).catch(() => false)) throw new AuthRequiredError(signInMessage());
      // A load that stalled: nothing has been sent, so a page opened just now is loaded once more.
      if (!same) {
        await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await this.passChallenge(page);
        loaded = await waitForFinder(page, FIND.composer, 25_000);
      }
      if (!loaded) throw new WebChatError(`ChatGPT: the chat page did not load (${page.url()}).`);
    }
    // The picker and the tools button render after the composer.
    await modelControl(page);
    await this.dismissDialogs(lane);
    if (!temporary && !chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) && /\/c\//.test(page.url()) === false) {
      throw new WebChatError(`ChatGPT chat ${chatId} was not found (the page went to ${page.url()}).`);
    }
  }

  /**
   * The picker's current version and power, from its button: "Medium" on the
   * latest version, "6 Medium" or "5.6 High" on another one.
   */
  private async pickerState(page: Page): Promise<{ version?: string; power?: PowerLevel }> {
    const raw = await page.evaluate(`(() => { const b = ${FIND.picker}; return b ? JSON.stringify([b.innerText || '', b.getAttribute('data-selected-reasoning-effort') || '']) : '["",""]'; })()`).catch(() => '["",""]') as string;
    const [text, effort] = JSON.parse(raw) as [string, string];
    const v = `${effort} ${text}`.toLowerCase();
    const power: PowerLevel | undefined = /instant|none|minimal/.test(v) ? "Instant" : /high|extended|heavy/.test(v) ? "High" : /medium|standard/.test(v) ? "Medium" : undefined;
    const m = /^\s*(\d+(?:\.\d+)?)\s/.exec(text);
    // Without a number the button shows the latest version, the first of the picker's list.
    const latest = readCachedModelsSync(this.account).models[0]?.id ?? CHATGPT_MODELS[0].id;
    return { version: m ? chatgptModelId(`gpt-${m[1]}`) : text.trim() ? latest : undefined, power };
  }

  /**
   * Picks the model version and the power preset in the composer's model
   * picker when another one is selected. The picker keeps its choice between
   * chats, so a turn usually finds it set already. The menu has two panes, the
   * power slider and the version list; the hidden one is inert.
   */
  private async selectModel(lane: Lane, model: ChatGptModel, power: PowerLevel): Promise<"picker" | "think"> {
    const { page, pointer } = lane;
    const control = await modelControl(page);
    if (!control) throw new WebChatError("ChatGPT: the model picker did not appear.");
    if (control === "think") {
      // No versions or power here: Think is the one choice, on for enabled thinking only.
      const state = () => page.evaluate(`(() => { const b = ${FIND.think}; return b ? b.getAttribute('aria-pressed') : ''; })()`).catch(() => "") as Promise<string>;
      const want = String(power === "High");
      if (await state() !== want) {
        await pointer.click(FIND.think, "the Think button");
        await sleep(300);
        if (await state() !== want) throw new WebChatError("ChatGPT: could not switch the Think button.");
      }
      return control;
    }
    const before = await this.pickerState(page);
    if (before.version === model.id && before.power === power) return control;
    const active = (selector: string, test = "true") => visible(`document.querySelectorAll('${selector}')`, `!el.closest('[inert]') && (${test})`);
    const menu = `[...document.querySelectorAll('[role="menu"]')].find(m => m.offsetWidth > 0 && m.querySelector('[data-reasoning-slider], [role="menuitemradio"]'))`;
    const listToggle = active('[role="menuitem"]', `/^(select model|выбрать модель)$/i.test(el.getAttribute('aria-label') || '')`);
    const radio = active('[role="menuitemradio"]', `(el.innerText || '').trim().split(/\\s+/)[0].toLowerCase() === ${JSON.stringify(model.label.toLowerCase())}`);
    const slider = active('[role="menuitem"]', `el.getAttribute('data-reasoning-slider') === 'true' || /^(power|мощность)$/i.test(el.getAttribute('aria-label') || '')`);
    const openMenu = async () => {
      if (await page.evaluate(`!!(${menu})`).catch(() => false)) return;
      await pointer.click(FIND.picker, "the model picker");
      if (!(await waitForFinder(page, menu, 4_000))) throw new WebChatError("ChatGPT: the model picker did not open.");
      await sleep(300);
    };
    try {
      await openMenu();
      if (before.version !== model.id) {
        if (!(await waitForFinder(page, radio, 300))) {
          if (!(await waitForFinder(page, listToggle, 2_000))) throw new WebChatError("ChatGPT: the model picker has no version list.");
          await pointer.click(listToggle, "Select model");
          if (!(await waitForFinder(page, radio, 2_500))) throw new WebChatError(`ChatGPT: the model picker has no ${model.label} (this account may not offer it).`);
        }
        await sleep(200);
        await pointer.click(radio, model.label);
        await sleep(600);
        // Choosing a version goes back to the slider (or closes the menu).
        await openMenu();
      }
      if ((await this.pickerState(page)).power !== power) {
        if (!(await waitForFinder(page, slider, 2_000))) throw new WebChatError("ChatGPT: the model picker has no power slider.");
        const status = `(() => { const s = [...document.querySelectorAll('[role="status"]')].map(x => x.innerText || '').find(t => /\\d+\\s*(?:of|из|\\/)\\s*\\d+/.test(t)); return s || ''; })()`;
        const target = POWER_LEVELS.indexOf(power);
        await pointer.moveTo(slider, "the power slider");
        await page.evaluate(`(() => { const el = ${slider}; el && el.focus(); })()`).catch(() => {});
        for (let i = 0; i < 5; i++) {
          const m = /(\d+)\s*(?:of|из|\/)\s*(\d+)/.exec(await page.evaluate(status).catch(() => "") as string);
          const now = m ? Number(m[1]) - 1 : -1;
          if (now === target || now < 0) break;
          await page.keyboard.press(now < target ? "ArrowRight" : "ArrowLeft");
          await sleep(250 + Math.random() * 150);
        }
      }
    } finally {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(200);
      if (await page.evaluate(`!!(${menu})`).catch(() => false)) await page.keyboard.press("Escape").catch(() => {});
    }
    const after = await this.pickerState(page);
    if (after.version !== model.id) throw new WebChatError(`ChatGPT: could not switch the model to ${model.name}.`);
    return control;
  }

  /** Removes what a draft left in the composer (text, pills, attachments). */
  private async clearComposer(lane: Lane): Promise<void> {
    const { page } = lane;
    const leftover = await page.evaluate(`(() => { const c = ${FIND.composer}; if (!c) return false; return !!((c.innerText || '').trim() || c.querySelector('[data-system-hint-type], [data-inline-selection-pill], [data-prompt-link-href], [app-mention-name]')); })()`).catch(() => false);
    if (leftover) {
      await lane.pointer.click(FIND.composer, "the prompt box");
      await page.evaluate(`(() => { const c = ${FIND.composer}; const r = document.createRange(); r.selectNodeContents(c); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`).catch(() => {});
      await page.keyboard.press("Backspace");
      await sleep(200);
    }
    // Attachments left from an earlier turn.
    for (let i = 0; i < 10; i++) {
      const remove = `[...document.querySelectorAll('form button')].find(b => /^(remove|удалить)/i.test(b.getAttribute('aria-label') || '') && b.offsetWidth > 0)`;
      if (!(await page.evaluate(`!!(${remove})`).catch(() => false))) break;
      await lane.pointer.click(remove, "Remove attachment");
      await sleep(300);
    }
  }

  /** Turns on a composer tool from the tools menu; the composer then shows its pill. */
  private async enableTool(lane: Lane, tool: ComposerTool): Promise<void> {
    const { page, pointer } = lane;
    // A tool shows as a pill in the composer: system hints link to chatgpt-system-hint://<hint>, plugins to app://<connector>.
    const href = tool.hint.startsWith("plugin:") ? `app://${tool.hint.slice("plugin:".length)}` : `chatgpt-system-hint://${tool.hint}`;
    const pill = visible(`document.querySelectorAll('[data-prompt-link-href="${href}"], [data-system-hint-type="${tool.hint}"]')`);
    if (await page.evaluate(`!!(${pill})`).catch(() => false)) return;
    if (tool.slash) {
      // Typed as a command at the start of the empty composer; the matching entry of its list turns the tool on.
      await pointer.click(FIND.composer, "the prompt box");
      await page.keyboard.type(`/${tool.slash.slice(0, 3)}`, { delay: 50 + Math.random() * 50 });
      const option = visible(`document.querySelectorAll('[role="option"], [role="menuitem"]')`, `new RegExp(${JSON.stringify(tool.label.source)}, 'i').test(((el.innerText || '').trim().split('\\n')[0] || '').trim())`);
      if (!(await waitForFinder(page, option, 3_000))) {
        await this.clearComposer(lane);
        throw new WebChatError(`ChatGPT: the /${tool.slash} command is not available on this account.`);
      }
      await pointer.click(option, `/${tool.slash}`);
      if (!(await waitForFinder(page, pill, 3_000))) throw new WebChatError(`ChatGPT: could not switch on ${tool.slash}.`);
      return;
    }
    if (!(await waitForFinder(page, FIND.tools, 5_000))) throw new WebChatError("ChatGPT: the tools button is not on the page.");
    // Items are buttons with the tool's name on the first line and a description under it.
    const item = visible(`document.querySelectorAll('button, [role="menuitem"], [role="option"]')`, `!el.closest('form') && new RegExp(${JSON.stringify(tool.label.source)}, 'i').test(((el.innerText || el.getAttribute('aria-label') || '').trim().split('\\n')[0] || '').trim())`);
    // The menu's first item uploads files; a click while the page still renders may not open it, so open it again.
    const opened = visible(`document.querySelectorAll('button, [role="menuitem"]')`, `!el.closest('form') && /^(upload from computer|add photos|загрузить)/i.test(((el.innerText || '').trim().split('\\n')[0] || '').trim())`);
    for (let attempt = 0; attempt < 3; attempt++) {
      await pointer.click(FIND.tools, "the tools menu");
      if (await waitForFinder(page, `(${opened}) || (${item})`, 2_500)) break;
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(600);
    }
    let found = await waitForFinder(page, item, 3_000);
    if (!found && tool.search) {
      // Less common tools are plugins the menu finds by name.
      const search = `[...document.querySelectorAll('input')].find(i => i.offsetWidth > 0 && /search|поиск|найти/i.test(i.getAttribute('placeholder') || i.getAttribute('aria-label') || ''))`;
      if (await waitForFinder(page, search, 1_500)) {
        await pointer.click(search, "the plugin search");
        await page.keyboard.type(tool.search, { delay: 40 + Math.random() * 40 });
        found = await waitForFinder(page, item, 3_000);
      }
    }
    if (!found) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new WebChatError(`ChatGPT: the tool ${tool.label.source.replace(/[\\^$()]/g, "").split("|")[0]} is not available on this account.`);
    }
    await sleep(250);
    await pointer.click(item, "the tool");
    if (!(await waitForFinder(page, pill, 3_000))) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new WebChatError(`ChatGPT: could not switch on the tool (${tool.hint}).`);
    }
    await this.dismissDialogs(lane);
  }

  /**
   * Puts the prompt into the composer as pastes of under 10,000 characters
   * each: the composer keeps pasted text literal (typed or inserted text is
   * read as Markdown and escaped), and turns a larger single paste into an
   * attachment.
   */
  private async pastePrompt(lane: Lane, text: string): Promise<void> {
    const { page } = lane;
    await lane.pointer.click(FIND.composer, "the prompt box");
    await sleep(120);
    for (const chunk of pasteChunks(text)) {
      const ok = await page.evaluate(`((text) => {
        const c = ${FIND.composer};
        if (!c) return false;
        c.focus();
        const r = document.createRange(); r.selectNodeContents(c); r.collapse(false);
        const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        const dt = new DataTransfer(); dt.setData('text/plain', text);
        c.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        return true;
      })(${JSON.stringify(chunk)})`).catch(() => false);
      if (!ok) throw new WebChatError("ChatGPT: the prompt box is not on the page.");
      await sleep(80 + Math.random() * 80);
    }
    if (await page.evaluate(`!!(${FIND.bigPaste})`).catch(() => false)) {
      throw new WebChatError("ChatGPT turned the prompt into a pasted-text attachment.");
    }
    const length = (await this.composerText(page)).replace(/\s+/g, "").length;
    if (length < Math.min(20, text.replace(/\s+/g, "").length) * 0.5) throw new WebChatError("ChatGPT: the prompt did not reach the composer.");
    // Its end too, or half a prompt would be sent. Letters and digits alone: the composer keeps line breaks as
    // paragraphs.
    const letters = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "");
    const kept = await page.evaluate(`(() => { const c = ${FIND.composer}; return c ? (c.textContent || '') : ''; })()`) as string;
    if (!letters(kept).includes(letters(text).slice(-64))) throw new WebChatError("ChatGPT: the end of the prompt did not reach the composer.");
  }

  /** Attaches files through the composer's own file input and waits for the uploads. */
  private async attachFiles(lane: Lane, files: Array<{ name: string; mime: string; data: Buffer }>): Promise<void> {
    const { page } = lane;
    const inputs = page.locator('form input[type="file"], input[type="file"]');
    if ((await inputs.count()) === 0) throw new WebChatError("ChatGPT: this page has no file upload.");
    // The general upload takes every type; an image-only input is the fallback.
    let target = inputs.first();
    for (let i = 0; i < (await inputs.count()); i++) {
      const accept = (await inputs.nth(i).getAttribute("accept").catch(() => "")) ?? "";
      if (!accept || !/^image\//.test(accept)) {
        target = inputs.nth(i);
        break;
      }
    }
    await target.setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: f.data })));
    await sleep(800);
    await this.dismissDialogs(lane);
    const busy = `!!document.querySelector('form [role="progressbar"], form [aria-busy="true"], form circle[stroke-dasharray], form .animate-spin')`;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline && await page.evaluate(busy).catch(() => false)) await sleep(500);
  }

  /** Clicks send and waits until the page has sent the message. */
  private async send(lane: Lane, turn: TurnState, signal?: AbortSignal): Promise<void> {
    const { page } = lane;
    if (!(await waitForFinder(page, FIND.send, 120_000, 300))) throw new WebChatError("ChatGPT: the send button did not become available.");
    await sleep(250 + Math.random() * 300);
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
    if (!left && ready) throw new WebChatError("ChatGPT did not take the message (it stayed in the prompt box).");
    // The composer has emptied, so the page is sending it: another click would find no button. A cancel is left to
    // the reply's reader, which presses stop.
    const deadline = Date.now() + SENDING_MS;
    while (!turn.requestId && !signal?.aborted) {
      if (Date.now() >= deadline) {
        // A click that did nothing can leave the button disabled: the text is then still there.
        if (!left && (await this.composerText(page)).trim()) throw new WebChatError("ChatGPT did not take the message (it stayed in the prompt box).");
        throw new WebChatError("ChatGPT took the message but had not sent it after two minutes. Look in the chat before sending it again.");
      }
      await sleep(200);
    }
  }

  // ---------- ChatBackend ----------

  private toldNoPicker = false;

  async checkAuthStatus(): Promise<AuthStatus> {
    const acquired = await this.ensureBrowser();
    const pages = acquired.browser.contexts()[0]?.pages().filter((p) => !p.isClosed()) ?? [];
    // While the sign-in page is open (chatrig login chatgpt), do not open ChatGPT next to it.
    if (!pages.some((p) => p.url().startsWith(CHATGPT_ORIGIN)) && pages.some((p) => /auth\.openai\.com|\/auth\/login/.test(p.url()))) {
      return { authenticated: false, reason: signInMessage() };
    }
    const page = await this.ensurePage();
    await this.passChallenge(page).catch(() => {});
    this.session = undefined;
    try {
      await this.accessToken(page);
      return { authenticated: true };
    } catch (err) {
      return { authenticated: false, reason: err instanceof AuthRequiredError ? signInMessage() : (err as Error).message };
    }
  }

  /** Opens the harness Chrome with a window on ChatGPT's sign-in page. */
  async openLoginWindow(): Promise<{ url: string }> {
    const url = `${CHATGPT_ORIGIN}/auth/login`;
    const acquired = await this.ensureBrowser({ visible: true, initialUrl: url });
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const page = context.pages().find((p) => !p.isClosed()) ?? await context.newPage();
    const lane = this.laneByPage.get(page);
    if (lane) await lane.cdp.send("WebAuthn.disable").catch(() => {});
    if (!/auth|login/.test(page.url())) await page.goto(url).catch(() => {});
    await this.setWindowState(acquired, "normal").catch(() => {});
    await page.bringToFront().catch(() => {});
    return { url };
  }

  /** Waits until a chatgpt.com tab is signed in, then minimizes the window again. */
  async waitForSignIn(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(2_000);
      const acquired = this.acquired;
      if (!acquired?.browser.isConnected()) continue;
      for (const page of acquired.browser.contexts()[0]?.pages() ?? []) {
        if (page.isClosed() || !page.url().startsWith(CHATGPT_ORIGIN) || /\/auth\//.test(page.url())) continue;
        const token = await page.evaluate(async () => {
          const r = await fetch("/api/auth/session", { credentials: "include" }).catch(() => null);
          const j = r && r.ok ? await r.json().catch(() => ({})) as { accessToken?: string } : {};
          return Boolean(j.accessToken);
        }).catch(() => false);
        if (token) {
          this.session = undefined;
          // Read the limits once: they mark the account as signed in for the other commands.
          await this.getUsageLimits().catch(() => {});
          await this.listModels(true).catch(() => {});
          if (!showWindow()) await this.setWindowState(acquired, "minimized").catch(() => {});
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
      const models = chatgptModelInfos(parseChatGptModels(await this.api("GET", "/backend-api/models?history_and_training_disabled=false")));
      writeCachedModelsSync(models, this.account);
      return models;
    } catch (err) {
      if (forceRefresh) throw err;
      return cached.models;
    }
  }

  async createChat(_modelId: string, chatType: ChatType = "t2t", projectId?: string): Promise<string> {
    if (!["t2t", "t2i", "image_edit"].includes(chatType)) throw new WebChatError(`ChatGPT: ${chatType} chats are not supported.`);
    // ChatGPT creates the conversation with its first message; a project's chat starts on the project's page.
    const project = projectId ? chatgptProjectId(projectId) : "";
    return `${CHATGPT_NEW_CHAT_PREFIX}${randomUUID()}${project ? `${PROJECT_MARK}${project}` : ""}`;
  }

  async streamTurn(params: TurnParams, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    const lane = await this.acquireLane(signal);
    try {
      const result = await this.sendAndCollect(lane, params, callbacks, signal);
      if (!result.aborted && result.chatId) {
        try {
          result.usage = this.estimateUsage(result.chatId, params.content, result.answer, params.chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) ? params.chatId : undefined);
          callbacks.onUsage?.(result.usage);
        } catch {
          // best effort
        }
        try {
          new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).record(params.model, params.webTool ?? params.chatType ?? "t2t", result.usage, Date.now(), this.account);
        } catch {
          // statistics are best effort
        }
      }
      return result;
    } finally {
      this.releaseLane(lane);
    }
  }

  private async sendAndCollect(lane: Lane, params: TurnParams, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    signal?.throwIfAborted();
    if (params.chatType && !["t2t", "t2i", "image_edit"].includes(params.chatType)) throw new WebChatError(`ChatGPT: ${params.chatType} is not supported.`);
    const model = chatgptModel(params.model) ?? chatgptModel(CHATGPT_DEFAULT_MODEL)!;
    const power = powerFor(params.thinking);
    const imageTurn = params.chatType === "t2i" || params.chatType === "image_edit";
    // Work is a mode of the composer (ChatGPT's agent), not a tool pill.
    const work = params.webTool === "work";
    const tool = params.webTool && !work ? CHATGPT_WEB_TOOLS[params.webTool] : imageTurn ? IMAGE_TOOL : undefined;
    if (params.webTool && !work && !tool) throw new WebChatError(`Unknown ChatGPT tool "${params.webTool}". Tools: ${[...Object.keys(CHATGPT_WEB_TOOLS), "work"].join(", ")}.`);
    // A chat that is not this account's (another service's id) cannot be continued here.
    if (!params.chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) && !isChatGptChat(params.chatId)) {
      throw new WebChatError(`Not a ChatGPT chat id: ${params.chatId}.`);
    }
    // A turn from an earlier reply than the chat's latest continues in a branch of the chat.
    let chatId = params.chatId;
    if (params.parentId && isChatGptChat(chatId)) {
      const branch = await this.branchFor(chatId, params.parentId, signal);
      if (branch) {
        callbacks.onNotice?.("Continuing from an earlier reply in a new branch of the ChatGPT chat.");
        chatId = branch;
      }
    }
    await this.openChat(lane, chatId, { temporary: params.temporary && !imageTurn && !work });
    // A new chat starts in Chat or Work mode; the page keeps the last choice.
    if (chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) && !parseBranchChatId(chatId)) await this.ensureMode(lane, work ? "work" : "chat");
    await this.clearComposer(lane);
    // Work runs on the account's own Work model and power.
    const control = work ? undefined : await this.selectModel(lane, model, power);
    if (control === "think" && !this.toldNoPicker) {
      this.toldNoPicker = true;
      callbacks.onNotice?.("This ChatGPT account has no model picker: turns run on ChatGPT's automatic model, with Think for enabled thinking.");
    }
    signal?.throwIfAborted();

    let wake: () => void = () => {};
    const turn: TurnState = {
      startedAt: Date.now(), lastDataAt: Date.now(), stream: new ChatGptReplyStream(Boolean(parseBranchChatId(chatId))), decoder: new TextDecoder(), finished: false,
      onUpdate: () => wake(),
    };
    if (tool) await this.enableTool(lane, tool);
    const attachments = this.takeFiles(params);
    const content = imageTurn && params.imageSize && /^\d+:\d+$/.test(params.imageSize)
      ? `${params.content}\n\nAspect ratio: ${params.imageSize}.`
      : params.content;
    await this.pastePrompt(lane, content);
    if (attachments.length) await this.attachFiles(lane, attachments);
    signal?.throwIfAborted();
    lane.turn = turn;
    try {
      await this.send(lane, turn, signal);
      // Research, Work, images and the file apps (documents, spreadsheets, ...) work quietly for minutes.
      const longTool = (params.webTool !== undefined && params.webTool !== "search" && params.webTool !== "study") || work || imageTurn;
      const result: ChatGptTurnResult = await this.collectReply(lane, turn, { ...params, chatId }, callbacks, signal, (fn) => { wake = fn; }, longTool ? LONG_STALL_MS : STALL_MS);
      // A temporary chat cannot be opened by its address: the tab that has it keeps it.
      if (params.temporary && result.chatId) lane.showing = result.chatId;
      if (result.ownTools?.length && result.chatId && isChatGptChat(result.chatId)) {
        callbacks.onNotice?.(`ChatGPT reached for its own tools (${result.ownTools.join(", ")}) instead of the client's; asking it again.`);
        lane.turn = undefined;
        // Ask in the same tab, which shows the chat once ChatGPT made it (a temporary chat cannot be opened again by its address).
        const until = Date.now() + 10_000;
        while (!params.temporary && !lane.page.url().includes(result.chatId) && Date.now() < until) await sleep(300);
        const retry: ChatGptTurnParams = { ...params, chatId: result.chatId, parentId: null, content: clientToolsNudge(params.content), files: undefined, nudged: true };
        return await this.sendAndCollect(lane, retry, callbacks, signal);
      }
      if (control === "picker") this.checkModel(turn, model, power, callbacks);
      if (result.aborted) return result;
      // Work keeps working after its stream (browsing, apps, schedules): follow the chat until it settles.
      if (work && result.chatId && isChatGptChat(result.chatId)) return await this.followWork(lane.page, result, callbacks, signal);
      // An agent turn the model answered with ChatGPT's own tools (its sandbox, functions.*), which cannot reach the
      // harness's tools: ask once more in the same chat for <local_tool_call> blocks.
      if (result.chatId && this.asksAgain(params, turn.stream.reply())) {
        callbacks.onNotice?.(`ChatGPT used its own tools (${turn.stream.reply().nativeTools.join(", ")}) instead of the harness's; asking it again.`);
        lane.turn = undefined;
        const retry: ChatGptTurnParams = { ...params, chatId: result.chatId, parentId: null, content: NATIVE_TOOLS_NUDGE, files: undefined, nudged: true };
        return await this.sendAndCollect(lane, retry, callbacks, signal);
      }
      // A reply that only says it cannot use one of the client's tools: ask once more for the call.
      const refused = !params.webTool && !imageTurn && !(params as ChatGptTurnParams).nudged && result.chatId && isChatGptChat(result.chatId)
        ? refusedTool(params.content, result.answer) : undefined;
      if (refused) {
        callbacks.onNotice?.(`ChatGPT said it cannot use ${refused}; asking it again.`);
        callbacks.onTextDelta?.("\n\n");
        lane.turn = undefined;
        const retry: ChatGptTurnParams = { ...params, chatId: result.chatId, parentId: null, content: refusedToolNudge(refused), files: undefined, nudged: true };
        return await this.sendAndCollect(lane, retry, callbacks, signal);
      }
      // Images and deep research may finish after the stream. A plain answer with no tool behind it draws nothing
      // later: it is a refusal or a question.
      const reply = turn.stream.reply();
      const drawing = reply.pendingAsync || !reply.done || !reply.text ||
        turn.stream.turnMessages().some((m) => m.author?.role === "tool" || (m.recipient ?? "all") !== "all");
      if (imageTurn && drawing && result.chatId && isChatGptChat(result.chatId)) return await this.followImages(result, signal);
      if (params.webTool === "deep_research" && result.chatId && isChatGptChat(result.chatId)) {
        // The Deep Research app starts with a tool call; a reply without one asks something back first.
        const started = turn.stream.turnMessages().some((m) => (m.recipient ?? "").startsWith("api_tool"));
        if (started) return await this.followResearch(result, turn.stream.reply().inputMessageId, callbacks, signal);
      }
      return result;
    } finally {
      lane.turn = undefined;
    }
  }

  /** Switches a new chat's composer to Chat or Work (ChatGPT's agent); the page remembers the last choice. */
  private async ensureMode(lane: Lane, mode: "chat" | "work"): Promise<void> {
    const { page, pointer } = lane;
    const label = mode === "work" ? "Work" : "Chat";
    const names = mode === "work" ? ["Work", "Работа"] : ["Chat", "Чат"];
    const toggle = visible(`document.querySelectorAll('button[aria-pressed]')`, `${JSON.stringify(names)}.includes((el.innerText || '').trim())`);
    if (!(await waitForFinder(page, toggle, 3_000))) {
      if (mode === "work") throw new WebChatError("ChatGPT: Work mode is not available on this account.");
      return;
    }
    if (await page.evaluate(`(${toggle}).getAttribute('aria-pressed') === 'true'`).catch(() => false)) return;
    await pointer.click(toggle, `${label} mode`);
    const workComposer = `(() => { const c = ${FIND.composer}; return !!c && /work|работ/i.test(c.getAttribute('aria-label') || ''); })()`;
    const done = mode === "work" ? workComposer : `!(${workComposer})`;
    if (!(await waitForFinder(page, `(${toggle}).getAttribute('aria-pressed') === 'true' && ${done}`, 5_000))) {
      throw new WebChatError(`ChatGPT: could not switch the composer to ${label} mode.`);
    }
    await sleep(400);
    await this.dismissDialogs(lane);
  }

  /**
   * The chat a turn continues in when its parent is an earlier reply than the
   * chat's latest one (the session rewound): a branch of the chat from that
   * reply, made in the page when the turn is sent. Undefined when the turn
   * continues the chat as it is.
   */
  private async branchFor(chatId: string, parentId: string, signal?: AbortSignal): Promise<string | undefined> {
    const conversation = await this.api("GET", `/backend-api/conversation/${chatgptChatId(chatId)}`, undefined, signal);
    const path = conversationPath(conversation);
    const at = path.findIndex((m) => m.id === parentId);
    // An unknown parent (another branch, a deleted reply) or the latest turn's own messages: continue as it is.
    if (at < 0 || !path.slice(at + 1).some((m) => m.author?.role === "user" && m.metadata?.is_visually_hidden_from_conversation !== true)) return undefined;
    return branchChatId(chatId, parentId);
  }

  /**
   * A copy of a chat from its latest reply, for a forked sub-agent: a branch
   * id that the first turn turns into a real chat ("Branch in new chat").
   */
  async cloneChat(chatId: string, signal?: AbortSignal): Promise<{ id: string; title: string }> {
    const conversation = await this.api<Record<string, unknown>>("GET", `/backend-api/conversation/${chatgptChatId(chatId)}`, undefined, signal);
    const leaf = String(conversation.current_node ?? "");
    if (!leaf) throw new WebChatError(`ChatGPT chat ${chatId} has no messages to branch from.`);
    return { id: branchChatId(chatId, leaf), title: String(conversation.title ?? "") };
  }

  /**
   * Branches the chat open in the page from one of its replies with the
   * reply's own "Branch conversation" ("Branch in new chat" in Work) action. The page then shows a draft of
   * the branch, which its next message saves as a chat of its own.
   */
  private async branchInPage(lane: Lane, chatId: string, messageId: string, signal?: AbortSignal): Promise<void> {
    const { page, pointer } = lane;
    // The page marks no message ids; each reply has its own "More actions" button, so the turn is found by its
    // place counted from the newest one.
    const conversation = await this.api("GET", `/backend-api/conversation/${chatgptChatId(chatId)}`, undefined, signal);
    const place = turnFromEnd(conversation, messageId);
    if (!place) throw new WebChatError(`ChatGPT: chat ${chatId} has no message ${messageId} to branch from.`);
    // On a UI in another language no button has that name: then it is each reply's last menu button outside its text.
    const buttons = `(() => {
      const shown = (b) => b.getBoundingClientRect().width > 0 && !b.closest('form');
      const named = [...document.querySelectorAll('main button[aria-label="More actions"], [role="main"] button[aria-label="More actions"]')].filter(shown);
      if (named.length) return named;
      return [...document.querySelectorAll('main [data-testid^="conversation-turn"], main article')]
        .filter((t) => t.getAttribute('data-turn') === 'assistant' || t.querySelector('[data-message-author-role="assistant"]'))
        .map((t) => [...t.querySelectorAll('button[aria-haspopup="menu"]')].filter((b) => shown(b) && !b.closest('[data-message-author-role]')).pop())
        .filter((b, i, all) => b && all.indexOf(b) === i);
    })()`;
    const more = `(() => { const all = ${buttons}; return all.length > ${place.fromEnd} ? all[all.length - 1 - ${place.fromEnd}] : null; })()`;
    // Older turns load as the conversation scrolls up.
    await waitForFinder(page, `${buttons}.length > 0`, 8_000);
    for (let i = 0; i < 15 && !(await page.evaluate(`!!(${more})`).catch(() => false)); i++) {
      await page.evaluate(`(() => { const b = ${buttons}[0]; let s = b; while (s && s !== document.body && s.scrollHeight <= s.clientHeight + 1) s = s.parentElement; (s || document.scrollingElement).scrollTop = 0; })()`).catch(() => {});
      await sleep(1_200);
    }
    if (!(await page.evaluate(`!!(${more})`).catch(() => false))) throw new WebChatError("ChatGPT: the reply to branch from is not on the page.");
    await page.evaluate(`(${more}).scrollIntoView({ block: "center" })`).catch(() => {});
    await sleep(300);
    await pointer.click(more, "the reply's actions");
    // "Branch in new chat" sits right in the menu, or under "Branch conversation" (next to "Branch into Work mode").
    // Other languages have their own words for it; Russian ones are matched by their root ("ветв", "ветк").
    const item = visible(`document.querySelectorAll('[role="menuitem"]')`, `((t) => /^branch in new chat/i.test(t) || (/ветв|ветк/i.test(t) && /нов/i.test(t) && !/work|работ/i.test(t)))((el.innerText || '').trim())`);
    const submenu = visible(`document.querySelectorAll('[role="menuitem"]')`, `/^branch conversation/i.test((el.innerText || '').trim()) || (/ветв|ветк/i.test(el.innerText || '') && !!el.getAttribute('aria-haspopup'))`);
    if (!(await waitForFinder(page, `(${item}) || (${submenu})`, 3_000))) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new WebChatError("ChatGPT: this reply cannot be branched.");
    }
    if (!(await page.evaluate(`!!(${item})`).catch(() => false))) {
      await pointer.moveTo(submenu, "Branch conversation");
      if (!(await waitForFinder(page, item, 3_000))) {
        await page.keyboard.press("Escape").catch(() => {});
        throw new WebChatError("ChatGPT: the branch menu has no \"Branch in new chat\".");
      }
      await sleep(250);
    }
    const before = page.url();
    await pointer.click(item, "Branch in new chat", { sideways: true });
    if (!(await waitForFinder(page, `location.href !== ${JSON.stringify(before)} && !!(${FIND.composer})`, 10_000))) {
      throw new WebChatError("ChatGPT did not open the branch.");
    }
    await sleep(600);
    await this.dismissDialogs(lane);
  }

  /**
   * Follows a Work turn after its stream: ChatGPT's agent keeps working
   * (browsing, apps, setting up schedules) and the page polls the chat. Reads
   * the chat's stream status until it settles, then the turn's reply.
   */
  private async followWork(page: Page, first: TurnResult, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    // Work runs on in ChatGPT until its stop control is pressed: a cancel presses it, not only ends the polling.
    let stopped: Promise<unknown> | undefined;
    const stop = () => { stopped = page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {}); };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    try {
      return await this.pollWork(first, callbacks, signal);
    } finally {
      signal?.removeEventListener("abort", stop);
      await stopped;
    }
  }

  private async pollWork(first: TurnResult, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    const chatId = first.chatId;
    const deadline = Date.now() + WORK_MS;
    let lastNotice = Date.now();
    let settledReads = 0;
    let failedReads = 0;
    while (Date.now() < deadline) {
      const status = await this.api<Record<string, unknown>>("GET", `/backend-api/conversation/${chatId}/stream_status`, undefined, signal).catch((err) => {
        if (err instanceof AuthRequiredError || signal?.aborted) throw err;
        return undefined;
      });
      // A read that failed says nothing about Work, which may well still be running.
      failedReads = status ? 0 : failedReads + 1;
      if (failedReads > 0 && failedReads < 12) {
        await sleep(10_000);
        signal?.throwIfAborted();
        continue;
      }
      if (failedReads > 0) {
        const note = `\n\nChatGPT Work's state could not be read, so it may still be running: ${chatgptChatUrl(chatId!)}`;
        callbacks.onTextDelta?.(note);
        return { ...first, answer: `${first.answer}${note}` };
      }
      const state = String(status?.status ?? "");
      const running = /progress|running|stream|active|pending|queued/i.test(state);
      if (!running) {
        // The stream status may say COMPLETE a moment before the reply is stored.
        const latest = latestReply(await this.api("GET", `/backend-api/conversation/${chatId}`, undefined, signal));
        if (latest.text.trim() || ++settledReads >= 3) {
          const stored = latest.text.trim() ? latest.text : first.answer;
          // The reply shown already, spaced differently or the last of several messages: not shown twice.
          const bare = (value: string) => value.replace(/\s+/g, "");
          const shown = bare(first.answer).endsWith(bare(stored));
          const answer = shown ? first.answer : stored;
          if (!shown) callbacks.onTextDelta?.(answer.startsWith(first.answer) ? answer.slice(first.answer.length) : `\n\n${answer}`);
          return { ...first, responseId: latest.lastId ?? first.responseId, answer, ...(latest.images.length ? { images: latest.images.map((p) => this.imageUrl(p, chatId)) } : {}) };
        }
      }
      if (Date.now() - lastNotice > 3 * 60_000) {
        lastNotice = Date.now();
        callbacks.onNotice?.("ChatGPT Work is still running.");
      }
      await sleep(running ? 10_000 : 3_000);
      signal?.throwIfAborted();
      touchBrowserActivity(Date.now(), this.account);
    }
    return { ...first, answer: `${first.answer}\n\nWork was still running after ${WORK_MS / 60_000} minutes; see ${chatgptChatUrl(chatId)}` };
  }

  /** Notes when the page sent another model or effort than the one asked for (the picker changed, or the plan lacks it). */
  private checkModel(turn: TurnState, model: ChatGptModel, power: PowerLevel, callbacks: TurnCallbacks): void {
    const sent = typeof turn.body?.model === "string" ? turn.body.model : undefined;
    if (!sent) return;
    const effort = typeof turn.body?.thinking_effort === "string" ? turn.body.thinking_effort : undefined;
    const want = expectedSlugs(model, power);
    const effortOk = power === "Instant" || (power === "Medium" ? effort !== "extended" : effort === "extended");
    if (want.includes(sent) && effortOk) return;
    callbacks.onNotice?.(`ChatGPT sent this turn with ${sent}${effort ? ` (${effort} thinking)` : ""} instead of ${model.name} at ${power}.`);
  }

  /** Whether the reply will be asked for again: an agent turn the model answered with ChatGPT's own tools. */
  private asksAgain(params: TurnParams, reply: ChatGptReply): boolean {
    const imageTurn = params.chatType === "t2i" || params.chatType === "image_edit";
    return reply.nativeTools.length > 0 && !(params as ChatGptTurnParams).nudged && !params.webTool && !imageTurn &&
      /<local_tool_(call|response)>/.test(params.content) && !reply.text.includes("<local_tool_call>") &&
      isChatGptChat(reply.conversationId ?? params.chatId);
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
    let thoughtCount = 0;
    let thought = "";
    let announced: string | undefined;
    let reply: ChatGptReply = turn.stream.reply();
    const show = (full: string) => {
      // Never back: what was shown stays, also when the settled part shrinks for a moment.
      if (full === text || text.startsWith(full)) return;
      callbacks.onTextDelta?.(full.slice(resumeAt(text, full)));
      text = full;
    };
    const onAbort = () => setWake(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    const hardDeadline = Date.now() + 30 * 60_000;
    try {
      for (;;) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          setWake(() => { clearTimeout(timer); resolve(); });
        });
        reply = turn.stream.reply();
        // A turn with the client's tools where the model goes for ChatGPT's own search or widgets: stop it before it answers.
        const own = [...reply.webTools, ...reply.nativeTools];
        if (params.clientTools && !(params as ChatGptTurnParams).nudged && own.length && !reply.text.includes("<local_tool_call>")) {
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          const until = Date.now() + 15_000;
          while (!turn.finished && Date.now() < until) await sleep(300);
          // What streamed before stays apart from the next reply.
          if (text) callbacks.onTextDelta?.("\n\n");
          const stopped: ChatGptTurnResult = { chatId: reply.conversationId ?? params.chatId, responseId: reply.responseId, thought, answer: "", ownTools: own };
          return stopped;
        }
        // Named again when the id changes: a thinking block comes first, and history names the reply by what follows it.
        if (reply.conversationId && reply.responseId && reply.responseId !== announced) {
          announced = reply.responseId;
          callbacks.onResponseCreated?.({ chatId: reply.conversationId, responseId: reply.responseId });
        }
        for (const line of reply.thoughts.slice(thoughtCount)) {
          thought += `${line}\n`;
          callbacks.onThoughtDelta?.(`${line}\n`);
        }
        thoughtCount = reply.thoughts.length;
        // A page component still open waits until it reads as text, a citation until its link is there. A reply that
        // will be asked for again is not shown: it only says why ChatGPT's own tools did not work.
        if (!this.asksAgain(params, reply)) show(streamableText(reply.settledText));
        if (signal?.aborted) {
          show(streamableText(reply.text));
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          return { chatId: reply.conversationId ?? params.chatId, responseId: reply.responseId, thought, answer: reply.text, aborted: true };
        }
        // Part of a reply before an error is not an answer; what streamed stays on screen.
        const error = turn.failure ?? reply.error;
        if (error) {
          show(streamableText(reply.text));
          const failed = await this.failure(error, turn.status, reply.conversationId);
          // A stream that dropped says nothing about the reply: that one is recovered from the history.
          throw reply.error ? replyFailed(failed) : failed;
        }
        if (reply.done || turn.finished) break;
        const quiet = Date.now() - turn.lastDataAt;
        // send() saw the request leave, so the message is never sent again: it would be in the chat twice.
        if (turn.status === undefined && quiet > NO_START_MS) {
          const limit = await this.limitError();
          if (limit) throw limit;
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          throw new WebChatError(`ChatGPT took the message but did not start a reply within ${NO_START_MS / 1000}s. Look in the chat before sending it again.`);
        }
        if (quiet > stallMs) {
          show(streamableText(reply.text));
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          throw new WebChatError(`ChatGPT stopped sending the reply (no data for ${stallMs / 1000}s).`);
        }
        if (Date.now() > hardDeadline) throw new WebChatError("ChatGPT's reply took longer than 30 minutes.");
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    reply = turn.stream.reply();
    if (!this.asksAgain(params, reply)) show(reply.text);
    text = reply.text;
    if (!text.trim() && !reply.images.length && !reply.pendingAsync) {
      const limit = await this.limitError();
      if (limit) throw limit;
    }
    if (reply.limitNotice) callbacks.onNotice?.(`ChatGPT: ${reply.limitNotice}`);
    const chatId = reply.conversationId ?? params.chatId;
    return {
      chatId,
      responseId: reply.responseId,
      thought,
      answer: text,
      ...(reply.images.length ? { images: reply.images.map((p) => this.imageUrl(p, chatId)) } : {}),
    };
  }

  /** An error for a failed request: a used-up limit, a sign-in, or ChatGPT's own message. */
  private async failure(message: string, status: number | undefined, conversationId?: string): Promise<Error> {
    if (status === 401) return new AuthRequiredError(signInMessage());
    if (status === 429 || /limit|too many|reached our|usage cap|rate/i.test(message)) {
      const limit = await this.limitError();
      if (limit) return limit;
      if (status === 429 || /usage cap|limit (has been )?reached|hit .* limit/i.test(message)) return new WebChatError(`${LIMIT_REACHED_PREFIX} ChatGPT: ${message}`);
    }
    if (status === 403 && /cloudflare|challenge|unusual activity/i.test(message)) {
      return new WebChatError(`ChatGPT refused the request (${message}). Open the harness Chrome with \`chatrig login chatgpt\` and check the page.`);
    }
    return new WebChatError(`ChatGPT: ${message}${conversationId ? ` (chat ${chatgptChatUrl(conversationId)})` : ""}`, { status });
  }

  /** A chat read while something in it is awaited: a failed read is tried again later, a lost sign-in is not. */
  private async followRead(chatId: string, signal?: AbortSignal): Promise<unknown> {
    return this.api("GET", `/backend-api/conversation/${chatId}`, undefined, signal).catch((err) => {
      if (err instanceof AuthRequiredError || signal?.aborted) throw err;
      return undefined;
    });
  }

  /** Waits for an image that is still being drawn after the stream ended (up to six minutes). */
  private async followImages(first: TurnResult, signal?: AbortSignal): Promise<TurnResult> {
    if (first.images?.length) return first;
    const chatId = first.chatId;
    const deadline = Date.now() + 6 * 60_000;
    while (Date.now() < deadline) {
      await sleep(4_000);
      signal?.throwIfAborted();
      touchBrowserActivity(Date.now(), this.account);
      const conversation = await this.followRead(chatId!, signal);
      const latest = conversation ? latestReply(conversation) : undefined;
      if (latest?.images.length) {
        return { ...first, responseId: latest.lastId ?? first.responseId, answer: latest.text || first.answer, images: latest.images.map((p) => this.imageUrl(p, chatId)) };
      }
    }
    return first;
  }

  /**
   * Follows a deep research run to its report. The Deep Research app keeps
   * the run's plan, status and report in the chat (see deepResearchState); the
   * chat is read every 15 seconds for up to an hour.
   */
  private async followResearch(first: TurnResult, userMessageId: string | undefined, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    const chatId = first.chatId;
    const deadline = Date.now() + FOLLOW_MS;
    let lastNotice = Date.now();
    let planShown = false;
    callbacks.onNotice?.("Deep research started; it runs for several minutes (up to an hour). The report follows when it is ready.");
    while (Date.now() < deadline) {
      await sleep(15_000);
      signal?.throwIfAborted();
      touchBrowserActivity(Date.now(), this.account);
      const conversation = await this.followRead(chatId!, signal);
      if (!conversation) continue;
      // An earlier turn's run of this chat is not this one's.
      const known = userMessageId && (conversation as { mapping?: Record<string, unknown> }).mapping?.[userMessageId];
      const state = deepResearchState(conversation, known ? userMessageId : latestReply(conversation).userId);
      if (!state.found) continue;
      if (state.report && !/^(running|in_progress|planning|queued)$/i.test(state.status)) {
        const report = state.sources.length
          ? `${state.report}\n\n## Sources\n${state.sources.map((s, i) => `${i + 1}. ${s.title ? `${s.title}: ` : ""}${s.url}`).join("\n")}`
          : state.report;
        callbacks.onTextDelta?.(`${first.answer ? "\n\n" : ""}${report}`);
        return { ...first, answer: first.answer ? `${first.answer}\n\n${report}` : report };
      }
      if (/fail|error|cancel|stopp/i.test(state.status)) {
        return { ...first, answer: `${first.answer ? `${first.answer}\n\n` : ""}Deep research ended without a report (${state.status}): ${chatgptChatUrl(chatId)}` };
      }
      if (state.plan && !planShown) {
        planShown = true;
        callbacks.onNotice?.(`Deep research plan "${state.plan.title}": ${state.plan.steps.join("; ")}. It starts on its own.`);
      }
      if (Date.now() - lastNotice > 3 * 60_000) {
        lastNotice = Date.now();
        callbacks.onNotice?.(`Deep research is still running (${state.status || "no status yet"}).`);
      }
    }
    return { ...first, answer: `${first.answer ? `${first.answer}\n\n` : ""}The report was not ready within ${FOLLOW_MS / 60_000} minutes; it will appear in the chat: ${chatgptChatUrl(chatId)}` };
  }

  /** A downloadable address for an image asset pointer of a chat. */
  private imageUrl(pointer: string, chatId: string): string {
    const id = pointer.replace(/^(sediment|file-service):\/\//, "");
    const query = isChatGptChat(chatId) ? `?conversation_id=${chatgptChatId(chatId)}&inline=false` : "?inline=false";
    return `${CHATGPT_ORIGIN}/backend-api/files/download/${id}${query}`;
  }

  /**
   * ChatGPT reports no token counts. Each chat's size is tracked in characters
   * (in the account's home, so it survives T3 Code restarting the agent) and
   * reported as an estimate of about four characters per token.
   */
  private estimateUsage(chatId: string, sent: string, answer: string, previousChatId?: string): TurnUsage {
    const file = path.join(getHarnessPaths(this.account).accountHome, "chatgpt-chat-sizes.json");
    let sizes: Record<string, number> = {};
    try {
      sizes = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>;
    } catch {
      // first use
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

  /** This machine's logged ChatGPT requests, for usage statistics. */
  readUsage(sinceMs = 0): UsageRecord[] {
    return new UsageLedger(path.join(getHarnessPaths().home, "usage.ndjson")).read(sinceMs)
      .filter((r) => (r.account ?? DEFAULT_ACCOUNT) === this.account);
  }

  /**
   * Checks that the parts of the web app the harness drives are where it
   * expects them (they change with ChatGPT's web builds).
   */
  async checkUi(): Promise<Array<{ name: string; ok: boolean }>> {
    const lane = await this.acquireLane();
    try {
      await this.openChat(lane, `${CHATGPT_NEW_CHAT_PREFIX}doctor`);
      const checks: Array<[string, string]> = [
        ["prompt box", FIND.composer],
        ["model picker", `(${FIND.picker}) || (${FIND.think})`],
        ["tools menu button", FIND.tools],
        ["file upload input", `document.querySelector('input[type="file"]')`],
        ["account menu (signed in)", FIND.signedIn],
      ];
      const out: Array<{ name: string; ok: boolean }> = [];
      for (const [name, finder] of checks) out.push({ name, ok: Boolean(await lane.page.evaluate(`!!(${finder})`).catch(() => false)) });
      out.push({ name: "session token", ok: await this.accessToken(lane.page).then(() => true, () => false) });
      return out;
    } finally {
      this.releaseLane(lane);
    }
  }

  // ---------- limits ----------

  /** The 5-hour and weekly windows (also cached for T3 Code's usage bars and failover). */
  async getUsageLimits(signal?: AbortSignal): Promise<UsageLimits> {
    const limits = parseChatGptUsage(await this.api("GET", CHATGPT_USAGE_PATH, undefined, signal));
    if (limits.pools.length) saveLimitsCache(limits, Date.now(), this.account);
    return limits;
  }

  /** After a reply without content, tells a used-up limit apart from other failures. */
  private async limitError(): Promise<WebChatError | undefined> {
    const limits = await this.getUsageLimits().catch(() => undefined);
    const reason = limits && chatgptLimitReached(limits);
    return reason ? new WebChatError(`${LIMIT_REACHED_PREFIX} ${reason}`) : undefined;
  }

  // ---------- chats ----------

  async listChats(opts?: { page?: number; signal?: AbortSignal; archived?: boolean }): Promise<ChatSummary[]> {
    const page = Math.max(1, Math.floor(opts?.page ?? 1));
    const limit = 28;
    const offset = (page - 1) * limit;
    const query = (starred: boolean) => `/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated&is_archived=${opts?.archived ? "true" : "false"}&is_starred=${starred}&hide_snorlax=false&expand=false`;
    const [regular, pinned] = await Promise.all([
      this.api("GET", query(false), undefined, opts?.signal),
      page === 1 && !opts?.archived ? this.api("GET", query(true), undefined, opts?.signal).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
    ]);
    const chats = [...parseChatList(pinned).chats.map((c) => ({ ...c, pinned: true })), ...parseChatList(regular).chats];
    const seen = new Set<string>();
    return chats.filter((c) => !seen.has(c.id) && seen.add(c.id));
  }

  async getChatHistory(chatId: string, opts?: ChatHistoryOptions): Promise<ChatHistory> {
    // A branch not yet saved: the source chat's history up to the branch point.
    const branch = parseBranchChatId(chatId);
    if (branch) {
      const source = await this.getChatHistory(branch.chatId, opts);
      return { ...source, chatId, currentId: branch.messageId, currentResponseIds: [branch.messageId] };
    }
    const id = chatgptChatId(chatId);
    if (!isChatGptChat(id)) throw new WebChatError(`Not a ChatGPT chat id: ${chatId}.`);
    const conversation = await this.api("GET", `/backend-api/conversation/${id}`);
    const history = parseChatGptHistory(id, conversation, { turns: opts?.turns ?? 10, olderCursor: opts?.olderCursor });
    if (history.messages.length === 0 && !opts?.olderCursor) throw new WebChatError(`ChatGPT chat ${id} has no messages.`);
    return history;
  }

  /** Renames a chat, or pins or unpins it. */
  async updateChat(chatId: string, change: { title?: string; pinned?: boolean; archived?: boolean }, signal?: AbortSignal): Promise<void> {
    const id = chatgptChatId(chatId);
    if (!isChatGptChat(id)) throw new WebChatError(`Not a ChatGPT chat id: ${chatId}.`);
    if (change.title !== undefined) await this.api("POST", `/backend-api/conversation/id/${id}/rename`, { title: change.title }, signal);
    if (change.pinned !== undefined) await this.api("PATCH", `/backend-api/conversation/${id}`, { is_starred: change.pinned }, signal);
    if (change.archived !== undefined) await this.api("PATCH", `/backend-api/conversation/${id}`, { is_archived: change.archived }, signal);
  }

  /** Creates the public link of a chat (anyone with it can read the chat). */
  async shareChat(chatId: string, signal?: AbortSignal): Promise<string> {
    const id = chatgptChatId(chatId);
    const conversation = await this.api<Record<string, unknown>>("GET", `/backend-api/conversation/${id}`, undefined, signal);
    const res = await this.api<Record<string, unknown>>("POST", "/backend-api/share/v2/create", {
      conversation_id: id, current_node_id: conversation.current_node, is_anonymous: true,
    }, signal);
    const share = String(res.share_id ?? res.id ?? "");
    const url = typeof res.share_url === "string" ? res.share_url : share ? `${CHATGPT_ORIGIN}/share/${share}` : "";
    if (!url) throw new WebChatError("ChatGPT did not create the public link.");
    return url;
  }

  /** Deletes the public links of a chat. Returns false when it has none. */
  async unshareChat(chatId: string, signal?: AbortSignal): Promise<boolean> {
    const id = chatgptChatId(chatId);
    // The list comes in pages.
    const links: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (let offset = 0, pages = 0; pages < 50; pages++) {
      const res = await this.api<{ items?: Array<Record<string, unknown>>; total?: number }>("GET", `/backend-api/shared_conversations?order=created${offset ? `&offset=${offset}` : ""}`, undefined, signal);
      const items = res?.items ?? [];
      const fresh = items.filter((s) => !seen.has(String(s.id)));
      if (!fresh.length) break;
      for (const link of fresh) {
        seen.add(String(link.id));
        if (link.conversation_id === id) links.push(link);
      }
      offset += items.length;
      if (typeof res.total === "number" && offset >= res.total) break;
    }
    for (const link of links) await this.api("DELETE", `/backend-api/share/${String(link.id)}`, undefined, signal);
    return links.length > 0;
  }

  async deleteChat(chatId: string, signal?: AbortSignal): Promise<void> {
    // A chat that never got its first reply does not exist on ChatGPT.
    if (chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX)) return;
    const id = chatgptChatId(chatId);
    if (!isChatGptChat(id)) return;
    try {
      await this.api("DELETE", `/backend-api/conversation/id/${id}?delete_generated_artifacts=true&delete_uploaded_artifacts=true`, undefined, signal);
    } catch (err) {
      // Already gone.
      if ((err as { status?: number }).status === 404) return;
      throw err;
    }
  }

  /** The images of a chat's newest reply that has any, and its text (e.g. an image that finished after the agent stopped). */
  async chatMedia(chatId: string, signal?: AbortSignal): Promise<{ text: string; images: string[] }> {
    const id = chatgptChatId(chatId);
    const found = latestImages(await this.api("GET", `/backend-api/conversation/${id}`, undefined, signal));
    return { text: found.text, images: found.images.map((p) => this.imageUrl(p, id)) };
  }

  // ---------- projects ----------

  readonly projectsApi: BackendProjects = {
    list: async (signal) => {
      const out = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const res = parseProjectList(await this.api("GET", `/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=0${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, signal));
        out.push(...res.projects);
        if (!res.cursor || res.projects.length === 0) break;
        cursor = res.cursor;
      }
      return out;
    },
    get: async (id, signal) => {
      const project = parseProject(await this.api("GET", `/backend-api/gizmos/${chatgptProjectId(id)}`, undefined, signal));
      if (!project) throw new WebChatError(`ChatGPT project ${id} was not found.`);
      return project;
    },
    create: async ({ name, instruction }, signal) => {
      const res = await this.api<Record<string, unknown>>("POST", "/backend-api/projects", {
        emoji: null, instructions: instruction ?? "", memory_scope: "unset", name, theme: null,
      }, signal);
      const id = String(res.id ?? (res.gizmo as Record<string, unknown> | undefined)?.id ?? parseProject(res)?.id ?? "");
      if (!id.startsWith("g-p-")) throw new WebChatError("ChatGPT did not create the project.");
      return id;
    },
    update: async (id, changes, signal) => {
      const current = await this.projectsApi.get(id, signal);
      await this.api("PATCH", `/backend-api/projects/${chatgptProjectId(id)}`, {
        emoji: current.icon || null, instructions: changes.instruction ?? current.instruction, name: changes.name ?? current.name, theme: null,
      }, signal);
    },
    remove: async (id, signal) => {
      await this.api("DELETE", `/backend-api/gizmos/${chatgptProjectId(id)}`, undefined, signal);
    },
    chats: async (id, page, signal) => {
      const project = chatgptProjectId(id);
      const wanted = Math.max(1, Math.floor(page ?? 1));
      // A page is found by the one before it: walk there from the last page whose start is known.
      let at = wanted;
      while (at > 1 && !this.projectCursors.has(`${project}:${at}`)) at--;
      for (;; at++) {
        const cursor = at > 1 ? this.projectCursors.get(`${project}:${at}`) : undefined;
        const res = parseChatList(await this.api("GET", `/backend-api/gizmos/${project}/conversations?limit=50&owned_only=false${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, signal));
        if (res.cursor) this.projectCursors.set(`${project}:${at + 1}`, res.cursor);
        else this.projectCursors.delete(`${project}:${at + 1}`);
        if (at === wanted) return res.chats.map((c) => ({ ...c, projectId: project }));
        if (!res.cursor) return [];
      }
    },
  };

  /** The files ("sources") of a project. */
  async projectFiles(projectId: string, signal?: AbortSignal): Promise<ChatGptProjectFile[]> {
    return parseProjectFiles(await this.api("GET", `/backend-api/gizmos/${chatgptProjectId(projectId)}`, undefined, signal));
  }

  /**
   * Adds files to a project through its Sources tab (the page uploads and
   * indexes them); returns the project's files that are new.
   */
  async addProjectFiles(projectId: string, files: Array<{ name: string; mime: string; data: Buffer }>, signal?: AbortSignal): Promise<ChatGptProjectFile[]> {
    const project = chatgptProjectId(projectId);
    const before = new Set((await this.projectFiles(project, signal)).map((f) => f.id));
    const lane = await this.acquireLane(signal);
    try {
      const { page, pointer } = lane;
      await page.goto(`${CHATGPT_ORIGIN}/g/${project}/project`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await this.passChallenge(page);
      const tab = visible(`document.querySelectorAll('[role="tab"]')`, `/^(sources|источники)/i.test((el.innerText || '').trim())`);
      if (!(await waitForFinder(page, tab, 15_000))) throw new WebChatError("ChatGPT: the project page has no Sources tab.");
      await pointer.click(tab, "Sources");
      const input = page.locator('[role="tabpanel"] input[type="file"]').first();
      await input.waitFor({ state: "attached", timeout: 10_000 }).catch(() => {
        throw new WebChatError("ChatGPT: the project's Sources tab has no file upload.");
      });
      signal?.throwIfAborted();
      await input.setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: f.data })));
      await sleep(1_000);
      await this.dismissDialogs(lane);
      // The page uploads, then adds them to the project: the tab stays on it until they are there.
      const deadline = Date.now() + 180_000;
      for (;;) {
        signal?.throwIfAborted();
        const added = parseProjectFiles(await this.apiFrom(page, "GET", `/backend-api/gizmos/${project}`)).filter((f) => !before.has(f.id));
        if (added.length >= files.length) return added;
        if (Date.now() > deadline) {
          const missing = files.filter((f) => !added.some((a) => a.name === f.name)).map((f) => f.name);
          throw new WebChatError(`ChatGPT did not add ${missing.join(", ")} to the project within 3 minutes.`);
        }
        await sleep(2_000);
      }
    } finally {
      this.releaseLane(lane);
    }
  }

  /** Removes files from a project by file id or name; returns the ones removed. */
  async removeProjectFiles(projectId: string, keys: string[], signal?: AbortSignal): Promise<ChatGptProjectFile[]> {
    const project = chatgptProjectId(projectId);
    const files = await this.projectFiles(project, signal);
    const targets = [...new Set(keys.map((key) => {
      const k = key.trim().toLowerCase();
      const byId = files.find((f) => f.id.toLowerCase() === k);
      if (byId) return byId;
      // The exact name first; a name two files share does not pick one.
      const exact = files.filter((f) => f.name === key.trim());
      const named = exact.length ? exact : files.filter((f) => f.name.toLowerCase() === k);
      if (named.length > 1) throw new WebChatError(`${named.length} files of the project are called "${key}"; name one by id: ${named.map((f) => `${f.id} (${f.name})`).join(", ")}.`);
      if (!named.length) throw new WebChatError(`The project has no file "${key}". Files: ${files.map((f) => f.name).join(", ") || "none"}.`);
      return named[0];
    }))];
    await deleteEach(targets, (f) => f.name, (file) => this.api("DELETE", `/backend-api/projects/${project}/files/${encodeURIComponent(file.id)}`, undefined, signal));
    return targets;
  }

  /** Moves a chat into a project, or out of projects with an empty project id. */
  async moveChat(chatId: string, projectId: string, signal?: AbortSignal): Promise<void> {
    const id = chatgptChatId(chatId);
    if (!isChatGptChat(id)) throw new WebChatError(`ChatGPT: ${chatId} is not a ChatGPT chat.`);
    await this.api("PATCH", `/backend-api/conversation/${id}`, { gizmo_id: projectId ? chatgptProjectId(projectId) : "" }, signal);
  }

  // ---------- account ----------

  async memories(signal?: AbortSignal): Promise<ChatGptMemory[]> {
    return parseMemories(await this.api("GET", "/backend-api/memories", undefined, signal));
  }

  async customInstructions(signal?: AbortSignal): Promise<ChatGptCustomInstructions> {
    return parseCustomInstructions(await this.api("GET", "/backend-api/user_system_messages", undefined, signal));
  }

  /** Deletes saved memories by id or by text they contain; returns the ones deleted. */
  async forgetMemories(keys: string[], signal?: AbortSignal): Promise<ChatGptMemory[]> {
    const memories = await this.memories(signal);
    const targets: ChatGptMemory[] = [];
    for (const key of keys.map((k) => k.trim()).filter(Boolean)) {
      const k = key.toLowerCase();
      const byId = memories.find((m) => m.id.toLowerCase() === k);
      const matches = byId ? [byId] : memories.filter((m) => m.content.toLowerCase().includes(k));
      if (!matches.length) throw new WebChatError(`No saved memory matches "${key}".`);
      if (matches.length > 1) throw new WebChatError(`"${key}" matches ${matches.length} memories; name one by id:\n${matches.map((m) => `${m.id}  ${m.content}`).join("\n")}`);
      if (!targets.includes(matches[0])) targets.push(matches[0]);
    }
    await deleteEach(targets, (m) => m.content, (memory) => this.api("DELETE", `/backend-api/memories/${encodeURIComponent(memory.id)}`, undefined, signal));
    return targets;
  }

  /** Changes the account's custom instructions (only the fields given). */
  async setCustomInstructions(change: Partial<ChatGptCustomInstructions>, signal?: AbortSignal): Promise<ChatGptCustomInstructions> {
    const body = customInstructionsPatch(change);
    if (!Object.keys(body).length) return this.customInstructions(signal);
    if (body.about_user_message !== undefined) {
      // Some accounts keep "about you" in the other field, which is the one read back.
      const now = await this.api<Record<string, unknown>>("GET", "/backend-api/user_system_messages", undefined, signal);
      if (!now?.about_user_message && now?.other_user_message) {
        body.other_user_message = body.about_user_message;
        delete body.about_user_message;
      }
    }
    return parseCustomInstructions(await this.api("PATCH", "/backend-api/user_system_messages", body, signal));
  }

  /** The apps (connectors) linked to the account, ChatGPT's own included. */
  async apps(signal?: AbortSignal): Promise<ChatGptApp[]> {
    return parseApps(await this.api("POST", "/backend-api/aip/connectors/links/list_accessible", { principals: [], link_refresh_strategy: "BLOCKING" }, signal));
  }

  /** The account's scheduled tasks, as the Scheduled page lists them (active, paused, finished). */
  async scheduledTasks(signal?: AbortSignal): Promise<ChatGptTask[]> {
    const out: ChatGptTask[] = [];
    for (const state of ["scheduled", "paused", "finished"]) {
      const res = await this.api("GET", `/backend-api/automations?filter=${state}&limit=50`, undefined, signal);
      for (const task of parseTasks(res, state)) if (!out.some((t) => t.id === task.id)) out.push(task);
    }
    return out;
  }

  /** A scheduled task by id or title. */
  private async findTask(key: string, signal?: AbortSignal): Promise<ChatGptTask> {
    const tasks = await this.scheduledTasks(signal);
    const k = key.trim().toLowerCase();
    const byId = tasks.find((t) => t.id.toLowerCase() === k);
    if (byId) return byId;
    const named = tasks.filter((t) => t.title.toLowerCase() === k);
    if (named.length > 1) {
      throw new WebChatError(`${named.length} scheduled tasks are called "${key}"; name one by id:\n${named.map((t) => `${t.id}  ${t.title}${t.schedule ? `  ${t.schedule}` : ""}`).join("\n")}`);
    }
    const found = named[0];
    if (!found) throw new WebChatError(`No scheduled task "${key}". Tasks: ${tasks.map((t) => t.title).join(", ") || "none"}.`);
    return found;
  }

  /** Pauses or resumes a scheduled task. */
  async setTaskActive(key: string, active: boolean, signal?: AbortSignal): Promise<ChatGptTask> {
    const task = await this.findTask(key, signal);
    await this.api("POST", "/backend-api/automations/set_status", { jawbone_id: task.id, is_enabled: active }, signal);
    return { ...task, active, state: active ? "scheduled" : "paused" };
  }

  async deleteTask(key: string, signal?: AbortSignal): Promise<ChatGptTask> {
    const task = await this.findTask(key, signal);
    await this.api("POST", "/backend-api/automations/remove", { automation_id: task.id }, signal);
    return task;
  }

  /** The task as ChatGPT keeps it (for a change that sends the whole task back). */
  private async taskRecord(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    for (const state of ["scheduled", "paused", "finished"]) {
      const res = await this.api<{ items?: Array<Record<string, unknown>> }>("GET", `/backend-api/automations?filter=${state}&limit=50`, undefined, signal);
      const found = (res?.items ?? []).find((t) => t.id === id);
      if (found) return found;
    }
    throw new WebChatError(`ChatGPT: the scheduled task ${id} is gone.`);
  }

  /** Creates a scheduled task, as the Scheduled page's form does. */
  async createTask(input: { title: string; prompt: string; schedule: TaskSchedule; timezone?: string }, signal?: AbortSignal): Promise<ChatGptTask> {
    const timezone = input.timezone || localTimeZone();
    const problem = scheduleProblem(input.schedule, timezone);
    if (problem) throw new WebChatError(problem);
    const saved = await this.api("POST", "/backend-api/automations/save", {
      default_timezone: timezone,
      email_enabled: false,
      is_enabled: true,
      jawbone_id: null,
      notifications_enabled: true,
      prompt: input.prompt.trim(),
      title: input.title.trim(),
      schedule: scheduleIcs(input.schedule, timezone),
      timing_mode: timingModeFor(input.schedule.repeat),
    }, signal);
    const task = parseTasks({ items: [saved] }, "scheduled")[0];
    if (!task) throw new WebChatError("ChatGPT did not create the scheduled task.");
    return task;
  }

  /** Changes a task's title, prompt or schedule; a schedule change keeps the parts not given. */
  async updateTask(key: string, change: { title?: string; prompt?: string; schedule?: Partial<TaskSchedule>; timezone?: string }, signal?: AbortSignal): Promise<ChatGptTask> {
    const task = await this.findTask(key, signal);
    const raw = await this.taskRecord(task.id, signal);
    const timezone = change.timezone || task.timezone || localTimeZone();
    const given = Object.fromEntries(Object.entries(change.schedule ?? {}).filter(([, v]) => v !== undefined)) as Partial<TaskSchedule>;
    const rescheduled = Object.keys(given).length > 0 || Boolean(change.timezone);
    let schedule = task.ics;
    let timing = typeof raw.timing_mode === "number" ? raw.timing_mode
      : ({ exact_schedule: 0, flexible_schedule: 1, condition_watch: 2 } as Record<string, number>)[String(raw.timing_mode)] ?? 1;
    if (rescheduled) {
      const current = scheduleOf(task.ics);
      // A frequency that cannot be written back (yearly, "the first Monday of a month") is not swapped for another.
      const weekdays = current.repeat !== "weekly" && current.days !== undefined && !(current.repeat === "monthly" && given.day !== undefined);
      if (!given.repeat && (!current.repeat || weekdays || scheduleLoses(task.ics, given))) {
        throw new WebChatError(`"${task.title}" repeats in a way this change cannot keep (${task.schedule || "no readable schedule"}). Give repeat (once, hourly, daily, weekly or monthly) as well, or change it on ChatGPT's Scheduled page.`);
      }
      // A task that becomes a one-off runs on the date given (or the next time it comes), not its old first day.
      // So does a one-off given a new time on a day whose time has passed.
      const spent = current.repeat === "once" && !given.date && given.time !== undefined &&
        Boolean(scheduleProblem({ ...current, time: given.time } as TaskSchedule, timezone));
      const base = spent || (given.repeat === "once" && current.repeat !== "once") ? { ...current, date: undefined } : current;
      const merged = { repeat: "daily", time: "09:00", ...base, ...given } as TaskSchedule;
      const problem = scheduleProblem(merged, timezone);
      if (problem) throw new WebChatError(problem);
      schedule = scheduleIcs(merged, timezone);
      timing = timingModeFor(merged.repeat);
    }
    const saved = await this.api("POST", "/backend-api/automations/save", {
      default_timezone: timezone,
      email_enabled: raw.email_enabled === true,
      is_enabled: raw.is_enabled !== false,
      jawbone_id: task.id,
      notifications_enabled: raw.notifications_enabled !== false,
      prompt: (change.prompt ?? task.prompt).trim(),
      title: (change.title ?? task.title).trim(),
      emoji: raw.display_emoji ?? null,
      schedule,
      timing_mode: timing,
    }, signal);
    return parseTasks({ items: [saved] }, task.state)[0] ?? task;
  }

  /** Runs a scheduled task now (the run posts to the task's chat); returns the task as it is after the start. */
  async runTask(key: string, signal?: AbortSignal): Promise<ChatGptTask> {
    const task = await this.findTask(key, signal);
    await this.api("POST", `/backend-api/automation/${encodeURIComponent(task.id)}/run`, { idempotency_key: randomUUID() }, signal);
    // A task's chat is made by its first run.
    for (let i = 0; i < 5 && !task.chatId; i++) {
      await sleep(2_000);
      const now = (await this.scheduledTasks(signal)).find((t) => t.id === task.id);
      if (now?.chatId) return now;
    }
    return task;
  }

  // ---------- files and images ----------

  /** Keeps a file for the next turn that lists it: ChatGPT uploads files from the composer when the turn is sent. */
  async uploadFile(file: { name: string; mime: string; data: Buffer; signal?: AbortSignal }): Promise<UploadedFile> {
    const id = `chatgpt-file:${randomUUID()}`;
    this.pendingFiles.set(id, { name: file.name, mime: file.mime, data: file.data });
    return { id, url: id, name: file.name, fileType: file.mime, size: file.data.length };
  }

  private takeFiles(params: TurnParams): Array<{ name: string; mime: string; data: Buffer }> {
    const out: Array<{ name: string; mime: string; data: Buffer }> = [];
    for (const f of params.files ?? []) {
      const key = f.id && this.pendingFiles.has(f.id) ? f.id : f.url;
      const file = this.pendingFiles.get(key);
      if (!file) throw new WebChatError(`ChatGPT: the file ${f.name} was not prepared in this process; attach it again.`);
      this.pendingFiles.delete(key);
      out.push(file);
    }
    return out;
  }

}

/** This computer's time zone, which new scheduled tasks use unless told otherwise. */
function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** CHATGPT_DEBUG_STREAM=<file>: appends the raw reply stream (local debugging only; it holds the reply text). */
function debugStream(text: string): void {
  const file = process.env.CHATGPT_DEBUG_STREAM?.trim();
  if (!file) return;
  try {
    fs.appendFileSync(file, text);
  } catch {
    // debugging only
  }
}
