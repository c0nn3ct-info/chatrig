import fs from "node:fs";
import path from "node:path";
import { CLAUDE_NEW_CHAT_PREFIX, CLAUDE_UUID, claudeChatId, claudeProjectId, claudeUuid } from "../claude/api.js";
import { ClaudeBackend, claudeChatUrl } from "../claude/backend.js";
import type { ClaudeArtifact } from "../claude/stream.js";
import { formatLimits } from "../qwen/limits.js";
import * as api from "../qwen/workspace-api.js";
import type { ToolExecutionContext, ToolExecutionResult, ToolSpec } from "./tools.js";

// Agent tools for the user's Claude account: chats (including sandbox/artifact
// file downloads and sharing), projects (including project knowledge docs), and
// account limits, models, memories, preferences, skills, connectors and styles.

export const CLAUDE_ACCOUNT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "claude_chats",
    kind: "execute",
    description:
      "Manage the Claude chat list. Read actions: list (optionally filtered by query in titles; paginate with page; archived lists archived chats), read (latest turns of a chat), " +
      "files (download files and artifacts from a chat's recent replies into claude-files/). " +
      "Changes: rename, pin, unpin, archive, unarchive, move_project (move into project_id, or out when project_id is empty), delete, share (creates a public link), unshare. Use chat_id \"current\" for this chat.",
    parameters: {
      type: "object",
      properties: {
        action: {
          enum: ["list", "read", "files", "rename", "pin", "unpin", "archive", "unarchive", "move_project", "delete", "share", "unshare"],
        },
        chat_id: { type: "string", description: "A Claude chat id (cl_...) or claude.ai/chat/... link; \"current\" for this chat." },
        query: { type: "string", description: "Text to look for in chat titles (list)." },
        title: { type: "string", description: "New title for rename." },
        project_id: { type: "string", description: "Target project id for move_project (\"current\" for session's project, or \"\" to remove from project)." },
        archived: { type: "boolean", description: "list: list archived chats instead." },
        page: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Turns to return for read (default 10)." },
      },
      required: ["action"],
    },
  },
  {
    name: "claude_projects",
    kind: "execute",
    description:
      "Manage Claude projects: workspaces that group chats, share instructions, and hold project knowledge documents. " +
      "Read actions: list, get (instructions, knowledge docs and chats), list_chats, docs. " +
      "Changes: create, update (name/instructions), delete, add_doc (from local text file paths or title + text), remove_doc (by doc id or file name). Use project_id \"current\" for the session's project.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete", "docs", "add_doc", "remove_doc"] },
        project_id: { type: "string", description: "A project UUID or claude.ai/project/... link; \"current\" for the session's project." },
        name: { type: "string" },
        instructions: { type: "string", description: "Custom instructions applied to every chat in the project." },
        title: { type: "string", description: "Document file name for add_doc when passing text (default notes.md)." },
        text: { type: "string", description: "Document text content for add_doc." },
        paths: { type: "array", items: { type: "string" }, description: "Local text/code file paths to add to project knowledge (add_doc)." },
        doc: { type: "string", description: "Document id or file name to remove (remove_doc)." },
        page: { type: "integer", minimum: 1 },
      },
      required: ["action"],
    },
  },
  {
    name: "claude_account",
    kind: "read",
    description:
      "Read the Claude account: limits (plan and the 5-hour and weekly usage windows), models (chat models available on this account), " +
      "memories (what Claude's memory saved across chats), preferences (profile and custom conversation preferences), " +
      "skills (enabled and available Claude skills), connectors (remote MCP connectors), styles (writing styles).",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["limits", "models", "memories", "preferences", "skills", "connectors", "styles"] },
      },
      required: ["action"],
    },
  },
];

const READ_CHAT_ACTIONS = new Set(["list", "read"]);
const READ_PROJECT_ACTIONS = new Set(["list", "get", "list_chats", "docs"]);

export function isClaudeAccountReadCall(name: string, args: Record<string, unknown>): boolean {
  if (name === "claude_account") return true;
  const action = typeof args.action === "string" ? args.action : "";
  if (name === "claude_chats") return READ_CHAT_ACTIONS.has(action);
  if (name === "claude_projects") return READ_PROJECT_ACTIONS.has(action);
  return false;
}

