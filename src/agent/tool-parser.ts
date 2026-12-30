export interface ParsedToolCall {
  ok: true;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  raw: string;
}

export interface ToolParseError {
  ok: false;
  id: string;
  raw: string;
  error: string;
}

export type ExtractedToolCall = ParsedToolCall | ToolParseError;

const TAG_PAIRS = [
  { open: "<local_tool_call>", close: "</local_tool_call>" },
  { open: "<tool_call>", close: "</tool_call>" },
] as const;

/** The closing tag of a tool call: where it starts and where it ends. */
interface CallEnd {
  start: number;
  end: number;
}

/** The index past the JSON object that opens at `from`, or undefined while it is not closed. */
function endOfObject(text: string, from: number): number | undefined {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return undefined;
}

/** The index past the XML function call that opens at `from`, whatever its parameter values hold. */
function endOfFunction(text: string, from: number): number | "pending" | undefined {
  // Matched without lower-casing the text, which would shift the offsets for some characters.
  const open = /^<function=[^>\s]+>/i.exec(text.slice(from));
  if (!open) return /^<function=[^>\s]*$/i.test(text.slice(from)) ? "pending" : undefined;
  let at = from + open[0].length;
  for (;;) {
    at += /^\s*/.exec(text.slice(at))![0].length;
    const rest = text.slice(at);
    const last = /^<\/function>/i.exec(rest);
    if (last) return at + last[0].length;
    const parameter = /^<parameter=[^>\s]+>/i.exec(rest);
    if (!parameter) {
      const tail = rest.toLowerCase();
      return "</function>".startsWith(tail) || "<parameter=".startsWith(tail) || /^<parameter=[^>\s]*$/.test(tail)
        ? "pending" : undefined;
    }
    const close = /<\/parameter>/gi;
    close.lastIndex = at + parameter[0].length;
    if (!close.exec(text)) return "pending";
    at = close.lastIndex;
  }
}

/**
 * Where the call whose body starts `text` ends by its own structure: a JSON object or an XML function may quote a
 * closing tag, so the body is read through first. "pending" while more text could still complete it; undefined when
 * the body is not a well-formed call, and then the first closing tag ends it.
 */
