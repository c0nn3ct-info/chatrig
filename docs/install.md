<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Install

## Requirements

- macOS or Linux with Node.js 22.13 or newer and npm. A build from source also needs Git.
- Google Chrome, Chromium or Brave. If chatrig cannot find the browser, set `CHATRIG_CHROME_PATH` to its executable.
- An account on at least one supported web chat: chat.qwen.ai, a Google account for [Gemini Web](./gemini.md), a [ChatGPT](./chatgpt.md) account or a [Claude](./claude-web.md) account.

## Install

```bash
npm install -g https://github.com/c0nn3ct-info/chatrig/releases/latest/download/chatrig.tgz
```

npm downloads the latest [release](https://github.com/c0nn3ct-info/chatrig/releases) and puts `chatrig` on your PATH. CI builds and tests each release; its `SHA256SUMS` file lists the archives' checksums.

## Build from source

Build from source to run changes that are not released yet, or to work on chatrig itself:

```bash
git clone https://github.com/c0nn3ct-info/chatrig.git
cd chatrig
npm install
npm run build
npm link            # puts `chatrig` on your PATH
```

If you'd rather not use `npm link`, symlink the launcher yourself: `ln -s "$PWD/bin/chatrig" ~/.local/bin/chatrig`.

## Sign in

Choose a service you have an account with. For example, to use Claude, run the following commands on the machine where the agent will work.

```bash
chatrig login claude
chatrig status claude --check
```

Complete sign-in in the Chrome window. The second command checks that Claude recognizes the session. Look for `authenticated`. Each service and [account](./accounts.md) has its own Chrome profile.

If you use several services, run `chatrig login` in a terminal. Enter service names or numbers, such as `1,3` for Qwen and ChatGPT. Press Enter to sign in to all four, or run `chatrig login --all` to skip the menu. The individual service names are `qwen`, `gemini`, `chatgpt` and `claude`.

On a Linux server without a desktop, [set up the temporary screen](./browser.md#sign-in-over-ssh) before signing in. With chatrig installed on both machines, you can run `chatrig login claude --ssh user@host` from your computer. Run the status check and the first task on the server.

## Run a first task

Open a project and ask the agent to trace how the code works. Plan mode lets it read and search the project without changing files.

```bash
cd ~/code/your-project
chatrig --mode plan -p "Where does this application start? Walk me through the entry point."
```

The answer appears in the terminal and in the selected service's chat history. If you signed in to several services, use `chatrig models` to find a model ID and pass it with `-m`, for example `-m claude-sonnet-5-5`. See [How providers work](./providers.md) for the default selection.

## Connect a client

### T3 Code

Run `which chatrig` and copy the path it prints. In T3 Code open **Settings → Providers → Add provider → Show more → Local ACP command** and fill in **Display Name** `chatrig`, **Executable path/name** the path you copied, and **Arguments** `acp`. Save, then choose chatrig and a model of any provider in a new thread. [T3 Code](./t3-code.md) covers usage bars and session import.

### Other ACP clients

Zed, JetBrains IDEs and Neovim (through an ACP plugin) can run a custom ACP agent: give them the full path of `chatrig` as the command and `acp` as its argument. We test chatrig with T3 Code; other clients should work through the same protocol but are not tested yet.

### Terminal

Run `chatrig chat --mode plan` to ask follow-up questions, or `chatrig -p "<prompt>"` for one answer. [Terminal and CLI](./terminal.md) covers resuming chats, comparing models and reading input from a pipe.

### OpenAI-compatible

Start the proxy, then check it from a second terminal:

```bash
chatrig serve --port 8787
curl http://127.0.0.1:8787/v1/models
```

Point your client at `http://127.0.0.1:8787/v1` with any API key, for example `chatrig`. The proxy has no authentication, so keep it on `127.0.0.1`. See [OpenAI-compatible proxy](./openai-proxy.md).

## Update

To update an install from a release, run the install command again: it always fetches the latest release. A build from source updates with:

```bash
git pull && npm install && npm run build
```

Restart your ACP client or proxy to load the new build. Updating keeps your sessions, profiles and settings. To check your sign-in, run `chatrig status claude --check` with the service you use.

## Uninstall

1. Quit the clients that run chatrig, then run `npm uninstall -g chatrig`. For a build from source, run `npm unlink -g chatrig` (or delete your `~/.local/bin/chatrig` link) and delete the cloned folder.
2. If you also want to remove local data, delete the data directory (`~/.chatrig/`, or the path in `CHATRIG_HOME`) and the configuration directory (`~/.config/chatrig/`, or under `XDG_CONFIG_HOME`).

Web chats that chatrig created stay in each web chat's history until you delete them there.
