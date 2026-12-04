import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getDefaultModelId } from "../config.js";
import {
  asCompletionFile,
  DEFAULT_IMAGE_MODEL,
  IMAGE_MODELS,
  resolveImageSize,
  type QwenBackend,
  type QwenCompletionFile,
} from "../qwen/protocol.js";
import { parseVideoModel, parseWebMode, VIDEO_MODELS, WEB_MODES } from "../qwen/web-modes.js";
import {
  describeQwenAccountCall,
  executeQwenAccountTool,
  isQwenAccountTool,
  QWEN_ACCOUNT_TOOL_SPECS,
} from "./qwen-account-tools.js";

export type ToolKind = "read" | "edit" | "search" | "execute" | "think";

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
  model?: string;
  imageModel?: string;
  chatId?: string;
  parentId?: string | null;
  /** Qwen project that new chats of this session are created in. */
  projectId?: string;
  onWebTurn?: (responseId: string) => void;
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
    description: "Search file contents by regex pattern (max 100 matches per file, 30 KB total).",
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
    description: "Execute a shell command in zsh inside cwd.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command line to run." },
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
      "Create a NEW image or an edited copy with Qwen Web image models (never use it just to view an image; use read_file) inside the CURRENT chat.qwen.ai conversation (no new chat is created), then download it to a local file. Use for pictures, illustrations, diagrams, mockups, and for editing existing images (pass them via images). Returns local file paths and source URLs. Takes up to a few minutes.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Detailed image description or edit instruction (any language)." },
        size: {
          type: "string",
          description:
            "Aspect ratio: 1:1, 3:4, 4:3, 16:9, 9:16; auto (qwen-image-3.0-pro only); origin keeps input image size when editing. Defaults to the model's web default.",
        },
        model: {
          type: "string",
          description: `Image model id: ${IMAGE_MODELS.map((m) => m.id).join(", ")} (default ${DEFAULT_IMAGE_MODEL}).`,
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Input images to edit: local file paths or http(s) URLs. They are uploaded to Qwen Web and attached to the turn (image_edit mode).",
        },
        path: {
          type: "string",
          description:
            "Local directory or .png file path to save into (defaults to qwen-images/ inside cwd).",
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
      required: ["prompt"],
    },
  },
  ...QWEN_ACCOUNT_TOOL_SPECS,
];

const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "dist"]);
const MAX_READ_BYTES = 40 * 1024;
const MAX_READ_LINES = 500;
const MAX_GREP_BYTES = 30 * 1024;
const MAX_BASH_BYTES = 40 * 1024;

