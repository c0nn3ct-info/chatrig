import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentProvider, getDefaultModelId, defaultModelFor, serviceName, type HarnessProvider } from "../config.js";
import { isQwenLimitReached, isQwenOverloaded, isReplyFailed } from "../errors.js";
import { executeGeminiAccountTool, GEMINI_ACCOUNT_TOOL_SPECS } from "./gemini-account-tools.js";
import { CHATGPT_ACCOUNT_TOOL_SPECS, executeChatGptAccountTool, isChatGptAccountReadCall } from "./chatgpt-account-tools.js";
import {
  CLAUDE_ACCOUNT_TOOL_SPECS,
  executeClaudeAccountTool,
  isClaudeAccountReadCall,
  saveClaudeChatFiles,
} from "./claude-account-tools.js";
import { ClaudeBackend } from "../claude/backend.js";
import {
  asCompletionFile,
  DEFAULT_IMAGE_MODEL,
  IMAGE_MODELS,
  resolveImageSize,
  type QwenBackend,
  type QwenCompletionFile,
} from "../qwen/protocol.js";
import { parseVideoModel, parseWebMode, VIDEO_MODELS, WEB_MODES } from "../qwen/web-modes.js";
import { computeEdit } from "./file-changes.js";
import { PermissionRules } from "./permissions.js";
import { webFetchTool } from "./web-fetch.js";
import { JobStore } from "./jobs.js";
import { shellInvocation, type SandboxMode } from "./sandbox.js";
import { afterExit, killGroup } from "./processes.js";
import { readSkill } from "./extensions.js";
import {
  describeQwenAccountCall,
  executeQwenAccountTool,
  isQwenAccountTool,
  QWEN_ACCOUNT_TOOL_SPECS,
  readLocalFile,
} from "./qwen-account-tools.js";

export type ToolKind = "read" | "edit" | "search" | "execute" | "think" | "fetch";

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ToolLocation {
  path: string;
  line?: number;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  locations?: ToolLocation[];
  /** Files shown to the model with the next message (e.g. images opened by read_file). */
  attachments?: QwenCompletionFile[];
}

export interface ToolExecutionContext {
  backend?: QwenBackend;
  /** The backend of a service, for a tool of another service than the session's (gemini_web from a Qwen Web chat). */
  backendFor?: (service: HarnessProvider) => QwenBackend | undefined;
  model?: string;
  imageModel?: string;
  chatId?: string;
  parentId?: string | null;
  /** Qwen project that new chats of this session are created in. */
  projectId?: string;
  /** OS sandbox for shell commands. */
  sandbox?: SandboxMode;
  /** Where background job state lives. */
  jobsDir?: string;
  /** Identifies the session's test browser tab. */
  browserKey?: string;
  /** Called for every web chat a tool creates, so the session can delete it later. */
  onChatCreated?: (chatId: string) => void;
  onWebTurn?: (responseId: string | null) => void;
  onPlan?: (entries: PlanEntry[]) => void;
}

export interface ToolSpec {
  name: string;
  kind: ToolKind;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ExternalTool extends ToolSpec {
  title: string;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecutionResult>;
}

export const BUILTIN_TOOL_SPECS: ToolSpec[] = [
  {
    name: "read_file",
    kind: "read",
    description:
      "Read lines from a text file with 1-based line numbers (at most 500 lines or 40 KB per call). " +
      "Also opens images (png, jpg, webp, gif, bmp) and documents (pdf, docx, xlsx, pptx): the file is attached to your next message so you can see it directly. " +
      "Use read_file, not generate_image, to look at an existing image.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to cwd or absolute)." },
        start_line: { type: "integer", description: "1-based inclusive start line." },
        end_line: { type: "integer", description: "1-based inclusive end line." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    kind: "edit",
    description: "Create or overwrite a file with the given UTF-8 content, creating parent dirs if needed.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to cwd or absolute)." },
        content: { type: "string", description: "Full UTF-8 file contents to write." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    kind: "edit",
    description:
      "Replace exact text in an existing file. Fails if old_string is not found or matches multiple times unless replace_all is true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to cwd or absolute)." },
        old_string: { type: "string", description: "Exact text to replace." },
        new_string: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace every occurrence if true." },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "list_dir",
    kind: "read",
    description: "List directory entries in a compact tree (skipping .git, node_modules, .venv, dist).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to workspace cwd)." },
        depth: { type: "integer", description: "Max recursion depth (default 2, max 5)." },
      },
    },
  },
  {
    name: "glob",
    kind: "search",
    description: "Find file paths matching a glob pattern (max 200 matches).",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern like **/*.ts or *.json." },
        path: { type: "string", description: "Base directory (defaults to workspace cwd)." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "grep",
    kind: "search",
    description: "Search file contents by regex pattern (max 100 matches per file, 30 KB total). Secret files (.env, keys) and paths denied to read_file are not searched.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression pattern to search for." },
        path: { type: "string", description: "Directory or file to search (defaults to cwd)." },
        include: { type: "string", description: "Optional file glob filter (e.g. *.ts)." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "bash",
    kind: "execute",
    description:
      "Execute a shell command in zsh inside cwd. Set background: true for servers, watchers and long builds; " +
      "it returns a job id at once, then read output with bash_output and stop it with bash_kill.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command line to run." },
        background: { type: "boolean", description: "Run without waiting; output is kept for bash_output." },
        timeout_ms: {
          type: "integer",
          description: "Timeout in milliseconds (default 60000, max 300000).",
        },
        cwd: { type: "string", description: "Optional working directory (defaults to workspace cwd)." },
      },
      required: ["command"],
    },
  },
  {
    name: "agent",
    kind: "think",
    description:
      "Delegate self-contained sub-tasks to sub-agents. Each runs in its own web chat, on the service of its model (Qwen Web, Gemini Web, ChatGPT or Claude), and returns only its final report, " +
      "which keeps this conversation short. Several tasks run in parallel (up to 3 at a time). " +
      "You decide exactly what each sub-agent sees: it gets the tool-call protocol, the tools it may call and the context you pass, nothing else. " +
      "By default that is only the task text: no AGENTS.md, no skills, none of this conversation. " +
      "A task is a string (the whole message) or an object: prompt; files to inline verbatim ('path' or 'path:10-80'); " +
      "conversation: none, summary (digest of this conversation), recent (last recent_entries messages), full (whole transcript as text) " +
      "or fork (continues in a copy of this web chat and sees everything, including tool results); instructions and skills (true to include them); " +
      "tools (allowlist of tool names); system (extra instructions for its system section); access, model, thinking. " +
      "access read_only allows inspection only; full lets it edit files and run commands under the same approval rules. " +
      "dry_run: true returns the exact first message of each sub-agent without running them.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  prompt: { type: "string" },
                  files: { type: "array", items: { type: "string" }, description: "Workspace files inlined verbatim: 'path' or 'path:start-end'." },
                  conversation: { enum: ["none", "summary", "recent", "full", "fork"], description: "Default none." },
                  recent_entries: { type: "integer", minimum: 1, description: "Messages for conversation recent (default 6)." },
                  instructions: { type: "boolean", description: "Include the project's AGENTS.md / QWEN.md instructions (default false)." },
                  skills: { type: "boolean", description: "Include the skills index (default false)." },
                  tools: { type: "array", items: { type: "string" }, description: "Only these tools (default: all tools of the access level)." },
                  system: { type: "string", description: "Extra instructions placed in the sub-agent's system section." },
                  access: { enum: ["read_only", "full"] },
                  model: { type: "string" },
                  thinking: { enum: ["enabled", "auto", "disabled"] },
                },
                required: ["prompt"],
              },
            ],
          },
        },
        access: { enum: ["read_only", "full"], description: "Default for tasks; read_only if omitted." },
        model: { type: "string", description: "Default model for the sub-agents, of any signed-in service: e.g. qwen3.7-plus, gemini-4-hydrogen, gpt-6.2 or claude-sonnet-5-5 (the current model if omitted). Pick the service that suits the task and remaining limits." },
        thinking: { enum: ["enabled", "auto", "disabled"], description: "Default thinking setting for the sub-agents." },
        dry_run: { type: "boolean", description: "Return the exact first message of each sub-agent instead of running them." },
      },
      required: ["tasks"],
    },
  },
  {
    name: "bash_output",
    kind: "read",
    description: "Read new output and the status of a background job started with bash background: true. Without id, list jobs.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        tail_lines: { type: "integer", minimum: 1, description: "Return the last N lines instead of output since the previous read." },
      },
    },
  },
  {
    name: "bash_kill",
    kind: "execute",
    description: "Stop a background job started with bash background: true.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "update_plan",
    kind: "think",
    description: "Show or update a short task plan in the client. Does not modify files.",
    parameters: {
      type: "object",
      properties: {
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              status: { enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["entries"],
    },
  },
  {
    name: "qwen_web",
    kind: "execute",
    description:
      "Run a built-in Qwen Web mode inside this chat. Use search, deep research, artifacts, web development, slides, learning, travel, the Qwen Web agent, podcast or video generation. Use chat with images for visual analysis. The web agent runs remotely. For local workspace actions use the local tools.",
    parameters: {
      type: "object",
      properties: {
        mode: { enum: Object.keys(WEB_MODES) },
        prompt: { type: "string" },
        images: { type: "array", items: { type: "string" }, description: "Local input image paths to upload to Qwen Web." },
        advanced_research: { type: "boolean", description: "Use advanced Deep Research if the account allows it." },
        video_model: { enum: Object.keys(VIDEO_MODELS) },
        video_ratio: { enum: ["16:9", "9:16", "1:1", "3:4", "4:3"] },
        video_seconds: { type: "integer", minimum: 3, maximum: 15 },
      },
      required: ["mode", "prompt"],
    },
  },
  {
    name: "generate_image",
    kind: "execute",
    description:
      "Create a NEW image or an edited copy with a web chat's image generation (never use it just to view an image; use read_file), then download it to a local file. service picks who draws it: qwen (Qwen Web image models, chosen with model), gemini (Gemini's image generation) or chatgpt (ChatGPT's image generation); by default the service this conversation runs on, in its current chat. Another service draws in a chat of its own. Use for pictures, illustrations, diagrams, mockups, and for editing existing images (pass them via images). Returns local file paths and source URLs. Takes up to a few minutes.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Detailed image description or edit instruction (any language)." },
        service: { enum: ["qwen", "gemini", "chatgpt"], description: "Which web chat draws it (default: the one this conversation runs on)." },
        size: {
          type: "string",
          description:
            "Aspect ratio: 1:1, 3:4, 4:3, 16:9, 9:16; auto (qwen-image-3.0-pro only); origin keeps input image size when editing. Defaults to the model's web default.",
        },
        model: {
          type: "string",
          description: `Qwen Web image model id: ${IMAGE_MODELS.map((m) => m.id).join(", ")} (default ${DEFAULT_IMAGE_MODEL}). Gemini and ChatGPT pick their own.`,
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Input images to edit: local file paths or http(s) URLs. They are uploaded to the web chat and attached to the turn.",
        },
        path: {
          type: "string",
          description:
            "Local directory or .png file path to save into (defaults to qwen-images/, gemini-images/ or chatgpt-images/ inside cwd).",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "ask_qwen",
    kind: "execute",
    description:
      "Call another Qwen Web model instance in a fresh separate chat (agent self-call) and get its text answer. Use for a second opinion, translation, summarization, or any sub-task that does not need local tools. The sub-chat has no access to your workspace.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Full question or task for the other Qwen instance." },
        prompts: {
          type: "array",
          items: { type: "string" },
          maxItems: 8,
          description: "Several independent questions; each runs in its own sub-chat, up to 3 at a time. Use instead of repeated ask_qwen calls.",
        },
        model: { type: "string", description: "Qwen chat model id (defaults to the current session model)." },
        thinking: {
          type: "string",
          description: "Thinking mode for the sub-call: enabled | auto | disabled (default auto).",
        },
        project_id: {
          type: "string",
          description:
            "Run the sub-chat inside this Qwen project so it uses the project's instruction and files (\"current\" = session project).",
        },
      },
      required: [],
    },
  },
  {
    name: "skill",
    kind: "read",
    description: "Load the instructions of a skill listed under # Skills, with its supporting files.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "browser",
    kind: "execute",
    description:
      "Drive a test browser tab (Chrome, separate from the web chat tabs) to check a web app, e.g. a local dev server. " +
      "Actions: open {url}, snapshot (numbered interactive elements, page text, console errors), click {ref|selector|target_text}, " +
      "type {ref|selector, text, submit}, press {key}, wait_for {target_text|ms}, back, screenshot {full_page} (attached so you can see it), close. " +
      "Every action returns a fresh snapshot; refs change after each snapshot.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["open", "snapshot", "click", "type", "press", "wait_for", "back", "screenshot", "close"] },
        url: { type: "string" },
        ref: { type: "integer" },
        selector: { type: "string" },
        target_text: { type: "string" },
        text: { type: "string" },
        submit: { type: "boolean" },
        key: { type: "string" },
        ms: { type: "integer" },
        full_page: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "web_fetch",
    kind: "fetch",
    description:
      "Read a web page or text/JSON URL as plain text (http/https, including localhost). Pages that need JavaScript are rendered in a separate Chrome tab " +
      "that uses the user's browser profile. Long pages are paginated with offset. Use qwen_web search to find pages; use this to read a known URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        render: { enum: ["auto", "http", "browser"], description: "auto (default) falls back to the browser for script-rendered pages." },
        offset: { type: "integer", minimum: 0 },
        max_chars: { type: "integer", minimum: 1000, maximum: 100000 },
      },
      required: ["url"],
    },
  },
  ...QWEN_ACCOUNT_TOOL_SPECS,
];

const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "dist"]);
const MAX_READ_BYTES = 40 * 1024;
const MAX_READ_LINES = 500;
const MAX_GREP_BYTES = 30 * 1024;
const MAX_BASH_BYTES = 40 * 1024;

/** Qwen Web tools that a Gemini session replaces with its own. */
const QWEN_ONLY_TOOLS = new Set(["qwen_web", "ask_qwen", "qwen_projects", "qwen_chats", "qwen_account"]);

/** Tools of the Gemini web app that gemini_web can switch on. */
export const GEMINI_WEB_TOOLS = ["search", "deep_research", "canvas", "video", "music", "learning", "task"] as const;

const GEMINI_TOOL_SPECS: ToolSpec[] = [
  {
    name: "gemini_web",
    kind: "execute",
    description:
      "Run a Gemini web app tool inside this chat: search (Google Search grounding), deep_research (multi-step web research report, takes minutes), canvas (a document or code canvas), video (Veo video generation), music (music generation), learning (Guided Learning), task (Gemini's own agent for multi-step tasks on the web and the account's apps; needs a one-time consent in the web app). A task can stop to ask for permission or input; the result then lists its question and options, and you answer with tool \"task\", the task's chat and answer (prefer one-time permissions such as \"Allow once\" unless the user asked for more). Generated media are downloaded to local files. For local workspace actions use the local tools.",
    parameters: {
      type: "object",
      properties: {
        tool: { enum: [...GEMINI_WEB_TOOLS] },
        prompt: { type: "string" },
        images: { type: "array", items: { type: "string" }, description: "Local input image paths to attach." },
        path: { type: "string", description: "Local directory for generated media (defaults to gemini-media/ inside cwd)." },
        chat: { type: "string", description: "task only: the chat of a waiting task, to answer it." },
        answer: { type: "string", description: "task only: the answer to a waiting task's question: one of its options or text." },
      },
      required: ["tool"],
    },
  },
  {
    name: "ask_gemini",
    kind: "execute",
    description:
      "Ask another Gemini instance in a fresh separate chat and get its text answer. Use for a second opinion, translation, summarization, or any sub-task that does not need local tools. The sub-chat has no access to your workspace.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Full question or task for the other Gemini instance." },
        prompts: {
          type: "array",
          items: { type: "string" },
          maxItems: 8,
          description: "Several independent questions; each runs in its own sub-chat. Use instead of repeated ask_gemini calls.",
        },
        model: { type: "string", description: "Gemini model id (defaults to the current session model)." },
        thinking: { type: "string", description: "enabled (High) | auto (account setting) | disabled (Low); default auto." },
      },
      required: [],
    },
  },
];

