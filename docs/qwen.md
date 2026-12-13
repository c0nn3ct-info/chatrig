<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Qwen Web

Sign in with `chatrig login qwen` and check the session with `chatrig status qwen --check`. For a Linux server without a desktop, run `chatrig login qwen --ssh user@host` from your computer. After [sign-in over SSH](./browser.md#sign-in-over-ssh), Qwen runs headless on that server by default.

The [default model](./providers.md) is `qwen3.7-plus`. chatrig sends each generation request from the chat.qwen.ai tab with `fetch()` so Qwen's own script can sign it. See [Browser and session](./browser.md).

## Modes

Besides plain chat, Qwen Web has modes such as search, deep research and image generation. There are two ways to use them:

- In agent mode, the `qwen_web` tool runs a mode inside the current chat and returns the result to the agent.
- For a direct request, choose **Qwen Web mode** in ACP, use `/web-mode`, or pass `--web-mode` on the command line.

```bash
chatrig --web-mode search run "Find the official ACP documentation"
chatrig --web-mode artifacts -p "Create an HTML status page"
chatrig run "Draw an architecture diagram with generate_image and save it to docs/arch.png"
```

| Mode | What it does |
| --- | --- |
| `search` | Web search answer |
| `deep_research`, `deep_research_webdev` | Long research reports |
| `web_dev`, `artifacts`, `slides` | Generated web pages, artifacts and slide decks |
| `learn`, `travel`, `agent_mode` | Qwen's specialized assistants |
| `image`, `image_edit` | Switch the chat to image generation or editing |
| `video` | Video generation job (HappyHorse and Wan models) |
| `podcast` | Podcast generation job |

`video` and `podcast` wait for Qwen's background job. The `qwen_web` tool accepts `video_model`, `video_ratio`, `video_seconds` and `images`. Jobs are saved, so `qwen_account` (`media_jobs`, `media_result`) can collect the result later, even after a restart.

Available modes and limits depend on the model, your plan and Qwen settings. Results arrive as text, code, links and images. Real-time voice, the visual editors for results and Qwen's built-in MCP accounts stay in the web interface.

## Images

- `generate_image` creates or edits images and saves the result locally. `images` gives input images, `path` the output file, `size` and `model` control generation.
- Image models are listed by `chatrig models` with their allowed sizes (`qwen-image-3.0`, `qwen-image-3.0-pro`). Choose one with `--image-model` or `/image-model`.
- Input images are uploaded to Qwen through its storage service. In an image chat, attaching an image switches to editing at the original size.

## Asking other models: `ask_qwen`

`ask_qwen` asks another Qwen model in a separate chat and returns its text answer. `prompts` takes up to 8 independent questions: each gets its own chat, and up to three run at once. With `project_id`, the question is asked in a new chat of that [project](#projects), so the answer uses the project's instructions and files (`"current"` means the session's project).

## Projects

A Qwen Web project holds instructions and files that the server applies to every chat in it. The agent can create chats inside a project and has tools to manage projects and chats.

```bash
chatrig projects                                         # list projects
chatrig run "Update the README from the project notes" --project <projectId>
chatrig --project <projectId> -p "Summarize the notes"   # the new chat is created in the project
```

In ACP clients, choose a project with the **Project** option or `/projects` and `/project <id | number | none>`; the **Chat** menu then lists that project's chats. Changing the project opens a new web chat on the next prompt and carries recent text context over, like `/fork`. `/project-new <name>` creates a project and selects it.

## Agent tools

| Tool | Actions |
| --- | --- |
| `qwen_projects` | List and inspect projects and their chats; create, rename and delete projects (their chats are kept); edit instructions; upload local files to the knowledge base and remove them; move chats in and out |
| `qwen_chats` | Search all chats; list recent, pinned and archived chats; read messages; rename, pin, archive, clone and delete chats (except the current session's chat) |
| `qwen_account` | Limits and usage; saved memories and memory settings; built-in tool settings; the library of generated files, images, videos and reports; video and podcast jobs |

Reading runs without approval. Changes, uploads and deletions ask for approval, are refused in `plan` mode and run directly in `full-access` mode.

Not supported: public share links for chats and artifacts, folders, voice synthesis and cloning, community features, deleting memories, buying plans or credits.

## Limits

`/limits`, `chatrig limits` (`--json` for scripts) and `qwen_account` → `limits` show what Qwen Web reports:

- your plan and when it renews;
- the shared model usage pool;
- per-model daily limits;
- credits for images, video, daily credits and Agent / Deep Research.

T3 Code can show the same data as usage bars; see [T3 Code](./t3-code.md#usage-bars).

Limits are read from the saved session without Chrome when possible ([Browser and session](./browser.md#requests-without-the-browser)).

## Usage and cost

`/usage [days]`, `chatrig usage [--days N] [--json]` and `qwen_account` → `usage` show:

- requests and tokens (input, cached, output) by model and by day, for the last N days (`--days` in the CLI, 7 days for `qwen_account`); `/usage` in an ACP client adds the current session's totals;
- an estimated cost per request: the plan price spread over the requests recorded in the current billing period;
- the credit balance and recent credit changes.

Qwen Web is a flat subscription and reports no per-request price, so the cost per request is the plan price divided by the requests made in the billing period. Token counts come from Qwen's replies to requests made through `chatrig` on this machine; use of the web site itself is not counted. The log is `~/.chatrig/usage.ndjson`.
