import { claudeLimitReached } from "../claude/limits.js";
import { currentProvider, DEFAULT_ACCOUNT, defaultModelFor, envValue, inService, listAccounts, SERVICES, serviceOfChat, serviceOfModel, type HarnessProvider } from "../config.js";
import { readSessionSnapshot } from "./direct-client.js";
import { readLimitsCache } from "./limits.js";
import type { QwenBackend } from "./protocol.js";

// Several Qwen accounts at once. A process works in one account (--account),
// and a session may continue in another one when its account runs out of
// Qwen Web limits (account failover, on unless CHATRIG_ACCOUNT_FAILOVER=0 or
// --no-account-failover). Each account has its own Chrome, started on demand.

/** The account a backend signs in as; a backend without one is the default account. */
export function backendAccount(backend: QwenBackend): string {
  return (backend as { account?: string }).account ?? DEFAULT_ACCOUNT;
}

/** The service a backend drives; a backend that does not say is Qwen Web's. */
export function backendService(backend: QwenBackend): HarnessProvider {
  return backend.provider ?? "qwen";
}

/** Account failover is on unless CHATRIG_ACCOUNT_FAILOVER is 0, off, false or no. */
export function accountFailoverEnabled(): boolean {
  const v = envValue("CHATRIG_ACCOUNT_FAILOVER")?.toLowerCase();
  return !(v === "0" || v === "off" || v === "false" || v === "no");
}

/** Accounts with a saved sign-in, in listAccounts() order. */
export function signedInAccounts(): string[] {
  // Gemini Web and ChatGPT keep no browserless session; their usage windows are only
  // readable (and cached) while the account is signed in.
  if (currentProvider() !== "qwen") {
    return listAccounts().filter((account) => {
      const cache = readLimitsCache(account);
      return Boolean(cache) && !cache!.signedOutAt;
    });
  }
  return listAccounts().filter((account) => {
    const snap = readSessionSnapshot(account);
    // A session saved after the sign-out was seen is a new sign-in.
    const signedOutAt = readLimitsCache(account)?.signedOutAt ?? 0;
    return Boolean(snap?.cookies.some((c) => c.name === "refresh_token")) && snap!.savedAt > signedOutAt;
  });
}

/** Signed-in accounts of a service, whichever service is in hand. */
export function signedInAccountsOf(service: HarnessProvider): string[] {
  return inService(service, () => signedInAccounts());
}

/**
 * The model to start on: `preferred`, unless no account of its service is signed in while one of another service
 * is; then that service's default model.
 */
export function startingModel(preferred: string): string {
  const service = serviceOfModel(preferred);
  if (signedInAccountsOf(service).length > 0) return preferred;
  const other = SERVICES.find((s) => s !== service && signedInAccountsOf(s).length > 0);
  return other ? defaultModelFor(other) : preferred;
}

const LIMITS_TRUSTED_MS = 30 * 60_000;
/** Qwen Web pools that only its extra features spend: an empty one does not stop a text turn. */
const FEATURE_POOLS = new Set(["video_generation", "image_generation", "task_assistant"]);

/**
 * Whether an account's cached limits say it cannot serve `model` right now: the
 * model's own daily limit, or a shared pool, is used up and not yet reset.
 * Unknown or stale limits count as available; the request itself decides.
 */
