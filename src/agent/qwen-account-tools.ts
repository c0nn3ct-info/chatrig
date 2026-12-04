import fs from "node:fs";
import path from "node:path";
import type { QwenBackend, QwenChatSummary, QwenUploadedFile } from "../qwen/protocol.js";
import * as api from "../qwen/workspace-api.js";
import type { ToolExecutionContext, ToolExecutionResult, ToolKind, ToolSpec } from "./tools.js";

// Agent tools for the user's chat.qwen.ai account: projects (knowledge bases
// with instructions and files), chat management, memory and the asset library.

const PROJECT_READ_ACTIONS = new Set(["list", "get", "list_chats"]);
const CHAT_READ_ACTIONS = new Set(["search", "list", "pinned", "archived", "read"]);
const MAX_PROJECT_FILE_BYTES = 50 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".pdf": "application/pdf", ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain",
  ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".htm": "text/html",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".py": "text/x-python", ".ts": "text/plain", ".js": "text/javascript", ".css": "text/css",
  ".java": "text/x-java", ".go": "text/plain", ".rs": "text/plain", ".yaml": "text/plain", ".yml": "text/plain",
};

export const QWEN_ACCOUNT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "qwen_projects",
    kind: "execute",
    description:
      "Manage chat.qwen.ai Projects: shared knowledge bases with a custom instruction and files that every chat inside the project uses. " +
      "Read actions: list, get (instruction, files, chats), list_chats. Changes: create, update (name/instruction), delete, " +
      "add_files (upload local files into the project), remove_files, move_chats (into project_id, or out of projects with project_id \"\"). " +
      "Use project_id \"current\" for the session project and chat id \"current\" for this chat. To query project knowledge use ask_qwen with project_id.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete", "add_files", "remove_files", "move_chats"] },
        project_id: { type: "string" },
        name: { type: "string" },
        instruction: { type: "string", description: "Custom instruction applied to every chat in the project." },
        paths: { type: "array", items: { type: "string" }, description: "Local files to upload for add_files." },
        file_ids: { type: "array", items: { type: "string" }, description: "Project file ids for remove_files." },
        chat_ids: { type: "array", items: { type: "string" }, description: "Chat ids for move_chats." },
        page: { type: "integer", minimum: 1 },
      },
      required: ["action"],
    },
  },
  {
    name: "qwen_chats",
    kind: "execute",
    description:
      "Manage chat.qwen.ai chats. Read actions: search (full-text over all chats), list (optionally one project), pinned, archived, " +
      "read (messages of a chat). Changes: rename, pin, unpin, archive, unarchive, clone, delete. Use chat_id \"current\" for this chat.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["search", "list", "pinned", "archived", "read", "rename", "pin", "unpin", "archive", "unarchive", "clone", "delete"] },
        chat_id: { type: "string" },
        query: { type: "string", description: "Search text for search." },
        title: { type: "string", description: "New title for rename." },
        project_id: { type: "string", description: "Limit list to a project." },
        page: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Messages to return for read (latest first window, default 20)." },
      },
      required: ["action"],
    },
  },
  {
    name: "qwen_account",
    kind: "read",
    description:
      "Read the chat.qwen.ai account: memories (what Qwen remembers about the user), settings (memory and built-in tool switches), " +
      "library (generated files, images, videos, podcasts, slides, reports; filter with type and paginate with cursor).",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["memories", "settings", "library"] },
        type: {
          enum: ["all", "pdf", "web_dev", "image", "video", "podcast", "report", "docx", "md", "txt", "json", "python", "css", "java", "html", "xlsx", "ppt"],
        },
        cursor: { type: "string" },
      },
      required: ["action"],
    },
  },
];

export function isQwenAccountTool(name: string): boolean {
  return QWEN_ACCOUNT_TOOL_SPECS.some((spec) => spec.name === name);
}

