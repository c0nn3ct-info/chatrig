import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeGeminiAccountTool } from "../src/agent/gemini-account-tools.js";
import { getHarnessPaths } from "../src/config.js";
import { AuthRequiredError } from "../src/errors.js";
import { GeminiBackend } from "../src/gemini/backend.js";
import { cleanReplyText, couldBeCannedReply, GeminiReplyStream, isCannedReply } from "../src/gemini/frames.js";
import { geminiLimitReached, parseGeminiUsage } from "../src/gemini/limits.js";
import { parseSchedules, scheduleUpdateRequest } from "../src/gemini/rpc.js";

// The backend runs against a fake page: the in-page finders are evaluated against a fake DOM,
// typing and clicking change it, and replies are fed in as the bytes of the reply stream.

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bugs-gemini-"));
  vi.stubEnv("CHATRIG_HOME", home);
  vi.stubEnv("CHATRIG_PROVIDER", "gemini");
  vi.stubEnv("GEMINI_DEBUG_FRAMES", "");
  fs.mkdirSync(getHarnessPaths("default").accountHome, { recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const APP = "https://gemini.google.com/app";

interface FakeButton {
  label: string;
  click: () => void;
}

class FakePage {
  composer = "";
  /** The text of each model-response on the page. */
  replies: string[] = [];
  buttons: FakeButton[] = [];
  /** What went to the page, in order. */
  log: string[] = [];
  /** The messages that left the composer. */
  sent: string[] = [];
  /** The UI language the page declares. */
  lang = "en";
  name = "";
  closed = false;
  private selected = false;
  private readonly closeHandlers: Array<() => void> = [];

  constructor(public address = APP) {}

  url = () => this.address;
  isClosed = () => this.closed;
  on = (event: string, handler: () => void) => {
    if (event === "close") this.closeHandlers.push(handler);
  };
  close = async () => {
    this.closed = true;
    for (const handler of this.closeHandlers) handler();
  };
  goto = async (url: string) => {
    this.log.push(`goto ${url}`);
    this.address = url;
  };
  reload = async () => {
    this.log.push("reload");
  };
  keyboard = {
    press: async (key: string) => {
      this.log.push(`press ${key}`);
      if (key === "ControlOrMeta+A") this.selected = true;
      if (key === "Backspace" && this.selected) this.composer = "";
      if (key !== "ControlOrMeta+A") this.selected = false;
    },
  };

  button(label: string, click: () => void = () => {}): void {
    this.buttons.push({ label, click });
  }

  private document() {
    const element = (b: FakeButton) => ({
      getAttribute: (name: string) => (name === "aria-label" ? b.label : null),
      innerText: b.label,
      offsetWidth: 10,
      dataset: {},
      click: b.click,
    });
    const response = (text: string) => ({ innerText: text, querySelector: () => null, querySelectorAll: () => [] });
    return {
      documentElement: { lang: this.lang },
      querySelector: (selector: string) => (selector.includes("contenteditable") ? { innerText: this.composer } : selector.startsWith("button.send-button") ? { offsetWidth: 10 } : null),
      querySelectorAll: (selector: string) => (selector === "button" ? this.buttons.map(element) : selector === "model-response" ? this.replies.map(response) : []),
    };
  }

  evaluate = async (script: unknown, arg?: unknown): Promise<unknown> => {
    if (typeof script === "function") {
      const source = script.toString();
      if (source.includes("window.name =")) return void (this.name = String(arg));
      if (source.includes("window.name")) return this.name;
      return (new Function("document", `return (${source})`)(this.document()) as (a: unknown) => unknown)(arg);
    }
    return new Function("document", `return (${String(script)})`)(this.document());
  };
}

type Hidden = Record<string, any>;

interface Turn {
  backend: GeminiBackend;
  hidden: Hidden;
  page: FakePage;
  cdp: { send: (method: string, params?: { text?: string }) => Promise<unknown>; on: () => void; detach: () => Promise<void> };
  lane: Hidden;
  /** Feeds a reply snapshot through the reply stream decoder. */
  reply(text: string, opts?: { id?: string; done?: boolean; images?: string[] }): void;
}

function packet(text: string, opts: { id?: string; done?: boolean; images?: string[] }): Buffer {
  const payload = JSON.stringify({ data: { generate: {
    conversationId: "c_abc",
    requestId: opts.id ?? "r_1",
    turn: { response: {
      finalResponse: opts.done === true,
      selectedResponseId: "rc",
      modelResponses: [{ responseId: "rc", textResponse: { text }, images: opts.images ?? [] }],
    } },
  } } });
  const body = JSON.stringify([[1, [{ event: { payloadJson: payload } }]]]);
  return Buffer.from(`${body.length}\n${body}`);
}

/** A backend whose one tab is a fake page, with the composer's model and tool steps left out. */
function setup(): Turn {
  const backend = new GeminiBackend({ account: "default", headless: true });
  const hidden = backend as unknown as Hidden;
  const page = new FakePage();
  const cdp = {
    send: async (method: string, params?: { text?: string }) => {
      if (method === "Input.insertText") {
        page.composer += params?.text ?? "";
        page.log.push("insert");
      }
      return {};
    },
    on: () => {},
    detach: async () => {},
  };
  const lane: Hidden = { page, cdp, busy: true, downstreams: new Map(), mouse: { x: 0, y: 0 } };
  hidden.laneByPage.set(page, lane);
  for (const step of ["openChat", "selectModel", "selectThinking", "disableTools", "enableTool", "attachFiles", "useTaskMode", "dismissDialogs"]) {
    vi.spyOn(hidden, step).mockResolvedValue(undefined);
  }
  vi.spyOn(hidden, "signInExpired").mockResolvedValue(false);
  vi.spyOn(hidden, "limitError").mockResolvedValue(undefined);
  vi.spyOn(hidden, "click").mockImplementation(async (...args: unknown[]) => {
    const what = String(args[3]);
    page.log.push(`click ${what}`);
    if (what === "the send button") {
      page.sent.push(page.composer);
      page.composer = "";
    }
  });
  const reply: Turn["reply"] = (text, opts = {}) => {
    hidden.feed(lane, { stream: new GeminiReplyStream(), decoder: new TextDecoder() }, packet(text, opts));
  };
  return { backend, hidden, page, cdp, lane, reply };
}

const params = (extra: Record<string, unknown> = {}) => ({
  chatId: "c_abc", parentId: null, model: "gemini-auto", content: "Hello", thinking: "auto" as const, autoSearch: false, ...extra,
});

/** Watches a promise while fake time passes. */
function watch<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: Error } = { done: false };
  promise.then((value) => Object.assign(state, { done: true, value }), (error: Error) => Object.assign(state, { done: true, error }));
  return state;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function finish<T>(state: ReturnType<typeof watch<T>>, limitMs = 200_000): Promise<ReturnType<typeof watch<T>>> {
  for (let waited = 0; !state.done && waited < limitMs; waited += 500) await pass(500);
  expect(state.done).toBe(true);
  return state;
}

/** Runs one turn (with its retry), collecting what was streamed. */
function run(t: Turn, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
  const deltas: string[] = [];
  const notices: string[] = [];
  const state = watch(t.hidden.streamTurnOnce(t.lane, params(extra), { onTextDelta: (d: string) => deltas.push(d), onNotice: (n: string) => notices.push(n) }, signal) as Promise<any>);
  return { state, deltas, notices };
}

describe("sending a turn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("counts the no-reply time from the send, not from the upload", async () => {
    const t = setup();
    t.hidden.attachFiles.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 60_000)));
    const file = await t.backend.uploadFile({ name: "a.txt", mime: "text/plain", data: Buffer.from("a") });
    const { state } = run(t, { files: [{ id: file.id, url: file.url, name: file.name }] });
    await pass(65_000);
    t.reply("Done.", { done: true });
    await finish(state);
    expect(t.page.sent).toEqual(["Hello"]);
    expect(state.value?.answer).toBe("Done.");
  });

  it("clears what an earlier send left in the composer", async () => {
    const t = setup();
    t.page.composer = "An old prompt";
    const { state } = run(t);
    await pass(5_000);
    t.reply("Hi.", { done: true });
    await finish(state);
    expect(t.page.sent).toEqual(["Hello"]);
  });

  it("leaves an empty composer alone", async () => {
    const t = setup();
    const { state } = run(t);
    await pass(5_000);
    t.reply("Hi.", { done: true });
    await finish(state);
    expect(t.page.log.filter((l) => l.startsWith("press"))).toEqual([]);
  });

  it("clears the composer before typing an answer to a task", async () => {
    const t = setup();
    t.page.composer = "left over";
    vi.spyOn(t.hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(t.hidden, "taskState").mockResolvedValue({ responses: 1, status: "Waiting for your input", ended: false, waiting: true, options: [], question: "Which?", text: "" });
    vi.spyOn(t.hidden, "followTask").mockImplementation(async (_page: unknown, first: unknown) => first);
    const { state } = run(t, { webTool: "task", taskAnswer: "Bob", taskChatId: "c_abc", content: "Bob" });
    await finish(state);
    expect(t.page.sent).toEqual(["Bob"]);
  });

  it("does not send a turn cancelled during the upload, and drops its files from the composer", async () => {
    const t = setup();
    const cancel = new AbortController();
    t.hidden.attachFiles.mockImplementation(async () => cancel.abort());
    const file = await t.backend.uploadFile({ name: "a.txt", mime: "text/plain", data: Buffer.from("a") });
    const { state } = run(t, { files: [{ id: file.id, url: file.url, name: file.name }] }, cancel.signal);
    await finish(state);
    expect(t.page.sent).toEqual([]);
    expect(state.error?.name).toBe("AbortError");
    expect(t.page.log).toContain("reload");
  });

  it("does not send a turn cancelled while the prompt is typed", async () => {
    const t = setup();
    const cancel = new AbortController();
    const send = t.cdp.send;
    t.cdp.send = async (method, p) => {
      if (method === "Input.insertText") cancel.abort();
      return send(method, p);
    };
    const { state } = run(t, {}, cancel.signal);
    await finish(state);
    expect(t.page.sent).toEqual([]);
    expect(state.error?.name).toBe("AbortError");
    expect(t.page.log).not.toContain("reload");
  });

  it("reads Gemini's error only from a reply added after the send", async () => {
    const t = setup();
    t.page.replies = ["The buffer holds one page (1024)"];
    const { state } = run(t);
    await finish(state);
    expect(state.error?.message).toContain("did not start a reply");
  });

  it("still reports an error the page shows as the reply", async () => {
    const t = setup();
    t.page.replies = ["An earlier reply."];
    const { state } = run(t);
    await pass(5_000);
    t.page.replies.push("Gemini isn't available in your region yet. (1060)");
    await finish(state);
    expect(state.error?.message).toBe("Gemini Web: Gemini isn't available in your region yet. (1060)");
    expect(t.page.sent).toHaveLength(1);
  });
});

