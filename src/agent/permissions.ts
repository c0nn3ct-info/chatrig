import fs from "node:fs";
import path from "node:path";
import { projectConfigDir, userConfigDir } from "../config.js";

// Saved permission rules, read from a global and a project file:
//   ~/.config/chatrig/permissions.json and <project>/.chatrig/permissions.json
// { "allow": ["bash(npm test*)", "read_file"], "deny": ["bash(rm -rf*)"] }
// A rule is a tool name, optionally with a glob for its subject: the command
// for bash, the workspace-relative path for file tools, the action for Qwen
// account tools. Deny rules win and apply in every mode. In a pattern, `*` and
// `?` are wildcards and `\*`, `\?` and `\\` stand for themselves. An allow rule
// with a wildcard never matches a command that chains, redirects or substitutes.

export interface PermissionRuleSet {
  allow: string[];
  deny: string[];
}

export function globalPermissionsFile(): string {
  return path.join(userConfigDir(), "permissions.json");
}

export function projectPermissionsFile(cwd: string): string {
  return path.join(projectConfigDir(cwd), "permissions.json");
}

/** The rules of a file; `error` when the file is there but cannot be understood. */
function readRules(file: string): PermissionRuleSet & { error?: string } {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    if (!text.trim()) return { allow: [], deny: [] };
    const raw = JSON.parse(text) as Partial<PermissionRuleSet> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || [raw.allow, raw.deny].some((v) => v !== undefined && !Array.isArray(v))) {
      throw new Error('expected {"allow": [...], "deny": [...]}');
    }
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []);
    return { allow: list(raw.allow), deny: list(raw.deny) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const missing = code === "ENOENT" || code === "ENOTDIR";
    return { allow: [], deny: [], ...(missing ? {} : { error: (err as Error).message }) };
  }
}

/** The value a rule pattern is matched against for this call. */
export function permissionSubject(name: string, args: Record<string, unknown>, cwd: string): string | undefined {
  if (name === "bash" && typeof args.command === "string") return args.command.trim();
  if (typeof args.url === "string") {
    try {
      // "example.com." is the same host, and must not slip past a rule for it.
      return new URL(args.url).hostname.replace(/\.$/, "");
    } catch {
      return args.url;
    }
  }
  if (typeof args.path === "string" && args.path.trim()) {
    const abs = path.resolve(cwd, args.path);
    const rel = path.relative(cwd, abs);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs;
  }
  if (typeof args.action === "string") return args.action;
  return undefined;
}

/** Chaining, redirection and substitution: what lets an approved command run another one. */
const SHELL_CONTROL = /[;&|<>`\r\n]|\$\(|=\(/;
/** Redirections that write no file and run nothing: `2>&1`, `>/dev/null`. */
const HARMLESS_REDIRECT = /\s*(?:\d?>&\d|(?:\d|&)?>\s*\/dev\/null)(?![\w./-])/g;

/** A rule pattern as a regular expression; with `escapes`, a backslash makes `*`, `?` or `\` literal. */
function compileGlob(glob: string, escapes: boolean): { regex: RegExp; wildcard: boolean } {
  let wildcard = false;
  const tokens = escapes ? /\\[\\*?]|[.*+?^${}()|[\]\\]/g : /[.*+?^${}()|[\]\\]/g;
  const source = glob.replace(tokens, (token) => {
    if (token.length === 2) return token;
    if (token !== "*" && token !== "?") return `\\${token}`;
    wildcard = true;
    return token === "*" ? ".*" : ".";
  });
  return { regex: new RegExp(`^${source}$`, "s"), wildcard };
}

export function ruleMatches(rule: string, name: string, subject: string | undefined, decision: "allow" | "deny" = "allow"): boolean {
  const m = /^([\w.-]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m || m[1] !== name) return false;
  if (m[2] === undefined) return true;
  if (subject === undefined) return false;
  if (m[2] === subject) return true;
  const { regex, wildcard } = compileGlob(m[2], true);
  // A deny rule stays as broad as it can: a backslash in it also counts as itself.
  if (decision === "deny") return regex.test(subject) || compileGlob(m[2], false).regex.test(subject);
  if (name === "bash" && wildcard && SHELL_CONTROL.test(subject.replace(HARMLESS_REDIRECT, ""))) return false;
  return regex.test(subject);
}

/**
 * The rule that "always allow" (or "always reject") saves for this call. An allow rule matches that subject alone;
 * a deny rule stays a pattern, so it rejects at least as much.
 */
export function ruleForCall(name: string, args: Record<string, unknown>, cwd: string, decision: "allow" | "deny" = "allow"): string {
  const subject = permissionSubject(name, args, cwd);
  if (subject === undefined) return name;
  const pattern = decision === "deny" ? subject.replace(/[()]/g, "?") : subject.replace(/[\\*?]/g, "\\$&");
  return `${name}(${pattern})`;
}

export class PermissionRules {
  /** Files that could not be read, with the reason. */
  private readonly broken = new Map<string, string>();

  constructor(private readonly cwd: string, private readonly globalFile = globalPermissionsFile()) {}

  private read(file: string) {
    const rules = readRules(file);
    if (rules.error) this.broken.set(file, rules.error);
    else this.broken.delete(file);
    return rules;
  }

  private rules(): PermissionRuleSet {
    const global = this.read(this.globalFile);
    const project = this.read(projectPermissionsFile(this.cwd));
    return { allow: [...global.allow, ...project.allow], deny: [...global.deny, ...project.deny] };
  }

  /** What to tell the user about permission files whose rules are not in force. */
  problems(): string[] {
    this.rules();
    return [...this.broken].map(([file, error]) =>
      `${file} could not be read (${error}). None of its rules apply, deny rules included, and it is left unchanged until you fix it.`);
  }

  /** "deny" or "allow" when a saved rule decides this call, otherwise undefined. */
  decide(name: string, args: Record<string, unknown>): { decision: "allow" | "deny"; rule: string } | undefined {
    const subject = permissionSubject(name, args, this.cwd);
    const rules = this.rules();
    const deny = rules.deny.find((rule) => ruleMatches(rule, name, subject, "deny"));
    if (deny) return { decision: "deny", rule: deny };
    const allow = rules.allow.find((rule) => ruleMatches(rule, name, subject, "allow"));
    return allow ? { decision: "allow", rule: allow } : undefined;
  }

  /** Whether a deny rule of one of these tools covers a path: for a search, which must not show what they deny. */
  deniedPaths(tools: string[]): (file: string) => boolean {
    const { deny } = this.rules();
    return (file) => tools.some((tool) => {
      const subject = permissionSubject(tool, { path: file }, this.cwd);
      return deny.some((rule) => ruleMatches(rule, tool, subject, "deny"));
    });
  }

  /** Saves a rule to the project file; throws when that file cannot be read, rather than replace it. */
  remember(decision: "allow" | "deny", rule: string): void {
    const file = projectPermissionsFile(this.cwd);
    const current = this.read(file);
    if (current.error) throw new Error(`${file} could not be read: ${current.error}`);
    if (current[decision].includes(rule)) return;
    // Added to the file as it is: other keys and entries in it are the user's.
    let raw: Record<string, unknown> = {};
    try {
      raw = (JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {}) as Record<string, unknown>;
    } catch {
      // missing or empty
    }
    raw.allow = Array.isArray(raw.allow) ? raw.allow : [];
    raw.deny = Array.isArray(raw.deny) ? raw.deny : [];
    (raw[decision] as unknown[]).push(rule);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  }
}