/** Tools of the ChatGPT web app that chatgpt_web can switch on. */
export const CHATGPT_WEB_TOOL_NAMES = ["search", "deep_research", "study", "work", "documents", "spreadsheets", "presentations", "pdf"] as const;

const CHATGPT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "chatgpt_web",
    kind: "execute",
    description:
      "Run a ChatGPT web app tool: search (web search with sources), deep_research (a multi-step web research report with sources; takes minutes, up to an hour; ChatGPT may first ask what to focus on: answer with the same tool, its chat and your answer as prompt), study (step-by-step tutoring), " +
      "work (ChatGPT's Work agent in a chat of its own: multi-step jobs on the web and in the account's apps; when it asks something back, answer with tool work, its chat and your answer as prompt; for scheduled tasks use chatgpt_scheduled), " +
        "documents, spreadsheets, presentations and pdf (ChatGPT's apps that create and edit .docx, .xlsx, .pptx and PDF files; pass a file to edit in files). " +
      "Files ChatGPT makes in its own sandbox and links in the reply are downloaded. From a conversation on another service the tool runs in a ChatGPT chat of its own. For local workspace actions use the local tools.",
    parameters: {
      type: "object",
      properties: {
        tool: { enum: [...CHATGPT_WEB_TOOL_NAMES] },
        prompt: { type: "string" },
        images: { type: "array", items: { type: "string" }, description: "Local images (or image links) to attach." },
        files: { type: "array", items: { type: "string" }, description: "Local files of any type to attach (documents, spreadsheets, PDFs, data)." },
        chat: { type: "string", description: "Continue in this ChatGPT chat (id or link), e.g. to answer deep research's questions." },
        path: { type: "string", description: "Local directory for files ChatGPT returns (defaults to chatgpt-files/ inside cwd)." },
      },
      required: ["tool", "prompt"],
    },
  },
  {
    name: "ask_chatgpt",
    kind: "execute",
    description:
      "Ask another ChatGPT instance in a fresh temporary chat and get its text answer. Use for a second opinion, translation, summarization, or any sub-task that does not need local tools. The sub-chat has no access to your workspace.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Full question or task for the other ChatGPT instance." },
        prompts: {
          type: "array",
          items: { type: "string" },
          maxItems: 8,
          description: "Several independent questions; each runs in its own sub-chat. Use instead of repeated ask_chatgpt calls.",
        },
        model: { type: "string", description: "ChatGPT model id, e.g. gpt-6.2 (defaults to the current session model on ChatGPT, else gpt-6.2)." },
        thinking: { type: "string", description: "enabled (High) | auto (Medium) | disabled (Instant); default auto." },
      },
      required: [],
    },
  },
];

/** Tools of the Claude web app that claude_web can run. */
export const CLAUDE_WEB_TOOL_NAMES = ["search", "research", "artifacts"] as const;

const CLAUDE_TOOL_SPECS: ToolSpec[] = [
  {
    name: "claude_web",
    kind: "execute",
    description:
      "Run a Claude web app mode: search (web search with cited sources), research (in-depth multi-source web research with citations), " +
      "artifacts (interactive HTML/React/SVG/Mermaid artifacts or document/spreadsheet/PDF generation in Claude's sandbox; generated files and artifacts are saved locally). " +
      "From a conversation on another service the tool runs in a Claude chat of its own. For local workspace actions use the local tools.",
    parameters: {
      type: "object",
      properties: {
        tool: { enum: [...CLAUDE_WEB_TOOL_NAMES] },
        prompt: { type: "string" },
        images: { type: "array", items: { type: "string" }, description: "Local images or files to attach." },
        chat: { type: "string", description: "Continue in this Claude chat (cl_... id or claude.ai/chat/... link)." },
        path: { type: "string", description: "Local directory for generated files and artifacts (defaults to claude-files/ inside cwd)." },
      },
      required: ["tool", "prompt"],
    },
  },
  {
    name: "ask_claude",
    kind: "execute",
    description:
      "Ask another Claude instance in a fresh temporary incognito chat and get its text answer. Use for a second opinion, code review, translation, summarization, or any sub-task that does not need local tools. The sub-chat has no access to your workspace.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Full question or task for the other Claude instance." },
        prompts: {
          type: "array",
          items: { type: "string" },
          maxItems: 8,
          description: "Several independent questions; each runs in its own sub-chat. Use instead of repeated ask_claude calls.",
        },
        model: { type: "string", description: "Claude model id, e.g. claude-sonnet-5-5 or claude-opus-5-5 (defaults to the current session model on Claude, else claude-sonnet-5-5)." },
        thinking: { type: "string", description: "enabled (High) | auto (Medium) | disabled (Low); default auto." },
      },
      required: [],
    },
  },
];

/** The name of the web chat service a backend drives. */
function serviceLabel(backend?: QwenBackend): string {
  return serviceName(backend?.provider ?? "qwen");
}

/** Tools that belong to one service: they always run there, whichever service the conversation is on. */
const GEMINI_ONLY_TOOLS = new Set(["gemini_web", "ask_gemini", ...GEMINI_ACCOUNT_TOOL_SPECS.map((t) => t.name)]);
const CHATGPT_ONLY_TOOLS = new Set(["chatgpt_web", "ask_chatgpt", ...CHATGPT_ACCOUNT_TOOL_SPECS.map((t) => t.name)]);
const CLAUDE_ONLY_TOOLS = new Set(["claude_web", "ask_claude", ...CLAUDE_ACCOUNT_TOOL_SPECS.map((t) => t.name)]);

