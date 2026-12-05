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
        const closeIdx = lower.indexOf(this.activeCloseTag);
        if (closeIdx !== -1) {
          this.buffer = this.buffer.slice(closeIdx + this.activeCloseTag.length);
          this.activeCloseTag = null;
          continue;
        }
        const keep = Math.max(0, this.activeCloseTag.length - 1);
        if (this.buffer.length > keep) {
          this.buffer = this.buffer.slice(this.buffer.length - keep);
        }
        break;
      }
    }

    return output;
  }

  flush(): string {
    if (this.activeCloseTag) {
      this.buffer = "";
      this.activeCloseTag = null;
      return "";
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
  const regex = /<(?:local_)?tool_call>\s*([\s\S]*?)\s*<\/(?:local_)?tool_call>/gi;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = regex.exec(fullText)) !== null) {
    index += 1;
    const id = `${idPrefix}_${index}`;
    const raw = match[1].trim();
    const cleaned = stripCodeFences(raw);

    if (cleaned.includes("<function=")) {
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
