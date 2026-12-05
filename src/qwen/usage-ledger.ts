import fs from "node:fs";
import path from "node:path";
import type { QwenUsage } from "./protocol.js";

// Usage statistics for Qwen Web. Qwen bills a flat subscription, so "cost" is
// the plan price spread over the requests made in the billing period. Token
// counts come from each reply's usage; this machine's requests are logged locally.

export interface UsageRecord {
  ts: number;
  model: string;
  /** Chat type or web mode, e.g. t2t, search, t2i. */
  kind: string;
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  /** Qwen account; absent means "default". */
  account?: string;
}

export interface UsageTotals {
  requests: number;
  input: number;
  output: number;
  cached: number;
  reasoning: number;
}

export interface QwenBilling {
  plan?: { name: string; productId?: string; price?: number; currency?: string; unit?: string; renewsAt?: number };
  credits?: { total: number; subscription: number; bonus: number };
  creditHistory: Array<{ date: number; title: string; amount: number; sign: "+" | "-" }>;
  errors: string[];
}

const MAX_LEDGER_BYTES = 20 * 1024 * 1024;

export function emptyTotals(): UsageTotals {
  return { requests: 0, input: 0, output: 0, cached: 0, reasoning: 0 };
}

export function addUsage(totals: UsageTotals, usage: QwenUsage | undefined): UsageTotals {
  totals.requests += 1;
  totals.input += usage?.input_tokens ?? 0;
  totals.output += usage?.output_tokens ?? 0;
  totals.cached += usage?.prompt_tokens_details?.cached_tokens ?? 0;
  totals.reasoning += usage?.output_tokens_details?.reasoning_tokens ?? 0;
  return totals;
}

export class UsageLedger {
  constructor(private readonly file: string) {}

  record(model: string, kind: string, usage: QwenUsage | undefined, now = Date.now(), account?: string): void {
    const t = addUsage(emptyTotals(), usage);
    const entry: UsageRecord = {
      ts: now, model, kind, input: t.input, output: t.output, cached: t.cached, reasoning: t.reasoning,
      ...(account && account !== "default" ? { account } : {}),
    };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      if ((fs.statSync(this.file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LEDGER_BYTES) {
        fs.renameSync(this.file, `${this.file}.1`);
      }
      fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // Statistics must never break a turn.
    }
  }

  read(sinceMs = 0): UsageRecord[] {
    const records: UsageRecord[] = [];
    for (const file of [`${this.file}.1`, this.file]) {
      let text = "";
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as UsageRecord;
          if (r.ts >= sinceMs) records.push(r);
        } catch {
          // skip damaged lines
        }
      }
    }
    return records;
  }
}

function totalsOf(records: UsageRecord[]): UsageTotals {
  return records.reduce((t, r) => ({
    requests: t.requests + 1, input: t.input + r.input, output: t.output + r.output,
    cached: t.cached + r.cached, reasoning: t.reasoning + r.reasoning,
  }), emptyTotals());
}

const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

export function formatTotals(t: UsageTotals): string {
  const cached = t.cached ? ` (${fmtTokens(t.cached)} cached)` : "";
  return `${t.requests} request${t.requests === 1 ? "" : "s"}, ${fmtTokens(t.input)} input${cached}, ${fmtTokens(t.output)} output tokens`;
}