function chatIdArg(args: Record<string, unknown>, context?: ToolExecutionContext): string {
  const raw = typeof args.chat_id === "string" ? args.chat_id.trim() : "";
  const id = raw === "current" || !raw ? context?.chatId ?? "" : raw;
  if (!id) throw new Error("chat_id is required.");
  return claudeChatId(id);
}

const time = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "");

export function artifactFileName(artifact: ClaudeArtifact, index: number): string {
  const extByLang: Record<string, string> = {
    typescript: ".ts",
    ts: ".ts",
    tsx: ".tsx",
    javascript: ".js",
    js: ".js",
    jsx: ".jsx",
    python: ".py",
    py: ".py",
    html: ".html",
    css: ".css",
    json: ".json",
    markdown: ".md",
    md: ".md",
    svg: ".svg",
    mermaid: ".mmd",
    sql: ".sql",
    rust: ".rs",
    go: ".go",
    sh: ".sh",
    bash: ".sh",
  };
  const type = (artifact.type ?? "").toLowerCase();
  const lang = (artifact.language ?? "").toLowerCase();
  const ext =
    type.includes("html") ? ".html"
    : type.includes("svg") ? ".svg"
    : type.includes("react") ? ".tsx"
    : type.includes("mermaid") ? ".mmd"
    : type.includes("markdown") ? ".md"
    : extByLang[lang] ?? ".txt";
  const base = (artifact.id || artifact.title || `artifact-${index + 1}`)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || `artifact-${index + 1}`;
  // Only an ending that names a kind of file is one: "plan-v2.0" still needs its own.
  return /\.(?:tsx?|[mc]?jsx?|py|html?|css|json|md|svg|mmd|sql|rs|go|sh|txt|csv|xml|ya?ml|toml|java|c|h|cpp|rb|php|swift|kt)$/.test(base) ? base : `${base}${ext}`;
}

