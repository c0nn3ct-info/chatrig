import { cliCommand, cliName, currentProvider, inService, serviceName, type HarnessProvider } from "./config.js";
import { ChatGptBackend } from "./chatgpt/backend.js";
import { ClaudeBackend } from "./claude/backend.js";
import { GeminiBackend } from "./gemini/backend.js";
import { BrowserQwenBackend } from "./qwen/browser-backend.js";
import type { ChatBackend } from "./backend/types.js";

/**
 * Makes every method of a backend run as work of its service, so the paths, the Chrome, the limits and the helper
 * daemon it reaches through config are that service's, whichever service the caller works in. Methods keep the
 * backend itself as `this`. Plain objects of methods (`projectsApi`) are scoped the same way; other properties pass
 * through.
 */
export function scopedBackend<T extends object>(service: HarnessProvider, backend: T): T {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      const plainObject = value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
      if (typeof value !== "function" && !plainObject) return value;
      let out = wrapped.get(prop);
      if (!out) {
        out = typeof value === "function"
          ? (...args: unknown[]) => inService(service, () => (value as (...a: unknown[]) => unknown).apply(target, args))
          : scopedBackend(service, value as object);
        wrapped.set(prop, out);
      }
      return out;
    },
  });
}

/** The browser backend of a service (the one in hand by default), for an account. */
export function createBrowserBackend(opts?: { service?: HarnessProvider; cdpUrl?: string; headless?: boolean; account?: string }): ChatBackend {
  const service = opts?.service ?? currentProvider();
  // Options pass `headless: false` when --headless is absent; CHATRIG_HEADLESS decides then.
  const headless = opts?.headless || undefined;
  return inService(service, () =>
    scopedBackend(
      service,
      service === "gemini"
        // A headless window by default; a minimized one with CHATRIG_HEADLESS=0.
        ? new GeminiBackend({ cdpUrl: opts?.cdpUrl, account: opts?.account, headless })
        : service === "chatgpt"
          ? new ChatGptBackend({ cdpUrl: opts?.cdpUrl, account: opts?.account, headless })
          : service === "claude"
            ? new ClaudeBackend({ cdpUrl: opts?.cdpUrl, account: opts?.account, headless })
            : new BrowserQwenBackend({ cdpUrl: opts?.cdpUrl, headless, account: opts?.account }),
    ),
  );
}

export { cliCommand, cliName, serviceName };