describe("the streamed reply", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  async function stream(...snapshots: string[]) {
    const t = setup();
    const r = run(t);
    await pass(5_000);
    const seen: string[] = [];
    for (const [i, text] of snapshots.entries()) {
      t.reply(text, { done: i === snapshots.length - 1 });
      await pass(1);
      seen.push(r.deltas.join(""));
    }
    await finish(r.state);
    return { seen, streamed: r.deltas.join(""), answer: r.state.value?.answer as string };
  }

  it("holds back a citation that is still arriving", async () => {
    const { seen, streamed, answer } = await stream("Paris ", "Paris [cite", "Paris [cite: 1", "Paris [cite: 1] is big.");
    expect(seen.slice(0, 3)).toEqual(["Paris", "Paris", "Paris"]);
    expect(streamed).toBe("Paris is big.");
    expect(answer).toBe("Paris is big.");
  });

  it("holds back an autolink that is still arriving", async () => {
    const { streamed } = await stream("See [https://a.com](https://a", "See [https://a.com](https://a.com) now.");
    expect(streamed).toBe("See https://a.com now.");
  });

  it("holds back a placeholder and a widget that are still arriving", async () => {
    expect((await stream("Weather:\nhttp://googleuserc", "Weather:\nhttp://googleusercontent.com/card_content/0\nRain.")).streamed).toBe("Weather:\nRain.");
    expect((await stream('Say <TextBox text="a < b', 'Say <TextBox text="a < b"/> aloud.')).streamed).toBe("Say a < b aloud.");
  });

  it("keeps a marker in inline code that is still open", async () => {
    const { streamed } = await stream("Use `x[cite: 1]", "Use `x[cite: 1]` here.");
    expect(streamed).toBe("Use `x[cite: 1]` here.");
  });

  it("streams ordinary text as it arrives, and everything at the end", async () => {
    const { seen, streamed } = await stream("The first part", "The first part and the rest [1", "The first part and the rest [1] <");
    expect(seen[0]).toBe("The first part");
    expect(streamed).toBe("The first part and the rest [1] <");
  });

  it("never shows a stock refusal that is sent again", async () => {
    const t = setup();
    const r = run(t);
    await pass(5_000);
    t.reply("I'm having", { id: "r_1" });
    await pass(1);
    t.reply("I'm having a hard time fulfilling your request.", { id: "r_1", done: true });
    await pass(8_000);
    t.reply("Real answer.", { id: "r_2", done: true });
    await finish(r.state);
    expect(t.page.sent).toHaveLength(2);
    expect(r.deltas.join("")).toBe("Real answer.");
    expect(r.state.value?.answer).toBe("Real answer.");
  });

  it("shows a stock refusal that comes back a second time", async () => {
    const t = setup();
    const r = run(t);
    await pass(5_000);
    t.reply("Sorry, something went wrong.", { id: "r_1", done: true });
    await pass(8_000);
    t.reply("Sorry, something went wrong.", { id: "r_2", done: true });
    await finish(r.state);
    expect(r.deltas.join("")).toBe("Sorry, something went wrong.");
    expect(r.notices.at(-1)).toContain("stock refusal");
  });

  it("does not send again once part of a reply has been shown", async () => {
    const t = setup();
    let stopped = 0;
    t.page.button("Stop response", () => stopped++);
    // The stop control keeps the composer's "sent" test true and the reply "running".
    const r = run(t);
    await pass(5_000);
    t.reply("Half a reply");
    await finish(r.state);
    expect(r.state.error?.message).toContain("stopped sending the reply");
    expect(t.page.sent).toHaveLength(1);
    expect(stopped).toBe(1);
    expect(r.deltas.join("")).toBe("Half a reply");
  });

  it("ignores late frames of a stalled reply while the message is sent again", async () => {
    const t = setup();
    let stops = 0;
    t.page.button("Stop response", () => stops++);
    const r = run(t);
    await pass(5_000);
    // Only a thought so far: nothing of the reply has been shown.
    t.reply("", { id: "r_1" });
    await pass(100_000);
    expect(t.page.sent).toHaveLength(2);
    t.reply("Old partial.", { id: "r_1", done: true });
    await pass(2_000);
    expect(r.state.done).toBe(false);
    t.reply("Fresh.", { id: "r_2", done: true });
    await finish(r.state);
    expect(r.state.value?.answer).toBe("Fresh.");
  });

  it("never sends a task a second time", async () => {
    const t = setup();
    const r = run(t, { webTool: "task", chatId: "new:1" });
    await finish(r.state);
    expect(t.page.sent).toHaveLength(1);
    expect(r.state.error?.message).toContain("not sent again");
  });

  it("returns a task's stock refusal without sending it again", async () => {
    const t = setup();
    vi.spyOn(t.hidden, "followTask").mockImplementation(async (_page: unknown, first: unknown) => first);
    const r = run(t, { webTool: "task", chatId: "new:1" });
    await pass(5_000);
    t.reply("Something went wrong.", { done: true });
    await finish(r.state);
    expect(t.page.sent).toHaveLength(1);
    expect(r.state.value?.answer).toBe("Something went wrong.");
  });

  it("stops a second attempt that stalls with part of its reply shown", async () => {
    const t = setup();
    let stops = 0;
    t.page.button("Stop response", () => stops++);
    const r = run(t);
    await pass(60_000);
    expect(t.page.sent).toHaveLength(2);
    t.reply("Half a reply", { id: "r_2" });
    await finish(r.state);
    expect(r.state.error?.message).toContain("stopped sending the reply");
    expect(stops).toBe(2);
  });

  it("keeps a generated image when its reply has no text and the usage is used up", async () => {
    const t = setup();
    t.hidden.limitError.mockResolvedValue(new Error("limit reached"));
    const image = "https://lh3.googleusercontent.com/gg-dl/abc";
    const r = run(t, { chatType: "t2i" });
    await pass(5_000);
    t.reply("http://googleusercontent.com/image_generation_content/0", { images: [image] });
    await finish(r.state);
    expect(t.page.sent).toHaveLength(1);
    expect(r.state.value?.images).toEqual([image]);
  });
});

