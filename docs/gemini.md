# Gemini Web (experimental)

The harness can also run on **Gemini Web** (gemini.google.com) instead of Qwen Web. The agent loop, local tools, permissions, subagents, T3 Code (ACP) and the OpenAI-compatible proxy are the same; only the web chat behind them changes.

```bash
gemini-web                      # same as qwen-web --provider gemini
gemini-web login                # sign in to Google in the harness Chrome
gemini-web -p "Explain this repo" --mode plan
gemini-web acp                  # T3 Code provider
```

`--provider gemini` (or `QWEN_WEB_PROVIDER=gemini`) works with every `qwen-web` command.

## How it differs from Qwen Web

| | Qwen Web | Gemini Web |
| --- | --- | --- |
| Sending a turn | In-page `fetch` of the chat API | The prompt is inserted into the page's composer and the send button is clicked with CDP input, so the page builds its own request |
| Reading the reply | The API's event stream | Read passively from the network: the WebChannel downstream of `processSession`, decoded from protobuf |
| Chrome window | Visible or headless | Always a real window, minimized when the harness starts Chrome; the page gets focus emulation so it accepts input |
| Home directory | `~/.qwen-browser-harness` | `~/.qwen-browser-harness/providers/gemini` (own Chrome profile, sessions, logs) |
| Without an account | Not possible | Works, with the Auto model only and lower limits |

## Models

| ID | In the model picker | Note |
| --- | --- | --- |
| `gemini-auto` (default) | Auto | Gemini picks the model per request; signed out this is often a Flash-Lite model, which may ignore the tool protocol |
| `gemini-4-hydrogen` | 4 Hydrogen | Needs a signed-in account |
| `gemini-4-neon` | 4 Neon | Needs a Google AI plan |
| `gemini-4-carbon` | 4 Carbon | Needs a Google AI plan |

A model the account cannot use fails with a clear error instead of silently falling back to Auto.

## Sign-in and privacy

- Use a separate Google account. The harness Chrome profile is used only by `gemini-web`, but automated use of a Google account carries a risk of restrictions for the whole account.
- Gemini's *Personal Intelligence* can add context from Gmail, Photos and other Google data to answers. Turn it off for the account you use with the harness (Gemini: Settings, Personal Intelligence).
- Gemini attaches an approximate location (from the IP address) to requests.

## Limits

Gemini Apps limits are compute based: a 5-hour window and a weekly cap (`/usage` in the web app). A Google AI Pro plan has about four times the free limits. The harness does not show them yet.

## Not supported yet

- File and image attachments, image, video and music generation, Deep Research, Canvas.
- Thinking level (the account's setting in the web app applies).
- Deleting web chats (`/clear` and deleted T3 threads keep the Gemini chats), the chat list and resuming chats by id.
- Usage bars in T3 Code and account failover.

## Troubleshooting

- **A stock reply such as "I'm having a hard time fulfilling your request"**: Gemini sometimes answers automated-looking requests this way. The harness reports it as a notice; sending again or starting a new chat (`/new`) usually helps.
- **The reply stalls**: the harness stops it and sends the message again once.
- **Look at the page**: `GEMINI_SHOW_WINDOW=1` keeps the harness Chrome window on screen; `gemini-web login` opens it.
- `GEMINI_DEBUG_FRAMES=<file>` appends a summary of every reply frame to a file, for debugging the protocol. It contains reply text; do not share it.
