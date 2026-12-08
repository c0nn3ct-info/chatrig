<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Browser and session

## Why a real browser

chat.qwen.ai protects its API with an anti-bot script that runs in the page and adds cookies and signed headers to requests. chatrig therefore sends generation requests from inside an open chat.qwen.ai tab with `window.fetch(..., { credentials: "include" })`, and the page's own scripts handle the session and signatures. File uploads go straight to Qwen's object storage with the temporary credentials Qwen issues.

Lightweight engines (jsdom, Lightpanda and similar) and plain HTTP clients do not pass this check, so chatrig uses Google Chrome. Chromium and Brave work as well.

## Chrome profile

- chatrig uses its own profile in `~/.chatrig/chrome-profile`, separate from your everyday browser.
- It talks to Chrome over the DevTools protocol (CDP) on `127.0.0.1`; the port is stored in `~/.chatrig/browser.json` (mode `0600`).
- Several `chatrig` processes (ACP clients such as T3 Code, the proxy) share one Chrome and one Qwen tab.
- `chatrig login` opens the profile on chat.qwen.ai and waits for you to sign in.

You always complete sign-in and verification yourself, in the Chrome window. When Qwen answers with `401`/`403` or a verification page, chatrig stops and asks you to complete it.

Each [account](./accounts.md) has its own profile and Chrome process; the profile of the `default` account is the one above, others are in `accounts/<name>/chrome-profile/`.

## Lifecycle and idle shutdown

Chrome starts on demand when a request needs it. The helper daemon (`chatrig quota-server`, started automatically) closes it after 10 minutes without use; while some process still holds a connection to it (for example an ACP session that stays open), it waits 30 minutes. The next request starts Chrome again with the same profile, so you stay signed in.

- `CHATRIG_BROWSER_IDLE_MINUTES` sets the idle time; `0` keeps Chrome open.
- A Chrome you connect with `--cdp` or `CHATRIG_CDP_URL` is never closed.

## Requests without the browser

While Chrome is open, chatrig saves the Qwen session (Qwen cookies and the access token) to `~/.chatrig/session.json`. Node then uses it to:

- renew the access token;
- read limits, the plan and billing data;
- try read-only chat requests (chat lists, history, projects) first. If Qwen refuses them, chatrig uses Chrome for these requests for the next 6 hours.

Generation always goes through Chrome.

`session.json` is written with mode `0600` inside the `0700` chatrig directory, but unlike the Chrome profile it is not encrypted. Treat it like a password.

## Headless mode

`--headless` or `CHATRIG_HEADLESS=1` runs Chrome without a window (the default for Gemini Web, ChatGPT and Claude). Headless Chrome presents itself as the same Chrome with a window: its user agent, window and screen size match. When Qwen asks for sign-in or verification, chatrig reopens Chrome with a window on the same profile so you can complete it, then you retry. Headless mode does not save memory and may be challenged more often, so the default is a normal window.

## Using your own Chrome

Start Chrome with a separate profile and a debugging port, then pass its address with `--cdp` (or `CHATRIG_CDP_URL`):

```bash
google-chrome --user-data-dir="$HOME/.chrome-chatrig" --remote-debugging-port=9222
chatrig --cdp http://127.0.0.1:9222 status
```

Chrome 136 and newer opens the debugging port only for a profile other than your default one, so `--user-data-dir` is required. Keep the port on loopback: anything that reaches it can drive the browser. chatrig uses that Chrome as is and never closes it, but it still saves the Qwen session to `session.json` for browserless requests.
