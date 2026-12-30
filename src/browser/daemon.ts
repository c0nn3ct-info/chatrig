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

/**
 * The port of the current service's daemon. CHATRIG_QUOTA_PORT moves the whole row: it is Qwen Web's port, and the
 * other services keep their places after it, so each daemon has a port of its own. 0 turns the daemons off.
 */
export function quotaPort(): number {
  const port = {
    qwen: DEFAULT_QUOTA_PORT,
    gemini: GEMINI_QUOTA_PORT,
    chatgpt: CHATGPT_QUOTA_PORT,
    claude: CLAUDE_QUOTA_PORT,
  }[currentProvider()];
  const value = envValue("CHATRIG_QUOTA_PORT");
  const base = Number(value);
  if (!value || !Number.isInteger(base) || base < 0) return port;
  return base === 0 ? 0 : base + port - DEFAULT_QUOTA_PORT;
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

/**
 * The environment of a process that outlives the one starting it. T3 Code marks an agent's environment and, when
 * the agent exits, kills every process still carrying the mark, detached ones included.
 */
export function outlivingEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { T3CODE_AGENT_SCOPE_UNIT: _mark, ...rest } = env;
  return rest;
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
    env: { ...outlivingEnv(), CHATRIG_PROVIDER: currentProvider() },
  });
  child.unref();
}
