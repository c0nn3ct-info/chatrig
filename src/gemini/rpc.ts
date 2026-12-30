// Gemini Web's batchexecute RPCs (the app's own read and housekeeping calls).
// Request and response shapes were read from the web app's traffic; the
// field positions are not documented by Google.

import { WebChatError } from "../backend/types.js";
import type { ChatHistory, ChatMessage, ChatSummary } from "../backend/types.js";

export const RPC = {
  listNotebooks: "CNgdBe",
  readNotebook: "HcT8bb",
  createNotebook: "oMH3Zd",
  updateNotebook: "kHv0Vd",
  deleteNotebook: "Nwkn9",
  listChats: "MaZiqc",
  readChat: "hNvQHb",
  deleteChat: "GzXR5e",
  /** Sent by the web app right after deleteChat (clears the chat's activity). */
  deleteChatActivity: "qWymEb",
  /** Updates a chat's title and/or pinned state (with a field mask). */
  updateChat: "MUAZcd",
  /** The account's own skills (formerly Gems). */
  listSkills: "cCSu7",
  deleteSkill: "SL49ud",
  /** Installs one of Google's skills by its slug ("generate-fresh-ideas"). */
  addSkill: "fqaGEc",
  /** Creates a skill from an upload, or turns a skill on or off. */
  setSkill: "SMuXte",
  /** Adds a source (a website, or a file uploaded by the page) to a notebook. */
  addNotebookSource: "ko3zcd",
  removeNotebookSource: "AptDmf",
  /** Connected apps and plugins (Customize > Connectors). */
  listConnectors: "cYRIkd",
  /** Scheduled tasks: list, update (pause, resume), run now, delete. */
  listSchedules: "Ey90Ac",
  updateSchedule: "xrJXie",
  runSchedule: "C3Ol1d",
  deleteSchedule: "CK9lTc",
} as const;

/** A scheduled task of the account (Gemini's Scheduled page). */
export interface GeminiSchedule {
  id: string;
  name: string;
  active: boolean;
  /** When it runs, as the web app says it ("Daily around 9:00 AM"). */
  when: string;
  timeZone: string;
  /** The plan Gemini follows on each run. */
  plan: string;
  /** The chat its runs are posted to. */
  chatId?: string;
  /** The record as the web app sent it, for updates. */
  raw: unknown[];
}

/** The account's scheduled tasks from an `Ey90Ac` read. */
export function parseSchedules(payload: unknown): GeminiSchedule[] {
  return arr(arr(payload)[0]).map((row) => {
    const r = arr(row);
    return {
      id: str(r[0]) ?? "",
      name: str(r[1]) ?? "",
      active: r[9] === 1,
      when: str(r[23]) ?? "",
      timeZone: str(r[6]) ?? "",
      plan: str(r[7]) ?? "",
      chatId: str(r[11]),
      raw: r,
    };
  }).filter((s) => s.id);
}

export const SCHEDULE_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export interface ScheduleChange {
  name?: string;
  plan?: string;
  /** Hour of the day, 0-23 (the web app schedules on the hour). */
  hour?: number;
  /** Days of the week for a weekly schedule; an empty list makes it daily. */
  days?: Array<(typeof SCHEDULE_DAYS)[number]>;
}

/**
 * The time of day ([hour], with minutes when it has them) and weekdays (1 = Monday) a daily or weekly schedule
 * record runs at. Other schedules have neither.
 */
function scheduleTiming(record: unknown[]): { time?: unknown[]; days?: number[] } {
  const daily = arr(arr(record[3])[0]);
  if (typeof daily[0] === "number") return { time: daily };
  const weekly = arr(record[4]);
  const time = arr(weekly[1]);
  return typeof time[0] === "number" ? { time, days: arr(weekly[0]).filter((d): d is number => typeof d === "number") } : {};
}

/** The `xrJXie` payload that renames a scheduled task or changes its plan or timing. */
export function scheduleUpdateRequest(schedule: GeminiSchedule, change: ScheduleChange): unknown {
  const record = [...schedule.raw];
  record[2] = null;
  if (change.name !== undefined) record[1] = change.name;
  if (change.plan !== undefined) record[7] = change.plan;
  if (change.hour !== undefined || change.days !== undefined) {
    const current = scheduleTiming(schedule.raw);
    if (!current.time && !change.days) {
      throw new WebChatError(`The scheduled task "${schedule.name}" is neither daily nor weekly: give days too (an empty list makes it daily).`);
    }
    if (!current.time && change.hour === undefined) {
      throw new WebChatError(`The scheduled task "${schedule.name}" is neither daily nor weekly: give the hour too.`);
    }
    const time = change.hour !== undefined ? [change.hour] : current.time!;
    const days = change.days ? change.days.map((d) => SCHEDULE_DAYS.indexOf(d) + 1) : current.days;
    if (days?.length) {
      record[3] = null;
      record[4] = [[...new Set(days)].sort((a, b) => a - b), time];
    } else {
      record[3] = [time];
      record[4] = null;
    }
  }
  return [record];
}

