// Decoder for the Gemini Web reply stream.
//
// Gemini Web sends replies on the downstream GET of a WebChannel session as
// length-prefixed chunks. processSession carries protobuf payloads:
//
//   <length>\n[[<seq>,["<base64 protobuf>"]],...]
//
// executeGraphqlStream carries objects whose event.payloadJson contains a
// GraphQL response. Both transports send snapshots of the response so far.

/** One protobuf field value: a varint, or the raw bytes of anything else. */
type ProtoValue = bigint | Uint8Array;
type ProtoMessage = Map<number, ProtoValue[]>;

function readVarint(buf: Uint8Array, start: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let i = start;
  for (;;) {
    if (i >= buf.length) throw new RangeError("truncated varint");
    const byte = buf[i++];
    result |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if (!(byte & 0x80)) return [result, i];
  }
}

/** Parses one protobuf message, or returns undefined when the bytes are not one. */
export function parseProto(buf: Uint8Array): ProtoMessage | undefined {
  const out: ProtoMessage = new Map();
  let i = 0;
  try {
    while (i < buf.length) {
      let key: bigint;
      [key, i] = readVarint(buf, i);
      const field = Number(key >> 3n);
      const wireType = Number(key & 7n);
      if (field === 0) return undefined;
      let value: ProtoValue;
      if (wireType === 0) {
        [value, i] = readVarint(buf, i);
      } else if (wireType === 1 || wireType === 5) {
        const size = wireType === 1 ? 8 : 4;
        value = buf.subarray(i, i + size);
        i += size;
      } else if (wireType === 2) {
        let len: bigint;
        [len, i] = readVarint(buf, i);
        const end = i + Number(len);
        if (end > buf.length) return undefined;
        value = buf.subarray(i, end);
        i = end;
      } else {
        return undefined;
      }
      if (i > buf.length) return undefined;
      const list = out.get(field);
      if (list) list.push(value);
      else out.set(field, [value]);
    }
  } catch {
    return undefined;
  }
  return out;
}

/** The first value at a field path, decoding nested messages on the way. */
function at(buf: Uint8Array | undefined, ...path: number[]): ProtoValue | undefined {
  let cur: ProtoValue | undefined = buf;
  for (const field of path) {
    if (!(cur instanceof Uint8Array)) return undefined;
    cur = parseProto(cur)?.get(field)?.[0];
    if (cur === undefined) return undefined;
  }
  return cur;
}

const utf8 = new TextDecoder();

function text(value: ProtoValue | undefined): string | undefined {
  return value instanceof Uint8Array ? utf8.decode(value) : undefined;
}

function varint(value: ProtoValue | undefined): number | undefined {
  return typeof value === "bigint" ? Number(value) : undefined;
}

/** What one reply frame says about the response. Absent fields were not in it. */
export interface GeminiReplyFrame {
  seq: number;
  /** `c_…`: the conversation (chat). */
  conversationId?: string;
  /** `r_…`: this response. */
  responseId?: string;
  /** `rc_…`: the reply candidate whose text is shown. */
  candidateId?: string;
  /** The reply's full markdown so far. */
  text?: string;
  /** The heading Gemini shows while it thinks. */
  thoughtTitle?: string;
  /** The model's display name, e.g. "4 Hydrogen" or "3.5 Flash-Lite". */
  model?: string;
  /** The model's internal id (16 hex digits). */
  modelId?: string;
  /** The chat title Gemini gives a new conversation. */
  title?: string;
  /** Set on the frame that completes the reply text. */
  done?: boolean;
  /** Download links of images the reply generated, in order. */
  images?: string[];
  /** Download links of the originals of generated media (music, video, images). */
  media?: string[];
}

/** Where the reply text shows a generated image (the web app swaps in the picture). */
const IMAGE_PLACEHOLDER = /\n?https?:\/\/googleusercontent\.com\/image_generation_content\/\d+[^\s]*\n?/g;
const IMAGE_LINK = /^https:\/\/lh3\.googleusercontent\.com\/gg(-dl)?\/[A-Za-z0-9_\-=]+$/;
const MEDIA_LINK = /^https:\/\/contribution\.usercontent\.google\.com\/download\?\S+$/;

/**
 * A generated image's link at its original size. Without options the link serves a 512 px preview, even the
 * download link (gg-dl/); `=s0` asks for the original (2048 px for a square image).
 */
