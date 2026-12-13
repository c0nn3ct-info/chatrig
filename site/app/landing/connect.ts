// The clients chatrig works with, and how to connect each one. Every snippet follows the client's own documentation
// as read on 2026-12-07 (Zed, JetBrains, the VS Code ACP Client, avante.nvim, AionUi, Happy, cc-connect, opencode,
// Cline, Roo Code, Continue, Open WebUI, LibreChat, the OpenAI, Vercel AI and LangChain SDKs). Only T3 Code has been
// tested with chatrig; the copy says so. Each listed project has more than 10k stars on GitHub.
import type { Lang } from '#app/lib/i18n.ts';
import type { BrandKey } from '#app/landing/marks.tsx';

export type Group = 'acp' | 'api' | 'shell';

export const CLIENTS = [
  { key: 't3', name: 'T3 Code', group: 'acp', mark: 't3' },
  { key: 'zed', name: 'Zed', group: 'acp', mark: 'zed' },
  { key: 'jetbrains', name: 'JetBrains IDEs', group: 'acp', mark: 'jetbrains' },
  { key: 'vscode', name: 'VS Code', group: 'acp', mark: 'vscode' },
  { key: 'neovim', name: 'Neovim', group: 'acp', mark: 'neovim' },
  { key: 'aionui', name: 'AionUi', group: 'acp', mark: 'aionui' },
  { key: 'happy', name: 'Happy', group: 'acp', mark: 'happy' },
  { key: 'ccconnect', name: 'cc-connect', group: 'acp', mark: 'ccconnect' },
  { key: 'openai', name: 'OpenAI SDK', group: 'api', mark: 'openai' },
  { key: 'vercel', name: 'Vercel AI SDK', group: 'api', mark: 'vercel' },
  { key: 'langchain', name: 'LangChain', group: 'api', mark: 'langchain' },
  { key: 'opencode', name: 'opencode', group: 'api', mark: 'opencode' },
  { key: 'cline', name: 'Cline', group: 'api', mark: 'cline' },
  { key: 'roocode', name: 'Roo Code', group: 'api', mark: 'roocode' },
  { key: 'continue', name: 'Continue', group: 'api', mark: 'continue' },
  { key: 'openwebui', name: 'Open WebUI', group: 'api', mark: 'openwebui' },
  { key: 'librechat', name: 'LibreChat', group: 'api', mark: 'librechat' },
  { key: 'ghostty', name: 'Ghostty', group: 'shell', mark: 'ghostty' },
  { key: 'wezterm', name: 'WezTerm', group: 'shell', mark: 'wezterm' },
  { key: 'alacritty', name: 'Alacritty', group: 'shell', mark: 'alacritty' },
  { key: 'kitty', name: 'kitty', group: 'shell', mark: 'kitty' },
  { key: 'iterm2', name: 'iTerm2', group: 'shell', mark: 'iterm2' },
  { key: 'warp', name: 'Warp', group: 'shell', mark: 'warp' },
  { key: 'hyper', name: 'Hyper', group: 'shell', mark: 'hyper' },
  { key: 'tmux', name: 'tmux', group: 'shell', mark: 'tmux' },
  { key: 'jq', name: 'jq', group: 'shell', mark: 'jq' },
] as const satisfies readonly { key: string; name: string; group: Group; mark: BrandKey }[];

export type ClientKey = (typeof CLIENTS)[number]['key'];

const BASE = 'http://127.0.0.1:8787/v1';
const MODEL = 'qwen3.7-plus';

const shell = { label: 'Terminal', code: 'chatrig chat --mode plan' };
const shellRu = { label: 'Терминал', code: 'chatrig chat --mode plan' };

