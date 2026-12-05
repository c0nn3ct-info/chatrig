import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { deletedT3Sessions, drainPendingDeletions, queueChatDeletions, readPendingDeletions } from "../agent/chat-cleanup.js";
import { checkpointDirName } from "../agent/file-changes.js";
import { SessionStore } from "../acp/session-store.js";
import http from "node:http";
import net from "node:net";
import { browserIdleMinutes, lastBrowserActivity } from "../browser/activity.js";
import { probeCdpEndpoint, readSavedBrowserState } from "../browser/broker.js";
import { quotaPort } from "../browser/daemon.js";
import { getCdpUrlOverride, getHarnessPaths } from "../config.js";
import { BrowserQwenBackend } from "./browser-backend.js";
import { DirectQwenClient, USAGE_LIMIT_REQUESTS } from "./direct-client.js";
import { buildUsageLimits, readLimitsCache, saveLimitsCache, toT3Quota, type QwenUsageLimits } from "./limits.js";

// The helper daemon behind `qwen-web quota-server`:
// - serves Qwen Web limits to T3 Code as an "HTTP quota source"
//   (settings.usageLimitSources.<id> = { kind: "http", url: ".../t3/quota" });
// - closes the harness Chrome after it has been idle (QWEN_WEB_BROWSER_IDLE_MINUTES);
// - deletes the web chats of sessions whose T3 Code thread was deleted, and
//   retries chat deletions that failed earlier, while Chrome is running.
// Limits are read without the browser from the saved session; Chrome is used
// only when it is already running, and never started from here.

export { DEFAULT_QUOTA_PORT } from "../browser/daemon.js";
const REFRESH_AFTER_MS = 2 * 60_000;

async function runningBrowserCdp(): Promise<string | undefined> {
  const url = getCdpUrlOverride() ?? readSavedBrowserState()?.cdpUrl;
  return url && (await probeCdpEndpoint(url, 1500)) ? url : undefined;
}

async function fetchLimits(): Promise<QwenUsageLimits | undefined> {
  const direct = DirectQwenClient.load();
  if (direct) {
    try {
      const limits = buildUsageLimits(await direct.accountServiceRequests(USAGE_LIMIT_REQUESTS));
      if (limits.pools.length) {
        saveLimitsCache(limits);
        return limits;
      }
    } catch {
      // fall back to a running browser
    }
  }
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

export interface QuotaServerOptions {
  host?: string;
  port?: number;
  /** Reads fresh limits; defaults to the saved session, then a running harness browser. */
  fetchLimits?: () => Promise<QwenUsageLimits | undefined>;
}

export function createQuotaServer(opts: QuotaServerOptions = {}): http.Server {
  const read = opts.fetchLimits ?? fetchLimits;
  let refreshing: Promise<unknown> | undefined;
  const refresh = () => {
    refreshing ??= read().catch(() => undefined).finally(() => {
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

/** Whether `pid` is the Chrome that the harness launched with its own profile. */
function isHarnessChrome(pid: number, profileDir: string): boolean {
  try {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
    return command.includes(`--user-data-dir=${profileDir}`);
  } catch {
    return false;
  }
}

/** Processes other than Chrome holding a CDP connection; undefined when lsof is unavailable. */
function cdpClientCount(port: number, chromePid: number): number | undefined {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fp"], { encoding: "utf8" });
    const pids = new Set(out.split("\n").filter((l) => l.startsWith("p")).map((l) => Number(l.slice(1))));
    let chromePids: number[] = [];
    try {
      chromePids = execFileSync("pgrep", ["-f", getHarnessPaths().chromeProfileDir], { encoding: "utf8" })
        .split("\n").filter(Boolean).map(Number);
    } catch {
      // no Chrome helpers found
    }
    for (const pid of [chromePid, ...chromePids, process.pid]) pids.delete(pid);
    return pids.size;
  } catch (err) {
    // lsof exits with 1 when nothing matches
    return (err as { status?: number }).status === 1 ? 0 : undefined;
  }
}

/**
 * Closes the harness Chrome once no qwen-web process has used it for the idle
 * period. While some process is still connected (an open Toad session, or a
 * qwen-web from before activity tracking), it waits three times as long.
 * Chrome reached through QWEN_CDP_URL/--cdp is never touched.
 */
export async function reapIdleBrowser(now = Date.now()): Promise<boolean> {
  const idleMin = browserIdleMinutes();
  if (idleMin <= 0 || getCdpUrlOverride()) return false;
  const state = readSavedBrowserState();
  if (!state?.pid) return false;
  const idleMs = now - Math.max(lastBrowserActivity(), Date.parse(state.createdAt) || 0);
  if (idleMs < idleMin * 60_000) return false;
  if (!(await probeCdpEndpoint(state.cdpUrl, 1000))) return false;
  if ((cdpClientCount(state.port, state.pid) ?? 0) > 0 && idleMs < 3 * idleMin * 60_000) return false;
  if (!isHarnessChrome(state.pid, getHarnessPaths().chromeProfileDir)) return false;
  try {
    process.kill(state.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * Moves the chats of sessions whose T3 Code thread was deleted to the deletion
 * queue, removes those sessions, and deletes queued chats through a running
 * harness Chrome. Chrome is never started for this.
 */
export async function cleanupDeletedChats(opts: {
  store?: SessionStore;
  backend?: () => Promise<QwenBackendLike | undefined>;
} = {}): Promise<{ removedSessions: number; pending: number }> {
  const home = getHarnessPaths().home;
  const store = opts.store ?? new SessionStore(path.join(home, "sessions"));
  const saved = store.list();
  const gone = await deletedT3Sessions(saved.map(({ id }) => id));
  for (const { id, entry } of saved) {
    if (!gone.has(id)) continue;
    queueChatDeletions(entry.state.ownedChatIds ?? []);
    store.remove(id);
    fs.rmSync(path.join(home, "checkpoints", checkpointDirName(id)), { recursive: true, force: true });
  }
  if (readPendingDeletions().length === 0) return { removedSessions: gone.size, pending: 0 };
  const backend = await (opts.backend ?? runningBrowserBackend)();
  if (!backend) return { removedSessions: gone.size, pending: readPendingDeletions().length };
  try {
    return { removedSessions: gone.size, pending: await drainPendingDeletions(backend, AbortSignal.timeout(60_000)) };
  } finally {
    await backend.close?.().catch(() => {});
  }
}

type QwenBackendLike = Parameters<typeof drainPendingDeletions>[0];

async function runningBrowserBackend(): Promise<QwenBackendLike | undefined> {
  const cdpUrl = await runningBrowserCdp();
  return cdpUrl ? new BrowserQwenBackend({ cdpUrl }) : undefined;
}

export function startQuotaServer(opts: QuotaServerOptions & { reapIdleBrowser?: boolean } = {}): Promise<{ server: http.Server; url: string }> {
  const host = opts.host ?? "127.0.0.1";
  const server = createQuotaServer(opts);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? quotaPort(), host, () => {
      const addr = server.address() as net.AddressInfo;
      if (opts.reapIdleBrowser) {
        let cleaning = false;
        const tick = () => {
          void reapIdleBrowser().catch(() => {});
          if (cleaning) return;
          cleaning = true;
          void cleanupDeletedChats().catch(() => {}).finally(() => { cleaning = false; });
        };
        const timer = setInterval(tick, 60_000);
        server.on("close", () => clearInterval(timer));
      }
      resolve({ server, url: `http://${host}:${addr.port}/t3/quota` });
    });
  });
}