describe("cancelling what keeps running", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const running = { responses: 1, status: "Working", ended: false, waiting: false, options: [], question: "", text: "" };

  it("stops Gemini's agent when a task is cancelled", async () => {
    const t = setup();
    let stopped = 0;
    t.page.button("Stop response", () => stopped++);
    vi.spyOn(t.hidden, "taskState").mockResolvedValue(running);
    const cancel = new AbortController();
    const state = watch(t.hidden.followTask(t.page, { chatId: "c_abc", thought: "", answer: "On it." }, undefined, cancel.signal));
    await pass(5_000);
    expect(stopped).toBe(0);
    cancel.abort();
    await finish(state);
    expect(state.error?.name).toBe("AbortError");
    expect(stopped).toBe(1);
  });

  it("does not answer a task that was cancelled while its chat opened", async () => {
    const t = setup();
    const cancel = new AbortController();
    vi.spyOn(t.hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(t.hidden, "taskState").mockImplementation(async () => {
      cancel.abort();
      return { ...running, waiting: true };
    });
    const r = run(t, { webTool: "task", taskAnswer: "yes", taskChatId: "c_abc" }, cancel.signal);
    await finish(r.state);
    expect(r.state.error?.name).toBe("AbortError");
    expect(t.page.sent).toEqual([]);
  });

  it("does not start a research that was cancelled while its plan showed", async () => {
    const t = setup();
    const cancel = new AbortController();
    vi.spyOn(t.hidden, "waitFor").mockImplementation(async () => {
      cancel.abort();
      return true;
    });
    const state = watch(t.hidden.startResearch(t.page, t.cdp, params(), {}, cancel.signal, { chatId: "c_abc", thought: "", answer: "Plan" }));
    await finish(state);
    expect(state.error?.name).toBe("AbortError");
    expect(t.page.log).not.toContain("click Start research");
  });
});

describe("video", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  async function video(text: string, limit?: Error) {
    const t = setup();
    if (limit) t.hidden.limitError.mockResolvedValue(limit);
    const poll = vi.spyOn(t.hidden, "followTurn").mockResolvedValue({ text: "Here it is.", media: ["m"], previews: [] });
    const r = run(t, { webTool: "video" });
    await pass(5_000);
    // The reply arrives in pieces: the first one alone says nothing yet.
    t.reply(text.slice(0, 6));
    await pass(1_000);
    t.reply(text, { done: true });
    await finish(r.state);
    return { poll, ...r };
  }

  it("does not wait for a video that Gemini refused in text", async () => {
    const refusal = "Sorry, I can't generate videos of real people.";
    const { poll, state, deltas } = await video(refusal);
    expect(poll).not.toHaveBeenCalled();
    expect(state.value?.answer).toBe(refusal);
    expect(deltas.join("")).toBe(refusal);
  });

  it("reports a used-up limit instead of waiting", async () => {
    const { poll, state } = await video("You've reached your video generation limit for today.", new Error("Gemini usage limit reached"));
    expect(poll).not.toHaveBeenCalled();
    expect(state.error?.message).toBe("Gemini usage limit reached");
  });

  it.each([
    "I'm generating your video. This can take a few minutes.",
    "I can't wait to see it! I'm generating your video now.",
    "On it.\nhttp://googleusercontent.com/generated_video_content/0",
    "Генерирую видео, это займет несколько минут.",
  ])("waits for the video after %j", async (text) => {
    const { poll, state } = await video(text, new Error("Gemini usage limit reached"));
    expect(poll).toHaveBeenCalled();
    expect(state.value?.media).toEqual(["m"]);
  });
});

/** A fake Chrome: a context of fake pages whose CDP sessions log what is registered. */
function browser(backend: GeminiBackend, pages: FakePage[] = []) {
  const opened: FakePage[] = [];
  const context = {
    pages: () => pages,
    newPage: async () => {
      const page = new FakePage("about:blank");
      pages.push(page);
      opened.push(page);
      return page;
    },
    newCDPSession: async (page: FakePage) => ({
      send: async (method: string) => {
        page.log.push(method);
        return {};
      },
      on: (event: string) => page.log.push(`listen ${event}`),
      detach: async () => {},
    }),
  };
  const hidden = backend as unknown as Hidden;
  vi.spyOn(hidden, "ensureBrowser").mockResolvedValue({ browser: { contexts: () => [context] } });
  return { hidden, pages, opened };
}

describe("tabs", () => {
  it("reloads a claimed tab once its network is watched", async () => {
    const page = new FakePage(`${APP}/abc`);
    const { hidden } = browser(new GeminiBackend({ account: "default", headless: true }), [page]);
    await hidden.acquireLane();
    expect(page.log).toContain("reload");
    expect(page.log.indexOf("reload")).toBeGreaterThan(page.log.indexOf("listen Network.requestWillBeSent"));
    expect(page.log.indexOf("reload")).toBeGreaterThan(page.log.indexOf("Network.enable"));
  });

  it("does not reload a tab it opened", async () => {
    const { hidden, opened } = browser(new GeminiBackend({ account: "default", headless: true }));
    await hidden.acquireLane();
    expect(opened[0]!.log).not.toContain("reload");
  });

  it("opens no more than the allowed tabs for turns that start together", async () => {
    const { hidden, opened } = browser(new GeminiBackend({ account: "default", headless: true }));
    const states = Array.from({ length: 5 }, () => watch(hidden.acquireLane() as Promise<Hidden>));
    await vi.waitFor(() => expect(states.filter((s) => s.done)).toHaveLength(3));
    expect(opened).toHaveLength(3);
    hidden.releaseLane(states[0]!.value);
    await vi.waitFor(() => expect(states.filter((s) => s.done)).toHaveLength(4));
    expect(states[3]!.value).toBe(states[0]!.value);
    hidden.releaseLane(states[1]!.value);
    await vi.waitFor(() => expect(states[4]!.done).toBe(true));
    expect(opened).toHaveLength(3);
  });

  it("serves a waiting turn when a busy tab closes", async () => {
    const { hidden, opened } = browser(new GeminiBackend({ account: "default", headless: true }));
    const lanes = await Promise.all([hidden.acquireLane(), hidden.acquireLane(), hidden.acquireLane()]);
    const waiter = watch(hidden.acquireLane() as Promise<Hidden>);
    await lanes[0].page.close();
    hidden.releaseLane(lanes[0]);
    await vi.waitFor(() => expect(waiter.done).toBe(true));
    expect(waiter.value!.page.isClosed()).toBe(false);
    expect(opened).toHaveLength(4);
  });

  it("lets a queued turn be cancelled", async () => {
    const { hidden } = browser(new GeminiBackend({ account: "default", headless: true }));
    const lanes = await Promise.all([hidden.acquireLane(), hidden.acquireLane(), hidden.acquireLane()]);
    const cancel = new AbortController();
    const queued = watch(hidden.streamTurn(params(), {}, cancel.signal) as Promise<unknown>);
    cancel.abort();
    await vi.waitFor(() => expect(queued.done).toBe(true));
    expect(queued.error?.name).toBe("AbortError");
    // The tab it was waiting for stays free for the next turn.
    hidden.releaseLane(lanes[0]);
    await expect(hidden.acquireLane()).resolves.toBe(lanes[0]);
  });

  it("reads through a tab that shows Gemini, not one left elsewhere", async () => {
    const other = new FakePage(APP);
    const { hidden } = browser(new GeminiBackend({ account: "default", headless: true }), [other]);
    hidden.lanes.push({ page: new FakePage("about:blank"), busy: false });
    expect((await hidden.ensurePage()).page).toBe(other);
  });
});

