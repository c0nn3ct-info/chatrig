import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome, currentProvider, envValue } from "../config.js";

// Last time any chatrig process used the harness Chrome. The helper daemon
// (`chatrig quota-server`) closes Chrome after it has been idle for a while.

const TOUCH_EVERY_MS = 15_000;
const lastTouch = new Map<string, number>();

/** Per account: each account has its own Chrome. */
export function browserActivityPath(account?: string): string {
  return path.join(accountHome(account), "browser-activity");
}

/** Marks the browser as in use. Cheap: writes at most every 15 seconds per process and account. */
export function touchBrowserActivity(now = Date.now(), account?: string): void {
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
 * Idle minutes before the harness Chrome is closed; 0 keeps it open. Gemini's
 * Chrome stays longer: each launch shows its window for a moment before it
 * minimizes itself.
 */
export function browserIdleMinutes(): number {
  const fallback = currentProvider() === "gemini" ? 60 : 10;
  const raw = envValue("CHATRIG_BROWSER_IDLE_MINUTES");
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
