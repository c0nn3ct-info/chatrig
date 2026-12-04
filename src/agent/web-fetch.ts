import type { QwenBackend } from "../qwen/protocol.js";
import type { ToolExecutionResult } from "./tools.js";

// web_fetch: read a URL as text. Plain HTTP first; pages that only render with
// JavaScript are opened in a separate Chrome tab when the browser backend is used.

const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 30_000;
const MIN_USEFUL_TEXT = 200;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

/** Readable text from HTML: drops scripts and styles, keeps headings, list items and link targets. */
export function htmlToText(html: string, baseUrl?: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  let body = html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  body = body.replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = inner.replace(/<[^>]+>/g, "").trim();
    let target = href;
    try {
      target = baseUrl ? new URL(href, baseUrl).toString() : href;
    } catch {
      // keep the raw href
    }
    return label && !target.startsWith("javascript:") ? `${label} (${target})` : label;
  });
  body = body
    .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => `\n\n${"#".repeat(Number(n))} `)
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|h[1-6]|ul|ol|table|pre|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, code: string) => {
      if (code[0] === "#") {
        const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[code.toLowerCase()] ?? m;
    });
  const text = body
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

async function plainFetch(url: string, signal: AbortSignal): Promise<{ status: number; contentType: string; body: string }> {
  const res = await fetch(url, {
    signal,
    redirect: "follow",
    headers: { "user-agent": "Mozilla/5.0 (compatible; qwen-web-harness)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
  });
  const contentType = res.headers.get("content-type") ?? "";
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DOWNLOAD_BYTES) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  }
  return { status: res.status, contentType, body: Buffer.concat(chunks).toString("utf8") };
}

export async function webFetchTool(
  args: Record<string, unknown>,
  backend: QwenBackend | undefined,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const raw = typeof args.url === "string" ? args.url.trim() : "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, output: "Error: 'url' must be an absolute http(s) URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, output: "Error: only http and https URLs are supported." };
  }
  const maxChars = typeof args.max_chars === "number" && args.max_chars > 0 ? Math.min(100_000, Math.trunc(args.max_chars)) : DEFAULT_MAX_CHARS;
  const offset = typeof args.offset === "number" && args.offset > 0 ? Math.trunc(args.offset) : 0;
  const mode = args.render === "browser" ? "browser" : args.render === "http" ? "http" : "auto";
  const timeout = AbortSignal.timeout(45_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let title = "";
  let text = "";
  let via = "http";
  let status = 0;
  try {
    if (mode !== "browser") {
      const res = await plainFetch(url.toString(), combined);
      status = res.status;
      if (/html|xml/i.test(res.contentType) || /^\s*</.test(res.body)) {
        ({ title, text } = htmlToText(res.body, url.toString()));
      } else {
        text = res.body;
      }
    }
    const needsBrowser = mode === "browser" || (mode === "auto" && status < 400 && text.length < MIN_USEFUL_TEXT);
    if (needsBrowser && backend?.renderPage) {
      const page = await backend.renderPage(url.toString(), combined);
      ({ title, text } = page.text.trim().length >= text.length ? { title: page.title, text: page.text } : { title, text });
      via = "browser";
      status = page.status ?? status;
    }
  } catch (err) {
    return { ok: false, output: `web_fetch failed for ${url}: ${(err as Error).message}` };
  }
  if (status >= 400) {
    return { ok: false, output: `HTTP ${status} from ${url}\n${text.slice(0, 2000)}` };
  }
  const slice = text.slice(offset, offset + maxChars);
  const more = offset + maxChars < text.length
    ? `\n\n[${text.length - offset - maxChars} more characters; call again with offset ${offset + maxChars}]`
    : "";
  return {
    ok: true,
    output: `# ${title || url.toString()}\nURL: ${url} (via ${via})\n\n${slice}${more}`,
  };
}
