import fs from "node:fs";
import path from "node:path";
import { chatgptChatId, chatgptProjectId } from "../chatgpt/api.js";
import { CHATGPT_NEW_CHAT_PREFIX, ChatGptBackend, chatgptChatUrl, isChatGptChat } from "../chatgpt/backend.js";
import { formatLimits } from "../qwen/limits.js";
import * as api from "../qwen/workspace-api.js";
import { readLocalFile } from "./qwen-account-tools.js";
import type { ChatGptCustomInstructions, TaskSchedule } from "../chatgpt/api.js";
import type { ToolExecutionContext, ToolExecutionResult, ToolSpec } from "./tools.js";

// Agent tools for the user's ChatGPT account: chats, projects, limits and the
// account's memory and instructions.

export const CHATGPT_ACCOUNT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "chatgpt_chats",
    kind: "execute",
    description:
      "Manage the ChatGPT chat list. Read actions: list (optionally filtered by query in titles; paginate with page; archived lists archived chats), read (latest turns of a chat), " +
      "images (download the images of a chat's newest reply that has any into chatgpt-images/, e.g. an image that finished after the agent stopped). " +
      "Changes: rename, pin, unpin, archive, unarchive, delete, share (creates a public link anyone can open), unshare (deletes that link). Use chat_id \"current\" for this chat.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "read", "images", "rename", "pin", "unpin", "archive", "unarchive", "delete", "share", "unshare"] },
        chat_id: { type: "string", description: "A chat id or chatgpt.com chat link; \"current\" for this chat." },
        query: { type: "string", description: "Text to look for in chat titles (list)." },
        title: { type: "string", description: "New title for rename." },
        archived: { type: "boolean", description: "list: list archived chats instead." },
        page: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Turns to return for read (default 10)." },
      },
      required: ["action"],
    },
  },
  {
    name: "chatgpt_projects",
    kind: "execute",
    description:
      "Manage ChatGPT projects: spaces that group chats and give them shared instructions and files (sources) every chat in them can use. Read actions: list, get (instructions, files and chats), list_chats. " +
      "Changes: create, update (name/instructions), delete (removes the project), add_files (upload local files as sources), remove_files (by file id or name), " +
      "move_chats (into project_id, or out of projects with project_id \"\"). Use project_id \"current\" for the session's project and chat id \"current\" for this chat.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete", "add_files", "remove_files", "move_chats"] },
        project_id: { type: "string", description: "A project id (g-p-...) or project link; \"current\" for the session's project." },
        name: { type: "string" },
        instructions: { type: "string", description: "Instructions for every chat in the project." },
        paths: { type: "array", items: { type: "string" }, description: "add_files: local files to upload." },
        files: { type: "array", items: { type: "string" }, description: "remove_files: the project files' ids (file_...) or names." },
        chat_ids: { type: "array", items: { type: "string" }, description: "move_chats: chat ids or links." },
        page: { type: "integer", minimum: 1 },
      },
      required: ["action"],
    },
  },
  {
    name: "chatgpt_scheduled",
    kind: "execute",
    description:
      "Manage the ChatGPT account's scheduled tasks (prompts ChatGPT runs on its own on a schedule, posting each run to the task's chat). Read: list. " +
      "Changes: create (title, prompt, repeat, time and the days it needs), update (any of title, prompt and the schedule's parts; the rest stays), pause, resume, run (now), delete, by id or title. " +
      "Times are in the task's time zone (for a new task, this computer's unless timezone is given). Create or change tasks only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "create", "update", "pause", "resume", "run", "delete"] },
        task: { type: "string", description: "The task's id or title." },
        title: { type: "string", description: "create/update: the task's name." },
        prompt: { type: "string", description: "create/update: what ChatGPT does on each run, written as a request to it." },
        repeat: { enum: ["once", "hourly", "daily", "weekly", "monthly"], description: "create/update: how often it runs." },
        time: { type: "string", description: "create/update: the time it runs, HH:MM in 24 hours (hourly: the minute past each hour)." },
        days: { type: "array", items: { enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }, description: "weekly: the weekdays." },
        day: { type: "integer", minimum: 1, maximum: 31, description: "monthly: the day of the month." },
        date: { type: "string", description: "once: the day it runs (YYYY-MM-DD; default today, or tomorrow when the time has passed). Otherwise the first day it may run." },
        every: { type: "integer", minimum: 1, description: "Every n hours, days, weeks or months (default 1)." },
        timezone: { type: "string", description: "An IANA time zone such as Europe/Berlin." },
      },
      required: ["action"],
    },
  },
  {
    name: "chatgpt_account",
    kind: "read",
    description:
      "Read the ChatGPT account: limits (plan, the 5-hour and weekly usage windows and credits; check before long or expensive work such as deep research), models (the models this harness can pick), " +
      "memories (what ChatGPT's memory saved about the user, with ids), instructions (the account's custom instructions), scheduled (tasks ChatGPT runs on a schedule), " +
      "apps (the apps linked to the account, which Work and chats can use).",
    parameters: {
      type: "object",
      properties: { action: { enum: ["limits", "models", "memories", "instructions", "scheduled", "apps"] } },
      required: ["action"],
    },
  },
  {
    name: "chatgpt_personalization",
    kind: "execute",
    description:
      "Change the ChatGPT account's personalization: forget (delete saved memories by id or by text they contain) and set_instructions (the custom instructions every chat gets: " +
      "name, occupation, about_user, traits for how ChatGPT responds, enabled to turn them on or off; fields not given stay). Read them first with chatgpt_account. Change them only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["forget", "set_instructions"] },
        memories: { type: "array", items: { type: "string" }, description: "forget: memory ids, or text that matches exactly one memory each." },
        name: { type: "string", description: "set_instructions: what ChatGPT should call the user." },
        occupation: { type: "string", description: "set_instructions: the user's occupation." },
        about_user: { type: "string", description: "set_instructions: more about the user." },
        traits: { type: "string", description: "set_instructions: how ChatGPT should respond." },
        enabled: { type: "boolean", description: "set_instructions: false turns the custom instructions off for new chats." },
      },
      required: ["action"],
    },
  },
];

