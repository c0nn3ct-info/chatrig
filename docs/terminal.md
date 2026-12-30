<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Terminal and CLI

Run `chatrig` for examples, `chatrig --help` for the full command list or `chatrig help login` for one command.

## Sign in and check a profile

Run `chatrig login` in a terminal and choose the services you use. You can enter names or numbers. For example, `qwen,chatgpt` and `1,3` select the same pair. Press Enter for all four. Skip the menu with `chatrig login --all` or name one service. If sign-in to one service times out, chatrig goes on to the next and then lists the ones to retry.

```bash
chatrig login claude --account work
chatrig status claude --account work --check
chatrig models claude --account work --offline
```

Use the same account name for your tasks. Omit `--account work` to use the default account. For a Linux server without a desktop, see [Sign in over SSH](./browser.md#sign-in-over-ssh).

### Check sign-in

`chatrig status` and `chatrig doctor` are the same command. Pass a service name to check just that service. Without one, the command checks `qwen`, `gemini`, `chatgpt` and `claude`.

| Command | What it checks |
| --- | --- |
| `chatrig status claude` | Checks the session if Chrome is running. Otherwise reports what it finds on disk. |
| `chatrig status claude --offline` | Reads local files only. Use it to find the profile path and check for missing login tools. |
| `chatrig status claude --check` | Starts Chrome if needed and asks the service whether you are signed in. |

For a script that requires Claude, run `chatrig status claude --check --json`. The command exits with code 1 if any selected service cannot confirm sign-in. Gemini guest access also returns code 1, and so does a web app in which chatrig cannot find the parts it needs (listed in `ui`). Choose either `--check` or `--offline`.

The JSON object contains one entry per service in `services`. Inspect `auth` for the result. Only `authenticated` confirms a live session. With Chrome closed, `saved` means there is evidence of an earlier sign-in and `unknown` means none was found. A live check can also return `guest`, `signed-out` when the service says there is no session, or `unconfirmed` when it cannot tell. Each entry includes `profile`, `chrome`, `login` and a model count in `models.count`. The top-level `missingLoginTools` lists missing programs for remote sign-in.

`chatrig models claude --offline --json` lists cached or built-in models. Use `chatrig models claude --refresh` to fetch the current list through Chrome.

## Terminal chat

Start in your project directory. In [plan mode](./tools-and-permissions.md#permission-modes) the agent can read and search the project without editing files.

```bash
chatrig chat --mode plan
```

Ask a question, then follow up at the next prompt. For example, ask where the parser handles empty input, then ask which tests cover that case. The prompt shows the current model and permission mode.

| Type at the prompt | Effect |
| --- | --- |
| `/help` | Show the terminal commands |
| `/model` or `/model gpt-6.2` | Show or change the model. Sign in to the target service first. Switching services sends a summary of the conversation to a new chat on the selected service. |
| `/mode` or `/mode ask` | Show or set the permission mode. Choose `plan`, `ask`, `auto-edit` or `full-access`. |
| `/review` or `/review main` | Review uncommitted changes or compare with a branch. Only this turn uses plan mode. |
| `/compact` | Summarize the conversation and use the summary in a new chat on the next turn |
| `/new` | Start with no prior context. The previous chat stays in the service's history. |
| `/exit` or `/quit` | Leave the terminal chat |

Ctrl+C cancels a running turn. Ctrl+D at an empty prompt exits. If a chat is active, chatrig prints a command to resume it.

### Resume a conversation

Find a chat ID with `chatrig chats claude` and supply it to `chatrig chat --resume <chatId>`. You can also use `--resume` with `run` or `-p`.

`--continue` uses the first chat in the selected account's list, or with `--project` the first chat of that project. That chat may have come from a different client. Qwen can also omit project chats from the list. For scripts, keep the chat ID and pass `--resume`. The two flags are mutually exclusive.

## Compare models

Run either command in a Git repository. The first sends Qwen and Claude the diff against `HEAD` and a list of untracked files. The second includes the staged diff in a question for ChatGPT and Gemini.

```bash
chatrig compare -m qwen,claude "/review"
git diff --cached | chatrig compare -m gpt-6.2,gemini-auto --json "Find regressions in this patch" -
```

List at least two distinct models after `-m`, separated by commas. A service name selects its default model. Each model gets a new chat in plan mode. Each service receives the prompt, the project instructions and any files its agent reads. Each request counts against the service's usage limits.

Different services run in parallel. Models on the same service share a browser tab and run one at a time. If a model hits a limit, chatrig reports the failure without switching accounts or services.

Results appear in the order you specified, with links to the web chats when available. With `--json` you get an array. Each entry identifies the `service` and `model`. Successful entries include `text` and may include `chat_id` and `chat_url`. To follow up on one review, pass its `chat_id` to `chatrig chat --resume <chatId>`.

If one model fails, its entry includes `error`. You still get the other results and the command exits with code 1. A comparison cancelled with Ctrl+C exits with code 130.

`compare` accepts text or JSON output. Omit `--resume`, `--continue`, `--project`, `--web-mode` and `-p`.

## One-shot runs

```bash
chatrig -p "Where does the parser handle empty input?" -m qwen3.7-plus
chatrig run --mode ask "Add a test for empty input"
chatrig -p "Which cases are still missing?" --continue
```

[Custom commands](./tools-and-permissions.md#commands-and-skills) work in both terminal chats and one-shot runs. For example, if you have a `fix-lint` command, run `chatrig -p "/fix-lint src/"`.

### Standard input

```bash
chatrig -p - < question.txt
git diff --cached | chatrig run --mode plan "Review this patch" -
```

Use a single `-` argument in `run`, `-p` or `compare` to insert standard input into one prompt. The second example puts the diff after the instruction. Supply up to 1 MiB of UTF-8 text. Empty or whitespace-only input, invalid UTF-8 and NUL bytes cause an error.

Piping into `chatrig chat` sends each non-empty line as a separate turn or command. When stdin is a pipe or a file, chatrig declines actions that require interactive approval.

### Output for scripts

For `run` and `-p`, use `--output-format` to choose how to read the answer.

| Format | Standard output |
| --- | --- |
| `text` | Human-readable answer (default) |
| `json` | One result object with `text`, `stop_reason` and, when available, `chat_id` and `chat_url` |
| `stream-json` | One JSON event per line (NDJSON). A completed run ends with a `result` event. |

## Commands

| Command | What it does |
| --- | --- |
| `chatrig login [service]` | Choose services or sign in to one |
| `chatrig status [service]` | Check the browser, account and model cache |
| `chatrig models [service]` | List model IDs and capabilities |
| `chatrig chat` | Start a conversation |
| `chatrig -p "<prompt>"`, `chatrig run "<prompt>"` | Run one prompt and exit |
| `chatrig compare -m qwen,claude "<prompt>"` | Get independent answers in separate chats |
| `chatrig chats`, `chatrig projects` | Find IDs for `--resume` and `--project` |
| `chatrig limits`, `chatrig usage` | Check plan limits, request counts, tokens and costs |
| `chatrig accounts` | List accounts, sign-in status and cached limits |
| `chatrig acp` | Run the ACP server over stdio for T3 Code and other clients |
| `chatrig serve` | Start the [OpenAI-compatible proxy](./openai-proxy.md) on 127.0.0.1 |
| `chatrig quota-server` | Run the helper daemon that chatrig normally starts automatically |

### Global options

Put global options before the command, as in `chatrig --account work chat`. Some commands also accept options after the command name. Check `chatrig <command> --help` for the list.

| Option | Meaning |
| --- | --- |
| `-m, --model <model>` | The model ID determines which service handles the task |
| `--mode <mode>` | [Permission mode](./tools-and-permissions.md#permission-modes) |
| `--thinking <mode>` | `enabled`, `auto` or `disabled` |
| `-w, --cwd <dir>` | Working directory |
| `--resume <chatId>`, `--continue` | Continue a web chat |
| `--project <projectId>` | Create chats in a Qwen, ChatGPT or Claude project or a Gemini notebook |
| `--web-mode <mode>` | [Qwen Web mode](./qwen.md#modes) for direct requests |
| `--sandbox <mode>` | Shell sandbox (`off`, `workspace` or `workspace-offline`) |
| `--mcp-config <file>` | [MCP server configuration](./configuration.md#mcp-servers) |
| `--account <name>`, `--no-account-failover` | [Account selection and failover](./accounts.md) |
| `--cdp <url>`, `--headless` | [Browser and session](./browser.md) |
| `--output-format <format>` | Output format for one-shot runs |

## Slash commands

This table covers ACP clients such as T3 Code. For the commands available in `chatrig chat`, see [Terminal chat](#terminal-chat).

| Command | Action |
| --- | --- |
| `/models`, `/model <id>` | List models, choose the chat model |
| `/image-model <id>`, `/video-model <id>` | Choose the image or video model |
| `/web-mode [mode]` | Choose a [Qwen Web mode](./qwen.md#modes) |
| `/mode <mode>` | Set the permission mode |
| `/thinking <enabled\|auto\|disabled>` | Set the thinking mode |
| `/search <on\|off>` | Toggle Qwen web search |
| `/sandbox <off\|workspace\|workspace-offline>` | Set the shell sandbox |
| `/chats`, `/resume <id or number>`, `/new` | List, resume or start chats on the current model's web chat |
| `/clear` | Delete the web chats this session created and start fresh ([Sessions](./sessions.md#deleting-chats)) |
| `/projects`, `/project <id\|number\|none>`, `/project-new <name>` | Work inside the web chat's projects ([Qwen projects](./qwen.md#projects), Gemini notebooks, ChatGPT and Claude projects) |
| `/history`, `/older`, `/rewind [n] [chat]` | Navigate and rewind the conversation ([Sessions](./sessions.md)) |
| `/compact`, `/fork [n]`, `/steer <text>` | Manage context ([Sessions](./sessions.md)) |
| `/review [branch]` | Read-only review of uncommitted changes or a branch diff |
| `/limits`, `/usage [days]` | [Limits, usage and cost](./qwen.md#limits) |

`/image-model`, `/video-model`, `/web-mode` and `/search` are offered only on Qwen Web. Custom commands from `.chatrig/commands/` and `.agents/commands/` appear in the same list. A message with an attached image or file goes to the model even when it starts like a built-in command, unless the command can run without losing any of it. Custom commands and `/review` expand with attachments too.
