// Decoder for Claude's `/chat_conversations/<id>/completion` SSE stream.
//
// Each turn streams Anthropic-style message events over SSE:
//   event: conversation_ready  data: {"type":"conversation_ready", ...}
//   event: message_start       data: {"type":"message_start","message":{"uuid":"...","parent_uuid":"...","model":"..."}}
//   event: content_block_start data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"|"text"|"tool_use"|"tool_result", ...}}
//   event: content_block_delta data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta"|"text_delta"|"input_json_delta"|"citations_delta", ...}}
//   event: content_block_stop  data: {"type":"content_block_stop","index":0}
//   event: message_delta       data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}
//   event: message_limit       data: {"type":"message_limit","message_limit":{"type":"within_limit","windows":{...}}}
//   event: message_stop        data: {"type":"message_stop"}

export interface ClaudeCitation {
  title?: string;
  url: string;
}

export interface ClaudeArtifact {
  id: string;
  title?: string;
  type?: string;
  language?: string;
  content: string;
}

export interface ClaudeReply {
  /** UUID of the user message stored for this turn (`parent_uuid`). */
  inputMessageId?: string;
  /** UUID of the assistant message (`message.uuid`). */
  responseId?: string;
  /** Visible assistant text blocks joined in order. */
  text: string;
  /** Streaming thinking text (extended thinking). */
  thinkingText: string;
  /** Completed thought summaries or thinking blocks. */
  thoughts: string[];
  /** Deduplicated web search / citation links attached to the reply. */
  citations: ClaudeCitation[];
  /** Artifacts emitted through Claude's `artifacts` tool or `<antArtifact>` tags. */
  artifacts: ClaudeArtifact[];
  /** Sandbox output file paths created by Claude's wiggle / code-execution tools. */
  wiggleFiles: string[];
  /** Model id reported in `message_start`. */
  model?: string;
  /** Stop reason from `message_delta`. */
  stopReason?: string;
  /** Error message when the stream ended with an `error` event. */
  error?: string;
  /** Error type (`rate_limit_error`, `overloaded_error`, ...). */
  errorType?: string;
  /** The error came as an `error` event, which leaves the reply unfinished (not as the message limit of a whole one). */
  failed: boolean;
  /** Warning notice when approaching a usage limit. */
  limitNotice?: string;
  /** Raw `message_limit` payload for updating the account's limits cache. */
  messageLimit?: Record<string, unknown>;
  /** Claude's own tools invoked in this turn other than web search/fetch (`repl`, `bash_tool`, `artifacts`, ...). */
  nativeTools: string[];
  /** Stream reached `message_stop`. */
  done: boolean;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

interface ContentBlockState {
  type: string;
  text: string;
  thinking: string;
  summaries: string[];
  toolName?: string;
  toolId?: string;
  toolInput?: Json;
  inputJson: string;
  toolResultContent?: unknown;
  citations: ClaudeCitation[];
}

const SEARCH_TOOLS = new Set(["web_search", "web_fetch", "brave_search", "google_search"]);
const OUTPUT_DIR = "/mnt/user-data/outputs/";

/** The path starting at `at` of a text: up to the quote or bracket that opened it, else up to the next space. */
function pathAt(text: string, at: number): string {
  const line = text.slice(at).split(/[\r\n]/, 1)[0];
  const scheme = /(?:computer|sandbox|file):(?:\/\/)?$/i.exec(text.slice(Math.max(0, at - 12), at))?.[0] ?? "";
  const before = at - scheme.length - 1;
  const opener = text[before] ?? "";
  if (opener === "(" && text[before - 1] === "]") {
    // A Markdown link runs to its closing bracket; encoded spaces are read back.
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "(") depth++;
      else if (line[i] === ")" && depth-- === 0) {
        const target = line.slice(0, i).replace(/\s+"[^"]*"$/, "");
        try {
          return decodeURIComponent(target);
        } catch {
          return target;
        }
      }
    }
  }
  const closer = opener === "<" ? ">" : /["'`]/.test(opener) ? opener : "";
  const close = closer ? line.indexOf(closer) : -1;
  // "\n" written out is JSON's line break inside a string, not part of a name.
  if (close > 0) return line.slice(0, close).split(/\\[nrt]/)[0].replace(/\\+$/, "");
  const read = /^(?:\\ |(?!\\[nrt])[^\s"'`<>|])*/.exec(line)![0];
  let path = read.replace(/\\ /g, " ");
  if (!/[.,;:!?]$/.test(path)) path += restOfName(path, line.slice(read.length));
  // The sentence's own punctuation, and a bracket the path did not open.
  const unopened = () => {
    const last = path.at(-1) ?? "";
    const open = ({ ")": "(", "]": "[", "}": "{" } as Record<string, string>)[last];
    return Boolean(open) && path.split(open).length < path.split(last).length;
  };
  while (/[.,;:!?*\\]$/.test(path) || unopened()) path = path.slice(0, -1);
  return path;
}

/** The output files a text, or a tool's input or result, names. */
export function claudeOutputPaths(value: unknown, key = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => claudeOutputPaths(v, key));
  if (isObj(value)) return Object.entries(value).flatMap(([k, v]) => claudeOutputPaths(v, k));
  if (typeof value !== "string") return [];
  // A field that names a path holds it whole, spaces and all.
  const whole = value.trim();
  if (/path/i.test(key) && whole.startsWith(OUTPUT_DIR) && !/[\r\n]/.test(whole)) return [whole];
  const out: string[] = [];
  for (let at = value.indexOf(OUTPUT_DIR); at >= 0; at = value.indexOf(OUTPUT_DIR, at + OUTPUT_DIR.length)) {
    const path = pathAt(value, at);
    if (path.length > OUTPUT_DIR.length) out.push(path);
  }
  return out;
}

/** Extensions of the files Claude makes, which close a name written with spaces in bare prose. */
const NAME_END = "xlsx|xlsm|xls|csv|tsv|docx|doc|pptx|ppt|pdf|png|jpe?g|gif|webp|svg|zip|md|txt|html|json|ya?ml|py|ipynb";
/** Words a sentence puts between a file without an extension and the next thing it names. */
const NOT_IN_A_NAME = new Set("and or is are was were has have then also both plus in to as into from with и или в на".split(" "));
/** Files that have no extension to miss. */
const NO_EXTENSION = /(?:^|\/)(?:Makefile|Dockerfile|LICENSE|README|Gemfile|Procfile|Rakefile)$/;

/**
 * The rest of a name with spaces that was read up to the first one ("Sales" of "Sales Q3.xlsx"): a few words without
 * punctuation between them, up to a file extension. "" when the sentence reads otherwise.
 */
function restOfName(path: string, rest: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!name || /\.[A-Za-z0-9]{1,8}$/.test(name) || NO_EXTENSION.test(path)) return "";
  const word = "[^\\s\"'`<>|\\\\/,;:!?]";
  const found = new RegExp(`^(?: +[^\\s"'\`<>|\\\\/.,;:!?]+){0,7}? +${word}*?\\.(?:${NAME_END})(?=$|[\\s"'\`<>|,;:!?)\\]}*_]|\\.(?:\\s|$))`, "i").exec(rest)?.[0] ?? "";
  return found.trim().split(/ +/).some((w) => NOT_IN_A_NAME.has(w.toLowerCase())) ? "" : found;
}

