import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { acquireBrowser, type AcquiredBrowser } from "../browser/broker.js";
import {
  BrowserTabRegistry,
  findSessionTab,
  openSessionTab,
  runBrowserAction,
  type BrowserActionResult,
} from "../qwen/browser-tool.js";
import { currentAccount, getHarnessPaths, type QwenModelInfo } from "../config.js";
import { AuthRequiredError, QwenApiError } from "../errors.js";
import type {
  QwenAuthStatus,
  QwenBackend,
  QwenChatType,
  QwenStreamCallbacks,
  QwenStreamTurnParams,
  QwenTurnResult,
} from "../qwen/protocol.js";
import { GeminiReplyStream, isCannedReply, type GeminiReplyFrame } from "./frames.js";
import { GEMINI_DEFAULT_MODEL, GEMINI_MODELS, geminiModelInfos } from "./models.js";

export { GEMINI_DEFAULT_MODEL, GEMINI_MODELS } from "./models.js";

export const GEMINI_ORIGIN = "https://gemini.google.com";

/** Prefix of chat ids handed out before Gemini has created the conversation. */
const NEW_CHAT_PREFIX = "new:";

/** Tools that need a Qwen Web account; a Gemini session does not offer them. */
const QWEN_ONLY_TOOLS = ["qwen_web", "generate_image", "ask_qwen", "qwen_account", "qwen_projects"];

/** The harness marks its own gemini.google.com tab with this window.name. */
const HARNESS_TAB_NAME = "gemini-web-harness";

const SELECTORS = {
  composer: 'rich-textarea [contenteditable="true"], [role="textbox"][contenteditable="true"]',
} as const;

/** In-page finders, by visible label (the UI language follows the Google account). */
const FIND = {
  send: `(document.querySelector('button.send-button:not([disabled])') || [...document.querySelectorAll('button')].find(b => /^(send message|отправить)/i.test(b.getAttribute('aria-label') || '')))`,
  stop: `[...document.querySelectorAll('button')].find(b => /^(stop response|остановить)/i.test(b.getAttribute('aria-label') || ''))`,
  picker: `[...document.querySelectorAll('button')].find(b => /mode picker|выбор режима/i.test(b.getAttribute('aria-label') || ''))`,
  upsell: `[...document.querySelectorAll('[role="dialog"], mat-dialog-container')].find(d => /unlock more models|upgrade/i.test(d.innerText || ''))`,
} as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** No reply data for this long while the page still shows the reply as running. */
const STALL_MS = 90_000;
/** No reply at all for this long after sending. */
const NO_START_MS = 45_000;

/** Gemini stopped sending a reply it had started (or never started one). */
class GeminiStallError extends QwenApiError {
  constructor(message: string, readonly conversationId?: string) {
    super(message);
  }
}

function showWindow(): boolean {
  return /^(1|true|yes)$/i.test(process.env.GEMINI_SHOW_WINDOW?.trim() ?? "");
}

export function geminiChatUrl(chatId: string): string {
  return chatId.startsWith("c_") ? `${GEMINI_ORIGIN}/app/${chatId.slice(2)}` : `${GEMINI_ORIGIN}/app`;
}

interface TurnState {
  startedAt: number;
  /** When the last frame of this reply arrived (or the turn started). */
  lastDataAt: number;
  /** Whether any frame of this reply arrived. */
  started: boolean;
  frames: GeminiReplyFrame[];
  onFrames: () => void;
}

/** A WebChannel downstream being read. */
interface Downstream {
  stream: GeminiReplyStream;
  decoder: TextDecoder;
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
export class GeminiBackend implements QwenBackend {
  readonly kind = "browser" as const;
  readonly provider = "gemini" as const;
  readonly account: string;
  readonly excludedTools: ReadonlySet<string> = new Set(QWEN_ONLY_TOOLS);

  private readonly cdpUrl?: string;
  private acquired: AcquiredBrowser | null = null;
  private connecting?: Promise<AcquiredBrowser>;
  private page?: Page;
  private cdp?: CDPSession;
  private turn?: TurnState;
  /** Open downstreams. The page opens the next one before the next turn starts. */
  private readonly downstreams = new Map<string, Downstream>();
  /** Responses already returned; their late frames (title and so on) are ignored. */
  private readonly finishedResponses = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private mouse = { x: 420 + Math.random() * 200, y: 320 + Math.random() * 120 };
  private readonly sessionTabs = new Map<string, Page>();
  /** The model Gemini last reported, to mention it only when it changes. */
  private lastModel?: string;

