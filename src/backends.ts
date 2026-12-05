import { currentProvider } from "./config.js";
import { GeminiBackend } from "./gemini/backend.js";
import { BrowserQwenBackend } from "./qwen/browser-backend.js";
import type { ChatBackend } from "./backend/types.js";

/** The browser backend of the provider this process runs (QWEN_WEB_PROVIDER). */
export function createBrowserBackend(opts?: { cdpUrl?: string; headless?: boolean; account?: string }): ChatBackend {
  if (currentProvider() === "gemini") {
    // A minimized window by default; headless on request (servers without a screen).
    return new GeminiBackend({ cdpUrl: opts?.cdpUrl, account: opts?.account, headless: opts?.headless });
  }
  return new BrowserQwenBackend(opts);
}

/** The command name people type for this provider. */
export function cliName(): string {
  return currentProvider() === "gemini" ? "gemini-web" : "qwen-web";
}

/** The web chat service's name as people know it. */
export function serviceName(): string {
  return currentProvider() === "gemini" ? "Gemini Web" : "Qwen Web";
}