export async function saveClaudeChatFiles(
  backend: ClaudeBackend,
  chatId: string,
  destDir: string,
  outputs?: { wiggleFiles: string[]; artifacts: ClaudeArtifact[] },
  signal?: AbortSignal,
): Promise<{ saved: string[]; failed: string[] }> {
  const found = outputs ?? (await backend.chatOutputs(chatId, signal, { recent: true }));
  const saved: string[] = [];
  const failed: string[] = [];
  const writeOutput = (rawName: string, data: Buffer | string) => {
    const clean = path.basename(rawName);
    const name = clean && clean !== "." && clean !== ".." ? clean : "file";
    const ext = path.extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    fs.mkdirSync(destDir, { recursive: true });
    for (let n = 1; ; n++) {
      const file = path.join(destDir, n === 1 ? name : `${stem}-${n}${ext}`);
      try {
        fs.writeFileSync(file, data, { flag: "wx" });
        saved.push(file);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  };

  for (const sandboxPath of found.wiggleFiles) {
    try {
      const dl = await backend.downloadWiggleFile(chatId, sandboxPath, signal);
      writeOutput(dl.name, dl.data);
    } catch (err) {
      failed.push(`${sandboxPath} (${(err as Error).message})`);
    }
  }
  for (const [i, art] of found.artifacts.entries()) {
    if (!art.content) continue;
    const name = artifactFileName(art, i);
    try {
      writeOutput(name, art.content);
    } catch (err) {
      failed.push(`${name} (${(err as Error).message})`);
    }
  }
  return { saved, failed };
}

export async function executeClaudeAccountTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const backend = context?.backend;
  if (!(backend instanceof ClaudeBackend)) return { ok: false, output: `${name} requires the Claude backend.` };
  try {
    if (name === "claude_projects") return await projectsTool(args, backend, cwd, context, signal);
    if (name === "claude_account") return await accountTool(args, backend, signal);
    return await chatsTool(args, backend, cwd, context, signal);
  } catch (err) {
    return { ok: false, output: `${name} failed: ${(err as Error).message}` };
  }
}

async function accountTool(args: Record<string, unknown>, backend: ClaudeBackend, signal?: AbortSignal): Promise<ToolExecutionResult> {
  switch (args.action) {
    case "models": {
      const models = await backend.listModels();
      return {
        ok: true,
        output: models.map((m) => `${m.id}: ${m.name}${m.description ? ` (${m.description})` : ""}`).join("\n"),
      };
    }
    case "memories": {
      const mem = await backend.memory(signal);
      if (!mem.memory) return { ok: true, output: "Claude has no saved memory for this account." };
      return {
        ok: true,
        output: `Claude memory${mem.updatedAt ? ` (updated ${time(mem.updatedAt)})` : ""}:\n${mem.memory}`,
      };
    }
    case "preferences": {
      const prefs = await backend.preferences(signal);
      if (!prefs.workFunction && !prefs.conversationPreferences && !prefs.coworkInstructions) {
        return { ok: true, output: "The account has no custom conversation preferences." };
      }
      const lines = [
        prefs.workFunction ? `Role: ${prefs.workFunction}` : "",
        prefs.conversationPreferences ? `Conversation preferences:\n${prefs.conversationPreferences}` : "",
        prefs.coworkInstructions ? `Cowork instructions:\n${prefs.coworkInstructions}` : "",
      ].filter(Boolean);
      return { ok: true, output: lines.join("\n\n") };
    }
    case "skills": {
      const skills = await backend.skills(signal);
      if (skills.length === 0) return { ok: true, output: "No Claude skills found." };
      return {
        ok: true,
        output: skills
          .map((s) => `${s.id}  [${s.enabled ? "enabled" : "disabled"}]  ${s.name}${s.description ? ` - ${s.description.slice(0, 100)}` : ""}`)
          .join("\n"),
      };
    }
    case "connectors": {
      const connectors = await backend.connectors(signal);
      if (connectors.length === 0) return { ok: true, output: "No remote MCP connectors configured on this Claude account." };
      return {
        ok: true,
        output: connectors.map((c) => `${c.name} [${c.connected ? "connected" : "disconnected"}]${c.url ? `  ${c.url}` : ""}`).join("\n"),
      };
    }
    case "styles": {
      const styles = await backend.styles(signal);
      if (styles.length === 0) return { ok: true, output: "No custom writing styles configured." };
      return {
        ok: true,
        output: styles.map((s) => `${s.id}  ${s.name}${s.custom ? " [custom]" : ""}`).join("\n"),
      };
    }
    default:
      return { ok: true, output: formatLimits(await backend.getUsageLimits(signal)) };
  }
}

async function chatsTool(
  args: Record<string, unknown>,
  backend: ClaudeBackend,
  cwd: string,
  context: ToolExecutionContext | undefined,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "");
  if (action === "list") {
    const page = typeof args.page === "number" ? args.page : 1;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const chats = (await backend.listChats({ page, signal, archived: args.archived === true })).filter(
      (c) => !query || c.title.toLowerCase().includes(query),
    );
    if (chats.length === 0) {
      return { ok: true, output: query ? `No chats on page ${page} match "${query}".` : `No chats on page ${page}.` };
    }
    return {
      ok: true,
      output: chats
        .map((c) => `${c.id}  ${c.pinned ? "[starred] " : ""}${c.title}${c.updatedAt ? `  (${time(c.updatedAt * 1000)})` : ""}`)
        .join("\n"),
    };
  }

  const chatId = chatIdArg(args, context);
  // Neither call fails for an id that names no chat: each would report a change that did not happen.
  if ((action === "delete" || action === "unshare") && !chatId.startsWith(CLAUDE_NEW_CHAT_PREFIX) && !CLAUDE_UUID.test(claudeUuid(chatId))) {
    return { ok: false, output: `Not a Claude chat id: ${chatId}.` };
  }
  switch (action) {
    case "read": {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const history = await backend.getChatHistory(chatId, { turns: limit });
      const body = history.messages
        .map((m) => `## ${m.role === "user" ? "User" : `Claude${m.model ? ` (${m.model})` : ""}`}\n${m.content}`)
        .join("\n\n");
      return { ok: true, output: `${history.title || chatId} (${claudeChatUrl(chatId)})\n\n${body}` };
    }
    case "files": {
      const outputs = await backend.chatOutputs(chatId, signal, { recent: true });
      if (!outputs.wiggleFiles.length && !outputs.artifacts.length) {
        return {
          ok: true,
          output: `No generated files or artifacts in the chat's recent replies.${outputs.text ? `\nReply: ${outputs.text.slice(0, 300)}` : ""}`,
        };
      }
      const dir = path.join(cwd, "claude-files");
      const { saved, failed } = await saveClaudeChatFiles(backend, chatId, dir, outputs, signal);
      const lines = [
        ...(saved.length ? [`Saved:\n${saved.join("\n")}`] : []),
        ...(failed.length ? [`Could not download:\n${failed.join("\n")}`] : []),
      ];
      return { ok: saved.length > 0, output: lines.join("\n\n") || "No files could be downloaded." };
    }
    case "rename": {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) return { ok: false, output: "title is required for rename." };
      await backend.updateChat(chatId, { title }, signal);
      return { ok: true, output: `Renamed ${chatId} to "${title}".` };
    }
    case "pin":
    case "unpin":
      await backend.updateChat(chatId, { pinned: action === "pin" }, signal);
      return { ok: true, output: `${action === "pin" ? "Starred" : "Unstarred"} ${chatId}.` };
    case "archive":
    case "unarchive":
      if (action === "archive" && chatId === context?.chatId) {
        return { ok: false, output: "Refusing to archive the chat this session is using." };
      }
      await backend.updateChat(chatId, { archived: action === "archive" }, signal);
      return { ok: true, output: `${action === "archive" ? "Archived" : "Restored"} ${chatId}.` };
    case "move_project": {
      // Leaving a project is asked for by "", never by leaving the field out.
      if (typeof args.project_id !== "string") return { ok: false, output: "project_id is required: a project, or \"\" to take the chat out of its project." };
      const rawProj = typeof args.project_id === "string" ? args.project_id.trim() : "";
      const targetProj = rawProj === "current" ? context?.projectId ?? "" : rawProj;
      if (rawProj === "current" && !targetProj) return { ok: false, output: "This session is not bound to a project." };
      await backend.updateChat(chatId, { projectId: targetProj ? claudeProjectId(targetProj) : null }, signal);
      return {
        ok: true,
        output: targetProj ? `Moved ${chatId} to project ${claudeProjectId(targetProj)}.` : `Removed ${chatId} from its project.`,
      };
    }
    case "share":
      return { ok: true, output: `Public link: ${await backend.shareChat(chatId, signal)}` };
    case "unshare":
      return { ok: true, output: (await backend.unshareChat(chatId, signal)) ? "Deleted the public share link." : "This chat has no public share link." };
    case "delete":
      if (chatId === context?.chatId) return { ok: false, output: "Refusing to delete the chat this session is using." };
      await backend.deleteChat(chatId, signal);
      return { ok: true, output: `Deleted ${chatId}.` };
    default:
      return { ok: false, output: `Unknown action "${action}".` };
  }
}

