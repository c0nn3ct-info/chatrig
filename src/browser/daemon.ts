import { spawn } from "node:child_process";
import net from "node:net";
import { isMockBackendEnabled } from "../config.js";

// The helper daemon (`qwen-web quota-server`): serves Qwen Web limits to T3
// Code and closes the harness Chrome after it has been idle.

export const DEFAULT_QUOTA_PORT = 8788;

export function quotaPort(): number {
  const raw = Number(process.env.QWEN_WEB_QUOTA_PORT);
  return process.env.QWEN_WEB_QUOTA_PORT?.trim() && Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_QUOTA_PORT;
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
  const child = spawn(process.execPath, [script, "quota-server", "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}