const READ_ACTIONS: Record<string, ReadonlySet<string>> = {
  chatgpt_chats: new Set(["list", "read"]),
  chatgpt_projects: new Set(["list", "get", "list_chats"]),
  chatgpt_scheduled: new Set(["list"]),
};

/** Whether a call of a ChatGPT account tool only reads the account (it then follows the workspace read policy). */
export function isChatGptAccountReadCall(name: string, args: Record<string, unknown>): boolean {
  if (name === "chatgpt_account") return true;
  return READ_ACTIONS[name]?.has(typeof args.action === "string" ? args.action : "") ?? false;
}

function chatIdArg(args: Record<string, unknown>, context?: ToolExecutionContext): string {
  const raw = typeof args.chat_id === "string" ? args.chat_id.trim() : "";
  const id = raw === "current" || !raw ? context?.chatId ?? "" : raw;
  if (!id) throw new Error("chat_id is required.");
  return chatgptChatId(id);
}

const time = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "");

/** The extension of a downloaded image, or undefined for anything else. */
function imageType(buf: Buffer): string | undefined {
  const head = buf.subarray(0, 12);
  if (head[0] === 0x89 && head.toString("latin1", 1, 4) === "PNG") return ".png";
  if (head[0] === 0xff && head[1] === 0xd8) return ".jpg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return ".webp";
  if (head.toString("latin1", 0, 3) === "GIF") return ".gif";
  return undefined;
}

export async function executeChatGptAccountTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const backend = context?.backend;
  if (!(backend instanceof ChatGptBackend)) return { ok: false, output: `${name} requires the ChatGPT backend.` };
  try {
    if (name === "chatgpt_projects") return await projectsTool(args, backend, cwd, context, signal);
    if (name === "chatgpt_account") return await accountTool(args, backend, signal);
    if (name === "chatgpt_scheduled") return await scheduledTool(args, backend, signal);
    if (name === "chatgpt_personalization") return await personalizationTool(args, backend, signal);
    return await chatsTool(args, backend, cwd, context, signal);
  } catch (err) {
    return { ok: false, output: `${name} failed: ${(err as Error).message}` };
  }
}

