import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { probeCdpEndpoint, readSavedBrowserState } from "../browser/broker.js";
import { getCdpUrlOverride, isMockBackendEnabled } from "../config.js";
import { BrowserQwenBackend } from "./browser-backend.js";
import { readLimitsCache, toT3Quota, type QwenUsageLimits } from "./limits.js";

// A small local HTTP server that T3 Code polls as an "HTTP quota source"
// (settings.usageLimitSources.<id> = { kind: "http", url: ".../t3/quota" }).
// It never starts Chrome: it refreshes limits only while the harness browser
// is already running, and otherwise serves the last cached reading.

export const DEFAULT_QUOTA_PORT = 8788;
const REFRESH_AFTER_MS = 2 * 60_000;

export function quotaPort(): number {
  const raw = Number(process.env.QWEN_WEB_QUOTA_PORT);
  return Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_QUOTA_PORT;
}

async function runningBrowserCdp(): Promise<string | undefined> {
  const url = getCdpUrlOverride() ?? readSavedBrowserState()?.cdpUrl;
  return url && (await probeCdpEndpoint(url, 1500)) ? url : undefined;
}

export interface QuotaServerOptions {
  host?: string;
  port?: number;
  /** Reads fresh limits; defaults to the running harness browser. */
  fetchLimits?: () => Promise<QwenUsageLimits | undefined>;
}

async function fetchFromBrowser(): Promise<QwenUsageLimits | undefined> {
  const cdpUrl = await runningBrowserCdp();
  if (!cdpUrl) return undefined;
  const backend = new BrowserQwenBackend({ cdpUrl });
  try {
    // getUsageLimits writes the cache itself.
    return await backend.getUsageLimits(AbortSignal.timeout(20_000));
  } finally {
    await backend.close().catch(() => {});
  }
}

export function createQuotaServer(opts: QuotaServerOptions = {}): http.Server {
  const fetchLimits = opts.fetchLimits ?? fetchFromBrowser;
  let refreshing: Promise<unknown> | undefined;
  const refresh = () => {
    refreshing ??= fetchLimits().catch(() => undefined).finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };

  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/health") {
      send(200, { ok: true, service: "qwen-web-quota" });
      return;
    }
    if (req.method !== "GET" || url.pathname !== "/t3/quota") {
      send(404, { error: "not found" });
      return;
    }
    void (async () => {
      let cache = readLimitsCache();
      if (!cache || Date.now() - cache.fetchedAt > REFRESH_AFTER_MS) {
        // Wait briefly for a refresh; T3 times out after 10 seconds.
        await Promise.race([refresh(), new Promise((r) => setTimeout(r, 8_000))]);
        cache = readLimitsCache();
      }
      if (!cache) {
        send(503, { error: "No Qwen Web limits yet. Start qwen-web (or run `qwen-web limits`) with the browser signed in." });
        return;
      }
      send(200, toT3Quota(cache.limits, url.searchParams.get("instance") || undefined));
    })().catch((err: Error) => send(500, { error: err.message }));
  });
}

export function startQuotaServer(opts: QuotaServerOptions = {}): Promise<{ server: http.Server; url: string }> {
  const host = opts.host ?? "127.0.0.1";
  const server = createQuotaServer(opts);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? quotaPort(), host, () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ server, url: `http://${host}:${addr.port}/t3/quota` });
    });
  });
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

/** Starts a detached `qwen-web quota-server` unless one is already listening. */
export async function ensureQuotaServer(): Promise<void> {
  const port = quotaPort();
  if (port === 0 || isMockBackendEnabled()) return;
  if (await portInUse(port)) return;
  const script = process.argv[1];
  if (!script) return;
  const child = spawn(process.execPath, [script, "quota-server", "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}
