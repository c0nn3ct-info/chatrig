[English](./README.md) · [Русский](./README.ru.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg">
    <img alt="" src="./docs/assets/logo-light.svg" width="128">
  </picture>
</p>

<h1 align="center">chatrig</h1>

<p align="center"><strong>Агент для разработки поверх вашей подписки на веб-чат</strong></p>
<p align="center">По умолчанию работает с Qwen Web, поддержка Gemini Web пока экспериментальная</p>
<p align="center"><em>Работает в терминале, в T3 Code и как OpenAI-совместимый API.</em></p>

<p align="center">
  <a href="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml"><img src="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22+-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 22+"></a>
  <a href="https://agentclientprotocol.com/"><img src="https://img.shields.io/badge/ACP-agent-8A2BE2" alt="Agent Client Protocol"></a>
  <a href="#установка"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="macOS | Linux"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Лицензия: Apache-2.0"></a>
</p>

<p align="center">
  <img alt="Демо: в терминале оркестратор на Qwen4-Max запускает двух субагентов на Qwen3.7-Plus. Один рисует картинку, другой пишет и запускает код. Те же чаты в реальном времени появляются в веб-интерфейсе chat.qwen.ai, а в конце видна страница, которую собрали агенты" src="./docs/assets/demo.gif" width="900">
  <br>
  <sub>Настоящий запуск, ускоренные фрагменты отмечены. Слева <code>chatrig</code> в Toad, справа те же чаты в веб-интерфейсе chat.qwen.ai. В конце показана страница, которую собрали агенты.</sub>
</p>

> [!IMPORTANT]
> Это неофициальный проект. Он не связан с Alibaba Cloud, командой Qwen и Google, и они его не поддерживают. chatrig управляет веб-приложениями [chat.qwen.ai](https://chat.qwen.ai) и [gemini.google.com](https://gemini.google.com) в профиле Chrome, куда вы входите сами. Поэтому он работает на вашем текущем тарифе и не требует API-ключа, но может сломаться после любого обновления этих сайтов.
>
> Вход и все проверки вы проходите сами. chatrig не решает и не обходит капчи, а пароль вводит, только если вы передали его в файле (`gemini-web login --password-file`). Он не собирает аналитику и телеметрию и обращается только к сервису чата и к тем адресам, которые вызывают ваши инструменты.

chatrig запускает агента для разработки поверх веб-чата. По умолчанию он работает с [chat.qwen.ai](https://chat.qwen.ai), а команда `gemini-web` переключает его на [gemini.google.com](https://gemini.google.com) (подробнее в разделе [о провайдерах](./docs/providers.md)). Агент работает с файлами, shell, MCP-серверами, тестовым браузером и субагентами, а каждый ход модели проходит через обычные чаты сервиса. Пользоваться им можно в терминале, в [T3 Code](https://t3.codes) и других клиентах [Agent Client Protocol](https://agentclientprotocol.com/) или через локальный OpenAI-совместимый прокси.

## Возможности

- Запросы к Qwen выполняются в отдельном профиле Chrome под вашим аккаунтом chat.qwen.ai.
- Интерфейсов три: терминальный [Toad](https://github.com/batrachianai/toad) с разовыми запусками для скриптов, ACP-провайдер для T3 Code и OpenAI-совместимый API со стримингом и вызовом инструментов.
- Агент читает и правит файлы с показом diff, запускает команды в shell (в том числе фоновые и в песочнице), загружает веб-страницы, управляет тестовой вкладкой браузера и вызывает MCP-серверы. Есть хуки, свои команды и навыки, инструкции из `AGENTS.md`, режимы разрешений с сохранёнными правилами, откат вместе с изменениями в файлах, сжатие контекста и `/review`.
- Ведущий агент сам настраивает каждого субагента: выбирает модель, инструменты и контекст (файлы, краткое содержание разговора или копию текущего чата). Перед запуском можно посмотреть, какое первое сообщение получит субагент.
- Агенту доступны функции самого Qwen Web. Он продолжает существующие чаты, работает в проектах Qwen, вызывает веб-режимы (поиск, deep research, web dev, артефакты, слайды), создаёт и редактирует изображения, запускает генерацию видео и подкастов и параллельно задаёт вопросы другим моделям Qwen.
- Можно подключить несколько аккаунтов Qwen сразу, у каждого будет свой профиль Chrome и свой провайдер в T3 Code. Когда у аккаунта заканчиваются лимиты, сессия переходит на следующий.
- `gemini-web` (экспериментально) запускает того же агента на gemini.google.com. Там доступны уровни рассуждения (thinking), блокноты в роли проектов, Deep Research, генерация картинок, видео и музыки, управление чатами и индикаторы лимитов на 5 часов и на неделю. Подробнее в разделе [Gemini Web](./docs/gemini.md).
- `/clear`, удаление сессии или треда в T3 Code удаляют и веб-чаты, которые создала эта сессия. Чаты, к которым вы только подключились, остаются на месте.
- `chatrig limits` показывает тариф, общий пул запросов, дневные лимиты по моделям и кредиты, а T3 Code выводит их в виде индикаторов. Статистика токенов и стоимости хранится у вас на компьютере.
- Если сервис перегружен, chatrig повторяет запрос, а ошибки не обрывают сессию. Лимиты и списки чатов он читает без браузера, а простаивающий Chrome закрывает сам.

## Как это устроено

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
    <img alt="Архитектура: T3 Code, Zed, IDE JetBrains и Neovim (по ACP) и клиенты OpenAI SDK (по HTTP) подключаются к chatrig. Он запускает агента с локальными инструментами и по CDP управляет профилем Chrome, в который вы вошли сами. Во вкладке Qwen он отправляет fetch(), который подписывает скрипт Qwen, а во вкладке Gemini вводит запрос и читает поток ответа. Вспомогательный демон читает лимиты для индикаторов T3 по сохранённой сессии, без Chrome." src="./docs/assets/architecture-light.png" width="900">
  </picture>
</p>

- Запросы на генерацию chatrig отправляет через `window.fetch` из своей вкладки chat.qwen.ai. Веб-клиент Qwen сам добавляет к ним cookies и подписи, которые ожидает сервер.
- Запросы к аккаунту (лимиты, тариф, оплата) и чтение чатов сначала идут напрямую из Node с сохранённой сессией. Если Qwen их отклоняет, chatrig повторяет их через браузер.
- Небольшой вспомогательный демон отдаёт лимиты в T3 Code, повторяет отложенные удаления чатов и закрывает Chrome после простоя. Следующий запрос снова запускает Chrome с тем же профилем.

С Gemini Web chatrig работает иначе: вводит запрос в поле сообщения на странице и читает ответ из сетевого трафика ([Gemini Web](./docs/gemini.md)). Про Chrome, сохранённую сессию и режим без окна написано в разделе [Browser and session](./docs/browser.md).

## Установка

### Что понадобится

- macOS или Linux, Node.js 22.13 или новее.
- Google Chrome. Подойдут и Chromium с Brave; если браузер установлен в нестандартное место, укажите путь в `CHATRIG_CHROME_PATH`.
- Аккаунт chat.qwen.ai.
- По желанию: [Toad](https://github.com/batrachianai/toad) для работы в терминале (`uv tool install --python 3.14 batrachian-toad`) и десктопное приложение [T3 Code](https://t3.codes).

### Сборка

```bash
git clone https://github.com/c0nn3ct-info/chatrig.git
cd chatrig
npm install
npm run build
npm link            # добавляет `chatrig` в PATH
```

Без `npm link` можно сделать ссылку на запускающий скрипт вручную: `ln -s "$PWD/bin/chatrig" ~/.local/bin/chatrig`.

### Первый запуск

```bash
chatrig login              # открывает Chrome для chatrig; войдите в chat.qwen.ai
chatrig status             # проверяет Chrome, сессию и список моделей
chatrig                    # открывает агента в Toad
```

### Обновление

```bash
git pull && npm install && npm run build
```

Сессии, профиль Chrome и настройки хранятся вне репозитория, поэтому обновление их не затрагивает.

### Удаление

1. Выполните `npm unlink -g chatrig` (или удалите ссылку `~/.local/bin/chatrig`) и удалите папку с репозиторием.
2. Удалите каталог с данными `~/.chatrig/` (профиль Chrome, сохранённая сессия, сессии, логи) и, если создавали, `~/.config/chatrig/`.

## Как пользоваться

### В терминале

`chatrig` открывает агента в Toad. `chatrig -p "Объясни структуру репозитория"` выполняет один запрос и завершает работу, а для скриптов есть `--output-format json` и `stream-json`. Команды, доступные в сессии (`/model`, `/mode`, `/resume`, `/new`, `/clear`, `/compact`, `/rewind`, `/review` и другие), перечислены в разделе [Terminal and CLI](./docs/terminal.md).

### В T3 Code

Откройте **Settings → Providers → Add provider → Show more → Local ACP command**. В поле **Executable** укажите полный путь к `chatrig` (его выводит `which chatrig`), в поле **Arguments** укажите `acp`. Затем выберите **Qwen Web**, модель и, если нужно, проект Qwen. Индикаторы лимитов и импорт сессий описаны в разделе [T3 Code](./docs/t3-code.md).

### Через OpenAI-совместимый API

```bash
chatrig serve --port 8787
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1 OPENAI_API_KEY=chatrig OPENAI_MODEL=qwen3.7-plus
```

Прокси поддерживает `/v1/models` и `/v1/chat/completions` со стримингом и `tools`/`tool_calls`. Подробности в разделе [OpenAI-compatible proxy](./docs/openai-proxy.md).

### Команды

| Команда | Что делает |
| --- | --- |
| `chatrig` / `chatrig chat` | Открывает агента в Toad |
| `chatrig -p "<запрос>"` / `chatrig run "<запрос>"` | Выполняет один запрос и завершает работу |
| `chatrig login` / `chatrig status` | Вход в аккаунт; проверка Chrome, входа и моделей |
| `chatrig models` | Список моделей Qwen Web (`--refresh` загружает его заново) |
| `chatrig chats` / `chatrig projects` | Чаты для `--resume` и проекты для `--project` |
| `chatrig limits` / `chatrig usage` | Тариф, пулы и лимиты моделей; статистика запросов, токенов и стоимости |
| `chatrig accounts` | Аккаунты Qwen, статус входа и сохранённые лимиты; с `--account <имя>` любая команда работает в выбранном аккаунте |
| `chatrig acp` | ACP-сервер через stdio для T3 Code и других ACP-клиентов |
| `chatrig serve` | OpenAI-совместимый прокси на 127.0.0.1 |
| `gemini-web`, `qwen-web` | `chatrig` с заранее выбранным провайдером, то же самое, что `chatrig --provider gemini` или `--provider qwen` |

Все параметры можно посмотреть в `chatrig --help` и `chatrig <команда> --help`.

## Настройка

Большинство настроек задаётся параметрами командной строки и переменными окружения. Полный список есть в разделе [Configuration](./docs/configuration.md), а чаще всего нужны эти:

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Модель чата по умолчанию |
| `CHATRIG_HEADLESS` | `0` (Gemini Web: `1`) | Запускать Chrome без окна |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web: `60`) | Через сколько минут простоя закрывать Chrome; при `0` он остаётся открытым |
| `CHATRIG_QUOTA_PORT` | `8788` | Порт вспомогательного демона; `0` отключает демон |
| `CHATRIG_HOME` | `~/.chatrig` | Каталог для профиля Chrome, сессий и логов (Gemini Web использует в нём подкаталог `providers/gemini`) |

Инструкции для проекта chatrig берёт из `AGENTS.md` (и `QWEN.md`). Свои команды и навыки он ищет в `.chatrig/` или `.agents/` внутри проекта, а также в `~/.config/chatrig/` и `~/.agents/`. Подробнее в разделе [Tools and permissions](./docs/tools-and-permissions.md).

## Документация

Подробная документация пока есть только на английском.

| Раздел | О чём |
| --- | --- |
| [Terminal and CLI](./docs/terminal.md) | Toad, разовые запуски, вывод в JSON, slash-команды, режимы разрешений |
| [Sessions and chats](./docs/sessions.md) | Продолжение чатов, история, откат, сжатие контекста, форк, удаление чатов |
| [Tools and permissions](./docs/tools-and-permissions.md) | Локальные инструменты, песочница, фоновые задачи, браузер, субагенты, хуки, команды, навыки, правила |
| [Qwen Web modes](./docs/web-modes.md) | Поиск, deep research, web dev, артефакты, изображения, видео, подкасты, `ask_qwen` |
| [Projects and account](./docs/qwen-account.md) | Проекты Qwen, управление чатами, память, лимиты, расход и стоимость |
| [T3 Code](./docs/t3-code.md) | Подключение провайдера, импорт сессий, индикаторы лимитов, MCP из T3, диагностика |
| [OpenAI-compatible proxy](./docs/openai-proxy.md) | Эндпоинты, стриминг, вызов инструментов, настройка клиентов |
| [Several accounts](./docs/accounts.md) | Несколько аккаунтов, отдельный провайдер T3 и индикаторы лимитов для каждого, переход на другой аккаунт при исчерпании лимитов |
| [Gemini Web (experimental)](./docs/gemini.md) | `gemini-web` на gemini.google.com: модели, блокноты, инструменты, вход |
| [Providers](./docs/providers.md) | Как устроены провайдеры Qwen и Gemini и как добавить новый |
| [Browser and session](./docs/browser.md) | Жизненный цикл Chrome, закрытие при простое, запросы без браузера, режим без окна |

## Вопросы и ответы

**Это официальный инструмент Qwen?**
Нет. Это независимый проект, который автоматизирует веб-приложение chat.qwen.ai через вашу сессию в браузере. Условия использования chat.qwen.ai могут ограничивать автоматизированный доступ, поэтому прочитайте их заранее. За свой аккаунт отвечаете вы.

**Нужен ли API-ключ или платный тариф?**
API-ключ не нужен. chatrig работает на том тарифе, который есть у вашего аккаунта chat.qwen.ai, а `chatrig limits` показывает, сколько осталось.

**Что будет, если Qwen попросит пройти капчу?**
chatrig остановится и попросит пройти проверку в окне Chrome (`chatrig login`). Сам он капчи не решает и проверки не обходит.

**Отправляет ли chatrig что-то кроме запросов к Qwen?**
Аналитики и телеметрии нет, статистика использования хранится в `~/.chatrig/`. В сеть уходят запросы к Qwen Web и запросы ваших инструментов (`web_fetch`, MCP-серверы, команды в shell).

**Можно ли оставлять его запущенным?**
Все серверы слушают только `127.0.0.1`. Порт DevTools у Chrome работает без аутентификации, поэтому любой локальный процесс может управлять профилем Chrome, который использует chatrig. В `~/.chatrig/session.json` лежат cookies входа (права `0600`). Берегите и порт, и этот файл так же, как пароль. Хуки и свои команды проекта запускают код из этого проекта, поэтому включайте их только в репозиториях, которым доверяете.

**Chrome так и будет постоянно открыт?**
Нет. После 10 минут простоя (для Gemini Web после 60) вспомогательный демон его закрывает (`CHATRIG_BROWSER_IDLE_MINUTES`), а следующий запрос снова запускает Chrome с тем же профилем.

**Работает ли на Windows?**
Пока нет, поддерживаются macOS и Linux.

**Что делать, если модель занята или лимит исчерпан?**
При временной перегрузке chatrig повторяет запрос около двух минут. Если лимит закончился, в сообщении будет указано, когда он обновится.

## Разработка

```bash
npm install
npm run typecheck
npm run build      # сначала сборка: часть тестов запускает dist/cli.js
npm test
```

Тесты не обращаются к настоящему Chrome, сети и аккаунту Qwen. Устройство проекта и правила описаны в [CONTRIBUTING.md](./CONTRIBUTING.md), а о том, как сообщить об уязвимости, написано в [SECURITY.md](./SECURITY.md). Вопросы и идеи присылайте на [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info).

## Благодарности

- [Qwen](https://chat.qwen.ai): модели и веб-приложение, с которыми работает chatrig. Название «Qwen» и связанные с ним товарные знаки принадлежат их владельцам.
- [Playwright](https://playwright.dev/) (Apache-2.0): подключение к Chrome по CDP.
- SDK [Agent Client Protocol](https://agentclientprotocol.com/) и [Model Context Protocol](https://modelcontextprotocol.io/) (Apache-2.0, MIT): ACP-сервер и MCP-клиенты.
- [Toad](https://github.com/batrachianai/toad) и [T3 Code](https://t3.codes): терминальный и десктопный интерфейсы.
- [Commander.js](https://github.com/tj/commander.js) и [Zod](https://zod.dev/) (MIT): CLI и проверка данных.

Проект распространяется по [лицензии Apache 2.0](./LICENSE). Программа предоставляется «как есть», без каких-либо гарантий.