/** The snippet for each client: what it is called and the code. The same in both languages, but for a comment. */
function snippets(lang: Lang): Record<ClientKey, { label: string; code: string }> {
  const ru = lang === 'ru';
  const term = ru ? shellRu : shell;
  return {
    t3: {
      label: 'T3 Code',
      code: ru
        ? 'which chatrig\n\n# Display Name   Executable path/name   Arguments\n# chatrig        путь к chatrig         acp'
        : 'which chatrig\n\n# Display Name   Executable path/name   Arguments\n# chatrig        path of chatrig        acp',
    },
    zed: {
      label: 'settings.json',
      code: '{\n  "agent_servers": {\n    "chatrig": {\n      "type": "custom",\n      "command": "/path/to/chatrig",\n      "args": ["acp"],\n      "env": {}\n    }\n  }\n}',
    },
    jetbrains: {
      label: '~/.jetbrains/acp.json',
      code: '{\n  "agent_servers": {\n    "chatrig": { "command": "/path/to/chatrig", "args": ["acp"] }\n  }\n}',
    },
    vscode: {
      label: 'settings.json',
      code: '"acp.agents": {\n  "chatrig": { "command": "chatrig", "args": ["acp"] }\n}',
    },
    neovim: {
      label: 'init.lua (avante.nvim)',
      code: 'vim.g.avante = {\n  provider = "chatrig",\n  acp_providers = {\n    ["chatrig"] = { command = "chatrig", args = { "acp" } },\n  },\n}',
    },
    aionui: {
      label: 'AionUi',
      code: ru
        ? '# Settings → Agent Management → Custom Agents → Add Custom Agent\nDisplay name   chatrig\nCommand        /path/to/chatrig\nArguments      acp'
        : '# Settings → Agent Management → Custom Agents → Add Custom Agent\nDisplay name   chatrig\nCommand        /path/to/chatrig\nArguments      acp',
    },
    happy: {
      label: 'happy.toml',
      code: '[harnesses.chatrig]\ntype = "acp"\nname = "chatrig"\ncommand = "chatrig"\nargs = ["acp"]',
    },
    ccconnect: {
      label: 'config.toml',
      code: '[[projects]]\nname = "chatrig"\n\n[projects.agent]\ntype = "acp"\n\n[projects.agent.options]\nwork_dir = "/path/to/project"\ncmd = "chatrig"\nargs = ["acp"]',
    },
    openai: {
      label: 'Python',
      code: `from openai import OpenAI\n\nclient = OpenAI(base_url="${BASE}", api_key="chatrig")\nreply = client.chat.completions.create(\n    model="${MODEL}",\n    messages=[{"role": "user", "content": "Hello"}],\n)`,
    },
    vercel: {
      label: 'TypeScript',
      code: `import { createOpenAICompatible } from '@ai-sdk/openai-compatible';\nimport { generateText } from 'ai';\n\nconst chatrig = createOpenAICompatible({ name: 'chatrig', baseURL: '${BASE}' });\nconst { text } = await generateText({ model: chatrig('${MODEL}'), prompt: 'Hello' });`,
    },
    langchain: {
      label: 'Python',
      code: `from langchain_openai import ChatOpenAI\n\nllm = ChatOpenAI(model="${MODEL}", base_url="${BASE}", api_key="chatrig")\nllm.invoke("Hello")`,
    },
    opencode: {
      label: 'opencode.jsonc',
      code: `{\n  "$schema": "https://opencode.ai/config.json",\n  "providers": {\n    "chatrig": {\n      "name": "chatrig",\n      "env": ["CHATRIG_API_KEY"],\n      "package": "@opencode/ai/providers/openai-compatible",\n      "settings": { "baseURL": "${BASE}" },\n      "models": { "${MODEL}": { "name": "Qwen3.7-Plus" } }\n    }\n  }\n}`,
    },
    cline: { label: 'Cline', code: `API Provider   OpenAI Compatible\nBase URL       ${BASE}\nAPI Key        chatrig\nModel ID       ${MODEL}` },
    roocode: { label: 'Roo Code', code: `API Provider   OpenAI Compatible\nBase URL       ${BASE}\nAPI Key        chatrig\nModel          ${MODEL}` },
    continue: {
      label: 'config.yaml',
      code: `models:\n  - name: chatrig\n    provider: openai\n    model: ${MODEL}\n    apiBase: ${BASE}\n    apiKey: chatrig`,
    },
    openwebui: { label: 'Open WebUI', code: `URL       ${BASE}\nAPI Key   chatrig` },
    librechat: {
      label: 'librechat.yaml',
      code: `endpoints:\n  custom:\n    - name: chatrig\n      apiKey: chatrig\n      baseURL: ${BASE}\n      models:\n        default: [${MODEL}]\n        fetch: true`,
    },
    ghostty: term,
    wezterm: term,
    alacritty: term,
    kitty: term,
    iterm2: term,
    warp: term,
    hyper: term,
    tmux: term,
    jq: {
      label: 'jq',
      code: ru
        ? 'chatrig -p "Перечисли открытые TODO" --output-format json | jq -r .text'
        : 'chatrig -p "List the open TODOs" --output-format json | jq -r .text',
    },
  };
}

const TERMINAL_EN = 'Start a conversation in your project directory. Type /help for commands or /exit to leave. For a single prompt, use chatrig -p "Explain this project".';
const TERMINAL_RU = 'Откройте каталог проекта и начните диалог. Команда /help покажет подсказку, /exit завершит сеанс. Для одного вопроса используйте chatrig -p "Как устроен проект?".';

