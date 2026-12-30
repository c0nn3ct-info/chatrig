import { randomUUID } from "node:crypto";
import { QwenApiError } from "../errors.js";
import {
  asCompletionFile,
  parseChatsResponse,
  type QwenApiMethod,
  type QwenBackend,
  type QwenChatSummary,
  type QwenUploadedFile,
} from "./protocol.js";

// Typed wrappers over the chat.qwen.ai `/api/v2` endpoints the web client uses
// for projects, chat management, memory and the asset library.

export interface QwenProject {
  id: string;
  name: string;
  icon: string;
  instruction: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface QwenProjectFile {
  id: string;
  name: string;
  size?: number;
  fileType?: string;
  url?: string;
  updatedAt?: number;
}

export interface QwenChatSearchHit extends QwenChatSummary {
  snippet?: string;
  messageId?: string;
}

export interface QwenMemory {
  id: string;
  content: string;
  updatedAt?: number;
}

export interface QwenLibraryPage {
  items: Array<Record<string, unknown>>;
  cursor: string | null;
  hasMore: boolean;
}

type Json = Record<string, unknown>;

const enc = encodeURIComponent;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

function call(
  backend: QwenBackend,
  method: QwenApiMethod,
  apiPath: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!backend.apiRequest) {
    throw new QwenApiError("This backend does not support the Qwen Web account API.");
  }
  return backend.apiRequest(method, `/api/v2${apiPath}`, body, signal);
}

