# Providers

The harness drives a web chat service in a real Chrome profile and puts a coding agent on top of it. The agent loop, local tools, permissions, subagents, hooks, skills, ACP clients such as T3 Code, and the OpenAI-compatible proxy do not depend on the service; a **provider** connects them to one.

| Provider | Command | Service | Docs |
| --- | --- | --- | --- |
| `qwen` (default) | `chatrig`, or `qwen-web` | chat.qwen.ai | [README](../README.md) |
| `gemini` | `gemini-web`, or `chatrig --provider gemini` | gemini.google.com | [Gemini Web](./gemini.md) |

A process runs one provider (`--provider`, `CHATRIG_PROVIDER`). Each provider has its own home directory, so its Chrome profiles, accounts, sessions, limits and statistics stay apart, and its own helper daemon port (8788 for Qwen, 8789 for Gemini).

## How a provider fits in

```
CLI / ACP (T3 Code, Zed, ...) / OpenAI proxy
        │
   AgentSession  ── local tools, permissions, subagents, compaction
        │
   ChatBackend   ── the provider (src/backend/types.ts)
        │
   Chrome profile per account (CDP)
```

A provider is a `ChatBackend` (`src/backend/types.ts`): it creates and continues chats, streams a turn, and optionally lists and deletes chats, reads limits, uploads files, downloads media and manages projects. `src/backends.ts` picks the backend of the running provider. A provider declares what its service cannot do, and the session adapts:

| Capability | Effect when set |
| --- | --- |
| `excludedTools` | built-in tools the provider cannot serve are left out of the tool list |
| `canBranch: false` | `/rewind` continues in a new chat with the conversation so far |
| `canFork: false` | a subagent with `conversation: "fork"` gets the conversation as text |
| `chatUrl()` | links to chats in summaries and reports |
| `deleteChat()` | `/clear`, deleted sessions and the daemon's queue delete chats through it |
| `projectsApi` | `--project`, `/projects`, the Project option and project tools use it |
| `onResponseCreated` with a new chat id | the chat is created with the first reply (owned chats are renamed) |

Provider-specific tools (for example `gemini_web` or `qwen_web`) come from `builtinToolSpecs()` in `src/agent/tools.ts`.

## Adding a provider

1. Implement `ChatBackend` in `src/<provider>/`, against the names in `src/backend/types.ts`.
2. Add the provider to `HarnessProvider` and `currentProvider()` in `src/config.ts`, a default model, and the backend to `createBrowserBackend()`, `cliName()` and `serviceName()` in `src/backends.ts`.
3. Add its tools to `builtinToolSpecs()` if it has any, and a launcher in `bin/`.
4. Keep generation inside the service's own page: send turns the way the page does, never forge its signatures or bypass sign-in or captchas.
5. Keep tests offline (parsers, fixtures, `MockQwenBackend`) and update the docs in the same change.