  constructor(opts?: { cdpUrl?: string; account?: string }) {
    this.cdpUrl = opts?.cdpUrl;
    this.account = opts?.account ?? currentAccount();
  }

  chatUrl(chatId: string): string {
    return geminiChatUrl(chatId);
  }

  // ---------- browser and tab ----------

  private async ensureBrowser(opts?: { visible?: boolean; initialUrl?: string }): Promise<AcquiredBrowser> {
    if (this.acquired?.browser.isConnected()) return this.acquired;
    this.connecting ??= acquireBrowser({
      cdpUrl: this.cdpUrl,
      headless: false,
      initialUrl: opts?.initialUrl ?? `${GEMINI_ORIGIN}/app`,
      account: this.account,
    }).then(async (acquired) => {
      this.acquired = acquired;
      acquired.browser.on("disconnected", () => {
        this.acquired = null;
        this.page = undefined;
        this.cdp = undefined;
      });
      if (acquired.launchedNew && !opts?.visible && !showWindow()) {
        await this.minimizeWindow(acquired).catch(() => {});
      }
      return acquired;
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** Keeps the harness Chrome off the screen; the page still renders and gets input. */
  private async minimizeWindow(acquired: AcquiredBrowser): Promise<void> {
    const context = acquired.browser.contexts()[0];
    const page = context?.pages()[0];
    if (!page) return;
    const pageSession = await context.newCDPSession(page);
    const { targetInfo } = await pageSession.send("Target.getTargetInfo");
    await pageSession.detach().catch(() => {});
    const browserSession = await acquired.browser.newBrowserCDPSession();
    const { windowId } = await browserSession.send("Browser.getWindowForTarget", { targetId: targetInfo.targetId });
    await browserSession.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await browserSession.detach().catch(() => {});
  }

  private async findTab(context: BrowserContext): Promise<Page | undefined> {
    const candidates = context.pages().filter((p) => !p.isClosed() && p.url().startsWith(GEMINI_ORIGIN));
    for (const page of candidates) {
      const name = await page.evaluate(() => window.name).catch(() => "");
      if (name === HARNESS_TAB_NAME) return page;
    }
    return candidates[0];
  }

  /** The harness's gemini.google.com tab, with focus emulation and network observation. */
  private async ensurePage(): Promise<{ page: Page; cdp: CDPSession }> {
    if (this.page && !this.page.isClosed() && this.cdp) return { page: this.page, cdp: this.cdp };
    const acquired = await this.ensureBrowser();
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    let page = await this.findTab(context);
    if (!page) {
      page = await context.newPage();
      await page.goto(`${GEMINI_ORIGIN}/app`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    await page.evaluate((name) => { window.name = name; }, HARNESS_TAB_NAME).catch(() => {});
    const cdp = await context.newCDPSession(page);
    // A minimized window is hidden and unfocused; the composer only takes
    // input while the page believes it has focus.
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Network.enable", { maxTotalBufferSize: 64_000_000, maxResourceBufferSize: 32_000_000 });
    cdp.on("Network.requestWillBeSent", (event) => this.onRequest(event));
    cdp.on("Network.responseReceived", (event) => void this.onResponse(event));
    cdp.on("Network.dataReceived", (event) => this.onData(event));
    cdp.on("Network.loadingFinished", (event) => this.downstreams.delete(event.requestId));
    cdp.on("Network.loadingFailed", (event) => this.downstreams.delete(event.requestId));
    this.page = page;
    this.cdp = cdp;
    return { page, cdp };
  }

  // ---------- reply stream ----------

  private onRequest(event: { requestId: string; request: { url: string; method: string } }): void {
    const { url, method } = event.request;
    // The downstream of the WebChannel session carries the reply.
    if (method === "GET" && url.includes("/v1/processSession") && url.includes("RID=rpc")) {
      this.downstreams.set(event.requestId, { stream: new GeminiReplyStream(), decoder: new TextDecoder() });
    }
  }

  private async onResponse(event: { requestId: string }): Promise<void> {
    const downstream = this.downstreams.get(event.requestId);
    if (!downstream || !this.cdp) return;
    try {
      const { bufferedData } = await this.cdp.send("Network.streamResourceContent", { requestId: event.requestId });
      if (bufferedData) this.feed(downstream, Buffer.from(bufferedData, "base64"));
    } catch {
      // The response finished before streaming could start.
    }
  }

  private onData(event: { requestId: string; data?: string }): void {
    const downstream = this.downstreams.get(event.requestId);
    if (downstream && event.data) this.feed(downstream, Buffer.from(event.data, "base64"));
  }

  private feed(downstream: Downstream, bytes: Uint8Array): void {
    const frames = downstream.stream.push(downstream.decoder.decode(bytes, { stream: true }));
    const turn = this.turn;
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
  private async click(cdp: CDPSession, page: Page, finder: string, what: string): Promise<void> {
    const r = await this.rect(page, finder);
    if (!r || r.w === 0) throw new QwenApiError(`Gemini Web: ${what} is not on the page.`);
    const tx = r.x + r.w * (0.3 + Math.random() * 0.4);
    const ty = r.y + r.h * (0.3 + Math.random() * 0.4);
    const from = this.mouse;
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
    this.mouse = { x: tx, y: ty };
    await sleep(60 + Math.random() * 110);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tx, y: ty, button: "left", clickCount: 1 });
    await sleep(45 + Math.random() * 70);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tx, y: ty, button: "left", clickCount: 1 });
  }

  private async waitFor(page: Page, finder: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await page.evaluate(`!!(${finder})`).catch(() => false)) return true;
      await sleep(150);
    }
    return false;
  }

