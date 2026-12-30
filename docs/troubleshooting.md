<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Troubleshooting

Run `chatrig status` on the machine that runs the agent. To test one account, use `chatrig status claude --account work --check`, substituting your service and account. A saved sign-in can expire. Only `authenticated` confirms that the service accepted the session.

## Installation

**`chatrig: command not found`.** `npm install -g` and `npm link` put `chatrig` in npm's global bin directory. Check that it is on your `PATH` (`npm prefix -g` shows where it is). With a build from source you can also symlink `bin/chatrig` into a directory that is.

**Errors on start, or a client that cannot run chatrig.** chatrig needs Node.js 22.13 or newer. A client such as T3 Code may run a different Node than your shell; `node --version` in both tells.

## Chrome

**"Could not find Google Chrome or Playwright Chromium."** chatrig looks for Google Chrome, Chromium and Brave in their usual places. Install Chrome, or point `CHATRIG_CHROME_PATH` at the browser's executable.

**"CHATRIG_CHROME_PATH points to non-existent binary."** The variable is set, but nothing is at that path. Fix the path or unset the variable.

**"CDP did not become ready within 15s."** Chrome started but did not open its debugging port in time. The message names the log to read, usually `~/.chatrig/logs/chrome.log`. Another Chrome using the same profile is the most common cause: quit it and try again.

**"Cannot reach Chrome CDP endpoint."** You passed `--cdp` or `CHATRIG_CDP_URL`, and no Chrome answers there. Start that Chrome with `--remote-debugging-port`, or drop the option and let chatrig start its own.

## Sign-in and verification

If Qwen reports `Authentication required` or a verification challenge, run `chatrig login qwen`. Sign in and complete the check in Chrome, then repeat the request. On a server without a screen, add `--remote`, or run `chatrig login qwen --ssh user@host` from your computer. Qwen shows its captcha only when a message is sent, so `login` sends one short message, waits while you answer the check and deletes that chat. A task that meets the check while the Chrome window is on screen waits up to five minutes for you to complete it, then goes on. For the other services, use `chatrig login gemini`, `chatrig login chatgpt` or `chatrig login claude`.

If you signed in but a task asks again, check the `Profile` path in `chatrig status claude --offline`. The machine, operating system user, `CHATRIG_HOME` and `--account` must match the ones you used at sign-in. See also [Gemini Web](./gemini.md#troubleshooting) and [ChatGPT](./chatgpt.md#troubleshooting).

## Remote sign-in

### SSH cannot find chatrig

Run `ssh user@host 'command -v chatrig'` from your computer. If it prints nothing, make the installation directory available to SSH commands on the server. You can also start [from an existing SSH session](./browser.md#start-in-an-existing-ssh-session) where `chatrig` is on your `PATH`.

### Remote sign-in needs a terminal

Run `ssh -t user@host chatrig login claude` or start locally with `chatrig login claude --ssh user@host`. Keep standard input and standard error connected to the terminal. The temporary viewer password appears there.

### Chrome opens on the wrong display

On the server, run `chatrig status claude --offline`. Check for missing `Xvfb` or `x11vnc`. If SSH has set `DISPLAY`, pass `--remote` to use the temporary screen. If a Chrome window already has the profile open, finish any work in that window and close it before retrying.

### The VNC viewer cannot connect

With `--ssh`, use the exact port printed by chatrig. When forwarding manually, keep the second terminal open and check it for SSH errors. If port 5901 is busy, change the local port in both the `ssh -N` command and the viewer address. If forwarding is denied, check whether the SSH server allows forwarding to Unix sockets.

After a timeout, rerun [sign-in](./browser.md#sign-in-over-ssh) with `--timeout 600`. Use the new tunnel command and viewer password. The old socket and password expire with the temporary screen.

## Limits

**The model is busy.** Qwen answers `quota_limit` ("high demand") when a model is briefly overloaded. For about two minutes chatrig resends the request and says that it is waiting. If every retry fails, send the prompt again.

**"Qwen Web usage limit reached."** A daily model limit or the shared pool is used up, and the message names the reset time. `chatrig limits` shows what is left. With [several accounts](./accounts.md), the session moves to the next one that still has limits.

## T3 Code

**The provider does not start.** T3 Code needs the full path of `chatrig` (run `which chatrig`) as the executable and `acp` as the argument. Rebuild after updating: T3 runs `dist/`, not the source.

**Usage bars stay empty.** Check that the helper daemon answers:

```bash
curl "http://127.0.0.1:8788/t3/quota?instance=chatrig"
```

`instance` must match the provider's key in T3's settings. Qwen Web's bars come from port 8788, Gemini Web's from 8789, ChatGPT's from 8790, Claude's from 8791, or the four ports starting at `CHATRIG_QUOTA_PORT`, in that order.

**Something went wrong in a session.** chatrig records the ACP requests T3 sends in `~/.chatrig/logs/acp-trace.ndjson`. Prompt text is left out unless `CHATRIG_TRACE_PROMPTS=1` is set.

## Ports

The OpenAI-compatible proxy listens on 8787 and the helper daemon on 8788 (8789 for Gemini Web, 8790 for ChatGPT, 8791 for Claude). If a port is taken, pass `chatrig serve --port <n>` or set `CHATRIG_QUOTA_PORT`, which moves all four daemon ports.

## Still stuck

Open an issue on [GitHub](https://github.com/c0nn3ct-info/chatrig/issues) with the output of `chatrig status`, the client you use and what you expected. Leave out cookies, tokens, `session.json` and chat content.