async function accountTool(args: Record<string, unknown>, backend: ChatGptBackend, signal?: AbortSignal): Promise<ToolExecutionResult> {
  switch (args.action) {
    case "models": {
      const models = await backend.listModels();
      return { ok: true, output: models.map((m) => `${m.id}: ${m.name}${m.description ? ` (${m.description})` : ""}`).join("\n") };
    }
    case "memories": {
      const memories = await backend.memories(signal);
      return { ok: true, output: memories.length ? memories.map((m) => `${m.id}  ${m.content}`).join("\n") : "ChatGPT has no saved memories." };
    }
    case "instructions":
      return { ok: true, output: formatInstructions(await backend.customInstructions(signal)) };
    case "scheduled":
      return { ok: true, output: formatTasks(await backend.scheduledTasks(signal)) };
    case "apps": {
      const apps = await backend.apps(signal);
      const own = apps.filter((a) => !a.builtIn);
      const builtIn = apps.filter((a) => a.builtIn);
      return {
        ok: true,
        output: [
          own.length ? `Linked apps:\n${own.map((a) => `- ${a.name} [${a.id}]${a.status !== "ACTIVE" ? ` (${a.status.toLowerCase()})` : ""}${a.description ? `: ${a.description.slice(0, 120)}` : ""}`).join("\n")}` : "No apps linked by the user (link them in ChatGPT's Apps settings).",
          builtIn.length ? `ChatGPT's own apps: ${builtIn.map((a) => a.name).join(", ")}` : "",
        ].filter(Boolean).join("\n\n"),
      };
    }
    default:
      return { ok: true, output: formatLimits(await backend.getUsageLimits(signal)) };
  }
}

function formatInstructions(ci: ChatGptCustomInstructions): string {
  const fields: Array<[string, string]> = [
    ["Name", ci.name], ["Occupation", ci.occupation], ["About the user", ci.aboutUser], ["How to respond", ci.traits], ["How to respond (older field)", ci.aboutModel],
  ];
  const set = fields.filter(([, v]) => v.trim());
  if (!set.length) return `The account has no custom instructions (${ci.enabled ? "on" : "off"}).`;
  return `Custom instructions (${ci.enabled ? "on" : "off"}):\n${set.map(([k, v]) => `${k}: ${v}`).join("\n")}`;
}

async function personalizationTool(args: Record<string, unknown>, backend: ChatGptBackend, signal?: AbortSignal): Promise<ToolExecutionResult> {
  if (args.action === "forget") {
    const keys = Array.isArray(args.memories) ? args.memories.filter((k): k is string => typeof k === "string" && k.trim() !== "") : [];
    if (!keys.length) return { ok: false, output: "memories (ids or text) is required." };
    const gone = await backend.forgetMemories(keys, signal);
    return { ok: true, output: `Deleted ${gone.length} memor${gone.length === 1 ? "y" : "ies"}:\n${gone.map((m) => `- ${m.content}`).join("\n")}` };
  }
  if (args.action === "set_instructions") {
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const change: Partial<ChatGptCustomInstructions> = {
      ...(text(args.name) !== undefined ? { name: text(args.name) } : {}),
      ...(text(args.occupation) !== undefined ? { occupation: text(args.occupation) } : {}),
      ...(text(args.about_user) !== undefined ? { aboutUser: text(args.about_user) } : {}),
      ...(text(args.traits) !== undefined ? { traits: text(args.traits) } : {}),
      ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
    };
    if (!Object.keys(change).length) return { ok: false, output: "Give at least one of name, occupation, about_user, traits, enabled." };
    return { ok: true, output: `Saved. ${formatInstructions(await backend.setCustomInstructions(change, signal))}` };
  }
  return { ok: false, output: `Unknown action "${String(args.action)}".` };
}

