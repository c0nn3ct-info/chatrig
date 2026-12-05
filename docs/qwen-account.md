# Projects and account

## Projects

A Qwen Web project holds instructions and files that the server applies to every chat in it. The harness can create chats inside a project and gives the agent tools to manage projects and chats.

```bash
qwen-web projects                                         # list projects
qwen-web run "Update the README from the project notes" --project <projectId>
qwen-web --project <projectId> chat                       # new chats are created in the project
```

In ACP clients and Toad, choose a project with the **Project** option or `/projects` and `/project <id | number | none>`; the **Chat** menu then lists that project's chats. Changing the project opens a new web chat on the next prompt and carries recent text context over, like `/fork`. `/project-new <name>` creates a project and selects it.

## Agent tools

| Tool | Actions |
| --- | --- |
| `qwen_projects` | List and inspect projects and their chats; create, rename and delete projects (their chats are kept); edit instructions; upload local files to the knowledge base and remove them; move chats in and out |
| `qwen_chats` | Search all chats; list recent, pinned and archived chats; read messages; rename, pin, archive, clone and delete chats (except the current session's chat) |
| `qwen_account` | Limits and usage; saved memories and memory settings; built-in tool settings; the library of generated files, images, videos and reports; video and podcast jobs |

Reading runs without approval. Changes, uploads and deletions ask for approval, are refused in `plan` mode and run directly in `full-access` mode. In `plan` mode only `qwen_account` is available.

Not supported: public share links for chats and artifacts, folders, voice synthesis and cloning, community features, deleting memories, buying plans or credits.

## Limits

`/limits`, `qwen-web limits` (`--json` for scripts) and `qwen_account` → `limits` show what Qwen Web reports:

- your plan and when it renews;
- the shared model usage pool;
- per-model daily limits;
- credits for images, video, daily credits and Agent / Deep Research.

T3 Code can show the same data as usage bars; see [T3 Code](./t3-code.md#usage-bars).

Limits are read from the saved session without Chrome when possible ([Browser and session](./browser.md#requests-without-the-browser)).

## Usage and cost

`/usage [days]`, `qwen-web usage [--days N] [--json]` and `qwen_account` → `usage` show:

- requests and tokens (input, cached, output) for this session, today and the last N days, by model and by day;
- the plan price spread over the requests in the current billing period;
- the credit balance and recent credit changes.

Qwen Web is a flat subscription and reports no per-request price, so the cost per request is the plan price divided by the requests made in the billing period. Token counts come from Qwen's replies to requests made through `qwen-web` on this machine; use of the web site itself is not counted. The log is `~/.qwen-browser-harness/usage.ndjson`.
