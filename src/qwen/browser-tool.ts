import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";

// A test browser for the agent: one Chrome tab per session, separate from the
// chat.qwen.ai tab. Elements are addressed by numbered refs from the last snapshot.

export interface BrowserActionResult {
  url: string;
  title: string;
  text: string;
  screenshot?: Buffer;
}

const consoleLogs = new WeakMap<Page, string[]>();

function watchConsole(page: Page): void {
  if (consoleLogs.has(page)) return;
  const logs: string[] = [];
  consoleLogs.set(page, logs);
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") logs.push(`${msg.type()}: ${msg.text()}`.slice(0, 500));
    if (logs.length > 50) logs.shift();
  });
  page.on("pageerror", (err) => logs.push(`exception: ${err.message}`.slice(0, 500)));
}

/** Remembers which Chrome tab belongs to which session across process restarts. */
export class BrowserTabRegistry {
  constructor(private readonly file: string) {}

  private read(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }

  get(key: string): string | undefined {
    return this.read()[key];
  }

  set(key: string, targetId: string | undefined): void {
    const all = this.read();
    if (targetId) all[key] = targetId;
    else delete all[key];
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // Replaced in one step: another process reading half a file would save it without the other sessions' tabs.
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

async function targetIdOf(context: BrowserContext, page: Page): Promise<string | undefined> {
  try {
    const cdp = await context.newCDPSession(page);
    const info = (await cdp.send("Target.getTargetInfo")) as { targetInfo?: { targetId?: string } };
    await cdp.detach().catch(() => {});
    return info.targetInfo?.targetId;
  } catch {
    return undefined;
  }
}

export async function findSessionTab(context: BrowserContext, registry: BrowserTabRegistry, key: string): Promise<Page | undefined> {
  const wanted = registry.get(key);
  if (!wanted) return undefined;
  for (const page of context.pages()) {
    if (!page.isClosed() && (await targetIdOf(context, page)) === wanted) return page;
  }
  return undefined;
}

export async function openSessionTab(
  context: BrowserContext,
  registry: BrowserTabRegistry,
  key: string,
  open: () => Promise<Page> = () => context.newPage(),
): Promise<Page> {
  const page = await open();
  registry.set(key, await targetIdOf(context, page));
  return page;
}

async function snapshot(page: Page): Promise<string> {
  const data = await page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    document.querySelectorAll("[data-qwen-ref]").forEach((el) => el.removeAttribute("data-qwen-ref"));
    const selector = "a[href], button, input, textarea, select, summary, [role=button], [role=link], [role=checkbox], [role=tab], [role=menuitem], [contenteditable=true], [onclick]";
    const lines: string[] = [];
    let n = 0;
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (!visible(el) || n >= 150) continue;
      n += 1;
      el.setAttribute("data-qwen-ref", String(n));
      const h = el as HTMLElement & { value?: string; type?: string; placeholder?: string; checked?: boolean; disabled?: boolean };
      // The snapshot goes to the web chat: a password, typed or filled in by Chrome, does not.
      const value = h.type === "password" && h.value ? "(hidden)" : h.value ?? "";
      const name = (el.getAttribute("aria-label") || h.innerText || h.placeholder || el.getAttribute("title") || value || "")
        .replace(/\s+/g, " ").trim().slice(0, 80);
      const role = el.getAttribute("role") || el.tagName.toLowerCase();
      const extra = [
        h.type && el.tagName !== "BUTTON" ? `type=${h.type}` : "",
        el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? `value="${value.slice(0, 60)}"` : "",
        h.checked ? "checked" : "",
        h.disabled ? "disabled" : "",
        el.tagName === "A" ? `href=${el.getAttribute("href")}` : "",
      ].filter(Boolean).join(" ");
      lines.push(`[${n}] ${role} "${name}"${extra ? ` ${extra}` : ""}`);
    }
    return { elements: lines, text: (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n").slice(0, 6000) };
  });
  const logs = consoleLogs.get(page) ?? [];
  return [
    `Interactive elements (use ref numbers):\n${data.elements.join("\n") || "(none)"}`,
    `Page text:\n${data.text || "(empty)"}`,
    logs.length ? `Console errors and warnings:\n${logs.slice(-20).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

async function locate(page: Page, args: Record<string, unknown>) {
  if (typeof args.ref === "number" || (typeof args.ref === "string" && args.ref.trim())) {
    return page.locator(`[data-qwen-ref="${String(args.ref).trim()}"]`).first();
  }
  if (typeof args.selector === "string" && args.selector.trim()) return page.locator(args.selector).first();
  if (typeof args.target_text === "string" && args.target_text.trim()) {
    // Prefer interactive elements and exact text, so "Greet" picks the button, not a "Greeter" heading.
    const text = args.target_text.trim();
    const candidates = [
      page.locator("[data-qwen-ref]").filter({ hasText: new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`) }),
      page.locator("[data-qwen-ref]").filter({ hasText: text }),
      page.getByText(text, { exact: true }),
      page.getByText(text, { exact: false }),
    ];
    for (const candidate of candidates) {
      if (await candidate.count()) return candidate.first();
    }
    throw new Error(`No element with text "${text}".`);
  }
  throw new Error("Pass ref (from snapshot), selector or target_text.");
}

/** Runs one browser action on the session's tab. */
export async function runBrowserAction(
  getTab: (create: boolean) => Promise<Page | undefined>,
  args: Record<string, unknown>,
): Promise<BrowserActionResult> {
  const action = typeof args.action === "string" ? args.action : "snapshot";
  if (action === "close") {
    const page = await getTab(false);
    await page?.close().catch(() => {});
    return { url: "", title: "", text: "Closed the test browser tab." };
  }
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (action === "open" && !/^https?:\/\//i.test(url)) throw new Error("open needs an http(s) url.");
  const page = await getTab(action === "open");
  if (!page) throw new Error("No test browser tab yet. Start with action open and a url.");
  watchConsole(page);
  const timeout = 15_000;
  switch (action) {
    case "open": {
      consoleLogs.get(page)?.splice(0);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      break;
    }
    case "click":
      await (await locate(page, args)).click({ timeout });
      break;
    case "type": {
      const target = await locate(page, args);
      await target.fill(typeof args.text === "string" ? args.text : "", { timeout });
      if (args.submit === true) await target.press("Enter", { timeout });
      break;
    }
    case "press":
      await page.keyboard.press(typeof args.key === "string" && args.key ? args.key : "Enter");
      break;
    case "wait_for":
      if (typeof args.target_text === "string" && args.target_text) {
        await page.getByText(args.target_text, { exact: false }).first().waitFor({ timeout: 20_000 });
      } else {
        await page.waitForTimeout(Math.min(10_000, typeof args.ms === "number" ? args.ms : 1000));
      }
      break;
    case "back":
      await page.goBack({ timeout });
      break;
    case "snapshot":
    case "screenshot":
      break;
    default:
      throw new Error(`Unknown browser action '${action}'.`);
  }
  if (action !== "open" && action !== "snapshot" && action !== "screenshot") {
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
  }
  const screenshot = action === "screenshot"
    ? await page.screenshot({ fullPage: args.full_page === true, type: "png" })
    : undefined;
  return { url: page.url(), title: await page.title(), text: await snapshot(page), screenshot };
}
