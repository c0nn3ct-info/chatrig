import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Last time any qwen-web process used the harness Chrome. The helper daemon
// (`qwen-web quota-server`) closes Chrome after it has been idle for a while.

const TOUCH_EVERY_MS = 15_000;
let lastTouch = 0;

export function browserActivityPath(): string {
  const home = process.env.QWEN_HARNESS_HOME?.trim() || path.join(os.homedir(), ".qwen-browser-harness");
  return path.join(home, "browser-activity");
}

/** Marks the browser as in use. Cheap: writes at most every 15 seconds per process. */
export function touchBrowserActivity(now = Date.now()): void {
  if (now - lastTouch < TOUCH_EVERY_MS) return;
  lastTouch = now;
  try {
    fs.writeFileSync(browserActivityPath(), String(now), { mode: 0o600 });
  } catch {
    // best effort
  }
}

export function lastBrowserActivity(): number {
  try {
    return fs.statSync(browserActivityPath()).mtimeMs;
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
