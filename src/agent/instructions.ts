import fs from "node:fs";
import { currentProvider, userConfigDir } from "../config.js";
import os from "node:os";
import path from "node:path";

// Project instruction files (AGENTS.md, QWEN.md, GEMINI.md, CLAUDE.md): a global file, then files
// from the repository root down to the working directory, so the nearest file
// comes last and wins on conflicts.

export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "QWEN.md"];

/** Instruction files of the running provider: AGENTS.md and the service's own file. */
export function instructionFileNames(): string[] {
  const service = currentProvider();
  if (service === "gemini") return ["AGENTS.md", "GEMINI.md"];
  if (service === "claude") return ["AGENTS.md", "CLAUDE.md"];
  // ChatGPT's agents (Codex) read AGENTS.md alone.
  if (service === "chatgpt") return ["AGENTS.md"];
  return INSTRUCTION_FILE_NAMES;
}
const MAX_FILE_BYTES = 20 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024;

export interface InstructionFile {
  path: string;
  content: string;
  truncated: boolean;
}

function globalInstructionFiles(): string[] {
  return [path.join(userConfigDir(), "AGENTS.md")];
}

/** Directories from the repository root (or cwd when not in a repository) down to cwd. */
function searchDirectories(cwd: string): string[] {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  const home = os.homedir();
  for (;;) {
    dirs.unshift(dir);
    if (fs.existsSync(path.join(dir, ".git"))) break;
    const parent = path.dirname(dir);
    if (parent === dir || parent === home || dir === home) {
      // Outside a repository only the working directory itself counts.
      return [path.resolve(cwd)];
    }
    dir = parent;
  }
  return dirs;
}

export function loadInstructionFiles(cwd: string): InstructionFile[] {
  const candidates = [
    ...globalInstructionFiles(),
    ...searchDirectories(cwd).flatMap((dir) => instructionFileNames().map((name) => path.join(dir, name))),
  ];
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const file of candidates) {
    let real: string;
    try {
      real = fs.realpathSync(file);
      if (!fs.statSync(real).isFile()) continue;
    } catch {
      continue;
    }
    // QWEN.md is often a symlink to AGENTS.md.
    if (seen.has(real)) continue;
    seen.add(real);
    let content = fs.readFileSync(real, "utf8").trim();
    if (!content) continue;
    const budget = Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - total);
    if (budget <= 0) break;
    const truncated = Buffer.byteLength(content) > budget;
    if (truncated) content = Buffer.from(content).subarray(0, budget).toString("utf8");
    total += Buffer.byteLength(content);
    files.push({ path: file, content, truncated });
  }
  return files;
}

export function formatInstructionFiles(files: InstructionFile[]): string {
  if (files.length === 0) return "";
  return [
    "# Project Instructions",
    "Follow these instructions from the user's instruction files. Later files are more specific and take precedence.",
    ...files.map((f) => `## ${f.path}\n${f.content}${f.truncated ? "\n... [truncated]" : ""}`),
  ].join("\n\n");
}
