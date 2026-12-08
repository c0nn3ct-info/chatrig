<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Security and privacy

## Your account

chatrig works in a Chrome profile you sign in to yourself. It never solves or bypasses captchas. The one exception to signing in by hand is Gemini Web on a machine without a screen: `chatrig login gemini --email-file <file> --password-file <file>` types the credentials from those files.

chatrig is an unofficial project. Automated use may break the terms of the web chat services, and a service can restrict an account it sees automated. Read the terms first, and consider a separate account for chatrig.

## What the chat service receives

The service sees what a chat would: your prompts, project instructions such as `AGENTS.md`, and the output of the agent's tools, including the contents of files it reads and the results of commands. Files and images you attach are uploaded too. All of it stays in the service's chat history like any other chat, until you or chatrig delete the chat.

## What else leaves your machine

chatrig collects no analytics and no telemetry. Other traffic goes only where your own tools send it: `web_fetch`, MCP servers, shell commands and the test browser.

## What stays on your machine

Everything chatrig stores is in `~/.chatrig/` (mode `0700`); [Configuration](./configuration.md#data-directory) lists each file.

- `session.json` holds the service's sign-in cookies and access token in plain text, with mode `0600`. Treat it like a password.
- The Chrome profile holds your signed-in session too, encrypted by Chrome.
- The usage log records requests and token counts, not prompt text.
- The ACP trace log records requests without prompt text, unless you set `CHATRIG_TRACE_PROMPTS=1`.

## What listens on your machine

chatrig's servers bind to `127.0.0.1`. Only the proxy can be moved with `--host`, and it should not be.

- Chrome's debugging port has no authentication. Any process running as your user can drive chatrig's Chrome profile through it.
- The OpenAI-compatible proxy has no authentication either. Anyone who can reach its port can use your account, so keep it on loopback.
- The helper daemon's HTTP endpoint serves limits and nothing else.

## What the agent may do

The permission mode decides which tools run without asking. In the default mode, `approval-required`, reading inside the working directory runs freely, while writes, shell commands, MCP calls and the web chat's own tools ask first. Deny rules apply in every mode, `full-access` included. See [Permission modes](./tools-and-permissions.md#permission-modes) and [Saved rules](./tools-and-permissions.md#saved-rules).

Project hooks and custom commands run code from the repository they live in. Enable them only in projects you trust.

## Reporting a vulnerability

Report it privately through [GitHub private vulnerability reporting](https://github.com/c0nn3ct-info/chatrig/security/advisories/new) or by email to [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info), not in a public issue. The [security policy](https://github.com/c0nn3ct-info/chatrig/blob/main/SECURITY.md) says what is in scope.
