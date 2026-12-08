// Readers for Claude's web API responses: chat lists, conversation trees,
// projects and knowledge docs, memories, account preferences, skills, styles
// and connectors. Read from the signed-in claude.ai tab; turns themselves are
// always sent through the page's composer.

import type { ChatHistory, ChatMessage, ChatSummary } from "../backend/types.js";
import type { QwenProject } from "../qwen/workspace-api.js";
import { claudeModelId } from "./models.js";
import { appendCitationSources, extractInlineArtifacts, type ClaudeArtifact, type ClaudeCitation } from "./stream.js";

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Bare UUID (v4/v7) used by claude.ai conversations and projects. */
export const CLAUDE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Harness prefix on Claude chat ids ("cl_<uuid>"). Colon-free so `parseChatRef`
 * (`<account>:<chatId>`) never splits inside it, and distinct from Qwen Web's
 * bare UUIDv4 ids and Gemini Web's `c_<hex>` ids.
 */
export const CLAUDE_CHAT_PREFIX = "cl_";

/** Prefix of provisional chat ids before the first reply ("claude-new_<uuid>[@<project>]"). */
export const CLAUDE_NEW_CHAT_PREFIX = "claude-new_";

/** Extracts the bare 36-char conversation UUID from `cl_<uuid>`, `<uuid>` or a `claude.ai/chat/<uuid>` URL. */
export function claudeUuid(raw: string): string {
  const v = raw.trim();
  const urlMatch = /claude\.ai\/chat\/([0-9a-f-]{36})/i.exec(v);
  if (urlMatch) return urlMatch[1].toLowerCase();
  if (/^cl_[0-9a-f-]{36}$/i.test(v)) return v.slice(CLAUDE_CHAT_PREFIX.length).toLowerCase();
  return v.toLowerCase();
}

/** Canonical harness chat id (`cl_<uuid>`), or `raw` unchanged when provisional/invalid. */
export function claudeChatId(raw: string): string {
  const v = raw.trim();
  if (v.startsWith(CLAUDE_NEW_CHAT_PREFIX)) return v;
  const uuid = claudeUuid(v);
  return CLAUDE_UUID.test(uuid) ? `${CLAUDE_CHAT_PREFIX}${uuid}` : v;
}