/** Each file once, without a name read only up to its first space when it was also read whole. */
export function wholePaths(paths: string[]): string[] {
  return [...new Set(paths)].filter((p) => /\.[A-Za-z0-9]{1,8}$/.test(p) || !paths.some((q) => q.startsWith(`${p} `)));
}

function cleanCitationUrl(raw: string): string {
  // The link's other parameters stay.
  return raw.trim().replace(/\?utm_source=claude\.ai&/g, "?").replace(/[?&]utm_source=claude\.ai\b/g, "");
}

/** Extracts `<antArtifact ...>...</antArtifact>` blocks from text when present; of one written twice, the last. */
export function extractInlineArtifacts(text: string): ClaudeArtifact[] {
  const out = new Map<string, ClaudeArtifact>();
  const re = /<antArtifact\b([^>]*)>([\s\S]*?)<\/antArtifact>/g;
  for (const m of text.matchAll(re)) {
    const attrs = m[1] ?? "";
    const attr = (name: string) => new RegExp(`${name}=(["'])([\\s\\S]*?)\\1`).exec(attrs)?.[2] || undefined;
    const id = attr("identifier") ?? `artifact-${out.size + 1}`;
    out.set(id, { id, title: attr("title"), type: attr("type"), language: attr("language"), content: m[2] ?? "" });
  }
  return [...out.values()];
}