export function knownExhausted(account: string, model: string, now = Date.now()): boolean {
  const cache = readLimitsCache(account);
  if (!cache || now - cache.fetchedAt > LIMITS_TRUSTED_MS) return false;
  if (currentProvider() === "claude") return Boolean(claudeLimitReached(cache.limits, model, now));
  const id = model.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const pool of cache.limits.pools) {
    if (FEATURE_POOLS.has(pool.code)) continue;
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

/** Where a conversation runs: a service and one of its accounts. */
export interface Seat {
  service: HarnessProvider;
  account: string;
}

const seatKey = (service: HarnessProvider, account: string) => `${service}:${account}`;

/**
 * The backends one agent can reach: every signed-in account of every service, each created on first use. A session
 * runs on one of them and moves to another when its account runs out of limits (accounts of the same service first,
 * then another service), when its model changes to another service's, or for a tool or sub-agent of another
 * service.
 */
export class AccountPool {
  private readonly backends = new Map<string, QwenBackend>();

  constructor(
    readonly primary: QwenBackend,
    private readonly opts: {
      failover?: boolean;
      /** Makes a backend for an account of a service; without it the pool holds only the primary. */
      create?: (account: string, service: HarnessProvider) => QwenBackend;
      /** Candidate accounts of a service in order (default: accounts with a saved sign-in). */
      accounts?: (service: HarnessProvider) => string[];
    } = {},
  ) {
    this.backends.set(seatKey(backendService(primary), backendAccount(primary)), primary);
  }

  /** Whether this pool can reach accounts other than the primary (and so other services). */
  get canCreate(): boolean {
    return Boolean(this.opts.create);
  }

  get failover(): boolean {
    return (this.opts.failover ?? accountFailoverEnabled()) && Boolean(this.opts.create);
  }

  /** The backend of an account of a service (the primary's service by default), created on first use; undefined when this pool cannot reach it. */
  get(account: string, service: HarnessProvider = backendService(this.primary)): QwenBackend | undefined {
    const key = seatKey(service, account);
    let backend = this.backends.get(key);
    if (!backend && this.opts.create) {
      backend = this.opts.create(account, service);
      this.backends.set(key, backend);
    }
    return backend;
  }

  /** Signed-in accounts of a service. */
  accountsOf(service: HarnessProvider): string[] {
    return this.opts.accounts ? this.opts.accounts(service) : inService(service, () => signedInAccounts());
  }

  /**
   * Where to continue after `current` ran out of limits: the next account of the same service that can serve
   * `model`, else the first signed-in account of another service. Seats in `tried` ("service:account") are skipped.
   */
  next(current: Seat, model: string, tried: ReadonlySet<string>): Seat | undefined {
    if (!this.failover) return undefined;
    const accounts = this.accountsOf(current.service);
    const start = Math.max(0, accounts.indexOf(current.account));
    const ordered = [...accounts.slice(start + 1), ...accounts.slice(0, start)];
    const same = ordered.find((a) => a !== current.account && !tried.has(seatKey(current.service, a)) && !inService(current.service, () => knownExhausted(a, model)));
    if (same) return { service: current.service, account: same };
    for (const service of SERVICES) {
      if (service === current.service) continue;
      const other = this.accountsOf(service).find((a) =>
        !tried.has(seatKey(service, a)) && !inService(service, () => knownExhausted(a, defaultModelFor(service, a))));
      if (other) return { service, account: other };
    }
    return undefined;
  }

  async close(): Promise<void> {
    const keep = seatKey(backendService(this.primary), backendAccount(this.primary));
    for (const [key, backend] of this.backends) {
      if (backend !== this.primary) await backend.close?.().catch(() => {});
      this.backends.delete(key);
    }
    this.backends.set(keep, this.primary);
  }
}

/** The "service:account" key of a seat, as AccountPool.next takes them in `tried`. */
export function seatId(seat: Seat): string {
  return seatKey(seat.service, seat.account);
}

// A session's own chats can live in several accounts. A chat of the default
// account is stored by its plain id (as before accounts existed); a chat of
// another account as "<account>:<chatId>".

export function chatRef(account: string, chatId: string): string {
  return account === DEFAULT_ACCOUNT ? chatId : `${account}:${chatId}`;
}

/** A chat ref's account and chat; the service follows from the chat id (serviceOfChat). */
export function parseChatRef(ref: string): { account: string; chatId: string; service: HarnessProvider } {
  // Gemini's provisional ids ("new:<uuid>") have a colon of their own; they belong to the default account.
  const i = ref.startsWith("new:") ? -1 : ref.indexOf(":");
  const { account, chatId } = i > 0 ? { account: ref.slice(0, i), chatId: ref.slice(i + 1) } : { account: DEFAULT_ACCOUNT, chatId: ref };
  return { account, chatId, service: serviceOfChat(chatId) };
}
