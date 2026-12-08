// Decoder for the Gemini Web reply stream.
//
// Since the web build of 2026-11-12, gemini.google.com sends chat turns over a
// WebChannel session (geminiweb-pa.clients6.google.com/v1/processSession). The
// reply arrives on the session's downstream GET as length-prefixed chunks:
//
//   <length>\n[[<seq>,["<base64 protobuf>"]],...]
//
// Each protobuf message is a full snapshot of the response so far (not a
// delta). The field numbers below were read from live traffic; nothing here is
// documented by Google.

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

/** Source markers Gemini puts into replies about attached files ("[cite: 1]", "[cite_start]"). */
const CITATION_MARKER = /\s?\[cite(?:_start|_end)?(?::\s*[\d,\s]+)?\]/g;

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

/** Reply text as the model wrote it: no citation markers, rich-content placeholders, autolinks or layout widgets. */
export function cleanReplyText(text: string): string {
  return text
    .replace(CITATION_MARKER, "")
    .replace(CONTENT_PLACEHOLDER, "")
    .replace(AUTOLINK, "$1")
    .replace(TEXTBOX_WIDGET, (_m, inner: string) => unquote(inner))
    .replace(IMAGE_WIDGET, (_m, alt: string) => `[image: ${unquote(alt)}]`);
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
      if (!Number.isInteger(size)) {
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
        const [seq, payload] = message as [number, unknown];
        if (!Array.isArray(payload) || typeof payload[0] !== "string") continue;
        const data = payload[0];
        if (data === "noop" || data.length < 8) {
          // "IgA=" (field 4, empty) closes the channel.
          if (data === "IgA=") this.ended = true;
          continue;
        }
        const frame = decodeReplyPayload(seq, data);
        if (frame) frames.push(frame);
      }
    }
    return frames;
  }
}

/** Replies Gemini sends instead of an answer when it turns a request away. */
const CANNED_REPLIES = [
  /^I'm having a hard time fulfilling your request/i,
  /^I seem to be encountering an error/i,
  /^Sorry, something went wrong/i,
  /^I'm just a language model/i,
  /^Я просто языковая модель/i,
  /^Something went wrong/i,
];

/** Whether a short reply is one of Gemini's stock refusals or error notes. */
export function isCannedReply(reply: string): boolean {
  const trimmed = reply.trim();
  return trimmed.length < 200 && CANNED_REPLIES.some((re) => re.test(trimmed));
}