function requireId(value: string, label: string): string {
  const id = value.trim();
  // "." and ".." leave the address of the whole collection: DELETE /chats/. would delete every chat.
  if (!id || id === "." || id === ".." || /[/?#\s]/.test(id)) throw new QwenApiError(`A valid ${label} is required.`);
  return id;
}

function parseProject(raw: unknown): QwenProject {
  const p = obj(raw);
  return {
    id: str(p.id),
    name: str(p.name),
    icon: str(p.icon),
    instruction: str(p.custom_instruction),
    createdAt: num(p.created_at),
    updatedAt: num(p.updated_at),
  };
}

function parseProjectFile(raw: unknown): QwenProjectFile {
  const f = obj(raw);
  return {
    id: str(f.file_id) || str(f.id),
    name: str(f.file_name) || str(f.name),
    size: num(f.size),
    fileType: str(f.file_type) || undefined,
    url: str(f.path) || str(f.url) || undefined,
    updatedAt: num(f.updated_at),
  };
}

// ---------- Projects ----------

export async function listProjects(backend: QwenBackend, signal?: AbortSignal): Promise<QwenProject[]> {
  if (backend.projectsApi) return backend.projectsApi.list(signal);
  const data = await call(backend, "GET", "/projects/", undefined, signal);
  return Array.isArray(data) ? data.map(parseProject).filter((p) => p.id) : [];
}

export async function getProject(backend: QwenBackend, projectId: string, signal?: AbortSignal): Promise<QwenProject> {
  const id = requireId(projectId, "project_id");
  if (backend.projectsApi) return backend.projectsApi.get(id, signal);
  return parseProject(await call(backend, "GET", `/projects/${enc(id)}`, undefined, signal));
}

export async function createProject(
  backend: QwenBackend,
  input: { name: string; instruction?: string; icon?: string },
  signal?: AbortSignal,
): Promise<string> {
  const name = input.name.trim();
  if (!name) throw new QwenApiError("Project name is required.");
  if (backend.projectsApi) return backend.projectsApi.create({ name, instruction: input.instruction }, signal);
  const data = obj(await call(backend, "POST", "/projects/", {
    name,
    icon: input.icon ?? "",
    custom_instruction: input.instruction ?? "",
  }, signal));
  const id = str(data.id);
  if (!id) throw new QwenApiError("Qwen Web did not return the new project id.");
  return id;
}

export async function updateProject(
  backend: QwenBackend,
  projectId: string,
  changes: { name?: string; instruction?: string; icon?: string },
  signal?: AbortSignal,
): Promise<void> {
  const id = requireId(projectId, "project_id");
  if (backend.projectsApi) return backend.projectsApi.update(id, changes, signal);
  const body: Json = {};
  if (changes.name !== undefined) {
    if (!changes.name.trim()) throw new QwenApiError("Project name cannot be empty.");
    body.name = changes.name.trim();
  }
  if (changes.instruction !== undefined) body.custom_instruction = changes.instruction;
  if (changes.icon !== undefined) body.icon = changes.icon;
  if (Object.keys(body).length === 0) throw new QwenApiError("Nothing to update: pass name, instruction or icon.");
  await call(backend, "PUT", `/projects/${enc(id)}`, body, signal);
}

export async function deleteProject(backend: QwenBackend, projectId: string, signal?: AbortSignal): Promise<void> {
  const id = requireId(projectId, "project_id");
  if (backend.projectsApi) return backend.projectsApi.remove(id, signal);
  await call(backend, "DELETE", `/projects/${enc(id)}`, undefined, signal);
}

export async function listProjectFiles(
  backend: QwenBackend,
  projectId: string,
  signal?: AbortSignal,
): Promise<QwenProjectFile[]> {
  const id = requireId(projectId, "project_id");
  const data = obj(await call(backend, "GET", `/projects/${enc(id)}/files`, undefined, signal));
  return Array.isArray(data.files) ? data.files.map(parseProjectFile).filter((f) => f.id) : [];
}

/** Attaches already uploaded (and, for documents, parsed) files to a project knowledge base. */
export async function addProjectFiles(
  backend: QwenBackend,
  projectId: string,
  uploads: QwenUploadedFile[],
  signal?: AbortSignal,
): Promise<void> {
  const id = requireId(projectId, "project_id");
  if (uploads.length === 0) return;
  const items = uploads.map((upload) => ({
    ...asCompletionFile(upload),
    uploadStatus: "success",
    greenNet: "success",
    itemId: randomUUID(),
  }));
  await call(backend, "PUT", `/projects/${enc(id)}`, { add_files: items, delete_files: [] }, signal);
}

export async function removeProjectFiles(
  backend: QwenBackend,
  projectId: string,
  fileIds: string[],
  signal?: AbortSignal,
): Promise<void> {
  const id = requireId(projectId, "project_id");
  const ids = fileIds.map((fileId) => requireId(fileId, "file id"));
  if (ids.length === 0) throw new QwenApiError("Pass at least one file id.");
  await call(backend, "PUT", `/projects/${enc(id)}`, { add_files: [], delete_files: ids }, signal);
}

export async function listProjectChats(
  backend: QwenBackend,
  projectId: string,
  page = 1,
  signal?: AbortSignal,
): Promise<QwenChatSummary[]> {
  const id = requireId(projectId, "project_id");
  if (backend.projectsApi) return backend.projectsApi.chats(id, page, signal);
  const pageNum = Math.max(1, Math.trunc(page));
  return parseChatsResponse(await call(backend, "GET", `/chats/?project_id=${enc(id)}&page=${pageNum}`, undefined, signal));
}

/** Moves chats into a project; an empty project id moves them out of any project. */
export async function moveChatsToProject(
  backend: QwenBackend,
  projectId: string,
  chatIds: string[],
  signal?: AbortSignal,
): Promise<void> {
  const target = projectId.trim() ? requireId(projectId, "project_id") : "";
  const ids = chatIds.map((chatId) => requireId(chatId, "chat id"));
  if (ids.length === 0) throw new QwenApiError("Pass at least one chat id.");
  await call(backend, "POST", "/projects/add_chat", { chat_ids: ids, project_id: target }, signal);
}

// ---------- Chats ----------

export async function searchChats(
  backend: QwenBackend,
  text: string,
  page = 1,
  signal?: AbortSignal,
): Promise<QwenChatSearchHit[]> {
  const query = text.trim();
  if (!query) throw new QwenApiError("Search text is required.");
  const pageNum = Math.max(1, Math.trunc(page));
  const data = await call(backend, "GET", `/chats/search?text=${enc(query)}&page=${pageNum}`, undefined, signal);
  const raw = Array.isArray(data) ? data : [];
  const summaries = parseChatsResponse(raw);
  return summaries.map((summary) => {
    const item = obj(raw.find((entry) => obj(entry).id === summary.id));
    return { ...summary, snippet: str(item.content) || undefined, messageId: str(item.message_id) || undefined };
  });
}

export async function listPinnedChats(backend: QwenBackend, signal?: AbortSignal): Promise<QwenChatSummary[]> {
  return parseChatsResponse(await call(backend, "GET", "/chats/pinned", undefined, signal));
}

export async function listArchivedChats(backend: QwenBackend, signal?: AbortSignal): Promise<QwenChatSummary[]> {
  return parseChatsResponse(await call(backend, "GET", "/chats/archived", undefined, signal));
}

export async function renameChat(backend: QwenBackend, chatId: string, title: string, signal?: AbortSignal): Promise<void> {
  const id = requireId(chatId, "chat_id");
  const next = title.trim();
  if (!next) throw new QwenApiError("Chat title cannot be empty.");
  await call(backend, "POST", `/chats/${enc(id)}`, { title: next.slice(0, 200) }, signal);
}

// Pin and archive are server-side toggles that return the updated chat.
async function setChatFlag(
  backend: QwenBackend,
  chatId: string,
  action: "pin" | "archive",
  field: "pinned" | "archived",
  desired: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const id = requireId(chatId, "chat_id");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // The second toggle undoes a wrong first one, so a cancel between them does not stop it.
    const state = obj(await call(backend, "POST", `/chats/${enc(id)}/${action}`, undefined, attempt === 0 ? signal : undefined))[field];
    if (typeof state !== "boolean") return desired;
    if (state === desired) return state;
  }
  throw new QwenApiError(`Could not set ${field}=${desired} for chat ${id}.`);
}

export function setChatPinned(backend: QwenBackend, chatId: string, pinned: boolean, signal?: AbortSignal): Promise<boolean> {
  return setChatFlag(backend, chatId, "pin", "pinned", pinned, signal);
}

export function setChatArchived(backend: QwenBackend, chatId: string, archived: boolean, signal?: AbortSignal): Promise<boolean> {
  return setChatFlag(backend, chatId, "archive", "archived", archived, signal);
}

export async function deleteChat(backend: QwenBackend, chatId: string, signal?: AbortSignal): Promise<void> {
  const id = requireId(chatId, "chat_id");
  if (backend.deleteChat) return backend.deleteChat(id, signal);
  await call(backend, "DELETE", `/chats/${enc(id)}`, undefined, signal);
}

export async function cloneChat(
  backend: QwenBackend,
  chatId: string,
  signal?: AbortSignal,
): Promise<{ id: string; title: string }> {
  const id = requireId(chatId, "chat_id");
  if (backend.cloneChat) return backend.cloneChat(id, signal);
  const data = obj(await call(backend, "POST", `/chats/${enc(id)}/clone`, undefined, signal));
  const cloneId = str(data.id);
  if (!cloneId) throw new QwenApiError("Qwen Web did not return the cloned chat id.");
  return { id: cloneId, title: str(data.title) };
}

// ---------- Account ----------

export async function listMemories(backend: QwenBackend, signal?: AbortSignal): Promise<{ total: number; memories: QwenMemory[] }> {
  const data = obj(await call(backend, "GET", "/memories/", undefined, signal));
  const nodes = Array.isArray(data.memory_nodes) ? data.memory_nodes : [];
  const memories = nodes.map((node) => {
    const m = obj(node);
    return {
      id: str(m.memory_node_id) || str(m.id),
      content: str(m.content) || str(m.memory) || str(m.text) || JSON.stringify(m),
      updatedAt: num(m.updated_at) ?? num(m.created_at),
    };
  });
  return { total: num(data.total) ?? memories.length, memories };
}

export async function getAccountSettings(backend: QwenBackend, signal?: AbortSignal): Promise<Json> {
  return obj(await call(backend, "GET", "/users/user/settings", undefined, signal));
}

export async function listLibrary(
  backend: QwenBackend,
  opts: { type?: string; cursor?: string } = {},
  signal?: AbortSignal,
): Promise<QwenLibraryPage> {
  const params = new URLSearchParams();
  if (opts.type) params.set("type", opts.type);
  if (opts.cursor) params.set("cursor", opts.cursor);
  const query = params.size > 0 ? `?${params}` : "";
  const data = obj(await call(backend, "GET", `/library/list${query}`, undefined, signal));
  return {
    items: Array.isArray(data.items) ? data.items.map(obj) : [],
    cursor: str(data.cursor) || null,
    hasMore: data.has_more === true,
  };
}
