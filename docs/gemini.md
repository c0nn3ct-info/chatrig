<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Gemini Web (experimental)

The chatrig agent works on Gemini Web (gemini.google.com) as well as Qwen Web, in one session: a Gemini model moves the conversation there, Gemini's tools (`gemini_web`, `ask_gemini`, images) are offered in every conversation, and subagents can run on Gemini models. The agent loop, local tools, permissions, hooks, skills, ACP clients such as T3 Code, and the OpenAI-compatible proxy are the same; the web chat behind them and the service's own tools differ. See [Web chats](./providers.md) for how the two work together.

```bash
chatrig login gemini
chatrig status gemini --check
chatrig -p "Explain this repo" --mode plan -m gemini-auto
chatrig limits gemini               # the 5-hour and weekly usage windows
chatrig chats gemini                # the account's chat list
chatrig projects gemini             # the account's notebooks
```

`chatrig acp` (the T3 Code provider) and `chatrig serve` (the OpenAI-compatible proxy) serve Gemini models next to Qwen's; the model picks the service. To start sessions on Gemini, set `CHATRIG_DEFAULT_MODEL=gemini-4-hydrogen`. Options that belong to Qwen Web, such as `--web-mode`, have no effect on a Gemini conversation.

## Sign-in

Run `chatrig login gemini` and sign in to Google in the Chrome window. For a separate profile, add `--account work` to login and subsequent commands. Chrome runs headless by default after sign-in.

