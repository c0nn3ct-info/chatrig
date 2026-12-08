import { cliCommand, cliName, currentProvider, inService, serviceName, type HarnessProvider } from "./config.js";
import { GeminiBackend } from "./gemini/backend.js";
import { BrowserQwenBackend } from "./qwen/browser-backend.js";
import type { ChatBackend } from "./backend/types.js";

/**
 * Makes every method of a backend run as work of its service, so the paths, the Chrome, the limits and the helper
 * daemon it reaches through config are that service's, whichever service the caller works in. Properties pass
 * through; methods keep the backend itself as `this`.
 */
export function scopedBackend<T extends object>(service: HarnessProvider, backend: T): T {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      let fn = wrapped.get(prop);
      if (!fn) {
        fn = (...args: unknown[]) => inService(service, () => (value as (...a: unknown[]) => unknown).apply(target, args));
        wrapped.set(prop, fn);
      }
      return fn;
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
        : new BrowserQwenBackend({ cdpUrl: opts?.cdpUrl, headless, account: opts?.account }),
    ),
  );
}

export { cliCommand, cliName, serviceName };