function structuredEnd(text: string): CallEnd | "pending" | undefined {
  const from = /^\s*(?:```[\w-]*[ \t]*\r?\n\s*)?/.exec(text)![0].length;
  const head = text.slice(from, from + "<function=".length).toLowerCase();
  let body: number | "pending" | undefined;
  if (head.startsWith("{")) body = endOfObject(text, from) ?? "pending";
  else if (head === "<function=") body = endOfFunction(text, from);
  else return "<function=".startsWith(head) || /^`{1,3}[\w-]*[ \t\r]*$/.test(text.slice(from)) ? "pending" : undefined;
  if (typeof body !== "number") return body;
  const rest = text.slice(body);
  const close = /^\s*(?:```)?\s*(<\/(?:local_)?tool_call>)/i.exec(rest);
  if (close) return { start: body + close[0].length - close[1].length, end: body + close[0].length };
  return /^\s*`{0,3}\s*(?:<[^>]*)?$/.test(rest) ? "pending" : undefined;
}

function firstClose(text: string, tag: RegExp): CallEnd | undefined {
  const match = tag.exec(text);
  return match ? { start: match.index, end: match.index + match[0].length } : undefined;
}

function longestSuffixPrefixMatch(text: string, prefixTarget: string): number {
  const maxLen = Math.min(text.length, prefixTarget.length - 1);
  for (let len = maxLen; len > 0; len -= 1) {
    if (text.endsWith(prefixTarget.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Incrementally strips `<local_tool_call>...</local_tool_call>` and `<tool_call>...</tool_call>`
 * blocks from streamed assistant text so raw tool-call XML/JSON never leaks into user-facing prose.
 */
export class ToolStreamFilter {
  private buffer = "";
  private activeCloseTag: string | null = null;

  push(chunk: string): string {
    if (!chunk) return "";
    this.buffer += chunk;
    let output = "";

    while (this.buffer.length > 0) {
      const lower = this.buffer.toLowerCase();
      if (!this.activeCloseTag) {
        let earliestIdx = -1;
        let matchedPair: (typeof TAG_PAIRS)[number] | null = null;
        for (const pair of TAG_PAIRS) {
          const idx = lower.indexOf(pair.open);
          if (idx !== -1 && (earliestIdx === -1 || idx < earliestIdx)) {
            earliestIdx = idx;
            matchedPair = pair;
          }
        }

        // A closing tag with no opening one (the model sometimes ends a native call
        // this way) is dropped instead of shown.
        let orphanIdx = -1;
        let orphanLen = 0;
        for (const pair of TAG_PAIRS) {
          const idx = lower.indexOf(pair.close);
          if (idx !== -1 && (orphanIdx === -1 || idx < orphanIdx)) {
            orphanIdx = idx;
            orphanLen = pair.close.length;
          }
        }
        if (orphanIdx !== -1 && (earliestIdx === -1 || orphanIdx < earliestIdx)) {
          output += this.buffer.slice(0, orphanIdx);
          this.buffer = this.buffer.slice(orphanIdx + orphanLen);
          continue;
        }

        if (earliestIdx !== -1 && matchedPair) {
          output += this.buffer.slice(0, earliestIdx);
          this.buffer = this.buffer.slice(earliestIdx + matchedPair.open.length);
          this.activeCloseTag = matchedPair.close;
          continue;
        }

        let holdLen = 0;
        for (const pair of TAG_PAIRS) {
          holdLen = Math.max(holdLen, longestSuffixPrefixMatch(lower, pair.open), longestSuffixPrefixMatch(lower, pair.close));
        }
        output += this.buffer.slice(0, this.buffer.length - holdLen);
        this.buffer = this.buffer.slice(this.buffer.length - holdLen);
        break;
      } else {
        // The buffer holds the whole block so far; only a ">" can complete it.
        if (!chunk.includes(">")) break;
        const structured = structuredEnd(this.buffer);
        if (structured === "pending") break;
        const close = structured ?? firstClose(this.buffer, new RegExp(this.activeCloseTag, "i"));
        if (!close) break;
        this.buffer = this.buffer.slice(close.end);
        this.activeCloseTag = null;
      }
    }

    return output;
  }

  flush(): string {
    if (this.activeCloseTag) {
      // The call never completed by its structure, so its first closing tag ends it after all.
      const close = firstClose(this.buffer, new RegExp(this.activeCloseTag, "i"));
      const after = close ? this.buffer.slice(close.end) : "";
      this.buffer = "";
      this.activeCloseTag = null;
      return after ? this.push(after) + this.flush() : "";
    }
    const rest = this.buffer;
    this.buffer = "";
    return rest;
  }
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function parseXmlFunctionCall(body: string): { name: string; arguments: Record<string, unknown> } | null {
  const fnMatch = /<function=([^>\s]+)>([\s\S]*?)<\/function>/i.exec(body);
  if (!fnMatch) return null;
  const name = fnMatch[1].trim();
  const inner = fnMatch[2];
  const args: Record<string, unknown> = {};
  const paramRegex = /<parameter=([^>\s]+)>([\s\S]*?)<\/parameter>/gi;
  let m: RegExpExecArray | null;
  while ((m = paramRegex.exec(inner)) !== null) {
    const key = m[1].trim();
    let valText = m[2];
    if (valText.startsWith("\n")) valText = valText.slice(1);
    if (valText.endsWith("\n")) valText = valText.slice(0, -1);
    if (valText === "true") {
      args[key] = true;
    } else if (valText === "false") {
      args[key] = false;
    } else if (/^-?\d+(\.\d+)?$/.test(valText.trim())) {
      args[key] = Number(valText.trim());
    } else {
      args[key] = valText;
    }
  }
  return { name, arguments: args };
}

export function extractToolCalls(fullText: string, idPrefix = "tc"): ExtractedToolCall[] {
  const results: ExtractedToolCall[] = [];
  const opening = /<(?:local_)?tool_call>/gi;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = opening.exec(fullText)) !== null) {
    const rest = fullText.slice(opening.lastIndex);
    const structured = structuredEnd(rest);
    const close = typeof structured === "object" ? structured : firstClose(rest, /<\/(?:local_)?tool_call>/i);
    if (!close) break;
    opening.lastIndex += close.end;
    index += 1;
    const id = `${idPrefix}_${index}`;
    const raw = rest.slice(0, close.start).trim();
    const cleaned = stripCodeFences(raw);

    // Only a body that is an XML call: JSON may quote one in a string.
    if (/^<function=/i.test(cleaned)) {
      const xmlParsed = parseXmlFunctionCall(cleaned);
      if (xmlParsed) {
        results.push({
          ok: true,
          id,
          name: xmlParsed.name,
          arguments: xmlParsed.arguments,
          raw,
        });
        continue;
      }
    }

    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        results.push({
          ok: false,
          id,
          raw,
          error: "Tool call JSON must be an object with 'name' and 'arguments'.",
        });
        continue;
      }

      const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
      if (!name) {
        results.push({
          ok: false,
          id,
          raw,
          error: "Missing non-empty string 'name' in tool call JSON.",
        });
        continue;
      }

      let rawArgs: unknown = parsed.arguments ?? parsed.parameters ?? {};
      if (typeof rawArgs === "string") {
        try {
          rawArgs = JSON.parse(rawArgs);
        } catch (err) {
          results.push({
            ok: false,
            id,
            raw,
            error: `Invalid JSON string in 'arguments': ${(err as Error).message}`,
          });
          continue;
        }
      }

      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        results.push({
          ok: false,
          id,
          raw,
          error: "'arguments' must be a JSON object.",
        });
        continue;
      }

      results.push({
        ok: true,
        id,
        name,
        arguments: rawArgs as Record<string, unknown>,
        raw,
      });
    } catch (err) {
      results.push({
        ok: false,
        id,
        raw,
        error: `Failed to parse tool call JSON: ${(err as Error).message}`,
      });
    }
  }

  return results;
}
