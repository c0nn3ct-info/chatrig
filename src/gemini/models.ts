import type { QwenModelInfo } from "../config.js";

export const GEMINI_DEFAULT_MODEL = "gemini-auto";

export interface GeminiModel extends QwenModelInfo {
  /** The name in the web app's model picker. */
  label: string;
}

/** The web app's model picker (Gemini 4 family, December 2026). */
export const GEMINI_MODELS: GeminiModel[] = [
  {
    id: "gemini-auto", name: "Gemini Auto", label: "Auto",
    description: "Gemini picks the model for each request",
    contextWindow: 1_000_000, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
  {
    id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", label: "Hydrogen",
    description: "Everyday help, fast",
    contextWindow: 1_000_000, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
  {
    id: "gemini-4-neon", name: "Gemini 4 Neon", label: "Neon",
    description: "Deeper analysis (Google AI plans)",
    contextWindow: 1_000_000, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
  {
    id: "gemini-4-carbon", name: "Gemini 4 Carbon", label: "Carbon",
    description: "Code and complex work (Google AI plans)",
    contextWindow: 1_000_000, supportsThinking: true, supportsVision: true, supportsSearch: true,
  },
];

/** The models as the harness lists them (without the picker labels). */
export function geminiModelInfos(): QwenModelInfo[] {
  return GEMINI_MODELS.map(({ label: _label, ...info }) => info);
}

/**
 * The harness model id for a model id or a name Gemini reports ("4 Hydrogen").
 * Models that Auto picked on its own (e.g. "3.5 Flash-Lite") map to Auto.
 */
export function geminiModelId(nameOrId: string): string {
  const v = nameOrId.trim().toLowerCase();
  const byId = GEMINI_MODELS.find((m) => m.id === v);
  if (byId) return byId.id;
  const byLabel = GEMINI_MODELS.find((m) => m.id !== GEMINI_DEFAULT_MODEL && new RegExp(`\\b${m.label.toLowerCase()}\\b`).test(v));
  return byLabel?.id ?? GEMINI_DEFAULT_MODEL;
}
