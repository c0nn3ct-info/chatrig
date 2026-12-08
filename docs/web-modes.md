<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Qwen Web modes

Besides plain chat, Qwen Web has modes such as search, deep research and image generation. chatrig exposes them in two ways:

- In agent mode, the `qwen_web` tool runs a mode inside the current chat and returns the result to the agent.
- For a direct request, choose **Qwen Web mode** in ACP, use `/web-mode`, or pass `--web-mode` on the command line.

```bash
chatrig --web-mode search run "Find the official ACP documentation"
chatrig --web-mode artifacts -p "Create an HTML status page"
chatrig run "Draw an architecture diagram with generate_image and save it to docs/arch.png"
```

## Modes

| Mode | What it does |
| --- | --- |
| `search` | Web search answer |
| `deep_research`, `deep_research_webdev` | Long research reports |
| `web_dev`, `artifacts`, `slides` | Generated web pages, artifacts and slide decks |
| `learn`, `travel`, `agent_mode` | Qwen's specialized assistants |
| `image`, `image_edit` | Switch the chat to image generation or editing |
| `video` | Video generation job (HappyHorse and Wan models) |
| `podcast` | Podcast generation job |

`video` and `podcast` wait for Qwen's background job. The `qwen_web` tool accepts `video_model`, `video_ratio`, `video_seconds` and `images`. Jobs are saved, so `qwen_account` (`media_jobs`, `media_result`) can collect the result later, even after a restart.

Available modes and limits depend on the model, your plan and Qwen settings. Results arrive as text, code, links and images. Real-time voice, the visual editors for results and Qwen's built-in MCP accounts stay in the web interface.

## Images

- `generate_image` creates or edits images and saves the result locally. `images` gives input images, `path` the output file, `size` and `model` control generation.
- Image models are listed by `chatrig models` with their allowed sizes (`qwen-image-3.0`, `qwen-image-3.0-pro`). Choose one with `--image-model` or `/image-model`.
- Input images are uploaded to Qwen through its storage service. In an image chat, attaching an image switches to editing at the original size.

## Asking other models: `ask_qwen`

`ask_qwen` asks another Qwen model in a separate chat and returns its text answer. `prompts` takes up to 8 independent questions: each gets its own chat, and up to three run at once. With `project_id`, the question is asked in a new chat of that [project](./qwen-account.md#projects), so the answer uses the project's instructions and files (`"current"` means the session's project).