/** The schedule parts a tool call gives (for create, all it needs; for update, the ones to change). */
function scheduleArgs(args: Record<string, unknown>): Partial<TaskSchedule> {
  const out: Partial<TaskSchedule> = {};
  if (typeof args.repeat === "string") out.repeat = args.repeat as TaskSchedule["repeat"];
  if (typeof args.time === "string" && args.time.trim()) out.time = args.time.trim();
  if (Array.isArray(args.days)) out.days = args.days.filter((d): d is string => typeof d === "string").map((d) => d.toLowerCase().slice(0, 3));
  if (typeof args.day === "number") out.day = args.day;
  if (typeof args.date === "string" && args.date.trim()) out.date = args.date.trim();
  if (typeof args.every === "number") out.every = args.every;
  return out;
}

const nextRun = (t: { nextRun?: string; nextRunAt?: number }) =>
  t.nextRun ? t.nextRun.replace("T", " ").replace(/:00(?=[+-]\d\d:\d\d$|Z$)/, "") : time(t.nextRunAt);

function formatTasks(tasks: Awaited<ReturnType<ChatGptBackend["scheduledTasks"]>>): string {
  if (!tasks.length) return "No scheduled tasks. Create one with chatgpt_scheduled action create when the user asks.";
  return tasks.map((t) => `${t.id}  ${t.title || t.prompt.slice(0, 60)}  [${t.state}]${t.schedule ? `  ${t.schedule}` : ""}${t.active && (t.nextRun || t.nextRunAt) ? `  next ${nextRun(t)}` : ""}${t.chatId ? `  chat ${t.chatId}` : ""}\n  ${t.prompt.slice(0, 200)}`).join("\n");
}

async function scheduledTool(args: Record<string, unknown>, backend: ChatGptBackend, signal?: AbortSignal): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "list");
  if (action === "list") return { ok: true, output: formatTasks(await backend.scheduledTasks(signal)) };
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const timezone = text(args.timezone);
  if (action === "create") {
    const schedule = scheduleArgs(args);
    const title = text(args.title);
    const prompt = text(args.prompt);
    if (!title || !prompt) return { ok: false, output: "create needs title and prompt." };
    if (!schedule.repeat || !schedule.time) return { ok: false, output: "create needs repeat and time (HH:MM)." };
    const task = await backend.createTask({ title, prompt, schedule: schedule as TaskSchedule, timezone }, signal);
    return { ok: true, output: `Created "${task.title}" [${task.id}]: ${task.schedule}${task.nextRun || task.nextRunAt ? `, next ${nextRun(task)}` : ""}. Each run posts to the task's chat.` };
  }
  const key = typeof args.task === "string" ? args.task.trim() : "";
  if (!key) return { ok: false, output: "task (id or title) is required." };
  switch (action) {
    case "pause":
    case "resume": {
      const task = await backend.setTaskActive(key, action === "resume", signal);
      return { ok: true, output: `${action === "pause" ? "Paused" : "Resumed"} "${task.title}".` };
    }
    case "update": {
      const schedule = scheduleArgs(args);
      const title = text(args.title);
      const prompt = text(args.prompt);
      if (!title && !prompt && !Object.keys(schedule).length && !timezone) return { ok: false, output: "update needs at least one of title, prompt, repeat, time, days, day, date, every, timezone." };
      const task = await backend.updateTask(key, { title, prompt, schedule, timezone }, signal);
      return { ok: true, output: `Updated "${task.title}": ${task.schedule}${task.active && (task.nextRun || task.nextRunAt) ? `, next ${nextRun(task)}` : ""}.` };
    }
    case "run": {
      const task = await backend.runTask(key, signal);
      return { ok: true, output: `Started "${task.title}"; its reply appears in its chat${task.chatId ? ` (${chatgptChatUrl(task.chatId)})` : ""}.` };
    }
    case "delete": {
      const task = await backend.deleteTask(key, signal);
      return { ok: true, output: `Deleted the scheduled task "${task.title}".` };
    }
    default:
      return { ok: false, output: `Unknown action "${action}".` };
  }
}