export function originalImageUrl(url: string): string {
  if (!IMAGE_LINK.test(url)) return url;
  const options = url.indexOf("=", url.lastIndexOf("/"));
  return `${options === -1 ? url : url.slice(0, options)}=s0`;
}

/** Every string field anywhere in a message that matches `pattern` exactly, in order. */
function findStrings(buf: Uint8Array, pattern: RegExp, out: string[] = [], depth = 0): string[] {
  const fields = parseProto(buf);
  if (!fields || depth > 16) return out;
  for (const values of fields.values()) {
    for (const v of values) {
      if (!(v instanceof Uint8Array)) continue;
      const s = utf8.decode(v);
      if (pattern.test(s)) {
        if (!out.includes(s)) out.push(s);
      } else if (v.length > 2) {
        findStrings(v, pattern, out, depth + 1);
      }
    }
  }
  return out;
}

/** Reply text without the placeholders of generated images. */
export function stripImagePlaceholders(text: string): string {
  return text.replace(IMAGE_PLACEHOLDER, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Source markers Gemini puts into replies about attached files ("[cite: 1]", "[cite_start]"). A bare "[cite]" is the writer's. */
const CITATION_MARKER = /[ \t]?\[(?:cite:\s*\d[\d,\s-]*|cite_(?:start|end)(?::\s*\d[\d,\s-]*)?)\]/g;

/** Links the web app replaces with a card, image, video or other rich content. */
const CONTENT_PLACEHOLDER = /\n?https?:\/\/googleusercontent\.com\/[a-z_]+_content\/\d+[^\s]*/g;

/**
 * Links Gemini makes of bare URLs ("[https://x](https://x)"). They break URLs
 * inside tool calls and code, so they are turned back into the plain URL.
 */
const AUTOLINK = /\[((?:https?|mailto):[^\]\s]+)\]\(\1\)/g;

/** Gemini's own layout widgets in reply text, which its page renders as UI. */
const TEXTBOX_WIDGET = /<TextBox\s+text="([^"]*)"\s*\/>/g;
const IMAGE_WIDGET = /<Image\s+alt="([^"]*)"[^>]*\/>/g;
const unquote = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * What is not prose (the first group): a tool call or a fenced code block, open ones running to the end, and inline
 * code. Widgets are matched after it, so that a backtick inside one does not start a code span.
 */
