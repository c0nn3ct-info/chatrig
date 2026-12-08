import fs from "node:fs";
import path from "node:path";
import { chatgptChatId, chatgptProjectId } from "../chatgpt/api.js";
import { ChatGptBackend, chatgptChatUrl } from "../chatgpt/backend.js";
import { formatLimits } from "../qwen/limits.js";
import * as api from "../qwen/workspace-api.js";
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
      "Manage ChatGPT projects: spaces that group chats and give them shared instructions. Read actions: list, get (instructions and chats), list_chats. " +
      "Changes: create, update (name/instructions), delete (removes the project). Use project_id \"current\" for the session's project.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete"] },
        project_id: { type: "string", description: "A project id (g-p-...) or project link; \"current\" for the session's project." },
        name: { type: "string" },
        instructions: { type: "string", description: "Instructions for every chat in the project." },
        page: { type: "integer", minimum: 1 },
      },
      required: ["action"],
    },
  },
  {
    name: "chatgpt_scheduled",
    kind: "execute",
    description:
      "Manage the ChatGPT account's scheduled tasks (prompts ChatGPT runs on its own on a schedule, posting each run to the task's chat). Read: list. Changes: pause, resume, run (now), delete, by id or title. " +
      "To create one, use chatgpt_web with tool \"work\" and a prompt such as \"Every weekday at 8:00 AM, send me ...\". Change or create tasks only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "pause", "resume", "run", "delete"] },
        task: { type: "string", description: "The task's id (Automation_...) or title." },
      },
      required: ["action"],
    },
  },
  {
    name: "chatgpt_account",
    kind: "read",
    description:
      "Read the ChatGPT account: limits (plan, the 5-hour and weekly usage windows and credits; check before long or expensive work such as deep research), models (the models this harness can pick), " +
      "memories (what ChatGPT's memory saved about the user), instructions (the account's custom instructions), scheduled (tasks ChatGPT runs on a schedule).",
    parameters: {
      type: "object",
      properties: { action: { enum: ["limits", "models", "memories", "instructions", "scheduled"] } },
      required: ["action"],
    },
  },
];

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
    if (name === "chatgpt_projects") return await projectsTool(args, backend, context, signal);
    if (name === "chatgpt_account") return await accountTool(args, backend, signal);
    if (name === "chatgpt_scheduled") return await scheduledTool(args, backend, signal);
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
      return { ok: true, output: memories.length ? memories.map((m) => `- ${m.content}`).join("\n") : "ChatGPT has no saved memories." };
    }
    case "instructions": {
      const ci = await backend.customInstructions(signal);
      if (!ci.aboutUser && !ci.aboutModel) return { ok: true, output: "The account has no custom instructions." };
      return {
        ok: true,
        output: `Custom instructions (${ci.enabled ? "on" : "off"}):\n` +
          `${ci.aboutUser ? `About the user: ${ci.aboutUser}\n` : ""}${ci.aboutModel ? `How to respond: ${ci.aboutModel}` : ""}`.trim(),
      };
    }
    case "scheduled":
      return { ok: true, output: formatTasks(await backend.scheduledTasks(signal)) };
    default:
      return { ok: true, output: formatLimits(await backend.getUsageLimits(signal)) };
  }
}

function formatTasks(tasks: Awaited<ReturnType<ChatGptBackend["scheduledTasks"]>>): string {
  if (!tasks.length) return "No scheduled tasks. Create one with chatgpt_web tool \"work\" when the user asks.";
  return tasks.map((t) => `${t.id}  ${t.title || t.prompt.slice(0, 60)}  [${t.state}]${t.schedule ? `  ${t.schedule}` : ""}${t.active && (t.nextRun || t.nextRunAt) ? `  next ${t.nextRun ? t.nextRun.replace("T", " ").replace(/:00(?=[+-]\d\d:\d\d$|Z$)/, "") : time(t.nextRunAt)}` : ""}${t.chatId ? `  chat ${t.chatId}` : ""}\n  ${t.prompt.slice(0, 200)}`).join("\n");
}

async function scheduledTool(args: Record<string, unknown>, backend: ChatGptBackend, signal?: AbortSignal): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "list");
  if (action === "list") return { ok: true, output: formatTasks(await backend.scheduledTasks(signal)) };
  const key = typeof args.task === "string" ? args.task.trim() : "";
  if (!key) return { ok: false, output: "task (id or title) is required." };
  switch (action) {
    case "pause":
    case "resume": {
      const task = await backend.setTaskActive(key, action === "resume", signal);
      return { ok: true, output: `${action === "pause" ? "Paused" : "Resumed"} "${task.title}".` };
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
      for (const url of images) {
        const buf = await backend.downloadImage(url).catch(() => undefined);
        const ext = buf && imageType(buf);
        if (!buf || !ext) continue;
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${chatId.slice(0, 8)}-${saved.length + 1}${ext}`);
        fs.writeFileSync(file, buf);
        saved.push(file);
      }
      return { ok: true, output: saved.length ? `Saved:\n${saved.join("\n")}` : "The images could not be downloaded." };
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
      return { ok: true, output: `${p.name} [${p.id}]\nInstructions: ${p.instruction || "(none)"}\nOpen: ${link(p.id)}\n\nChats:\n${chatLines(chats)}` };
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
      if (target === context?.projectId) return { ok: false, output: "Refusing to delete the project this session works in." };
      await api.deleteProject(backend, target, signal);
      return { ok: true, output: `Deleted project ${target}.` };
    }
    default:
      return { ok: false, output: `Unknown action "${action}".` };
  }
}
