<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Claude (experimental)

## Sign in and run a turn

```bash
chatrig login claude
chatrig models --refresh
chatrig -m claude-sonnet-5-5 -p "Summarize the current workspace"
```

Use the Claude model picker in T3 Code or the model ID in the OpenAI-compatible proxy. The Claude account determines which models and web tools are available. The `--thinking` values `disabled`, `auto`, and `enabled` select Low, Medium, and High Effort.

Claude gets a Chrome profile of its own under `~/.chatrig/providers/claude`. Chrome runs headless by default, so nothing appears on screen; `CHATRIG_HEADLESS=0` or `CLAUDE_SHOW_WINDOW=1` uses a window. When Claude asks for a security check, the turn stops and asks you to run `chatrig login claude`, which opens a window for it. `CLAUDE_MAX_TABS` sets the per-process concurrency limit (default 3). The helper daemon uses port 8791 and closes the browser after 60 idle minutes by default.

To attach to an already running browser, pass its CDP endpoint through `--cdp` or `CHATRIG_CDP_URL`. When that browser already has a Claude tab, chatrig uses that tab and runs one turn at a time.

## Chats and tools

- Use `chatrig chats claude` to find existing conversations. Pass a `cl_...` ID or a Claude chat link to `--resume`.
- Use `chatrig projects claude` to find a project ID for `--project`. Project tools also manage project instructions and knowledge documents.
- `claude_web` runs Search, Research, or Artifacts, and saves the artifacts and files Claude makes in the workspace.
- `ask_claude` sends independent questions to temporary chats. `claude_chats`, `claude_projects`, and `claude_account` expose chat, project, and account operations.
- `chatrig limits claude` reads the usage windows Claude reports. The account pool uses the cached windows for failover.
- Put Claude-specific workspace instructions in `CLAUDE.md`.

The prompt goes into the web composer and is sent through the page, and the response stream is read from the browser. Rewinding starts a new chat with the conversation up to the chosen turn.
