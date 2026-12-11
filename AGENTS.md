# AGENTS.md

Guidance for AI coding agents (and humans) working in this repository. User documentation is in `README.md`, `site/content/docs` (the source) and `docs/` (generated from it); contribution rules are in `CONTRIBUTING.md`.

## What this is

`chatrig` is one coding agent over four web chat services: Qwen Web (chat.qwen.ai), Gemini Web (gemini.google.com), ChatGPT (chatgpt.com) and Claude (claude.ai). There is one command, `chatrig`; a conversation runs on the service of its model, and tools and subagents of another service run there in chats of their own. It drives a real Chrome tab over CDP (Playwright `connectOverCDP`), runs an agent loop with local tools on top of the service's chats, and serves it as an ACP server (T3 Code and other ACP clients), a one-shot CLI and an OpenAI-compatible proxy. See `docs/providers.md` for how providers fit in.

## Commands

```bash
bun install          # or npm install
npm run typecheck    # tsc --noEmit
npm run build        # tsup -> dist/cli.js (bin/chatrig runs it)
npm test             # vitest run
```

Run all three checks before you finish; build before testing, since some tests run `dist/cli.js`. Rebuild before testing a linked `chatrig` or T3 Code: they run `dist/`, not `src/`.

## Layout

| Path | Responsibility |
| --- | --- |
| `src/cli.ts` | Commander CLI: commands, global options, one-shot runs |
| `src/acp/server.ts` | ACP agent: sessions, config options, slash commands, permission requests, trace log |
| `src/agent/session.ts` | Agent loop: turns, tool rounds, rewind, compaction, subagents, hooks |
| `src/agent/tools.ts` | Local tool definitions and execution |
| `src/agent/*.ts` | Permissions, sandbox, background jobs, hooks, instructions, commands and skills, history state |
| `src/qwen/protocol.ts` | `QwenBackend` interface, stream parsing, `MockQwenBackend` |
| `src/qwen/browser-backend.ts` | Real backend: in-page `fetch` through the Qwen tab, streaming, retries, uploads |
| `src/gemini/` | Gemini Web backend: composer input over CDP, reply decoded from the `processSession` downstream |
| `src/chatgpt/` | ChatGPT backend: composer pastes and CDP clicks, reply decoded from the `/backend-api/f/conversation` event stream (`stream.ts`), backend-api readers (`api.ts`), models and power (`models.ts`), usage windows (`limits.ts`) |
| `src/claude/` | Claude browser backend, completion stream, account limits and models |
| `src/browser/human-input.ts` | Humanized pointer input over CDP for providers that drive their page |
| `src/backends.ts` | Creates a service's backend and runs its calls in that service's scope (`inService`) |
| `src/backend/types.ts` | Provider-neutral names of the backend interface (`ChatBackend`, `TurnParams`, ...); new provider code uses these |
| `src/qwen/direct-client.ts` | Requests from Node with the saved session (token refresh, account services, read-only chat API) |
| `src/qwen/limits.ts`, `usage-ledger.ts`, `quota-server.ts` | Limits, usage statistics, the helper daemon (T3 usage bars, idle Chrome shutdown) |
| `src/browser/` | Chrome launch and CDP broker, activity tracking, daemon launcher |
| `src/openai/server.ts` | OpenAI-compatible proxy |
| `tests/` | Vitest tests, one file per area |

## Rules

- **Tests never touch real state.** No network, no Chrome, no Qwen account, and never the real `~/.chatrig`: stub `CHATRIG_HOME` with a temporary directory. Use `MockQwenBackend` or the fake browser environment in `tests/browser-backend.test.ts`.
- **Generation stays in the browser.** Requests that Qwen's anti-bot script signs must go through the Qwen tab. Do not add code that forges signatures or bypasses captchas or sign-in; verification is always completed by the user.
- **Optional features are best effort.** Statistics, caches, the session snapshot and the helper daemon must never fail or block a turn.
- **Secrets.** Never log or commit cookies, tokens or prompt text. Files with session data are written with mode `0600`.
- **Gemini Web is driven through its page.** Turns are typed and sent with CDP input in a tab that one process claims at a time (window.name plus a lock file); replies are read from the network. Do not inject scripts into Gemini's page or call its generation endpoint directly; reads (chat list, history, limits) may use its batchexecute and GraphQL calls from the page.
- **Several processes share one Chrome and one Qwen tab per account** (ACP clients, the proxy, the daemon). Avoid per-client CDP state such as `exposeBinding` or request interception on the shared tab.
- **ChatGPT is driven through its page.** The prompt goes into the composer as paste events of under 10,000 characters (typed or inserted text is read as Markdown and escaped; one larger paste becomes an attachment), and send is clicked with CDP input; the page builds the request with its own sentinel, proof-of-work and Turnstile tokens. Never call `/backend-api/f/conversation` or the sentinel endpoints directly. Reads (chat list, history, projects, limits, downloads) may call the web app's `backend-api` from the page with the session's token, as the page does. The composer keeps hidden copies of its controls: page finders must pick visible elements. Branches come from the reply's "Branch in new chat" menu item, never from `/backend-api/conversation/new_branch` (it returns a draft the page has not saved). Scheduled tasks go through `/backend-api/automations/save` (the page's iCalendar VEVENT: DTSTART with TZID, plus RRULE), `/automation/{id}/run`, `set_status` and `remove`; a project's files are uploaded through its Sources tab (the page's own upload) and removed with `DELETE /backend-api/projects/{id}/files/{file_id}`.
- **Several services, one agent.** Code that reads paths, limits or the browser through `src/config.ts` works for the service in scope (`inService`, `currentProvider()`). A backend made by `createBrowserBackend()` runs every call in its own service's scope (methods and plain objects of methods such as `projectsApi`); code outside a backend that needs a service passes it explicitly (`serviceName(service)`, `defaultModelFor(service)`). Sessions, jobs and checkpoints are shared; Chrome profiles, limits and statistics are per service.
- **Accounts.** Everything tied to a Qwen sign-in (Chrome profile, `session.json`, caches, ACP sessions) takes an account and lives in `accountHome(account)`; logs, jobs, checkpoints and the usage log stay in the shared home. Code that runs for another account than the process's own (failover, the helper daemon) passes the account explicitly.
- **T3 Code restarts `chatrig acp`** around turns and reconnects with `session/load`; keep session state in `~/.chatrig/sessions/`, not in memory only.
- **The site is built from Alloy and never restyles it.** `site/` takes its components and tokens from `@c0nn3ct-info/alloy`; its stylesheets style the site's own classes and never an Alloy one (`.al-*`), and CI fails on one. What the page needs and Alloy lacks goes into Alloy as a release, and the site then takes that release. Alloy's utility classes (`al-state`, `al-sr-only`) may go on the site's own elements.
- **Docs move with behavior.** Update `README.md`, `README.ru.md`, the docs pages and `CHANGELOG.md` when options or behavior change. The docs source is `site/content/docs` (`<page>.mdx` in English, `<page>.ru.mdx` in Russian); `docs/` and `docs/ru/` are generated from it with `npm run export-docs` in `site/`, so never edit them by hand. Write the Russian pages and `README.ru.md` as native Russian text with the same facts as the English ones, not as a line-by-line translation. Keep the prose plain: no em dashes, no emoji in headings, no bold labels on list items.
- **Commits** follow Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