const TEXT: Record<Lang, Record<ClientKey, string>> = {
  en: {
    t3: 'Tested. Find the path of the command, then in T3 Code open Settings → Providers → Add provider → Show more → Local ACP command and add one provider for chatrig.',
    zed: 'Open the agent settings, then External Agents → Add Agent → Add Custom Agent. Zed opens settings.json; add chatrig with its full path from which chatrig.',
    jetbrains: 'In the AI Chat tool window open the menu and choose Add Custom Agent. The IDE opens ~/.jetbrains/acp.json; add chatrig with its full path.',
    vscode: 'Install the ACP Client extension, then run ACP: Add Agent Configuration, or add chatrig to the acp.agents setting. The command must be on your PATH.',
    neovim: 'With avante.nvim, add chatrig to acp_providers and make it the provider. CodeCompanion takes ACP adapters too.',
    aionui: 'Any ACP agent can be added as a custom agent in AionUi\'s settings.',
    happy: 'Happy runs ACP agents as harnesses, in beta. Add chatrig to your happy.toml and reload the daemon.',
    ccconnect: 'cc-connect runs any ACP agent for a project and connects it to a messenger. Add a project with type acp.',
    openai: 'Start chatrig serve, then point the client at it. Any API key works.',
    vercel: 'Use the OpenAI-compatible provider of the AI SDK with chatrig serve\'s address.',
    langchain: 'ChatOpenAI takes a base URL. Any API key works.',
    opencode: 'Add a provider to opencode.jsonc, set CHATRIG_API_KEY to any value, then pick chatrig/qwen3.7-plus.',
    cline: 'In Cline\'s settings choose the OpenAI Compatible provider and fill in the fields.',
    roocode: 'In Roo Code\'s settings choose the OpenAI Compatible provider and fill in the fields.',
    continue: 'Add a model with the openai provider and chatrig serve\'s address as apiBase.',
    openwebui: 'In Admin Settings → Connections, add an OpenAI API connection. Inside Docker, 127.0.0.1 is the container, not your machine.',
    librechat: 'Add a custom endpoint to librechat.yaml. Inside Docker, 127.0.0.1 is the container, not your machine.',
    ghostty: TERMINAL_EN,
    wezterm: TERMINAL_EN,
    alacritty: TERMINAL_EN,
    kitty: TERMINAL_EN,
    iterm2: TERMINAL_EN,
    warp: TERMINAL_EN,
    hyper: TERMINAL_EN,
    tmux: 'Run it in a pane of its own and keep working beside it. Run one prompt, and keep the conversation going with --continue.',
    jq: 'With --output-format json the answer comes back as one JSON object, and jq takes the text out of it.',
  },
  ru: {
    t3: 'Проверен. Узнайте путь к команде, затем в T3 Code откройте Settings → Providers → Add provider → Show more → Local ACP command и добавьте один провайдер для chatrig.',
    zed: 'Откройте настройки агента, затем External Agents → Add Agent → Add Custom Agent. Zed откроет settings.json; добавьте chatrig с полным путём из which chatrig.',
    jetbrains: 'В окне AI Chat откройте меню и выберите Add Custom Agent. IDE откроет ~/.jetbrains/acp.json; добавьте chatrig с полным путём.',
    vscode: 'Установите расширение ACP Client и выполните ACP: Add Agent Configuration или добавьте chatrig в настройку acp.agents. Команда должна быть в PATH.',
    neovim: 'В avante.nvim добавьте chatrig в acp_providers и выберите его провайдером. ACP-адаптеры поддерживает и CodeCompanion.',
    aionui: 'В настройках AionUi любой ACP-агент добавляется как пользовательский.',
    happy: 'Happy запускает ACP-агентов как harness, пока в бета-версии. Добавьте chatrig в happy.toml и перезапустите демон.',
    ccconnect: 'cc-connect запускает ACP-агента для проекта и подключает его к мессенджеру. Добавьте проект с типом acp.',
    openai: 'Запустите chatrig serve и укажите его адрес в клиенте. Подойдёт любой API-ключ.',
    vercel: 'Используйте OpenAI-совместимый провайдер AI SDK с адресом chatrig serve.',
    langchain: 'ChatOpenAI принимает base URL. Подойдёт любой API-ключ.',
    opencode: 'Добавьте провайдер в opencode.jsonc, задайте CHATRIG_API_KEY любым значением и выберите chatrig/qwen3.7-plus.',
    cline: 'В настройках Cline выберите провайдер OpenAI Compatible и заполните поля.',
    roocode: 'В настройках Roo Code выберите провайдер OpenAI Compatible и заполните поля.',
    continue: 'Добавьте модель с провайдером openai и адресом chatrig serve в apiBase.',
    openwebui: 'В Admin Settings → Connections добавьте подключение OpenAI API. Внутри Docker адрес 127.0.0.1 ведёт в контейнер, а не на ваш компьютер.',
    librechat: 'Добавьте собственный endpoint в librechat.yaml. Внутри Docker адрес 127.0.0.1 ведёт в контейнер, а не на ваш компьютер.',
    ghostty: TERMINAL_RU,
    wezterm: TERMINAL_RU,
    alacritty: TERMINAL_RU,
    kitty: TERMINAL_RU,
    iterm2: TERMINAL_RU,
    warp: TERMINAL_RU,
    hyper: TERMINAL_RU,
    tmux: 'Запустите его в отдельной панели и работайте рядом. Выполните один запрос и продолжите разговор с флагом --continue.',
    jq: 'С флагом --output-format json ответ приходит одним JSON-объектом, а jq достаёт из него текст.',
  },
};

export function setupFor(lang: Lang, key: ClientKey) {
  return { text: TEXT[lang][key], ...snippets(lang)[key] };
}
