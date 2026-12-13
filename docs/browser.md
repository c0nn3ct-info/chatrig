<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Browser and session

## Chrome profiles

Run `chatrig login qwen` to open chat.qwen.ai in a dedicated Chrome profile. Each service and [account](./accounts.md) gets its own profile. Your everyday browser stays separate. If you already use chatrig, `chatrig status qwen --offline` prints the path next to `Profile`.

Qwen's default profile lives in `~/.chatrig/chrome-profile/`. A second Qwen account named `work` uses `~/.chatrig/accounts/work/chrome-profile/`. The other [providers](./providers.md) keep their profiles under `~/.chatrig/providers/`.

## Sign in over SSH

Chrome runs on the Linux server. You use a VNC viewer on your computer to sign in, then run your tasks on the server. Use a server you trust with your keystrokes and your signed-in browser profile.

### Prepare the server

Install [chatrig and Chrome](./install.md) on the server. SSH must allow forwarding to Unix sockets. On Debian or Ubuntu, install the two programs that provide the temporary screen, then check the setup as the user who will run the agent.

```bash
sudo apt install xvfb x11vnc
chatrig status claude --offline
```

The examples use Claude and a profile named `work`. Substitute `qwen`, `gemini` or `chatgpt` for `claude` to sign in elsewhere. Omit `--account work` throughout to use your usual account.

### Start from your computer

If you have chatrig on both machines, run this in a local terminal. Use your usual SSH host alias in place of `user@host` if you have one.

```bash
chatrig login claude --ssh user@host --account work
```

chatrig picks a free local port and opens the SSH tunnel. On macOS it opens Screen Sharing. On other systems, open the `vnc://127.0.0.1:…` address from the terminal in your VNC viewer. TigerVNC takes a double colon before a port number, as in `127.0.0.1::5901`. Use the port printed for this login.

Enter the temporary password from the terminal in the viewer. In Chrome, check the address of the sign-in page and complete any verification the service requests. Wait for `Signed in` in the terminal. chatrig then closes the screen and the tunnel.

### Start in an existing SSH session

You only need SSH and a VNC viewer on your computer for this route.

1. On the server, run `chatrig login claude --account work`. Linux selects `--remote` automatically when both `DISPLAY` and `WAYLAND_DISPLAY` are empty.
2. In a second terminal **on your computer**, run the `ssh -N …` command printed by chatrig. Copy it each time because the socket path changes. If the suggested host is a private address you cannot reach, replace the destination with your SSH alias.
3. Leave that command running. Connect your viewer to `vnc://127.0.0.1:5901` and enter the temporary viewer password from the first terminal. Sign in to Claude in Chrome.
4. Once the server reports `Signed in`, press Ctrl+C in the second terminal to close the tunnel.

### Verify the server profile

After either procedure, run this **on the server** as the same Linux user.

```bash
chatrig status claude --account work --check
```

Look for `authenticated`. Use `--account work` for subsequent tasks on the server. Running `status` on your computer checks a different profile.

### Display and timeout options

- `--remote` forces a temporary screen on Linux. Use `--local` to open Chrome on the current desktop, including a forwarded X11 display.
- `--timeout 600` allows ten minutes per service. The default is 300 seconds, and the allowed range is 1 to 86400 seconds. Ctrl+C in the login terminal cancels sign-in.
- Remote sign-in requires an interactive terminal and a Chrome instance managed by chatrig. Omit `--cdp` and Gemini credential files, and unset `CHATRIG_CDP_URL` on the server.

See [Troubleshooting](./troubleshooting.md#remote-sign-in) for SSH, display and connection errors. [Security and privacy](./security.md#remote-sign-in) describes the temporary files and network connections.

## How chatrig uses Chrome

Several clients can share the same Chrome process and Qwen tab for an account. chatrig controls Chrome over the DevTools protocol (CDP) on `127.0.0.1`. For Qwen's default profile, it records the port in `~/.chatrig/browser.json` with mode `0600`.

Qwen's web app signs requests in the page. chatrig calls `window.fetch(..., { credentials: "include" })` in an open chat.qwen.ai tab so the page can add its cookies and signature. File uploads go directly to Qwen's object storage with temporary credentials from Qwen. Plain HTTP clients and lightweight engines such as jsdom and Lightpanda cannot run this flow. Chrome, Chromium and Brave can.

## Lifecycle and idle shutdown

chatrig starts Chrome on demand. The helper daemon (`chatrig quota-server`) closes an idle browser after 10 minutes for Qwen or 60 minutes for Gemini, ChatGPT and Claude. If a client still holds a connection, the daemon waits three times as long. On the next request, Chrome reopens the same profile.

Set `CHATRIG_BROWSER_IDLE_MINUTES` to change the timeout or use `0` to keep Chrome open. The daemon leaves browsers connected via `--cdp` or `CHATRIG_CDP_URL` running.

## Requests without the browser

While Chrome is open, chatrig saves Qwen cookies and the access token to `~/.chatrig/session.json`. Node uses that session to renew the token and read limits, plan and billing data.

For chat lists, history and projects, chatrig tries Node first. If Qwen rejects the request, chatrig uses Chrome for those reads for the next six hours. Generation always goes through Chrome.

The chatrig directory has mode `0700` and `session.json` has mode `0600`. The file contains unencrypted credentials. Treat it like a password.

## Headless mode

For regular tasks, Gemini Web, ChatGPT and Claude start Chrome without a window. Qwen Web opens a window on a desktop and runs headless on Linux without a display. Set `CHATRIG_HEADLESS=1` or pass `--headless` to run tasks without a window on a desktop too.

Interactive sign-in still needs a screen. If Qwen returns `401` or `403` or asks for verification, run `chatrig login qwen` on the machine that runs the agent, complete the check and retry.

## Using your own Chrome

Start Chrome with a separate profile and a debugging port, then pass its address with `--cdp` or `CHATRIG_CDP_URL`.

```bash
google-chrome --user-data-dir="$HOME/.chrome-chatrig" --remote-debugging-port=9222
chatrig --cdp http://127.0.0.1:9222 status qwen
```

Chrome 136 and later require `--user-data-dir` to point to a separate profile for remote debugging. Keep the port on loopback. Any process with access to the port can control the browser. You manage this Chrome instance yourself. chatrig still saves the Qwen session to `session.json` for requests outside Chrome.