/** The names of the tools that belong to a service. */
export function serviceTools(service: HarnessProvider): ReadonlySet<string> {
  return service === "gemini"
    ? GEMINI_ONLY_TOOLS
    : service === "chatgpt"
      ? CHATGPT_ONLY_TOOLS
      : service === "claude"
        ? CLAUDE_ONLY_TOOLS
        : QWEN_ONLY_TOOLS;
}

/** The service a call of a tool runs on: its own for a service's tools, the one asked for an image, else none. */
function toolService(name: string, args: Record<string, unknown>): HarnessProvider | undefined {
  if (QWEN_ONLY_TOOLS.has(name)) return "qwen";
  if (GEMINI_ONLY_TOOLS.has(name)) return "gemini";
  if (CHATGPT_ONLY_TOOLS.has(name)) return "chatgpt";
  if (CLAUDE_ONLY_TOOLS.has(name)) return "claude";
  if (name === "generate_image" && (args.service === "qwen" || args.service === "gemini" || args.service === "chatgpt")) return args.service;
  return undefined;
}

/**
 * The context for a tool of another service than the conversation's: that service's backend, no chat of its own
 * (the tool opens one), and its default model. The conversation's chat is not advanced.
 */
function contextOn(service: HarnessProvider, context: ToolExecutionContext | undefined): ToolExecutionContext | { error: string } {
  if (!context?.backend || (context.backend.provider ?? "qwen") === service) return context ?? {};
  const backend = context.backendFor?.(service);
  if (!backend) return { error: `${serviceName(service)} is not available: sign in with \`chatrig login ${service}\`.` };
  return {
    ...context,
    backend,
    model: defaultModelFor(service, (backend as { account?: string }).account),
    imageModel: service === "qwen" ? context.imageModel : undefined,
    chatId: undefined,
    parentId: null,
    projectId: undefined,
    onWebTurn: undefined,
  };
}

/** Every built-in tool: the local ones and each service's own. */
export function builtinToolSpecs(): ToolSpec[] {
  return ALL_TOOL_SPECS;
}

const ALL_TOOL_SPECS: ToolSpec[] = [
  ...BUILTIN_TOOL_SPECS,
  ...GEMINI_TOOL_SPECS,
  ...GEMINI_ACCOUNT_TOOL_SPECS,
  ...CHATGPT_TOOL_SPECS,
  ...CHATGPT_ACCOUNT_TOOL_SPECS,
  ...CLAUDE_TOOL_SPECS,
  ...CLAUDE_ACCOUNT_TOOL_SPECS,
];

export function getToolSpec(name: string): ToolSpec | undefined {
  return builtinToolSpecs().find((t) => t.name === name);
}

/** The web address of a chat on the backend's service. */
function chatLink(backend: QwenBackend, chatId: string): string {
  return backend.chatUrl?.(chatId) ?? `https://chat.qwen.ai/c/${chatId}`;
}

export function resolvePathInCwd(cwd: string, targetPath?: string): string {
  const raw = (targetPath ?? "").trim();
  if (!raw) return path.resolve(cwd);
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw);
}

export function isWorkspacePath(cwd: string, target: string): boolean {
  let ancestor = target;
  try {
    const root = fs.realpathSync(cwd);
    while (true) {
      try {
        const relative = path.relative(root, fs.realpathSync(ancestor));
        return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
        // A dangling symlink is different from a new file and may point outside.
        if (fs.lstatSync(ancestor, { throwIfNoEntry: false })) return false;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
      }
    }
  } catch {
    return false;
  }
}

/** A tool call's title, kind and files for the client; `service` is the conversation's, where uploads go. */
export function describeToolCall(name: string, args: Record<string, unknown>, cwd: string, service: HarnessProvider = "qwen"): {
  title: string;
  kind: ToolKind;
  locations?: ToolLocation[];
} {
  if (isQwenAccountTool(name)) return describeQwenAccountCall(name, args);
  if (name === "claude_chats" || name === "claude_projects" || name === "claude_account") {
    const action = typeof args.action === "string" ? args.action : "";
    return {
      title: `${name}${action ? ` (${action})` : ""}`,
      kind: isClaudeAccountReadCall(name, args) ? "read" : "execute",
    };
  }
  if (name === "chatgpt_chats" || name === "chatgpt_projects" || name === "chatgpt_scheduled" || name === "chatgpt_account" || name === "chatgpt_personalization") {
    const action = typeof args.action === "string" ? args.action : "";
    return { title: `${name}${action ? ` (${action})` : ""}`, kind: isChatGptAccountReadCall(name, args) ? "read" : "execute" };
  }
  const spec = getToolSpec(name);
  const kind: ToolKind = spec?.kind ?? "execute";

  const argPath = typeof args.path === "string" ? args.path : undefined;
  const resolved = argPath ? resolvePathInCwd(cwd, argPath) : undefined;
  const startLine = typeof args.start_line === "number" ? args.start_line : undefined;

  switch (name) {
    case "read_file":
      // Images and documents are uploaded to Qwen Web, which is not a local read.
      if (resolved && VIEWABLE_MIME_BY_EXT[path.extname(resolved).toLowerCase()]) {
        return {
          title: `Upload ${path.basename(resolved)} to ${serviceName(service)}`,
          kind: "execute",
          locations: [{ path: resolved }],
        };
      }
      return {
        title: `Read ${argPath ?? "file"}`,
        kind,
        locations: resolved ? [{ path: resolved, line: startLine }] : undefined,
      };
    case "write_file":
      return {
        title: `Write ${argPath ?? "file"}`,
        kind,
        locations: resolved ? [{ path: resolved }] : undefined,
      };
    case "edit_file":
      return {
        title: `Edit ${argPath ?? "file"}`,
        kind,
        locations: resolved ? [{ path: resolved }] : undefined,
      };
    case "list_dir":
      return {
        title: `List ${argPath ?? "."}`,
        kind,
        locations: resolved ? [{ path: resolved }] : undefined,
      };
    case "glob":
      return {
        title: `Find files (${String(args.pattern ?? "")})`,
        kind,
      };
    case "grep":
      return {
        title: `Search (${String(args.pattern ?? "")})`,
        kind,
      };
    case "agent": {
      const tasks = Array.isArray(args.tasks) ? args.tasks.length : 0;
      const head = Array.isArray(args.tasks) ? args.tasks[0] : undefined;
      const text = typeof head === "string" ? head : typeof (head as { prompt?: unknown })?.prompt === "string" ? (head as { prompt: string }).prompt : "";
      const first = text.replace(/\s+/g, " ").slice(0, 60);
      const verb = args.dry_run === true ? "Preview" : "Run";
      return { title: tasks > 1 ? `${verb} ${tasks} sub-agents` : `${args.dry_run === true ? "Preview sub-agent" : "Sub-agent"}: ${first}`, kind };
    }
    case "bash_output":
      return { title: typeof args.id === "string" ? `Read job ${args.id}` : "List background jobs", kind };
    case "bash_kill":
      return { title: `Stop job ${String(args.id ?? "")}`, kind };
    case "bash": {
      const cmd = String(args.command ?? "").replace(/\s+/g, " ").trim();
      const short = cmd.length > 64 ? `${cmd.slice(0, 61)}...` : cmd;
      return {
        title: short ? `Run: ${short}` : "Run shell command",
        kind,
      };
    }
    case "generate_image": {
      const prompt = String(args.prompt ?? "").replace(/\s+/g, " ").trim();
      const short = prompt.length > 60 ? `${prompt.slice(0, 57)}...` : prompt;
      return { title: short ? `Generate image: ${short}` : "Generate image", kind };
    }
    case "browser": {
      const detail = typeof args.url === "string" ? args.url : args.ref !== undefined ? `ref ${String(args.ref)}` : typeof args.target_text === "string" ? `"${args.target_text}"` : "";
      return { title: `Browser ${String(args.action ?? "snapshot")}${detail ? ` ${detail}` : ""}`.slice(0, 100), kind };
    }
    case "web_fetch": {
      const url = typeof args.url === "string" ? args.url : "";
      return { title: `Fetch ${url.length > 70 ? `${url.slice(0, 67)}...` : url}`, kind };
    }
    case "ask_qwen":
    case "ask_gemini":
    case "ask_chatgpt":
    case "ask_claude": {
      const prompt = String(args.prompt ?? "").replace(/\s+/g, " ").trim();
      const short = prompt.length > 48 ? `${prompt.slice(0, 45)}...` : prompt;
      const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "default";
      const project = typeof args.project_id === "string" && args.project_id.trim() ? ` in project ${args.project_id.trim()}` : "";
      const who = name === "ask_gemini" ? "Gemini" : name === "ask_chatgpt" ? "ChatGPT" : name === "ask_claude" ? "Claude" : "Qwen";
      return { title: `Ask ${who} (${model}${project}): ${short}`, kind };
    }
    default:
      return { title: name, kind };
  }
}

function formatByteCap(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const sliced = buf.subarray(0, maxBytes).toString("utf8");
  return `${sliced}\n... [truncated to ${maxBytes} bytes]`;
}

/** The end of a command's output stream, where failures and summaries are. */
function tailBytes(buf: Buffer, maxBytes: number, dropped = 0): string {
  if (buf.byteLength <= maxBytes && !dropped) return buf.toString("utf8");
  let start = Math.max(0, buf.byteLength - maxBytes);
  while (start < buf.byteLength && (buf[start] & 0xc0) === 0x80) start += 1;
  return `[${dropped + start} earlier bytes skipped]\n${buf.subarray(start).toString("utf8")}`;
}

/** Collects a stream but keeps only its last `max` bytes or so: a command can write more than memory holds. */
function keepTail(max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  let dropped = 0;
  return {
    push(chunk: Buffer) {
      chunks.push(chunk);
      size += chunk.byteLength;
      while (chunks.length > 1 && size - chunks[0].byteLength >= max) {
        const first = chunks.shift()!;
        size -= first.byteLength;
        dropped += first.byteLength;
      }
    },
    read: () => ({ data: Buffer.concat(chunks), dropped }),
  };
}

const VIEWABLE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const MAX_VIEW_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIEW_DOCUMENT_BYTES = 50 * 1024 * 1024;