describe("chats", () => {
  /** A backend whose chat list is served from `pages` and whose other calls are recorded. */
  function account(pages: Array<Array<[string, string]>>) {
    const backend = new GeminiBackend({ account: "default", headless: true });
    const hidden = backend as unknown as Hidden;
    const updates: unknown[] = [];
    vi.spyOn(hidden, "rpc").mockImplementation(async (...args: unknown[]) => {
      const [rpcId, payload] = args as [string, unknown[]];
      if (rpcId !== "MaZiqc") {
        updates.push(payload);
        return [];
      }
      const n = payload[1] ? Number(String(payload[1]).slice(1)) : 0;
      return [null, n + 1 < pages.length ? `p${n + 1}` : null, (pages[n] ?? []).map(([id, title]) => [id, title])];
    });
    return { backend, hidden, updates };
  }

  it("pins with the title the chat has now, not a cached one", async () => {
    const pages: Array<Array<[string, string]>> = [[["c_a", "Old"]]];
    const { backend, updates } = account(pages);
    await backend.listChats();
    pages[0] = [["c_a", "Renamed in the web app"]];
    await backend.updateChat("c_a", { pinned: true });
    expect(updates).toEqual([[null, [["title", "pinned"]], ["c_a", "Renamed in the web app", 1]]]);
  });

  /** The "Your public links" page with a delete button per title. */
  function sharing(hidden: Hidden, titles: string[]) {
    const page = new FakePage();
    const deleted: string[] = [];
    for (const title of titles) page.button(`Delete public link: ${title}`);
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page, cdp: {} });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    vi.spyOn(hidden, "waitFor").mockImplementation(async (...args: unknown[]) => {
      const finder = String(args[1]);
      return finder.includes("mat-dialog-container") || Boolean(await page.evaluate(`!!(${finder})`));
    });
    vi.spyOn(hidden, "click").mockImplementation(async (...args: unknown[]) => void deleted.push(String(args[3])));
    return { deleted };
  }

  it("deletes the link of a chat beyond the first page of the list", async () => {
    vi.useFakeTimers();
    const { backend, hidden } = account([[["c_a", "First"]], [["c_b", "Second"]]]);
    const { deleted } = sharing(hidden, ["Second"]);
    const state = await finish(watch(backend.unshareChat("c_b")));
    expect(state.value).toBe(true);
    expect(deleted).toEqual(["Delete public link", "Delete"]);
  });

  it("deletes nothing when the title does not tell which link is the chat's", async () => {
    const two = account([[["c_a", "Same"]], [["c_b", "Same"]]]);
    const first = sharing(two.hidden, ["Same"]);
    await expect(two.backend.unshareChat("c_a")).rejects.toThrow(/more than one/i);
    expect(first.deleted).toEqual([]);

    const one = account([[["c_a", "Same"]]]);
    const second = sharing(one.hidden, ["Same", "Same"]);
    await expect(one.backend.unshareChat("c_a")).rejects.toThrow(/more than one/i);
    expect(second.deleted).toEqual([]);
  });

  it("says a chat without a link has none", async () => {
    const { backend, hidden } = account([[["c_a", "Same"], ["c_b", "Same"]]]);
    sharing(hidden, []);
    await expect(backend.unshareChat("c_a")).resolves.toBe(false);
  });
});

describe("cleaning reply text", () => {
  it("strips Gemini's citation markers only", () => {
    expect(cleanReplyText("Blue.[cite: 1] Red [cite: 2, 3].")).toBe("Blue. Red.");
    expect(cleanReplyText("[cite_start]The sky is blue [cite: 1].")).toBe("The sky is blue.");
    expect(cleanReplyText("Sky[cite_end]")).toBe("Sky");
    expect(cleanReplyText("Read cache[cite] and the [cite] section.")).toBe("Read cache[cite] and the [cite] section.");
  });

  it("keeps the lines a marker starts", () => {
    expect(cleanReplyText("- a\n[cite_start]- b\n\n[cite_start]Next.")).toBe("- a\n- b\n\nNext.");
  });

  it.each([
    "```ts\nconst a = cache[cite: 1];\nreturn <Image alt=\"x\" src={src} />;\n```",
    "~~~ini\n[cite_start]\nkey = 1\n~~~",
    "```xaml\n<TextBox text=\"a\"/>\n```",
    "Inline `rows[cite: 2]` and ``<Image alt=\"x\"/>``.",
    '<local_tool_call>\n{"name": "write_file", "arguments": {"content": "[cite: 1]\\n<Image alt=\\"a\\"/>"}}\n</local_tool_call>',
    "<tool_call>\n[cite_start]\n</tool_call>",
    "```\nstill open [cite: 4]",
    "1. ```ts\n   a[cite: 1]\n\n   b[cite: 2]\n   ```",
    "> ```\n> x[cite: 1]\n>\n\n> y[cite: 2]\n> ```",
  ])("leaves code and tool calls alone: %j", (text) => {
    expect(cleanReplyText(text)).toBe(text);
  });

  it("still cleans the prose around them", () => {
    expect(cleanReplyText('A[cite: 1]\n```\nb[cite: 1]\n```\nC[cite: 2] `d` [cite: 3] <Image alt="e"/>')).toBe("A\n```\nb[cite: 1]\n```\nC `d` [image: e]");
    expect(cleanReplyText("```\n[https://a.com](https://a.com)\n```")).toBe("```\nhttps://a.com\n```");
  });
});

