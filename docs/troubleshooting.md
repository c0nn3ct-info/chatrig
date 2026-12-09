<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Troubleshooting

Start with `chatrig status`. It checks Chrome, the saved session and the model list, and says which of them is missing.

## Installation

**`chatrig: command not found`.** `npm install -g` and `npm link` put `chatrig` in npm's global bin directory. Check that it is on your `PATH` (`npm prefix -g` shows where it is). With a build from source you can also symlink `bin/chatrig` into a directory that is.

**Errors on start, or a client that cannot run chatrig.** chatrig needs Node.js 22.13 or newer. A client such as T3 Code may run a different Node than your shell; `node --version` in both tells.

## Chrome

**"Could not find Google Chrome or Playwright Chromium."** chatrig looks for Google Chrome, Chromium and Brave in their usual places. Install Chrome, or point `CHATRIG_CHROME_PATH` at the browser's executable.

**"CHATRIG_CHROME_PATH points to non-existent binary."** The variable is set, but nothing is at that path. Fix the path or unset the variable.

**"CDP did not become ready within 15s."** Chrome started but did not open its debugging port in time. The message names the log to read, usually `~/.chatrig/logs/chrome.log`. Another Chrome using the same profile is the most common cause: quit it and try again.

**"Cannot reach Chrome CDP endpoint."** You passed `--cdp` or `CHATRIG_CDP_URL`, and no Chrome answers there. Start that Chrome with `--remote-debugging-port`, or drop the option and let chatrig start its own.

## Sign-in and verification

**"Authentication required for chat.qwen.ai."** The saved session expired or was never created. Run `chatrig login` and sign in in the window that opens.

**"chat.qwen.ai returned a verification or security challenge."** Qwen wants a captcha or another check. Run `chatrig login` and complete it in the window. You pass these checks yourself: chatrig never solves or bypasses them.

For Gemini Web, use `chatrig login gemini`, for ChatGPT `chatrig login chatgpt`, and for Claude `chatrig login claude`. [Gemini Web](./gemini.md#troubleshooting) and [ChatGPT](./chatgpt.md#troubleshooting) list the problems specific to them.

## Limits

**The model is busy.** Qwen answers `quota_limit` ("high demand") when a model is briefly overloaded. For about two minutes chatrig resends the request and says that it is waiting. If every retry fails, send the prompt again.

**"Qwen Web usage limit reached."** A daily model limit or the shared pool is used up, and the message names the reset time. `chatrig limits` shows what is left. With [several accounts](./accounts.md), the session moves to the next one that still has limits.

## T3 Code

**The provider does not start.** T3 Code needs the full path of `chatrig` (run `which chatrig`) as the executable and `acp` as the argument. Rebuild after updating: T3 runs `dist/`, not the source.

**Usage bars stay empty.** Check that the helper daemon answers:

```bash
curl http://127.0.0.1:8788/t3/quota?instance=qwen_web
```

`instance` must match the provider's key in T3's settings. Qwen Web's bars come from port 8788, Gemini Web's from 8789, ChatGPT's from 8790, Claude's from 8791, or the port you set in `CHATRIG_QUOTA_PORT`.

**Something went wrong in a session.** chatrig records the ACP requests T3 sends in `~/.chatrig/logs/acp-trace.ndjson`. Prompt text is left out unless `CHATRIG_TRACE_PROMPTS=1` is set.

## Ports

The OpenAI-compatible proxy listens on 8787 and the helper daemon on 8788 (8789 for Gemini Web, 8790 for ChatGPT, 8791 for Claude). If a port is taken, pass `chatrig serve --port <n>` or set `CHATRIG_QUOTA_PORT`.

## Still stuck

Open an issue on [GitHub](https://github.com/c0nn3ct-info/chatrig/issues) with the output of `chatrig status`, the client you use and what you expected. Leave out cookies, tokens, `session.json` and chat content.
