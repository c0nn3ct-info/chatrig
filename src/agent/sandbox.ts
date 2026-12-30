import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { userConfigDir } from "../config.js";

// Optional OS sandbox for shell commands, similar to Codex:
// - workspace: commands may write only inside the workspace, temp folders and tool caches
// - workspace-offline: the same, plus no network except localhost
// macOS uses Seatbelt (sandbox-exec); Linux uses bubblewrap when installed.
// The writable workspace is the session's directory, never one the model names.

export const SANDBOX_MODES = ["off", "workspace", "workspace-offline"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export function parseSandboxMode(raw: string): SandboxMode {
  const value = raw.trim().toLowerCase();
  if ((SANDBOX_MODES as readonly string[]).includes(value)) return value as SandboxMode;
  throw new Error(`Invalid sandbox '${raw}'. Use off, workspace or workspace-offline.`);
}

export function defaultShell(): string {
  return process.platform === "darwin" ? "/bin/zsh" : "bash";
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// Files of a project that grant permissions or run commands. File tools always ask before writing any of them.
// Sandboxed commands cannot write only what would take them out of the sandbox at once: chatrig's own rules and
// hooks, and git's hooks and config (the rest of git stays writable, so commits work). The others belong to other
// tools and are often tracked, so blocking them would break checkouts and install scripts.
const PROTECTED_FROM_EDITS = [".chatrig", ".git", ".claude", ".husky", ".vscode/tasks.json", ".envrc", ".mcp.json"];
const PROTECTED_FROM_COMMANDS = [".chatrig", ".git/hooks", ".git/config"];

/** A path with its symlinks followed, also for a file that does not exist yet or a dangling link. */
function resolveLinks(target: string, links = 0): string {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target || links > 40) return target;
    const folder = resolveLinks(parent, links);
    try {
      if (fs.lstatSync(target).isSymbolicLink()) {
        return resolveLinks(path.resolve(folder, fs.readlinkSync(target)), links + 1);
      }
    } catch {
      // not there yet
    }
    return path.join(folder, path.basename(target));
  }
}

/** The path of `target` inside `root`, or undefined when it is outside. */
function within(root: string, target: string): string | undefined {
  const rel = path.relative(root, target);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? undefined : rel;
}

/** Whether writing `target` (absolute) would change what a session in `cwd` is allowed to do or runs. */
export function isProtectedPath(cwd: string, target: string): boolean {
  const roots = [path.resolve(cwd), resolveLinks(path.resolve(cwd))];
  const followed = resolveLinks(target);
  const named = [target, followed].some((candidate) => {
    // Inside the workspace only the part below it counts: the workspace itself may live under .claude.
    const rel = roots.map((root) => within(root, candidate)).find((r) => r !== undefined) ?? candidate;
    // Without regard to case, as the file systems of macOS usually are.
    const segments = `/${rel.split(path.sep).join("/").toLowerCase()}/`;
    return PROTECTED_FROM_EDITS.some((entry) => segments.includes(`/${entry}/`));
  });
  if (named) return true;
  // A protected entry that is itself a link, and the user's own config folder.
  return [...PROTECTED_FROM_EDITS.map((entry) => path.join(cwd, entry)), userConfigDir()]
    .some((guarded) => within(resolveLinks(guarded), followed) !== undefined);
}

/** What a sandboxed command must not write, by name and as it is on disk. */
function readOnlyPaths(cwd: string): string[] {
  const root = real(cwd);
  // `git init` has to write hooks and config, so they are locked only in a repository that exists already.
  const repository = fs.existsSync(path.join(root, ".git"));
  const entries = PROTECTED_FROM_COMMANDS.filter((entry) => repository || !entry.startsWith(".git/"));
  const paths = [...entries.map((entry) => path.join(root, entry)), userConfigDir()];
  return [...new Set(paths.flatMap((p) => [p, real(p)]))];
}

function writableRoots(cwd: string): string[] {
  const home = os.homedir();
  const roots = [
    cwd,
    os.tmpdir(),
    "/tmp",
    "/private/tmp",
    "/private/var/folders",
    path.join(home, ".cache"),
    path.join(home, "Library", "Caches"),
    path.join(home, ".npm"),
    path.join(home, ".pnpm-store"),
    path.join(home, ".bun", "install", "cache"),
    path.join(home, ".cargo", "registry"),
    path.join(home, "go", "pkg", "mod"),
  ];
  return [...new Set(roots.map(real))];
}

const seatbeltString = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;

export function seatbeltProfile(cwd: string, mode: Exclude<SandboxMode, "off">): string {
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...writableRoots(cwd).map((root) => `  (subpath ${seatbeltString(root)})`),
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")',
    '  (regex #"^/dev/tty") (regex #"^/dev/fd/") (regex #"^/dev/ptmx"))',
    // The last matching rule wins, so these stay read-only inside the writable roots.
    "(deny file-write*",
    ...readOnlyPaths(cwd).map((p) => `  (subpath ${seatbeltString(p)})`),
    ")",
    ...(mode === "workspace-offline"
      ? ["(deny network-outbound)", '(allow network-outbound (remote ip "localhost:*"))', '(allow network-outbound (remote unix-socket))']
      : []),
  ].join("\n");
}

let bwrapPath: string | null | undefined;
function findBwrap(): string | null {
  if (bwrapPath !== undefined) return bwrapPath;
  bwrapPath = ["/usr/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => fs.existsSync(p)) ?? null;
  return bwrapPath;
}

/** bubblewrap's arguments: everything read-only but the writable roots, and the protected files in them. */
export function bubblewrapArgs(cwd: string, mode: Exclude<SandboxMode, "off">, shell: string, command: string): string[] {
  // A folder that is not there cannot be mounted read-only, and a command could create it with hooks of its own.
  try {
    fs.mkdirSync(path.join(cwd, ".chatrig"));
  } catch {
    // it exists, or the workspace is not writable anyway
  }
  const binds = writableRoots(cwd).filter((root) => fs.existsSync(root)).flatMap((root) => ["--bind", root, root]);
  const protectedBinds = [...new Set(readOnlyPaths(cwd).filter((p) => fs.existsSync(p)).map(real))]
    .flatMap((p) => ["--ro-bind", p, p]);
  return [
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...binds, ...protectedBinds,
    ...(mode === "workspace-offline" ? ["--unshare-net"] : []),
    "--die-with-parent", shell, "-lc", command,
  ];
}

/**
 * Program and arguments that run `command` in a login shell, inside the sandbox when enabled. `workspace` is the
 * directory the sandbox lets the command write: the session's, wherever the command starts.
 */
export function shellInvocation(command: string, workspace: string, mode: SandboxMode = "off"): { command: string; args: string[] } {
  const shell = defaultShell();
  if (mode === "off") return { command: shell, args: ["-lc", command] };
  if (process.platform === "darwin") {
    return { command: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile(workspace, mode), shell, "-lc", command] };
  }
  const bwrap = findBwrap();
  if (process.platform === "linux" && bwrap) {
    return { command: bwrap, args: bubblewrapArgs(workspace, mode, shell, command) };
  }
  throw new Error(`The ${mode} sandbox is not available on this system (needs macOS sandbox-exec or Linux bubblewrap).`);
}

/** Single shell command line for clients that only accept a string (e.g. ACP terminals). */
export function quoteArgv(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}