describe("account tools", () => {
  function tools() {
    const backend = new GeminiBackend({ account: "default", headless: true });
    const call = (name: string, args: Record<string, unknown>) => executeGeminiAccountTool(name, args, home, undefined, { backend } as never);
    return { backend, hidden: backend as unknown as Hidden, call };
  }

  const schedule = (id: string, name: string) => ({ id, name, active: true, when: "", timeZone: "", plan: "", raw: [] });

  it("refuses weekdays and hours it does not know instead of dropping them", async () => {
    const { backend, call } = tools();
    const update = vi.spyOn(backend, "updateSchedule").mockResolvedValue(schedule("s", "s"));
    const days = await call("gemini_scheduled", { action: "update", schedule: "s", days: ["Monday"] });
    const hour = await call("gemini_scheduled", { action: "update", schedule: "s", name: "n", hour: 24 });
    expect([days.ok, hour.ok]).toEqual([false, false]);
    expect(update).not.toHaveBeenCalled();
    expect((await call("gemini_scheduled", { action: "update", schedule: "s", days: [] })).ok).toBe(true);
  });

  it("does not guess between scheduled tasks of one name", async () => {
    const { backend, hidden, call } = tools();
    vi.spyOn(backend, "listSchedules").mockResolvedValue([schedule("s1", "Report"), schedule("s2", "report")]);
    const rpc = vi.spyOn(hidden, "rpc").mockResolvedValue([]);
    const byName = await call("gemini_scheduled", { action: "delete", schedule: "report" });
    expect(byName.ok).toBe(false);
    expect(byName.output).toContain("s1, s2");
    expect(rpc).not.toHaveBeenCalled();
    expect((await call("gemini_scheduled", { action: "delete", schedule: "s2" })).ok).toBe(true);
  });

  it("does not guess between notebook sources of one title", async () => {
    const { backend, call } = tools();
    const source = (id: string) => ({ ref: `notebooks/n/sources/${id}`, id, title: "Text", ready: true });
    vi.spyOn(backend, "notebookSources").mockResolvedValue([source("a"), source("b")]);
    const remove = vi.spyOn(backend, "removeNotebookSource").mockResolvedValue();
    const res = await call("gemini_notebooks", { action: "remove_source", notebook_id: "n", source: "Text" });
    expect(res.ok).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    await call("gemini_notebooks", { action: "remove_source", notebook_id: "n", source: "b" });
    expect(remove).toHaveBeenCalledWith("notebooks/n/sources/b", undefined);
  });

  it("takes a chat's link for its id", async () => {
    const { backend, call } = tools();
    const remove = vi.spyOn(backend, "deleteChat").mockResolvedValue();
    await call("gemini_chats", { action: "delete", chat_id: "https://gemini.google.com/app/5acdbc17?hl=en" });
    expect(remove).toHaveBeenCalledWith("c_5acdbc17", undefined);
  });

  it("turns a skill on again when it is added after being turned off", async () => {
    const { backend, hidden } = tools();
    const rpc = vi.spyOn(hidden, "rpc").mockImplementation(async (...args: unknown[]) => (args[0] === "fqaGEc" ? [["id1", "fresh-ideas", "", "", true]] : []));
    vi.spyOn(backend, "listSkills").mockResolvedValue([]);
    await backend.addSkill("fresh-ideas");
    await backend.setSkillEnabled("id1", false);
    rpc.mockClear();
    expect((await backend.addSkill("fresh-ideas"))?.enabled).toBe(true);
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(["SMuXte"]);
  });

  it("does not report an older skill of the same name as the one just created", async () => {
    vi.useFakeTimers();
    const { backend, hidden } = tools();
    const skill = { id: "old", name: "notes", description: "", instructions: "", enabled: true, skillMd: "old" };
    vi.spyOn(backend, "listSkills").mockResolvedValue([skill]);
    const page = { goto: async () => {}, evaluate: async () => "" };
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page, cdp: { send: async () => ({}) } });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    vi.spyOn(hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(hidden, "click").mockResolvedValue(undefined);
    const state = await finish(watch(backend.createSkill({ name: "notes", description: "d", instructions: "i" })));
    expect(state.error?.message).toContain("did not create the skill");
  });

  it("survives a failed click on a notebook's upload button", async () => {
    vi.useFakeTimers();
    const { backend, hidden } = tools();
    vi.spyOn(backend, "notebookSources").mockResolvedValue([]);
    const page = {
      goto: async () => {},
      keyboard: { press: async () => {} },
      waitForEvent: () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("no file chooser")), 15_000)),
    };
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page, cdp: {} });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    vi.spyOn(hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(hidden, "click").mockImplementation(async (...args: unknown[]) => {
      if (args[3] === "Upload files") throw new Error("Gemini Web: Upload files is not on the page.");
    });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const state = await finish(watch(backend.addNotebookFileSources("n", ["/x"])));
      expect(state.error?.message).toContain("not on the page");
      await pass(20_000);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

// ---------- a fake DOM for finders that look further than buttons ----------

interface El {
  /** The selectors it matches, e.g. "button" or '[role="menuitemradio"]'. */
  is: string[];
  innerText?: string;
  attrs?: Record<string, string>;
  offsetWidth?: number;
  find?: (selector: string) => unknown;
  findAll?: (selector: string) => unknown[];
  closest?: (selector: string) => unknown;
  click?: () => void;
}

class Dom {
  els: El[] = [];
  address = `${APP}/abc`;
  lang = "en";
  keys: string[] = [];
  keyboard = { press: async (key: string) => void this.keys.push(key) };
  url = () => this.address;
  isClosed = () => false;
  goto = async (url: string) => void (this.address = url);
  reload = async () => {};

  add(el: El): El {
    const full = Object.assign(el, {
      offsetWidth: el.offsetWidth ?? 10,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
      innerText: el.innerText ?? "",
      dataset: {},
      className: "",
      getAttribute: (name: string) => el.attrs?.[name] ?? null,
      querySelector: (selector: string) => el.find?.(selector) ?? null,
      querySelectorAll: (selector: string) => el.findAll?.(selector) ?? [],
      closest: el.closest ?? (() => null),
      click: el.click ?? (() => {}),
    });
    this.els.push(full);
    return full;
  }

  private query(selector: string): El[] {
    const parts = selector.split(",").map((s) => s.trim());
    return this.els.filter((el) => parts.some((part) => el.is.includes(part)));
  }

  evaluate = async (script: unknown, arg?: unknown): Promise<unknown> => {
    const document = {
      documentElement: { lang: this.lang },
      querySelector: (selector: string) => this.query(selector)[0] ?? null,
      querySelectorAll: (selector: string) => this.query(selector),
    };
    const location = { pathname: new URL(this.address).pathname };
    const run = new Function("document", "location", `return (${String(script)})`)(document, location) as unknown;
    return typeof script === "function" ? (run as (a: unknown) => unknown)(arg) : run;
  };
}

/** A backend whose clicks act on the fake DOM: a finder's element is clicked. */
function domBackend(dom: Dom) {
  const backend = new GeminiBackend({ account: "default", headless: true });
  const hidden = backend as unknown as Hidden;
  const clicked: string[] = [];
  vi.spyOn(hidden, "click").mockImplementation(async (...args: unknown[]) => {
    const el = (await dom.evaluate(String(args[2]))) as El | undefined;
    if (!el) throw new Error(`${String(args[3])} is not on the page`);
    clicked.push(String(args[3]));
    el.click?.();
  });
  vi.spyOn(hidden, "waitFor").mockImplementation(async (...args: unknown[]) => Boolean(await dom.evaluate(`!!(${String(args[1])})`)));
  vi.spyOn(hidden, "moveTo").mockResolvedValue({ x: 0, y: 0 });
  return { backend, hidden, clicked };
}

const radio = (dom: Dom, text: string, checked: boolean, click: () => void = () => {}) =>
  dom.add({ is: ['[role="menuitemradio"]'], innerText: text, attrs: { "aria-checked": String(checked) }, click });

const picker = (dom: Dom, text: string) => dom.add({ is: ["button"], innerText: text, attrs: { "aria-label": "Выбор режима" } });

describe("a Russian UI", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("switches off a composer tool left on", async () => {
    const dom = new Dom();
    const chip = dom.add({ is: ["button"], attrs: { "aria-label": "Отключить поиск" }, click: () => void dom.els.splice(dom.els.indexOf(chip), 1) });
    const { hidden, clicked } = domBackend(dom);
    await finish(watch(hidden.disableTools({}, dom)));
    expect(clicked).toEqual(["a tool chip"]);
  });

  it("picks Auto under its translated name", async () => {
    const dom = new Dom();
    const button = picker(dom, "4 Neon");
    radio(dom, "Авто\nМодель подбирается для запроса", false, () => void (button.innerText = "Авто"));
    const { hidden, clicked } = domBackend(dom);
    const state = await finish(watch(hidden.selectModel({}, dom, "gemini-auto")));
    expect(state.error).toBeUndefined();
    expect(clicked).toContain("the Auto model");
  });

  it("sets the thinking level by its translated name", async () => {
    const dom = new Dom();
    picker(dom, "4 Neon");
    let high = 0;
    radio(dom, "Низкий", true);
    radio(dom, "Высокий", false, () => void high++);
    const { hidden } = domBackend(dom);
    await finish(watch(hidden.selectThinking({}, dom, "enabled")));
    expect(high).toBe(1);
  });

  it("does not type over the one-time consent for Tasks", async () => {
    const dom = new Dom();
    dom.add({ is: ["button"], innerText: "Задача", attrs: { "aria-pressed": "true" } });
    dom.add({ is: ["mat-dialog-container"], innerText: "Поручайте задачи агенту, который действует от вашего имени" });
    const { hidden } = domBackend(dom);
    const state = await finish(watch(hidden.useTaskMode({}, dom)));
    expect(state.error?.message).toContain("consent");
  });

  it("sees that a task waits for an answer", async () => {
    const dom = new Dom();
    const footer = { querySelector: (s: string) => (s === ".processing-state-text" ? { innerText: "Ожидает вашего ответа" } : null) };
    dom.add({ is: ["model-response"], find: (s) => (s === "remy-goal-status-footer" ? footer : null) });
    const { hidden } = domBackend(dom);
    expect(await hidden.taskState(dom)).toMatchObject({ waiting: true, ended: false });
  });

  it("deletes a chat's public link whatever the exact wording of its button", async () => {
    const dom = new Dom();
    const deleted: string[] = [];
    dom.add({ is: ["button"], attrs: { "aria-label": "Удалить чат: Second" }, click: () => void deleted.push("chat") });
    dom.add({ is: ["button"], attrs: { "aria-label": "Удалить общедоступную ссылку: Second" }, click: () => void deleted.push("link") });
    dom.add({ is: ['[role="dialog"] button'], innerText: "Удалить", click: () => void deleted.push("confirm") });
    const { backend, hidden } = domBackend(dom);
    vi.spyOn(hidden, "rpc").mockResolvedValue([null, null, [["c_b", "Second"]]]);
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page: dom, cdp: {} });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    const state = await finish(watch(backend.unshareChat("c_b")));
    expect(state.value).toBe(true);
    expect(deleted).toEqual(["link", "confirm"]);
    expect(dom.address).toBe("https://gemini.google.com/sharing?hl=en");
  });

  it("does not claim there is no public link when it cannot tell the button", async () => {
    const dom = new Dom();
    let clicks = 0;
    dom.add({ is: ["button"], attrs: { "aria-label": "Supprimer le lien public : Second" }, click: () => void clicks++ });
    const { backend, hidden } = domBackend(dom);
    vi.spyOn(hidden, "rpc").mockResolvedValue([null, null, [["c_b", "Second"]]]);
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page: dom, cdp: {} });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    const state = await finish(watch(backend.unshareChat("c_b")));
    expect(state.error?.message).toContain("could not tell");
    expect(clicks).toBe(0);
  });

  it("closes a notice left open", async () => {
    const dom = new Dom();
    let closed = 0;
    const dialog = dom.add({ is: ["mat-dialog-container"], findAll: () => [{ innerText: "Понятно", getAttribute: () => null, click: () => void (closed++, dom.els.splice(dom.els.indexOf(dialog), 1)) }] });
    const { hidden } = domBackend(dom);
    await finish(watch(hidden.dismissDialogs(dom)));
    expect(closed).toBe(1);
  });
});

describe("the thinking level", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("returns to the account's own level on the next auto turn", async () => {
    const dom = new Dom();
    picker(dom, "4 Neon");
    const picked: string[] = [];
    const levels = ["Low", "High"].map((name) => radio(dom, name, name === "High", () => {
      picked.push(name);
      for (const level of levels) level.attrs!["aria-checked"] = String(level.innerText === name);
    }));
    const { hidden, clicked } = domBackend(dom);
    await finish(watch(hidden.selectThinking({}, dom, "disabled")));
    await finish(watch(hidden.selectThinking({}, dom, "auto")));
    expect(picked).toEqual(["Low", "High"]);
    // Nothing more to restore: the picker stays closed.
    clicked.length = 0;
    await finish(watch(hidden.selectThinking({}, dom, "auto")));
    expect(clicked).toEqual([]);
  });

  it("is skipped on a page without a model picker", async () => {
    const dom = new Dom();
    const { hidden, clicked } = domBackend(dom);
    const state = await finish(watch(hidden.selectThinking({}, dom, "disabled")));
    expect(state.error).toBeUndefined();
    expect(clicked).toEqual([]);
  });
});

