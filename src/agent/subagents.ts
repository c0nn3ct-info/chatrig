import fs from "node:fs";
import path from "node:path";
import type { ThinkingSetting } from "../config.js";
import { isToolFollowUp, visibleUserText, type TranscriptEntry } from "./history.js";
import { isWorkspacePath, resolvePathInCwd } from "./tools.js";

// The lead agent decides everything a sub-agent sees. Besides the tool-call
// protocol and the list of tools it may call, the harness adds nothing that the
// task does not ask for: no instruction files, no skills, no conversation.

export const SUBAGENT_CONVERSATION = ["none", "summary", "recent", "full", "fork"] as const;
export type SubagentConversation = typeof SUBAGENT_CONVERSATION[number];

export interface SubagentFile {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface SubagentTask {
  prompt: string;
  conversation: SubagentConversation;
  /** Transcript entries for conversation "recent". */
  recentEntries: number;
  files: SubagentFile[];
  instructions: boolean;
  skills: boolean;
  /** Tool allowlist; undefined = every tool the access mode permits. */
  tools?: string[];
  system?: string;
  access: "read_only" | "full";
  model?: string;
  thinking?: ThinkingSetting;
}

export const MAX_SUBAGENT_TASKS = 6;
const DEFAULT_RECENT_ENTRIES = 6;
const FILE_CHARS = 60_000;
const FILES_TOTAL_CHARS = 150_000;
const CONVERSATION_CHARS = 120_000;
const REPORTS_TOTAL_CHARS = 60_000;
const ENTRY_CHARS = 6_000;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function parseFile(value: unknown): SubagentFile | string {
  if (typeof value === "string") {
    const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(value.trim());
    if (!m?.[1]) return "empty file path";
    return { path: m[1], startLine: m[2] ? Number(m[2]) : undefined, endLine: m[3] ? Number(m[3]) : m[2] ? Number(m[2]) : undefined };
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const p = str(o.path);
    if (!p) return "file entry without 'path'";
    const line = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : undefined);
    return { path: p, startLine: line(o.start_line), endLine: line(o.end_line) };
  }
  return "files must be paths or {path, start_line, end_line} objects";
}

/**
 * Reads the `agent` tool arguments. A task is either a plain string (the whole
 * message the sub-agent receives) or an object that also says which context to
 * pass. Top-level access, model and thinking are defaults for every task.
 */
export function parseSubagentTasks(
  args: Record<string, unknown>,
  availableTools: readonly string[],
): { tasks: SubagentTask[] } | { error: string } {
  const raw = Array.isArray(args.tasks) ? args.tasks : [];
  if (raw.length === 0) return { error: "pass at least one task in 'tasks'." };
  if (raw.length > MAX_SUBAGENT_TASKS) return { error: `at most ${MAX_SUBAGENT_TASKS} tasks per call.` };
  const defaults = {
    access: args.access === "full" ? "full" as const : "read_only" as const,
    model: str(args.model),
    thinking: parseThinking(args.thinking),
  };
  const tasks: SubagentTask[] = [];
  for (const [i, item] of raw.entries()) {
    const where = `task ${i + 1}`;
    if (typeof item === "string") {
      if (!item.trim()) return { error: `${where} is empty.` };
      tasks.push({
        prompt: item.trim(), conversation: "none", recentEntries: DEFAULT_RECENT_ENTRIES, files: [],
        instructions: false, skills: false, ...defaults,
      });
      continue;
    }
    if (!item || typeof item !== "object") return { error: `${where} must be a string or an object.` };
    const o = item as Record<string, unknown>;
    const prompt = str(o.prompt);
    if (!prompt) return { error: `${where} needs a non-empty 'prompt'.` };
    const conversation = o.conversation === undefined ? "none" : o.conversation;
    if (!SUBAGENT_CONVERSATION.includes(conversation as SubagentConversation)) {
      return { error: `${where}: conversation must be one of ${SUBAGENT_CONVERSATION.join(", ")}.` };
    }
    const files: SubagentFile[] = [];
    for (const f of Array.isArray(o.files) ? o.files : o.files === undefined ? [] : [o.files]) {
      const parsed = parseFile(f);
      if (typeof parsed === "string") return { error: `${where}: ${parsed}.` };
      files.push(parsed);
    }
    let tools: string[] | undefined;
    if (o.tools !== undefined) {
      if (!Array.isArray(o.tools) || o.tools.some((t) => typeof t !== "string")) {
        return { error: `${where}: tools must be an array of tool names.` };
      }
      tools = [...new Set((o.tools as string[]).map((t) => t.trim()).filter(Boolean))];
      const unknown = tools.filter((t) => !availableTools.includes(t));
      if (unknown.length) {
        return { error: `${where}: unknown or unavailable tools ${unknown.join(", ")}. Available: ${availableTools.join(", ")}.` };
      }
    }
    const recent = o.recent_entries;
    tasks.push({
      prompt,
      conversation: conversation as SubagentConversation,
      recentEntries: Number.isSafeInteger(recent) && (recent as number) > 0 ? Math.min(recent as number, 200) : DEFAULT_RECENT_ENTRIES,
      files,
      instructions: o.instructions === true,
      skills: o.skills === true,
      tools,
      system: str(o.system),
      access: o.access === "full" ? "full" : o.access === "read_only" ? "read_only" : defaults.access,
      model: str(o.model) ?? defaults.model,
      thinking: parseThinking(o.thinking) ?? defaults.thinking,
    });
  }
  return { tasks };
}