async function chatsTool(
  args: Record<string, unknown>,
  backend: ChatGptBackend,
  cwd: string,
  context: ToolExecutionContext | undefined,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "");
  if (action === "list") {
    const page = typeof args.page === "number" ? args.page : 1;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const chats = (await backend.listChats({ page, signal, archived: args.archived === true })).filter((c) => !query || c.title.toLowerCase().includes(query));
    if (chats.length === 0) return { ok: true, output: query ? `No chats on page ${page} match "${query}".` : `No chats on page ${page}.` };
    return {
      ok: true,
      output: chats.map((c) => `${c.id}  ${c.pinned ? "[pinned] " : ""}${c.title}${c.updatedAt ? `  (${time(c.updatedAt * 1000)})` : ""}`).join("\n"),
    };
  }
  const chatId = chatIdArg(args, context);
  // Neither call fails for an id that names no chat: each would report a change that did not happen.
  if ((action === "delete" || action === "unshare") && !chatId.startsWith(CHATGPT_NEW_CHAT_PREFIX) && !isChatGptChat(chatId)) {
    return { ok: false, output: `Not a ChatGPT chat id: ${chatId}.` };
  }
  switch (action) {
    case "read": {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const history = await backend.getChatHistory(chatId, { turns: limit });
      const body = history.messages.map((m) => `## ${m.role === "user" ? "User" : `ChatGPT${m.model ? ` (${m.model})` : ""}`}\n${m.content}${m.images?.length ? `\n[${m.images.length} image(s)]` : ""}`).join("\n\n");
      return { ok: true, output: `${history.title || chatId} (${chatgptChatUrl(chatId)})\n\n${body}` };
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
      return { ok: true, output: `${action === "pin" ? "Pinned" : "Unpinned"} ${chatId}.` };
    case "archive":
    case "unarchive":
      if (action === "archive" && chatId === context?.chatId) return { ok: false, output: "Refusing to archive the chat this session is using." };
      await backend.updateChat(chatId, { archived: action === "archive" }, signal);
      return { ok: true, output: `${action === "archive" ? "Archived" : "Restored"} ${chatId}.` };
    case "images": {
      const { text, images } = await backend.chatMedia(chatId, signal);
      if (!images.length) return { ok: true, output: `No images in the chat's recent replies.${text ? `\nReply: ${text.slice(0, 300)}` : ""}` };
      const dir = path.join(cwd, "chatgpt-images");
      const saved: string[] = [];
      let failed = 0;
      let number = 0;
      for (const url of images) {
        const buf = await backend.downloadImage(url, signal).catch(() => undefined);
        signal?.throwIfAborted();
        const ext = buf && imageType(buf);
        if (!buf || !ext) {
          failed++;
          continue;
        }
        fs.mkdirSync(dir, { recursive: true });
        // A file saved for an earlier reply stays; the same picture is not saved twice.
        for (;;) {
          const file = path.join(dir, `${chatId.slice(0, 8)}-${++number}${ext}`);
          try {
            fs.writeFileSync(file, buf, { flag: "wx" });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
            if (!fs.readFileSync(file).equals(buf)) continue;
          }
          saved.push(file);
          break;
        }
      }
      const missed = failed ? `\n${failed} image${failed === 1 ? "" : "s"} could not be downloaded.` : "";
      return { ok: true, output: saved.length ? `Saved:\n${saved.join("\n")}${missed}` : "The images could not be downloaded." };
    }
    case "share":
      return { ok: true, output: `Public link (anyone with it can read the chat): ${await backend.shareChat(chatId, signal)}` };
    case "unshare":
      return { ok: true, output: (await backend.unshareChat(chatId, signal)) ? "Deleted the public link." : "This chat has no public link." };
    case "delete":
      if (chatId === context?.chatId) return { ok: false, output: "Refusing to delete the chat this session is using." };
      await backend.deleteChat(chatId, signal);
      return { ok: true, output: `Deleted ${chatId}.` };
    default:
      return { ok: false, output: `Unknown action "${action}".` };
  }
}

