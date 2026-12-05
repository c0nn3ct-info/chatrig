import { cliName, currentProvider, serviceName } from "./config.js";
import { GeminiBackend } from "./gemini/backend.js";
import { BrowserQwenBackend } from "./qwen/browser-backend.js";
import type { ChatBackend } from "./backend/types.js";

/** The browser backend of the provider this process runs (CHATRIG_PROVIDER). */
export function createBrowserBackend(opts?: { cdpUrl?: string; headless?: boolean; account?: string }): ChatBackend {
  // Options pass `headless: false` when --headless is absent; CHATRIG_HEADLESS decides then.
  opts = { ...opts, headless: opts?.headless || undefined };
  if (currentProvider() === "gemini") {
    // A minimized window by default; headless on request (servers without a screen).
    return new GeminiBackend({ cdpUrl: opts?.cdpUrl, account: opts?.account, headless: opts?.headless });
  }
  return new BrowserQwenBackend(opts);
}

export { cliName, serviceName };