  private async composerText(page: Page): Promise<string> {
    return page.evaluate((sel) => (document.querySelector(sel) as HTMLElement | null)?.innerText ?? "", SELECTORS.composer).catch(() => "");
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
      if (/accounts\.google\.com/.test(page.url())) throw new AuthRequiredError(signInMessage());
      throw new QwenApiError(`Gemini Web: the chat page did not load (${page.url()}).`);
    }
    // The model picker renders after the composer; wait for the app to settle.
    await this.waitFor(page, FIND.picker, 10_000);
    await sleep(500);
  }

  private async currentModelLabel(page: Page): Promise<string | undefined> {
    const label = await page.evaluate(`(() => { const b = ${FIND.picker}; return b ? b.getAttribute('aria-label') : null; })()`).catch(() => null) as string | null;
    return label?.match(/currently\s+(.+)$/i)?.[1]?.trim();
  }

  /** Picks the model in the composer's model picker when another one is selected. */
  private async selectModel(cdp: CDPSession, page: Page, modelId: string): Promise<void> {
    const model = GEMINI_MODELS.find((m) => m.id === modelId);
    if (!model) throw new QwenApiError(`Unknown Gemini model "${modelId}". Available: ${GEMINI_MODELS.map((m) => m.id).join(", ")}.`);
    const current = await this.currentModelLabel(page);
    if (current && current.toLowerCase().endsWith(model.label.toLowerCase())) return;
    await this.click(cdp, page, FIND.picker, "the model picker");
    const item = `[...document.querySelectorAll('[role="menuitemradio"]')].find(el => new RegExp('\\\\b${model.label}\\\\b', 'i').test(el.innerText || ''))`;
    if (!(await this.waitFor(page, item, 4_000))) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new QwenApiError(`Gemini Web: the model picker has no "${model.label}".`);
    }
    const disabled = await page.evaluate(`(${item}).getAttribute('aria-disabled') === 'true'`).catch(() => false);
    if (disabled) {
      await page.keyboard.press("Escape").catch(() => {});
      const signedIn = (await this.checkAuthStatus().catch(() => undefined))?.reason === undefined;
      throw new QwenApiError(signedIn
        ? `${model.name} is not available on this Google account (it needs a Google AI plan). Use ${GEMINI_DEFAULT_MODEL}.`
        : `${model.name} needs a signed-in Google account: run \`gemini-web login\`, or use ${GEMINI_DEFAULT_MODEL}.`);
    }
    await this.click(cdp, page, item, `the ${model.label} model`);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (await page.evaluate(`!!(${FIND.upsell})`).catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        throw new QwenApiError(`${model.name} needs a Google AI plan on this account. Use ${GEMINI_DEFAULT_MODEL}.`);
      }
      if ((await this.currentModelLabel(page))?.toLowerCase().endsWith(model.label.toLowerCase())) return;
    }
    await page.keyboard.press("Escape").catch(() => {});
    throw new QwenApiError(`Gemini Web: could not switch the model to ${model.name}.`);
  }

  // ---------- QwenBackend ----------

  async checkAuthStatus(): Promise<QwenAuthStatus> {
    const { page } = await this.ensurePage();
    if (/accounts\.google\.com/.test(page.url())) return { authenticated: false, reason: signInMessage() };
    const state = await page.evaluate(() => ({
      signedIn: Boolean(document.querySelector('a[aria-label^="Google Account"], a[aria-label^="Аккаунт Google"]')),
      composer: Boolean(document.querySelector('rich-textarea, [role="textbox"]')),
    }));
    if (state.signedIn) return { authenticated: true };
    if (state.composer) {
      return { authenticated: true, reason: "Not signed in: Gemini answers without an account, with fewer models and lower limits. Run `gemini-web login` to sign in." };
    }
    return { authenticated: false, reason: signInMessage() };
  }

  /** Opens the harness Chrome with a window on Google's sign-in page. */
  async openLoginWindow(): Promise<{ url: string }> {
    const url = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(`${GEMINI_ORIGIN}/app`)}`;
    const acquired = await this.ensureBrowser({ visible: true, initialUrl: url });
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const page = context.pages().find((p) => !p.isClosed()) ?? await context.newPage();
    if (!/accounts\.google\.com|gemini\.google\.com/.test(page.url())) await page.goto(url).catch(() => {});
    await page.bringToFront().catch(() => {});
    return { url };
  }

  async listModels(): Promise<QwenModelInfo[]> {
    return geminiModelInfos();
  }

  async createChat(_modelId: string, chatType: QwenChatType = "t2t"): Promise<string> {
    if (chatType !== "t2t") throw new QwenApiError(`Gemini Web: ${chatType} chats are not supported yet.`);
    // Gemini creates the conversation with its first message.
    return `${NEW_CHAT_PREFIX}${randomUUID()}`;
  }

  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    // One tab serves every turn, so turns of parallel sessions take turns.
    const run = this.queue.then(() => this.streamTurnOnce(params, callbacks, signal));
    this.queue = run.catch(() => {});
    return run;
  }

  private async streamTurnOnce(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    signal?.throwIfAborted();
    if (params.files?.length) throw new QwenApiError("Gemini Web: file attachments are not supported yet.");
    if (params.chatType && params.chatType !== "t2t") throw new QwenApiError(`Gemini Web: ${params.chatType} is not supported yet.`);
    const { page, cdp } = await this.ensurePage();
    let chatId = params.chatId;
    // Gemini Web sometimes stalls on a reply, which its own page recovers from
    // when the message is sent again; do that once.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.sendAndCollect(page, cdp, { ...params, chatId }, callbacks, signal);
      } catch (err) {
        if (!(err instanceof GeminiStallError) || attempt >= 2 || signal?.aborted) throw err;
        await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
        await sleep(1500);
        if (err.conversationId) chatId = err.conversationId;
        callbacks.onNotice?.("Gemini Web stopped sending the reply; sending the message again.");
      }
    }
  }

  private async sendAndCollect(
    page: Page,
    cdp: CDPSession,
    params: QwenStreamTurnParams,
    callbacks: QwenStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<QwenTurnResult> {
    await this.openChat(page, params.chatId);
    await this.selectModel(cdp, page, params.model);
    signal?.throwIfAborted();

    let wake: () => void = () => {};
    const turn: TurnState = {
      startedAt: Date.now(),
      lastDataAt: Date.now(),
      started: false,
      frames: [],
      onFrames: () => wake(),
    };

    // Type the prompt: click into the composer, insert the text, click send.
    await this.click(cdp, page, `document.querySelector('${SELECTORS.composer.replace(/'/g, "\\'")}')`, "the prompt box");
    await sleep(150);
    await cdp.send("Input.insertText", { text: params.content });
    if (!(await this.composerText(page)).trim()) {
      throw new QwenApiError("Gemini Web: the prompt did not reach the composer.");
    }
    if (!(await this.waitFor(page, FIND.send, 5_000))) throw new QwenApiError("Gemini Web: the send button did not appear.");
    await sleep(250 + Math.random() * 350);
    this.turn = turn;
    try {
      await this.click(cdp, page, FIND.send, "the send button");
      return await this.collectReply(page, turn, params, callbacks, signal, (fn) => { wake = fn; });
    } finally {
      this.turn = undefined;
    }
  }

  private async collectReply(
    page: Page,
    turn: TurnState,
    params: QwenStreamTurnParams,
    callbacks: QwenStreamCallbacks,
    signal: AbortSignal | undefined,
    setWake: (fn: () => void) => void,
  ): Promise<QwenTurnResult> {
    let conversationId: string | undefined;
    let responseId: string | undefined;
    let text = "";
    let thought = "";
    let model: string | undefined;
    let done = false;
    let announced = false;
    let lastTitle: string | undefined;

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
        if (frame.text !== undefined && frame.text !== text) {
          // Each frame repeats the whole reply; pass on what is new.
          if (frame.text.startsWith(text)) callbacks.onTextDelta?.(frame.text.slice(text.length));
          text = frame.text;
        }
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
          await page.evaluate(`(() => { const b = ${FIND.stop}; b && b.click(); })()`).catch(() => {});
          if (responseId) this.finishedResponses.add(responseId);
          return { chatId: conversationId ?? params.chatId, responseId, thought, answer: text, aborted: true };
        }
        if (done) break;
        const quiet = Date.now() - turn.lastDataAt;
        if (!turn.started && quiet > NO_START_MS) {
          throw new GeminiStallError(`Gemini Web did not start a reply within ${NO_START_MS / 1000}s. If it keeps happening, look at the page: run \`gemini-web login\`.`);
        }
        if (turn.started && quiet > 3_000 && text) {
          // No completion marker, but the page shows the reply as finished.
          const busy = await page.evaluate(`!!(${FIND.stop})`).catch(() => true);
          if (!busy) break;
        }
        if (turn.started && quiet > STALL_MS) {
          throw new GeminiStallError(`Gemini Web stopped sending the reply (no data for ${STALL_MS / 1000}s).`, conversationId);
        }
        if (Date.now() > hardDeadline) throw new QwenApiError("Gemini Web reply took longer than 15 minutes.");
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    // The chat title and other trailing frames follow the reply; they are not needed.
    if (responseId) this.finishedResponses.add(responseId);
    if (isCannedReply(text)) {
      callbacks.onNotice?.(
        `Gemini answered with a stock refusal (${JSON.stringify(text.trim().slice(0, 80))}). ` +
          "It sometimes does this for automated-looking requests; sending again or starting a new chat usually helps.",
      );
    }
    if (model && model !== this.lastModel) callbacks.onNotice?.(`Gemini model: ${model}`);
    this.lastModel = model ?? this.lastModel;
    return { chatId: conversationId ?? params.chatId, responseId, thought, answer: text };
  }

  async renderPage(url: string, signal?: AbortSignal): Promise<{ title: string; text: string; status?: number }> {
    const acquired = await this.ensureBrowser();
    const context = acquired.browser.contexts()[0] ?? await acquired.browser.newContext();
    const page = await context.newPage();
    const onAbort = () => void page.close().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
      signal?.throwIfAborted();
      const { title, text } = await page.evaluate(() => ({ title: document.title, text: document.body?.innerText ?? "" }));
      return { title, text, status: response?.status() };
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
      if ((!page || page.isClosed()) && create) page = await openSessionTab(context, registry, key);
      if (page && !page.isClosed()) this.sessionTabs.set(key, page);
      else this.sessionTabs.delete(key);
      return page;
    }, args);
  }

  async close(): Promise<void> {
    await this.cdp?.detach().catch(() => {});
    this.cdp = undefined;
    this.page = undefined;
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

function signInMessage(): string {
  return "Sign in to Google for Gemini Web: run `gemini-web login` and sign in in the Chrome window.";
}