/** Read-only actions are classified as `read` so they follow the workspace read policy. */
export function describeQwenAccountCall(name: string, args: Record<string, unknown>): { title: string; kind: ToolKind } {
  const action = typeof args.action === "string" ? args.action : "";
  const target = [args.project_id, args.chat_id, args.query, args.name, args.title]
    .find((value) => typeof value === "string" && value.trim()) as string | undefined;
  const suffix = target ? `: ${target.length > 48 ? `${target.slice(0, 45)}...` : target}` : "";
  const label = name === "qwen_projects" ? "Qwen project" : name === "qwen_chats" ? "Qwen chats" : "Qwen account";
  const readOnly = name === "qwen_account" ||
    (name === "qwen_projects" ? PROJECT_READ_ACTIONS : CHAT_READ_ACTIONS).has(action);
  return { title: `${label} ${action || "?"}${suffix}`, kind: readOnly ? "read" : "execute" };
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()) : [];
const date = (sec?: number): string => (sec ? new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") : "-");
const pageOf = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 1);

function chatLines(chats: QwenChatSummary[], empty: string): string {
  if (chats.length === 0) return empty;
  return chats.map((chat) => {
    const flags = [chat.chatType, chat.pinned ? "pinned" : "", chat.projectId ? `project ${chat.projectId}` : ""].filter(Boolean).join(", ");
    return `- ${chat.title} [${chat.id}] (${flags}; updated ${date(chat.updatedAt)})`;
  }).join("\n");
}

function resolveProjectId(raw: unknown, context?: ToolExecutionContext, allowEmpty = false): string {
  const value = text(raw);
  if (value === "current") {
    if (!context?.projectId) throw new Error("This session is not bound to a Qwen project. Pass an explicit project_id.");
    return context.projectId;
  }
  if (!value && !allowEmpty) throw new Error("'project_id' is required.");
  return value;
}

function resolveChatId(raw: unknown, context?: ToolExecutionContext): string {
  const value = text(raw);
  if (value === "current") {
    if (!context?.chatId) throw new Error("There is no active Qwen Web chat yet.");
    return context.chatId;
  }
  if (!value) throw new Error("'chat_id' is required.");
  return value;
}

async function uploadLocalFiles(
  cwd: string,
  paths: string[],
  backend: QwenBackend,
  signal?: AbortSignal,
): Promise<QwenUploadedFile[]> {
  if (!backend.uploadFile) throw new Error("This backend does not support file uploads.");
  const uploads: QwenUploadedFile[] = [];
  for (const entry of paths) {
    signal?.throwIfAborted();
    const absPath = path.isAbsolute(entry) ? path.normalize(entry) : path.resolve(cwd, entry);
    const stat = fs.statSync(absPath, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`File not found: ${absPath}`);
    if (stat.size === 0 || stat.size > MAX_PROJECT_FILE_BYTES) {
      throw new Error(`File must be between 1 byte and 50 MB: ${absPath}`);
    }
    const mime = MIME_BY_EXT[path.extname(absPath).toLowerCase()] ?? "text/plain";
    uploads.push(await backend.uploadFile({ name: path.basename(absPath), mime, data: fs.readFileSync(absPath), signal }));
  }
  return uploads;
}

