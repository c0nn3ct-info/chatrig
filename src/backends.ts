import { cliCommand, cliName, currentProvider, inService, serviceName, type HarnessProvider } from "./config.js";
import { ChatGptBackend } from "./chatgpt/backend.js";
import { ClaudeBackend } from "./claude/backend.js";
import { GeminiBackend } from "./gemini/backend.js";
import { BrowserQwenBackend } from "./qwen/browser-backend.js";
import type { ChatBackend } from "./backend/types.js";
import { AuthRequiredError } from "./errors.js";
import { markSignedOut } from "./qwen/limits.js";

/**
 * Makes every method of a backend run as work of its service, so the paths, the Chrome, the limits and the helper
 * daemon it reaches through config are that service's, whichever service the caller works in. Methods keep the
 * backend itself as `this`. Plain objects of methods (`projectsApi`) are scoped the same way; other properties pass
 * through.
 */
export function scopedBackend<T extends object>(service: HarnessProvider, backend: T, root: object = backend): T {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      const plainObject = value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
      if (typeof value !== "function" && !plainObject) return value;
      let out = wrapped.get(prop);
      if (!out) {
        out = typeof value === "function"
          ? (...args: unknown[]) => inService(service, () => {
              const result = (value as (...a: unknown[]) => unknown).apply(target, args);
              if (!(result instanceof Promise)) return result;
              return result.catch((err: unknown) => {
                if (err instanceof AuthRequiredError) markSignedOut((root as { account?: string }).account);
                throw err;
              });
            })
          : scopedBackend(service, value as object, root);
        wrapped.set(prop, out);
      }
      return out;
    },
  });
}

/** Provider-specific login and diagnostic methods are available inside an existing service scope. */
export function backendInScope(opts: { cdpUrl?: string; account?: string; headless?: boolean }) {
  switch (currentProvider()) {
    case "gemini": return new GeminiBackend(opts);
    case "chatgpt": return new ChatGptBackend(opts);
    case "claude": return new ClaudeBackend(opts);
    case "qwen": return new BrowserQwenBackend(opts);
  }
}

/** The browser backend of a service (the one in hand by default), for an account. */
export function createBrowserBackend(opts?: { service?: HarnessProvider; cdpUrl?: string; headless?: boolean; account?: string }): ChatBackend {
  const service = opts?.service ?? currentProvider();
  // Options pass headless: false when --headless is absent. CHATRIG_HEADLESS decides then.
  return inService(service, () => scopedBackend(service, backendInScope({
    cdpUrl: opts?.cdpUrl, account: opts?.account, headless: opts?.headless || undefined,
  })));
}

export { cliCommand, cliName, serviceName };
