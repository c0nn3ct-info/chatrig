import type { ModelInfo } from "../backend/types.js";
import type { ThinkingSetting } from "../config.js";

// ChatGPT's model picker (December 2026): a model version (GPT-6.2, GPT-6,
// GPT-5.6) and a "power" slider with three presets, Instant, Medium and High.
// Each preset maps to a web model slug: Instant to the version's base slug
// ("gpt-6-2", which may route a hard question to thinking), Medium and High to
// its thinking slug with standard or extended effort.

export const CHATGPT_DEFAULT_MODEL = "gpt-6.2";

export interface ChatGptModel extends ModelInfo {
  /** The version's name in the picker. */
  label: string;
  /** The web slug prefix of the version ("gpt-6-2"). */
  slug: string;
}

export const CHATGPT_MODELS: ChatGptModel[] = [
  {
    id: "gpt-6.2", name: "GPT-6.2", label: "GPT-6.2", slug: "gpt-6-2",
    description: "ChatGPT's latest model",
    contextWindow: 262_144, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
  {
    id: "gpt-6", name: "GPT-6", label: "GPT-6", slug: "gpt-6",
    description: "ChatGPT GPT-6",
    contextWindow: 262_144, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
  {
    id: "gpt-5.6", name: "GPT-5.6", label: "GPT-5.6", slug: "gpt-5-6",
    description: "ChatGPT GPT-5.6 (legacy)",
    contextWindow: 262_144, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
];

/** The picker's power presets, left to right. */
export const POWER_LEVELS = ["Instant", "Medium", "High"] as const;
export type PowerLevel = (typeof POWER_LEVELS)[number];

/** The power preset for a thinking setting: disabled is Instant, auto Medium (standard thinking), enabled High (extended). */
export function powerFor(thinking: ThinkingSetting | undefined): PowerLevel {
  return thinking === "disabled" ? "Instant" : thinking === "enabled" ? "High" : "Medium";
}

/** The harness model id for a web slug or a picker name ("gpt-6-2-thinking", "GPT-6.2", "5.6"). */
export function chatgptModelId(slugOrName: string): string {
  const v = slugOrName.trim().toLowerCase();
  const exact = CHATGPT_MODELS.find((m) => m.id === v);
  if (exact) return exact.id;
  // Longest slug first: "gpt-6-2" before "gpt-6".
  const bySlug = [...CHATGPT_MODELS].sort((a, b) => b.slug.length - a.slug.length)
    .find((m) => v === m.slug || new RegExp(`^${m.slug}-[a-z]`).test(v));
  if (bySlug) return bySlug.id;
  const name = v.replace(/^gpt[- ]?/, "").replace(/^legacy\s*[•·]?\s*/, "").trim();
  const byName = CHATGPT_MODELS.find((m) => m.label.toLowerCase().replace(/^gpt-/, "") === name);
  if (byName) return byName.id;
  // An unknown version ("gpt-6-3-thinking"): keep it readable, without the lane.
  const m = /^(gpt-\d+(?:-\d+)?)(?:-[a-z].*)?$/.exec(v);
  return m ? m[1].replace(/^(gpt-\d+)-(\d+)$/, "$1.$2") : CHATGPT_DEFAULT_MODEL;
}

/** The picker entry for a harness model id; a version the built-in list does not know yet ("gpt-6.3") is derived from its id. */
export function chatgptModel(id: string): ChatGptModel | undefined {
  const known = CHATGPT_MODELS.find((m) => m.id === chatgptModelId(id));
  if (known) return known;
  const m = /^gpt-(\d+(?:\.\d+)?)$/.exec(id.trim().toLowerCase());
  if (!m) return undefined;
  const label = `GPT-${m[1]}`;
  return {
    id: `gpt-${m[1]}`, name: label, label, slug: `gpt-${m[1].replace(".", "-")}`,
    description: `ChatGPT ${label}`, contextWindow: 262_144, supportsThinking: true, supportsVision: true, supportsSearch: true,
  };
}

/** The models as the harness lists them. */
export function chatgptModelInfos(models: ChatGptModel[] = CHATGPT_MODELS): ModelInfo[] {
  return models.map(({ label: _label, slug: _slug, ...info }) => info);
}

/** The slugs a request may carry for a model at a power level. */
export function expectedSlugs(model: ChatGptModel, power: PowerLevel): string[] {
  return power === "Instant" ? [model.slug, `${model.slug}-instant`] : [`${model.slug}-thinking`];
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * The picker's versions from /backend-api/models (its `versions` list), as
 * harness models; the built-in list when the response has none.
 */
export function parseChatGptModels(response: unknown): ChatGptModel[] {
  const root = isObj(response) ? response : {};
  const out: ChatGptModel[] = [];
  const maxTokens = new Map<string, number>();
  for (const m of Array.isArray(root.models) ? root.models : []) {
    if (isObj(m) && typeof m.slug === "string" && typeof m.max_tokens === "number") maxTokens.set(m.slug, m.max_tokens);
  }
  for (const v of Array.isArray(root.versions) ? root.versions : []) {
    if (!isObj(v) || v.enabled === false) continue;
    const slugs = Array.isArray(v.slugs) ? v.slugs.filter((s): s is string => typeof s === "string") : [];
    const base = slugs.map((s) => s.replace(/-(instant|thinking|t-mini|mini)$/, "")).sort((a, b) => a.length - b.length)[0];
    // "auto" is the automatic router, not a version (the Free account's "Legacy" entry).
    if (!base || base === "auto") continue;
    const label = String(v.display_text_for_intelligence ?? v.display_text ?? base);
    const id = chatgptModelId(base);
    const known = CHATGPT_MODELS.find((m) => m.id === id);
    const legacy = /legacy/i.test(String(v.display_text_full ?? ""));
    out.push({
      id,
      name: known?.name ?? label,
      label: known?.label ?? label,
      slug: base,
      description: legacy ? `ChatGPT ${label} (legacy)` : known?.description ?? `ChatGPT ${label}`,
      contextWindow: Math.max(maxTokens.get(`${base}-thinking`) ?? 0, maxTokens.get(base) ?? 0) || 262_144,
      supportsThinking: true,
      supportsVision: true,
      supportsSearch: true,
    });
  }
  return out.length ? out : CHATGPT_MODELS;
}
