import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome, currentProvider, envValue } from "../config.js";

// Last time any chatrig process used the harness Chrome. The helper daemon
// (`chatrig quota-server`) closes Chrome after it has been idle for a while.

const TOUCH_EVERY_MS = 15_000;
const lastTouch = new Map<string, number>();
const unrecorded = new AsyncLocalStorage<true>();

/** Runs `fn` without counting its browser use: the helper daemon's own reads must not keep Chrome open. */
export function withoutBrowserActivity<T>(fn: () => T): T {
  return unrecorded.run(true, fn);
}

/** Per account: each account has its own Chrome. */
export function browserActivityPath(account?: string): string {
  return path.join(accountHome(account), "browser-activity");
}

/** Marks the browser as in use. Cheap: writes at most every 15 seconds per process and account. */
export function touchBrowserActivity(now = Date.now(), account?: string): void {
  if (unrecorded.getStore()) return;
  const file = browserActivityPath(account);
  if (now - (lastTouch.get(file) ?? 0) < TOUCH_EVERY_MS) return;
  lastTouch.set(file, now);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, String(now), { mode: 0o600 });
  } catch {
    // best effort
  }
}

export function lastBrowserActivity(account?: string): number {
  try {
    return fs.statSync(browserActivityPath(account)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Idle minutes before the harness Chrome is closed; 0 keeps it open. Gemini's,
 * ChatGPT's and Claude's Chrome stay longer: a cold start costs them a page
 * load and the web app's own checks.
 */
export function browserIdleMinutes(): number {
  const fallback = currentProvider() === "qwen" ? 10 : 60;
  const raw = envValue("CHATRIG_BROWSER_IDLE_MINUTES");
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
