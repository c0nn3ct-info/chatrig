import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { envValue, getHarnessPaths, inService, SERVICES, serviceOfChat, type HarnessProvider } from "../config.js";
import { backendAccount, backendService, parseChatRef } from "../qwen/accounts.js";
import type { QwenBackend } from "../qwen/protocol.js";
import { deleteChat } from "../qwen/workspace-api.js";

// Deleting a session deletes the web chats it created. A deletion that cannot
// run right away (Chrome closed, a captcha) waits in a small queue that the
// helper daemon retries while the harness Chrome is running.

/** Whether a failed delete means the chat is already gone. */
export function isMissingChat(err: unknown): boolean {
  if ((err as { status?: number })?.status === 404) return true;
  // Whole words only: a network failure says ENOTFOUND, and ids may hold "404".
  return /\bnot[ _-]?found\b|\b404\b|does not exist|不存在/i.test((err as Error)?.message ?? "");
}

/** The backend for an account's chats on a service, or undefined when it cannot be reached now. */
export type ChatBackends = QwenBackend | ((account: string, service: HarnessProvider) => QwenBackend | undefined);

function resolveBackend(backends: ChatBackends, account: string, service: HarnessProvider): QwenBackend | undefined {
  if (typeof backends === "function") return backends(account, service);
  return backendAccount(backends) === account && backendService(backends) === service ? backends : undefined;
}

/**
 * Deletes chats given as chat refs ("<chatId>" for the default account,
 * "<account>:<chatId>" otherwise), each through its own account's backend.
 * A chat whose account cannot be reached is reported as `skipped`.
 */
export async function deleteChats(
  backends: ChatBackends,
  refs: readonly string[],
  signal?: AbortSignal,
): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }>; skipped: string[] }> {
  const deleted: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  const skipped: string[] = [];
  for (const ref of new Set(refs)) {
    const { account, chatId, service } = parseChatRef(ref);
    const backend = resolveBackend(backends, account, service);
    if (!backend) {
      skipped.push(ref);
      continue;
    }
    try {
      await deleteChat(backend, chatId, signal);
      deleted.push(ref);
    } catch (err) {
      if (isMissingChat(err)) deleted.push(ref);
      else failed.push({ id: ref, error: (err as Error).message });
    }
  }
  return { deleted, failed, skipped };
}

export function pendingDeletionsPath(): string {
  return path.join(getHarnessPaths().home, "pending-chat-deletions.json");
}

interface PendingDeletion {
  id: string;
  attempts: number;
}

/** A chat that still fails after this many daemon passes stays in the account. */
const MAX_ATTEMPTS = 10;

function readQueue(): PendingDeletion[] {
  try {
    const data = JSON.parse(fs.readFileSync(pendingDeletionsPath(), "utf8")) as unknown;
    if (!Array.isArray(data)) return [];
    return data.flatMap((item): PendingDeletion[] => {
      if (typeof item === "string" && item) return [{ id: item, attempts: 0 }];
      const o = item as Partial<PendingDeletion> | null;
      return o && typeof o.id === "string" && o.id ? [{ id: o.id, attempts: Number(o.attempts) || 0 }] : [];
    });
  } catch {
    return [];
  }
}

function writeQueue(items: PendingDeletion[]): void {
  const file = pendingDeletionsPath();
  const unique = [...new Map(items.map((item) => [item.id, item])).values()];
  if (unique.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(unique), { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function readPendingDeletions(): string[] {
  return readQueue().map(({ id }) => id);
}

/** Best effort: never throws. Each service's chats wait in that service's queue, for its own helper daemon. */
export function queueChatDeletions(ids: readonly string[]): void {
  if (ids.length === 0) return;
  for (const service of SERVICES) {
    const mine = ids.filter((id) => serviceOfChat(parseChatRef(id).chatId) === service);
    if (mine.length === 0) continue;
    try {
      inService(service, () => {
        const queue = readQueue();
        const known = new Set(queue.map(({ id }) => id));
        writeQueue([...queue, ...mine.filter((id) => !known.has(id)).map((id) => ({ id, attempts: 0 }))]);
      });
    } catch {
      // the chats stay in the account; nothing else depends on this
    }
  }
}

/** Deletes queued chats; returns how many are still waiting. */
export async function drainPendingDeletions(backends: ChatBackends, signal?: AbortSignal): Promise<number> {
  const queued = readQueue();
  if (queued.length === 0) return 0;
  const { deleted, skipped } = await deleteChats(backends, queued.map(({ id }) => id), signal);
  // A chat whose account's Chrome is not running waits without using up an attempt.
  const tried = new Set(queued.map(({ id }) => id).filter((id) => !skipped.includes(id)));
  // Re-read: another process may have queued more meanwhile.
  const left = readQueue()
    .filter(({ id }) => !deleted.includes(id))
    .map((item) => (tried.has(item.id) ? { ...item, attempts: item.attempts + 1 } : item))
    .filter(({ attempts }) => attempts < MAX_ATTEMPTS);
  writeQueue(left);
  return left.length;
}

export function t3StatePath(): string {
  return envValue("CHATRIG_T3_STATE_DB") || path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");
}

type SqliteModule = typeof import("node:sqlite");
let sqlite: Promise<SqliteModule | undefined> | undefined;

/** node:sqlite without its experimental warning on stderr; undefined on Node versions without it. */
function loadSqlite(): Promise<SqliteModule | undefined> {
  sqlite ??= (async () => {
    const emit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      if (String(typeof warning === "string" ? warning : warning.message).includes("SQLite")) return;
      (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      return await import("node:sqlite");
    } catch {
      return undefined;
    } finally {
      process.emitWarning = emit;
    }
  })();
  return sqlite;
}

/**
 * Of the given ACP session IDs, those whose T3 Code thread has been deleted.
 * T3 Code only closes the ACP session when a thread is deleted, the same as
 * on every restart, so the deletion is read from its state database (read
 * only). Any problem (no T3, another schema, a locked file) means "none".
 */
export async function deletedT3Sessions(sessionIds: readonly string[], dbPath = t3StatePath()): Promise<Set<string>> {
  const found = new Set<string>();
  if (sessionIds.length === 0 || !fs.existsSync(dbPath)) return found;
  const mod = await loadSqlite();
  if (!mod) return found;
  let db: InstanceType<SqliteModule["DatabaseSync"]> | undefined;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      `SELECT json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS native_id, t.deleted_at IS NOT NULL AS deleted
         FROM orchestration_v2_projection_provider_threads pt
         JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id`,
    ).all() as Array<{ native_id?: unknown; deleted?: unknown }>;
    const wanted = new Set(sessionIds);
    // A session still used by a thread that is not deleted stays.
    const alive = new Set(rows.filter((r) => !r.deleted).map((r) => r.native_id));
    for (const row of rows) {
      const id = row.native_id;
      if (row.deleted && typeof id === "string" && wanted.has(id) && !alive.has(id)) found.add(id);
    }
  } catch {
    // unknown schema or unreadable database
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return found;
}