/** Uploads an image or document so the model sees it with the next message. */
async function attachFileForViewing(
  absPath: string,
  mime: string,
  size: number,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const isImage = mime.startsWith("image/");
  const kind = isImage ? "image" : "document";
  if (size === 0 || size > (isImage ? MAX_VIEW_IMAGE_BYTES : MAX_VIEW_DOCUMENT_BYTES)) {
    return { ok: false, output: `Error: ${kind} must be between 1 byte and ${isImage ? 20 : 50} MB: ${absPath}` };
  }
  const backend = context?.backend;
  if (!backend?.uploadFile) {
    return { ok: false, output: `Error: viewing a ${kind} requires a web chat backend: ${absPath}` };
  }
  const uploaded = await backend.uploadFile({
    name: path.basename(absPath), mime, data: fs.readFileSync(absPath), signal,
  });
  return {
    ok: true,
    output: `Opened ${kind} ${absPath} (${size} bytes). It is attached to this message; inspect it directly.`,
    locations: [{ path: absPath }],
    attachments: [asCompletionFile(uploaded)],
  };
}

async function readFileTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const target = typeof args.path === "string" ? args.path : "";
  if (!target.trim()) {
    return { ok: false, output: "Error: 'path' is required." };
  }
  const absPath = resolvePathInCwd(cwd, target);
  if (!fs.existsSync(absPath)) {
    return { ok: false, output: `Error: file not found: ${absPath}` };
  }
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    return { ok: false, output: `Error: path is a directory, use list_dir: ${absPath}` };
  }
  // Reading a pipe or a device would never end.
  if (!stat.isFile()) {
    return { ok: false, output: `Error: not a regular file: ${absPath}` };
  }
  const viewMime = VIEWABLE_MIME_BY_EXT[path.extname(absPath).toLowerCase()];
  if (viewMime) {
    return await attachFileForViewing(absPath, viewMime, stat.size, signal, context);
  }

  const raw = fs.readFileSync(absPath);
  if (raw.subarray(0, 8192).includes(0)) {
    return {
      ok: false,
      output: `Error: ${absPath} is a binary file (${stat.size} bytes). read_file can show text, images and pdf/docx/xlsx/pptx documents.`,
    };
  }
  const text = raw.toString("utf8");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;

  const startLine = Math.max(1, typeof args.start_line === "number" ? Math.trunc(args.start_line) : 1);
  const requestedEnd =
    typeof args.end_line === "number"
      ? Math.trunc(args.end_line)
      : startLine + MAX_READ_LINES - 1;
  const endLine = Math.min(totalLines, Math.max(startLine, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1)));

  if (startLine > totalLines) {
    return {
      ok: true,
      output: `File ${absPath} has ${totalLines} lines (requested start_line=${startLine} is past EOF).`,
      locations: [{ path: absPath, line: totalLines }],
    };
  }

  const outLines: string[] = [];
  let bytes = 0;
  let actualEnd = startLine - 1;
  for (let ln = startLine; ln <= endLine; ln += 1) {
    let formatted = `${ln}: ${lines[ln - 1]}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (outLines.length > 0 && bytes + lineBytes > MAX_READ_BYTES) {
      break;
    }
    if (lineBytes > MAX_READ_BYTES) {
      const buf = Buffer.from(formatted, "utf8");
      let end = MAX_READ_BYTES;
      while ((buf[end] & 0xc0) === 0x80) end -= 1;
      formatted = `${buf.subarray(0, end).toString("utf8")}... [line truncated: ${Buffer.byteLength(lines[ln - 1], "utf8")} bytes in full]`;
    }
    outLines.push(formatted);
    bytes += lineBytes;
    actualEnd = ln;
  }

  const header = `File: ${absPath} (lines ${startLine}-${actualEnd} of ${totalLines})`;
  return {
    ok: true,
    output: `${header}\n${outLines.join("\n")}`,
    locations: [{ path: absPath, line: startLine }],
  };
}

function writeFileTool(cwd: string, args: Record<string, unknown>): ToolExecutionResult {
  const target = typeof args.path === "string" ? args.path : "";
  if (!target.trim()) {
    return { ok: false, output: "Error: 'path' is required." };
  }
  if (typeof args.content !== "string") {
    return { ok: false, output: "Error: 'content' must be a string." };
  }
  const absPath = resolvePathInCwd(cwd, target);
  if (fs.statSync(absPath, { throwIfNoEntry: false })?.isFIFO()) {
    return { ok: false, output: `Error: ${absPath} is a named pipe; writing to it would wait for a reader.` };
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, args.content, "utf8");
  const lines = args.content === "" ? 0 : args.content.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(args.content, "utf8");
  return {
    ok: true,
    output: `Wrote ${bytes} bytes (${lines} lines) to ${absPath}`,
    locations: [{ path: absPath, line: 1 }],
  };
}

function editFileTool(cwd: string, args: Record<string, unknown>): ToolExecutionResult {
  const target = typeof args.path === "string" ? args.path : "";
  if (!target.trim()) {
    return { ok: false, output: "Error: 'path' is required." };
  }
  if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
    return { ok: false, output: "Error: 'old_string' and 'new_string' must be strings." };
  }
  if (args.old_string.length === 0) {
    return { ok: false, output: "Error: 'old_string' must not be empty." };
  }
  const absPath = resolvePathInCwd(cwd, target);
  if (!fs.existsSync(absPath)) {
    return { ok: false, output: `Error: file not found: ${absPath}` };
  }
  if (!fs.statSync(absPath).isFile()) {
    return { ok: false, output: `Error: not a regular file: ${absPath}` };
  }

  const bytes = fs.readFileSync(absPath);
  // Writing it back as UTF-8 would replace every byte that is not, all over the file.
  if (!isUtf8(bytes)) {
    return {
      ok: false,
      output: `Error: ${absPath} is not valid UTF-8 (CP1251, Latin-1 or another encoding), so editing it would damage its text. Change it with a shell command that keeps the encoding.`,
    };
  }
  const content = bytes.toString("utf8");
  const replaceAll = args.replace_all === true;
  const edit = computeEdit(content, args.old_string, args.new_string, replaceAll);
  if (!edit.ok && edit.error === "not_found") {
    return {
      ok: false,
      output: `Error: 'old_string' not found in ${absPath}. Read the file to verify exact whitespace and content.`,
    };
  }
  if (!edit.ok) {
    return {
      ok: false,
      output: `Error: 'old_string' matched ${edit.count} times in ${absPath}. Provide more context or pass replace_all: true.`,
    };
  }
  const { updated, count, firstIndex: firstIdx } = edit;

  fs.writeFileSync(absPath, updated, "utf8");
  const line = content.slice(0, firstIdx).split(/\r?\n/).length;
  return {
    ok: true,
    output: `Updated ${absPath} (${replaceAll ? count : 1} replacement${count > 1 && replaceAll ? "s" : ""}, starting at line ${line}).`,
    locations: [{ path: absPath, line }],
  };
}

function listDirTool(cwd: string, args: Record<string, unknown>): ToolExecutionResult {
  const absPath = resolvePathInCwd(cwd, typeof args.path === "string" ? args.path : undefined);
  if (!fs.existsSync(absPath)) {
    return { ok: false, output: `Error: directory not found: ${absPath}` };
  }
  const stat = fs.statSync(absPath);
  if (!stat.isDirectory()) {
    return { ok: false, output: `Error: path is not a directory: ${absPath}` };
  }

  const maxDepth = Math.min(5, Math.max(1, typeof args.depth === "number" ? Math.trunc(args.depth) : 2));
  const lines: string[] = [absPath];
  const maxEntries = 300;

  function walk(dir: string, depth: number, prefix: string): void {
    if (lines.length >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (lines.length >= maxEntries) {
        lines.push(`${prefix}... (truncated at ${maxEntries} entries)`);
        return;
      }
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const suffix = entry.isDirectory() ? "/" : "";
      lines.push(`${prefix}${entry.name}${suffix}`);
      if (entry.isDirectory() && depth < maxDepth) {
        walk(path.join(dir, entry.name), depth + 1, `${prefix}  `);
      }
    }
  }

  walk(absPath, 1, "  ");
  return {
    ok: true,
    output: lines.join("\n"),
    locations: [{ path: absPath }],
  };
}

/** A glob as ripgrep reads it, for searching without it: "*.ts" matches a name in any folder, braces and classes work. */
function globToRegex(pattern: string): RegExp {
  let glob = pattern.replace(/^\.\//, "");
  const anywhere = !glob.includes("/");
  glob = glob.replace(/^\//, "");
  let out = "";
  let braces = 0;
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[" && glob.indexOf("]", i + 2) > 0) {
      const end = glob.indexOf("]", i + 2);
      const body = glob.slice(i + 1, end).replace(/\\/g, "\\\\");
      out += `[${body.startsWith("!") ? `^${body.slice(1)}` : body.replace(/^\^/, "\\^")}]`;
      i = end;
    } else if (ch === "{" && glob.indexOf("}", i) > 0) {
      braces += 1;
      out += "(?:";
    } else if (ch === "}" && braces) {
      braces -= 1;
      out += ")";
    } else if (ch === "," && braces) {
      out += "|";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return new RegExp(`^${anywhere ? "(?:.*/)?" : ""}${out}$`);
}

function runCommandSimple(
  cmd: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve(null);
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let resolved = false;

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d: Buffer) => stdoutChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d));
    child.on("error", () => {
      if (!resolved) {
        resolved = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(null);
      }
    });
    child.on("close", (code) => {
      if (!resolved) {
        resolved = true;
        signal?.removeEventListener("abort", onAbort);
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      }
    });
  });
}

function walkFilesSync(baseDir: string, limit = 5000, unreadable?: (target: string, err: Error) => void): string[] {
  const results: string[] = [];
  const stack = [baseDir];
  while (stack.length > 0 && results.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      unreadable?.(dir, err as Error);
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        results.push(path.relative(baseDir, path.join(dir, entry.name)).replaceAll(path.sep, "/"));
        if (results.length >= limit) break;
      }
    }
  }
  return results;
}

async function globTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (!pattern) {
    return { ok: false, output: "Error: 'pattern' is required." };
  }
  const baseDir = resolvePathInCwd(cwd, typeof args.path === "string" ? args.path : undefined);
  if (!fs.existsSync(baseDir)) {
    return { ok: false, output: `Error: path not found: ${baseDir}` };
  }

  // Later globs win in rg, so the exclusions come last: "*" would bring node_modules back otherwise.
  const rg = await runCommandSimple(
    "rg",
    ["--no-config", "--files", "--hidden", `--glob=${pattern}`, "--glob=!.git", "--glob=!node_modules"],
    baseDir,
    signal,
  );
  if (signal?.aborted) return { ok: false, output: "Search cancelled." };

  let files: string[];
  if (rg && (rg.code === 0 || rg.code === 1)) {
    files = rg.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } else {
    const regex = globToRegex(pattern);
    files = walkFilesSync(baseDir).filter((rel) => regex.test(rel));
  }

  files.sort();
  const capped = files.slice(0, 200);
  if (capped.length === 0) {
    return { ok: true, output: `No files matching '${pattern}' in ${baseDir}.` };
  }
  const suffix = files.length > 200 ? `\n... (${files.length - 200} more matches truncated)` : "";
  return {
    ok: true,
    output: capped.join("\n") + suffix,
  };
}

/** Files that hold credentials; their examples do not. */
const SECRET_FILE = /^(\.env(\..*)?|\.envrc|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|keystore|jks))$/i;
const EXAMPLE_FILE = /\.(example|sample|template|dist|defaults)$/i;

function isSecretFile(file: string): boolean {
  const name = path.basename(file);
  return SECRET_FILE.test(name) && !EXAMPLE_FILE.test(name);
}

async function grepTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const pattern = typeof args.pattern === "string" ? args.pattern : "";
  if (!pattern) {
    return { ok: false, output: "Error: 'pattern' is required." };
  }
  const targetDir = resolvePathInCwd(cwd, typeof args.path === "string" ? args.path : undefined);
  if (!fs.existsSync(targetDir)) {
    return { ok: false, output: `Error: path not found: ${targetDir}` };
  }

  // A search must not bring into the web chat what read_file is denied, nor secrets nobody asked for by name.
  const denied = new PermissionRules(cwd).deniedPaths(["read_file", "grep"]);
  const wholeFile = fs.statSync(targetDir).isFile();
  if (wholeFile && denied(targetDir)) return { ok: false, output: `Error: a permission rule denies reading ${targetDir}.` };
  const hidden = (file: string) => !wholeFile && (isSecretFile(file) || denied(file));
  /** rg's lines without those of hidden files; --null ends each path with a zero byte. */
  const shown = (stdout: string) => stdout.split("\n")
    .filter((line) => !hidden(line.slice(0, Math.max(0, line.indexOf("\0")))))
    .join("\n").replace(/\0/g, ":").trim();

  // Hidden files too (CI workflows, .env.example), as glob and the search without rg do.
  const rgArgs = ["--no-config", "-n", "--no-heading", "--null", "--hidden", "--color", "never", "--max-count", "100"];
  if (typeof args.include === "string" && args.include.trim()) {
    rgArgs.push(`--glob=${args.include.trim()}`);
  }
  rgArgs.push("--glob=!.git", "--glob=!node_modules");
  rgArgs.push("--", pattern, targetDir);

  const rg = await runCommandSimple("rg", rgArgs, cwd, signal);
  if (signal?.aborted) return { ok: false, output: "Search cancelled." };
  if (rg && (rg.code === 0 || rg.code === 1)) {
    const out = shown(rg.stdout);
    return {
      ok: true,
      output: out ? formatByteCap(out, MAX_GREP_BYTES) : `No matches for /${pattern}/ in ${targetDir}.`,
    };
  }
  if (rg && rg.code === 2 && rg.stderr) {
    // An unreadable file or folder makes rg exit 2 after it has searched all the rest.
    const warning = rg.stderr.trim();
    const out = shown(rg.stdout);
    if (out || warning.split("\n").every((line) => /\(os error \d+\)$/.test(line))) {
      const found = out ? formatByteCap(out, MAX_GREP_BYTES) : `No matches for /${pattern}/ in ${targetDir}.`;
      return { ok: true, output: `${found}\n\nWarning: some paths could not be searched:\n${formatByteCap(warning, 2000)}` };
    }
    return { ok: false, output: `Error: ${warning}` };
  }

  // Fallback JS regex search
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (err) {
    return { ok: false, output: `Invalid regex pattern: ${(err as Error).message}` };
  }

  const includeRegex =
    typeof args.include === "string" && args.include.trim()
      ? globToRegex(args.include.trim())
      : null;

  // Like rg, say which paths were not searched.
  const skipped: string[] = [];
  const note = (target: string, err: Error) => skipped.push(`${target}: ${(err as NodeJS.ErrnoException).code ?? err.message}`);
  const stat = fs.statSync(targetDir);
  const relFiles = stat.isFile()
    ? [path.basename(targetDir)]
    : walkFilesSync(targetDir, 5000, note);
  const baseForRead = stat.isFile() ? path.dirname(targetDir) : targetDir;
  const matches: string[] = [];

  for (const rel of relFiles) {
    if (includeRegex && !includeRegex.test(path.basename(rel)) && !includeRegex.test(rel)) {
      continue;
    }
    const full = path.join(baseForRead, rel);
    if (hidden(full)) continue;
    let content: string;
    try {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      content = fs.readFileSync(full, "utf8");
    } catch (err) {
      note(full, err as Error);
      continue;
    }
    if (content.includes("\0")) continue;
    const lines = content.split(/\r?\n/);
    let perFile = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (re.test(lines[i])) {
        matches.push(`${full}:${i + 1}:${lines[i]}`);
        perFile += 1;
        if (perFile >= 100) break;
      }
    }
    if (Buffer.byteLength(matches.join("\n"), "utf8") >= MAX_GREP_BYTES) break;
  }

  const found = matches.length ? formatByteCap(matches.join("\n"), MAX_GREP_BYTES) : `No matches for /${pattern}/ in ${targetDir}.`;
  const warning = skipped.length ? `\n\nWarning: some paths could not be searched:\n${formatByteCap(skipped.join("\n"), 2000)}` : "";
  return { ok: true, output: found + warning };
}

async function browserTool(
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const backend = context?.backend;
  if (!backend?.browserAction) return { ok: false, output: `The browser tool needs the ${serviceLabel(backend)} browser backend.` };
  try {
    const result = await backend.browserAction(context?.browserKey ?? "default", args, signal);
    let shot = "";
    let attachments: QwenCompletionFile[] | undefined;
    if (result.screenshot) {
      // Pages can show private data: a folder and files of this user alone.
      const dir = path.join(os.tmpdir(), `chatrig-screenshots-${process.getuid?.() ?? "user"}`);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      shot = path.join(dir, `shot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
      fs.writeFileSync(shot, result.screenshot, { mode: 0o600 });
      if (backend.uploadFile) {
        const uploaded = await backend.uploadFile({ name: path.basename(shot), mime: "image/png", data: result.screenshot, signal });
        attachments = [asCompletionFile(uploaded)];
      }
    }
    const header = [
      result.url ? `URL: ${result.url}` : "",
      result.title ? `Title: ${result.title}` : "",
      shot ? `Screenshot: ${shot}${attachments ? " (attached to this message)" : ""}` : "",
    ].filter(Boolean).join("\n");
    return {
      ok: true,
      output: `${header}${header ? "\n\n" : ""}${result.text}`.slice(0, 40_000),
      attachments,
      locations: shot ? [{ path: shot }] : undefined,
    };
  } catch (err) {
    return { ok: false, output: `browser ${String(args.action ?? "")} failed: ${(err as Error).message.split("\n")[0]}` };
  }
}