async function projectsTool(
  cwd: string,
  args: Record<string, unknown>,
  backend: QwenBackend,
  context?: ToolExecutionContext,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = text(args.action);
  switch (action) {
    case "list": {
      const projects = await api.listProjects(backend, signal);
      if (projects.length === 0) return { ok: true, output: "No Qwen projects." };
      return {
        ok: true,
        output: projects.map((project) => {
          const current = project.id === context?.projectId ? " (session project)" : "";
          const instruction = project.instruction ? ` — instruction: ${project.instruction.replace(/\s+/g, " ").slice(0, 120)}` : "";
          return `- ${project.name} [${project.id}]${current}${instruction}`;
        }).join("\n"),
      };
    }
    case "get": {
      const id = resolveProjectId(args.project_id, context);
      // Sequential: concurrent first calls can race the browser tab setup and token refresh.
      const project = await api.getProject(backend, id, signal);
      const files = await api.listProjectFiles(backend, id, signal);
      const chats = await api.listProjectChats(backend, id, 1, signal);
      return {
        ok: true,
        output: [
          `Project: ${project.name} [${project.id}] (updated ${date(project.updatedAt)})`,
          `Instruction:\n${project.instruction || "(none)"}`,
          `Files (${files.length}):`,
          ...files.map((file) => `- ${file.name} [${file.id}] ${file.fileType ?? ""} ${file.size ?? "?"} bytes`),
          "Chats:",
          chatLines(chats, "(none)"),
          `Open: https://chat.qwen.ai/p/${project.id}`,
        ].join("\n"),
      };
    }
    case "list_chats": {
      const id = resolveProjectId(args.project_id, context);
      return { ok: true, output: chatLines(await api.listProjectChats(backend, id, pageOf(args.page), signal), "No chats in this project page.") };
    }
    case "create": {
      const id = await api.createProject(backend, { name: text(args.name), instruction: typeof args.instruction === "string" ? args.instruction : "" }, signal);
      const files = strings(args.paths);
      if (files.length > 0) await api.addProjectFiles(backend, id, await uploadLocalFiles(cwd, files, backend, signal), signal);
      return { ok: true, output: `Created project ${text(args.name)} [${id}]${files.length ? ` with ${files.length} file(s)` : ""}.\nOpen: https://chat.qwen.ai/p/${id}` };
    }
    case "update": {
      const id = resolveProjectId(args.project_id, context);
      await api.updateProject(backend, id, {
        name: typeof args.name === "string" ? args.name : undefined,
        instruction: typeof args.instruction === "string" ? args.instruction : undefined,
      }, signal);
      return { ok: true, output: `Updated project ${id}.` };
    }
    case "delete": {
      const id = resolveProjectId(args.project_id, context);
      await api.deleteProject(backend, id, signal);
      return { ok: true, output: `Deleted project ${id}. Its chats were kept.` };
    }
    case "add_files": {
      const id = resolveProjectId(args.project_id, context);
      const files = strings(args.paths);
      if (files.length === 0) return { ok: false, output: "Pass local file paths in 'paths'." };
      const uploads = await uploadLocalFiles(cwd, files, backend, signal);
      await api.addProjectFiles(backend, id, uploads, signal);
      return { ok: true, output: `Added to project ${id}:\n${uploads.map((upload) => `- ${upload.name} [${upload.id}]`).join("\n")}` };
    }
    case "remove_files": {
      const id = resolveProjectId(args.project_id, context);
      const ids = strings(args.file_ids);
      await api.removeProjectFiles(backend, id, ids, signal);
      return { ok: true, output: `Removed ${ids.length} file(s) from project ${id}.` };
    }
    case "move_chats": {
      const id = resolveProjectId(args.project_id, context, true);
      const chatIds = strings(args.chat_ids).map((chatId) => resolveChatId(chatId, context));
      await api.moveChatsToProject(backend, id, chatIds, signal);
      return { ok: true, output: id ? `Moved ${chatIds.length} chat(s) into project ${id}.` : `Moved ${chatIds.length} chat(s) out of projects.` };
    }
    default:
      return { ok: false, output: `Unknown qwen_projects action '${action}'.` };
  }
}

