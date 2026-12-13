<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# How providers work

A provider connects the agent to a web chat. Switching providers changes where the model runs. Your working directory, local tools, permission rules, hooks and skills stay with the agent.

| Service | Model ids | Sign in | Docs |
| --- | --- | --- | --- |
| Qwen Web | `qwen3.7-plus` and the rest of `chatrig models` | `chatrig login qwen` | [Qwen Web](./qwen.md) |
| Gemini Web | `gemini-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` | `chatrig login gemini` | [Gemini Web](./gemini.md) |
| ChatGPT | `gpt-6.2`, `gpt-6`, `gpt-5.6` | `chatrig login chatgpt` | [ChatGPT](./chatgpt.md) |
| Claude | `claude-sonnet-5-5` | `chatrig login claude` | [Claude](./claude-web.md) |

Run `chatrig login` to choose several services or `chatrig login --all` to sign in to all four. On a Linux server without a desktop, you can [sign in over SSH](./browser.md#sign-in-over-ssh).

## How the agent picks a provider

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/providers-dark.png">
  <img alt="One session, several web chats: the conversation runs on its model's provider; another provider's tool and a subagent on another provider's model each run in a chat of their own there; when limits run out the conversation moves to the next account, then to the next provider." src="./assets/providers-light.png">
</picture>

Choose a model in T3 Code or pass its ID in the terminal, for example `-m gemini-4-hydrogen`. New sessions prefer `CHATRIG_DEFAULT_MODEL` (default `qwen3.7-plus`). If chatrig finds no saved account for that service, it uses the first service with a saved account in the order shown above. Switching services during a conversation opens a new chat with a summary of the previous one.

A tool can use another service without moving the main conversation. For example, `ask_claude` can ask for a second opinion in a separate Claude chat while the main conversation stays on Gemini. Each signed-in service offers its own account tools, `*_web` and `ask_*` commands. The `generate_image` tool accepts `qwen`, `gemini` or `chatgpt` as its `service`. A subagent's `model` determines which service it uses.

When an account reaches a usage limit, chatrig tries the next signed-in account on the same service, then another service's default model. To stay on the original account and service, use `--no-account-failover` or `CHATRIG_ACCOUNT_FAILOVER=0`. [Model comparisons](./terminal.md#compare-models) always keep the requested models and report failures individually.

Each service stores its Chrome profiles, limits and statistics separately. Sessions, jobs and checkpoints are shared.

| Service | Default directory | Helper port |
| --- | --- | --- |
| Qwen Web | `~/.chatrig` | 8788 |
| Gemini Web | `~/.chatrig/providers/gemini` | 8789 |
| ChatGPT | `~/.chatrig/providers/chatgpt` | 8790 |
| Claude | `~/.chatrig/providers/claude` | 8791 |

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