const SPANS = /(<(local_tool_call|tool_call)>[\s\S]*?(?:<\/\2>|(?![\s\S]))|^[ \t]*(?:>[ \t]*|(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}(?=[^`\n]*$)|~{3,})[\s\S]*?(?:\n[ \t]*(?:>[ \t]*)*\3[`~]*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n|<(?:local_)?tool_call>[ \t]*\n)[\s\S])*?(?<!`)\4(?!`))|<(?:TextBox|Image)\s(?:[^>"]|"[^"]*")*\/>/gm;

function cleanProse(text: string): string {
  return text
    .replace(CITATION_MARKER, "")
    .replace(CONTENT_PLACEHOLDER, "")
    .replace(TEXTBOX_WIDGET, (_m, inner: string) => unquote(inner))
    .replace(IMAGE_WIDGET, (_m, alt: string) => `[image: ${unquote(alt)}]`);
}

/**
 * Reply text as the model wrote it: no citation markers, rich-content placeholders, autolinks or layout widgets.
 * Code and tool calls keep all but the autolinks: a marker or a widget there is part of what was written.
 */
export function cleanReplyText(text: string): string {
  const linked = text.replace(AUTOLINK, "$1");
  let out = "";
  let from = 0;
  for (const match of linked.matchAll(SPANS)) {
    const kept = match[1];
    if (kept === undefined) continue; // a widget is prose
    out += cleanProse(linked.slice(from, match.index)) + kept;
    from = match.index + kept.length;
  }
  return out + cleanProse(linked.slice(from));
}

/** Where the end of an unfinished reply starts that cleaning may treat differently once more of it is there. */
function unstableFrom(text: string): number {
  let cut = text.length;
  const hold = (i: number) => {
    if (i >= 0 && i < cut) cut = i;
  };
  // A citation marker or an autolink still arriving.
  hold(text.search(/\[(?:c(?:i(?:t(?:e[\w:, \t-]*)?)?)?|h(?:t(?:t(?:ps?)?)?)?|m(?:a(?:i(?:l(?:to?)?)?)?)?)?$/));
  hold(text.search(/\[(?:https?|mailto):(?:[^\]\s]*|[^\]\s]*\](?:\([^\s]*)?)$/));
  // A placeholder link ends only at the next space.
  const word = text.search(/(?<!\S)\S*$/);
  const last = text.slice(word);
  if (last && ["https://googleusercontent.com/", "http://googleusercontent.com/"].some((link) => link.startsWith(last) || last.startsWith(link))) hold(word);
  // A widget.
  const tag = text.lastIndexOf("<");
  if (tag >= 0 && ["<TextBox ", "<Image "].some((name) => name.startsWith(text.slice(tag)))) hold(tag);
  hold(text.search(/<(?:TextBox|Image)\s(?:[^>"]|"[^"]*(?:"|$))*$/));
  // Inline code still open: what is in it stays once the closing backtick arrives.
  const prose = text.replace(SPANS, (match, kept) => (kept ? " ".repeat(match.length) : match));
  const tick = prose.indexOf("`", prose.lastIndexOf("\n\n") + 1);
  if (tick >= 0 && /\[cite|<TextBox|<Image|googleusercontent/.test(prose.slice(tick))) hold(tick);
  return cut;
}

/** The cleaned part of a reply still being written that later text will not take back. */
export function streamableReplyText(partial: string): string {
  // Trailing space goes with a marker or placeholder that may follow it.
  return cleanReplyText(partial.slice(0, unstableFrom(partial))).trimEnd();
}

/** Decodes one base64 reply payload, or returns undefined for other messages. */
export function decodeReplyPayload(seq: number, base64: string): GeminiReplyFrame | undefined {
  const buf = Buffer.from(base64, "base64");
  // 2 = channel message, 7.1 = response update, 4.4 = the response itself.
  const update = at(buf, 2, 7, 1);
  if (!(update instanceof Uint8Array)) return undefined;
  const response = at(update, 4, 4);
  if (!(response instanceof Uint8Array)) return undefined;
  const fields = parseProto(response);
  if (!fields) return undefined;
  const frame: GeminiReplyFrame = { seq };
  const ids = fields.get(2)?.[0];
  frame.conversationId = text(at(ids as Uint8Array, 1)) || undefined;
  frame.responseId = text(at(ids as Uint8Array, 2)) || undefined;
  const candidate = fields.get(5)?.[0];
  if (candidate instanceof Uint8Array) {
    frame.candidateId = text(at(candidate, 1)) || undefined;
    const body = at(candidate, 2);
    if (body instanceof Uint8Array) frame.text = text(at(body, 1)) ?? "";
    // Generated images sit deep in the candidate, each with a preview (gg/) and a
    // full-size download link (gg-dl/); keep the downloads when there are any.
    const links = findStrings(candidate, IMAGE_LINK);
    const downloads = links.filter((l) => l.includes("/gg-dl/"));
    if (links.length) frame.images = downloads.length ? downloads : links;
    const originals = findStrings(candidate, MEDIA_LINK);
    if (originals.length) frame.media = originals;
  }
  frame.thoughtTitle = text(at(response, 7, 6, 1)) || undefined;
  frame.model = text(fields.get(43)?.[0]) || undefined;
  frame.modelId = text(fields.get(40)?.[0]) || undefined;
  frame.title = text(at(response, 11, 1)) || undefined;
  if (varint(fields.get(15)?.[0]) === 1 || varint(at(update, 1)) === 1) frame.done = true;
  for (const key of Object.keys(frame) as Array<keyof GeminiReplyFrame>) {
    if (frame[key] === undefined) delete frame[key];
  }
  return frame;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Finds generated media links in the selected reply's structured content. */
function readGraphqlMedia(frame: GeminiReplyFrame, ...content: unknown[]): void {
  const images = new Set<string>();
  const media = new Set<string>();
  while (content.length) {
    const value = content.pop();
    if (typeof value !== "string") {
      const children = Array.isArray(value) ? value : Object.values(object(value));
      for (let i = children.length - 1; i >= 0; i--) content.push(children[i]);
    } else if (IMAGE_LINK.test(value)) {
      images.add(value);
    } else if (MEDIA_LINK.test(value)) {
      media.add(value);
    }
  }
  const downloads = [...images].filter((url) => url.includes("/gg-dl/"));
  if (images.size) frame.images = downloads.length ? downloads : [...images];
  if (media.size) frame.media = [...media];
}

/** Reads a generate snapshot from an executeGraphqlStream packet. */
function decodeGraphqlReply(seq: number, packet: unknown): GeminiReplyFrame | undefined {
  const payload = object(object(packet).event).payloadJson;
  if (typeof payload !== "string") return undefined;
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return undefined;
  }
  const generate = object(object(object(body).data).generate);
  const conversationId = stringValue(generate.conversationId);
  const responseId = stringValue(generate.requestId);
  if (!conversationId || !responseId) return undefined;

  const response = object(object(generate.turn).response);
  const candidateId = stringValue(response.selectedResponseId);
  const candidates = Array.isArray(response.modelResponses) ? response.modelResponses.map(object) : [];
  const candidate = candidates.find((item) => candidateId ? item.responseId === candidateId : candidates.length === 1);
  const frame: GeminiReplyFrame = { seq, conversationId, responseId };
  frame.candidateId = candidateId ?? stringValue(candidate?.responseId);
  frame.text = stringValue(object(candidate?.textResponse).text);
  const steps = object(candidate?.thoughts).thoughtSteps;
  if (Array.isArray(steps)) frame.thoughtTitle = stringValue(object(steps.at(-1)).thoughtHeader);
  frame.model = stringValue(response.modelAttributionName);
  frame.modelId = stringValue(response.responseBardModeId);
  frame.title = stringValue(object(generate.conversation).title);
  if (response.finalResponse === true) frame.done = true;
  readGraphqlMedia(frame, response.selectedParsedResponse, candidate);
  return frame;
}

/**
 * Splits the downstream into frames as bytes arrive. Feed it every chunk in
 * order; it returns the reply frames each chunk completed.
 */
export class GeminiReplyStream {
  private buffer = "";
  /** The channel sent its closing message; no more frames follow. */
  ended = false;

  push(chunk: string): GeminiReplyFrame[] {
    this.buffer += chunk;
    const frames: GeminiReplyFrame[] = [];
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const size = Number(this.buffer.slice(0, newline));
      if (!Number.isSafeInteger(size) || size < 0) {
        // Not a length prefix: drop the line rather than stall the stream.
        this.buffer = this.buffer.slice(newline + 1);
        continue;
      }
      // The length counts UTF-16 code units in practice (JavaScript strings).
      const start = newline + 1;
      if (this.buffer.length < start + size) break;
      const body = this.buffer.slice(start, start + size);
      this.buffer = this.buffer.slice(start + size);
      let messages: unknown;
      try {
        messages = JSON.parse(body);
      } catch {
        continue;
      }
      if (!Array.isArray(messages)) continue;
      for (const message of messages) {
        if (!Array.isArray(message)) continue;
        const [seq, payload] = message;
        if (typeof seq !== "number" || !Array.isArray(payload)) continue;
        for (const data of payload) {
          if (data === "IgA=") {
            this.ended = true; // An empty protobuf field 4 closes the channel.
            continue;
          }
          if (data === "noop") continue;
          const frame = typeof data === "string"
            ? decodeReplyPayload(seq, data)
            : decodeGraphqlReply(seq, data);
          if (frame) frames.push(frame);
        }
      }
    }
    return frames;
  }
}

/** Replies Gemini sends instead of an answer when it turns a request away. */
const CANNED_REPLIES = [
  "i'm having a hard time fulfilling your request",
  "i seem to be encountering an error",
  "sorry, something went wrong",
  "i'm just a language model",
  "я просто языковая модель",
  "something went wrong",
];

/** A reply as it is compared with the stock ones; Gemini writes both apostrophes. */
const cannedForm = (reply: string) => reply.trim().toLowerCase().replace(/\u2019/g, "'");

/** Whether a short reply is one of Gemini's stock refusals or error notes. */
export function isCannedReply(reply: string): boolean {
  const trimmed = cannedForm(reply);
  return trimmed.length < 200 && CANNED_REPLIES.some((start) => trimmed.startsWith(start));
}

/** Whether a reply still being written may turn out to be a stock refusal. */
export function couldBeCannedReply(reply: string): boolean {
  const trimmed = cannedForm(reply);
  return trimmed.length < 200 && CANNED_REPLIES.some((start) => start.startsWith(trimmed) || trimmed.startsWith(start));
}
