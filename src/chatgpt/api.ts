// Readers for the ChatGPT web app's backend-api responses (chat list, chat
// history, projects, memories, scheduled tasks). The page itself calls these
// endpoints with the signed-in session's bearer token; the harness reads them
// the same way from the page and never sends turns through them.

import type { ChatHistory, ChatMessage, ChatSummary } from "../backend/types.js";
import type { QwenProject } from "../qwen/workspace-api.js";
import { chatgptModelId } from "./models.js";
import { cleanReplyText, contentImages, contentText, type ChatGptMessage } from "./stream.js";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A time the API gives as epoch seconds or an ISO string, in milliseconds. */
export function apiTime(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : v;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

/** ChatGPT's chat ids are UUIDs of version 8 (Qwen Web's are version 4). */
export const CHATGPT_CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A chat id from an id or a chatgpt.com chat link (…/c/<id>, …/g/<project>/c/<id>). */
export function chatgptChatId(raw: string): string {
  const v = raw.trim();
  const m = /chatgpt\.com\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{36})/i.exec(v);
  return (m ? m[1] : v).toLowerCase();
}

/** A project id ("g-p-…") from an id or a chatgpt.com project link. */
export function chatgptProjectId(raw: string): string {
  const v = raw.trim();
  const m = /(g-p-[0-9a-f]+)/i.exec(v);
  return m ? m[1] : v;
}

/** A time of the API in epoch seconds, as chat summaries keep it. */
const seconds = (v: unknown): number | undefined => {
  const ms = apiTime(v);
  return ms === undefined ? undefined : Math.round(ms / 1000);
};

/** One chat of a /backend-api/conversations listing (times in epoch seconds, like every service's chat summaries). */
export function parseChatSummary(raw: unknown): ChatSummary | undefined {
  const c = obj(raw);
  const id = str(c.id) || str(c.conversation_id);
  if (!id) return undefined;
  const gizmo = str(c.gizmo_id);
  return {
    id,
    title: str(c.title) || "New chat",
    chatType: "t2t",
    updatedAt: seconds(c.update_time),
    createdAt: seconds(c.create_time),
    pinned: c.is_starred === true || Boolean(c.pinned_time),
    ...(gizmo.startsWith("g-p-") ? { projectId: gizmo } : {}),
  };
}

/** The chats of a listing: `items` (chats, a project's chats) or `conversations`. */
export function parseChatList(response: unknown): { chats: ChatSummary[]; total?: number; cursor?: string } {
  const root = obj(response);
  const items = Array.isArray(root.items) ? root.items : Array.isArray(root.conversations) ? root.conversations : [];
  const chats = items.map((i) => parseChatSummary(obj(i).conversation ?? i)).filter((c): c is ChatSummary => Boolean(c));
  const cursor = str(root.cursor) || undefined;
  return { chats, total: typeof root.total === "number" ? root.total : undefined, cursor };
}

/** The ChatGPT tool a user message was sent with, as the composer writes it ("@Web search …", "[$deep-research](app://…) …"). */
const TOOL_MENTION = /^(?:&#x20;|\s)*(?:@(?:Create image|Web search|Deep research|Study|Create task|Sketch|Documents|Spreadsheets|Presentations|PDF|Pages)|\[\$[a-z0-9-]+\]\(app:\/\/[^)\s]+\))\s+/;

/** A user message's text without the composer's tool mention. */
export function userText(text: string): string {
  return text.replace(TOOL_MENTION, "");
}

interface Turn {
  user: ChatGptMessage;
  replies: ChatGptMessage[];
  /** The last message of the turn: the parent the next turn continues from. */
  lastId: string;
}

/** The messages on the path from the root to `current_node` of a conversation's mapping. */
export function conversationPath(response: unknown): ChatGptMessage[] {
  const root = obj(response);
  const mapping = obj(root.mapping);
  const path: ChatGptMessage[] = [];
  let id = str(root.current_node);
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const node = obj(mapping[id]);
    const message = obj(node.message) as ChatGptMessage;
    if (message && Object.keys(message).length) path.push({ ...message, id: message.id ?? id });
    id = str(node.parent);
  }
  // The paginated reader (/backend-api/conversations/<id>) gives the messages as a list.
  if (path.length === 0 && Array.isArray(root.messages)) {
    return (root.messages as ChatGptMessage[]).filter(Boolean);
  }
  return path.reverse();
}

function isHidden(m: ChatGptMessage): boolean {
  return m.metadata?.is_visually_hidden_from_conversation === true || m.author?.role === "system";
}