async function chatsTool(
  args: Record<string, unknown>,
  backend: QwenBackend,
  context?: ToolExecutionContext,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = text(args.action);
  switch (action) {
    case "search": {
      const hits = await api.searchChats(backend, text(args.query), pageOf(args.page), signal);
      if (hits.length === 0) return { ok: true, output: "No matching chats." };
      return {
        ok: true,
        output: hits.map((hit) => `- ${hit.title} [${hit.id}] (${date(hit.updatedAt)})${hit.snippet ? `\n  > ${hit.snippet.replace(/\s+/g, " ").slice(0, 200)}` : ""}`).join("\n"),
      };
    }
    case "list": {
      const projectId = text(args.project_id) ? resolveProjectId(args.project_id, context) : "";
      const chats = projectId
        ? await api.listProjectChats(backend, projectId, pageOf(args.page), signal)
        : await backend.listChats?.({ page: pageOf(args.page) }) ?? [];
      return { ok: true, output: chatLines(chats, "No chats on this page.") };
    }
    case "pinned":
      return { ok: true, output: chatLines(await api.listPinnedChats(backend, signal), "No pinned chats.") };
    case "archived":
      return { ok: true, output: chatLines(await api.listArchivedChats(backend, signal), "No archived chats.") };
    case "read": {
      if (!backend.getChatHistory) return { ok: false, output: "This backend cannot read chat history." };
      const history = await backend.getChatHistory(resolveChatId(args.chat_id, context));
      const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(100, Math.trunc(args.limit)) : 20;
      const messages = history.messages.slice(-limit);
      const body = messages.map((message) => {
        const extras = [...(message.images ?? []), ...(message.files ?? []).map((file) => file.name)].join(", ");
        return `## ${message.role}${message.model ? ` (${message.model})` : ""}\n${message.content.slice(0, 6000)}${extras ? `\n[attachments: ${extras}]` : ""}`;
      }).join("\n\n");
      const header = `Chat: ${history.title} [${history.chatId}] (${history.chatType}, ${history.messages.length} messages, showing last ${messages.length})`;
      return { ok: true, output: `${header}\n\n${body}`.slice(0, 40_000) };
    }
    case "rename": {
      const id = resolveChatId(args.chat_id, context);
      await api.renameChat(backend, id, text(args.title), signal);
      return { ok: true, output: `Renamed chat ${id}.` };
    }
    case "pin":
    case "unpin": {
      const id = resolveChatId(args.chat_id, context);
      await api.setChatPinned(backend, id, action === "pin", signal);
      return { ok: true, output: `Chat ${id} ${action === "pin" ? "pinned" : "unpinned"}.` };
    }
    case "archive":
    case "unarchive": {
      const id = resolveChatId(args.chat_id, context);
      await api.setChatArchived(backend, id, action === "archive", signal);
      return { ok: true, output: `Chat ${id} ${action === "archive" ? "archived" : "restored from archive"}.` };
    }
    case "clone": {
      const clone = await api.cloneChat(backend, resolveChatId(args.chat_id, context), signal);
      return { ok: true, output: `Cloned into ${clone.title || "chat"} [${clone.id}]: https://chat.qwen.ai/c/${clone.id}` };
    }
    case "delete": {
      const id = resolveChatId(args.chat_id, context);
      if (id === context?.chatId) return { ok: false, output: "Refusing to delete the chat this session is using." };
      await api.deleteChat(backend, id, signal);
      return { ok: true, output: `Deleted chat ${id}.` };
    }
    default:
      return { ok: false, output: `Unknown qwen_chats action '${action}'.` };
  }
}

async function accountTool(
  args: Record<string, unknown>,
  backend: QwenBackend,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = text(args.action);
  switch (action) {
    case "memories": {
      const { total, memories } = await api.listMemories(backend, signal);
      if (memories.length === 0) return { ok: true, output: "Qwen has no saved memories." };
      return { ok: true, output: [`Saved memories: ${total}`, ...memories.map((memory) => `- [${memory.id}] ${memory.content}`)].join("\n") };
    }
    case "settings": {
      const settings = await api.getAccountSettings(backend, signal);
      const summary = {
        memory: settings.memory,
        builtin_tools: settings.mcp,
        voice: (settings.tts_speaker_v2 as { speaker?: unknown } | undefined)?.speaker,
        language: (settings.ui as { language?: unknown } | undefined)?.language,
      };
      return { ok: true, output: JSON.stringify(summary, null, 2) };
    }
    case "library": {
      const page = await api.listLibrary(backend, { type: text(args.type) || undefined, cursor: text(args.cursor) || undefined }, signal);
      if (page.items.length === 0) return { ok: true, output: "The library page is empty." };
      const lines = page.items.map((item) => `- ${JSON.stringify(item).slice(0, 400)}`);
      if (page.hasMore && page.cursor) lines.push(`More results: cursor=${page.cursor}`);
      return { ok: true, output: lines.join("\n").slice(0, 40_000) };
    }
    default:
      return { ok: false, output: `Unknown qwen_account action '${action}'.` };
  }
}

export async function executeQwenAccountTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const backend = context?.backend;
  if (!backend?.apiRequest) {
    return { ok: false, output: `${name} requires the Qwen Web browser backend.` };
  }
  try {
    if (name === "qwen_projects") return await projectsTool(cwd, args, backend, context, signal);
    if (name === "qwen_chats") return await chatsTool(args, backend, context, signal);
    return await accountTool(args, backend, signal);
  } catch (err) {
    return { ok: false, output: `${name} failed: ${(err as Error).message}` };
  }
}
