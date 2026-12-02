import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type ToolKind = "read" | "edit" | "search" | "execute";

export interface ToolLocation {
  path: string;
  line?: number;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  locations?: ToolLocation[];
}

export interface ToolSpec {
  name: string;
  kind: ToolKind;
  description: string;
  parameters: Record<string, unknown>;
}

export const BUILTIN_TOOL_SPECS: ToolSpec[] = [
  {
    name: "read_file",
    kind: "read",
    description:
      "Read lines from a file with 1-based line numbers. Returns at most 500 lines or 40 KB per call.",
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

export function describeToolCall(name: string, args: Record<string, unknown>, cwd: string): {
  title: string;
  kind: ToolKind;
  locations?: ToolLocation[];
} {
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

function readFileTool(cwd: string, args: Record<string, unknown>): ToolExecutionResult {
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

  const text = fs.readFileSync(absPath, "utf8");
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
    ["--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules", "--glob", pattern],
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
    rgArgs.push("--glob", args.include.trim());
  }
  rgArgs.push(pattern, targetDir);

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

export async function executeBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  try {
    switch (name) {
      case "read_file":
        return readFileTool(cwd, args);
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