function turnsOf(path: ChatGptMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of path) {
    if (m.author?.role === "user" && !isHidden(m)) {
      turns.push({ user: m, replies: [], lastId: m.id ?? "" });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    turn.replies.push(m);
    if (m.id) turn.lastId = m.id;
  }
  return turns;
}

/** A turn's reply text (its visible assistant messages) and generated images. */
export function turnReply(replies: ChatGptMessage[]): { text: string; images: string[]; model?: string } {
  let text = "";
  const images: string[] = [];
  let model: string | undefined;
  for (const m of replies) {
    const slug = m.metadata?.model_slug ?? m.metadata?.resolved_model_slug;
    if (typeof slug === "string") model = slug;
    for (const p of contentImages(m.content)) if (!images.includes(p)) images.push(p);
    if (m.author?.role !== "assistant" || isHidden(m)) continue;
    if (m.recipient && m.recipient !== "all") continue;
    if (m.channel && m.channel !== "final") continue;
    const type = m.content?.content_type ?? "text";
    if (type !== "text" && type !== "multimodal_text") continue;
    const part = cleanReplyText(contentText(m.content), m.metadata?.content_references);
    if (part) text = text ? `${text}\n\n${part}` : part;
  }
  return { text, images, model };
}

/**
 * A chat's turns as harness messages, the newest `turns` of them (before the
 * `olderCursor` turn when given). Each turn is the user's message and the
 * reply; the reply's id is the turn's last message, which the next turn
 * continues from.
 */
export function parseChatGptHistory(
  chatId: string,
  response: unknown,
  opts?: { turns?: number; olderCursor?: string },
): ChatHistory & { olderCursor?: string } {
  const root = obj(response);
  const all = turnsOf(conversationPath(response));
  let end = all.length;
  if (opts?.olderCursor) {
    const i = all.findIndex((t) => t.user.id === opts.olderCursor);
    end = i >= 0 ? i : 0;
  }
  const count = Math.max(1, opts?.turns ?? all.length);
  const start = Math.max(0, end - count);
  const turns = all.slice(start, end);
  const messages: ChatMessage[] = [];
  const models = new Set<string>();
  let parent: string | null = start > 0 ? all[start - 1].lastId : null;
  for (const turn of turns) {
    const userId = turn.user.id ?? `u_${turn.lastId}`;
    const reply = turnReply(turn.replies);
    if (reply.model) models.add(chatgptModelId(reply.model));
    const replyId = turn.lastId !== userId ? turn.lastId : `r_${userId}`;
    messages.push({
      id: userId, role: "user", content: userText(contentText(turn.user.content)), parentId: parent, childrenIds: [replyId],
      timestamp: apiTime(turn.user.create_time),
    });
    if (turn.replies.length) {
      messages.push({
        id: replyId, role: "assistant", content: reply.text, parentId: userId, childrenIds: [],
        model: reply.model ? chatgptModelId(reply.model) : undefined,
        timestamp: apiTime(turn.replies.at(-1)?.create_time),
        ...(reply.images.length ? { images: reply.images } : {}),
      });
    }
    parent = turn.replies.length ? replyId : userId;
  }
  const current = str(root.current_node) || all.at(-1)?.lastId || null;
  const defaultModel = str(root.default_model_slug);
  if (models.size === 0 && defaultModel) models.add(chatgptModelId(defaultModel));
  const olderCursor = start > 0 ? turns[0]?.user.id : undefined;
  return {
    chatId,
    title: str(root.title),
    chatType: "t2t",
    models: [...models],
    currentId: current,
    currentResponseIds: current ? [current] : [],
    messages,
    hasMoreOlder: start > 0,
    olderCursor,
  };
}

/** Which turn of a conversation a message belongs to, counted from the newest (0) back, and how many turns it has. */
export function turnFromEnd(response: unknown, messageId: string): { fromEnd: number; total: number } | undefined {
  const turns = turnsOf(conversationPath(response));
  const index = turns.findIndex((t) => t.user.id === messageId || t.replies.some((m) => m.id === messageId));
  return index < 0 ? undefined : { fromEnd: turns.length - 1 - index, total: turns.length };
}

/** The newest of the last `turns` turns whose reply has images: its text and images. */
export function latestImages(response: unknown, turns = 10): { text: string; images: string[] } {
  for (const turn of turnsOf(conversationPath(response)).slice(-turns).reverse()) {
    const reply = turnReply(turn.replies);
    if (reply.images.length) return { text: reply.text, images: reply.images };
  }
  return { text: "", images: [] };
}

