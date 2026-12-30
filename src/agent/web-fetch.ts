import type { QwenBackend } from "../qwen/protocol.js";
import type { ToolExecutionResult } from "./tools.js";

// web_fetch: read a URL as text. Plain HTTP first; pages that only render with
// JavaScript are opened in a separate Chrome tab when the browser backend is used.

const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 30_000;
const MIN_USEFUL_TEXT = 200;

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", bull: "•", middot: "·", deg: "°",
  times: "×", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", larr: "←", rarr: "→",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, code: string) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? m;
    const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}

interface Markup {
  baseUrl?: string;
  /** Preformatted blocks, set aside: the spacing of the rest is collapsed, theirs is the code itself. */
  blocks: string[];
  title?: string;
}

/**
 * `html` with its tags replaced: by the layout they stand for on the page, by nothing inside a link or a
 * preformatted block. One pass, and a closing tag that is nowhere ahead is looked for once: a page that leaves
 * thousands of tags open must not take hours.
 */
function replaceMarkup(html: string, page: Markup, inside?: "link" | "pre"): string {
  const out: string[] = [];
  const missing = new Set<string>();
  /** Where the first `closing` from `from` on ends, or -1. */
  const past = (closing: string, from: number): number => {
    const name = closing.toLowerCase();
    if (missing.has(name)) return -1;
    const pattern = new RegExp(closing, "gi");
    pattern.lastIndex = from;
    if (pattern.test(html)) return pattern.lastIndex;
    missing.add(name);
    return -1;
  };
  let at = 0;
  let close = -1;
  for (let open = html.indexOf("<"); open >= 0; open = html.indexOf("<", at)) {
    // Without a ">" ahead, nothing more is a tag.
    if (close <= open) close = html.indexOf(">", open + 1);
    if (close < 0) break;
    out.push(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      const end = past("-->", open + 4);
      if (end >= 0) {
        out.push(" ");
        at = end;
        continue;
      }
    }
    // A tag starts with a letter, "/", "!" or "?"; any other "<" is text ("x <= 5").
    if (!/[A-Za-z/!?]/.test(html[open + 1] ?? "")) {
      out.push("<");
      at = open + 1;
      continue;
    }
    const tag = html.slice(open, close + 1);
    at = close + 1;
    const hidden = /^<(script|style|noscript|svg|template)\b/i.exec(tag)?.[1];
    if (hidden) {
      const end = /^<svg\b[^<]*\/>$/i.test(tag) ? at : past(`</${hidden}>`, at);
      if (end >= 0) {
        out.push(" ");
        at = end;
        continue;
      }
    }
    if (inside !== "pre" && /^<pre\b/i.test(tag)) {
      const end = past("</pre>", at);
      if (end >= 0) {
        const code = decodeEntities(replaceMarkup(html.slice(at, end - "</pre>".length), page, "pre"));
        page.blocks.push(code.replace(/^\r?\n/, "").trimEnd());
        out.push(`\n\u0000${page.blocks.length - 1}\u0000\n`);
        at = end;
        continue;
      }
    }
    if (inside) {
      out.push(inside === "pre" && /^<br\s*\/?>$/i.test(tag) ? "\n" : "");
      continue;
    }
    const href = /^<a\s/i.test(tag) ? /[\s"'/]href\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] : undefined;
    if (href !== undefined) {
      const end = past("</a>", at);
      if (end >= 0) {
        const label = replaceMarkup(html.slice(at, end - "</a>".length), page, "link").trim();
        let target = href;
        try {
          target = page.baseUrl ? new URL(href, page.baseUrl).toString() : href;
        } catch {
          // keep the raw href
        }
        out.push(label && !target.startsWith("javascript:") ? `${label} (${target})` : label);
        at = end;
        continue;
      }
    }
    if (page.title === undefined && /^<title\b/i.test(tag)) {
      const end = past("</title>", at);
      if (end >= 0) page.title = decodeEntities(html.slice(at, end - "</title>".length)).replace(/\s+/g, " ").trim();
    }
    const heading = /^<h([1-6])\b/i.exec(tag)?.[1];
    out.push(heading ? `\n\n${"#".repeat(Number(heading))} `
      : /^<li\b/i.test(tag) ? "\n- "
      : /^<(br|hr)\s*\/?>$|^<\/(p|div|section|article|tr|h[1-6]|ul|ol|table|blockquote)>$/i.test(tag) ? "\n"
      : " ");
  }
  out.push(html.slice(at));
  return out.join("");
}

/** Readable text from HTML: drops scripts and styles, keeps headings, list items, link targets and code layout. */
export function htmlToText(html: string, baseUrl?: string): { title: string; text: string } {
  const page: Markup = { baseUrl, blocks: [] };
  const text = decodeEntities(replaceMarkup(html, page))
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `\`\`\`\n${page.blocks[Number(i)] ?? ""}\n\`\`\``);
  return { title: page.title ?? "", text };
}

