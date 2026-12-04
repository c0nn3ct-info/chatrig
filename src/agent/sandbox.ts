import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Optional OS sandbox for shell commands, similar to Codex:
// - workspace: commands may write only inside the workspace, temp folders and tool caches
// - workspace-offline: the same, plus no network except localhost
// macOS uses Seatbelt (sandbox-exec); Linux uses bubblewrap when installed.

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

/** Program and arguments that run `command` in a login shell, inside the sandbox when enabled. */
export function shellInvocation(command: string, cwd: string, mode: SandboxMode = "off"): { command: string; args: string[] } {
  const shell = defaultShell();
  if (mode === "off") return { command: shell, args: ["-lc", command] };
  if (process.platform === "darwin") {
    return { command: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile(cwd, mode), shell, "-lc", command] };
  }
  const bwrap = findBwrap();
  if (process.platform === "linux" && bwrap) {
    const binds = writableRoots(cwd).filter((root) => fs.existsSync(root)).flatMap((root) => ["--bind", root, root]);
    return {
      command: bwrap,
      args: [
        "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...binds,
        ...(mode === "workspace-offline" ? ["--unshare-net"] : []),
        "--die-with-parent", shell, "-lc", command,
      ],
    };
  }
  throw new Error(`The ${mode} sandbox is not available on this system (needs macOS sandbox-exec or Linux bubblewrap).`);
}

/** Single shell command line for clients that only accept a string (e.g. ACP terminals). */
export function quoteArgv(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}
