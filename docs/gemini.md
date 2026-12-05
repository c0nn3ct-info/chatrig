# Gemini Web (experimental)

The harness also runs on **Gemini Web** (gemini.google.com). The agent loop, local tools, permissions, subagents, hooks, skills, T3 Code (ACP), Toad and the OpenAI-compatible proxy are the same as with Qwen Web; the web chat behind them and the service's own tools differ.

```bash
gemini-web login                # sign in to Google in the harness Chrome (once)
gemini-web                      # Toad, same as qwen-web --provider gemini
gemini-web -p "Explain this repo" --mode plan
gemini-web acp                  # T3 Code provider
gemini-web serve                # OpenAI-compatible proxy
gemini-web limits               # 5-hour and weekly usage windows
gemini-web chats                # the account's chat list
```

`--provider gemini` (or `QWEN_WEB_PROVIDER=gemini`) works with every `qwen-web` command and option, including `--account`.

## How it works

| | Qwen Web | Gemini Web |
| --- | --- | --- |
| Sending a turn | In-page `fetch` of the chat API | The prompt is inserted into the page's composer and the send button is clicked with CDP mouse input, so the page builds its own request with its attestation |
| Reading the reply | The API's event stream | Read passively from the network: the WebChannel downstream of `processSession`, decoded from protobuf |
| Chat list, history, delete, limits | REST API | The web app's own `batchexecute` and GraphQL calls from the Gemini tab |
| Chrome window | Visible or headless | Always a real window, minimized when the harness starts Chrome; the page gets focus emulation so it accepts input |
| Home directory | `~/.qwen-browser-harness` | `~/.qwen-browser-harness/providers/gemini` (own Chrome profiles, sessions, logs, statistics) |
| Helper daemon | port 8788 | port 8789 |
| Without an account | Not possible | Works, with the Auto model only, no history and no image generation |

## Models and thinking

| ID | In the model picker | Note |
| --- | --- | --- |
| `gemini-auto` (default) | Auto | Gemini picks the model per request (Flash-Lite, Hydrogen, ...); the only model a free account can choose |
| `gemini-4-hydrogen` | 4 Hydrogen | Google AI Pro and up (the Pro default) |
| `gemini-4-neon` | 4 Neon | Google AI Pro and up |
| `gemini-4-carbon` | 4 Carbon | Google AI Ultra |

A model the account cannot choose fails with a clear error (Gemini offers an upgrade instead) rather than silently falling back to Auto. On a free account the light models Auto often picks follow the tool protocol less reliably; they sometimes answer from their own tools (for example draw an image themselves) instead of calling the harness's.

`--thinking` (and the Thinking option in T3 Code) sets the picker's thinking level on plans that have one (Pro and up): `enabled` is High, `disabled` is Low, and `auto` (the Gemini default) keeps the level chosen in the web app. High uses the usage limits faster. Gemini reports the model with its level, for example "4 Neon High".

## Instructions

Project instructions come from `AGENTS.md` and `GEMINI.md` (instead of `QWEN.md`), from the repository root down to the working directory.

## Tools

The local tools are the same as with Qwen Web. Instead of the Qwen Web tools a Gemini session has:

| Tool | What it does |
| --- | --- |
| `generate_image` | Creates or edits images with Gemini's Create image and saves them to `gemini-images/` |
| `gemini_web` | Runs a web app tool in the current chat: `search`, `deep_research` (starts the research after the plan and waits for the report, usually several minutes), `canvas`, `video` (Veo, in a chat of its own; a few minutes), `music`, `learning`. Generated media (MP4 video, MP3 music, cover images) are saved to `gemini-media/` |
| `ask_gemini` | Asks another Gemini instance in a separate chat |
| `gemini_chats` | Lists, reads, renames, pins, unpins and deletes chats |
| `gemini_account` | Reads the plan and usage windows, lists the models |

Files and images attached to a prompt (in T3 Code or with `read_file` on an image) are uploaded through the composer's upload menu.

## Chats

- `/chats`, `/resume`, `--resume <c_id>` and `--continue` use the account's chat list and history.
- `/clear`, ACP `session/delete` and deleted T3 Code threads delete the chats the session created; the helper daemon retries deletions while the harness Chrome runs.
- A Gemini chat only continues from its last reply. `/rewind` therefore continues in a new chat with the conversation up to that point, and a subagent with `conversation: "fork"` gets the conversation as text.

## Limits

Gemini Apps limits are compute based: a 5-hour window and a weekly cap (`/usage` in the web app). A Google AI Pro plan has about four times the free limits. `gemini-web limits`, `/limits` and `gemini_account` show them; T3 Code shows them as usage bars from `http://127.0.0.1:8789/t3/quota` (see [T3 Code](./t3-code.md)). When a window is used up, a session continues on the next signed-in Gemini account, as with Qwen Web accounts.

## Sign-in and privacy

- Use a separate Google account. The harness Chrome profile is used only by `gemini-web`, but automated use of a Google account carries a risk of restrictions for the whole account.
- Gemini's *Personal Intelligence* can add context from Gmail, Photos and other Google data to answers. Turn it off for the account you use with the harness (Gemini: Settings, Personal Intelligence).
- Gemini attaches an approximate location (from the IP address) to requests.

## Troubleshooting

- **A stock reply such as "I'm having a hard time fulfilling your request"**: Gemini sometimes answers automated-looking requests this way. The harness reports it as a notice and checks whether a usage window ran out; sending again or starting a new chat (`/new`) usually helps.
- **The reply stalls**: the harness stops it and sends the message again once.
- **Look at the page**: `GEMINI_SHOW_WINDOW=1` keeps the harness Chrome window on screen; `gemini-web login` opens it.
- `GEMINI_DEBUG_FRAMES=<file>` appends a summary of every reply frame to a file, for debugging the protocol. It contains reply text; do not share it.
