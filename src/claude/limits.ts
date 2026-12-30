// Claude usage limits, read from GET /api/organizations/<org>/usage and
// updated live from `event: message_limit` on completion streams (which reports
// the 5-hour and 7-day utilization windows on every plan, including Free).

import type { LimitPool, UsageLimits } from "../backend/types.js";

export const CLAUDE_POOL_CODES = {
  primary: "claude_5h",
  secondary: "claude_weekly",
  opus: "claude_opus",
  sonnet: "claude_sonnet",
  credits: "claude_credits",
} as const;

const POOL_LABELS: Record<string, string> = {
  claude_5h: "5-hour usage",
  claude_weekly: "Weekly usage",
  claude_opus: "Weekly Opus usage",
  claude_sonnet: "Weekly Sonnet usage",
  claude_credits: "Extra usage credits",
};

const PLAN_NAMES: Record<string, string> = {
  free: "Claude Free",
  pro: "Claude Pro",
  max: "Claude Max",
  ultra: "Claude Ultra",
  team: "Claude Team",
  enterprise: "Claude Enterprise",
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

function parseResetMs(v: unknown, now: number): number | undefined {
  const n = num(v);
  if (n !== undefined) return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
  if (typeof v === "string" && v.trim()) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  void now;
  return undefined;
}

/** Derives the account's plan from a Claude organization object. */
export function parseClaudePlan(orgRaw: unknown): UsageLimits["plan"] | undefined {
  const org = Array.isArray(orgRaw) ? obj(orgRaw[0]) : obj(orgRaw);
  if (!Object.keys(org).length) return undefined;
  const display = typeof org.plan_display_name === "string" && org.plan_display_name.trim()
    ? org.plan_display_name.trim()
    : typeof org.plan_display_label === "string" && org.plan_display_label.trim()
      ? org.plan_display_label.trim()
      : "";
  const tier = String(org.rate_limit_tier ?? "").toLowerCase();
  const billing = String(org.billing_type ?? "").toLowerCase();
  const raven = String(org.raven_type ?? "").toLowerCase();
  const combined = `${display} ${tier} ${billing} ${raven}`.toLowerCase();

  let type = "free";
  if (/ultra|max_20x|20x/.test(combined)) type = "ultra";
  else if (/\bmax\b|max_5x|5x/.test(combined)) type = "max";
  else if (/enterprise/.test(combined)) type = "enterprise";
  else if (/team/.test(combined)) type = "team";
  else if (/\bpro\b|claude_pro|stripe_subscription/.test(combined)) type = "pro";
  else if (tier && tier !== "default_claude_ai" && !/free/.test(tier) && billing) type = "pro";

  const name = display
    ? (/^claude\b/i.test(display) ? display : `Claude ${display}`)
    : PLAN_NAMES[type] ?? `Claude ${type}`;
  return { name, type };
}

/** Builds a percentage pool (balance = % remaining out of 100). */
function percentPool(code: string, usedPercent: number, resetAt?: number): LimitPool {
  const clampedUsed = Math.min(100, Math.max(0, usedPercent));
  return {
    code,
    label: POOL_LABELS[code] ?? code,
    balance: Math.max(0, Math.round(100 - clampedUsed)),
    total: 100,
    ...(resetAt !== undefined ? { resetAt } : {}),
    perModel: [],
  };
}

/** Parses one `/api/organizations/<org>/usage` window (`utilization` is 0..100). */
function usageWindowPool(code: string, raw: unknown, now: number): LimitPool | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const w = obj(raw);
  const util = num(w.utilization ?? w.used_percent ?? w.percent);
  if (util === undefined) return undefined;
  const resetAt = parseResetMs(w.resets_at ?? w.reset_at, now);
  return percentPool(code, util, resetAt);
}

/**
 * Parses `/api/organizations/<org>/usage`, optionally combined with the
 * organization record (for plan detection) and previously cached stream windows
 * (Free accounts return null windows on `/usage`, while completion streams
 * report the live 5h and 7d windows).
 */
