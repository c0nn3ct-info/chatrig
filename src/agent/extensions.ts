import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// User extensions in the shared agent layouts:
// - slash commands: Markdown prompt templates in .qwen-web/commands or .agents/commands
// - skills: <name>/SKILL.md folders in .qwen-web/skills or .agents/skills
// Project folders take precedence over the user's global ones.

export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  path: string;
}

export interface Skill {
  name: string;
  description: string;
  path: string;
}

function configHome(): string {
  return process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
}

function extensionDirs(cwd: string, kind: "commands" | "skills"): string[] {
  return [
    path.join(cwd, ".qwen-web", kind),
    path.join(cwd, ".agents", kind),
    path.join(configHome(), "qwen-web", kind),
    path.join(os.homedir(), ".agents", kind),
  ];
}

export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: text.slice(m[0].length) };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean)?.slice(0, 160) ?? "";
}

export function loadCustomCommands(cwd: string): CustomCommand[] {
  const byName = new Map<string, CustomCommand>();
  for (const dir of extensionDirs(cwd, "commands")) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries.sort()) {
      const name = file.replace(/\.md$/, "");
      if (!file.endsWith(".md") || !/^[\w-]+$/.test(name) || byName.has(name)) continue;
      try {
        const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(dir, file), "utf8"));
        byName.set(name, {
          name,
          description: meta.description || firstLine(body) || `Custom command from ${dir}`,
          argumentHint: meta["argument-hint"] || undefined,
          body,
          path: path.join(dir, file),
        });
      } catch {
        // unreadable command files are skipped
      }
    }
  }
  return [...byName.values()];
}

/** Fills $ARGUMENTS (everything after the command) and $1..$9 (single arguments). */
export function expandCustomCommand(command: CustomCommand, args: string): string {
  const parts = args.trim() ? args.trim().split(/\s+/) : [];
  let text = command.body.replace(/\$ARGUMENTS/g, args.trim()).replace(/\$([1-9])/g, (_m, n: string) => parts[Number(n) - 1] ?? "");
  if (args.trim() && !/\$ARGUMENTS|\$[1-9]/.test(command.body)) text = `${text.trimEnd()}\n\n${args.trim()}`;
  return text.trim();
}

export function loadSkills(cwd: string): Skill[] {
  const byName = new Map<string, Skill>();
  for (const dir of extensionDirs(cwd, "skills")) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      const file = path.join(dir, entry, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      try {
        const { meta, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
        const name = meta.name || entry;
        if (byName.has(name)) continue;
        byName.set(name, { name, description: (meta.description || firstLine(body)).slice(0, 300), path: file });
      } catch {
        // unreadable skills are skipped
      }
    }
  }
  return [...byName.values()];
}

export function formatSkillsIndex(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const listed = skills.slice(0, 60);
  return [
    "# Skills",
    "Skills are task-specific instructions. When a task matches a skill, call the `skill` tool with its name and follow the loaded instructions before acting.",
    ...listed.map((s) => `- ${s.name}: ${s.description}`),
    skills.length > listed.length ? `- ... ${skills.length - listed.length} more` : "",
  ].filter(Boolean).join("\n");
}

/** Loads a skill's instructions and lists its supporting files. */
export function readSkill(cwd: string, name: string): { ok: boolean; output: string } {
  const skill = loadSkills(cwd).find((s) => s.name === name);
  if (!skill) return { ok: false, output: `Unknown skill '${name}'. Available: ${loadSkills(cwd).map((s) => s.name).join(", ") || "none"}.` };
  const dir = path.dirname(skill.path);
  const files: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 2 || files.length > 50) return;
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p, depth + 1);
      else if (p !== skill.path) files.push(p);
    }
  };
  try {
    walk(dir, 0);
  } catch {
    // listing is optional
  }
  const body = fs.readFileSync(skill.path, "utf8");
  return {
    ok: true,
    output: `# Skill: ${skill.name}\nDirectory: ${dir}\n\n${body.slice(0, 40_000)}${files.length ? `\n\nSupporting files (read with read_file when needed):\n${files.map((f) => `- ${f}`).join("\n")}` : ""}`,
  };
}

const MAX_REVIEW_DIFF = 80_000;

/** Prompt for /review: the changes to review plus review instructions. */
export function buildReviewPrompt(cwd: string, target: string): string {
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  let diff: string;
  let scope: string;
  try {
    if (target) {
      if (!/^[\w./@~^-]+$/.test(target)) throw new Error("Pass a branch, tag or commit to compare with.");
      diff = git(["diff", `${target}...HEAD`]);
      scope = `changes on this branch compared with ${target}`;
    } else {
      diff = git(["diff", "HEAD"]);
      const untracked = git(["ls-files", "--others", "--exclude-standard"]).trim();
      scope = "uncommitted changes";
      if (untracked) diff += `\n# Untracked files (read them with read_file):\n${untracked}\n`;
    }
  } catch (err) {
    throw new Error(`Cannot read git changes: ${(err as Error).message.split("\n")[0]}`);
  }
  if (!diff.trim()) throw new Error(`There are no ${target ? `changes compared with ${target}` : "uncommitted changes"} to review.`);
  const clipped = diff.length > MAX_REVIEW_DIFF ? `${diff.slice(0, MAX_REVIEW_DIFF)}\n... [diff truncated; read the remaining files directly]` : diff;
  return [
    `Review the ${scope} below as a careful senior engineer. Do not edit files.`,
    "Read surrounding code with the read-only tools when the diff alone is not enough. Look for correctness bugs, regressions, security problems, missing error handling, missing tests, and unclear code.",
    "Report findings ordered by severity. For each: file and line, the problem, a concrete failing scenario, and a suggested fix. Say plainly when you find nothing significant.",
    "",
    "```diff",
    clipped,
    "```",
  ].join("\n");
}

export type ExpandedCommand =
  | { kind: "prompt"; prompt: string; readOnly: boolean; name: string }
  | { kind: "error"; message: string };

/**
 * Turns `/review [base]` or a custom `/name args` into the prompt to run.
 * Returns undefined for text that is not one of these commands.
 */
export function expandUserCommand(cwd: string, text: string, reserved: Set<string> = new Set()): ExpandedCommand | undefined {
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  const [, name, rawArgs = ""] = m;
  if (name === "review") {
    try {
      return { kind: "prompt", prompt: buildReviewPrompt(cwd, rawArgs.trim()), readOnly: true, name };
    } catch (err) {
      return { kind: "error", message: (err as Error).message };
    }
  }
  if (reserved.has(name)) return undefined;
  const command = loadCustomCommands(cwd).find((c) => c.name === name);
  return command ? { kind: "prompt", prompt: expandCustomCommand(command, rawArgs), readOnly: false, name } : undefined;
}