describe("replies cut short or left running", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("does not end a paused reply early in a UI whose stop button it cannot name", async () => {
    const t = setup();
    t.page.lang = "de";
    t.page.button("Antwort stoppen");
    const r = run(t);
    await pass(5_000);
    t.reply("The first half,");
    await pass(8_000);
    expect(r.state.done).toBe(false);
    t.reply("The first half, and the second.", { done: true });
    await finish(r.state);
    expect(r.state.value?.answer).toBe("The first half, and the second.");
  });

  it("knows a stock refusal written with a typographic apostrophe", () => {
    expect(isCannedReply("I\u2019m having a hard time fulfilling your request.")).toBe(true);
    expect(couldBeCannedReply("I\u2019m having")).toBe(true);
  });

  it("stops a second attempt that stalls before showing anything", async () => {
    const t = setup();
    let stops = 0;
    t.page.button("Stop response", () => stops++);
    const r = run(t);
    await finish(r.state);
    expect(t.page.sent).toHaveLength(2);
    expect(stops).toBe(2);
  });

  it("stops a reply it gives up on after 15 minutes", async () => {
    const t = setup();
    let stops = 0;
    t.page.button("Stop response", () => stops++);
    const r = run(t);
    await pass(5_000);
    for (let i = 0; i < 17 && !r.state.done; i++) {
      t.reply(`part ${i}`);
      await pass(60_000);
    }
    expect(r.state.error?.message).toContain("longer than 15 minutes");
    expect(stops).toBe(1);
  });

  it("sends a stalled temporary chat's message to a temporary chat again", async () => {
    const t = setup();
    const temporary = vi.spyOn(t.hidden, "useTemporaryChat").mockResolvedValue(undefined);
    const r = run(t, { chatId: "new:1", temporary: true });
    await pass(5_000);
    t.reply("", { id: "r_1" });
    await pass(100_000);
    t.reply("Fresh.", { id: "r_2", done: true });
    await finish(r.state);
    expect(t.page.sent).toHaveLength(2);
    expect(temporary).toHaveBeenCalledTimes(2);
  });

  it("does not wait on a tab that was closed", async () => {
    const t = setup();
    const r = run(t);
    await pass(5_000);
    t.reply("Half");
    await t.page.close();
    await pass(2_000);
    expect(r.state.error?.message).toContain("tab was closed");
  });

  it("refuses to send into a new chat when the asked one is gone", async () => {
    const dom = new Dom();
    dom.goto = async () => void (dom.address = APP);
    const { hidden } = domBackend(dom);
    hidden.waitFor.mockResolvedValue(true);
    vi.spyOn(hidden, "dismissDialogs").mockResolvedValue(undefined);
    const state = await finish(watch(hidden.openChat(dom, "c_gone")));
    expect(state.error?.message).toContain("c_gone");
    const there = await finish(watch(hidden.openChat(dom, "new:1")));
    expect(there.error).toBeUndefined();
  });

  it("says a signed-out tab needs a sign-in, not that the chat was deleted", async () => {
    const dom = new Dom();
    dom.add({ is: ['a[href*="accounts.google.com/ServiceLogin"]'] });
    dom.goto = async () => void (dom.address = APP);
    const { hidden } = domBackend(dom);
    hidden.waitFor.mockResolvedValue(true);
    vi.spyOn(hidden, "dismissDialogs").mockResolvedValue(undefined);
    const state = await finish(watch(hidden.openChat(dom, "c_gone")));
    expect(state.error).toBeInstanceOf(AuthRequiredError);
  });

  it.each([
    ["Google's sign-in page", "https://accounts.google.com/v3/signin/identifier", false, true],
    ["a guest page whose composer is not there", `${APP}`, true, true],
    ["a page that has not finished loading", `${APP}`, false, undefined],
  ])("tells a status check whether %s means signed out", async (_name, address, guestLink, signedOut) => {
    const dom = new Dom();
    dom.address = address;
    if (guestLink) dom.add({ is: ['a[href*="accounts.google.com/ServiceLogin"]'] });
    const { hidden } = domBackend(dom);
    vi.spyOn(hidden, "ensureBrowser").mockResolvedValue({ browser: { contexts: () => [{ pages: () => [] }] } });
    vi.spyOn(hidden, "ensurePage").mockResolvedValue({ page: dom });
    const result = (await finish(watch(hidden.checkAuthStatus()))).value as unknown as { signedOut?: boolean };
    expect(result).toMatchObject({ authenticated: false });
    expect(result.signedOut).toBe(signedOut);
  });

  it("does not send with a file that is still uploading", async () => {
    const dom = new Dom() as Dom & { locator: () => unknown };
    dom.locator = () => ({ first: () => ({ setInputFiles: async () => {} }) });
    const { hidden } = domBackend(dom);
    hidden.waitFor.mockResolvedValue(true);
    dom.evaluate = async (script) => String(script).includes("progressbar") && !String(script).includes("click()");
    const state = await finish(watch(hidden.attachFiles({}, dom, [{ name: "a", mime: "text/plain", data: Buffer.from("a") }])));
    expect(state.error?.message).toContain("still uploading");
  });
});

describe("Deep Research", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("does not press the Start research button of an earlier plan", async () => {
    const dom = new Dom();
    const old = dom.add({ is: ["model-response"] });
    dom.add({ is: ["button"], innerText: "Start research", closest: () => old });
    const { hidden, clicked } = domBackend(dom);
    const plan = { chatId: "c_abc", thought: "", answer: "Which years?" };
    const state = await finish(watch(hidden.startResearch(dom, {}, params(), {}, undefined, plan, 1)));
    expect(clicked).toEqual([]);
    expect(state.value).toBe(plan);
  });

  it("does not send the research again when its start is not confirmed", async () => {
    const t = setup();
    let starts = 0;
    t.page.button("Start research", () => starts++);
    const r = run(t, { webTool: "deep_research" });
    await pass(5_000);
    t.reply("", { id: "r_1", done: true });
    await finish(r.state, 400_000);
    expect(t.page.sent).toHaveLength(1);
    expect(t.page.log.filter((l) => l === "click Start research")).toHaveLength(1);
    expect(r.state.error?.message).toContain("not sent again");
  });

  it("is cancelled at once, not at the next look", async () => {
    const t = setup();
    const cancel = new AbortController();
    const state = watch(t.hidden.followTurn("c_abc", 3_600_000, 30_000, () => undefined, () => undefined, {}, cancel.signal));
    await pass(1_000);
    cancel.abort();
    await pass(10);
    expect(state.error?.name).toBe("AbortError");
  });
});

describe("video that will not come", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  function video(signal?: AbortSignal) {
    const t = setup();
    return { t, ...run(t, { webTool: "video" }, signal) };
  }

  it("returns Gemini's question instead of waiting for a video", async () => {
    const v = video();
    const poll = vi.spyOn(v.t.hidden, "followTurn");
    await pass(5_000);
    v.t.reply("Which style do you want: realistic or animated?", { done: true });
    await finish(v.state);
    expect(poll).not.toHaveBeenCalled();
    expect(v.state.value?.answer).toContain("realistic or animated");
  });

  it.each([
    ["keeps waiting when the announcement's own words are read again", "I’m generating your video now. I can't create speech in Klingon!", false],
    ["stops when a failure the announcement lacks appears", "I'm generating your video now. I can't create speech in Klingon. Sorry, I couldn't generate that video.", true],
  ])("%s", async (_name, stored, failed) => {
    const v = video();
    let found: unknown;
    vi.spyOn(v.t.hidden, "followTurn").mockImplementation(async (...args: unknown[]) => {
      found = (args[3] as (payload: unknown) => unknown)([[[["c_abc", "r_1"], null, null, [[["rc", [stored]]]]]]]);
      return found as never;
    });
    await pass(5_000);
    v.t.reply("I'm generating your video now. I can't create speech in Klingon.", { done: true });
    await finish(v.state);
    expect(Boolean(found)).toBe(failed);
  });

  it("stops waiting when the started video fails", async () => {
    const v = video();
    vi.spyOn(v.t.hidden, "rpc").mockResolvedValue([[[["c_abc", "r_1"], null, null, [[["rc", ["Sorry, I couldn't generate that video."]]]]]]]);
    await pass(5_000);
    v.t.reply("I'm generating your video.", { done: true });
    await finish(v.state, 60_000);
    expect(v.state.value?.answer).toBe("Sorry, I couldn't generate that video.");
  });

  it("reports a used-up limit when no reply starts at all", async () => {
    const v = video();
    v.t.hidden.limitError.mockResolvedValue(new Error("Gemini usage limit reached"));
    await finish(v.state);
    expect(v.state.error?.message).toBe("Gemini usage limit reached");
    expect(v.t.page.sent).toHaveLength(1);
  });

  it("presses the stop control when cancelled while the video is made", async () => {
    const cancel = new AbortController();
    const v = video(cancel.signal);
    let stops = 0;
    v.t.page.button("Stop response", () => stops++);
    vi.spyOn(v.t.hidden, "rpc").mockResolvedValue([]);
    vi.spyOn(v.t.hidden, "send").mockImplementation(async () => {});
    await pass(5_000);
    v.t.reply("I'm generating your video.", { done: true });
    await pass(2_000);
    cancel.abort();
    await finish(v.state, 2_000);
    expect(v.state.error?.name).toBe("AbortError");
    expect(stops).toBe(1);
  });
});

