import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeGeminiAccountTool } from "../src/agent/gemini-account-tools.js";
import { getHarnessPaths } from "../src/config.js";
import { GeminiBackend } from "../src/gemini/backend.js";
import { cleanReplyText, GeminiReplyStream } from "../src/gemini/frames.js";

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