/** The bytes of a page as text, in the encoding its headers or its own meta tag name (UTF-8 otherwise). */
function decodeBody(data: Buffer, contentType: string): string {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(data.subarray(0, 4096).toString("latin1"))?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(data);
  } catch {
    return data.toString("utf8");
  }
}

interface Fetched {
  status: number;
  contentType: string;
  body: string;
  /** Where the redirects led. */
  url: string;
  clipped: boolean;
}

/** The deny rule that covers an address, if one does. */
export type UrlDenial = (url: string) => string | undefined;

/** The user approved the address asked for, not wherever it sends the request on. */
function refuseDenied(urls: string[], denial: UrlDenial | undefined): void {
  for (const url of urls) {
    const rule = denial?.(url);
    if (rule) throw new Error(`it redirects to ${new URL(url).host}, which the permission rule ${rule} denies`);
  }
}

async function plainFetch(url: string, signal: AbortSignal, denial?: UrlDenial): Promise<Fetched> {
  let target = url;
  let res: Response;
  // Followed here, one at a time, so that every hop is checked before it is requested.
  for (let hops = 0; ; hops++) {
    res = await fetch(target, {
      signal,
      redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; chatrig)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
    });
    const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get("location") : null;
    if (!location) break;
    await res.body?.cancel().catch(() => {});
    if (hops >= 20) throw new Error("too many redirects");
    // Node reads header bytes as latin1; a server may write the address in raw UTF-8, which browsers accept.
    const next = new URL(Buffer.from(location, "latin1").toString("utf8"), target);
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error(`it redirects to a ${next.protocol} address`);
    refuseDenied([next.toString()], denial);
    target = next.toString();
  }
  const contentType = res.headers.get("content-type") ?? "";
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let clipped = false;
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_DOWNLOAD_BYTES) {
        chunks.push(value.subarray(0, MAX_DOWNLOAD_BYTES - size));
        clipped = true;
        await reader.cancel();
        break;
      }
      size += value.byteLength;
      chunks.push(value);
    }
  }
  const data = Buffer.concat(chunks);
  const textual = /^text\/|json|xml|javascript|charset=/i.test(contentType);
  if (res.ok && !textual && data.subarray(0, 8192).includes(0) && !/charset\s*=\s*utf-16/i.test(contentType)) {
    throw new Error(`it is a binary file (${contentType || "no content type"}, ${data.byteLength} bytes), not a page or text; download it with a shell command and open it with read_file`);
  }
  return { status: res.status, contentType, body: decodeBody(data, contentType), url: res.url || target, clipped };
}

export async function webFetchTool(
  args: Record<string, unknown>,
  backend: QwenBackend | undefined,
  signal?: AbortSignal,
  denial?: UrlDenial,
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

  if (mode === "browser" && !backend?.renderPage) {
    return { ok: false, output: "web_fetch cannot render pages without the browser backend; use render \"http\"." };
  }

  let title = "";
  let text = "";
  let via = "http";
  let status = 0;
  let clipped = false;
  let denied: string | undefined;
  try {
    let html = true;
    if (mode !== "browser") {
      const res = await plainFetch(url.toString(), combined, denial);
      status = res.status;
      clipped = res.clipped;
      // Only a web page is turned into text: XML, Markdown and code keep their tags.
      html = /html/i.test(res.contentType) || (!res.contentType && /^\s*<(!doctype html|html)\b/i.test(res.body));
      if (html) {
        ({ title, text } = htmlToText(res.body, res.url));
      } else {
        text = res.body;
      }
    }
    const needsBrowser = mode === "browser" || (mode === "auto" && html && status < 400 && text.length < MIN_USEFUL_TEXT);
    if (needsBrowser && backend?.renderPage) {
      try {
        const page = await backend.renderPage(url.toString(), combined);
        // Chrome follows redirects by itself: what it went through is checked before anything of the page is used.
        denied = page.urls?.find((hop) => denial?.(hop));
        refuseDenied(denied ? [denied] : [], denial);
        ({ title, text } = page.text.trim().length >= text.length ? { title: page.title, text: page.text } : { title, text });
        via = "browser";
        status = page.status ?? status;
      } catch (err) {
        // Without a browser, what plain HTTP brought is still the page.
        if (mode === "browser" || combined.aborted || denied) throw err;
      }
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
    : clipped ? "\n\n[the download stopped at 5 MB; the rest of the file is missing]" : "";
  return {
    ok: true,
    output: `# ${title || url.toString()}\nURL: ${url} (via ${via})\n\n${slice}${more}`,
  };
}