/**
 * Applies one call of the `artifacts` tool (create, rewrite, or an update that replaces `old_str` with `new_str`) to
 * the artifacts so far, and gives the one it made or changed.
 */
export function applyArtifactCall(artifacts: Map<string, ClaudeArtifact>, input: Json, fallbackId?: string): ClaudeArtifact | undefined {
  const text = (value: unknown, before?: string) => (typeof value === "string" && value ? value : before);
  const id = text(input.id, fallbackId) ?? `artifact-${artifacts.size + 1}`;
  const before = artifacts.get(id);
  let content = typeof input.content === "string" ? input.content : undefined;
  if (content === undefined && before && typeof input.old_str === "string" && typeof input.new_str === "string") {
    const next = input.new_str;
    content = before.content.replace(input.old_str, () => next);
  }
  if (content === undefined) return undefined;
  const artifact = { id, title: text(input.title, before?.title), type: text(input.type, before?.type), language: text(input.language, before?.language), content };
  artifacts.set(id, artifact);
  return artifact;
}

/**
 * A reply's text blocks as one text. What a citation splits is joined as it was; blocks on the two sides of a tool
 * call or of thinking are separate passages.
 */
export function joinTextBlocks(blocks: Array<{ type: string; text?: string }>): string {
  let out = "";
  let apart = false;
  for (const block of blocks) {
    if (block.type !== "text") {
      apart = true;
      continue;
    }
    if (!block.text) continue;
    out += out && apart && !/\s$/.test(out) && !/^\s/.test(block.text) ? `\n\n${block.text}` : block.text;
    apart = false;
  }
  return out;
}

/** Formats citations as a Markdown `Sources:` footer when none of the URLs are already linked in `text`. */
export function appendCitationSources(text: string, citations: ClaudeCitation[]): string {
  // Linked already: the address itself, not one that only starts the same.
  const linked = (url: string) => new RegExp(`${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w\\-%=&#]|/[\\w\\-%=&#?.]|[.?]\\w)`).test(text);
  const missing = citations.filter((c) => c.url && !linked(c.url));
  if (missing.length === 0) return text;
  const lines = missing.map((c) => `- [${c.title?.trim() || c.url}](${c.url})`);
  return `${text.trimEnd()}\n\nSources:\n${lines.join("\n")}`;
}

export class ClaudeReplyStream {
  private buffer = "";
  private readonly blocks = new Map<number, ContentBlockState>();
  private inputMessageId?: string;
  private responseId?: string;
  private model?: string;
  private stopReason?: string;
  private error?: string;
  private errorType?: string;
  private failed = false;
  private limitNotice?: string;
  private messageLimit?: Json;
  private legacyText = "";
  private complete = false;
  private ended = false;

  /** Feeds a network chunk; returns true when visible state changed. */
  push(chunk: string): boolean {
    this.buffer += chunk;
    let changed = false;
    for (;;) {
      const separator = /\r?\n\r?\n/.exec(this.buffer);
      if (!separator) break;
      const block = this.buffer.slice(0, separator.index);
      this.buffer = this.buffer.slice(separator.index + separator[0].length);
      if (this.onEvent(block)) changed = true;
    }
    return changed;
  }

  /** Flushes any trailing event when the HTTP response closes. */
  end(): void {
    if (this.buffer.trim()) this.onEvent(this.buffer);
    this.buffer = "";
    this.ended = true;
  }

