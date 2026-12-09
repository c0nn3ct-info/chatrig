<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# How providers work

In chatrig, the AI web chats you use work as one agent. The agent loop, local tools, permissions, subagents, hooks, skills, ACP clients such as T3 Code, and the OpenAI-compatible proxy are shared; each web chat is a **provider** that connects them to its web app. These providers ship today:

| Service | Model ids | Sign in | Docs |
| --- | --- | --- | --- |
| Qwen Web | `qwen3.7-plus` and the rest of `chatrig models` | `chatrig login qwen` | [Overview](../README.md) |
| Gemini Web | `gemini-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` | `chatrig login gemini` | [Gemini Web](./gemini.md) |
| ChatGPT | `gpt-6.2`, `gpt-6`, `gpt-5.6` | `chatrig login chatgpt` | [ChatGPT](./chatgpt.md) |
| Claude | `claude-sonnet-5-5` | `chatrig login claude` | [Claude](./claude-web.md) |

`chatrig login` opens each provider's sign-in in turn; skip the ones you do not use.

## How the agent picks a provider

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/providers-dark.png">
  <img alt="One session, several web chats: the conversation runs on its model's provider; another provider's tool and a subagent on another provider's model each run in a chat of their own there; when limits run out the conversation moves to the next account, then to the next provider." src="./assets/providers-light.png">
</picture>

- **The model.** A conversation runs on the provider of its model. Choose a Gemini model (the Model option in T3 Code, `-m gemini-4-hydrogen` in the terminal) and the conversation moves to Gemini Web: a new chat there, opened with a summary of the conversation so far. A new session starts on `CHATRIG_DEFAULT_MODEL` (default `qwen3.7-plus`), or on another provider when only that one is signed in.
- **Tools.** Every provider's own tools are offered, as long as one of its accounts is signed in: `qwen_web` and `ask_qwen`, `gemini_web` and `ask_gemini`, `chatgpt_web`, `ask_chatgpt`, `claude_web`, `ask_claude`, the account tools of each, and `generate_image` with `service: "qwen"`, `"gemini"` or `"chatgpt"`. A tool of another provider runs in a chat of its own there; the conversation's chat stays where it was.
- **Subagents.** Each subagent runs on the provider of its `model`, so the lead agent can hand a task to another provider than its own.
- **Limits.** When an account runs out of limits, the conversation continues on the next signed-in account of the same provider, then on another provider with its default model. `--no-account-failover` or `CHATRIG_ACCOUNT_FAILOVER=0` turns this off.

Each provider keeps its own data: Qwen Web in `~/.chatrig`, Gemini Web in `~/.chatrig/providers/gemini`, ChatGPT in `~/.chatrig/providers/chatgpt`, Claude in `~/.chatrig/providers/claude` (Chrome profiles, limits, statistics), and its own helper daemon (port 8788 for Qwen, 8789 for Gemini, 8790 for ChatGPT, 8791 for Claude). Sessions, jobs and checkpoints are shared.

## How a provider fits in

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/layers-dark.png">
  <img alt="How a provider fits in: ACP clients and the CLI go through AgentSession, which runs the agent loop, local tools, permissions and subagents; the OpenAI-compatible proxy skips it and returns tool calls to its client. Both reach AccountPool, which holds a ChatBackend per service and account (Qwen Web, Gemini Web, ChatGPT and Claude), and each backend drives its own Chrome profile over CDP." src="./assets/layers-light.png">
</picture>

A provider is a `ChatBackend` (`src/backend/types.ts`): it creates and continues chats, streams a turn, and optionally lists and deletes chats, reads limits, uploads files, downloads media and manages projects. `createBrowserBackend({ service })` in `src/backends.ts` makes one and runs every call of it in its service's scope (`inService` in `src/config.ts`), so the paths, Chrome, limits and helper daemon it reaches are its own. `AccountPool` (`src/qwen/accounts.ts`) holds the backends of every service and account, created on first use. A provider declares what its service cannot do, and the session adapts:

| Capability | Effect when set |
| --- | --- |
| `excludedTools` | built-in tools the provider cannot serve are left out of the tool list |
| `canBranch: false` | `/rewind` continues in a new chat with the conversation so far |
| `canFork: false` | a subagent with `conversation: "fork"` gets the conversation as text |
| `chatUrl()` | links to chats in summaries and reports |
| `deleteChat()` | `/clear`, deleted sessions and the daemon's queue delete chats through it |
| `projectsApi` | `--project`, `/projects`, the Project option and project tools use it |
| `onResponseCreated` with a new chat id | the chat is created with the first reply (owned chats are renamed) |

A service's own tools come from `builtinToolSpecs()` in `src/agent/tools.ts`, and `serviceTools()` says which ones belong to it.

## Adding a provider

1. Implement `ChatBackend` in `src/<provider>/`, against the names in `src/backend/types.ts`.
2. Add the service to `HarnessProvider` and `SERVICES` in `src/config.ts`, with `serviceOfModel()`, `serviceOfChat()`, `serviceName()` and a default model in `defaultModelFor()`, and its backend to `createBrowserBackend()`. Model ids and chat ids must tell the services apart: ChatGPT's chat ids, for example, are UUIDs of version 8, Qwen Web's of version 4.
3. Add its tools to `builtinToolSpecs()` and `serviceTools()` if it has any.
4. Keep generation inside the service's own page: send turns the way the page does, never forge its signatures or bypass sign-in or captchas. A provider that types into the page can use the pointer helpers in `src/browser/human-input.ts`, as ChatGPT's does.
5. Keep tests offline (parsers, fixtures, `MockQwenBackend`) and update the docs in the same change.