function startBackgroundJob(cwd: string, args: Record<string, unknown>, context?: ToolExecutionContext): ToolExecutionResult {
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command) return { ok: false, output: "Error: 'command' is required." };
  const runCwd = resolvePathInCwd(cwd, typeof args.cwd === "string" ? args.cwd : undefined);
  if (!fs.existsSync(runCwd)) return { ok: false, output: `Error: cwd not found: ${runCwd}` };
  try {
    const job = new JobStore(context?.jobsDir).start(command, runCwd, context?.sandbox, cwd);
    return { ok: true, output: `Started background job ${job.id} (pid ${job.pid}). Read its output with bash_output {"id": "${job.id}"}; stop it with bash_kill.` };
  } catch (err) {
    return { ok: false, output: `Could not start background job: ${(err as Error).message}` };
  }
}

function backgroundJobOutput(args: Record<string, unknown>, context?: ToolExecutionContext): ToolExecutionResult {
  const store = new JobStore(context?.jobsDir);
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id) {
    const jobs = store.list().slice(0, 20);
    if (jobs.length === 0) return { ok: true, output: "No background jobs." };
    return {
      ok: true,
      output: jobs.map((job) => {
        const status = store.status(job);
        const state = status.state === "exited" ? `exited ${status.exitCode}` : status.state;
        return `- ${job.id} [${state}] ${job.command.slice(0, 100)} (started ${job.startedAt})`;
      }).join("\n"),
    };
  }
  const job = store.get(id);
  if (!job) return { ok: false, output: `Unknown background job ${id}.` };
  const status = store.status(job);
  const tail = typeof args.tail_lines === "number" ? Math.trunc(args.tail_lines) : undefined;
  const output = store.output(job, tail);
  const state = status.state === "exited" ? `exited with code ${status.exitCode}` : status.state;
  return { ok: true, output: `Job ${id} is ${state}.\n${output ? `Output:\n${output}` : "No new output."}` };
}

function killBackgroundJob(args: Record<string, unknown>, context?: ToolExecutionContext): ToolExecutionResult {
  const store = new JobStore(context?.jobsDir);
  const job = store.get(typeof args.id === "string" ? args.id.trim() : "");
  if (!job) return { ok: false, output: "Unknown background job." };
  const running = store.status(job).state === "running";
  // A job whose shell has ended may have left programs running.
  if (store.kill(job)) return { ok: true, output: running ? `Stopped job ${job.id}.` : `Stopped what job ${job.id} left running.` };
  return running ? { ok: false, output: `Could not stop job ${job.id}.` } : { ok: true, output: `Job ${job.id} is not running.` };
}

function bashTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) {
    return Promise.resolve({ ok: false, output: "Error: 'command' is required." });
  }
  const runCwd = resolvePathInCwd(cwd, typeof args.cwd === "string" ? args.cwd : undefined);
  if (!fs.existsSync(runCwd)) {
    return Promise.resolve({ ok: false, output: `Error: cwd not found: ${runCwd}` });
  }

  const rawTimeout = typeof args.timeout_ms === "number" ? Math.trunc(args.timeout_ms) : 60_000;
  const timeoutMs = Math.min(300_000, Math.max(1000, rawTimeout));

  let invocation: { command: string; args: string[] };
  try {
    invocation = shellInvocation(command, cwd, context?.sandbox);
  } catch (err) {
    return Promise.resolve({ ok: false, output: (err as Error).message });
  }
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: runCwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutTail = keepTail(MAX_BASH_BYTES);
    const stderrTail = keepTail(MAX_BASH_BYTES);
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      setTimeout(() => killGroup(child, "SIGKILL"), 1500).unref();
    }, timeoutMs);
    child.on("exit", () => clearTimeout(timer));

    const onAbort = () => {
      aborted = true;
      killGroup(child, "SIGTERM");
      setTimeout(() => killGroup(child, "SIGKILL"), 1500).unref();
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (d: Buffer) => stdoutTail.push(d));
    child.stderr?.on("data", (d: Buffer) => stderrTail.push(d));

    const finish = (code: number | null, errMsg?: string, left?: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);

      const out = stdoutTail.read();
      const err = stderrTail.read();
      // Each stream has half the cap, and what one leaves unused goes to the other.
      const stdout = tailBytes(out.data, Math.max(MAX_BASH_BYTES / 2, MAX_BASH_BYTES - err.data.byteLength), out.dropped);
      const stderr = tailBytes(err.data, Math.max(MAX_BASH_BYTES / 2, MAX_BASH_BYTES - out.data.byteLength), err.dropped);
      const parts: string[] = [];
      if (errMsg) parts.push(`Spawn error: ${errMsg}`);
      if (timedOut) parts.push(`Command timed out after ${timeoutMs}ms.`);
      if (aborted) parts.push("Command cancelled.");
      parts.push(`Exit code: ${code ?? "null"}`);
      if (stdout) parts.push(`STDOUT:\n${stdout}`);
      if (stderr) parts.push(`STDERR:\n${stderr}`);
      if (left && !timedOut && !aborted) {
        parts.push("A program this command started is still running, and its later output is not captured. Use background: true for servers and watchers.");
      }

      resolve({
        ok: !errMsg && !timedOut && !aborted && code === 0,
        output: parts.join("\n\n"),
      });
    };

    child.on("error", (err) => finish(null, err.message));
    afterExit(child, (code, left) => finish(code, undefined, left));
  });
}

function combineWithTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

async function collectInputImages(
  cwd: string,
  raw: unknown,
  backend: QwenBackend,
  signal?: AbortSignal,
): Promise<QwenCompletionFile[]> {
  const entries = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : typeof raw === "string" && raw.trim()
      ? [raw]
      : [];
  if (entries.length === 0) return [];
  if (!backend.uploadFile || !backend.downloadImage) {
    throw new Error("This backend does not support file uploads required for input images.");
  }

  const files: QwenCompletionFile[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    const trimmed = entry.trim();
    let data: Buffer;
    let name: string;
    let mime: string;
    if (/^https?:\/\//i.test(trimmed)) {
      data = await backend.downloadImage(trimmed, signal);
      name = decodeURIComponent(new URL(trimmed).pathname.split("/").pop() || "input.png");
      if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) name += ".png";
      mime = IMAGE_MIME_BY_EXT[path.extname(name).toLowerCase()] ?? "image/png";
    } else {
      const absPath = resolvePathInCwd(cwd, trimmed);
      if (!fs.existsSync(absPath)) {
        throw new Error(`Input image not found: ${absPath}`);
      }
      data = fs.readFileSync(absPath);
      name = path.basename(absPath);
      mime = IMAGE_MIME_BY_EXT[path.extname(absPath).toLowerCase()] ?? "";
      if (!mime) {
        throw new Error(`Unsupported input image type (use png/jpg/webp/gif/bmp): ${absPath}`);
      }
    }
    const uploaded = await backend.uploadFile({ name, mime, data, signal });
    files.push({
      type: "image",
      name: uploaded.name,
      file_type: uploaded.fileType,
      showType: "image",
      file_class: "vision",
      status: "uploaded",
      url: uploaded.url,
      id: uploaded.id,
      size: uploaded.size,
    });
  }
  return files;
}

/** A reply that failed outright is not continued from: the conversation goes on from the one before, as in its own turns. */
function dropFailedReply(err: unknown, context: ToolExecutionContext | undefined): void {
  if (isQwenOverloaded(err) || isQwenLimitReached(err) || isReplyFailed(err)) context?.onWebTurn?.(context.parentId ?? null);
}

async function generateImageTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    return { ok: false, output: "Error: 'prompt' is required." };
  }
  let backend = context?.backend;
  if (!backend) {
    return { ok: false, output: "Error: generate_image requires a browser backend (run via the chatrig CLI/ACP)." };
  }
  if (backend.provider === "claude") {
    // Claude has no raster image generation: route to the first signed-in image-capable provider when available.
    const fallbackService = (["qwen", "gemini", "chatgpt"] as const).find((s) => Boolean(context?.backendFor?.(s)));
    if (!fallbackService) {
      return {
        ok: false,
        output:
          "Claude does not generate raster images directly. Pass service: \"qwen\", \"gemini\" or \"chatgpt\" after signing in (`chatrig login`), or use `claude_web` with tool \"artifacts\" for SVG/HTML visuals.",
      };
    }
    const routed = contextOn(fallbackService, context);
    if ("error" in routed) return { ok: false, output: routed.error };
    context = routed;
    backend = routed.backend!;
  }

  const imageModel =
    typeof args.model === "string" && args.model.trim() ? args.model.trim() : context?.imageModel ?? DEFAULT_IMAGE_MODEL;
  const chatModel = context?.model ?? defaultModelFor(backend.provider ?? "qwen");
  const combined = combineWithTimeout(signal, 300_000);

  try {
    const files = await collectInputImages(cwd, args.images, backend, combined);
    const requestedSize = typeof args.size === "string" && args.size.trim() ? args.size.trim() : undefined;
    // Gemini and ChatGPT take the aspect ratio as part of the prompt, and only when asked for.
    const imageSize = backend.provider === "gemini" || backend.provider === "chatgpt"
      ? requestedSize ?? ""
      : resolveImageSize(imageModel, requestedSize, files.length > 0);
    const chatType = files.length > 0 ? "image_edit" : "t2i";
    const reuseSessionChat = Boolean(context?.chatId);
    let chatId = context?.chatId;
    if (!chatId) chatId = await backend.createChat(chatModel, (backend.provider ?? "qwen") === "qwen" ? "t2i" : "t2t", context?.projectId, combined);
    let advancedResponseId: string | undefined;
    const res = await backend.streamTurn(
      {
        chatId,
        parentId: reuseSessionChat ? (context?.parentId ?? null) : null,
        model: chatModel,
        content: prompt,
        thinking: "disabled",
        autoSearch: true,
        chatType,
        imageModel,
        imageSize,
        files: files.length > 0 ? files : undefined,
      },
      {
        onResponseCreated: ({ chatId: created, responseId }) => {
          if (reuseSessionChat) {
            advancedResponseId = responseId;
            context?.onWebTurn?.(responseId);
          } else {
            // Noted at once: a reply that then fails leaves a chat to delete all the same.
            context?.onChatCreated?.(created);
          }
        },
      },
      combined,
    );

    if (reuseSessionChat && res.responseId && res.responseId !== advancedResponseId) {
      context?.onWebTurn?.(res.responseId);
    }
    // A chat of its own belongs to the session, under the id the service gave it.
    if (!reuseSessionChat) context?.onChatCreated?.(res.chatId || chatId);
    if (res.aborted || combined.aborted) {
      return { ok: false, output: "Image generation cancelled or timed out (300s)." };
    }
    const urls = res.images ?? [];
    if (urls.length === 0) {
      const said = res.answer ? ` Model replied: ${res.answer.slice(0, 500)}` : "";
      return { ok: false, output: `Image generation returned no images.${said}` };
    }

    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const looksLikeFile = /\.(png|jpe?g|webp)$/i.test(rawPath);
    const defaultDir = `${backend.provider ?? "qwen"}-images`;
    const targetDir = rawPath && !looksLikeFile ? resolvePathInCwd(cwd, rawPath) : path.join(cwd, defaultDir);
    const stamp = Date.now();
    const locations: ToolLocation[] = [];
    const lines: string[] = [
      backend.provider === "gemini" || backend.provider === "chatgpt"
        ? `${files.length > 0 ? "Edited" : "Generated"} ${urls.length} image(s) with ${backend.provider === "gemini" ? "Gemini" : "ChatGPT"}${files.length > 0 ? ` from ${files.length} input image(s)` : ""}.`
        : `${files.length > 0 ? "Edited" : "Generated"} ${urls.length} image(s) with ${imageModel} (size ${imageSize}${files.length > 0 ? `, ${files.length} input image(s)` : ""}).`,
      `Chat: ${chatLink(backend, res.chatId || chatId)}`,
    ];

    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      let savedPath: string | null = null;
      if (backend.downloadImage) {
        try {
          const buf = await backend.downloadImage(url, signal);
          const filePath = looksLikeFile
            ? resolvePathInCwd(cwd, i === 0 ? rawPath : rawPath.replace(/(\.[^.]+)$/, `-${i + 1}$1`))
            : path.join(targetDir, `img-${stamp}-${i + 1}${mediaExtension(buf) === ".bin" ? ".png" : mediaExtension(buf)}`);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, buf);
          savedPath = filePath;
          locations.push({ path: filePath });
        } catch {
          signal?.throwIfAborted();
          // keep URL-only result if download fails
        }
      }
      lines.push(savedPath ? `${i + 1}. ${savedPath} (source: ${url})` : `${i + 1}. ${url}`);
    }

    return { ok: true, output: lines.join("\n"), locations: locations.length > 0 ? locations : undefined };
  } catch (err) {
    if (context?.chatId) dropFailedReply(err, context);
    return { ok: false, output: `Image generation failed: ${(err as Error).message}` };
  }
}

async function askQwenTool(
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const prompts = [
    ...(typeof args.prompt === "string" && args.prompt.trim() ? [args.prompt.trim()] : []),
    ...(Array.isArray(args.prompts)
      ? args.prompts.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim())
      : []),
  ];
  if (prompts.length === 0) {
    return { ok: false, output: "Error: 'prompt' or 'prompts' is required." };
  }
  if (prompts.length > ASK_QWEN_MAX_PROMPTS) {
    return { ok: false, output: `Error: at most ${ASK_QWEN_MAX_PROMPTS} prompts per call.` };
  }
  const backend = context?.backend;
  if (!backend) {
    return { ok: false, output: "Error: ask_qwen requires a Qwen backend (run via the chatrig CLI/ACP)." };
  }

  const model =
    typeof args.model === "string" && args.model.trim() ? args.model.trim() : (context?.model ?? getDefaultModelId());
  const rawThinking = typeof args.thinking === "string" ? args.thinking.trim().toLowerCase() : "auto";
  const thinking =
    rawThinking === "enabled" || rawThinking === "disabled" || rawThinking === "auto"
      ? rawThinking
      : "auto";
  const rawProject = typeof args.project_id === "string" ? args.project_id.trim() : "";
  const projectId = rawProject === "current" ? context?.projectId : rawProject || undefined;
  if (rawProject === "current" && !projectId) {
    return { ok: false, output: "This session is not bound to a Qwen project. Pass an explicit project_id." };
  }
  const askOne = async (prompt: string): Promise<ToolExecutionResult> => {
    // Each question has its own time: the later ones of a long list wait for a free slot first.
    const combined = combineWithTimeout(signal, 180_000);
    if (signal?.aborted) return { ok: false, output: "The sub-chat was cancelled or timed out (180s)." };
    try {
      const chatId = await backend.createChat(model, "t2t", projectId, combined);
      // A one-off question goes into a temporary chat where the service has them (Gemini, ChatGPT, Claude):
      // it stays out of the history and needs no cleanup.
      const temporary = backend.provider === "gemini" || backend.provider === "chatgpt" || backend.provider === "claude";
      if (!temporary) context?.onChatCreated?.(chatId);
      const res = await backend.streamTurn(
        { chatId, parentId: null, model, content: prompt, thinking, autoSearch: false, temporary },
        {},
        combined,
      );
      // Some services name the chat only with its first reply.
      if (!temporary && res.chatId && res.chatId !== chatId) context?.onChatCreated?.(res.chatId);
      if (res.aborted || combined.aborted) {
        return { ok: false, output: "The sub-chat was cancelled or timed out (180s)." };
      }
      const answer = res.answer.trim() || "(empty response)";
      return { ok: true, output: `${answer}\n\n[sub-chat: ${chatLink(backend, res.chatId || chatId)}, model: ${model}]` };
    } catch (err) {
      return { ok: false, output: `${serviceLabel(backend)} sub-chat failed: ${(err as Error).message}` };
    }
  };
  if (prompts.length === 1) return askOne(prompts[0]);

  // Independent sub-chats run concurrently, a few at a time to stay within Qwen Web limits.
  const results: ToolExecutionResult[] = new Array(prompts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(ASK_QWEN_CONCURRENCY, prompts.length) }, async () => {
    while (next < prompts.length) {
      const index = next++;
      results[index] = await askOne(prompts[index]);
    }
  }));
  return {
    ok: results.some((r) => r.ok),
    output: results.map((r, i) => `## ${i + 1}. ${prompts[i].slice(0, 80)}\n${r.output}`).join("\n\n"),
  };
}