export function getToolSpec(name: string): ToolSpec | undefined {
  return BUILTIN_TOOL_SPECS.find((t) => t.name === name);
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

export function describeToolCall(name: string, args: Record<string, unknown>, cwd: string): {
  title: string;
  kind: ToolKind;
  locations?: ToolLocation[];
} {
  if (isQwenAccountTool(name)) return describeQwenAccountCall(name, args);
  const spec = getToolSpec(name);
  const kind: ToolKind = spec?.kind ?? "execute";

  const argPath = typeof args.path === "string" ? args.path : undefined;
  const resolved = argPath ? resolvePathInCwd(cwd, argPath) : undefined;
  const startLine = typeof args.start_line === "number" ? args.start_line : undefined;

  switch (name) {
    case "read_file":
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
    case "ask_qwen": {
      const prompt = String(args.prompt ?? "").replace(/\s+/g, " ").trim();
      const short = prompt.length > 48 ? `${prompt.slice(0, 45)}...` : prompt;
      const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "default";
      const project = typeof args.project_id === "string" && args.project_id.trim() ? ` in project ${args.project_id.trim()}` : "";
      return { title: `Ask Qwen (${model}${project}): ${short}`, kind };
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
    return { ok: false, output: `Error: viewing a ${kind} requires the Qwen Web backend: ${absPath}` };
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
    const formatted = `${ln}: ${lines[ln - 1]}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (outLines.length > 0 && bytes + lineBytes > MAX_READ_BYTES) {
      break;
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

  const content = fs.readFileSync(absPath, "utf8");
  const replaceAll = args.replace_all === true;

  let count = 0;
  let idx = content.indexOf(args.old_string);
  const firstIdx = idx;
  while (idx !== -1) {
    count += 1;
    idx = content.indexOf(args.old_string, idx + args.old_string.length);
  }

  if (count === 0) {
    return {
      ok: false,
      output: `Error: 'old_string' not found in ${absPath}. Read the file to verify exact whitespace and content.`,
    };
  }
  if (count > 1 && !replaceAll) {
    return {
      ok: false,
      output: `Error: 'old_string' matched ${count} times in ${absPath}. Provide more context or pass replace_all: true.`,
    };
  }

  const updated = replaceAll
    ? content.split(args.old_string).join(args.new_string)
    : content.slice(0, firstIdx) + args.new_string + content.slice(firstIdx + args.old_string.length);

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

function globToRegex(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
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
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += "$";
  return new RegExp(out);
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

function walkFilesSync(baseDir: string, limit = 5000): string[] {
  const results: string[] = [];
  const stack = [baseDir];
  while (stack.length > 0 && results.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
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

  const rg = await runCommandSimple(
    "rg",
    ["--no-config", "--files", "--hidden", "--glob=!.git", "--glob=!node_modules", `--glob=${pattern}`],
    baseDir,
    signal,
  );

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

  const rgArgs = [
    "--no-config",
    "-n",
    "--no-heading",
    "--color",
    "never",
    "--max-count",
    "100",
    "--glob",
    "!.git",
    "--glob",
    "!node_modules",
  ];
  if (typeof args.include === "string" && args.include.trim()) {
    rgArgs.push(`--glob=${args.include.trim()}`);
  }
  rgArgs.push("--", pattern, targetDir);

  const rg = await runCommandSimple("rg", rgArgs, cwd, signal);
  if (rg && (rg.code === 0 || rg.code === 1)) {
    const out = rg.stdout.trim();
    return {
      ok: true,
      output: out ? formatByteCap(out, MAX_GREP_BYTES) : `No matches for /${pattern}/ in ${targetDir}.`,
    };
  }
  if (rg && rg.code === 2 && rg.stderr) {
    return { ok: false, output: `Error: ${rg.stderr.trim()}` };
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

  const stat = fs.statSync(targetDir);
  const relFiles = stat.isFile()
    ? [path.basename(targetDir)]
    : walkFilesSync(targetDir);
  const baseForRead = stat.isFile() ? path.dirname(targetDir) : targetDir;
  const matches: string[] = [];

  for (const rel of relFiles) {
    if (includeRegex && !includeRegex.test(path.basename(rel)) && !includeRegex.test(rel)) {
      continue;
    }
    const full = path.join(baseForRead, rel);
    let content: string;
    try {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      content = fs.readFileSync(full, "utf8");
    } catch {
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

  if (matches.length === 0) {
    return { ok: true, output: `No matches for /${pattern}/ in ${targetDir}.` };
  }
  return {
    ok: true,
    output: formatByteCap(matches.join("\n"), MAX_GREP_BYTES),
  };
}

function bashTool(
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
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

  return new Promise((resolve) => {
    const shell = process.platform === "darwin" ? "/bin/zsh" : "bash";
    const child = spawn(shell, ["-lc", command], {
      cwd: runCwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 1500).unref();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 1500).unref();
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (d: Buffer) => stdoutChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d));

    const finish = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const parts: string[] = [];
      if (errMsg) parts.push(`Spawn error: ${errMsg}`);
      if (timedOut) parts.push(`Command timed out after ${timeoutMs}ms.`);
      if (aborted) parts.push("Command cancelled.");
      parts.push(`Exit code: ${code ?? "null"}`);
      if (stdout) parts.push(`STDOUT:\n${stdout}`);
      if (stderr) parts.push(`STDERR:\n${stderr}`);

      const combined = formatByteCap(parts.join("\n\n"), MAX_BASH_BYTES);
      resolve({
        ok: !errMsg && !timedOut && !aborted && code === 0,
        output: combined,
      });
    };

    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));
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
      data = await backend.downloadImage(trimmed);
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
  const backend = context?.backend;
  if (!backend) {
    return { ok: false, output: "Error: generate_image requires a Qwen backend (run via qwen-web CLI/ACP)." };
  }

  const imageModel =
    typeof args.model === "string" && args.model.trim() ? args.model.trim() : context?.imageModel ?? DEFAULT_IMAGE_MODEL;
  const chatModel = context?.model ?? getDefaultModelId();
  const combined = combineWithTimeout(signal, 300_000);

  try {
    const files = await collectInputImages(cwd, args.images, backend, combined);
    const imageSize = resolveImageSize(
      imageModel,
      typeof args.size === "string" && args.size.trim() ? args.size.trim() : undefined,
      files.length > 0,
    );
    const chatType = files.length > 0 ? "image_edit" : "t2i";
    const reuseSessionChat = Boolean(context?.chatId);
    const chatId = context?.chatId ?? (await backend.createChat(chatModel, "t2i", context?.projectId));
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
        onResponseCreated: ({ responseId }) => {
          if (reuseSessionChat) {
            advancedResponseId = responseId;
            context?.onWebTurn?.(responseId);
          }
        },
      },
      combined,
    );

    if (reuseSessionChat && res.responseId && res.responseId !== advancedResponseId) {
      context?.onWebTurn?.(res.responseId);
    }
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
    const targetDir = rawPath && !looksLikeFile ? resolvePathInCwd(cwd, rawPath) : path.join(cwd, "qwen-images");
    const stamp = Date.now();
    const locations: ToolLocation[] = [];
    const lines: string[] = [
      `${files.length > 0 ? "Edited" : "Generated"} ${urls.length} image(s) with ${imageModel} (size ${imageSize}${files.length > 0 ? `, ${files.length} input image(s)` : ""}).`,
      `Chat: https://chat.qwen.ai/c/${chatId}`,
    ];

    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      let savedPath: string | null = null;
      if (backend.downloadImage) {
        try {
          const buf = await backend.downloadImage(url);
          const filePath = looksLikeFile
            ? resolvePathInCwd(cwd, i === 0 ? rawPath : rawPath.replace(/(\.[^.]+)$/, `-${i + 1}$1`))
            : path.join(targetDir, `img-${stamp}-${i + 1}.png`);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, buf);
          savedPath = filePath;
          locations.push({ path: filePath });
        } catch {
          // keep URL-only result if download fails
        }
      }
      lines.push(savedPath ? `${i + 1}. ${savedPath} (source: ${url})` : `${i + 1}. ${url}`);
    }

    return { ok: true, output: lines.join("\n"), locations: locations.length > 0 ? locations : undefined };
  } catch (err) {
    return { ok: false, output: `Image generation failed: ${(err as Error).message}` };
  }
}

