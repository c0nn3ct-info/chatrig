import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { deletedT3Sessions, drainPendingDeletions, queueChatDeletions, readPendingDeletions } from "../agent/chat-cleanup.js";
import { checkpointDirName } from "../agent/file-changes.js";
import { SessionStore } from "../acp/session-store.js";
import http from "node:http";
import net from "node:net";
import { browserIdleMinutes, lastBrowserActivity, withoutBrowserActivity } from "../browser/activity.js";
import { isHarnessChrome, probeCdpEndpoint, readSavedBrowserState } from "../browser/broker.js";
import { quotaPort } from "../browser/daemon.js";
import { currentAccount, currentProvider, DEFAULT_ACCOUNT, envValue, getCdpUrlOverride, getHarnessPaths, listAccounts, validateAccountName } from "../config.js";
import { readCachedModelsSync } from "./browser-backend.js";
import { cliCommand, cliName, createBrowserBackend, serviceName } from "../backends.js";
import { DirectQwenClient, USAGE_LIMIT_REQUESTS } from "./direct-client.js";
import { buildUsageLimits, readLimitsCache, saveLimitsCache, toT3Quota, type QwenUsageLimits } from "./limits.js";
import { parseChatRef } from "./accounts.js";
import type { QwenBackend } from "./protocol.js";
import { sessionsDir } from "../acp/session-store.js";

// The helper daemon behind `chatrig quota-server`:
// - serves Qwen Web limits to T3 Code as an "HTTP quota source"
//   (settings.usageLimitSources.<id> = { kind: "http", url: ".../t3/quota" });
// - closes the harness Chrome after it has been idle (CHATRIG_BROWSER_IDLE_MINUTES);
// - deletes the web chats of sessions whose T3 Code thread was deleted, and
//   retries chat deletions that failed earlier, while Chrome is running.
// Limits are read without the browser from the saved session; Chrome is used
// only when it is already running, and never started from here.

export { DEFAULT_QUOTA_PORT } from "../browser/daemon.js";
const REFRESH_AFTER_MS = 2 * 60_000;

async function runningBrowserCdp(account: string): Promise<string | undefined> {
  const override = account === currentAccount() ? getCdpUrlOverride() : undefined;
  const url = override ?? readSavedBrowserState(account)?.cdpUrl;
  return url && (await probeCdpEndpoint(url, 1500)) ? url : undefined;
}

async function fetchLimits(account: string = DEFAULT_ACCOUNT): Promise<QwenUsageLimits | undefined> {
  // Gemini Web has no browserless session: its limits come from a running Chrome only.
  const direct = currentProvider() === "qwen" ? DirectQwenClient.load(undefined, account) : undefined;
  if (direct) {
    try {
      const limits = buildUsageLimits(await direct.accountServiceRequests(USAGE_LIMIT_REQUESTS));
      if (limits.pools.length) {
        saveLimitsCache(limits, Date.now(), account);
        return limits;
      }
    } catch {
      // fall back to a running browser
    }
  }
  const cdpUrl = await runningBrowserCdp(account);
  if (!cdpUrl) return undefined;
  const backend = createBrowserBackend({ cdpUrl, account });
  try {
    // getUsageLimits writes the cache itself.
    // Not activity: a usage-bar poll must not keep an idle Chrome open.
    return await withoutBrowserActivity(async () => backend.getUsageLimits?.(AbortSignal.timeout(20_000)));
  } finally {
    await backend.close?.().catch(() => {});
  }
}

export interface QuotaServerOptions {
  host?: string;
  port?: number;
  /** Reads fresh limits of an account; defaults to its saved session, then its running harness browser. */
  fetchLimits?: (account: string) => Promise<QwenUsageLimits | undefined>;
}

/**
 * Whether a request on the loopback address names a host that a web page could own: such a page can point its name at
 * this machine and read the answers as same-origin. Addresses, local names and CHATRIG_PROXY_HOSTS are answered.
 */
function isForeignHost(req: http.IncomingMessage): boolean {
  const { host } = req.headers;
  if (host === undefined || !/^(::1$|(::ffff:)?127\.)/.test(req.socket.localAddress ?? "")) return false;
  const name = host.replace(/:\d*$/, "").replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();
  if (net.isIP(name) || name === "localhost" || name.endsWith(".localhost") || name === "host.docker.internal") return false;
  return !(envValue("CHATRIG_PROXY_HOSTS")?.split(",") ?? []).some((n) => n.trim().toLowerCase() === name);
}