const ASK_QWEN_MAX_PROMPTS = 8;
const ASK_QWEN_CONCURRENCY = 3;

/** The file extension of downloaded media, from its first bytes. */
function mediaExtension(buf: Buffer): string {
  const head = buf.subarray(0, 12);
  if (head[0] === 0x89 && head.toString("latin1", 1, 4) === "PNG") return ".png";
  if (head[0] === 0xff && head[1] === 0xd8) return ".jpg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return ".webp";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WAVE") return ".wav";
  if (head.toString("latin1", 4, 8) === "ftyp") return ".mp4";
  if (head.toString("latin1", 0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return ".mp3";
  return ".bin";
}

/** gemini_web: one of the Gemini web app's tools for a turn of the current chat. */
async function geminiWebTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const tool = String(args.tool ?? "");
  if (!(GEMINI_WEB_TOOLS as readonly string[]).includes(tool)) {
    return { ok: false, output: `Error: tool must be one of ${GEMINI_WEB_TOOLS.join(", ")}.` };
  }
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  const answer = tool === "task" && typeof args.answer === "string" ? args.answer.trim() : "";
  const taskChat = typeof args.chat === "string" ? args.chat.trim().replace(/^https?:\/\/gemini\.google\.com\/app\//, "") : "";
  if (answer && !taskChat) return { ok: false, output: "Error: answering a task needs 'chat' (the task's chat id)." };
  if (!prompt && !answer) return { ok: false, output: "Error: 'prompt' is required." };
  const backend = context?.backend;
  if (!backend || backend.provider !== "gemini") {
    return { ok: false, output: "gemini_web needs Gemini Web: sign in with `chatrig login gemini`." };
  }
  const long = tool === "video" || tool === "music" || tool === "task";
  // From a conversation on Qwen Web the tool runs in a Gemini chat of its own.
  const ownChat = !context.chatId;
  const chatId = context.chatId ?? (await backend.createChat(context.model ?? defaultModelFor("gemini"), "t2t", undefined, signal));
  const combined = combineWithTimeout(signal, tool === "deep_research" ? 70 * 60_000 : long ? 30 * 60_000 : 300_000);
  try {
    const files = await collectInputImages(cwd, args.images, backend, combined);
    let advanced: string | undefined;
    const res = await backend.streamTurn({
      chatId,
      parentId: ownChat ? null : context.parentId ?? null,
      model: context.model ?? defaultModelFor("gemini"),
      content: answer || prompt,
      thinking: "auto",
      autoSearch: tool === "search",
      webTool: tool,
      ...(answer ? { taskAnswer: answer, taskChatId: taskChat } : {}),
      files: files.length ? files : undefined,
    }, {
      onResponseCreated: ({ chatId: created, responseId }) => {
        advanced = responseId;
        if (ownChat) context.onChatCreated?.(created);
        context.onWebTurn?.(responseId);
      },
    }, combined);
    if (res.responseId && res.responseId !== advanced) context.onWebTurn?.(res.responseId);
    // Tools such as video run in a chat of their own; it belongs to this session.
    if (ownChat || (res.chatId && res.chatId !== context.chatId)) context.onChatCreated?.(res.chatId || chatId);
    if (res.aborted || combined.aborted) {
      return { ok: false, output: `gemini_web ${tool} was cancelled or timed out.` };
    }
    const lines = [res.answer.trim() || "(no text in the reply)"];
    const locations: ToolLocation[] = [];
    // Originals (audio, video) when the reply has them, otherwise its images.
    const media = res.media?.length ? res.media : res.images ?? [];
    if (media.length && backend.downloadImage) {
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      const dir = rawPath ? resolvePathInCwd(cwd, rawPath) : path.join(cwd, "gemini-media");
      lines.push("", "Generated media:");
      for (const [i, url] of media.entries()) {
        try {
          const buf = await backend.downloadImage(url, signal);
          const ext = mediaExtension(buf);
          // Gemini also links its own project data next to the media; keep only media files.
          if (ext === ".bin") continue;
          const file = path.join(dir, `${tool}-${Date.now()}-${i + 1}${ext}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, buf);
          locations.push({ path: file });
          lines.push(`${i + 1}. ${file}`);
        } catch {
          signal?.throwIfAborted();
          lines.push(`${i + 1}. ${url} (download failed)`);
        }
      }
    }
    lines.push("", `[chat: ${chatLink(backend, res.chatId || chatId)}]`);
    return { ok: true, output: lines.join("\n"), locations: locations.length ? locations : undefined };
  } catch (err) {
    dropFailedReply(err, context);
    return { ok: false, output: `gemini_web ${tool} failed: ${(err as Error).message}` };
  }
}

/** chatgpt_web: one of the ChatGPT web app's tools for a turn of the current chat (or of a chat of its own). */
async function chatgptWebTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const tool = String(args.tool ?? "");
  if (!(CHATGPT_WEB_TOOL_NAMES as readonly string[]).includes(tool)) {
    return { ok: false, output: `Error: tool must be one of ${CHATGPT_WEB_TOOL_NAMES.join(", ")}.` };
  }
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) return { ok: false, output: "Error: 'prompt' is required." };
  const backend = context?.backend;
  if (!backend || backend.provider !== "chatgpt") {
    return { ok: false, output: "chatgpt_web needs ChatGPT: sign in with `chatrig login chatgpt`." };
  }
  const given = typeof args.chat === "string" ? args.chat.trim().replace(/^https?:\/\/chatgpt\.com\/(?:g\/[^/]+\/)?c\//, "") : "";
  const model = context.model ?? defaultModelFor("chatgpt");
  // A given chat (answering deep research's or Work's questions), else this conversation's chat, else one of its own.
  // Work always starts in a chat of its own: it is a mode of a new chat.
  const ownChat = !given && (!context.chatId || tool === "work");
  const chatId = given || (ownChat ? await backend.createChat(model, "t2t", context.projectId, signal) : context.chatId!);
  const long = tool !== "search" && tool !== "study";
  const combined = combineWithTimeout(signal, long ? 70 * 60_000 : 20 * 60_000);
  try {
    const files = await collectInputImages(cwd, args.images, backend, combined);
    if (Array.isArray(args.files) && args.files.length) {
      if (!backend.uploadFile) throw new Error("This backend cannot attach files.");
      for (const entry of args.files.filter((f): f is string => typeof f === "string" && f.trim() !== "")) {
        files.push(asCompletionFile(await backend.uploadFile({ ...readLocalFile(cwd, entry.trim()), signal: combined })));
      }
    }
    let advanced: string | undefined;
    const sameChat = !ownChat && (!given || given === context.chatId);
    const res = await backend.streamTurn({
      chatId,
      parentId: ownChat || !sameChat ? null : context.parentId ?? null,
      model,
      content: prompt,
      thinking: "auto",
      autoSearch: tool === "search",
      webTool: tool,
      files: files.length ? files : undefined,
    }, {
      onResponseCreated: ({ chatId: created, responseId }) => {
        advanced = responseId;
        if (ownChat) context.onChatCreated?.(created);
        if (sameChat) context.onWebTurn?.(responseId);
      },
    }, combined);
    if (sameChat && res.responseId && res.responseId !== advanced) context.onWebTurn?.(res.responseId);
    if (ownChat || (sameChat && res.chatId && res.chatId !== context.chatId)) context.onChatCreated?.(res.chatId || chatId);
    if (res.aborted || combined.aborted) return { ok: false, output: `chatgpt_web ${tool} was cancelled or timed out.` };
    let answer = res.answer.trim() || "(no text in the reply)";
    const locations: ToolLocation[] = [];
    const lines: string[] = [];
    const dir = typeof args.path === "string" && args.path.trim() ? resolvePathInCwd(cwd, args.path.trim()) : path.join(cwd, "chatgpt-files");
    // Files ChatGPT made (sandbox links in the reply) and images, saved locally.
    const download = (backend as { downloadReplyFile?: (chatId: string, messageId: string | undefined, link: string, signal?: AbortSignal) => Promise<{ name: string; data: Buffer }> }).downloadReplyFile;
    const links = [...new Set([...answer.matchAll(/\((sandbox:(?:[^()\n]|\([^()\n]*\))+)\)/g)].map((m) => m[1]))];
    if (download && links.length) {
      for (const link of links) {
        try {
          const file = await download.call(backend, res.chatId || chatId, res.responseId, link, signal);
          const target = path.join(dir, path.basename(file.name));
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(target, file.data);
          locations.push({ path: target });
          answer = answer.split(link).join(target);
        } catch (err) {
          signal?.throwIfAborted();
          lines.push(`Could not download ${link}: ${(err as Error).message}`);
        }
      }
    }
    if (res.images?.length && backend.downloadImage) {
      lines.push("Images:");
      for (const [i, url] of res.images.entries()) {
        try {
          const buf = await backend.downloadImage(url, signal);
          const file = path.join(dir, `${tool}-${Date.now()}-${i + 1}${mediaExtension(buf) === ".bin" ? ".png" : mediaExtension(buf)}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, buf);
          locations.push({ path: file });
          lines.push(`${i + 1}. ${file}`);
        } catch {
          signal?.throwIfAborted();
          lines.push(`${i + 1}. ${url} (download failed)`);
        }
      }
    }
    const output = [answer, ...(lines.length ? ["", ...lines] : []), "", `[chat: ${chatLink(backend, res.chatId || chatId)}]`].join("\n");
    return { ok: true, output, locations: locations.length ? locations : undefined };
  } catch (err) {
    dropFailedReply(err, context);
    return { ok: false, output: `chatgpt_web ${tool} failed: ${(err as Error).message}` };
  }
}

/** claude_web: one of the Claude web app's modes for a turn of the current chat (or a chat of its own). */
async function claudeWebTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const tool = String(args.tool ?? "");
  if (!(CLAUDE_WEB_TOOL_NAMES as readonly string[]).includes(tool)) {
    return { ok: false, output: `Error: tool must be one of ${CLAUDE_WEB_TOOL_NAMES.join(", ")}.` };
  }
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) return { ok: false, output: "Error: 'prompt' is required." };
  const backend = context?.backend;
  if (!backend || backend.provider !== "claude") {
    return { ok: false, output: "claude_web needs Claude: sign in with `chatrig login claude`." };
  }
  const given = typeof args.chat === "string" ? args.chat.trim() : "";
  const model = context.model ?? defaultModelFor("claude");
  const ownChat = !given && !context.chatId;
  const chatId = given || context.chatId || (await backend.createChat(model, "t2t", context.projectId, signal));
  const combined = combineWithTimeout(signal, tool === "research" ? 30 * 60_000 : 15 * 60_000);
  try {
    const files = await collectInputImages(cwd, args.images, backend, combined);
    let advanced: string | undefined;
    const sameChat = !given || given === context.chatId;
    const res = await backend.streamTurn(
      {
        chatId,
        parentId: ownChat || !sameChat ? null : context.parentId ?? null,
        model,
        content: prompt,
        thinking: tool === "research" ? "enabled" : "auto",
        autoSearch: tool === "search" || tool === "research",
        webTool: tool,
        files: files.length ? files : undefined,
      },
      {
        onResponseCreated: ({ chatId: created, responseId }) => {
          advanced = responseId;
          if (ownChat) context.onChatCreated?.(created);
          if (sameChat) context.onWebTurn?.(responseId);
        },
      },
      combined,
    );
    if (sameChat && res.responseId && res.responseId !== advanced) context.onWebTurn?.(res.responseId);
    const resolvedChatId = res.chatId || chatId;
    if (ownChat || (sameChat && resolvedChatId !== context.chatId)) context.onChatCreated?.(resolvedChatId);
    if (res.aborted || combined.aborted) return { ok: false, output: `claude_web ${tool} was cancelled or timed out.` };

    const answer = res.answer.trim() || "(no text in the reply)";
    const locations: ToolLocation[] = [];
    const lines: string[] = [];
    if (backend instanceof ClaudeBackend && resolvedChatId && !resolvedChatId.startsWith("claude-new_")) {
      const dir = typeof args.path === "string" && args.path.trim() ? resolvePathInCwd(cwd, args.path.trim()) : path.join(cwd, "claude-files");
      const outputs = await backend.chatOutputs(resolvedChatId, combined).catch(() => undefined);
      if (outputs && (outputs.wiggleFiles.length || outputs.artifacts.length)) {
        const { saved, failed } = await saveClaudeChatFiles(backend, resolvedChatId, dir, outputs, combined);
        if (saved.length) {
          lines.push("Saved files:", ...saved.map((f, i) => `${i + 1}. ${f}`));
          for (const f of saved) locations.push({ path: f });
        }
        if (failed.length) lines.push("Could not download:", ...failed);
      }
    }
    const output = [answer, ...(lines.length ? ["", ...lines] : []), "", `[chat: ${chatLink(backend, resolvedChatId)}]`].join("\n");
    return { ok: true, output, locations: locations.length ? locations : undefined };
  } catch (err) {
    dropFailedReply(err, context);
    return { ok: false, output: `claude_web ${tool} failed: ${(err as Error).message}` };
  }
}