On a Linux server without a desktop, use [sign-in over SSH](./browser.md#sign-in-over-ssh). Run `chatrig login gemini --ssh user@host` on your computer and complete Google's checks in the viewer. On the server, `chatrig status gemini --check` confirms the account. If the result is `guest`, sign in again to access your account's chats and models.

Gemini also supports `chatrig login gemini --email-file F --password-file F [--code-file F]`. Use separate files for the email address, password and optional authenticator code. This mode enters the credentials on Google's sign-in page and selects the password option if Google offers a passkey. If Google asks for another check, complete it yourself in an interactive login. File input cannot be combined with `--remote` or `--ssh`.

## Models and thinking

| ID | In the model picker | Note |
| --- | --- | --- |
| `gemini-auto` | Auto | Gemini picks the model per request (Flash-Lite, Hydrogen, ...); the only model a free account can choose, and its default |
| `gemini-4-hydrogen` | 4 Hydrogen | Google AI Pro and up; the default there |
| `gemini-4-neon` | 4 Neon | Google AI Pro and up |
| `gemini-4-carbon` | 4 Carbon | Google AI Ultra |

The model lists (`chatrig models`, the Model option in T3 Code) show what the account's plan offers, from its last limits reading. The default is Auto on a free plan and 4 Hydrogen with Google AI Pro or Ultra: the light models Auto often picks follow the tool protocol less reliably and sometimes answer from their own tools (for example draw an image themselves) instead of calling chatrig's. A model the account cannot choose fails with a clear error (Gemini offers an upgrade instead) rather than silently falling back to Auto; when a session moves to another account whose plan lacks its model, it continues with one that plan offers.

`--thinking` (and the Thinking option in T3 Code) sets the picker's thinking level on plans that have one (Pro and up): `enabled` is High, `disabled` is Low, and `auto` (the Gemini default) keeps the level chosen in the web app. High uses the usage limits faster. Gemini reports the model with its level, for example "4 Neon High".

## Instructions and notebooks

- Project instructions come from `AGENTS.md` and `GEMINI.md` (instead of `QWEN.md`), from the repository root down to the working directory.
- Gemini notebooks are chatrig's projects: they group chats and give them shared instructions. `--project <notebook id>`, the Notebook option and `/projects`, `/project`, `/project-new` in T3 Code start new chats inside a notebook. Their sources (files and websites) are managed with `gemini_notebooks`.

## Tools

Gemini's own tools are offered in every conversation once a Google account is signed in, whichever web chat the conversation runs on; from a conversation on another service each runs in a Gemini chat of its own:

| Tool | What it does |
| --- | --- |
| `generate_image` | Creates or edits images with Gemini's Create image and saves them to `gemini-images/` |
| `gemini_web` | Runs a web app tool: `search`, `deep_research` (starts the research after the plan, waits for the report and lists its sources; usually several minutes), `canvas`, `video` (Veo, in a chat of its own; a few minutes), `music`, `learning`, `task` (Gemini's own agent; see below). Generated media (MP4 video, MP3 music, cover images) are saved to `gemini-media/` |
| `ask_gemini` | Asks another Gemini instance in a temporary chat (kept out of the history) |
| `gemini_chats` | Lists, reads, renames, pins, unpins and deletes chats; `media` downloads the video, music or images of a chat's latest replies (for example a video that finished after the agent stopped); `share` creates a public link and `unshare` deletes it |
| `gemini_notebooks` | Lists, reads, creates and deletes notebooks and sets their instructions; lists, adds (websites, pasted text, or local files uploaded through the notebook page) and removes their sources. A Google Drive file is added as a downloaded copy, or by its link when it is shared publicly |
| `gemini_skills` | The account's skills (Gemini's Agent Skills, which replaced Gems and apply in every chat when a request matches): lists and reads them, creates one from a name, description and instructions or a local skill folder (its other text files become sections of the instructions), adds one of Google's ready-made skills, turns skills on and off, deletes them |
| `gemini_account` | Reads the plan and usage windows, the models, whether Personal Intelligence is on, the scheduled tasks, the connected apps (connecting one asks for the owner's consent in the web app) and the Daily brief |
| `gemini_scheduled` | Lists, pauses, resumes, runs now, renames, changes the plan, hour or weekdays of, and deletes the account's scheduled tasks (routines Gemini runs on its own). A schedule is created with `gemini_web` `task` and a prompt such as "Set up a schedule that every weekday at 8:00 AM ..." |
| `gemini_settings` | Switches Personal Intelligence on or off (asks for approval in approval modes) |

Files and images attached to a prompt (in T3 Code or with `read_file` on an image) are uploaded into the composer.

Task mode (`gemini_web` with `task`) hands a job to Gemini's own agent, which acts with the account's connected apps, Personal Intelligence and signed-in sites (or a remote browser) and may share details with third parties. Its first use needs your consent and a sign-in step in the web app; chatrig never gives that consent. Until then, `task` reports how to set it up.

A task runs in a chat of its own and keeps working after its first reply; chatrig follows it until it completes. When it stops to ask (for example "Let Gemini use a browser to work on your tasks?" with Don't allow, Allow once and Always allow), the result lists the question and its options, and the agent answers with `gemini_web` `task`, the task's `chat` and `answer`. In approval modes you approve that answer like any other tool call. To watch a task's remote browser or take it over by hand, open the task's chat link in the web app.

## Chats

- `/chats`, `/resume`, `--resume <c_id>` and `--continue` use the account's chat list and history.
- `/clear`, ACP `session/delete` and deleted T3 Code threads delete the chats the session created (also the chats `video` and `task` open); the helper daemon retries deletions while chatrig's Chrome runs.
- A Gemini chat only continues from its last reply. `/rewind` therefore continues in a new chat with the conversation up to that point, and a subagent with `conversation: "fork"` gets the conversation as text.

## Limits

Gemini Apps limits are compute based: a 5-hour window and a weekly cap (`/usage` in the web app), both set by the account's plan. `chatrig limits gemini`, `/limits` and `gemini_account` show them; T3 Code shows them as usage bars from `http://127.0.0.1:8789/t3/quota` (see [T3 Code](./t3-code.md)). When a window is used up, a session continues on the next signed-in Gemini account, as with Qwen Web accounts.

## How it works

| | Qwen Web | Gemini Web |
| --- | --- | --- |
| Sending a turn | In-page `fetch` of the chat API | The prompt is inserted into the page's composer and the send button is clicked with CDP mouse input, so the page builds its own request with its attestation |
| Reading the reply | The API's event stream | WebChannel downstream read passively from the network. Depending on the account, `processSession` carries protobuf and `executeGraphqlStream` carries GraphQL JSON. |
| Chat list, history, delete, notebooks, limits | REST API | The web app's own `batchexecute` and GraphQL calls from a Gemini tab |
| Concurrency | Requests in one tab | A tab per concurrent turn (up to `GEMINI_MAX_TABS`, default 3, per process), claimed by one process at a time, so several ACP clients and the proxy can share an account and subagents run in parallel |
| Chrome window | Visible or headless | Gemini runs headless by default with the same user agent and screen dimensions as a visible browser. With `CHATRIG_HEADLESS=0` the window appears briefly before minimizing. Interactive login opens a window on the local or temporary display. |
| Home directory | `~/.chatrig` | `~/.chatrig/providers/gemini` (own Chrome profiles, sessions, logs, statistics) |
| Helper daemon | port 8788 | port 8789 |
| Token counts | Reported by the service | Estimated from each chat's size (about four characters per token) for context usage, compaction and statistics |
| Without an account | Not possible | Works, with the Auto model only, no history and no image generation |

## Privacy

- Use a separate Google account. The Chrome profile for Gemini Web is chatrig's own, but automated use of a Google account carries a risk of restrictions for the whole account.
- Gemini's *Personal Intelligence* can add context from Gmail, Photos and other Google data to answers. Check it with `gemini_account` and turn it off with `gemini_settings` (or in Gemini's settings) for the account you use with chatrig.

## Troubleshooting

**`chatrig status gemini --check` reports missing parts of the web app.** Gemini changed its page, and chatrig needs an update.

**A stock reply such as "I'm having a hard time fulfilling your request".** Gemini sometimes answers automated-looking requests this way. When that happens, chatrig sends the message once more, then shows the reply as a notice and checks whether a usage window ran out.

**The reply stalls.** chatrig stops it and sends the message again once, unless part of the reply has already been shown. If the page shows an error of its own in place of the reply, such as `Gemini isn't available in your region yet. (1060)`, the turn fails with that text.

**A notice says the Google sign-in has expired.** Gemini still answers, but as a guest, with fewer models and lower limits. Run `chatrig login gemini` (with `--account <name>` for another account).

**You need to see the page.** `GEMINI_SHOW_WINDOW=1` runs Chrome with a window and keeps it on screen. `chatrig login gemini` opens one too.

**Google asks you to sign in again, for example with a passkey check.** The turn stops with a sign-in message instead of showing Google's prompt. Run `chatrig login gemini` (with `--account <name>` for another account) and sign in in the window.

**Debugging the protocol.** `GEMINI_DEBUG_FRAMES=<file>` appends a summary of every reply frame to a file. It contains reply text, so do not share it.