/** The `xrJXie` payload that pauses or resumes a scheduled task. */
export function scheduleStatusRequest(schedule: GeminiSchedule, active: boolean): unknown {
  const record = [...schedule.raw];
  record[2] = null;
  record[9] = active ? 1 : 2;
  return [record];
}

/** A source of a notebook: a file or website Gemini refers to in the notebook's chats. */
export interface GeminiNotebookSource {
  /** notebooks/<id>/sources/<id> */
  ref: string;
  id: string;
  title: string;
  /** Whether Gemini has finished processing it. */
  ready: boolean;
  addedAt?: number;
}

/** The sources in a `HcT8bb` notebook read. */
export function parseNotebookSources(payload: unknown): GeminiNotebookSource[] {
  const body = arr(arr(arr(payload)[0])[1]);
  return arr(arr(body[10])[0]).map((row) => {
    const r = arr(row);
    const ref = str(r[5]) ?? "";
    return { ref, id: ref.split("/").pop() ?? "", title: str(r[2]) ?? "", ready: r[1] === 3, addedAt: seconds(r[9]) };
  }).filter((s) => s.ref.includes("/sources/"));
}

/** The `ko3zcd` payload that adds pasted text as a notebook source. */
export function notebookTextSourceRequest(notebookId: string, title: string, text: string): unknown {
  return [`notebooks/${notebookId}`, [null, title, null, null, null, [text, 1], null, null, "text/plain"], [1, 3]];
}

/** The `ko3zcd` payload that adds a website as a notebook source. */
export function notebookWebSourceRequest(notebookId: string, url: string): unknown {
  return [`notebooks/${notebookId}`, [null, url, null, [url], null, null, null, null, "text/html"], [1, 3]];
}

/** A skill of the account (Gemini's Agent Skills, which replaced Gems). */
export interface GeminiSkill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  /** The skill's SKILL.md as Gemini stores it. */
  skillMd: string;
  createdAt?: number;
}

/** The account's skills from a `cCSu7` read. */
export function parseSkills(payload: unknown): GeminiSkill[] {
  return arr(arr(payload)[0]).map((row) => {
    const r = arr(row);
    return {
      id: str(r[0]) ?? "",
      name: str(r[1]) ?? "",
      description: str(r[2]) ?? "",
      instructions: str(r[3]) ?? "",
      enabled: r[4] === true,
      skillMd: str(r[7]) ?? "",
      createdAt: seconds(r[9]),
    };
  }).filter((s) => s.id && s.name);
}

/** The `MUAZcd` payload that renames a chat and/or pins or unpins it. */
export function chatUpdateRequest(chatId: string, title: string, pinned?: boolean): unknown {
  return pinned === undefined
    ? [null, [["title"]], [chatId, title]]
    : [null, [["title", "pinned"]], [chatId, title, pinned ? 1 : 0]];
}

/** The `f.req` form value for one RPC call. */
export function batchRequestBody(rpcId: string, payload: unknown): string {
  return JSON.stringify([[[rpcId, JSON.stringify(payload), null, "generic"]]]);
}

/**
 * The payload of `rpcId` in a batchexecute response:
 *
 *   )]}'
 *   <length>
 *   [["wrb.fr","<rpcId>","<payload json>",null,null,null,"generic"],...]
 */
