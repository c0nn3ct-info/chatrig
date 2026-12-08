import { spawn } from "node:child_process";
import net from "node:net";
import { currentProvider, envValue, isMockBackendEnabled } from "../config.js";

// The helper daemons (`chatrig quota-server`), one per service: each serves its
// service's limits to T3 Code and closes that service's Chrome after it has been
// idle. A backend starts its service's daemon on demand.

export const DEFAULT_QUOTA_PORT = 8788;
/** Gemini Web's helper daemon. */
export const GEMINI_QUOTA_PORT = 8789;
/** ChatGPT's helper daemon. */
export const CHATGPT_QUOTA_PORT = 8790;
/** Claude's helper daemon. */
export const CLAUDE_QUOTA_PORT = 8791;

export function quotaPort(): number {
  const value = envValue("CHATRIG_QUOTA_PORT");
  const raw = Number(value);
  if (value && Number.isInteger(raw) && raw >= 0) return raw;
  const service = currentProvider();
  return service === "gemini"
    ? GEMINI_QUOTA_PORT
    : service === "chatgpt"
      ? CHATGPT_QUOTA_PORT
      : service === "claude"
        ? CLAUDE_QUOTA_PORT
        : DEFAULT_QUOTA_PORT;
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Starts a detached helper daemon unless one is already listening. */
export async function ensureHelperDaemon(): Promise<void> {
  const port = quotaPort();
  if (port === 0 || isMockBackendEnabled() || process.env.VITEST) return;
  if (await portInUse(port)) return;
  const script = process.argv[1];
  if (!script || !/cli\.(c|m)?js$/.test(script)) return;
  // Each service has its own daemon; the child learns which one it serves from CHATRIG_PROVIDER.
  const child = spawn(process.execPath, [script, "quota-server", "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, CHATRIG_PROVIDER: currentProvider() },
  });
  child.unref();
}