async function askQwenTool(
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    return { ok: false, output: "Error: 'prompt' is required." };
  }
  const backend = context?.backend;
  if (!backend) {
    return { ok: false, output: "Error: ask_qwen requires a Qwen backend (run via qwen-web CLI/ACP)." };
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
  const combined = combineWithTimeout(signal, 180_000);

  try {
    const chatId = await backend.createChat(model, "t2t", projectId);
    const res = await backend.streamTurn(
      {
        chatId,
        parentId: null,
        model,
        content: prompt,
        thinking,
        autoSearch: false,
      },
      {},
      combined,
    );
    if (res.aborted || combined.aborted) {
      return { ok: false, output: "ask_qwen cancelled or timed out (180s)." };
    }
    const answer = res.answer.trim() || "(empty response)";
    return {
      ok: true,
      output: `${answer}\n\n[sub-chat: https://chat.qwen.ai/c/${chatId}, model: ${model}]`,
    };
  } catch (err) {
    return { ok: false, output: `ask_qwen failed: ${(err as Error).message}` };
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
  if (!backend || !context.chatId) {
    return { ok: false, output: "qwen_web needs an active Qwen Web chat." };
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
  const res = await backend.streamTurn({
    chatId: context.chatId,
    parentId: context.parentId ?? null,
    model: context.model ?? getDefaultModelId(),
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
  }, { onResponseCreated: ({ responseId }) => context.onWebTurn?.(responseId) }, signal);
  if (res.responseId) context.onWebTurn?.(res.responseId);
  if (res.aborted || signal?.aborted) return { ok: false, output: "Qwen Web task cancelled." };
  const output = [res.answer, ...(res.images ?? [])].filter(Boolean).join("\n").slice(0, 40_000);
  const link = `Open result on Qwen Web: https://chat.qwen.ai/c/${context.chatId}`;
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
        return await bashTool(cwd, args, signal);
      case "update_plan":
        return updatePlan(args, context);
      case "qwen_web":
        return await runWebTool(cwd, args, signal, context);
      case "generate_image":
        return await generateImageTool(cwd, args, signal, context);
      case "ask_qwen":
        return await askQwenTool(args, signal, context);
      case "qwen_projects":
      case "qwen_chats":
      case "qwen_account":
        return await executeQwenAccountTool(name, args, cwd, signal, context);
      default:
        return {
          ok: false,
          output: `Error: unknown tool '${name}'. Available tools: ${BUILTIN_TOOL_SPECS.map((t) => t.name).join(", ")}.`,
        };
    }
  } catch (err) {
    return {
      ok: false,
      output: `Tool execution error (${name}): ${(err as Error).message}`,
    };
  }
}