export function parseBatchResponse(text: string, rpcId: string): unknown {
  for (const line of text.split("\n")) {
    if (!line.startsWith("[")) continue;
    let rows: unknown;
    try {
      rows = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      if (row[0] === "wrb.fr" && row[1] === rpcId) {
        if (typeof row[2] !== "string") {
          // A failed call carries an error code instead of a payload.
          throw new WebChatError(`Gemini Web ${rpcId} failed${row[5] ? `: ${JSON.stringify(row[5])}` : ""}.`);
        }
        return JSON.parse(row[2]);
      }
      if (row[0] === "er") throw new WebChatError(`Gemini Web ${rpcId} failed: ${JSON.stringify(row).slice(0, 200)}`);
    }
  }
  throw new WebChatError(`Gemini Web ${rpcId} returned no result.`);
}

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Unix seconds (the harness's chat timestamps) from a [seconds, nanos] pair. */
function seconds(v: unknown): number | undefined {
  const ts = arr(v);
  return typeof ts[0] === "number" ? ts[0] : undefined;
}

/** One page of the chat list and the cursor of the next page. */
export function parseChatList(payload: unknown): { chats: ChatSummary[]; next?: string } {
  const root = arr(payload);
  const chats: ChatSummary[] = [];
  for (const row of arr(root[2])) {
    const r = arr(row);
    const id = str(r[0]);
    if (!id?.startsWith("c_")) continue;
    chats.push({
      id,
      title: str(r[1]) ?? "",
      chatType: "t2t",
      updatedAt: seconds(r[5]),
      pinned: r[2] === true || undefined,
    });
  }
  return { chats, next: str(root[1]) || undefined };
}

/** The `MaZiqc` payload for a page of the chat list. */
export function chatListRequest(pageSize: number, cursor?: string): unknown {
  return [pageSize, cursor ?? null, [null, null, 1, null, null, null, null, null, null, 1]];
}

/** The `hNvQHb` payload that reads the last `turns` turns of a chat. */
export function chatReadRequest(chatId: string, turns: number, cursor?: string): unknown {
  return [chatId, turns, cursor ?? null, 1, [1], [4, 12], null, 1];
}

interface ChatTurn {
  responseId: string;
  prompt: string;
  answer: string;
  model?: string;
  timestamp?: number;
}

function parseTurn(row: unknown): ChatTurn | undefined {
  const t = arr(row);
  const ids = arr(t[0]);
  const responseId = str(ids[1]);
  if (!responseId) return undefined;
  const prompt = str(arr(arr(t[2])[0])[0]) ?? "";
  const reply = arr(t[3]);
  const candidate = arr(arr(reply[0])[0]);
  const answer = str(arr(candidate[1])[0]) ?? "";
  // The model's display name ("4 Hydrogen") sits near the end of the reply block.
  const model = reply.find((v): v is string => typeof v === "string" && /^\d+(\.\d+)?\s+\S/.test(v));
  return { responseId, prompt, answer, model, timestamp: seconds(t[4]) };
}

/**
 * A chat's turns as harness messages: each turn is a user message and the
 * reply to it, chained by parent ids (Gemini has no ids for user messages).
 */
export function parseChatHistory(chatId: string, payload: unknown, title = ""): ChatHistory & { olderCursor?: string } {
  const root = arr(payload);
  const turns = arr(root[0]).map(parseTurn).filter((t): t is ChatTurn => Boolean(t));
  // The newest turn comes first.
  turns.reverse();
  const messages: ChatMessage[] = [];
  let parent: string | null = null;
  for (const turn of turns) {
    const userId = `u_${turn.responseId}`;
    messages.push({ id: userId, role: "user", content: turn.prompt, parentId: parent, childrenIds: [turn.responseId], timestamp: turn.timestamp });
    messages.push({ id: turn.responseId, role: "assistant", content: turn.answer, parentId: userId, childrenIds: [], model: turn.model, timestamp: turn.timestamp });
    parent = turn.responseId;
  }
  const last = messages.at(-1)?.id ?? null;
  const cursor = str(root[1]) || undefined;
  return {
    chatId,
    title,
    chatType: "t2t",
    models: [...new Set(turns.map((t) => t.model).filter((m): m is string => Boolean(m)))],
    currentId: last,
    currentResponseIds: last ? [last] : [],
    messages,
    hasMoreOlder: Boolean(cursor),
    olderCursor: cursor,
  };
}

/**
 * The state of a Deep Research turn in a chat read (`hNvQHb`): the sources
 * found so far and, once the research is finished, the report (the longest
 * text of the turn that is not a link or the acknowledgement).
 */
export function researchState(payload: unknown, responseId: string, ack = ""): { found: boolean; sources: number; sourceList: Array<{ title: string; url: string }>; report?: string } {
  const turns = arr(arr(payload)[0]);
  const turn = turns.find((t) => arr(arr(t)[0])[1] === responseId);
  if (!turn) return { found: false, sources: 0, sourceList: [] };
  const reply = arr(arr(turn)[3]);
  const sources = arr(reply[4]).length;
  // Each source: [..., [..., [favicon, url, title]]].
  const sourceList = arr(reply[4]).map((s) => {
    const info = arr(arr(arr(s)[4])[2]);
    return { url: str(info[1]) ?? "", title: str(info[2]) ?? "" };
  }).filter((s) => /^https?:\/\//.test(s.url));
  let best = "";
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string") {
      if (v.length > best.length && !/^https?:\/\//.test(v) && v.trim() !== ack.trim() && !v.startsWith(ack.slice(0, 40) || "\u0000")) best = v;
    } else if (Array.isArray(v) && depth < 40) {
      for (const x of v) walk(x, depth + 1);
    }
  };
  walk(reply, 0);
  return { found: true, sources, sourceList, report: best.length >= 800 ? best : undefined };
}

/** Download links of generated media (video, audio) in a turn of a chat read, and its text. */
export function turnMedia(payload: unknown, responseId: string): { found: boolean; text: string; media: string[]; previews: string[] } {
  const turns = arr(arr(payload)[0]);
  const turn = turns.find((t) => arr(arr(t)[0])[1] === responseId);
  if (!turn) return { found: false, text: "", media: [], previews: [] };
  const reply = arr(arr(turn)[3]);
  const text = str(arr(arr(arr(reply[0])[0])[1])[0]) ?? "";
  const media: string[] = [];
  const previews: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string") {
      if (/^https:\/\/contribution\.usercontent\.google\.com\/download\?\S+$/.test(v) && !media.includes(v)) media.push(v);
      if (/^https:\/\/lh3\.googleusercontent\.com\/gg(-dl)?\/[A-Za-z0-9_\-=]+$/.test(v) && !previews.includes(v)) previews.push(v);
    } else if (Array.isArray(v) && depth < 40) {
      for (const x of v) walk(x, depth + 1);
    }
  };
  walk(reply, 0);
  return { found: true, text, media, previews };
}