async function projectsTool(
  args: Record<string, unknown>,
  backend: ChatGptBackend,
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
    return chatgptProjectId(value);
  };
  const link = (projectId: string) => `https://chatgpt.com/g/${projectId}/project`;
  const chatLines = (chats: Array<{ id: string; title: string }>) => chats.map((c) => `${c.id}  ${c.title}`).join("\n") || "No chats in this project.";
  switch (action) {
    case "list": {
      const list = await api.listProjects(backend, signal);
      return { ok: true, output: list.map((p) => `${p.id}  ${p.name}${p.instruction ? `  (instructions: ${p.instruction.slice(0, 60)})` : ""}`).join("\n") || "No projects." };
    }
    case "get": {
      const p = await api.getProject(backend, id(), signal);
      const chats = await api.listProjectChats(backend, p.id, 1, signal);
      const files = await backend.projectFiles(p.id, signal);
      const fileLines = files.map((f) => `${f.id}  ${f.name}  (${Math.max(1, Math.round(f.size / 1024))} KB)`).join("\n") || "No files.";
      return { ok: true, output: `${p.name} [${p.id}]\nInstructions: ${p.instruction || "(none)"}\nOpen: ${link(p.id)}\n\nFiles:\n${fileLines}\n\nChats:\n${chatLines(chats)}` };
    }
    case "add_files": {
      const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string" && p.trim() !== "") : [];
      if (!paths.length) return { ok: false, output: "Pass local file paths in paths." };
      const target = id();
      const added = await backend.addProjectFiles(target, paths.map((p) => readLocalFile(cwd, p)), signal);
      return { ok: true, output: `Added to project ${target}:\n${added.map((f) => `- ${f.name} [${f.id}]`).join("\n")}` };
    }
    case "remove_files": {
      const keys = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === "string" && f.trim() !== "") : [];
      if (!keys.length) return { ok: false, output: "Pass the files' ids or names in files." };
      const target = id();
      const gone = await backend.removeProjectFiles(target, keys, signal);
      return { ok: true, output: `Removed from project ${target}: ${gone.map((f) => f.name).join(", ")}.` };
    }
    case "move_chats": {
      const raw = typeof args.project_id === "string" ? args.project_id.trim() : undefined;
      const target = raw === "" ? "" : id();
      const chatIds = Array.isArray(args.chat_ids) ? args.chat_ids.filter((c): c is string => typeof c === "string" && c.trim() !== "") : [];
      if (!chatIds.length) return { ok: false, output: "Pass chat ids in chat_ids." };
      const chats = chatIds.map((chat) => (chat === "current" ? context?.chatId ?? "" : chatgptChatId(chat)));
      // Checked before the first move, so a mistake in the list does not leave half of it moved.
      const unknown = chatIds.filter((_, i) => !isChatGptChat(chats[i]));
      if (unknown.length) return { ok: false, output: `Not ChatGPT chat ids: ${unknown.join(", ")}. Nothing was moved.` };
      for (const chat of chats) await backend.moveChat(chat, target, signal);
      return { ok: true, output: target ? `Moved ${chatIds.length} chat(s) into project ${target}.` : `Moved ${chatIds.length} chat(s) out of projects.` };
    }
    case "list_chats": {
      const page = typeof args.page === "number" ? args.page : 1;
      return { ok: true, output: chatLines(await api.listProjectChats(backend, id(), page, signal)) };
    }
    case "create": {
      if (!text(args.name)) return { ok: false, output: "name is required for create." };
      const created = await api.createProject(backend, { name: text(args.name), instruction: text(args.instructions) }, signal);
      return { ok: true, output: `Created project ${text(args.name)} [${created}]: ${link(created)}` };
    }
    case "update":
      await api.updateProject(backend, id(), {
        ...(text(args.name) ? { name: text(args.name) } : {}),
        ...(typeof args.instructions === "string" ? { instruction: args.instructions } : {}),
      }, signal);
      return { ok: true, output: "Updated the project." };
    case "delete": {
      const target = id();
      // The session's project may have been given as a link.
      if (context?.projectId && chatgptProjectId(context.projectId).toLowerCase() === target.toLowerCase()) {
        return { ok: false, output: "Refusing to delete the project this session works in." };
      }
      await api.deleteProject(backend, target, signal);
      return { ok: true, output: `Deleted project ${target}.` };
    }
    default:
      return { ok: false, output: `Unknown action "${action}".` };
  }
}