export function parseClaudeUsage(
  response: unknown,
  opts?: { org?: unknown; cached?: UsageLimits; now?: number },
): UsageLimits {
  const now = opts?.now ?? Date.now();
  const root = obj(response);
  const pools: LimitPool[] = [];

  for (const [key, code] of [
    ["five_hour", CLAUDE_POOL_CODES.primary],
    ["seven_day", CLAUDE_POOL_CODES.secondary],
    ["seven_day_opus", CLAUDE_POOL_CODES.opus],
    ["seven_day_sonnet", CLAUDE_POOL_CODES.sonnet],
  ] as const) {
    const pool = usageWindowPool(code, root[key], now);
    if (pool) pools.push(pool);
  }

  // Carry over unexpired stream-reported windows when `/usage` leaves them null (Free plan).
  if (pools.length === 0 && opts?.cached?.pools.length) {
    for (const prev of opts.cached.pools) {
      if (!prev.code.startsWith("claude_")) continue;
      // Credits the response reports itself are read below.
      if (prev.code === CLAUDE_POOL_CODES.credits && root.extra_usage) continue;
      if (prev.resetAt && prev.resetAt <= now) continue;
      pools.push({ ...prev });
    }
  }

  const extra = obj(root.extra_usage);
  if (extra.is_enabled === true) {
    const monthlyLimit = num(extra.monthly_limit);
    const usedCredits = num(extra.used_credits) ?? 0;
    const util = num(extra.utilization);
    if (monthlyLimit !== undefined && monthlyLimit > 0) {
      // Amounts in cents or dollars: keep remaining balance out of monthly_limit when integer, else % left.
      const remaining = Math.max(0, Math.round((monthlyLimit - usedCredits) * 100) / 100);
      pools.push({
        code: CLAUDE_POOL_CODES.credits,
        label: POOL_LABELS.claude_credits,
        balance: remaining,
        total: monthlyLimit,
        perModel: [],
      });
    } else if (util !== undefined) {
      pools.push(percentPool(CLAUDE_POOL_CODES.credits, util));
    }
  }

  const plan = parseClaudePlan(opts?.org) ?? opts?.cached?.plan;
  const errors = pools.length || plan?.type === "free" ? [] : ["usage: Claude returned no usage windows"];
  return {
    ...(plan ? { plan } : {}),
    pools,
    errors,
  };
}

/**
 * Parses `event: message_limit` from a Claude completion SSE stream.
 * Stream windows report `utilization` as a 0..1 fraction (e.g. 0.02 for 2%),
 * unless `utilization > 1`.
 */
export function parseClaudeMessageLimit(
  rawLimit: unknown,
  existing?: UsageLimits,
  now = Date.now(),
): UsageLimits | undefined {
  const ml = obj(rawLimit);
  if (!Object.keys(ml).length) return undefined;
  const windows = obj(ml.windows);
  const pools: LimitPool[] = [];

  for (const [winKey, code] of [
    ["5h", CLAUDE_POOL_CODES.primary],
    ["7d", CLAUDE_POOL_CODES.secondary],
  ] as const) {
    const w = obj(windows[winKey]);
    const util = num(w.utilization);
    if (util === undefined) continue;
    const usedPct = util <= 1 && (util > 0 || w.status === "within_limit") ? util * 100 : util;
    const exhausted = w.status === "exceeded_limit" || w.status === "rate_limited";
    const resetAt = parseResetMs(w.resets_at, now);
    pools.push(percentPool(code, exhausted ? 100 : usedPct, resetAt));
  }

  if (pools.length === 0 && ml.type === "exceeded_limit") {
    const resetAt = parseResetMs(ml.resetsAt, now);
    const claim = String(ml.representativeClaim ?? "");
    const code = /seven_day|7d|week/i.test(claim) ? CLAUDE_POOL_CODES.secondary : CLAUDE_POOL_CODES.primary;
    pools.push(percentPool(code, 100, resetAt));
  }

  if (pools.length === 0) return undefined;

  // Preserve extra pools (opus/sonnet/credits) from the existing cache.
  for (const prev of existing?.pools ?? []) {
    if (!pools.some((p) => p.code === prev.code)) pools.push(prev);
  }

  return {
    ...(existing?.plan ? { plan: existing.plan } : {}),
    pools,
    errors: [],
  };
}

/** Reason the account cannot send a turn right now when a usage window is exhausted. */
export function claudeLimitReached(limits: UsageLimits, model?: string, now = Date.now()): string | undefined {
  const isOpus = model ? /opus/i.test(model) : false;
  const isSonnet = model ? /sonnet/i.test(model) : false;
  for (const pool of limits.pools) {
    if (!pool.code.startsWith("claude_") || pool.code === CLAUDE_POOL_CODES.credits) continue;
    if (pool.code === CLAUDE_POOL_CODES.opus && model && !isOpus) continue;
    if (pool.code === CLAUDE_POOL_CODES.sonnet && model && !isSonnet) continue;
    if (pool.total <= 0 || pool.balance > 0) continue;
    if (pool.resetAt && pool.resetAt <= now) continue;
    const when = pool.resetAt ? `; it resets at ${new Date(pool.resetAt).toLocaleString()}` : "";
    return `Claude ${pool.label.toLowerCase()} is used up${when}.`;
  }
  return undefined;
}
