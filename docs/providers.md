<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Web chats

chatrig is one agent over two web chats: Qwen Web (chat.qwen.ai) and Gemini Web (gemini.google.com, experimental). The agent loop, local tools, permissions, subagents, hooks, skills, ACP clients such as T3 Code, and the OpenAI-compatible proxy are shared; each service is a **provider** that connects them to its web app.

| Service | Model ids | Sign in | Docs |
| --- | --- | --- | --- |
| Qwen Web | `qwen3.7-plus` and the rest of `chatrig models` | `chatrig login qwen` | [Overview](../README.md) |
| Gemini Web | `gemini-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` | `chatrig login gemini` | [Gemini Web](./gemini.md) |

`chatrig login` signs in to both, one after the other; you can skip either.

## How the agent picks a service

- **The model.** A conversation runs on the service of its model. Choose a Gemini model (the Model option in T3 Code, `-m gemini-4-hydrogen` in the terminal) and the conversation moves to Gemini Web: a new chat there, opened with a summary of the conversation so far. A new session starts on `CHATRIG_DEFAULT_MODEL` (default `qwen3.7-plus`), or on Gemini Web when only Gemini is signed in.
- **Tools.** Both services' tools are always offered, as long as one account of the service is signed in: `qwen_web` and `ask_qwen`, `gemini_web` and `ask_gemini`, the account tools of each, and `generate_image` with `service: "qwen"` or `"gemini"`. A tool of the other service runs in a chat of its own there; the conversation's chat stays where it was.
- **Subagents.** Each subagent runs on the service of its `model`, so the lead agent can hand a task to Gemini from a Qwen conversation, or the other way round.
- **Limits.** When an account runs out of limits, the conversation continues on the next signed-in account of the same service, then on the other service with its default model. `--no-account-failover` or `CHATRIG_ACCOUNT_FAILOVER=0` turns this off.

Each service keeps its own data: Qwen Web in `~/.chatrig`, Gemini Web in `~/.chatrig/providers/gemini` (Chrome profiles, limits, statistics), and its own helper daemon (port 8788 for Qwen, 8789 for Gemini). Sessions, jobs and checkpoints are shared.

## How a provider fits in

```
CLI / ACP (T3 Code, Zed, ...)        OpenAI proxy
        │                                │
   AgentSession  ── local tools,         │
        │           permissions,         │
        │           subagents            │
        │                                │
   AccountPool   ── a backend per service and account
        │
   ChatBackend   ── the provider (src/backend/types.ts)
        │
   Chrome profile per service and account (CDP)
```

A provider is a `ChatBackend` (`src/backend/types.ts`): it creates and continues chats, streams a turn, and optionally lists and deletes chats, reads limits, uploads files, downloads media and manages projects. `createBrowserBackend({ service })` in `src/backends.ts` makes one and runs every call of it in its service's scope (`inService` in `src/config.ts`), so the paths, Chrome, limits and helper daemon it reaches are its own. `AccountPool` (`src/qwen/accounts.ts`) holds the backends of both services and every account, created on first use. A provider declares what its service cannot do, and the session adapts:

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
2. Add the service to `HarnessProvider` and `SERVICES` in `src/config.ts`, with `serviceOfModel()`, `serviceOfChat()`, `serviceName()` and a default model in `defaultModelFor()`, and its backend to `createBrowserBackend()`.
3. Add its tools to `builtinToolSpecs()` and `serviceTools()` if it has any.
4. Keep generation inside the service's own page: send turns the way the page does, never forge its signatures or bypass sign-in or captchas.
5. Keep tests offline (parsers, fixtures, `MockQwenBackend`) and update the docs in the same change.