/** A Gemini notebook (the web app's project-like space). */
export interface GeminiNotebook {
  id: string;
  name: string;
  instruction: string;
}

const NOTEBOOK_TYPE = [2, null, null, null, 1];

function parseNotebookRecord(rec: unknown): GeminiNotebook | undefined {
  const r = arr(rec);
  const ref = str(r[0]);
  if (!ref?.startsWith("notebooks/")) return undefined;
  const body = arr(r[1]);
  return { id: ref.slice("notebooks/".length), name: str(body[0]) ?? "", instruction: str(body[2]) ?? "" };
}

/** The `CNgdBe` payload that lists notebooks. */
export function notebookListRequest(lang = "en"): unknown {
  return [2, [lang], 0, null, [2]];
}

export function parseNotebookList(payload: unknown): GeminiNotebook[] {
  return arr(arr(payload)[2]).map(parseNotebookRecord).filter((n): n is GeminiNotebook => Boolean(n));
}

export function parseNotebook(payload: unknown): GeminiNotebook | undefined {
  return parseNotebookRecord(arr(payload)[0]);
}

/** The `oMH3Zd` payload that creates a notebook. */
export function notebookCreateRequest(name: string, instruction?: string): unknown {
  return [[name, "", instruction || null, null, null, null, null, null, 0, null, 1, null, null, null, null, null, NOTEBOOK_TYPE]];
}

/** The `kHv0Vd` payload that sets a notebook's name and instruction. */
export function notebookUpdateRequest(id: string, name: string, instruction: string): unknown {
  return [`notebooks/${id}`, [name, "", instruction, null, null, null, null, null, 0, 0, 1, null, [null, null, 0, 1, 0], null, null, 0, NOTEBOOK_TYPE, null, [null, null, null, null, null, null, 1]]];
}

/** The `MaZiqc` payload for a page of the chats in a notebook. */
export function notebookChatsRequest(id: string, pageSize: number, cursor?: string): unknown {
  return [pageSize, cursor ?? null, [null, null, 1, `notebooks/${id}`, 1]];
}

/** An app or plugin Gemini can connect to (Customize > Connectors). */
export interface GeminiConnector {
  id: string;
  name: string;
  description: string;
  connected: boolean;
}

/** The connectors in a `cYRIkd` read: the connected ones first, then the catalog. */
export function parseConnectors(payload: unknown): GeminiConnector[] {
  const out: GeminiConnector[] = [];
  for (const group of arr(payload)) {
    for (const row of arr(group)) {
      const r = arr(row);
      const id = str(arr(r[0])[0]);
      if (!id || out.some((c) => c.id === id)) continue;
      out.push({ id, name: str(r[1]) ?? id, description: str(r[4]) ?? "", connected: r[20] === true });
    }
  }
  return out;
}
