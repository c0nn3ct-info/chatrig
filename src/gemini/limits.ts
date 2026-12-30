// Gemini Apps usage limits, as the web app's /usage page reads them.
//
// Limits are compute based: a 5-hour window and a weekly cap, each with a
// share used, credits left and the time the window refreshes.

import type { LimitPool, UsageLimits } from "../backend/types.js";

/** The persisted GraphQL query behind gemini.google.com/usage. */
const USAGE_QUERY_SIGNATURE = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";

export function usageQueryPath(): string {
  const variables = {
    includeUsageLimits: true,
    g1Request: { entrypoints: [] },
    workspaceRequest: { recommendationsForSurfaceRequests: [] },
  };
  return `/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?query_signature=${encodeURIComponent(USAGE_QUERY_SIGNATURE)}&variables=${encodeURIComponent(JSON.stringify(variables))}`;
}

export const GEMINI_POOL_CODES = {
  GXU_FIVE_HOURLY: "gemini_5h",
  GXU_WEEKLY: "gemini_weekly",
} as const;

const POOL_LABELS: Record<string, string> = {
  gemini_5h: "5-hour usage",
  gemini_weekly: "Weekly usage",
};

const PLAN_NAMES: Record<string, string> = {
  TIER0: "Free",
  TIER1: "Google AI Pro",
  TIER2: "Google AI Ultra",
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The usage limits in a GraphQL response of the usage query. */
export function parseGeminiUsage(response: unknown): UsageLimits {
  const parts = Array.isArray(response) ? response : [response];
  const viewer = obj(obj(obj(parts[0]).data).viewer);
  const info = obj(obj(obj(viewer.if_can_see_usage_limits).rpcs).getUsageInfo);
  const pools: LimitPool[] = [];
  for (const raw of Array.isArray(info.pools) ? info.pools : []) {
    const p = obj(raw);
    const type = String(p.poolType ?? "");
    const code = (GEMINI_POOL_CODES as Record<string, string>)[type] ?? type.toLowerCase();
    if (!code) continue;
    const used = Math.min(1, Math.max(0, Number(p.percentageUsed ?? 0)));
    // A pool without a credit count is measured in percent: no count is not "none left".
    const counted = p.remainingCredits !== undefined && p.remainingCredits !== null;
    const remaining = counted ? Math.max(0, Number(p.remainingCredits)) : Math.round((1 - used) * 100);
    // Only the credits left and the share used are reported: derive the size.
    const total = !counted ? 100 : used < 1 ? Math.round(remaining / (1 - used)) : Math.max(1, remaining);
    const refresh = Date.parse(String(obj(p.gxu).windowRefreshesAt ?? ""));
    pools.push({
      code,
      label: POOL_LABELS[code] ?? type,
      balance: used >= 1 ? 0 : remaining,
      total,
      resetAt: Number.isFinite(refresh) ? refresh : undefined,
      perModel: [],
    });
  }
  // The 5-hour window first: it runs out first.
  pools.sort((a, b) => (a.code === "gemini_5h" ? -1 : b.code === "gemini_5h" ? 1 : 0));
  const tier = typeof info.subscriptionTier === "string" ? info.subscriptionTier : undefined;
  const errors = pools.length ? [] : ["usage: Gemini Web returned no usage pools"];
  return {
    ...(tier ? { plan: { name: PLAN_NAMES[tier] ?? tier, type: tier } } : {}),
    pools,
    errors,
  };
}

/** Why the account cannot send more now, when a usage pool is used up. */
export function geminiLimitReached(limits: UsageLimits, now = Date.now()): string | undefined {
  for (const pool of limits.pools) {
    if (!pool.code.startsWith("gemini_") || pool.balance > 0) continue;
    if (pool.resetAt && pool.resetAt <= now) continue;
    const when = pool.resetAt ? `; it refreshes at ${new Date(pool.resetAt).toLocaleString()}` : "";
    return `Gemini ${pool.label.toLowerCase()} is used up${when}.`;
  }
  return undefined;
}