describe("tasks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("keeps following after one failed look at the page", async () => {
    const t = setup();
    const running = { responses: 1, status: "", ended: false, waiting: false, options: [], question: "", text: "" };
    let looks = 0;
    vi.spyOn(t.hidden, "taskState").mockImplementation(async () => {
      looks++;
      if (looks === 20) return { ...running, responses: 0 };
      return looks < 25 ? { ...running, status: "Working" } : { ...running, status: "Complete", ended: true, text: "All done." };
    });
    const state = await finish(watch(t.hidden.followTask(t.page, { chatId: "c_abc", thought: "", answer: "On it." })));
    expect(state.value).toMatchObject({ answer: "All done." });
  });

  it("opens the task's chat when its link names another Google account slot", async () => {
    const t = setup();
    vi.spyOn(t.hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(t.hidden, "taskState").mockResolvedValue({ responses: 1, status: "Complete", ended: true, waiting: false, options: [], question: "", text: "" });
    await finish(run(t, { webTool: "task", taskAnswer: "yes", taskChatId: "https://gemini.google.com/u/1/app/5acdbc?hl=en" }).state);
    expect(t.hidden.openChat).toHaveBeenCalledWith(t.page, "c_5acdbc");
  });
});

describe("sign-in and downloads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  /** Google's sign-in pages: each Enter moves on along `paths` and then stays on the last one. */
  function google(paths: string[]) {
    const backend = new GeminiBackend({ account: "default", headless: true });
    const hidden = backend as unknown as Hidden;
    let at = 0;
    let typed = "";
    const submitted: string[] = [];
    const page = {
      url: () => paths[at]!,
      goto: async () => {},
      close: async () => {},
      evaluate: async () => false,
      keyboard: { press: async () => {
        submitted.push(typed);
        typed = "";
        at = Math.min(at + 1, paths.length - 1);
      } },
    };
    const cdp = { send: async (method: string, p?: { text: string }) => void (method === "Input.insertText" && (typed += p!.text)), detach: async () => {} };
    vi.spyOn(hidden, "ensureBrowser").mockResolvedValue({ browser: { contexts: () => [{ newCDPSession: async () => cdp }] } });
    vi.spyOn(hidden, "newTab").mockResolvedValue(page);
    vi.spyOn(hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(hidden, "click").mockResolvedValue(undefined);
    return { backend, submitted };
  }

  it("types a password Google does not accept only once", async () => {
    const accounts = "https://accounts.google.com";
    const g = google([`${accounts}/v3/signin/identifier`, `${accounts}/v3/signin/challenge/pwd`]);
    const state = await finish(watch(g.backend.signInWithPassword({ email: "a@b.c", password: "secret" })));
    expect(state.error?.message).toContain("did not finish");
    expect(g.submitted).toEqual(["a@b.c", "secret"]);
  });

  it("types nothing into a profile that is signed in already", async () => {
    const g = google([APP]);
    const state = await finish(watch(g.backend.signInWithPassword({ email: "a@b.c", password: "secret" })));
    expect(state.error).toBeUndefined();
    expect(g.submitted).toEqual([]);
  });

  it("tries the other addresses of an image when one fails or is a web page", async () => {
    const backend = new GeminiBackend({ account: "default", headless: true });
    const hidden = backend as unknown as Hidden;
    let calls = 0;
    const response = (type: string, body: string) => ({ ok: () => true, headers: () => ({ "content-type": type }), body: async () => Buffer.from(body) });
    const get = async () => {
      calls++;
      if (calls === 1) throw new Error("socket hang up");
      return calls === 2 ? response("text/html; charset=utf-8", "<html>Sign in</html>") : response("image/png", "PNGDATA");
    };
    vi.spyOn(hidden, "ensureBrowser").mockResolvedValue({ browser: { contexts: () => [{ request: { get } }] } });
    await expect(backend.downloadImage("https://lh3.googleusercontent.com/gg-dl/abc")).resolves.toEqual(Buffer.from("PNGDATA"));
  });
});

