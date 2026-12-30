<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# ChatGPT (experimental)

The chatrig agent works on ChatGPT (chatgpt.com) next to Qwen Web, Gemini Web and Claude, in one session: a ChatGPT model moves the conversation there, ChatGPT's tools (`chatgpt_web`, `ask_chatgpt`, images) are offered in every conversation, and subagents can run on ChatGPT models. The agent loop, local tools, permissions, hooks, skills, ACP clients such as T3 Code, and the OpenAI-compatible proxy are the same. See [Web chats](./providers.md) for how the services work together.

```bash
chatrig login chatgpt
chatrig status chatgpt --check
chatrig -p "Explain this repo" --mode plan -m gpt-6.2
chatrig limits chatgpt              # the 5-hour and weekly usage windows
chatrig chats chatgpt               # the account's chat list
chatrig projects chatgpt            # the account's projects
```

`chatrig acp` (the T3 Code provider) and `chatrig serve` (the OpenAI-compatible proxy) serve ChatGPT models next to the others; the model picks the service. The proxy sends each request to a temporary chat, since the request carries the whole conversation, so its chats stay out of the account's history and memory. When a request offers the client's tools and ChatGPT starts its own web search or a widget instead, chatrig stops that answer and asks again in the same chat to call the client's tool when one fits. To start sessions on ChatGPT, set `CHATRIG_DEFAULT_MODEL=gpt-6.2`. Options that belong to Qwen Web, such as `--web-mode`, have no effect on a ChatGPT conversation.

## Sign-in

Use `chatrig login chatgpt` and choose your usual sign-in method in Chrome (email, Google, Microsoft or Apple). Complete two-step verification if prompted. To keep a separate profile, add `--account work` to login and subsequent commands.