  /** Whether the body ended in the middle of the reply: neither its stop reason nor its closing event arrived. */
  cut(): boolean {
    return this.ended && !this.complete && !this.stopReason && !this.error && this.blocks.size > 0;
  }

  private onEvent(rawBlock: string): boolean {
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of rawBlock.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    const raw = dataLines.join("\n").trim();
    if (!raw) return false;
    if (raw === "[DONE]") {
      this.complete = true;
      return true;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!isObj(payload)) return false;
    const type = typeof payload.type === "string" ? payload.type : eventName;
    if (type === "ping" || type === "conversation_ready") return false;

    switch (type) {
      case "message_start": {
        const msg = isObj(payload.message) ? payload.message : {};
        if (typeof msg.id === "string" && msg.id.startsWith("goodbye_")) return false;
        if (typeof msg.uuid === "string" && msg.uuid) this.responseId = msg.uuid;
        else if (typeof msg.id === "string" && msg.id) this.responseId = msg.id;
        const parent = msg.parent_uuid ?? msg.parent_message_uuid;
        if (typeof parent === "string" && parent && !parent.startsWith("00000000-")) {
          this.inputMessageId = parent;
        }
        if (typeof msg.model === "string" && msg.model) this.model = msg.model;
        return true;
      }

      case "content_block_start": {
        const index = typeof payload.index === "number" ? payload.index : this.blocks.size;
        const cb = isObj(payload.content_block) ? payload.content_block : {};
        const cbType = typeof cb.type === "string" ? cb.type : "text";
        const citations: ClaudeCitation[] = [];
        for (const c of Array.isArray(cb.citations) ? cb.citations : []) {
          if (isObj(c) && typeof c.url === "string" && c.url) {
            citations.push({ url: cleanCitationUrl(c.url), title: typeof c.title === "string" ? c.title : undefined });
          }
        }
        this.blocks.set(index, {
          type: cbType,
          text: typeof cb.text === "string" ? cb.text : "",
          thinking: typeof cb.thinking === "string" ? cb.thinking : "",
          summaries: [],
          toolName: typeof cb.name === "string" ? cb.name : undefined,
          toolId: typeof cb.id === "string" ? cb.id : undefined,
          toolInput: isObj(cb.input) && Object.keys(cb.input).length > 0 ? cb.input : undefined,
          inputJson: "",
          toolResultContent: cb.content ?? cb.display_content,
          citations,
        });
        return true;
      }

      case "content_block_delta": {
        const index = typeof payload.index === "number" ? payload.index : Math.max(0, this.blocks.size - 1);
        let state = this.blocks.get(index);
        if (!state) {
          state = { type: "text", text: "", thinking: "", summaries: [], inputJson: "", citations: [] };
          this.blocks.set(index, state);
        }
        const delta = isObj(payload.delta) ? payload.delta : {};
        const dt = typeof delta.type === "string" ? delta.type : "";
        if (dt === "text_delta" && typeof delta.text === "string") {
          state.text += delta.text;
          return true;
        }
        if (dt === "thinking_delta" && typeof delta.thinking === "string") {
          state.thinking += delta.thinking;
          return true;
        }
        if (dt === "thought_summary_delta" || dt === "thinking_summary_delta") {
          const summaryObj = isObj(delta.summary) ? delta.summary : delta;
          const s = typeof summaryObj.summary === "string" ? summaryObj.summary : typeof summaryObj.text === "string" ? summaryObj.text : "";
          if (s.trim()) {
            state.summaries.push(s.trim());
            return true;
          }
          return false;
        }
        if (dt === "input_json_delta" && typeof delta.partial_json === "string") {
          state.inputJson += delta.partial_json;
          return true;
        }
        if ((dt === "citations_delta" || dt === "citation_start_delta") && isObj(delta.citation) && typeof delta.citation.url === "string") {
          state.citations.push({
            url: cleanCitationUrl(delta.citation.url),
            title: typeof delta.citation.title === "string" ? delta.citation.title : undefined,
          });
          return true;
        }
        if (!dt && typeof delta.text === "string") {
          state.text += delta.text;
          return true;
        }
        return false;
      }

      case "content_block_stop":
        return false;

      case "message_delta": {
        const delta = isObj(payload.delta) ? payload.delta : {};
        if (typeof delta.stop_reason === "string" && delta.stop_reason) {
          this.stopReason = delta.stop_reason;
          return true;
        }
        return false;
      }

      case "message_limit": {
        const ml = isObj(payload.message_limit) ? payload.message_limit : {};
        this.messageLimit = ml;
        const status = String(ml.type ?? "");
        const resolved = isObj(ml.resolved) ? ml.resolved : {};
        const notice = typeof resolved.notice === "string" ? resolved.notice : "";
        if (status === "exceeded_limit") {
          this.errorType = "rate_limit_error";
          this.error = notice || "Usage limit reached.";
          return true;
        }
        if (status === "approaching_limit" && notice) {
          this.limitNotice = notice;
          return true;
        }
        return true;
      }

      case "message_stop":
        this.complete = true;
        return true;

      case "completion": {
        // Legacy completion event fallback.
        if (typeof payload.completion === "string") {
          this.legacyText += payload.completion;
          if (typeof payload.model === "string") this.model = payload.model;
          if (payload.stop_reason) this.complete = true;
          return true;
        }
        return false;
      }

      case "error": {
        const err = isObj(payload.error) ? payload.error : payload;
        this.errorType = typeof err.type === "string" ? err.type : "error";
        this.error = String(err.message ?? payload.message ?? "Claude reported a stream error.");
        this.failed = true;
        return true;
      }

      default:
        return false;
    }
  }

