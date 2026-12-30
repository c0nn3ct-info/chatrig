// Decoder for the ChatGPT web app's reply stream.
//
// chatgpt.com sends a turn as POST /backend-api/f/conversation and reads the
// reply as server-sent events. With `supported_encodings: ["v1"]` (what the
// page asks for) the stream is a sequence of JSON patches:
//
//   event: delta_encoding        data: "v1"
//   data: {"type": "input_message", ...}               the user's message as stored
//   event: delta  data: {"p": "", "o": "add", "v": {"message": {...}}, "c": 0}
//   event: delta  data: {"v": {"message": {...}}, "c": 1}   a new message, index 1
//   event: delta  data: {"o": "patch", "v": [{"p": "/message/content/parts/0", "o": "append", "v": "..."}]}
//   event: delta  data: {"v": " more"}                  appends to the last path
//   data: {"type": "message_stream_complete", ...}
//   data: [DONE]
//
// Each message index (`c`) holds one message of the turn: hidden system and
// tool messages, thought summaries, tool results (generated images) and the
// reply itself (assistant, channel "final"). Nothing here is documented by
// OpenAI; the shapes were read from live traffic in December 2026.

export interface ChatGptContent {
  content_type?: string;
  parts?: unknown[];
  content?: string;
  thoughts?: Array<{ summary?: string; content?: string }>;
  text?: string;
  [key: string]: unknown;
}

export interface ChatGptMessage {
  id?: string;
  author?: { role?: string; name?: string | null };
  content?: ChatGptContent;
  status?: string;
  end_turn?: boolean | string | null;
  recipient?: string;
  channel?: string | null;
  metadata?: Record<string, unknown>;
  create_time?: number | null;
}

