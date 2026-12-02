import { execFileSync } from "node:child_process";
import os from "node:os";
import type { AgentPermissionMode } from "../config.js";
import { BUILTIN_TOOL_SPECS, type ToolSpec } from "./tools.js";

function detectGitSummary(cwd: string): string | null {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    if (!branch) return null;
    return `git_branch=${branch}`;
  } catch {
    return null;
  }
}

export function formatToolsBlock(tools: ToolSpec[]): string {
  const specs = tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
  return `<tools>\n${specs.map((s) => JSON.stringify(s)).join("\n")}\n</tools>`;
}

export function buildAgentSystemPreamble(
  cwd: string,
  mode: AgentPermissionMode,
): string {
  const activeTools =
    mode === "plan"
      ? BUILTIN_TOOL_SPECS.filter((t) => t.kind === "read" || t.kind === "search")
      : BUILTIN_TOOL_SPECS;

  const gitSummary = detectGitSummary(cwd);
  const envLine = [
    `cwd=${cwd}`,
    `os=${os.platform()} (${os.arch()})`,
    `mode=${mode}`,
    gitSummary,
  ]
    .filter(Boolean)
    .join(", ");

  const modeNote =
    mode === "plan"
      ? "You are currently in READ-ONLY PLAN MODE. Only inspect files and search; do not propose or invoke file-editing or command-execution tools. Produce a clear, actionable implementation plan."
      : "You have full local tool access within the user's permission settings. Inspect existing files before editing, prefer minimal targeted `edit_file` changes over rewriting whole files, and verify edits with tests or build commands via `bash`.";

  return [
    "# System Instructions (Coding Agent Harness)",
    "You are an expert autonomous software engineering agent operating inside a local workspace.",
    `Environment: ${envLine}`,
    modeNote,
    "",
    "Rules:",
    "- Base every claim strictly on observed file contents and tool outputs; never invent file paths, symbol names, or command results.",
    "- When you need to inspect files, edit code, search, or run commands, emit `<tool_call>` blocks and wait for `<tool_response>` results before continuing or giving your final answer.",
    "- Emit ONE OR MORE `<tool_call>` blocks using raw XML tags (do NOT wrap `<tool_call>` in markdown code fences):",
    "<tool_call>",
    '{"name": "tool_name", "arguments": {"param": "value"}}',
    "</tool_call>",
    "- Keep your final response concise and accurate.",
    "",
    "# Available Tools",
    formatToolsBlock(activeTools),
  ].join("\n");
}
