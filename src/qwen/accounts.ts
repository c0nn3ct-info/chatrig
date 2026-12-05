import { currentProvider, DEFAULT_ACCOUNT, listAccounts } from "../config.js";
import { readSessionSnapshot } from "./direct-client.js";
import { readLimitsCache } from "./limits.js";
import type { QwenBackend } from "./protocol.js";

// Several Qwen accounts at once. A process works in one account (--account),
// and a session may continue in another one when its account runs out of
// Qwen Web limits (account failover, on unless QWEN_WEB_ACCOUNT_FAILOVER=0 or
// --no-account-failover). Each account has its own Chrome, started on demand.

/** The account a backend signs in as; a backend without one is the default account. */
export function backendAccount(backend: QwenBackend): string {
  return (backend as { account?: string }).account ?? DEFAULT_ACCOUNT;
}

/** Account failover is on unless QWEN_WEB_ACCOUNT_FAILOVER is 0, off, false or no. */
export function accountFailoverEnabled(): boolean {
  const v = process.env.QWEN_WEB_ACCOUNT_FAILOVER?.trim().toLowerCase();
  return !(v === "0" || v === "off" || v === "false" || v === "no");
}

/** Accounts with a saved sign-in, in listAccounts() order. */
export function signedInAccounts(): string[] {
  // Gemini Web keeps no browserless session; its usage windows are only readable
  // (and cached) while the account is signed in.
  if (currentProvider() === "gemini") return listAccounts().filter((account) => Boolean(readLimitsCache(account)));
  return listAccounts().filter((account) => readSessionSnapshot(account)?.cookies.some((c) => c.name === "refresh_token"));
}

const LIMITS_TRUSTED_MS = 30 * 60_000;

/**
 * Whether an account's cached limits say it cannot serve `model` right now: the
 * model's own daily limit, or a shared pool, is used up and not yet reset.
 * Unknown or stale limits count as available; the request itself decides.
 */
export function knownExhausted(account: string, model: string, now = Date.now()): boolean {
  const cache = readLimitsCache(account);
  if (!cache || now - cache.fetchedAt > LIMITS_TRUSTED_MS) return false;
  const id = model.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const pool of cache.limits.pools) {
    if (pool.total > 0 && pool.balance <= 0 && (!pool.resetAt || pool.resetAt > now)) return true;
    for (const m of pool.perModel) {
      const code = m.model.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (code && (code.includes(id) || id.includes(code)) && m.usedPercent >= 100 && (!m.refreshAt || m.refreshAt > now)) {
        return true;
      }
    }
  }
  return false;
}

export class AccountPool {
  private readonly backends = new Map<string, QwenBackend>();

  constructor(
    readonly primary: QwenBackend,
    private readonly opts: {
      failover?: boolean;
      /** Makes a backend for another account; without it the pool holds only the primary. */
      create?: (account: string) => QwenBackend;
      /** Candidate accounts in order (default: accounts with a saved sign-in). */
      accounts?: () => string[];
    } = {},
  ) {
    this.backends.set(backendAccount(primary), primary);
  }

  get failover(): boolean {
    return (this.opts.failover ?? accountFailoverEnabled()) && Boolean(this.opts.create);
  }

  /** The backend of an account, created on first use; undefined when this pool cannot reach it. */
  get(account: string): QwenBackend | undefined {
    let backend = this.backends.get(account);
    if (!backend && this.opts.create) {
      backend = this.opts.create(account);
      this.backends.set(account, backend);
    }
    return backend;
  }

  /** The next account to continue on after `current` ran out of limits, or undefined. */
  next(current: string, model: string, tried: ReadonlySet<string>): string | undefined {
    if (!this.failover) return undefined;
    const accounts = (this.opts.accounts ?? signedInAccounts)();
    const start = Math.max(0, accounts.indexOf(current));
    const ordered = [...accounts.slice(start + 1), ...accounts.slice(0, start)];
    return ordered.find((a) => a !== current && !tried.has(a) && !knownExhausted(a, model));
  }

  async close(): Promise<void> {
    for (const [account, backend] of this.backends) {
      if (backend !== this.primary) await backend.close?.().catch(() => {});
      this.backends.delete(account);
    }
    this.backends.set(backendAccount(this.primary), this.primary);
  }
}

// A session's own chats can live in several accounts. A chat of the default
// account is stored by its plain id (as before accounts existed); a chat of
// another account as "<account>:<chatId>".

export function chatRef(account: string, chatId: string): string {
  return account === DEFAULT_ACCOUNT ? chatId : `${account}:${chatId}`;
}

export function parseChatRef(ref: string): { account: string; chatId: string } {
  const i = ref.indexOf(":");
  return i > 0 ? { account: ref.slice(0, i), chatId: ref.slice(i + 1) } : { account: DEFAULT_ACCOUNT, chatId: ref };
}