/** What the reply stream has said so far, as the harness reads it. */
export interface ChatGptReply {
  conversationId?: string;
  /** The stored user message of this turn. */
  inputMessageId?: string;
  /** The reply's message id (the last assistant message of the turn). */
  responseId?: string;
  /** The reply text (final-channel assistant messages), without citation markers. */
  text: string;
  /** The part of `text` that is safe to stream: up to the first citation whose link has not arrived. */
  settledText: string;
  /** Thought summaries, in order. */
  thoughts: string[];
  /** Asset pointers of generated images ("sediment://file_...", "file-service://file-..."). */
  images: string[];
  /** The model that answered (web slug, e.g. "gpt-6-2-thinking"). */
  model?: string;
  /** The chat title, when the stream named it. */
  title?: string;
  /** An error the stream reported. */
  error?: string;
  /** Usage limits the stream reported (conversation_detail_metadata), when any is in effect. */
  limitNotice?: string;
  /** Whether image generation or another tool still runs after the stream (async_status, an async task). */
  pendingAsync: boolean;
  /** ChatGPT's own tools the model called in this turn, other than search and image generation ("functions.exec", "python"). */
  nativeTools: string[];
  /** ChatGPT's web tools the model reached for in this turn: search and the page's widgets ("web.run", "genui.search"). */
  webTools: string[];
  /** The stream has ended. */
  done: boolean;
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

interface PatchOp {
  p?: string;
  o?: string;
  v?: unknown;
}

/** Applies one JSON patch operation of the v1 encoding to `root`. */
function applyOp(root: Json, op: PatchOp): void {
  const keys = (op.p ?? "").split("/").filter((k) => k !== "");
  if (keys.length === 0) {
    if (isObj(op.v)) Object.assign(root, op.v);
    return;
  }
  let parent: unknown = root;
  for (const key of keys.slice(0, -1)) {
    if (Array.isArray(parent)) parent = parent[Number(key)];
    else if (isObj(parent)) {
      if (parent[key] === undefined || parent[key] === null) parent[key] = {};
      parent = parent[key];
    } else return;
  }
  const last = keys[keys.length - 1];
  const container = parent as Json | unknown[];
  const read = () => (Array.isArray(container) ? container[Number(last)] : (container as Json)[last]);
  const write = (value: unknown) => {
    if (Array.isArray(container)) container[Number(last)] = value;
    else (container as Json)[last] = value;
  };
  switch (op.o ?? "append") {
    case "append": {
      const current = read();
      if (typeof current === "string" && typeof op.v === "string") write(current + op.v);
      else if (Array.isArray(current)) write([...current, ...(Array.isArray(op.v) ? op.v : [op.v])]);
      else if (isObj(current) && isObj(op.v)) Object.assign(current, op.v);
      else if (current === undefined || current === null) write(op.v);
      else if (typeof op.v === "string") write(String(current) + op.v);
      break;
    }
    case "replace":
    case "add":
      write(op.v);
      break;
    case "truncate": {
      const current = read();
      if ((typeof current === "string" || Array.isArray(current)) && typeof op.v === "number") write(current.slice(0, op.v));
      break;
    }
    case "remove":
      if (Array.isArray(container)) container.splice(Number(last), 1);
      else delete (container as Json)[last];
      break;
    default:
      break;
  }
}

/** The text of a message's content: its string parts joined. */
export function contentText(content: ChatGptContent | undefined): string {
  if (!content) return "";
  if (Array.isArray(content.parts)) {
    return content.parts.map((p) => (typeof p === "string" ? p : isObj(p) && typeof p.text === "string" ? p.text : "")).join("");
  }
  if (typeof content.text === "string") return content.text;
  return typeof content.content === "string" ? content.content : "";
}

/** Asset pointers of the images in a message's content. */
export function contentImages(content: ChatGptContent | undefined): string[] {
  const out: string[] = [];
  for (const part of Array.isArray(content?.parts) ? content!.parts : []) {
    if (isObj(part) && part.content_type === "image_asset_pointer" && typeof part.asset_pointer === "string") out.push(part.asset_pointer);
  }
  return out;
}

/**
 * Spans that are the model's own text, where nothing reads as the page's markup: code (fenced or inline), its tool
 * call blocks and what it escaped. A span still open at the end counts, so a reply reads the same while it streams.
 */
const LITERAL = /(`{3,})[\s\S]*?(?:\1|$)|<escape>[\s\S]*?(?:<\/escape>|$)|<(local_tool_call|tool_call)\b[^<>]*>[\s\S]*?(?:<\/\2>|$)|`[^`\n]+`/g;

/** A link without the tag ChatGPT adds to it; the link's other parameters stay. */
const untracked = (text: string): string => text.replace(/\?utm_source=chatgpt\.com&/g, "?").replace(/[?&]utm_source=chatgpt\.com/g, "");

/**
 * Reply text as a reader sees it: citation and entity markers (private-use
 * characters U+E200..U+E206 around "cite", "entity", "turn0search1") are
 * replaced with the links the page shows, or dropped.
 */
export function cleanReplyText(text: string, references?: unknown): string {
  let out = text;
  for (const ref of Array.isArray(references) ? references : []) {
    if (!isObj(ref) || typeof ref.matched_text !== "string" || !ref.matched_text) continue;
    if (!/[\uE200-\uE206]/.test(ref.matched_text)) continue;
    let replacement = "";
    if (typeof ref.alt === "string" && ref.alt.trim()) replacement = ref.alt;
    else if (Array.isArray(ref.items) && isObj(ref.items[0]) && typeof ref.items[0].url === "string") {
      const item = ref.items[0];
      replacement = ` ([${typeof item.title === "string" && item.title ? item.title : "source"}](${untracked(String(item.url))}))`;
    } else if (ref.type === "entity") {
      // Without a name of its own, the marker's is read below.
      if (typeof ref.name !== "string" || !ref.name) continue;
      replacement = ref.name;
    }
    out = out.split(ref.matched_text).join(replacement);
  }
  // Markers without a reference: an entity keeps its name, anything else goes.
  out = out.replace(/\uE200entity\uE202\[\s*"[^"]*"\s*,\s*"([^"]*)"[^\uE201]*\uE201/g, "$1");
  out = out.replace(/\uE200[^\uE201]*\uE201/g, "");
  // A marker still arriving.
  out = out.replace(/\uE200[^\uE200\uE201\n]*$/, "");
  out = out.replace(/[\uE200-\uE206]/g, "");

  const literal: string[] = [];
  out = out.replace(LITERAL, (span: string) => {
    // The model wraps literal markup (tags the page would otherwise read) in <escape>; the page shows what is inside.
    const shown = span.startsWith("<escape>")
      ? span.replace(/<\/?escape>/g, "").replace(/<\/?e(?:s(?:c(?:a(?:p(?:e)?)?)?)?)?$/, "")
      : span.replace(/<escape>([\s\S]*?)<\/escape>/g, "$1");
    return `\u0000${literal.push(shown) - 1}\u0000`;
  });
  out = out.replace(/<\/?escape>/g, "").replace(/<\/?e(?:s(?:c(?:a(?:p(?:e)?)?)?)?)?$/, "");
  // Citations in the page's component markup point at the turn's search results, which only the page can show.
  out = out.replace(/ ?<Cite\s+refs=\{\[[^\]]*\]\}\s*\/>/g, "");
  // The page's own components (weather cards, status badges) become plain text.
  out = out
    .replace(/<card\b[^>]*>([\s\S]*?)<\/card>/g, (_, body: string) => cardText(body))
    .replace(/<(badge|caption)(?:\s+[a-z-]+="[^"]*")*\s*>([^<]*)<\/\1>/g, "$2")
    // A component the page draws from its own data ('<CurrencyConverterWidgetWithSource from_currency="EUR" ... />',
    // '<Cite ref="turn0search1"/>'): the reply's text carries what it shows; one with a text of its own keeps that text.
    // Only tags with attributes: a bare '<Button />' in the text is the text's own.
    .replace(/([ \t]*)<[A-Z][A-Za-z0-9]*(\s+[A-Za-z_][\w-]*=[^<>]*)\/>([ \t]*)/g, (tag: string, before: string, attrs: string, after: string, at: number, whole: string) => {
      const own = /(?:^|\s)(?:name|label|text|title)="([^"]+)"/.exec(attrs)?.[1];
      if (own) return `${before}${own}${after}`;
      // The words around it stay apart; at a line's edge or before punctuation the spaces go with it.
      const left = whole[at - 1];
      const right = whole[at + tag.length];
      return (before || after) && left && left !== "\n" && right && !/[\n.,;:!?)\]]/.test(right) ? " " : "";
    })
    .replace(/\n{3,}/g, "\n\n");
  return untracked(out).replace(/\u0000(\d+)\u0000/g, (mark: string, i: string) => literal[Number(i)] ?? mark);
}

/** Where the first web citation without a link yet starts, or -1. */
function unlinkedCitation(raw: string, references: unknown): number {
  for (const m of raw.matchAll(/\uE200cite\uE202[^\uE200\uE201]*\uE201/g)) {
    if (!cleanReplyText(m[0], references)) return m.index;
  }
  return -1;
}

/** A component card of the page ('<card><row><icon/><title>1°C</title>...</row></card>') as lines of text; a row's (or grid item's) parts share a line. */
function cardText(body: string): string {
  const lines = (s: string) =>
    s
      .replace(/<(?:icon|divider|spacer|image|img)\b[^<>]*\/>/g, "")
      .replace(/<\/(?:text|title|caption|label|col|column|stack|box|grid)>/g, "\n")
      .replace(/<\/?[a-z][a-zA-Z-]*(?:\s[^<>]*)?\/?>/g, "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  // A row of columns (an hourly forecast) reads as a line per column; any other row as one line.
  const row = (inner: string) =>
    /<col\b/.test(inner)
      ? [...inner.matchAll(/<col\b[^>]*>([\s\S]*?)<\/col>/g)].map((m) => lines(m[1]).join(" · ")).filter(Boolean).join("\n")
      : lines(inner).join(" · ");
  const rows = expandEach(body).replace(/<(row|grid-item|item|cell)\b[^>]*>([\s\S]*?)<\/\1>/g, (_, _tag: string, inner: string) => `\n${row(inner)}\n`);
  return lines(rows).join("\n");
}

/**
 * Expands the page's template loops ('{#each [{t:"6 PM",v:16}] as h}<text>{h.t}</text>{/each}') with their data; a
 * loop whose data does not read as a list is dropped.
 */
function expandEach(text: string): string {
  return text.replace(/\{#each\s+(\[[\s\S]*?\])\s+as\s+([A-Za-z_]\w*)\}([\s\S]*?)\{\/each\}/g, (_, list: string, name: string, body: string) => {
    let items: unknown;
    try {
      items = JSON.parse(list.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":'));
    } catch {
      return "";
    }
    if (!Array.isArray(items)) return "";
    const field = new RegExp(`\\{${name}\\.(\\w+)\\}`, "g");
    return items.map((item) => body.replace(field, (_m: string, key: string) => {
      const value = item && typeof item === "object" ? (item as Record<string, unknown>)[key] : undefined;
      return value === undefined || value === null ? "" : String(value);
    })).join("\n");
  });
}

/**
 * The part of a reply's text that can be shown while it streams: a page component still open at the end (a card or
 * badge the page has not closed yet, or the start of its tag) waits until it is whole and reads as text, and so does
 * what may go once more text arrives (spaces before a component's tag, a link's tracking tag).
 */
export function streamableText(text: string): string {
  const fences = text.match(/```/g)?.length ?? 0;
  if (fences % 2) return text;
  const tail = text.lastIndexOf("```") + 1;
  const open = (tag: string) => {
    const at = text.lastIndexOf(`<${tag}`);
    return at >= tail && !text.includes(`</${tag}>`, at) ? at : -1;
  };
  // A widget's tag ('<CurrencyConverter...' up to its '/>').
  const widget = (() => {
    const m = /<[A-Z][A-Za-z0-9]*(?:\s[^<>]*)?$/.exec(text);
    return m ? m.index : -1;
  })();
  // "?utm_source=chatgpt.com" arriving: it is taken out once whole.
  const parameter = Math.max(text.lastIndexOf("?"), text.lastIndexOf("&"));
  const tracking = parameter >= 0 && "utm_source=chatgpt.com".startsWith(text.slice(parameter + 1)) ? parameter : -1;
  const cut = [open("card"), open("badge"), open("caption"), widget, tracking, text.search(/<(?:c(?:a(?:r(?:d)?|p(?:t(?:i(?:o(?:n)?)?)?)?)?)?|b(?:a(?:d(?:g(?:e)?)?)?)?)?$/)]
    .filter((i) => i >= tail)
    .sort((a, b) => a - b)[0];
  if (cut === undefined) return text;
  return cut === widget ? text.slice(0, cut).replace(/[ \t]+$/, "") : text.slice(0, cut);
}

/**
 * Where `full` goes on from the `shown` text of the same reply: its end, or, when the reply's text changed under what
 * was already streamed, the place after the last words both have. Nothing after that is lost.
 */
export function resumeAt(shown: string, full: string): number {
  if (full.startsWith(shown)) return shown.length;
  for (let n = Math.min(24, shown.length); n >= 6; n--) {
    const words = shown.slice(-n);
    let best = -1;
    for (let i = full.indexOf(words); i >= 0; i = full.indexOf(words, i + 1)) {
      if (best < 0 || Math.abs(i + n - shown.length) < Math.abs(best - shown.length)) best = i + n;
    }
    if (best >= 0) return best;
  }
  let same = 0;
  while (same < shown.length && shown[same] === full[same]) same++;
  return same;
}

/** The model slug a message reports. */
function modelOf(message: ChatGptMessage): string | undefined {
  const md = message.metadata ?? {};
  const slug = md.resolved_model_slug ?? md.model_slug;
  return typeof slug === "string" ? slug : undefined;
}

/** Whether a message is the visible reply (not a hidden system, tool-call or commentary message). */
function isReplyMessage(message: ChatGptMessage): boolean {
  if (message.author?.role !== "assistant") return false;
  if (message.recipient && message.recipient !== "all") return false;
  if (message.channel && message.channel !== "final") return false;
  if (message.metadata?.is_visually_hidden_from_conversation === true) return false;
  const type = message.content?.content_type ?? "text";
  return type === "text" || type === "multimodal_text" || type === "code";
}

/**
 * Reads the SSE body of one /backend-api/f/conversation call, chunk by chunk,
 * and keeps the reply it describes.
 */
export class ChatGptReplyStream {
  private buffer = "";
  private readonly messages = new Map<number, Json>();
  private current = 0;
  private lastPath?: string;
  private lastOp?: string;
  private conversationId?: string;
  private inputMessageId?: string;
  private title?: string;
  private error?: string;
  private limitNotice?: string;
  private asyncPending = false;
  private complete = false;
  private ended = false;

  /**
   * `replaysSource`: the first turn of a new branch. Its stream sends the source chat's messages again (tool calls
   * among them) before the turn's own, which start after the new user message.
   */
  constructor(private readonly replaysSource = false) {}

  /** Feeds a chunk of the response body; returns whether anything changed. */
  push(chunk: string): boolean {
    // On the whole buffer: a chunk may end between the two characters of a line break.
    this.buffer = (this.buffer + chunk).replace(/\r\n/g, "\n");
    let changed = false;
    for (;;) {
      const end = this.buffer.indexOf("\n\n");
      if (end < 0) break;
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      if (this.event(block)) changed = true;
    }
    return changed;
  }

  /** Flushes a last event without its blank line (the body ended). */
  end(): void {
    if (this.buffer.trim()) this.event(this.buffer);
    this.buffer = "";
    this.ended = true;
  }

  /** Whether the body ended in the middle of a message, without the stream's closing event. */
  cut(): boolean {
    return this.ended && !this.complete && !this.asyncPending && this.turnMessages().at(-1)?.status === "in_progress";
  }

  private event(block: string): boolean {
    let name = "";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    const raw = data.join("\n").trim();
    if (!raw) return false;
    if (raw === "[DONE]") {
      this.complete = true;
      return true;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return false;
    }
    if (name === "delta_encoding") return false;
    if (!isObj(value)) return false;
    if (typeof value.type === "string") return this.typed(value);
    if (name === "delta" || "o" in value || "p" in value || "v" in value) return this.delta(value);
    // The older encoding: whole messages.
    if (isObj(value.message)) {
      const id = (value.message as ChatGptMessage).id;
      let index = [...this.messages.entries()].find(([, m]) => (m.message as ChatGptMessage)?.id === id)?.[0];
      if (index === undefined) index = this.messages.size;
      this.messages.set(index, { message: value.message });
      if (typeof value.conversation_id === "string") this.conversationId = value.conversation_id;
      if (typeof value.error === "string" && value.error) this.error = value.error;
      return true;
    }
    if (typeof value.error === "string" && value.error) {
      this.error = value.error;
      return true;
    }
    return false;
  }

  private typed(value: Json): boolean {
    if (typeof value.conversation_id === "string") this.conversationId = value.conversation_id;
    switch (value.type) {
      case "input_message": {
        const message = isObj(value.input_message) ? (value.input_message as ChatGptMessage) : undefined;
        if (message?.id) this.inputMessageId = message.id;
        return true;
      }
      case "title_generation":
        if (typeof value.title === "string") this.title = value.title;
        return true;
      case "message_stream_complete":
        this.complete = true;
        return true;
      case "stream_handoff":
        // The rest comes another way: the reply is still being written.
        this.asyncPending = true;
        return true;
      case "conversation_detail_metadata": {
        const limits = Array.isArray(value.model_limits) ? value.model_limits : [];
        const blocked = Array.isArray(value.blocked_features) ? value.blocked_features : [];
        const notes = [...limits, ...blocked].map((l) => (isObj(l) ? String(l.message ?? l.text ?? l.description ?? "") : "")).filter(Boolean);
        if (notes.length) this.limitNotice = notes.join(" ");
        return Boolean(notes.length);
      }
      case "conversation_async_status":
      case "async_status":
        this.asyncPending = Number(value.async_status ?? value.status ?? 0) > 0;
        return true;
      case "error":
      case "moderation":
        if (value.type === "error" || (isObj(value.moderation_response) && value.moderation_response.blocked)) {
          this.error = String(value.message ?? value.error ?? value.detail ?? "ChatGPT reported an error.");
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  private delta(value: Json): boolean {
    if (typeof value.c === "number") this.current = value.c;
    const op = value.o as string | undefined;
    const v = value.v;
    // A new message at this index.
    if (isObj(v) && isObj(v.message) && (value.p === undefined || value.p === "") && (op === undefined || op === "add")) {
      this.messages.set(this.current, { ...v });
      if (typeof v.conversation_id === "string") this.conversationId = v.conversation_id;
      if (typeof v.error === "string" && v.error) this.error = v.error;
      this.lastPath = undefined;
      this.lastOp = undefined;
      return true;
    }
    const root = this.messages.get(this.current);
    if (!root) return false;
    if (Array.isArray(v) && (op === undefined || op === "patch") && (value.p === undefined || value.p === "")) {
      for (const one of v) {
        if (!isObj(one)) continue;
        applyOp(root, one as PatchOp);
        this.lastPath = one.p as string | undefined;
        this.lastOp = one.o as string | undefined;
      }
      return true;
    }
    if (value.p === undefined && op === undefined) {
      // Shorthand: more of the last operation.
      if (this.lastPath === undefined) return false;
      applyOp(root, { p: this.lastPath, o: this.lastOp ?? "append", v });
      return true;
    }
    applyOp(root, { p: value.p as string | undefined, o: op, v });
    this.lastPath = value.p as string | undefined;
    this.lastOp = op;
    return true;
  }

  /** The turn's messages in stream order. */
  turnMessages(): ChatGptMessage[] {
    const all = [...this.messages.entries()].sort(([a], [b]) => a - b).map(([, m]) => m.message as ChatGptMessage).filter(Boolean);
    if (!this.replaysSource) return all;
    if (this.inputMessageId) {
      const own = all.findIndex((m) => m.id === this.inputMessageId);
      return own < 0 ? all : all.slice(own + 1);
    }
    // Nothing is the turn's own until its message is named; a stream that ended without naming it has it last.
    if (!this.complete && !this.ended) return [];
    return all.slice(all.findLastIndex((m) => m.author?.role === "user") + 1);
  }

  /** The reply as it stands. */
  reply(): ChatGptReply {
    const messages = this.turnMessages();
    let text = "";
    let settledText = "";
    let held = false;
    const thoughts: string[] = [];
    const images: string[] = [];
    let responseId: string | undefined;
    let thinkingId: string | undefined;
    let model: string | undefined;
    let pendingAsync = this.asyncPending;
    const nativeTools: string[] = [];
    const webTools: string[] = [];
    for (const message of messages) {
      const recipient = message.recipient ?? "all";
      if (message.author?.role === "assistant" && /^(functions\.|python|container\.|computer\.|canmore\.)/.test(recipient) && !nativeTools.includes(recipient)) {
        nativeTools.push(recipient);
      }
      if (message.author?.role === "assistant" && /^(web|genui)\./.test(recipient) && !webTools.includes(recipient)) webTools.push(recipient);
      model = modelOf(message) ?? model;
      const content = message.content;
      const type = content?.content_type;
      // History names a reply by the turn's last message, and may not keep a thinking block still open: one counts
      // only while there is nothing else.
      if (message.id && (message.author?.role === "assistant" || message.author?.role === "tool")) {
        if (type === "thoughts") thinkingId = message.id;
        else responseId = message.id;
      }
      if (type === "thoughts") {
        for (const t of content?.thoughts ?? []) {
          const line = [t.summary, t.content].filter((s) => typeof s === "string" && s.trim()).join(": ");
          if (line) thoughts.push(line);
        }
        continue;
      }
      // Generated images come in tool messages (and again, hidden, as commentary).
      for (const pointer of contentImages(content)) {
        if (message.author?.role !== "user" && !images.includes(pointer)) images.push(pointer);
      }
      const md = message.metadata ?? {};
      if (md.image_gen_async === true || (typeof md.async_task_type === "string" && md.async_task_type && message.status !== "finished_successfully")) {
        pendingAsync = true;
      }
      if (isReplyMessage(message)) {
        const raw = contentText(content);
        const part = cleanReplyText(raw, md.content_references);
        if (part) text = text ? `${text}\n\n${part}` : part;
        if (held) continue;
        const streaming = !this.complete && !this.ended && message.status === "in_progress";
        const at = streaming ? unlinkedCitation(raw, md.content_references) : -1;
        held = at >= 0;
        const settled = held ? cleanReplyText(raw.slice(0, at), md.content_references) : part;
        if (settled) settledText = settledText ? `${settledText}\n\n${settled}` : settled;
      }
    }
    return {
      conversationId: this.conversationId,
      inputMessageId: this.inputMessageId,
      responseId: responseId ?? thinkingId,
      text,
      settledText,
      thoughts,
      images,
      model,
      title: this.title,
      error: this.error,
      limitNotice: this.limitNotice,
      pendingAsync,
      nativeTools,
      webTools,
      done: this.complete,
    };
  }
}