function parseThinking(value: unknown): ThinkingSetting | undefined {
  return value === "enabled" || value === "auto" || value === "disabled" ? value : undefined;
}

/** Inlines workspace files (or line ranges) verbatim. */
export function formatContextFiles(cwd: string, files: SubagentFile[]): string {
  let budget = FILES_TOTAL_CHARS;
  const blocks: string[] = [];
  for (const file of files) {
    const target = resolvePathInCwd(cwd, file.path);
    if (!isWorkspacePath(cwd, target)) throw new Error(`${file.path} is outside the workspace.`);
    let text: string;
    try {
      if (!fs.statSync(target).isFile()) throw new Error("not a regular file");
      text = fs.readFileSync(target, "utf8");
    } catch (err) {
      throw new Error(`cannot read ${file.path}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    if (text.includes("\u0000")) throw new Error(`${file.path} is not a text file.`);
    const lines = text.split("\n");
    const start = Math.max(1, file.startLine ?? 1);
    const end = Math.min(lines.length, file.endLine ?? lines.length);
    let body = lines.slice(start - 1, end).join("\n");
    const limit = Math.min(FILE_CHARS, budget);
    const cut = body.length > limit;
    if (cut) body = body.slice(0, limit);
    budget -= body.length;
    const range = file.startLine || file.endLine ? ` (lines ${start}-${end})` : "";
    const rel = path.relative(cwd, target) || file.path;
    const fence = body.includes("```") ? "````" : "```";
    blocks.push(`## ${rel}${range}\n${fence}\n${body}\n${fence}${cut ? "\n[truncated: read the rest with read_file]" : ""}`);
    const left = files.slice(files.indexOf(file) + 1);
    if (budget <= 0 && left.length) {
      blocks.push(`[not included, read them with read_file: ${left.map((f) => f.path).join(", ")}]`);
      break;
    }
  }
  return blocks.join("\n\n");
}

/** The sub-agents' reports together. When they are too long, the long ones are cut, so that none is left out. */
export function fitReports(reports: string[], budget = REPORTS_TOTAL_CHARS): string {
  const fitted = [...reports];
  let left = budget;
  // Shortest first: what a short report does not use goes to the longer ones.
  const order = reports.map((_, i) => i).sort((a, b) => reports[a].length - reports[b].length);
  order.forEach((index, done) => {
    const share = Math.floor(left / (order.length - done));
    const report = reports[index];
    if (report.length > share) {
      const link = /\n\[chat: [^\]\n]*\]$/.exec(report)?.[0] ?? "";
      fitted[index] = `${report.slice(0, share)}\n[report truncated]${link}`;
    }
    left -= Math.min(report.length, share);
  });
  return fitted.join("\n\n");
}

/** Transcript entries as plain text, newest kept when over budget. */
export function formatTranscript(entries: TranscriptEntry[], budget = CONVERSATION_CHARS): string {
  const parts: string[] = [];
  let used = 0;
  for (const entry of [...entries].reverse()) {
    // Tool calls and results stay: the sub-agent should see what was already tried.
    let text = entry.role === "user" && !isToolFollowUp(entry.content) ? visibleUserText(entry.content) : entry.content;
    if (text.length > ENTRY_CHARS) text = `${text.slice(0, ENTRY_CHARS)}\n... [truncated]`;
    const block = `[${entry.role.toUpperCase()}]\n${text}`;
    if (used + block.length > budget && parts.length) {
      parts.push("[earlier messages omitted]");
      break;
    }
    parts.push(block);
    used += block.length;
  }
  return parts.reverse().join("\n\n");
}

/**
 * The first message a sub-agent receives (after the system section). For
 * conversation "fork" the sub-agent continues in a copy of the lead agent's
 * web chat, so the conversation itself is not repeated here.
 */
export function composeSubagentMessage(task: SubagentTask, parts: { conversation?: string; files?: string }): string {
  const sections: string[] = [];
  if (task.conversation === "fork") {
    sections.push(
      "# Sub-agent task",
      "You now work as a sub-agent started from the conversation above by the lead agent. " +
        "The lead agent's pending `agent` tool call is being handled; do only the task below and finish with a concise report.",
    );
  } else if (parts.conversation) {
    const label = task.conversation === "summary" ? "Summary of the lead agent's conversation" : "The lead agent's conversation";
    sections.push(`# ${label}`, parts.conversation);
  }
  if (parts.files) sections.push("# Files", parts.files);
  if (sections.length === 0) return task.prompt;
  sections.push(task.conversation === "fork" ? task.prompt : `# Task\n${task.prompt}`);
  return sections.join("\n\n");
}