/** The newest turn's reply of a conversation: text and images (for a reply that finished after the stream). */
export function latestReply(response: unknown): { text: string; images: string[]; lastId?: string; userId?: string } {
  const turn = turnsOf(conversationPath(response)).at(-1);
  if (!turn) return { text: "", images: [] };
  return { ...turnReply(turn.replies), lastId: turn.lastId, userId: turn.user.id };
}

export interface DeepResearchState {
  /** The chat has a deep research run. */
  found: boolean;
  /** The run's status as the app reports it ("running", "completed", ...). */
  status: string;
  /** The research plan, while the app waits for changes to it (it starts on its own after a while). */
  plan?: { title: string; steps: string[]; waitingUntil?: number };
  /** The finished report, with its citation markers turned into links. */
  report?: string;
  sources: Array<{ title: string; url: string }>;
}

/**
 * The state of the newest deep research run in a conversation. The Deep
 * Research app keeps it in the metadata of its tool message
 * (chatgpt_sdk.widget_state, a JSON string): the plan, the status and, once
 * finished, the report message.
 */
export function deepResearchState(response: unknown): DeepResearchState {
  const mapping = obj(obj(response).mapping);
  let newest: { time: number; state: Record<string, unknown> } | undefined;
  for (const node of Object.values(mapping)) {
    const message = obj(obj(node).message);
    const sdk = obj(obj(message.metadata).chatgpt_sdk);
    const app = `${str(sdk.attribution_id)} ${str(sdk.resource_name)}`;
    if (!/deep_research|deep research/i.test(app) || typeof sdk.widget_state !== "string") continue;
    let state: Record<string, unknown>;
    try {
      state = obj(JSON.parse(sdk.widget_state));
    } catch {
      continue;
    }
    const time = apiTime(message.create_time) ?? 0;
    if (!newest || time >= newest.time) newest = { time, state };
  }
  if (!newest) return { found: false, status: "", sources: [] };
  const state = newest.state;
  const report = obj(state.report_message);
  const reportText = contentText(obj(report.content) as ChatGptMessage["content"]);
  const references = obj(report.metadata).content_references;
  const sources: Array<{ title: string; url: string }> = [];
  for (const ref of Array.isArray(references) ? references : []) {
    for (const item of Array.isArray(obj(ref).items) ? (obj(ref).items as unknown[]) : []) {
      const url = str(obj(item).url).replace(/[?&]utm_source=chatgpt\.com$/, "");
      if (url && !sources.some((s) => s.url === url)) sources.push({ title: str(obj(item).title), url });
    }
  }
  const plan = obj(state.plan);
  const steps = (Array.isArray(plan.steps) ? plan.steps : []).map((step) => str(obj(step).text)).filter(Boolean);
  const waitingUntil = apiTime(state.waiting_for_user_response_on_plan_until);
  return {
    found: true,
    status: str(state.status),
    ...(steps.length && waitingUntil ? { plan: { title: str(plan.title), steps, waitingUntil } } : {}),
    ...(reportText.trim() ? { report: cleanReplyText(reportText, references) } : {}),
    sources,
  };
}

/** A project (a "snorlax" gizmo) from /backend-api/gizmos/<id> or the sidebar listing. */
export function parseProject(raw: unknown): QwenProject | undefined {
  const root = obj(raw);
  const nested = root.gizmo ?? obj(root.resource).gizmo;
  const g = nested ? obj(nested) : root;
  const id = str(g.id);
  if (!id.startsWith("g-p-")) return undefined;
  const display = obj(g.display);
  return {
    id,
    name: str(display.name) || str(g.name) || id,
    icon: str(display.emoji),
    instruction: str(g.instructions),
    createdAt: apiTime(g.created_at),
    updatedAt: apiTime(g.updated_at),
  };
}

/** Projects of /backend-api/gizmos/snorlax/sidebar. */
export function parseProjectList(response: unknown): { projects: QwenProject[]; cursor?: string } {
  const root = obj(response);
  const items = Array.isArray(root.items) ? root.items : [];
  const projects = items.map((i) => parseProject(obj(i).gizmo ?? i)).filter((p): p is QwenProject => Boolean(p));
  return { projects, cursor: str(root.cursor) || undefined };
}

export interface ChatGptMemory {
  id: string;
  content: string;
  updatedAt?: number;
}

/** Saved memories of /backend-api/memories. */
export function parseMemories(response: unknown): ChatGptMemory[] {
  const list = obj(response).memories;
  return (Array.isArray(list) ? list : []).map((m) => {
    const o = obj(m);
    return { id: str(o.id), content: str(o.content), updatedAt: apiTime(o.updated_at) };
  }).filter((m) => m.id);
}

