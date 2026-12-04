import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Saved permission rules, read from a global and a project file:
//   ~/.config/qwen-web/permissions.json and <project>/.qwen-web/permissions.json
// { "allow": ["bash(npm test*)", "read_file"], "deny": ["bash(rm -rf*)"] }
// A rule is a tool name, optionally with a glob for its subject: the command
// for bash, the workspace-relative path for file tools, the action for Qwen
// account tools. Deny rules win and apply in every mode.

export interface PermissionRuleSet {
  allow: string[];
  deny: string[];
}

export function globalPermissionsFile(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(base, "qwen-web", "permissions.json");
}

export function projectPermissionsFile(cwd: string): string {
  return path.join(cwd, ".qwen-web", "permissions.json");
}

function readRules(file: string): PermissionRuleSet {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PermissionRuleSet>;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []);
    return { allow: list(raw.allow), deny: list(raw.deny) };
  } catch {
    return { allow: [], deny: [] };
  }
}

/** The value a rule pattern is matched against for this call. */
export function permissionSubject(name: string, args: Record<string, unknown>, cwd: string): string | undefined {
  if (name === "bash" && typeof args.command === "string") return args.command.trim();
  if (typeof args.url === "string") {
    try {
      return new URL(args.url).hostname;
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

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s");
}

export function ruleMatches(rule: string, name: string, subject: string | undefined): boolean {
  const m = /^([\w.-]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m || m[1] !== name) return false;
  if (m[2] === undefined) return true;
  return subject !== undefined && globToRegExp(m[2]).test(subject);
}

/** Rule that "always allow" saves for this call. */
export function ruleForCall(name: string, args: Record<string, unknown>, cwd: string): string {
  const subject = permissionSubject(name, args, cwd);
  return subject === undefined ? name : `${name}(${subject.replace(/[()]/g, "?")})`;
}

export class PermissionRules {
  constructor(private readonly cwd: string, private readonly globalFile = globalPermissionsFile()) {}

  private rules(): PermissionRuleSet {
    const global = readRules(this.globalFile);
    const project = readRules(projectPermissionsFile(this.cwd));
    return { allow: [...global.allow, ...project.allow], deny: [...global.deny, ...project.deny] };
  }

  /** "deny" or "allow" when a saved rule decides this call, otherwise undefined. */
  decide(name: string, args: Record<string, unknown>): { decision: "allow" | "deny"; rule: string } | undefined {
    const subject = permissionSubject(name, args, this.cwd);
    const rules = this.rules();
    const deny = rules.deny.find((rule) => ruleMatches(rule, name, subject));
    if (deny) return { decision: "deny", rule: deny };
    const allow = rules.allow.find((rule) => ruleMatches(rule, name, subject));
    return allow ? { decision: "allow", rule: allow } : undefined;
  }

  /** Saves a rule to the project file. */
  remember(decision: "allow" | "deny", rule: string): void {
    const file = projectPermissionsFile(this.cwd);
    const current = readRules(file);
    const list = decision === "allow" ? current.allow : current.deny;
    if (list.includes(rule)) return;
    list.push(rule);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
  }
}
