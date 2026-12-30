# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Run `chatrig login claude --ssh user@host` on your computer to sign in on a Linux server. Inside an SSH session, `chatrig login claude` automatically selects `--remote` if the server has no display. [Sign in over SSH](./docs/browser.md#sign-in-over-ssh) covers setup for all four services.
- `chatrig chat` keeps a conversation open in the terminal. `chatrig compare -m qwen,claude "/review"` asks for independent reviews in plan mode. Use `--json` to process each result separately.
- `chatrig run`, `-p` and `compare` accept `-` for standard input.
- `chatrig status` (also `doctor`) and `chatrig models` accept a service name, `--offline` and `--json`. Use [`status --check`](./docs/terminal.md#check-sign-in) to verify sign-in before running a script.

### Changed

- Interactive `login` offers a choice of services. Use `--all` to skip the menu. Sign-in output now includes a first command to try.
- Running `chatrig` shows a short list of examples. `--help` groups options and commands by task.
- On Linux without a desktop, Qwen Web also runs headless after sign-in.
- A wildcard allow rule no longer covers a command that chains, redirects or substitutes, and **Always allow** saves exactly the approved command.
- With the workspace sandbox, commands write to the session's project only, and not to `.chatrig/` or the hooks and config of an existing repository.
- `CHATRIG_QUOTA_PORT` is now the first of four daemon ports, one for each web chat.
- A message is no longer sent a second time when ChatGPT or Claude is slow to start a reply.
- The `chatrig` launcher no longer puts Homebrew and `/usr/local/bin` ahead of your own `PATH`. Tool folders missing from it go ahead of the system ones, so nvm and Python virtual environments keep their place, also in the agent's shell commands.
- Values that were silently ignored are refused: bad numbers for `--max-steps`, `--days`, `--page`, `--limit` and `--port`, a `-w` folder that does not exist, an empty `--resume`, `--web-mode` with a model of another web chat, and Qwen Web's own commands elsewhere. `serve --port 0` picks a free port.
- `--continue --project` continues the latest chat of that project. `login --all` goes on to the next service after a timeout and lists what to retry.
- The OpenAI-compatible proxy follows `tool_choice: "none"`, `parallel_tool_calls: false` and `thinking: false`, returns generated images and media, and answers 429 or 503 for usage limits and overload. It answers 400 for `n` above 1, file, audio or video parts, an empty conversation and a `tools` value that is not a list. On Gemini Web, ChatGPT and Claude, an unset, `low` or `medium` effort means automatic thinking instead of the highest level.
- `grep` searches hidden files but leaves out secret files such as `.env` and keys, paths that rules deny to `read_file`, and `node_modules`. `web_fetch` refuses binary files and says when a download stopped at 5 MB.
- On Linux, the shell sandbox stops the programs a command leaves running when it returns. Use a background job for a server.
- `claude_web` saves only the files of the current turn. Taking a chat out of its project (`claude_chats`, `qwen_projects`) needs an empty `project_id`, not a missing one.

### Security

- Writing a file that grants permissions or runs commands, such as `.chatrig/` or a git hook, asks first, in `auto-accept-edits` too. Sandboxed commands could reach outside the project by setting their working directory; they cannot now.
- A rule such as `bash(npm test*)` could approve a second command chained after the first.
- One typed answer could approve two permission requests raised by parallel subagents.
- `chatrig serve` refuses web pages of other sites and, on a loopback address, unknown host names. `CHATRIG_PROXY_HOSTS` lists extra names.
- `web_fetch` applies deny rules to every redirect and to the address a rendered page ends on. A rule for a website also covers it written with a trailing dot.
- A hook that answers `ask` makes chatrig ask you, also in `full-access`. Deny rules for reading cover files handed to subagents.
- Sandboxed commands can no longer plant git hooks by replacing `.git`, creating a hooks folder, rewriting a worktree's `.git` file or writing into a submodule.
- Sandboxed commands can no longer write outside the project by putting a symbolic link in place of a cache, temporary or project folder. A project reached through a link in a folder they may write is refused.
- The `browser` tool hides passwords in the page snapshots it sends to the web chat, keeps screenshots readable only by you and opens no tab for a refused address.
- The usage-bar daemons refuse requests that name a host they do not know, so web pages cannot read them. `CHATRIG_PROXY_HOSTS` applies to them too.
- Chat and project ids `.` and `..` are refused: they could send a delete to the address of all chats.
- The permission prompt for a protected file no longer offers **Always allow**, which held only once.

### Fixed

- A resumed web chat no longer shows the messages chatrig sent on its own, such as tool results and requests to try again, as yours.
- The first reply in a new branch of a ChatGPT chat no longer repeats the earlier replies, and the tool calls in them no longer run again.
- A ChatGPT page that stalls while loading is loaded once more before the turn fails.
- Status distinguishes cached sign-ins from live checks and omits CDP addresses. Qwen Web suggests remote login when verification is needed on a server.
- Gemini Web reads replies on accounts that use `executeGraphqlStream` as well as accounts that use `processSession`.
- Gemini Web recognises the updated model picker and tools menu when opening an existing chat.
- Qwen Web renews the token and repeats a request that comes back `Unauthorized`, as happens right after Chrome starts. Before, the turn failed with `Authentication required` on an account that was signed in.
- Qwen Web keeps the model list only from a signed-in session. A guest gets two models, and caching them made clients reject the others for six hours.
- A Qwen request held by a captcha no longer waits for ever: a headless turn fails with the command to run, a turn in a window waits for you, and a turn that stays silent for five minutes is stopped.
- `chatrig login qwen` sends one short message and deletes it, so a pending captcha appears and can be completed.
- A refused sign-in marks the account: `chatrig accounts` and account failover stop counting it as signed in until you sign in again. `accounts` dates a reading that is more than a day old.
- Qwen Web keeps the access token issued last, and renews a revoked one when it reads limits.
- Gemini Web shows the page's own error, such as a region refusal, instead of a stalled reply. An account whose Google sign-in expired says so instead of answering as a guest without a word.
- ChatGPT works on accounts without a model picker (Free). Their limit is labelled as a 30-day window, and `auto` is no longer listed as a model.
- A signed-out Claude tab behind a browser check asks you to sign in instead of reporting a security verification.
- The helper daemon, which serves T3 Code's usage bars, stays running after the T3 Code agent that started it exits.
- Clicks land on controls that move while a page is still loading.
- `chatrig status --check` exits with code 1 when parts of a web app cannot be found.
- `/rewind` after `/clear`, `/new` or `/resume` no longer overwrites files with content of the previous conversation, and now also undoes subagents' changes.
- Editing a file that is not UTF-8 is refused instead of damaging its text.
- A cancelled or stalled reply no longer blocks the session, and a mistake in `permissions.json` is reported instead of dropping every rule and overwriting the file.
- Long command output keeps the end of both streams, one very long line no longer bypasses the read limit, and search returns its results when a folder cannot be read. A file that quotes tool-call markup is written as it is.
- `chatrig serve` survives malformed requests and `--host ::1`, and stops a reply when the client disconnects.
- ACP clients can open Gemini and Claude chats from their list. `-m` is kept with `acp`, `--resume` and `--continue`, and `--cdp` and `--headless` work with every command.
- Moving a session to another web chat no longer carries over its project or Qwen Web mode, and returning takes the project up again.
- Gemini Web no longer sends a message twice after a slow upload or a restart, appends leftover composer text, or glues a retried reply to a refusal. Cancel stops uploads and Tasks, `[cite]` in code is kept, a refused video fails at once, and pinning, unsharing and schedules act on the right item.
- ChatGPT and Claude report an error that cuts a reply short instead of returning the part as the answer. A chat that mentions Cloudflare's check is no longer taken for one, citation markers no longer flash in streamed text, a reply about ChatGPT's own tools failing is not shown before chatrig asks again, and file downloads, scheduled tasks and second deep research runs work as expected.
- Qwen Web failover no longer skips an account that is only out of video or image credits, and cancel works during a captcha hold and a file upload.
- A Chrome that fails to start is closed, two processes no longer launch Chrome on one profile, and polling usage bars no longer keeps an idle Chrome open.
- Tool results that could not be sent, after the step limit, a cancel or a failed send, go with your next message. Tool calls in a reply recovered after a dropped connection run, and history is not sent again into a web chat that already holds it.
- Cancel ends a turn that waits for an approval, stops commands and terminals that are still opening, and is noticed within seconds by video requests, uploads, downloads, new chats, the `browser` tool and Chrome startup.
- A tool-call tag mentioned in text or shown in a code block is no longer run and no longer hides the rest of the reply. Calls missing their closing tags run, and text arguments stay text, also through the proxy.
- A command that leaves a program running returns at once, very large output no longer piles up in memory, `bash_kill` stops what a finished job left without touching an unrelated process, and `edit_file` works on files with Windows line endings. Reading or writing a pipe or device is refused instead of hanging.
- `web_fetch` decodes pages with their own character set, keeps code blocks, XML and Markdown intact and no longer stalls on very large or broken HTML.
- Hooks that start a background program or have a broken entry no longer hang or crash the turn. Unreadable instruction files, unusual skill headers, `$` in command arguments and `/review` before the first commit no longer fail.
- Subagents use your image and video models, count in `/usage`, show their notices and get tool call ids of their own. One forked onto another web chat receives the conversation as text.
- ACP clients can run slash commands with files attached, and a message that only begins like a command reaches the model with its files. `/resume 2` and `/project 2` mean the rows that were listed, a chat of another service is opened and deleted there, and resuming it with another model works.
- `--cdp` also reaches the other web chats, `status` says `signed out` when the service says so, a cancelled one-shot run exits with code 130, Ctrl+C stops a piped chat, `/compact` and `serve`, and output piped into `head` no longer crashes.
- Qwen Web: the first turn after the token expires no longer fails when the web app renews it at the same moment, a network failure during renewal does not mark the account signed out, a busy service does not start a second video, and usage bars and billing dates are right after a window renews.
- Gemini Web: tools, models, thinking levels, Tasks, dialogs and sign-in are recognised on a Russian interface. A stalled reply is stopped, a temporary chat stays temporary on retry, a deleted chat fails instead of starting over, and Deep Research, video and the account tools no longer repeat, drop or change the wrong thing.
- A ChatGPT or Claude reply that stops in the middle is recovered or reported instead of returned as the answer. A reply saying it cannot use an offered tool is asked once more, a slow send is not clicked twice, and code and links are no longer rewritten.
- ChatGPT branching works on a Russian interface, usage windows carry their real length, a Work run whose status cannot be read is not reported as finished, and projects, files, scheduled tasks and image downloads report what failed.
- Claude keeps output file names with spaces, saves each artifact once in its last version, records a limit that fails a turn, and no longer shows an error as an empty project or a missing link.
- `npm run dev` starts again.

## [0.2.2] - 2026-12-10

### Fixed

- On Linux chatrig finds Google Chrome, Chromium and Brave where their packages install them. Before, it looked only in the macOS locations and fell back to Playwright's Chromium.
- `chatrig login gemini --email-file … --password-file …` gets past Google's passkey prompt in a Chrome with a window. Chrome's own "No passkeys available" dialog used to cover the page, so the sign-in stopped there.
- The authenticator code file is read when Google asks for the code, not at the start, so a code written there during the sign-in is still valid.
- Gemini Web's messages point to `chatrig login gemini` instead of the removed `--provider` flag.

## [0.2.1] - 2026-12-08

### Added

- Releases carry `chatrig.tgz`, the same package under a fixed name. `npm install -g https://github.com/c0nn3ct-info/chatrig/releases/latest/download/chatrig.tgz` installs or updates to the latest release, without a build from source.

### Changed

- Dependencies: commander 15, zod 4 and `@agentclientprotocol/sdk` 2.12.1.

### Fixed

- `chatrig login gemini`, `chatgpt` and `claude` close chatrig's Chrome once you are signed in, so later requests start it headless. Requests used to reuse the sign-in window until Chrome idled out. With `CHATRIG_HEADLESS=0` or `<SERVICE>_SHOW_WINDOW=1` the window is minimized as before.
- Claude: when Cloudflare's check replaces the chat page during a reply, the request stops at once and asks for `chatrig login claude`. It used to fail two minutes later with "Claude stopped sending the reply".

## [0.2.0] - 2026-12-08

### Added

- Claude (experimental) joins the shared CLI, ACP agent and OpenAI-compatible proxy. It uses the signed-in web composer and reads responses as a stream. Includes projects, chat tools, attachments, Search, Research, Artifacts and usage windows. Its Chrome runs headless like Gemini Web's and ChatGPT's; `chatrig login claude` opens a window for sign-in and security checks. See `docs/claude-web.md`.
- Website at [chatrig.c0nn3ct.info](https://chatrig.c0nn3ct.info): the landing page and the docs in English and Russian, built from `site/` and published to GitHub Pages. `docs/` is generated from the same sources.
- Repository documentation: English and Russian READMEs, `docs/`, contributing and security guides, issue and pull request templates, CI and Dependabot.
- Apache-2.0 license.
- Architecture diagram in the README.
- Deleting a conversation deletes its web chats: `/clear`, ACP `session/delete` and deleted T3 Code threads remove the chats the session created (its own, subagent, `ask_qwen` and image chats). Chats that were only attached are kept. Failed deletions are retried by the helper daemon.
- Subagent context control: a task can be an object with `files`, `conversation` (`none`, `summary`, `recent`, `full`, `fork`), `instructions`, `skills`, a `tools` allowlist, `system`, and per-task `access`, `model` and `thinking`. `dry_run` shows the exact first message of each subagent.
- One agent over Qwen Web and Gemini Web (experimental): a conversation runs on the service of its model and moves when the model changes; both services' tools are offered in every conversation (`qwen_web`, `ask_qwen`, `gemini_web`, `ask_gemini`, `generate_image` with `service`), each running in a chat of its own on the other service; subagents run on the service of their model; when every account of a service is out of limits the conversation continues on the other. `chatrig login` signs in to both, and `status`, `models`, `accounts`, `chats`, `limits`, `usage` and `projects` cover both (name one to narrow them). Gemini Web keeps its own Chrome profiles and home. Turns are typed into the page and sent with CDP input (a tab per concurrent turn, claimed across processes; minimized window or headless); replies are decoded from Gemini's WebChannel stream. Models `gemini-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` with the picker's thinking level; chat list, history, resume, rename, pin, delete and public links; notebooks as projects; the 5-hour and weekly usage windows for `limits`, T3 usage bars (helper daemon on port 8789) and account failover; estimated token usage; attachments; image, video and music generation; `gemini_web` (Search, Deep Research with sources, Canvas, video, music, Guided Learning, Task), `ask_gemini` in temporary chats, `gemini_chats`, `gemini_notebooks`, `gemini_account`, `gemini_settings` (Personal Intelligence); `GEMINI.md` instructions; sign-in from credential files. See `docs/gemini.md` and `docs/providers.md`.
- ChatGPT (chatgpt.com, experimental) as the third web chat of the same agent: models `gpt-6.2`, `gpt-6` and `gpt-5.6` with the picker's power (`--thinking` disabled, auto, enabled for Instant, Medium, High), checked against the request the page sends. Turns are pasted into the page's composer in pieces under 10,000 characters, so the prompt stays literal and inline, and sent with CDP mouse input; the page builds the request with its own sentinel and Turnstile tokens, and the reply is read from its event stream (thought summaries, images, the model that answered). Headless Chrome by default with its own profiles and home (`~/.chatrig/providers/chatgpt`), a tab per concurrent turn, a helper daemon on port 8790 with T3 usage bars for the 5-hour and weekly windows, and account failover. Chat list, history, `--resume` and `--continue`, rename, pin, archive, delete and public links through the web app's own `backend-api` reads; ChatGPT projects as projects; attachments; `generate_image` with `service: "chatgpt"` (full-size originals, edits of uploaded images); `chatgpt_web` (`search`, `deep_research` followed to its report with sources, `study`; sandbox files in the reply are downloaded); `ask_chatgpt` in temporary chats; `chatgpt_chats`, `chatgpt_projects`, `chatgpt_account` (limits, models, memories, custom instructions, scheduled tasks). When a model answers an agent turn with ChatGPT's own built-in tools, chatrig asks it once more for `<local_tool_call>` blocks. `chatrig login chatgpt` signs in in a window. `chatgpt_web` also runs ChatGPT's Work mode (`work`) in a chat of its own and follows the job to its final reply; `chatgpt_scheduled` creates scheduled tasks from a title, prompt and schedule, changes them (title, prompt, time, days, repeat) and lists, pauses, resumes, runs now and deletes them. `chatgpt_web` also runs ChatGPT's file apps (`documents`, `spreadsheets`, `presentations`, `pdf`) and attaches local files (`files`) to edit; `chatgpt_projects` uploads and removes a project's files and moves chats into and out of projects; `chatgpt_account` lists linked apps; `chatgpt_personalization` deletes memories and changes the custom instructions. Reading the account through these tools follows the read policy. `/rewind` and forked subagents continue from an earlier reply with ChatGPT's "Branch in new chat". Weather cards (hourly forecasts included), currency widgets, status badges and citations the page draws reach the agent as plain text, also while streaming. The OpenAI-compatible proxy sends ChatGPT, Gemini and Claude requests to temporary chats, which stay out of the account's history, and deletes Qwen Web's chats after the response (`--keep-chats` keeps them); it uploads images from `image_url` parts, tells the model to prefer the client's functions, and on ChatGPT stops an answer that starts with its own web search and asks again. See `docs/chatgpt.md`.
- Several Qwen accounts at once: `--account <name>` (or `CHATRIG_ACCOUNT`) gives each account its own Chrome profile, saved session, caches, sessions and Chrome process; `chatrig accounts` lists them. In T3 Code, add one provider per account; the helper daemon serves each account's usage bars with `?account=` and closes each idle Chrome. When an account runs out of Qwen Web limits, a session continues on the next signed-in account in a new chat with a summary of the conversation (off with `--no-account-failover` or `CHATRIG_ACCOUNT_FAILOVER=0`).

### Changed

- The docs follow the usual order (getting started, clients, using the agent, providers, reference, help), with one page per web chat; Qwen Web's two pages are one, and permission modes are described in Tools and permissions.
- CI, Pages and release workflows use actions that run on Node 24.
- The system instructions tell the model that a chat app's own built-in tools cannot reach chatrig's tools, and name `gemini_web` and `chatgpt_web` next to `qwen_web`.
- Gemini Web runs headless by default, presented as the same Chrome with a window, so no window shows on screen (`CHATRIG_HEADLESS=0` for a minimized window); its Chrome stays open for 60 idle minutes. Passkey prompts go to a virtual authenticator and a sign-in page ends the turn with a sign-in message. The default model is 4 Hydrogen on Google AI Pro and Ultra, model lists follow the account's plan, and a session that moves to another account keeps a model that plan offers. `CHATRIG_HEADLESS` now applies without `--headless`.
- Gemini Web: tasks are followed to the end, and a question a task asks (such as permission to use a browser) is reported with its options and answered with `gemini_web` (`task`, `chat`, `answer`). `gemini_skills` manages the account's skills (which replaced Gems), `gemini_notebooks` manages notebook sources (websites and uploaded files), and `gemini_scheduled` lists, pauses, resumes, runs, edits and deletes scheduled tasks (created with a task); skills can also be added from Google's ready-made set and turned on and off, notebooks take pasted text as a source, and `gemini_account` reads connectors and the Daily brief. New tabs open in the background, so the minimized harness window no longer comes back on screen.
- Renamed from Qwen Browser Harness to **chatrig** (repository `c0nn3ct-info/chatrig`, package and command `chatrig`) now that it drives more than one service. Environment variables are `CHATRIG_*`, the data directory is `~/.chatrig`, and settings, commands and skills live in `.chatrig/` and `~/.config/chatrig/`.
- T3 Code usage bars are shorter and ranked: one-line labels with counts ("Model requests 470/500"), model names from the catalog, only the models used today, one Agent & Deep Research line, and the plan as the account label.
- Subagents no longer receive project instructions and the skills index unless the task asks for them (`instructions: true`, `skills: true`).
- Custom commands and skills are read from `.agents/` (project) and `~/.agents/` next to `.chatrig/` and `~/.config/chatrig/`; `.claude/` and `~/.claude/` are no longer read. Project instructions come from `AGENTS.md` and `QWEN.md`; `CLAUDE.md` is no longer read, and hooks no longer get `CLAUDE_PROJECT_DIR` (use `CHATRIG_PROJECT_DIR`).
- The repository moved to [c0nn3ct-info/chatrig](https://github.com/c0nn3ct-info/chatrig), with a rewritten README, a logo, a social preview image and a tag-based release workflow.

### Removed

- The Toad terminal UI. `chatrig` without a command prints its help, and `chatrig chat` is gone. Work interactively in T3 Code or another ACP client (`chatrig acp`), or hold a conversation from the shell with `chatrig -p` and `--continue`.

### Fixed

- Gemini Web's generated images are saved at their original size (2048 px for a square image) instead of the 512 px preview, under the extension of their real format.
- After a native Qwen function call was stopped, an image or video request sent right away was stored without a parent and broke the chat (`INVALID_FIRST_MSG` on the next turn). The harness now waits until Qwen closes the stopped reply.
- A stray closing `</tool_call>` tag no longer shows up in the agent's reply.
- The harness marks its own chat.qwen.ai tab and keeps using it. Before, it took the first chat.qwen.ai tab in its Chrome, which could be a tab the person opened, and reloading that tab cut the harness's requests.

## [0.1.0] - 2026-12-04

First version.

### Added

- `chatrig` CLI with the Toad terminal UI, one-shot runs (`-p`, `run`) and JSON/NDJSON output.
- ACP provider for T3 Code and other ACP clients (`chatrig acp`): session list, load and resume, inline history, config options, slash commands, diffs in tool calls and approval requests.
- OpenAI-compatible proxy (`chatrig serve`) with streaming and tool calls.
- Coding agent tools: file read, search, edit and write; shell with background jobs and a sandbox (Seatbelt, bubblewrap); `web_fetch`; a test browser tab; subagents; MCP servers; hooks; custom commands and skills; project instructions; permission modes and saved rules.
- Session controls: resume existing chats, `/history`, `/older`, `/rewind` with file checkpoints, `/compact` and automatic compaction, `/fork`, `/steer`, `/review`.
- Qwen Web features: web modes (search, deep research, web dev, artifacts, slides and more), image generation and editing, video and podcast jobs, `ask_qwen`, projects, chat management, memories and the library.
- Reading images and documents with `read_file`.
- Limits (`/limits`, `chatrig limits`), usage and cost statistics (`/usage`, `chatrig usage`) and usage bars in T3 Code through the helper daemon.
- Automatic retries when Qwen Web is overloaded; errors are shown in the reply instead of ending the session.
- Lighter browser use: Chrome closes after it has been idle, and limits and chat lists are read without the browser when Qwen allows it.