export function createQuotaServer(opts: QuotaServerOptions = {}): http.Server {
  const read = opts.fetchLimits ?? fetchLimits;
  const refreshing = new Map<string, Promise<unknown>>();
  const refresh = (account: string) => {
    let pending = refreshing.get(account);
    if (!pending) {
      pending = read(account).catch(() => undefined).finally(() => refreshing.delete(account));
      refreshing.set(account, pending);
    }
    return pending;
  };

  return http.createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (isForeignHost(req)) {
      send(403, { error: "Call the quota source by a loopback name or address, e.g. 127.0.0.1." });
      return;
    }
    // A target such as "//[" is no URL; a throw here would end the daemon.
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      send(400, { error: "bad request" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      send(200, { ok: true, service: `${currentProvider()}-web-quota` });
      return;
    }
    if (req.method !== "GET" || url.pathname !== "/t3/quota") {
      send(404, { error: "not found" });
      return;
    }
    let account: string;
    try {
      account = validateAccountName(url.searchParams.get("account") || DEFAULT_ACCOUNT);
    } catch (err) {
      send(400, { error: (err as Error).message });
      return;
    }
    void (async () => {
      let cache = readLimitsCache(account);
      if (!cache || cache.signedOutAt || Date.now() - cache.fetchedAt > REFRESH_AFTER_MS) {
        // Wait briefly for a refresh; T3 times out after 10 seconds.
        await Promise.race([refresh(account), new Promise((r) => setTimeout(r, 8_000))]);
        cache = readLimitsCache(account);
      }
      if (!cache || cache.signedOutAt) {
        const login = cliCommand(account === DEFAULT_ACCOUNT ? "login" : `--account ${account} login`);
        send(503, { error: `No ${serviceName()} limits yet for account "${account}". Run \`${login}\` and sign in.` });
        return;
      }
      const modelNames = new Map(readCachedModelsSync(account).models.map((m) => [m.id, m.name] as [string, string]));
      send(200, toT3Quota(cache.limits, {
        providerInstanceId: url.searchParams.get("instance") || undefined,
        account,
        modelNames,
        // The id names the service (qwen-web, gemini-web), so T3 keeps its bars apart.
        service: { id: `${currentProvider()}-web`, name: serviceName() },
      }));
    })().catch((err: Error) => send(500, { error: err.message }));
  });
}

/** Processes other than Chrome holding a CDP connection; undefined when lsof is unavailable. */
function cdpClientCount(port: number, chromePid: number, profileDir: string): number | undefined {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fp"], { encoding: "utf8" });
    const pids = new Set(out.split("\n").filter((l) => l.startsWith("p")).map((l) => Number(l.slice(1))));
    let chromePids: number[] = [];
    try {
      chromePids = execFileSync("pgrep", ["-f", profileDir], { encoding: "utf8" })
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
 * Closes the harness Chrome once no chatrig process has used it for the idle
 * period. While some process is still connected (an open ACP session, or a
 * version from before activity tracking), it waits three times as long.
 * Chrome reached through CHATRIG_CDP_URL/--cdp is never touched.
 */
export async function reapIdleBrowser(now = Date.now(), account: string = DEFAULT_ACCOUNT): Promise<boolean> {
  const idleMin = browserIdleMinutes();
  if (idleMin <= 0 || (account === currentAccount() && getCdpUrlOverride())) return false;
  const state = readSavedBrowserState(account);
  if (!state?.pid) return false;
  const idleMs = now - Math.max(lastBrowserActivity(account), Date.parse(state.createdAt) || 0);
  if (idleMs < idleMin * 60_000) return false;
  if (!(await probeCdpEndpoint(state.cdpUrl, 1000))) return false;
  const profileDir = getHarnessPaths(account).chromeProfileDir;
  if ((cdpClientCount(state.port, state.pid, profileDir) ?? 0) > 0 && idleMs < 3 * idleMin * 60_000) return false;
  if (!isHarnessChrome(state.pid, profileDir)) return false;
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
  /** Session stores to check (default: every account's). */
  stores?: SessionStore[];
  /** The backend of an account whose Chrome is running (default: connects to it, never starts one). */
  backend?: (account: string) => Promise<QwenBackend | undefined>;
} = {}): Promise<{ removedSessions: number; pending: number }> {
  const home = getHarnessPaths().home;
  const stores = opts.stores ?? listAccounts().map((account) => new SessionStore(sessionsDir(account)));
  let removed = 0;
  for (const store of stores) {
    const saved = store.list();
    const gone = await deletedT3Sessions(saved.map(({ id }) => id));
    for (const { id, entry } of saved) {
      if (!gone.has(id)) continue;
      queueChatDeletions(entry.state.ownedChatIds ?? []);
      store.remove(id);
      fs.rmSync(path.join(home, "checkpoints", checkpointDirName(id)), { recursive: true, force: true });
      removed++;
    }
  }
  const pending = readPendingDeletions();
  if (pending.length === 0) return { removedSessions: removed, pending: 0 };
  const accounts = [...new Set(pending.map((ref) => parseChatRef(ref).account))];
  // Not activity: a deletion that keeps failing is retried every minute and must not keep an idle Chrome open.
  return withoutBrowserActivity(async () => {
    const backends = new Map<string, QwenBackend>();
    for (const account of accounts) {
      const backend = await (opts.backend ?? runningBrowserBackend)(account);
      if (backend) backends.set(account, backend);
    }
    if (backends.size === 0) return { removedSessions: removed, pending: pending.length };
    try {
      // This daemon serves one service; another service's chats wait in that service's own queue.
      const left = await drainPendingDeletions((account, service) => (service === currentProvider() ? backends.get(account) : undefined), AbortSignal.timeout(60_000));
      return { removedSessions: removed, pending: left };
    } finally {
      for (const backend of backends.values()) await backend.close?.().catch(() => {});
    }
  });
}

async function runningBrowserBackend(account: string): Promise<QwenBackend | undefined> {
  const cdpUrl = await runningBrowserCdp(account);
  return cdpUrl ? createBrowserBackend({ cdpUrl, account }) : undefined;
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
          for (const account of listAccounts()) void reapIdleBrowser(Date.now(), account).catch(() => {});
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
