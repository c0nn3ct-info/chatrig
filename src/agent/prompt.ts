import { execFileSync } from "node:child_process";
import os from "node:os";
import type { AgentPermissionMode } from "../config.js";
import { builtinToolSpecs, type ToolSpec } from "./tools.js";
import { formatInstructionFiles, loadInstructionFiles } from "./instructions.js";
import { formatSkillsIndex, loadSkills } from "./extensions.js";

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
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  return `<local_tools>\n${specs.map((s) => JSON.stringify(s)).join("\n")}\n</local_tools>`;
}

/** What a sub-agent's system section contains; the lead agent chooses each part. */
export interface PreambleOptions {
  /** AGENTS.md / QWEN.md instruction files (default true). */
  instructions?: boolean;
  /** Index of custom skills (default true). */
  skills?: boolean;
  /** Only these tools are listed (default: every tool of the mode). */
  allowedTools?: ReadonlySet<string>;
  /** Extra instructions placed in the system section. */
  system?: string;
}

/** Tools the model may call in a permission mode, before any allowlist. */
export function toolsForMode(
  mode: AgentPermissionMode,
  externalTools: ToolSpec[] = [],
  excludedTools: ReadonlySet<string> = new Set(),
): ToolSpec[] {
  const builtin = builtinToolSpecs().filter((t) => !excludedTools.has(t.name));
  return mode === "plan"
    ? builtin.filter((t) => t.kind === "read" || t.kind === "search" || t.kind === "think" || t.kind === "fetch")
    : [...builtin, ...externalTools];
}

export function buildAgentSystemPreamble(
  cwd: string,
  mode: AgentPermissionMode,
  externalTools: ToolSpec[] = [],
  excludedTools: ReadonlySet<string> = new Set(),
  options: PreambleOptions = {},
): string {
  const allowed = options.allowedTools;
  const activeTools = toolsForMode(mode, externalTools, excludedTools).filter((t) => !allowed || allowed.has(t.name));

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
      : "Local tools are governed by the user's permission mode. Inspect existing files before editing and verify edits with relevant tests or build commands.";

  return [
    "# System Instructions (Coding Agent Harness)",
    "You are an expert autonomous software engineering agent operating inside a local workspace.",
    `Environment: ${envLine}`,
    modeNote,
    "",
    "Rules:",
    "- Base every claim strictly on observed file contents and tool outputs; never invent file paths, symbol names, or command results.",
    "- The client harness executes tools listed in <local_tools>. Request them using <local_tool_call> blocks. Use qwen_web, gemini_web, chatgpt_web or claude_web for a web chat's dedicated mode during a coding turn, when that tool is available.",
    "- The chat app's own built-in tools (its code interpreter, python, functions.*, canvas) cannot reach these tools or the workspace: call the tools listed below only by writing <local_tool_call> blocks in your reply.",
    "- When you need to inspect files, edit code, search, or run commands, emit ONE OR MORE `<local_tool_call>` blocks using raw XML tags (do NOT wrap them in markdown code fences) and stop immediately to wait for `<local_tool_response>`:",
    "<local_tool_call>",
    '{"name": "tool_name", "arguments": {"param": "value"}}',
    "</local_tool_call>",
    "- Keep your final response concise and accurate.",
    "",
    ...(options.system?.trim() ? ["# Instructions from the lead agent", options.system.trim(), ""] : []),
    ...(() => {
      if (options.instructions === false) return [];
      const instructions = formatInstructionFiles(loadInstructionFiles(cwd));
      return instructions ? [instructions, ""] : [];
    })(),
    ...(() => {
      if (options.skills === false) return [];
      const skills = formatSkillsIndex(loadSkills(cwd));
      return skills ? [skills, ""] : [];
    })(),
    "# Available Local Tools",
    formatToolsBlock(activeTools),
  ].join("\n");
}

export function buildToolFollowUpMessage(
  userPrompt: string,
  latestResponses: string[],
  previousTools: string[],
): string {
  const sections = [
    latestResponses.join("\n\n"),
    `# Original user request\n${userPrompt}`,
  ];
  if (previousTools.length > 0) {
    sections.push(`# Recent earlier tool calls in this turn\n${previousTools.slice(-12).join("\n")}`);
  }
  sections.push(
    "Continue the original request using the tool results from this turn. Reuse successful results unless you need fresh output. " +
      "If you still need a tool, emit raw <local_tool_call> blocks instead of native function calls. Otherwise give the final answer.",
  );
  return sections.join("\n\n");
}
