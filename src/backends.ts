import { currentProvider } from "./config.js";
import { GeminiBackend } from "./gemini/backend.js";
import { BrowserQwenBackend } from "./qwen/browser-backend.js";
import type { QwenBackend } from "./qwen/protocol.js";

/** The browser backend of the provider this process runs (QWEN_WEB_PROVIDER). */
export function createBrowserBackend(opts?: { cdpUrl?: string; headless?: boolean; account?: string }): QwenBackend {
  if (currentProvider() === "gemini") {
    // Gemini Web is driven in a real (minimized) window: never headless.
    return new GeminiBackend({ cdpUrl: opts?.cdpUrl, account: opts?.account });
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