To use ChatGPT on a Linux server without a desktop, run `chatrig login chatgpt --ssh user@host` on your computer. Follow [Sign in over SSH](./browser.md#sign-in-over-ssh) and check the session on the server. Subsequent requests run without a Chrome window by default.

If a turn stops for sign-in or the “Just a moment” screen persists, repeat login for the same profile, complete the check and retry the turn.

## Models and power

| ID | In the model picker |
| --- | --- |
| `gpt-6.2` | GPT-6.2 (the latest version; the default) |
| `gpt-6` | GPT-6 |
| `gpt-5.6` | GPT-5.6 (legacy, as long as ChatGPT keeps it) |

`chatrig models --refresh` reads the versions from the account's picker, so a newer version shows up as `gpt-<version>`. The picker's power slider follows `--thinking` (and the Thinking option in T3 Code):

| `--thinking` | Power | What ChatGPT sends |
| --- | --- | --- |
| `disabled` | Instant | The version's base model, which may still think on a hard question |
| `auto` (the ChatGPT default) | Medium | Thinking with standard effort |
| `enabled` | High | Thinking with extended effort; uses the limits faster |

A Free account may have no model picker, only a **Think** button. Its turns run on ChatGPT's automatic model, `--thinking enabled` presses Think, and the agent says so in a notice. Its limit is a single 30-day window.

Before each turn, chatrig sets the picker when it shows something else, and checks the request the page sent: when the model or effort differ from the ones asked for (the account's plan lacks them, or the picker changed), the turn reports it as a notice.

## Instructions and projects

- Project instructions come from `AGENTS.md` (ChatGPT has no file of its own), from the repository root down to the working directory.
- ChatGPT projects are chatrig's projects: they group chats and give them shared instructions and files (the project's sources). `--project <g-p-… id>`, the Project option and `/projects`, `/project`, `/project-new` in T3 Code start new chats inside a project; `chatgpt_projects` manages them, their files included.
- The account's own custom instructions and memory apply to every chat, including chatrig's. `chatgpt_account` shows them, and `chatgpt_personalization` deletes memories and changes the instructions when you ask.

## Tools

ChatGPT's own tools are offered in every conversation once an account is signed in, whichever web chat the conversation runs on; from a conversation on another service each runs in a ChatGPT chat of its own:

| Tool | What it does |
| --- | --- |
| `generate_image` | Creates or edits images with ChatGPT's Create image and saves the full-size originals to `chatgpt-images/`. Input images are uploaded into the composer |
| `chatgpt_web` | Runs a web app tool: `search` (web search with sources), `deep_research` (a research report with its sources), `study` (step-by-step tutoring), `work` (ChatGPT's Work mode: multi-step jobs on the web and in the account's linked apps), or one of the file apps `documents`, `spreadsheets`, `presentations` and `pdf`, which create and edit .docx, .xlsx, .pptx and PDF files. `images` and `files` attach local files. Files ChatGPT makes in its own sandbox and links in the reply (`sandbox:/mnt/data/...`) are saved to `chatgpt-files/` |
| `ask_chatgpt` | Asks another ChatGPT instance in a temporary chat (kept out of the history) |
| `chatgpt_chats` | Lists (also archived chats), reads, renames, pins, unpins, archives, restores and deletes chats; `images` downloads the images of a chat's recent replies; `share` creates a public link and `unshare` deletes it |
| `chatgpt_projects` | Lists, reads, creates, renames and deletes projects, sets their instructions, uploads local files to a project's sources and removes them, and moves chats into a project or out of projects |
| `chatgpt_scheduled` | Lists the account's scheduled tasks with their schedules and next runs, creates one, changes its title, prompt or schedule, and pauses, resumes, runs now or deletes one by id or title |
| `chatgpt_account` | Reads the plan, the usage windows and credits, the models, the saved memories, the custom instructions, the scheduled tasks and the apps linked to the account |
| `chatgpt_personalization` | Deletes saved memories (by id or text) and changes the custom instructions (name, occupation, about you, how ChatGPT responds, on or off) |

Deep research may first ask what to focus on; the agent answers with `chatgpt_web`, `deep_research` and the chat's id. The research then starts on its own and usually takes a few minutes. Until the report is there, chatrig keeps reading the chat (for up to an hour), then lists the report's sources after it.

Work always starts a chat of its own and switches the composer from Chat to Work. A Work job keeps going after its first reply (browsing, apps), so chatrig follows the chat until the job is done, for up to 30 minutes, and returns the final reply. When Work asks something back, the agent answers with `chatgpt_web`, `work` and the chat's id.

The file apps run in a chat of their own when the conversation is on another service and usually take under a minute. To edit a document, pass it in `files`; the result lands in `chatgpt-files/` (or the directory in `path`).

Scheduled tasks are prompts ChatGPT runs on its own, posting each run to the task's chat. `chatgpt_scheduled` creates one from a title, a prompt and a schedule: `repeat` (`once`, `hourly`, `daily`, `weekly`, `monthly`), `time` (HH:MM), and `days`, `day`, `date` or `every` where the schedule needs them. Times are in this computer's time zone unless `timezone` names another. A change keeps the parts of the schedule it does not name. The agent creates and changes tasks only when you ask.

Files and images attached to a prompt (in T3 Code or with `read_file` on an image) are uploaded through the composer.

ChatGPT's models also have tools of their own inside the web app (a code sandbox, `functions.*`). They cannot reach chatrig's tools or the workspace. When a model answers an agent turn with them instead of `<local_tool_call>` blocks, chatrig asks it once more in the same chat. Some answers come as components the page draws: weather cards with an hourly forecast, currency converters, status badges, citations. These become plain text, and while a component streams, chatrig holds it back until it reads as text.

## Chats

- `/chats`, `/resume`, `--resume <id or chatgpt.com link>` and `--continue` use the account's chat list and history. ChatGPT's chat ids are UUIDs of version 8, which tells them apart from Qwen Web's.
- `/clear`, ACP `session/delete` and deleted T3 Code threads delete the chats the session created, with the files uploaded and generated in them; the helper daemon retries deletions while chatrig's Chrome runs.
- `/rewind` and a subagent with `conversation: "fork"` use ChatGPT's "Branch in new chat": chatrig opens the reply to continue from and branches it, and the branch becomes a chat of its own with its first message. The session owns the branch as well, so `/clear` deletes it too.

## Limits

ChatGPT's limits are a 5-hour window and a weekly window (the Usage panel in the web app), with a credit balance on plans that have credits. `chatrig limits chatgpt`, `/limits` and `chatgpt_account` show them; T3 Code shows them as usage bars from `http://127.0.0.1:8790/t3/quota` (see [T3 Code](./t3-code.md)). When a window is used up, a session continues on the next signed-in ChatGPT account, then on another web chat.

## How it works

| | ChatGPT |
| --- | --- |
| Sending a turn | The prompt is pasted into the page's composer and the send button is clicked with CDP mouse input, so the page builds its own request with its sentinel, proof-of-work and Turnstile tokens. The composer reads typed text as Markdown and escapes it; pasted text stays as it is, so chatrig pastes the prompt in pieces of under 10,000 characters (a single larger paste would become a "Pasted text" attachment) |
| Reading the reply | Read passively from the network: the event stream of `/backend-api/f/conversation` (JSON patches), with thought summaries, generated images and the model that answered |
| Chat list, history, delete, projects, limits | The web app's own `backend-api` calls from a ChatGPT tab, with the session's token |
| Concurrency | A tab per concurrent turn (up to `CHATGPT_MAX_TABS`, default 3, per process), claimed by one process at a time |
| Chrome window | Headless by default, so nothing appears on screen; `CHATRIG_HEADLESS=0` or `CHATGPT_SHOW_WINDOW=1` uses a window. `chatrig login chatgpt` always opens one |
| Home directory | `~/.chatrig/providers/chatgpt` (own Chrome profiles, sessions, logs, statistics) |
| Helper daemon | port 8790 |
| Token counts | Estimated from each chat's size (about four characters per token) for context usage, compaction and statistics |

## Privacy

- ChatGPT's memory and "reference chat history" may carry details from one chat into another, including chatrig's chats. Check them with `chatgpt_account`, and turn them off in ChatGPT's settings (Personalization) for the account you use with chatrig if you do not want that.
- Automated use of a ChatGPT account may break the service's terms and carries a risk of restrictions for the account. Use an account you can afford to lose access to.

## Troubleshooting

**`chatrig status` reports missing parts of the web app.** ChatGPT changed its page, and chatrig needs an update.

**A notice says ChatGPT sent the turn with another model.** The account's plan does not offer the version or power asked for, or the picker changed while the turn was typed. The turn still ran; pick another model or `--thinking` level.

**The reply stalls.** chatrig stops it after two minutes without data (fifteen for deep research and images). A message is never sent a second time: if no reply starts, the turn fails and you decide whether to send it again.

**You need to see the page.** `CHATGPT_SHOW_WINDOW=1` runs Chrome with a window and keeps it on screen. `chatrig login chatgpt` opens one too.

**Debugging the protocol.** `CHATGPT_DEBUG_STREAM=<file>` appends the raw reply stream to a file. It contains the prompts and replies, so do not share it.