  reply(): ClaudeReply {
    const ordered = [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, b]) => b);
    let thinkingText = "";
    const thoughts: string[] = [];
    const citations: ClaudeCitation[] = [];
    const seenUrls = new Set<string>();
    const made = new Map<string, ClaudeArtifact>();
    const wiggleFiles: string[] = [];
    const nativeTools: string[] = [];

    for (const block of ordered) {
      for (const c of block.citations) {
        if (c.url && !seenUrls.has(c.url)) {
          seenUrls.add(c.url);
          citations.push(c);
        }
      }
      if (block.type === "thinking") {
        if (block.thinking) thinkingText += (thinkingText ? "\n" : "") + block.thinking;
        if (block.summaries.length) thoughts.push(...block.summaries);
        else if (block.thinking.trim()) thoughts.push(block.thinking.trim());
        continue;
      }
      if (block.type === "text") continue;
      if (block.type === "tool_use" && block.toolName) {
        if (!SEARCH_TOOLS.has(block.toolName) && !nativeTools.includes(block.toolName)) {
          nativeTools.push(block.toolName);
        }
        let parsed = block.toolInput;
        if (!parsed && block.inputJson.trim()) {
          try {
            const candidate = JSON.parse(block.inputJson);
            if (isObj(candidate)) parsed = candidate;
          } catch {
            // still streaming partial JSON
          }
        }
        if (parsed) {
          if (block.toolName === "artifacts") applyArtifactCall(made, parsed, block.toolId);
          wiggleFiles.push(...claudeOutputPaths(parsed));
        }
        continue;
      }
      if (block.type === "tool_result" && block.toolResultContent !== undefined) {
        wiggleFiles.push(...claudeOutputPaths(block.toolResultContent));
      }
    }

    const text = joinTextBlocks(ordered) || this.legacyText;
    const artifacts = [...made.values(), ...extractInlineArtifacts(text).filter((a) => !made.has(a.id))];
    wiggleFiles.push(...claudeOutputPaths(text));

    return {
      inputMessageId: this.inputMessageId,
      responseId: this.responseId,
      text,
      thinkingText,
      thoughts,
      citations,
      artifacts,
      wiggleFiles: wholePaths(wiggleFiles),
      model: this.model,
      stopReason: this.stopReason,
      error: this.error,
      errorType: this.errorType,
      failed: this.failed,
      limitNotice: this.limitNotice,
      messageLimit: this.messageLimit,
      nativeTools,
      done: this.complete,
    };
  }
}