describe("account tool arguments and results", () => {
  function tools(context: Record<string, unknown> = {}) {
    const backend = new GeminiBackend({ account: "default", headless: true });
    const hidden = backend as unknown as Hidden;
    const rpc = vi.spyOn(hidden, "rpc").mockResolvedValue([]);
    const call = (name: string, args: Record<string, unknown>) => executeGeminiAccountTool(name, args, home, undefined, { backend, ...context } as never);
    return { backend, hidden, rpc, call };
  }

  const source = (title: string) => ({ ref: `notebooks/n/sources/${title}`, id: title, title, ready: true });

  it.each(["https://share.gemini.google/abc", "My chat"])("deletes nothing for %j", async (chat_id) => {
    const { call, rpc } = tools();
    expect((await call("gemini_chats", { action: "delete", chat_id })).ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(["new:1f2e", "8f3a5c1e-4c1e-9a2b-3aea-e21f6c47aa01"])("says there is no Gemini chat for the current chat %j", async (chatId) => {
    const { call, rpc } = tools({ chatId });
    const res = await call("gemini_chats", { action: "share", chat_id: "current" });
    expect(res.output).toContain("no Gemini chat");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("lists a notebook's chats past the first page", async () => {
    const { call, rpc } = tools();
    rpc.mockImplementation(async (...args: unknown[]) => ((args[1] as unknown[])[1] ? [null, null, [["c_b", "Second"]]] : [null, "next", [["c_a", "First"]]]));
    const res = await call("gemini_notebooks", { action: "list_chats", notebook_id: "n" });
    expect(res.output).toBe("c_a  First\nc_b  Second");
  });

  it("does not report an update that changed nothing", async () => {
    const { call, rpc } = tools();
    expect((await call("gemini_notebooks", { action: "update", notebook_id: "n" })).ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses an address it cannot add instead of leaving it out", async () => {
    const { backend, call } = tools();
    const add = vi.spyOn(backend, "addNotebookWebSources").mockResolvedValue();
    const res = await call("gemini_notebooks", { action: "add_source", notebook_id: "n", urls: ["https://a.com", "b.com"] });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("b.com");
    expect(add).not.toHaveBeenCalled();
  });

  it("takes one address or file given as text", async () => {
    const { backend, call } = tools();
    const add = vi.spyOn(backend, "addNotebookWebSources").mockResolvedValue();
    vi.spyOn(backend, "addNotebookTextSource").mockResolvedValue();
    vi.spyOn(backend, "notebookSources").mockResolvedValue([]);
    await call("gemini_notebooks", { action: "add_source", notebook_id: "n", urls: "https://a.com", text: "note" });
    expect(add).toHaveBeenCalledWith("n", ["https://a.com"], undefined);
  });

  it("says which sources were added before one failed, and when files did not upload", async () => {
    const { backend, call } = tools();
    fs.writeFileSync(path.join(home, "a.txt"), "a");
    fs.writeFileSync(path.join(home, "b.txt"), "b");
    const order: string[] = [];
    const files = vi.spyOn(backend, "addNotebookFileSources").mockImplementation(async () => {
      order.push("files");
      return [source("a.txt")];
    });
    vi.spyOn(backend, "notebookSources").mockResolvedValue([source("a.txt")]);
    vi.spyOn(backend, "addNotebookWebSources").mockImplementation(async (_id, urls) => {
      order.push("url");
      if (urls[0] === "https://b.com") throw new Error("HTTP 500");
    });
    const short = await call("gemini_notebooks", { action: "add_source", notebook_id: "n", paths: ["a.txt", "b.txt"] });
    expect(short.ok).toBe(false);
    expect(short.output).toContain("1 of 2 files");
    files.mockClear();
    order.length = 0;
    const failed = await call("gemini_notebooks", { action: "add_source", notebook_id: "n", paths: ["a.txt"], urls: ["https://a.com", "https://b.com"] });
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("Already added: a.txt, https://a.com");
    // Files first: the upload tells new sources by what was listed before it.
    expect(order).toEqual(["files", "url", "url"]);
  });

  it("does not delete one of two skills of the same name", async () => {
    const { backend, call } = tools();
    const skill = (id: string) => ({ id, name: "notes", description: "", instructions: "", enabled: true, skillMd: "" });
    vi.spyOn(backend, "listSkills").mockResolvedValue([skill("s1"), skill("s2")]);
    const remove = vi.spyOn(backend, "deleteSkill").mockResolvedValue();
    const res = await call("gemini_skills", { action: "delete", skill: "notes" });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("s1, s2");
    expect(remove).not.toHaveBeenCalled();
    expect((await call("gemini_skills", { action: "delete", skill: "s2" })).ok).toBe(true);
  });

  it("reads a SKILL.md description that runs over several lines", async () => {
    const { backend, call } = tools();
    const create = vi.spyOn(backend, "createSkill").mockResolvedValue({ id: "i", name: "notes", description: "", instructions: "", enabled: true, skillMd: "" });
    fs.writeFileSync(path.join(home, "SKILL.md"), "---\nname: notes\ndescription: >\n  Use for meeting\n  notes.\n---\nSummarize.\n");
    await call("gemini_skills", { action: "create", path: "SKILL.md" });
    expect(create.mock.calls[0]![0].description).toBe("Use for meeting notes.");
    fs.writeFileSync(path.join(home, "SKILL.md"), "---\nname: notes\ndescription: Use for meeting\n  notes.\n---\nSummarize.\n");
    await call("gemini_skills", { action: "create", path: "SKILL.md" });
    expect(create.mock.calls[1]![0].description).toBe("Use for meeting notes.");
  });

  it("adds a skill again that was deleted in the web app meanwhile", async () => {
    vi.useFakeTimers();
    const { backend, rpc } = tools();
    rpc.mockImplementation(async (...args: unknown[]) => (args[0] === "fqaGEc" ? [["id1", "fresh-ideas", "", "", true]] : []));
    vi.spyOn(backend, "listSkills").mockResolvedValue([]);
    await backend.addSkill("fresh-ideas");
    vi.advanceTimersByTime(5 * 60_000);
    rpc.mockClear();
    await backend.addSkill("fresh-ideas");
    expect(rpc.mock.calls.map((c) => c[0])).toContain("fqaGEc");
  });

  it("finds the skill it created under the name Gemini gave it", async () => {
    vi.useFakeTimers();
    const { backend, hidden } = tools();
    const skill = { id: "new", name: "meeting-notes", description: "", instructions: "", enabled: true, skillMd: "md" };
    vi.spyOn(backend, "listSkills").mockResolvedValueOnce([]).mockResolvedValue([skill]);
    const page = { goto: async () => {}, evaluate: async () => "" };
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page, cdp: { send: async () => ({}) } });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    vi.spyOn(hidden, "waitFor").mockResolvedValue(true);
    vi.spyOn(hidden, "click").mockResolvedValue(undefined);
    const state = await finish(watch(backend.createSkill({ name: "Meeting Notes", description: "d", instructions: "i" })));
    expect(state.value?.id).toBe("new");
  });

  it("refuses days that are not a list, and shows when a plan is cut", async () => {
    const { backend, call } = tools();
    const update = vi.spyOn(backend, "updateSchedule");
    const res = await call("gemini_scheduled", { action: "update", schedule: "s", name: "n", days: "mon" });
    expect(res.ok).toBe(false);
    expect(update).not.toHaveBeenCalled();
    const plan = "word ".repeat(1_000);
    vi.spyOn(backend, "listSchedules").mockResolvedValue([{ id: "s", name: "s", active: true, when: "", timeZone: "", plan, raw: [] }]);
    expect((await call("gemini_scheduled", { action: "list" })).output).toContain("characters in all");
  });

  it("does not turn a schedule that is neither daily nor weekly into a daily one", () => {
    const monthly = parseSchedules([[["s1", "rent", true, null, null, [[1], [9]]]]])[0]!;
    expect(() => scheduleUpdateRequest(monthly, { hour: 10 })).toThrow(/daily nor weekly/);
    expect(() => scheduleUpdateRequest(monthly, { days: ["mon"] })).toThrow(/hour/);
    expect(() => scheduleUpdateRequest(monthly, { days: ["mon"], hour: 8 })).not.toThrow();
  });

  it("keeps the minutes of a schedule when only its days change", () => {
    const daily = parseSchedules([[["s1", "hello", true, [[8, 30]]]]])[0]!;
    const [weekly] = scheduleUpdateRequest(daily, { days: ["mon"] }) as unknown[][];
    expect(weekly![4]).toEqual([[1], [8, 30]]);
  });

  it("does not answer an unknown account action with the limits", async () => {
    const { backend, call } = tools();
    const limits = vi.spyOn(backend, "getUsageLimits");
    expect((await call("gemini_account", { action: "schedules" })).ok).toBe(false);
    expect(limits).not.toHaveBeenCalled();
  });

  it("does not call a pool without a credit count used up", () => {
    const limits = parseGeminiUsage({ data: { viewer: { if_can_see_usage_limits: { rpcs: { getUsageInfo: { pools: [{ poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.2 }] } } } } } });
    expect(geminiLimitReached(limits)).toBeUndefined();
    expect(limits.pools[0]).toMatchObject({ balance: 80, total: 100 });
  });

  it("keeps earlier downloads of a chat's media, and says when a file failed", async () => {
    const { backend, call } = tools();
    const mp4 = (mark: string) => Buffer.from(`0000ftyp${mark}`);
    vi.spyOn(backend, "chatMedia").mockResolvedValue({ text: "", media: ["a", "b"], previews: [] });
    const download = vi.spyOn(backend, "downloadImage").mockImplementation(async (url) => {
      if (url === "b") throw new Error("gone");
      return mp4("one");
    });
    const first = await call("gemini_chats", { action: "media", chat_id: "c_a" });
    expect(first.output).toContain("1 file could not be downloaded");
    download.mockResolvedValue(mp4("two"));
    await call("gemini_chats", { action: "media", chat_id: "c_a" });
    const saved = fs.readdirSync(path.join(home, "gemini-media")).map((f) => fs.readFileSync(path.join(home, "gemini-media", f)).toString());
    expect(saved).toContain("0000ftypone");
    expect(saved).toContain("0000ftyptwo");
  });

  it("does not return the chat page as the daily brief", async () => {
    vi.useFakeTimers();
    const { backend, hidden } = tools();
    const page = { url: () => APP, goto: async () => {}, evaluate: async () => "Hello, Ivan" };
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    const state = await finish(watch(backend.dailyBrief()));
    expect(state.value).toContain("no Daily brief");
  });

  it("does not report a Personal Intelligence change that did not happen", async () => {
    vi.useFakeTimers();
    const dom = new Dom();
    dom.add({ is: ["button"], attrs: { "aria-label": "Upload & tools" } });
    // Turning it on closes the menu and asks for consent instead.
    const toggle = dom.add({ is: ['[role="switch"]'], innerText: "Personal Intelligence", attrs: { "aria-checked": "false" }, click: () => void dom.els.splice(dom.els.indexOf(toggle), 1, ...[]) });
    const { backend, hidden } = domBackend(dom);
    const menu = toggle;
    hidden.click.mockImplementation(async (...args: unknown[]) => {
      if (args[3] === "the tools menu" && !dom.els.includes(menu)) dom.els.push(menu);
      else if (args[3] === "Personal Intelligence") menu.click!();
    });
    vi.spyOn(hidden, "acquireLane").mockResolvedValue({ page: dom, cdp: {} });
    vi.spyOn(hidden, "releaseLane").mockImplementation(() => {});
    vi.spyOn(hidden, "openChat").mockResolvedValue(undefined);
    vi.spyOn(hidden, "dismissDialogs").mockResolvedValue(undefined);
    const state = await finish(watch(backend.personalIntelligence(true)));
    expect(state.error?.message).toContain("did not switch");
  });
});