export interface ChatGptCustomInstructions {
  enabled: boolean;
  aboutUser: string;
  aboutModel: string;
}

/** Custom instructions of /backend-api/user_system_messages. */
export function parseCustomInstructions(response: unknown): ChatGptCustomInstructions {
  const r = obj(response);
  return { enabled: r.enabled !== false, aboutUser: str(r.about_user_message), aboutModel: str(r.about_model_message) };
}

export interface ChatGptTask {
  id: string;
  title: string;
  prompt: string;
  /** The schedule in words ("daily at 09:00", "weekly on Sat at 10:00 (Europe/Moscow)"). */
  schedule: string;
  /** The next run as ChatGPT gives it, in the task's own time zone ("2026-12-12T10:00:00+03:00"). */
  nextRun?: string;
  active: boolean;
  /** "scheduled", "paused" or "finished", as the Scheduled page groups them. */
  state: string;
  nextRunAt?: number;
  chatId?: string;
}

const WEEKDAYS: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };

/** A task's schedule in words from its iCalendar text ("daily at 09:00", "weekly on Sat at 10:00 (Europe/Moscow)"). */
export function scheduleText(ics: string, fallback = ""): string {
  const rule = /RRULE:([^\n]+)/.exec(ics)?.[1];
  if (!rule) return fallback;
  const parts = Object.fromEntries(rule.split(";").map((p) => p.split("=") as [string, string]));
  const tz = /TZID=([^:;\n]+)/.exec(ics)?.[1];
  const interval = Number(parts.INTERVAL ?? 1);
  const unit: Record<string, string> = { HOURLY: "hour", DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" };
  const every = interval > 1 ? `every ${interval} ${unit[parts.FREQ] ?? "time"}s` : ({ HOURLY: "hourly", DAILY: "daily", WEEKLY: "weekly", MONTHLY: "monthly", YEARLY: "yearly" } as Record<string, string>)[parts.FREQ] ?? String(parts.FREQ ?? "").toLowerCase();
  const days = parts.BYDAY ? ` on ${parts.BYDAY.split(",").map((d) => WEEKDAYS[d.replace(/^[-+\d]+/, "")] ?? d).join(", ")}` : "";
  const monthDays = parts.BYMONTHDAY ? ` on day ${parts.BYMONTHDAY}` : "";
  // The time is in the rule (BYHOUR) or in the first run (DTSTART ...T100000).
  const start = /DTSTART[^:\n]*:\d{8}T(\d{2})(\d{2})/.exec(ics);
  const at = parts.BYHOUR !== undefined
    ? ` at ${parts.BYHOUR.split(",").map((h) => `${h.padStart(2, "0")}:${(parts.BYMINUTE ?? "0").split(",")[0].padStart(2, "0")}`).join(", ")}`
    : start && parts.FREQ !== "HOURLY" ? ` at ${start[1]}:${start[2]}` : "";
  return `${every}${days}${monthDays}${at}${tz ? ` (${tz})` : ""}`;
}

/** Scheduled tasks of /backend-api/automations (one filter's page, or several merged). */
export function parseTasks(response: unknown, state = ""): ChatGptTask[] {
  const items = obj(response).items;
  return (Array.isArray(items) ? items : []).map((raw) => {
    const t = obj(raw);
    const next = Array.isArray(t.next_run_times) ? t.next_run_times[0] : t.next_run_time ?? t.next_run_at;
    return {
      id: str(t.id),
      title: str(t.title) || str(t.display_title) || str(t.name),
      prompt: str(t.prompt) || str(t.instructions),
      schedule: scheduleText(str(t.schedule), str(t.display_schedule)),
      ...(typeof next === "string" && next ? { nextRun: next } : {}),
      active: t.is_enabled !== false && t.status !== "paused" && t.enabled !== false,
      state: state || (t.is_enabled === false ? "paused" : "scheduled"),
      nextRunAt: apiTime(next),
      chatId: str(t.conversation_id) || undefined,
    };
  }).filter((t) => t.id);
}

/** Text from a backend-api error body ({"detail": ...}). */
export function apiErrorText(status: number, body: string): string {
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const detail = j.detail;
    if (typeof detail === "string") return detail;
    if (detail && typeof detail === "object") {
      const d = detail as Record<string, unknown>;
      return String(d.message ?? d.code ?? JSON.stringify(d)).slice(0, 300);
    }
    if (typeof j.message === "string") return j.message;
  } catch {
    // not JSON
  }
  return `HTTP ${status}`;
}