/** Whether `raw` identifies a real Claude conversation (`cl_<uuid>`, `claude.ai/chat/<uuid>`, or bare UUID). */
export function isClaudeChat(raw: string, allowBareUuid = false): boolean {
  const v = raw.trim();
  if (v.startsWith(CLAUDE_NEW_CHAT_PREFIX)) return false;
  if (/^cl_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return true;
  if (/claude\.ai\/chat\/[0-9a-f-]{36}/i.test(v)) return true;
  return allowBareUuid && CLAUDE_UUID.test(v);
}

/** Extracts a project UUID from an id or a `claude.ai/project/<uuid>` URL. */
export function claudeProjectId(raw: string): string {
  const v = raw.trim();
  const m = /claude\.ai\/project\/([0-9a-f-]{36})/i.exec(v);
  return (m ? m[1] : v).toLowerCase();
}

/** Parses an API timestamp (epoch seconds, ms, or ISO string) into milliseconds. */
export function apiTime(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

const seconds = (v: unknown): number | undefined => {
  const ms = apiTime(v);
  return ms === undefined ? undefined : Math.round(ms / 1000);
};

/** Parses one item from `/chat_conversations_v2` or `/chat_conversations`. */
export function parseChatSummary(raw: unknown): ChatSummary | undefined {
  const c = obj(raw);
  const uuid = str(c.uuid) || str(c.id);
  if (!CLAUDE_UUID.test(uuid)) return undefined;
  const projectUuid = str(c.project_uuid) || str(obj(c.project).uuid);
  return {
    id: claudeChatId(uuid),
    title: str(c.name).trim() || str(c.title).trim() || "New chat",
    chatType: "t2t",
    updatedAt: seconds(c.updated_at),
    createdAt: seconds(c.created_at),
    pinned: c.is_starred === true,
    ...(CLAUDE_UUID.test(projectUuid) ? { projectId: projectUuid.toLowerCase() } : {}),
  };
}

/** Parses a chat list response (`{ data, has_more }` from v2 or `[...]` from v1). */
export function parseChatList(response: unknown): { chats: ChatSummary[]; hasMore: boolean } {
  const root = obj(response);
  const items = Array.isArray(response)
    ? response
    : Array.isArray(root.data)
      ? root.data
      : Array.isArray(root.conversations)
        ? root.conversations
        : [];
  const chats = items.map(parseChatSummary).filter((c): c is ChatSummary => Boolean(c));
  return { chats, hasMore: root.has_more === true };
}

export interface ClaudeRawMessage {
  uuid?: string;
  sender?: string;
  text?: string;
  content?: unknown[];
  parent_message_uuid?: string | null;
  created_at?: string | number;
  updated_at?: string | number;
  model?: string;
  attachments?: unknown[];
  files?: unknown[];
  files_v2?: unknown[];
  index?: number;
}

const ROOT_PARENT = "00000000-0000-4000-8000-000000000000";
const WIGGLE_PATH_RE = /\/mnt\/user-data\/outputs\/[^\s"'`<>|]+/g;

/** Active message branch from root to `current_leaf_message_uuid`. */
export function conversationPath(response: unknown): ClaudeRawMessage[] {
  const root = obj(response);
  const list = (Array.isArray(root.chat_messages) ? root.chat_messages : []).filter(
    (m): m is ClaudeRawMessage => Boolean(m && typeof m === "object"),
  );
  if (list.length === 0) return [];

  const byId = new Map<string, ClaudeRawMessage>();
  for (const m of list) {
    if (typeof m.uuid === "string" && m.uuid) byId.set(m.uuid, m);
  }
  const leaf = str(root.current_leaf_message_uuid);
  if (leaf && byId.has(leaf)) {
    const chain: ClaudeRawMessage[] = [];
    const seen = new Set<string>();
    let cur: string | undefined = leaf;
    while (cur && cur !== ROOT_PARENT && !seen.has(cur)) {
      seen.add(cur);
      const msg = byId.get(cur);
      if (!msg) break;
      chain.push(msg);
      cur = typeof msg.parent_message_uuid === "string" ? msg.parent_message_uuid : undefined;
    }
    if (chain.length > 0) return chain.reverse();
  }
  return [...list].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/** Extracts visible text, citations, artifacts and wiggle sandbox file paths from a message. */
export function extractMessageParts(msg: ClaudeRawMessage): {
  text: string;
  citations: ClaudeCitation[];
  artifacts: ClaudeArtifact[];
  wiggleFiles: string[];
} {
  const textParts: string[] = [];
  const citations: ClaudeCitation[] = [];
  const seenUrls = new Set<string>();
  const artifacts: ClaudeArtifact[] = [];
  const wiggleFiles: string[] = [];
  const addFile = (p: string) => {
    if (p && !wiggleFiles.includes(p)) wiggleFiles.push(p);
  };

  if (Array.isArray(msg.content) && msg.content.length > 0) {
    for (const rawBlock of msg.content) {
      const b = obj(rawBlock);
      const bType = str(b.type);
      if (bType === "text" && typeof b.text === "string" && b.text) {
        textParts.push(b.text);
      }
      for (const c of Array.isArray(b.citations) ? b.citations : []) {
        const co = obj(c);
        const url = str(co.url).trim();
        if (url && !seenUrls.has(url)) {
          seenUrls.add(url);
          citations.push({ url, title: str(co.title) || undefined });
        }
      }
      if (bType === "tool_use" && b.name === "artifacts" && isObjPlain(b.input) && typeof b.input.content === "string") {
        artifacts.push({
          id: str(b.input.id) || str(b.id) || `artifact-${artifacts.length + 1}`,
          title: str(b.input.title) || undefined,
          type: str(b.input.type) || undefined,
          language: str(b.input.language) || undefined,
          content: b.input.content,
        });
      }
      if (bType === "tool_use" || bType === "tool_result") {
        const raw = JSON.stringify(b.input ?? b.content ?? b.display_content ?? "");
        for (const m of raw.matchAll(WIGGLE_PATH_RE)) addFile(m[0]);
      }
    }
  }

  let text = textParts.length > 0 ? textParts.join("") : str(msg.text);
  for (const a of extractInlineArtifacts(text)) {
    if (!artifacts.some((x) => x.id === a.id)) artifacts.push(a);
  }
  for (const m of text.matchAll(WIGGLE_PATH_RE)) addFile(m[0]);
  if (citations.length > 0 && msg.sender === "assistant") {
    text = appendCitationSources(text, citations);
  }
  return { text, citations, artifacts, wiggleFiles };
}

function isObjPlain(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

interface Turn {
  user: ClaudeRawMessage;
  replies: ClaudeRawMessage[];
  lastId: string;
}

function turnsOf(messages: ClaudeRawMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of messages) {
    if (m.sender === "human" || m.sender === "user") {
      turns.push({ user: m, replies: [], lastId: m.uuid ?? "" });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    turn.replies.push(m);
    if (m.uuid) turn.lastId = m.uuid;
  }
  return turns;
}

/** Converts a Claude conversation response into harness `ChatHistory`, paginated by turn. */
export function parseClaudeHistory(
  chatId: string,
  response: unknown,
  opts?: { turns?: number; olderCursor?: string },
): ChatHistory & { olderCursor?: string } {
  const root = obj(response);
  const canonicalId = claudeChatId(chatId);
  const all = turnsOf(conversationPath(response));
  let end = all.length;
  if (opts?.olderCursor) {
    const i = all.findIndex((t) => t.user.uuid === opts.olderCursor);
    end = i >= 0 ? i : 0;
  }
  const count = Math.max(1, opts?.turns ?? all.length);
  const start = Math.max(0, end - count);
  const slice = all.slice(start, end);

  const convModel = str(root.model) ? claudeModelId(str(root.model)) : undefined;
  const models = new Set<string>();
  if (convModel) models.add(convModel);

  const messages: ChatMessage[] = [];
  let parent: string | null = start > 0 ? all[start - 1].lastId || null : null;
  for (const turn of slice) {
    const userId = turn.user.uuid || `u_${turn.lastId}`;
    const userText = extractMessageParts(turn.user).text;
    const replyParts = turn.replies.map(extractMessageParts);
    const replyText = replyParts.map((p) => p.text).filter(Boolean).join("\n\n");
    const replyModelRaw = turn.replies.map((r) => r.model).find((m): m is string => typeof m === "string" && Boolean(m));
    const replyModel = replyModelRaw ? claudeModelId(replyModelRaw) : convModel;
    if (replyModel) models.add(replyModel);
    const replyId = turn.lastId && turn.lastId !== userId ? turn.lastId : `r_${userId}`;

    messages.push({
      id: userId,
      role: "user",
      content: userText,
      parentId: parent,
      childrenIds: turn.replies.length ? [replyId] : [],
      timestamp: apiTime(turn.user.created_at),
    });
    if (turn.replies.length) {
      messages.push({
        id: replyId,
        role: "assistant",
        content: replyText,
        parentId: userId,
        childrenIds: [],
        model: replyModel,
        timestamp: apiTime(turn.replies.at(-1)?.created_at),
      });
    }
    parent = turn.replies.length ? replyId : userId;
  }

  const current = str(root.current_leaf_message_uuid) || all.at(-1)?.lastId || null;
  const olderCursor = start > 0 ? slice[0]?.user.uuid : undefined;
  return {
    chatId: canonicalId,
    title: str(root.name) || str(root.title),
    chatType: "t2t",
    models: [...models],
    currentId: current,
    currentResponseIds: current ? [current] : [],
    messages,
    hasMoreOlder: start > 0,
    olderCursor,
  };
}

/** Latest reply's text, wiggle files and artifacts in a conversation. */
export function latestClaudeOutputs(
  response: unknown,
  turns = 6,
): { text: string; wiggleFiles: string[]; artifacts: ClaudeArtifact[]; lastId?: string } {
  for (const turn of turnsOf(conversationPath(response)).slice(-turns).reverse()) {
    const parts = turn.replies.map(extractMessageParts);
    const wiggleFiles = [...new Set(parts.flatMap((p) => p.wiggleFiles))];
    const artifacts = parts.flatMap((p) => p.artifacts);
    const text = parts.map((p) => p.text).filter(Boolean).join("\n\n");
    if (wiggleFiles.length || artifacts.length) {
      return { text, wiggleFiles, artifacts, lastId: turn.lastId };
    }
  }
  const last = turnsOf(conversationPath(response)).at(-1);
  if (!last) return { text: "", wiggleFiles: [], artifacts: [] };
  const parts = last.replies.map(extractMessageParts);
  return {
    text: parts.map((p) => p.text).filter(Boolean).join("\n\n"),
    wiggleFiles: [...new Set(parts.flatMap((p) => p.wiggleFiles))],
    artifacts: parts.flatMap((p) => p.artifacts),
    lastId: last.lastId,
  };
}

/** Parses one project from `/projects_v2` or `/projects/<id>`. */
export interface ClaudeProject extends QwenProject {
  description?: string;
}

export function parseProject(raw: unknown): ClaudeProject | undefined {
  const p = obj(raw);
  const id = (str(p.uuid) || str(p.id)).toLowerCase();
  if (!CLAUDE_UUID.test(id)) return undefined;
  return {
    id,
    name: str(p.name) || id,
    description: str(p.description) || undefined,
    icon: str(p.icon),
    instruction: str(p.prompt_template),
    createdAt: apiTime(p.created_at),
    updatedAt: apiTime(p.updated_at),
  };
}

/** Parses `/projects_v2` (`{ data, pagination }`) or `/projects` (`[...]`). */
export function parseProjectList(response: unknown): { projects: QwenProject[]; hasMore: boolean } {
  const root = obj(response);
  const items = Array.isArray(response) ? response : Array.isArray(root.data) ? root.data : [];
  const projects = items.map(parseProject).filter((p): p is QwenProject => Boolean(p));
  const hasMore = obj(root.pagination).has_more === true || root.has_more === true;
  return { projects, hasMore };
}

export interface ClaudeProjectDoc {
  id: string;
  fileName: string;
  content: string;
  tokenCount?: number;
  createdAt?: number;
}

/** Parses `/projects/<id>/docs` knowledge documents. */
export function parseProjectDocs(response: unknown): ClaudeProjectDoc[] {
  const list = Array.isArray(response) ? response : Array.isArray(obj(response).data) ? (obj(response).data as unknown[]) : [];
  return list
    .map((item): ClaudeProjectDoc | undefined => {
      const d = obj(item);
      const id = str(d.uuid) || str(d.id);
      if (!id) return undefined;
      return {
        id,
        fileName: str(d.file_name) || id,
        content: str(d.content),
        tokenCount: typeof d.estimated_token_count === "number" ? d.estimated_token_count : undefined,
        createdAt: apiTime(d.created_at),
      };
    })
    .filter((d): d is ClaudeProjectDoc => Boolean(d));
}

export interface ClaudeMemoryInfo {
  memory: string;
  updatedAt?: number;
}

export function parseClaudeMemory(response: unknown): ClaudeMemoryInfo {
  const r = obj(response);
  return { memory: str(r.memory).trim(), updatedAt: apiTime(r.updated_at) };
}

export interface ClaudeAccountPreferences {
  workFunction: string;
  conversationPreferences: string;
  coworkInstructions: string;
}

export function parseClaudePreferences(response: unknown): ClaudeAccountPreferences {
  const r = obj(response);
  return {
    workFunction: str(r.work_function).trim(),
    conversationPreferences: str(r.conversation_preferences).trim(),
    coworkInstructions: str(r.cowork_global_instructions).trim(),
  };
}

export interface ClaudeSkillInfo {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  creatorType: string;
}

export function parseClaudeSkills(response: unknown): ClaudeSkillInfo[] {
  const list = Array.isArray(obj(response).skills) ? (obj(response).skills as unknown[]) : Array.isArray(response) ? response : [];
  return list
    .map((raw) => {
      const s = obj(raw);
      const id = str(s.id) || str(s.name);
      if (!id) return undefined;
      return {
        id,
        name: str(s.display_name) || str(s.name) || id,
        description: str(s.description).replace(/\s+/g, " ").trim(),
        enabled: s.enabled === true,
        creatorType: str(s.creator_type) || "custom",
      };
    })
    .filter((s): s is ClaudeSkillInfo => Boolean(s));
}

export interface ClaudeConnectorInfo {
  id: string;
  name: string;
  url: string;
  connected: boolean;
}

export function parseClaudeConnectors(response: unknown): ClaudeConnectorInfo[] {
  const list = Array.isArray(response) ? response : Array.isArray(obj(response).servers) ? (obj(response).servers as unknown[]) : [];
  return list
    .map((raw) => {
      const c = obj(raw);
      const server = Object.keys(obj(c.remote_server)).length ? obj(c.remote_server) : c;
      const id = str(server.uuid) || str(server.id) || str(server.name);
      if (!id) return undefined;
      return {
        id,
        name: str(server.name) || id,
        url: str(server.url),
        connected: Boolean(c.connection || c.is_connected || server.is_connected),
      };
    })
    .filter((c): c is ClaudeConnectorInfo => Boolean(c));
}

export interface ClaudeStyleInfo {
  id: string;
  name: string;
  custom: boolean;
}

export function parseClaudeStyles(response: unknown): ClaudeStyleInfo[] {
  const r = obj(response);
  const out: ClaudeStyleInfo[] = [];
  for (const [key, custom] of [
    ["defaultStyles", false],
    ["customStyles", true],
  ] as const) {
    for (const raw of Array.isArray(r[key]) ? (r[key] as unknown[]) : []) {
      const s = obj(raw);
      const id = str(s.uuid) || str(s.key) || str(s.id) || str(s.name);
      if (!id) continue;
      out.push({ id, name: str(s.name) || id, custom });
    }
  }
  return out;
}

/** Extracts a concise human-readable error message from a Claude JSON error body. */
export function apiErrorText(status: number, body: string): string {
  if (/just a moment|performing security verification/i.test(body.slice(0, 600))) {
    return "Claude requested browser security verification";
  }
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const err = obj(j.error);
    if (typeof err.message === "string" && err.message) return err.message;
    if (typeof j.message === "string" && j.message) return j.message;
    if (typeof j.detail === "string" && j.detail) return j.detail;
  } catch {
    // not JSON
  }
  return `HTTP ${status}`;
}
