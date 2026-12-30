<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Claude (experimental)

The chatrig agent works on Claude (claude.ai) next to Qwen Web, Gemini Web and ChatGPT, in one session: a Claude model moves the conversation there, Claude's tools (`claude_web`, `ask_claude`) are offered in every conversation, and subagents can run on Claude models. The agent loop, local tools, permissions, hooks, skills, ACP clients such as T3 Code, and the OpenAI-compatible proxy are the same. See [How providers work](./providers.md) for how the services work together.

```bash
chatrig login claude
chatrig status claude --check
chatrig models claude --refresh
chatrig -p "Explain this repo" --mode plan -m claude-sonnet-5-5
chatrig limits claude               # the 5-hour and weekly usage windows
chatrig chats claude                # the account's chat list
chatrig projects claude             # the account's projects
```

`chatrig acp` (the T3 Code provider) and `chatrig serve` (the OpenAI-compatible proxy) serve Claude models next to the others; the model picks the service. The proxy sends each request to an incognito chat, since the request carries the whole conversation, so its chats stay out of the account's history. To start sessions on Claude, set `CHATRIG_DEFAULT_MODEL=claude-sonnet-5-5`.

## Sign-in

Run `chatrig login claude` to sign in through Chrome. For a separate work profile, run `chatrig login claude --account work` and use `--account work` on subsequent commands.

If you run the agent on a Linux server without a desktop, start [sign-in over SSH](./browser.md#sign-in-over-ssh) from your computer with `chatrig login claude --ssh user@host`. Verify the session on the server. Claude runs headless by default after sign-in.

If Claude asks for verification or the session expires, the current turn stops. Repeat login for the same profile to complete the check, then retry the request.

## Models and effort

| ID | In the model picker |
| --- | --- |
| `claude-sonnet-5-5` | Sonnet 5.5 (the default) |
| `claude-opus-5-5` | Opus 5.5 (Pro, Max and Ultra plans) |
| `claude-fable-5-2` | Fable 5.2 (Max and Ultra, or Pro with credits) |
| `claude-haiku-5-5` | Haiku 5.5 |

`chatrig models --refresh` reads the models from the account's picker. The picker's Effort follows `--thinking` (and the Thinking option in T3 Code):

| `--thinking` | Effort |
| --- | --- |
| `disabled` | Low |
| `auto` (the default) | Medium |
| `enabled` | High |

Each turn, chatrig checks the request the page sent: when the model or the effort differ from the ones asked for (the plan lacks the model, or the picker changed), the turn reports it as a notice.

## Instructions and projects

- Project instructions come from `AGENTS.md` and `CLAUDE.md`, from the repository root down to the working directory.
- Claude projects are chatrig's projects: they group chats and give them shared instructions and knowledge documents. `--project <id or claude.ai/project link>`, the Project option and `/projects`, `/project`, `/project-new` in T3 Code start new chats inside a project; `claude_projects` manages them.
- The account's own preferences, styles and memories apply to every chat, including chatrig's. `claude_account` shows them.

## Tools

Claude's own tools are offered in every conversation once an account is signed in, whichever web chat the conversation runs on; from a conversation on another service each runs in a Claude chat of its own:

| Tool | What it does |
| --- | --- |
| `claude_web` | Runs a web app mode: `search` (web search with cited sources), `research` (in-depth research across many sources, with citations) or `artifacts` (interactive HTML, React, SVG and Mermaid artifacts, or documents, spreadsheets and PDFs made in Claude's sandbox). The artifacts and files of the current turn are saved to `claude-files/` (or the directory in `path`) |
| `ask_claude` | Asks another Claude instance in an incognito chat, kept out of the history; `prompts` takes up to 8 independent questions |
| `claude_chats` | Lists (also archived chats), reads, renames, pins, unpins, archives, restores and deletes chats, moves a chat into a project or out of it (with an empty `project_id`), downloads the files and artifacts of a chat's recent replies, and creates or removes a public link |
| `claude_projects` | Lists, reads, creates, updates and deletes projects, and adds or removes their knowledge documents (local text files or text) |
| `claude_account` | Reads the usage windows, the models, the memories, the preferences, the skills, the connectors and the styles of the account |

Claude makes no raster images: `generate_image` runs on Qwen Web, Gemini Web or ChatGPT, and `claude_web` with `artifacts` draws SVG or HTML visuals instead.

Research and artifacts take longer than a plain turn, so chatrig waits up to fifteen minutes without new data for them, and two minutes for a plain turn.

## Chats

- `/chats`, `/resume`, `--resume <cl_… id or claude.ai/chat link>` and `--continue` use the account's chat list and history.
- `/clear`, ACP `session/delete` and deleted T3 Code threads delete the chats the session created.
- Claude has no branches, so `/rewind` continues in a new chat that starts with the conversation up to the chosen turn, and a subagent with `conversation: "fork"` gets the conversation as text.

## Limits

Claude reports a 5-hour window, a weekly window, weekly windows for Opus and for Sonnet, and extra usage credits on plans that have them. They are read from the account and updated from the limit events of each reply. `chatrig limits claude`, `/limits` and `claude_account` show them; T3 Code shows them as usage bars from `http://127.0.0.1:8791/t3/quota` (see [T3 Code](./t3-code.md#claude)). When a window is used up, a session continues on the next signed-in Claude account, then on another provider; the switch uses the last windows read, so it needs no extra request.

## How it works

| | Claude |
| --- | --- |
| Sending a turn | The prompt goes into the page's composer as pastes of 1,800 characters (a single paste of about 2,500 or more would become a `paste.txt` attachment) and is sent from the page |
| Reading the reply | Read from the `/completion` event stream in the browser, with thinking summaries, citations and the model that answered |
| Chat list, history, delete, projects, limits | The web app's own API calls from a Claude tab |
| Concurrency | A tab per concurrent turn (up to `CLAUDE_MAX_TABS`, default 3, per process). With `--cdp` and a browser that already has a Claude tab, chatrig uses that tab and runs one turn at a time |
| Chrome window | Headless by default, so nothing appears on screen; `CHATRIG_HEADLESS=0` or `CLAUDE_SHOW_WINDOW=1` uses a window. `chatrig login claude` always opens one |
| Home directory | `~/.chatrig/providers/claude` (own Chrome profiles, sessions, logs, statistics) |
| Helper daemon | port 8791; closes Chrome after 60 idle minutes |
| Token counts | Estimated from the text (about four characters per token) for context usage, compaction and statistics |

## Privacy

- Claude's memory and preferences may carry details from one chat into another, including chatrig's chats. Check them with `claude_account`, and turn them off in Claude's settings for the account you use with chatrig if you do not want that. `ask_claude` and the proxy use incognito chats.
- Automated use of a Claude account may break the service's terms and carries a risk of restrictions for the account. Use an account you can afford to lose access to.

## Troubleshooting

### A turn asks for a security check or for sign-in

Run `chatrig login claude`, complete the check or the sign-in in its window, then send the prompt again.

### A notice says Claude sent the turn with another model

The account's plan does not offer the model or effort asked for, or the picker changed while the turn was typed. The turn still ran; pick another model or `--thinking` level.

### The reply stalls

After two minutes without data (fifteen for research and artifacts), chatrig stops the reply. It also reports a request that the page did not send or start within 45 seconds.

### You need to see the page

`CLAUDE_SHOW_WINDOW=1` runs Chrome with a window and keeps it on screen. `chatrig login claude` opens one too.