function day(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function money(minor: number, currency: string): string {
  return `${(minor / 100).toFixed(2)} ${currency}`;
}

/** Billing period start: one plan unit before the renewal date. */
function periodStart(renewsAt: number, unit = "MONTH"): number {
  const d = new Date(renewsAt);
  if (unit === "YEAR") d.setFullYear(d.getFullYear() - 1);
  else d.setMonth(d.getMonth() - 1);
  return d.getTime();
}

const CREDIT_TITLES: Record<string, string> = {
  "credits.init.title.daily": "daily credits granted",
  "credits.dec.title.daily.expire": "unused daily credits expired",
  "credits.init.title.video": "video credits granted",
  "credits.dec.title.tier_change": "plan change",
};

export function creditTitle(raw: string): string {
  if (CREDIT_TITLES[raw]) return CREDIT_TITLES[raw];
  const m = /^credits\.(init|dec)\.title\.(.+)$/.exec(raw);
  return m ? `${m[2].replace(/[._]/g, " ")} ${m[1] === "init" ? "granted" : "spent"}` : raw;
}

export function formatUsageReport(opts: {
  records: UsageRecord[];
  days: number;
  billing?: QwenBilling;
  session?: UsageTotals;
  now?: number;
}): string {
  const now = opts.now ?? Date.now();
  const lines: string[] = [];
  const plan = opts.billing?.plan;
  if (plan) {
    const price = plan.price !== undefined && plan.currency ? `, ${money(plan.price, plan.currency)} per ${(plan.unit ?? "month").toLowerCase()}` : "";
    lines.push(`Plan: ${plan.name}${price}${plan.renewsAt ? ` (renews ${day(plan.renewsAt)})` : ""}`);
  }
  if (opts.session) lines.push(`This session: ${formatTotals(opts.session)}`);

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  lines.push(`Today: ${formatTotals(totalsOf(opts.records.filter((r) => r.ts >= today.getTime())))}`);

  const since = now - opts.days * 86_400_000;
  const recent = opts.records.filter((r) => r.ts >= since);
  lines.push(`Last ${opts.days} days: ${formatTotals(totalsOf(recent))}`);
  const byModel = new Map<string, UsageRecord[]>();
  for (const r of recent) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
  for (const [model, rs] of [...byModel].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`  - ${model}: ${formatTotals(totalsOf(rs))}`);
  }
  const byDay = new Map<string, number>();
  for (const r of recent) byDay.set(day(r.ts), (byDay.get(day(r.ts)) ?? 0) + 1);
  if (byDay.size > 1) lines.push(`  Requests per day: ${[...byDay].sort().map(([d, n]) => `${d.slice(5)} ${n}`).join(", ")}`);

  if (plan?.renewsAt && plan.price !== undefined && plan.currency) {
    const start = periodStart(plan.renewsAt, plan.unit);
    const inPeriod = opts.records.filter((r) => r.ts >= start).length;
    if (inPeriod > 0) {
      lines.push(`Billing period since ${day(start)}: ${inPeriod} requests from this machine, about ${money(plan.price / inPeriod, plan.currency)} per request`);
    }
  }

  const credits = opts.billing?.credits;
  if (credits) lines.push(`Credits: ${credits.total} (subscription ${credits.subscription}, bonus ${credits.bonus})`);
  const history = opts.billing?.creditHistory ?? [];
  if (history.length) {
    lines.push("Recent credit changes:");
    for (const h of history.slice(0, 8)) lines.push(`  ${day(h.date)} ${h.sign}${h.amount} ${creditTitle(h.title)}`);
  }
  if (opts.billing?.errors.length) lines.push(`Not available: ${opts.billing.errors.join("; ")}`);
  lines.push("Token counts cover requests made through qwen-web on this machine; the web site itself is not included.");
  return lines.join("\n");
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Builds billing information from the plan, product catalog and credit history responses. */
export function parseBilling(raw: Array<{ name: string; data?: unknown; error?: string }>): QwenBilling {
  const part = (name: string) => rec(raw.find((r) => r.name === name)?.data);
  const planData = part("plan");
  const productId = typeof planData.productId === "string" ? planData.productId : undefined;
  const products = (Array.isArray(part("prices").plans) ? part("prices").plans as unknown[] : [])
    .flatMap((p) => (Array.isArray(rec(p).productList) ? rec(p).productList as unknown[] : []))
    .map(rec);
  const product = products.find((p) => p.productId === productId);
  const name = String(planData.memberName ?? planData.memberType ?? "");
  const price = typeof product?.showPrice === "number" ? product.showPrice : typeof product?.discountPrice === "number" ? product.discountPrice : undefined;
  const credits = part("credits");
  const history = Array.isArray(credits.usageList) ? credits.usageList.map(rec) : [];
  return {
    plan: name ? {
      name, productId, price, currency: typeof product?.currency === "string" ? product.currency : undefined,
      unit: typeof product?.productUnit === "string" ? product.productUnit : typeof planData.productUnit === "string" ? planData.productUnit : undefined,
      renewsAt: typeof planData.expireTime === "number" ? planData.expireTime : undefined,
    } : undefined,
    credits: typeof credits.totalCredits === "number"
      ? { total: credits.totalCredits, subscription: Number(credits.subscriptionCredits ?? 0), bonus: Number(credits.bonusCredits ?? 0) }
      : undefined,
    creditHistory: history.map((h) => ({
      date: Number(h.date ?? 0), title: String(h.title ?? ""), amount: Number(h.amount ?? 0), sign: h.state === "-" ? "-" as const : "+" as const,
    })),
    errors: raw.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`),
  };
}
