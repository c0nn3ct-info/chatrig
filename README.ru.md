[English](./README.md) · [Русский](./README.ru.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg">
    <img alt="" src="./docs/assets/logo-light.svg" width="128">
  </picture>
</p>

<h1 align="center">chatrig</h1>

<p align="center"><strong>Агент для программирования на вашей подписке веб-чата</strong></p>
<p align="center">По умолчанию Qwen Web, Gemini Web — экспериментальный провайдер</p>
<p align="center"><em>В терминале, в T3 Code или через OpenAI-совместимый API.</em></p>

<p align="center">
  <a href="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml"><img src="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22+-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 22+"></a>
  <a href="https://agentclientprotocol.com/"><img src="https://img.shields.io/badge/ACP-agent-8A2BE2" alt="Agent Client Protocol"></a>
  <a href="#-установка"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="macOS | Linux"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Лицензия: Apache-2.0"></a>
</p>

<p align="center">
  <img alt="Демо: оркестратор Qwen4-Max в терминале запускает двух подагентов на Qwen3.7-Plus, один генерирует картинку, другой пишет и запускает код; те же чаты вживую видны в веб-интерфейсе chat.qwen.ai, а в конце показана собранная ими страница" src="./docs/assets/demo.gif" width="900">
  <br>
  <sub>Реальный прогон, ускоренные места помечены. Слева <code>chatrig</code> в Toad. Справа те же чаты в веб-интерфейсе chat.qwen.ai. В конце — страница, которую собрали агенты.</sub>
</p>

> [!IMPORTANT]
> chatrig — неофициальный проект. Он не связан с Alibaba Cloud, командой Qwen и Google и не поддерживается ими. Харнесс работает с закрытыми веб-приложениями [chat.qwen.ai](https://chat.qwen.ai) и [gemini.google.com](https://gemini.google.com) через окно Chrome, где вход выполнили **вы**, поэтому использует ваш текущий тариф, не требует API-ключа и может сломаться при любом изменении сайта. Вход и все проверки остаются за вами: харнесс не трогает капчи, а пароль вводит, только если вы сами передали его в файле (`gemini-web login --password-file`). Он не собирает аналитику и телеметрию и обращается в сеть только к сервису чата и к сервисам, которые вызывают ваши инструменты.

chatrig превращает веб-чат в агента для программирования: по умолчанию [chat.qwen.ai](https://chat.qwen.ai), а с `gemini-web` — [gemini.google.com](https://gemini.google.com) ([Провайдеры](./docs/providers.md)). Он запускает агентный цикл с локальными инструментами — файлы, shell, MCP, тестовый браузер, подагенты — поверх чатов сервиса и работает как интерактивное приложение в терминале, как провайдер [Agent Client Protocol](https://agentclientprotocol.com/) для [T3 Code](https://t3.codes) и других ACP-клиентов и как локальный OpenAI-совместимый прокси.

## ✨ Возможности

- **Ваша подписка и ваш браузер:** каждый запрос к Qwen выполняется в отдельном профиле Chrome, где выполнен вход в chat.qwen.ai.
- **Три способа работы:** интерактивный терминал ([Toad](https://github.com/batrachianai/toad)) и разовые запуски; ACP-провайдер для T3 Code; OpenAI-совместимый API со стримингом и вызовами инструментов.
- **Полноценный агент:** чтение и правка файлов с diff, shell с фоновыми задачами и песочницей, `web_fetch`, тестовая вкладка браузера, MCP-серверы, хуки, свои команды и навыки, инструкции из `AGENTS.md`, режимы разрешений с сохранёнными правилами, откат вместе с файлами, сжатие контекста и `/review`.
- **Настраиваемые подагенты:** ведущий агент выбирает каждому подагенту модель, инструменты и контекст — файлы, сводку разговора или копию текущего чата — и может заранее посмотреть точное первое сообщение.
- **Возможности Qwen Web:** продолжение существующих чатов, проекты Qwen, веб-режимы (поиск, deep research, web dev, артефакты, слайды), генерация и правка изображений, задачи видео и подкастов, параллельные вопросы другим моделям Qwen.
- **Несколько аккаунтов одновременно:** у каждого аккаунта Qwen свой профиль Chrome и свой провайдер в T3, а когда у одного кончаются лимиты, сессия переходит на другой.
- **И Gemini Web (экспериментально):** `gemini-web` запускает тот же харнес на gemini.google.com: модели с уровнями thinking, блокноты как проекты, Deep Research, генерация картинок, видео и музыки, управление чатами и полоски лимитов на 5 часов и неделю. См. [Gemini Web](./docs/gemini.md).
- **Убирает за собой:** `/clear`, удаление сессии или удаление треда в T3 Code удаляют веб-чаты, которые создала эта сессия. Чаты, к которым вы только подключились, остаются.
- **Видимость аккаунта:** тариф, общий пул запросов, дневные лимиты моделей и кредиты (полоски лимитов в T3 Code), а также локальная статистика токенов и стоимости.
- **Надёжно и экономно:** перегруженные запросы повторяются, ошибки не обрывают сессию, лимиты и списки чатов читаются без браузера, а Chrome закрывается сам, когда простаивает.

## 🧩 Как это работает

<p align="center">
  <a href="./docs/assets/architecture.html">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
      <img alt="Архитектура: клиенты обращаются к chatrig по ACP или HTTP; генерация выполняется как fetch() во вкладке chat.qwen.ai в Chrome, где запрос подписывает скрипт Qwen; лимиты для полосок T3 читаются по сохранённой сессии без Chrome" src="./docs/assets/architecture-light.png" width="900">
    </picture>
  </a>
</p>

- Запросы генерации отправляются через `window.fetch` из собственной вкладки харнесса на chat.qwen.ai, поэтому веб-клиент Qwen сам добавляет нужные cookies и подписи запросов.
- Запросы к сервисам аккаунта (лимиты, тариф, биллинг) и чтение чатов сначала выполняются из Node по сохранённой сессии; если Qwen отказывает, харнесс переходит на браузер.
- Небольшой фоновый демон отдаёт лимиты в T3 Code, повторяет отложенные удаления чатов и закрывает Chrome после простоя. Следующий запрос снова запускает Chrome с тем же профилем.

Так работает Qwen Web. Gemini Web управляется через саму страницу: запрос вводится в поле сообщения, а ответ читается из сети ([Gemini Web](./docs/gemini.md)).

Подробнее: [Browser and session](./docs/browser.md).

## 📥 Установка

### Перед началом

- macOS или Linux, Node.js 22.13 или новее.
- Google Chrome (подходят и Chromium, и Brave; для другого пути задайте `CHATRIG_CHROME_PATH`).
- Аккаунт chat.qwen.ai.
- По желанию: [Toad](https://github.com/batrachianai/toad) для терминального интерфейса (`uv tool install --python 3.14 batrachian-toad`) и [T3 Code](https://t3.codes) для десктопного.

### Установка

```bash
git clone https://github.com/c0nn3ct-info/chatrig.git
cd chatrig
npm install
npm run build
npm link            # добавляет `chatrig` в PATH
```

Вместо `npm link` можно сделать ссылку на запускатель вручную: `ln -s "$PWD/bin/chatrig" ~/.local/bin/chatrig`.

### Первый запуск

```bash
chatrig login              # открывает Chrome харнесса; войдите в chat.qwen.ai
chatrig status             # проверяет Chrome, сессию и список моделей
chatrig                    # открывает агента в Toad
```

### Обновление

```bash
git pull && npm install && npm run build
```

Сессии, профиль Chrome и настройки хранятся вне репозитория и переживают обновление.

### Удаление

1. `npm unlink -g chatrig` (или удалите ссылку `~/.local/bin/chatrig`) и удалите папку с репозиторием.
2. Удалите каталог данных `~/.chatrig/` (профиль Chrome, сохранённая сессия, сессии, логи) и, если вы его создавали, `~/.config/chatrig/`.

## ⌨️ Использование

**Терминал.** `chatrig` открывает агента в Toad. `chatrig -p "Объясни структуру репозитория"` выполняет один запрос и завершается; для скриптов добавьте `--output-format json` или `stream-json`. Команды внутри сессии (`/model`, `/mode`, `/resume`, `/new`, `/clear`, `/compact`, `/rewind`, `/review` и другие) описаны в [Terminal and CLI](./docs/terminal.md).

**T3 Code.** Откройте **Settings → Providers → Add provider → Show more → Local ACP command**, укажите в **Executable** полный путь к `chatrig` (`which chatrig`), в **Arguments** — `acp`, затем выберите **Qwen Web**, модель и, по желанию, проект Qwen. Полоски лимитов и импорт сессий — в [T3 Code](./docs/t3-code.md).

**OpenAI-совместимый API.**

```bash
chatrig serve --port 8787
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1 OPENAI_API_KEY=chatrig OPENAI_MODEL=qwen3.7-plus
```

Прокси отдаёт `/v1/models` и `/v1/chat/completions` со стримингом и `tools`/`tool_calls`; см. [OpenAI-compatible proxy](./docs/openai-proxy.md).

| Команда | Что делает |
| --- | --- |
| `chatrig` / `chatrig chat` | Открывает агента в Toad |
| `chatrig -p "<запрос>"` / `chatrig run "<запрос>"` | Выполняет один запрос и завершается |
| `chatrig login` / `chatrig status` | Вход; проверка Chrome, входа и моделей |
| `chatrig models` | Список моделей Qwen Web (`--refresh` — обновить) |
| `chatrig chats` / `chatrig projects` | Чаты для `--resume` и проекты для `--project` |
| `chatrig limits` / `chatrig usage` | Тариф, пулы и лимиты моделей; статистика запросов, токенов и стоимости |
| `chatrig accounts` | Аккаунты Qwen, вход и закэшированные лимиты; `--account <имя>` работает в одном из них |
| `chatrig acp` | ACP-сервер (stdio) для T3 Code и других ACP-клиентов |
| `chatrig serve` | OpenAI-совместимый прокси на 127.0.0.1 |
| `gemini-web`, `qwen-web` | `chatrig` с заданным провайдером: то же, что `chatrig --provider gemini` или `--provider qwen` |

Все параметры: `chatrig --help` или `chatrig <команда> --help`.

## ⚙️ Настройка

Большая часть поведения задаётся параметрами и переменными окружения; полный список — в [Configuration](./docs/configuration.md).

| Переменная | По умолчанию | Значение |
| --- | --- | --- |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Модель чата по умолчанию |
| `CHATRIG_HEADLESS` | `0` (Gemini Web: `1`) | Запускать Chrome без окна |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web: `60`) | Закрывать Chrome после стольких минут простоя; `0` — не закрывать |
| `CHATRIG_QUOTA_PORT` | `8788` | Порт фонового демона; `0` отключает его |
| `CHATRIG_HOME` | `~/.chatrig` | Где хранятся профиль Chrome, сессии и логи (Gemini Web: в `providers/gemini`) |

Инструкции проекта берутся из `AGENTS.md` (и `QWEN.md`); свои команды и навыки — из `.chatrig/` или `.agents/` в проекте и из `~/.config/chatrig/` или `~/.agents/`. См. [Tools and permissions](./docs/tools-and-permissions.md).

| Тема | Что внутри |
| --- | --- |
| [Terminal and CLI](./docs/terminal.md) | Toad, разовые запуски, JSON-вывод, slash-команды, режимы разрешений |
| [Sessions and chats](./docs/sessions.md) | Продолжение чатов, история, откат, сжатие, форк, удаление чатов |
| [Tools and permissions](./docs/tools-and-permissions.md) | Локальные инструменты, песочница, фоновые задачи, браузер, подагенты, хуки, команды, навыки, правила |
| [Qwen Web modes](./docs/web-modes.md) | Поиск, deep research, web dev, артефакты, изображения, видео, подкасты, `ask_qwen` |
| [Projects and account](./docs/qwen-account.md) | Проекты Qwen, управление чатами, память, лимиты, расход и стоимость |
| [T3 Code](./docs/t3-code.md) | Подключение провайдера, импорт сессий, полоски лимитов, MCP из T3, диагностика |
| [OpenAI-compatible proxy](./docs/openai-proxy.md) | Эндпоинты, стриминг, вызовы инструментов, настройка клиентов |
| [Several accounts](./docs/accounts.md) | Несколько аккаунтов, провайдер T3 и полоски лимитов на каждый, автопереключение при исчерпании лимитов |
| [Gemini Web (experimental)](./docs/gemini.md) | `gemini-web`: тот же харнес на gemini.google.com, модели, блокноты, инструменты, вход |
| [Providers](./docs/providers.md) | Как устроены провайдеры Qwen и Gemini и как добавить новый |
| [Browser and session](./docs/browser.md) | Жизненный цикл Chrome, закрытие при простое, запросы без браузера, режим без окна |

Подробная документация пока только на английском.

## ❓ Вопросы и ответы

**Это официальный инструмент Qwen?**
Нет. Это независимый проект, который автоматизирует веб-приложение chat.qwen.ai через вашу собственную сессию в браузере. Условия использования chat.qwen.ai могут ограничивать автоматический доступ; проверьте их перед использованием. За свой аккаунт отвечаете вы.

**Нужен ли API-ключ или платный тариф?**
API-ключ не нужен. Используется тот тариф, который есть у вашего аккаунта chat.qwen.ai; остаток показывает `chatrig limits`.

**Что будет, если Qwen попросит пройти капчу?**
Харнесс остановится и попросит пройти проверку в окне Chrome (`chatrig login`). Он никогда не решает и не обходит проверки.

**Уходит ли что-то с компьютера, кроме запросов к Qwen?**
Ни аналитики, ни телеметрии. Статистика расхода хранится в `~/.chatrig/`. Сетевые запросы идут в Qwen Web и туда, куда обращаются ваши инструменты (`web_fetch`, MCP-серверы, shell-команды).

**Безопасно ли оставлять его запущенным?**
Всё слушает только `127.0.0.1`. Порт DevTools у Chrome без аутентификации, поэтому любой локальный процесс может управлять профилем Chrome харнесса, а `~/.chatrig/session.json` хранит cookies входа (права `0600`). Относитесь к ним как к паролю. Хуки и свои команды проекта выполняют код из этого проекта — включайте их только в репозиториях, которым доверяете.

**Chrome будет открыт постоянно?**
Нет. После 10 минут простоя (60 для Gemini Web) фоновый демон закрывает его (`CHATRIG_BROWSER_IDLE_MINUTES`), а следующий запрос снова запускает его с тем же профилем.

**Работает ли на Windows?**
Пока нет. Поддерживаются macOS и Linux.

**Что если модель занята или лимит исчерпан?**
Временную перегрузку харнесс повторяет около двух минут. Если лимит действительно исчерпан, в сообщении будет время сброса.

## 🛠️ Разработка

```bash
npm install
npm run typecheck
npm run build      # сборка перед тестами: часть тестов запускает dist/cli.js
npm test
```

Тесты никогда не трогают настоящий Chrome, сеть или аккаунт Qwen. Устройство проекта и правила — в [CONTRIBUTING.md](./CONTRIBUTING.md), как сообщить об уязвимости — в [SECURITY.md](./SECURITY.md). Вопросы и идеи: [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info).

## 🙏 Благодарности

- **[Qwen](https://chat.qwen.ai)** — модели и веб-приложение, с которыми работает харнесс. «Qwen» и связанные названия — товарные знаки их владельцев.
- **[Playwright](https://playwright.dev/)** (Apache-2.0) — подключение к Chrome по CDP.
- SDK **[Agent Client Protocol](https://agentclientprotocol.com/)** и **[Model Context Protocol](https://modelcontextprotocol.io/)** (Apache-2.0, MIT) — ACP-сервер и MCP-клиенты.
- **[Toad](https://github.com/batrachianai/toad)** и **[T3 Code](https://t3.codes)** — терминальный и десктопный интерфейсы.
- **[Commander.js](https://github.com/tj/commander.js)** и **[Zod](https://zod.dev/)** (MIT) — CLI и проверка данных.

Распространяется по [лицензии Apache 2.0](./LICENSE). Программа предоставляется «как есть», без каких-либо гарантий.
