<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Security and privacy

## Your account

Sign in through the dedicated Chrome profile and complete any verification yourself. chatrig never solves or bypasses captchas. [Gemini Web](./gemini.md#sign-in) can also fill in the sign-in form from files you supply.

The project is unofficial. Automated use may break the terms of the web chat services, and a service can restrict an account it sees automated. Read the terms first, and consider a separate account for chatrig.

## Remote sign-in

Only [sign in over SSH](./browser.md#sign-in-over-ssh) on a server you trust. Chrome runs there, so the server receives your keystrokes and keeps the signed-in profile. Keep the terminal private while it shows the temporary VNC password. Use that password in the viewer and enter your account credentials on the service's page in Chrome.

The viewer connects to `127.0.0.1` on your computer. SSH forwards that connection to a Unix socket on the server. Neither Xvfb nor VNC opens a TCP port on the server. Clipboard sharing is disabled and the tunnel does not forward Chrome's debugging port.

For each login, chatrig creates a private directory under `/tmp` with mode `0700`. The socket, viewer password file and Xauthority file have mode `0600`. When sign-in finishes, times out or is cancelled, chatrig removes the directory and its contents.

## What the chat service receives

The service receives your prompt, project instructions such as `AGENTS.md` and tool results, including file contents and command output. Attachments go to the service too. The conversation stays in its history until you or chatrig delete it.

Before you [compare models](./terminal.md#compare-models), check that you can share the project with each selected service. Each model gets an independent chat. Switching services with `/model` in a terminal chat sends a summary of the conversation to the new service.

## What else leaves your machine

No analytics or telemetry is collected. Other traffic goes only where your own tools send it: `web_fetch`, MCP servers, shell commands and the test browser.

## What stays on your machine

By default, chatrig keeps persistent data under `~/.chatrig/` (mode `0700`). [Configuration](./configuration.md#data-directory) lists the files.

- Qwen's `session.json` holds cookies and an access token in plain text, with mode `0600`. Treat it like a password.
- Chrome stores session data in each browser profile. Protect the entire profile directory.
- The usage log records requests and token counts, not prompt text.
- The ACP trace log records requests without prompt text, unless you set `CHATRIG_TRACE_PROMPTS=1`.

## What listens on your machine

All of chatrig's servers bind to `127.0.0.1`. Only the proxy can be moved with `--host`, and it should not be.

- Chrome's debugging port has no authentication. Any process running as your user can drive chatrig's Chrome profile through it.
- The OpenAI-compatible proxy has no authentication either. Anyone who can reach its port can use your account, so keep it on loopback.
- The helper daemon's HTTP endpoint serves limits and nothing else.

## What the agent may do

The permission mode decides which tools run without asking. In the default mode, `approval-required`, reading inside the working directory runs freely, while writes, shell commands, MCP calls and the web chat's own tools ask first. Deny rules apply in every mode, `full-access` included. See [Permission modes](./tools-and-permissions.md#permission-modes) and [Saved rules](./tools-and-permissions.md#saved-rules).

Project hooks and custom commands run code from the repository they live in. Enable them only in projects you trust.

## Reporting a vulnerability

Report it privately through [GitHub private vulnerability reporting](https://github.com/c0nn3ct-info/chatrig/security/advisories/new) or by email to [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info), not in a public issue. The [security policy](https://github.com/c0nn3ct-info/chatrig/blob/main/SECURITY.md) says what is in scope.