async function runWebTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const mode = parseWebMode(String(args.mode ?? ""));
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) return { ok: false, output: "Error: 'prompt' is required." };
  const backend = context?.backend;
  if (!backend || (backend.provider ?? "qwen") !== "qwen") {
    return { ok: false, output: "qwen_web needs Qwen Web: sign in with `chatrig login qwen`." };
  }
  if (args.images !== undefined && (!Array.isArray(args.images) || args.images.some((image) =>
    typeof image !== "string" || /^https?:\/\//i.test(image.trim())
  ))) {
    return { ok: false, output: "qwen_web expects local file paths for image inputs." };
  }
  const videoModel = typeof args.video_model === "string" ? parseVideoModel(args.video_model) : undefined;
  const duration = typeof args.video_seconds === "number" ? args.video_seconds : undefined;
  if (duration !== undefined && (!Number.isInteger(duration) || duration < 3 || duration > 15)) {
    return { ok: false, output: "video_seconds must be an integer from 3 to 15." };
  }
  const videoRatio = typeof args.video_ratio === "string" ? args.video_ratio : undefined;
  if (videoRatio && !["16:9", "9:16", "1:1", "3:4", "4:3"].includes(videoRatio)) {
    return { ok: false, output: "Unsupported video aspect ratio." };
  }
  const files = await collectInputImages(cwd, args.images, backend, signal);
  // From a conversation on Gemini Web the mode runs in a Qwen chat of its own.
  const ownChat = !context.chatId;
  const model = context.model ?? defaultModelFor("qwen");
  const chatId = context.chatId ?? (await backend.createChat(model, WEB_MODES[mode].chatType, undefined, signal));
  if (ownChat) context.onChatCreated?.(chatId);
  const res = await backend.streamTurn({
    chatId,
    parentId: ownChat ? null : context.parentId ?? null,
    model,
    content: prompt,
    thinking: "auto",
    autoSearch: mode === "search" || mode.startsWith("deep_research"),
    webMode: mode,
    advancedResearch: args.advanced_research === true,
    videoModel,
    imageModel: context.imageModel,
    videoRatio,
    videoDuration: duration,
    files,
  }, { onResponseCreated: ({ responseId }) => context.onWebTurn?.(responseId) }, signal).catch((err: unknown) => {
    dropFailedReply(err, context);
    throw err;
  });
  if (res.responseId) context.onWebTurn?.(res.responseId);
  if (res.aborted || signal?.aborted) return { ok: false, output: "Qwen Web task cancelled." };
  const output = [res.answer, ...(res.images ?? [])].filter(Boolean).join("\n").slice(0, 40_000);
  const link = `Open result on Qwen Web: https://chat.qwen.ai/c/${res.chatId || chatId}`;
  return { ok: true, output: output ? `${output}\n\n${link}` : link };
}

function updatePlan(args: Record<string, unknown>, context?: ToolExecutionContext): ToolExecutionResult {
  const entries = args.entries;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 20 || !entries.every((entry) =>
    entry && typeof entry.content === "string" && entry.content.trim() &&
    ["pending", "in_progress", "completed"].includes(entry.status)
  )) {
    return { ok: false, output: "Provide 1 to 20 plan entries with content and a valid status." };
  }
  if (entries.filter((entry) => entry.status === "in_progress").length > 1) {
    return { ok: false, output: "Only one plan entry can be in progress." };
  }
  const plan: PlanEntry[] = entries.map(({ content, status }) => ({ content: content.trim().slice(0, 500), status }));
  context?.onPlan?.(plan);
  return { ok: true, output: plan.map(({ content, status }) => `[${status}] ${content}`).join("\n") };
}

export async function executeBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  // A tool of a service runs there, from a conversation on either service.
  const service = toolService(name, args);
  if (service) {
    const routed = contextOn(service, context);
    if ("error" in routed) return { ok: false, output: routed.error };
    context = routed;
  }
  if (context?.onChatCreated) {
    // A tool names its chat as soon as the reply starts and again when it ends: it is reported once.
    const report = context.onChatCreated;
    const reported = new Set<string>();
    context = { ...context, onChatCreated: (chatId) => { if (!reported.has(chatId)) { reported.add(chatId); report(chatId); } } };
  }
  try {
    switch (name) {
      case "read_file":
        return await readFileTool(cwd, args, signal, context);
      case "write_file":
        return writeFileTool(cwd, args);
      case "edit_file":
        return editFileTool(cwd, args);
      case "list_dir":
        return listDirTool(cwd, args);
      case "glob":
        return await globTool(cwd, args, signal);
      case "grep":
        return await grepTool(cwd, args, signal);
      case "bash":
        return args.background === true ? startBackgroundJob(cwd, args, context) : await bashTool(cwd, args, signal, context);
      case "bash_output":
        return backgroundJobOutput(args, context);
      case "bash_kill":
        return killBackgroundJob(args, context);
      case "update_plan":
        return updatePlan(args, context);
      case "qwen_web":
        return await runWebTool(cwd, args, signal, context);
      case "generate_image":
        return await generateImageTool(cwd, args, signal, context);
      case "ask_qwen":
      case "ask_gemini":
      case "ask_chatgpt":
      case "ask_claude":
        return await askQwenTool(args, signal, context);
      case "claude_web":
        return await claudeWebTool(cwd, args, signal, context);
      case "claude_chats":
      case "claude_projects":
      case "claude_account":
        return await executeClaudeAccountTool(name, args, cwd, signal, context);
      case "chatgpt_web":
        return await chatgptWebTool(cwd, args, signal, context);
      case "chatgpt_chats":
      case "chatgpt_projects":
      case "chatgpt_scheduled":
      case "chatgpt_account":
      case "chatgpt_personalization":
        return await executeChatGptAccountTool(name, args, cwd, signal, context);
      case "gemini_web":
        return await geminiWebTool(cwd, args, signal, context);
      case "gemini_chats":
      case "gemini_account":
      case "gemini_notebooks":
      case "gemini_skills":
      case "gemini_scheduled":
      case "gemini_settings":
        return await executeGeminiAccountTool(name, args, cwd, signal, context);
      case "web_fetch": {
        const rules = new PermissionRules(cwd);
        return await webFetchTool(args, context?.backend, signal, (url) => {
          const found = rules.decide("web_fetch", { url });
          return found?.decision === "deny" ? found.rule : undefined;
        });
      }
      case "browser":
        return await browserTool(args, signal, context);
      case "skill":
        return readSkill(cwd, typeof args.name === "string" ? args.name.trim() : "");
      case "qwen_projects":
      case "qwen_chats":
      case "qwen_account":
        return await executeQwenAccountTool(name, args, cwd, signal, context);
      default:
        return {
          ok: false,
          output: `Error: unknown tool '${name}'. Available tools: ${builtinToolSpecs().map((t) => t.name).join(", ")}.`,
        };
    }
  } catch (err) {
    return {
      ok: false,
      output: `Tool execution error (${name}): ${(err as Error).message}`,
    };
  }
}
