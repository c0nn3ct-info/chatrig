import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome } from "../config.js";

// Last time any qwen-web process used the harness Chrome. The helper daemon
// (`qwen-web quota-server`) closes Chrome after it has been idle for a while.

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

/** Idle minutes before the harness Chrome is closed; 0 keeps it open. */
export function browserIdleMinutes(): number {
  const raw = process.env.QWEN_WEB_BROWSER_IDLE_MINUTES?.trim();
  if (raw === undefined || raw === "") return 10;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10;
}
