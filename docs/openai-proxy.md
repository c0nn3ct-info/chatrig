<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# OpenAI-compatible proxy

`chatrig serve` exposes your web chats as a minimal OpenAI Chat Completions API on your machine, for tools such as [Qwen Code](https://github.com/QwenLM/qwen-code) that speak that protocol.

Before starting the proxy, [sign in](./install.md#sign-in) on the machine where it will run. For a Linux server without a desktop, [sign in over SSH](./browser.md#sign-in-over-ssh). To check an account, run `chatrig status qwen --check` with your service name. The proxy's `/health` endpoint only tells you whether the proxy is running.

```bash
chatrig serve                     # http://127.0.0.1:8787/v1
chatrig serve --port 9000 -m qwen4-max
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--port` | `8787` | TCP port |
| `--host` | `127.0.0.1` | Bind address; keep it on loopback |
| `-m, --model` | [Starting model](./providers.md#how-the-agent-picks-a-provider) | Model used when a request omits one |
| `--keep-chats` | off | Keep Qwen Web's chats of the requests instead of deleting them |
| `--cdp`, `--headless` | | Same as the global browser options |

The proxy has no API key, so it turns away web pages. A request whose `Origin` is a site on another host, or `null`, gets 403; API clients, desktop apps and browser extensions are served. While it listens on a loopback address, it also answers only to a loopback name, to `host.docker.internal` and to the names in `CHATRIG_PROXY_HOSTS`. Set that variable when a reverse proxy or a tunnel forwards its public name.

## Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /v1/models` (`/models`) | The models of all four providers, including ones you have not signed in to |
| `POST /v1/chat/completions` (`/chat/completions`) | Chat completions, streaming (`"stream": true`) or not |
| `GET /health` | Liveness check |

Supported request fields: `model`, `messages`, `stream`, `tools`, `tool_choice: "none"`, `parallel_tool_calls: false`, and `reasoning_effort` or `thinking` (`auto` lets the model decide). Other fields are ignored.

The proxy answers 400 for `n` above 1, for file, audio or video parts, for a conversation with no text and for `tools` that is not a list. A used-up limit comes back as 429, an overloaded service as 429 or 503, a missing sign-in as 401 and a pending verification as 403. Images and media the model generates are linked in the reply.

Tool calling works both ways: `tools` are described to the model, and its calls come back as standard `tool_calls` with `finish_reason: "tool_calls"`. Send results back as `role: "tool"` messages. The model is told to prefer the client's functions to its own web search and widgets; on ChatGPT, an answer that starts with its own search anyway is stopped and asked again.

Images in messages (`image_url` parts with a `data:` URL or an http(s) address, up to 10 per request and 20 MB each) are uploaded to the chat as attachments.

A request's `model` picks the provider. Each request starts a new chat there that contains the whole message list, so the client stays in charge of the conversation history. On Gemini Web, ChatGPT and Claude that chat is a temporary one, which the service keeps out of the account's history (and ChatGPT out of its memory). Qwen Web has no temporary chats, so the proxy deletes its chat after the response (`--keep-chats` keeps them).

Limits worth knowing:

- The client runs its own tools; the proxy has no agent loop, permissions or MCP of its own.
- Token `usage` comes back on non-streaming responses when the web chat reports it.
- `reasoning_effort` or `thinking` set to `none`, `off`, `disabled` or `false` turns thinking off.
- On Gemini Web, ChatGPT and Claude, an unset, `minimal`, `low` or `medium` effort leaves thinking automatic. Ask for `high` to get the highest level.

## Client setup

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=chatrig        # any value; the proxy does not check it
export OPENAI_MODEL=qwen3.7-plus
```

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"qwen3.7-plus","messages":[{"role":"user","content":"Hello"}]}'
```

The proxy has no authentication. Anyone who can reach the port can use your web chat accounts, so do not bind it to a public interface.