const MAX_DOC_BYTES = 2 * 1024 * 1024;

/** A file's text, or undefined when its bytes are not UTF-8 text (a PDF, an image, an archive). */
function textOf(data: Buffer): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return undefined;
  }
}

async function projectsTool(
  args: Record<string, unknown>,
  backend: ClaudeBackend,
  cwd: string,
  context: ToolExecutionContext | undefined,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "");
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const id = () => {
    const raw = text(args.project_id);
    const value = raw === "current" || !raw ? context?.projectId ?? "" : raw;
    if (!value) throw new Error("project_id is required.");
    return claudeProjectId(value);
  };
  const link = (projectId: string) => `https://claude.ai/project/${projectId}`;
  const chatLines = (chats: Array<{ id: string; title: string }>) =>
    chats.map((c) => `${c.id}  ${c.title}`).join("\n") || "No chats in this project.";
  const docLines = (docs: Array<{ id: string; fileName: string; tokenCount?: number }>) =>
    docs.map((d) => `${d.id}  ${d.fileName}${d.tokenCount ? `  (~${d.tokenCount} tokens)` : ""}`).join("\n") || "No knowledge documents.";

  switch (action) {
    case "list": {
      const list = await api.listProjects(backend, signal);
      return {
        ok: true,
        output:
          list.map((p) => `${p.id}  ${p.name}${p.instruction ? `  (instructions: ${p.instruction.slice(0, 60)})` : ""}`).join("\n") ||
          "No projects.",
      };
    }
    case "get": {
      const pid = id();
      const [p, chats, docs] = await Promise.all([
        api.getProject(backend, pid, signal),
        api.listProjectChats(backend, pid, 1, signal),
        backend.listProjectDocs(pid, signal).catch((err: Error) => err),
      ]);
      return {
        ok: true,
        output: `${p.name} [${p.id}]\nInstructions: ${p.instruction || "(none)"}\nOpen: ${link(p.id)}\n\nKnowledge documents:\n${docs instanceof Error ? `Could not be read: ${docs.message}` : docLines(docs)}\n\nChats:\n${chatLines(chats)}`,
      };
    }
    case "list_chats": {
      const page = typeof args.page === "number" ? args.page : 1;
      return { ok: true, output: chatLines(await api.listProjectChats(backend, id(), page, signal)) };
    }
    case "docs": {
      return { ok: true, output: docLines(await backend.listProjectDocs(id(), signal)) };
    }
    case "add_doc": {
      const pid = id();
      const added: string[] = [];
      const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string" && Boolean(p.trim())) : [];
      // Every file is read and checked before the first is added, so a mistake in the list adds none of it.
      const files: Array<{ name: string; content: string }> = [];
      for (const rel of paths) {
        const resolved = path.resolve(cwd, rel.trim());
        const stat = fs.statSync(resolved, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) return { ok: false, output: `File not found: ${resolved}` };
        if (stat.size === 0 || stat.size > MAX_DOC_BYTES) {
          return { ok: false, output: `File ${path.basename(resolved)} must be between 1 byte and 2 MiB.` };
        }
        const content = textOf(fs.readFileSync(resolved));
        if (content === undefined) return { ok: false, output: `File ${path.basename(resolved)} is not a text file (UTF-8).` };
        files.push({ name: path.basename(resolved), content });
      }
      for (const file of files) {
        const doc = await backend.addProjectDoc(pid, file.name, file.content, signal);
        added.push(`${doc.id}  ${doc.fileName}`);
      }
      if (typeof args.text === "string" && args.text.trim()) {
        const title = text(args.title) || "notes.md";
        const doc = await backend.addProjectDoc(pid, title, args.text, signal);
        added.push(`${doc.id}  ${doc.fileName}`);
      }
      if (added.length === 0) return { ok: false, output: "Pass paths or text to add_doc." };
      return { ok: true, output: `Added to project ${pid}:\n${added.join("\n")}` };
    }
    case "remove_doc": {
      const pid = id();
      const target = text(args.doc);
      if (!target) return { ok: false, output: "doc (id or file name) is required for remove_doc." };
      const docs = await backend.listProjectDocs(pid, signal);
      // By id, then the exact name, then in any case; a name two documents share does not pick one.
      const byId = docs.filter((d) => d.id === target);
      const exact = docs.filter((d) => d.fileName === target);
      const named = byId.length ? byId : exact.length ? exact : docs.filter((d) => d.fileName.toLowerCase() === target.toLowerCase());
      if (named.length > 1) {
        return { ok: false, output: `${named.length} documents are called "${target}"; name one by id:\n${named.map((d) => `${d.id}  ${d.fileName}`).join("\n")}` };
      }
      const match = named[0];
      if (!match) return { ok: false, output: `Document "${target}" was not found in project ${pid}.` };
      await backend.removeProjectDoc(pid, match.id, signal);
      return { ok: true, output: `Removed ${match.fileName} [${match.id}] from project ${pid}.` };
    }
    case "create": {
      if (!text(args.name)) return { ok: false, output: "name is required for create." };
      const created = await api.createProject(backend, { name: text(args.name), instruction: text(args.instructions) }, signal);
      return { ok: true, output: `Created project ${text(args.name)} [${created}]: ${link(created)}` };
    }
    case "update":
      await api.updateProject(
        backend,
        id(),
        {
          ...(text(args.name) ? { name: text(args.name) } : {}),
          ...(typeof args.instructions === "string" ? { instruction: args.instructions } : {}),
        },
        signal,
      );
      return { ok: true, output: "Updated the project." };
    case "delete": {
      const target = id();
      // The session's project may have been given as a link.
      if (context?.projectId && claudeProjectId(context.projectId) === target) return { ok: false, output: "Refusing to delete the project this session works in." };
      await api.deleteProject(backend, target, signal);
      return { ok: true, output: `Deleted project ${target}.` };
    }
    default:
      return { ok: false, output: `Unknown action "${action}".` };
  }
}
