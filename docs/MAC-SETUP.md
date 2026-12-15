# Дашборд на macOS (обёртка, без правок кода)

Дашборд рассчитан на Windows, но на Mac работает через **обёртку-совместимость**:
новые файлы в репо подменяют Windows-команды (`netstat`/`taskkill`/`sqlite3`/...)
shim-скриптами. Запуск, остановка и обновление с 2026-08-24 общие для обеих систем —
`hub.js` (двойной клик: `HUB.command`), развилка платформ живёт внутри
`routing/lifecycle.js`. Существующий код не меняется — Windows-юзеры работают как
раньше, код пишется на Windows и приезжает на Mac обычным `git pull`.

## Что нового в репо

| Файл | Роль |
| --- | --- |
| `mac-support/shims/*` | Выполняемые обёртки: `netstat` (эмитит Windows-формат из `lsof`), `taskkill` (`/F /PID N` → `kill -9 N`), `curl.exe`, `clip.exe`, `python`/`python.exe` |
| `HUB.command` | **Основная точка входа**: меню — старт, стоп, рестарт, обновление, диагностика. Снимает карантин `xattr`, чинит exec-бит, добирает PATH (у GUI-процесса нет ни Homebrew, ни nvm) |
| `hub.js` + `routing/lifecycle.js` | Одна реализация жизненного цикла на Windows и mac: список портов, `lsof`+`kill` против `netstat`+`taskkill`, шимы в PATH ребёнка, `SQLITE3=/usr/bin/sqlite3`, указатель статус-лайна |
| `routing/restart-dashboard.sh` | Форвардер в `hub restart` (имя сохранено для старых ярлыков) |
| `routing/stop-dashboard.sh` | Форвардер в `hub stop`. Остановка нужна именно потому, что процессы отсоединены: закрыть окно Terminal недостаточно |
| `install-mac.sh` | Bootstrap (git → clone → перезапуск из клона) + установщик: Homebrew → node/git → `npm install` → Playwright chromium → Claude Code → конфиги → запуск |
| `DASHBOARD.command` | Двойной клик = `hub start` без меню |

## Быстрый старт

Одной строкой в Терминале на голом маке (нет ни git, ни репо):

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/WormAlien/hub-cc/master/install-mac.sh)"
```

Bootstrap-блок в начале `install-mac.sh` ставит Command Line Tools (в них git),
клонирует репо в текущую папку и через `exec` перезапускает себя изнутри клона —
дальше идёт обычная установка. Путь клона переопределяется `HUBCC_DIR`
(прежнее имя `VCACM_DIR` ещё работает как фолбэк):

```bash
HUBCC_DIR="$HOME/Documents/AbuseHub" /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/WormAlien/hub-cc/master/install-mac.sh)"
```

Заданная папка становится корнем репо (без вложенной `hub-cc`
внутри), промежуточные каталоги создаст git. Папка должна отсутствовать или быть
пустой — иначе `git clone` откажется. `Documents` писать латиницей, хотя Finder
показывает «Документы».

Проверено на чистом MacBook: одна вставка, дальше Enter. Реагировать надо в трёх местах:

1. окно **«Установить инструменты разработчика»** → Установить, подождать 5–10 минут,
   вернуться в Терминал и нажать **Enter** — скрипт ждёт именно этого;
2. **пароль от мака** — просит установщик Homebrew (`sudo`), вводится слепо;
3. **доступ к папке «Документы»** (если ставишь туда) → OK. Нажал «Запретить» —
   *Системные настройки → Конфиденциальность и безопасность → Файлы и папки → Терминал*.

**Почему `bash -c "$(curl …)"`, а не `curl … | bash`:** при пайпе stdin занят
телом скрипта, и интерактивные `read` (ожидание Command Line Tools, «запустить
дашборд?») читают не ответ юзера, а остаток скрипта. Через `-c` stdin остаётся
терминалом. Ровно так же ставит себя Homebrew.

Две грабли голой системы, из-за которых наивный bootstrap не работал:
`command -v git` **врёт** (в `/usr/bin/git` лежит shim от CLT: без них он только
открывает диалог установки и падает) — поэтому проверяем `xcode-select -p`.
И установщик Homebrew **не кладёт brew в PATH**: на Apple Silicon это
`/opt/homebrew/bin`, которого в дефолтном PATH нет, так что `brew install node`
не нашёлся бы, а поставленный node потерялся бы для `DASHBOARD.command`.
`brew_shellenv()` подхватывает его в сессию и дописывает в `~/.zprofile`.

Если git уже есть и хочется вручную:

```bash
git clone https://github.com/WormAlien/hub-cc.git
cd hub-cc
bash install-mac.sh
```

Дальше запуск в любой момент:
- двойной клик на `HUB.command` → меню (старт, стоп, рестарт, обновление, доктор), или
- двойной клик на `DASHBOARD.command` — сразу старт, без меню, или
- `node hub.js start`

**Остановить:** пункт «Остановить» в меню либо `node hub.js stop`. Отдельная команда
нужна потому, что процессы отсоединены и живут в фоне — закрыть окно Terminal
недостаточно, `:8200` продолжит отвечать. С 24.08 это верно и для Windows: там до
этого казалось, что окно всё уносит с собой, но три прокси стартовали скрыто и
переживали закрытие, а вместе с ними front-door и keepalive.

**Старт идемпотентен:** поднимается только то, что лежит. Живой стек не трогается,
поэтому «на всякий случай запустить» не рвёт front-door, через который ходит
Claude Code. Нужен именно перезапуск — пункт «Перезапустить» или `node hub.js restart`.

**Перенести или переименовать папку проекта можно свободно.** Ни один путь к репо
никуда не прописан: аккаунты, ключи и профили браузера лежат внутри папки, а
статус-лайн идёт через шим `~/.claude/autoreger-statusline.sh`, который читает
актуальный корень из `~/.claude/autoreger-root.txt`. Указатель перезаписывает
`restart-dashboard` при каждом старте, поэтому порядок такой: остановить дашборд →
перенести папку → запустить дашборд из нового места. Всё.

Если после переноса что-то всё же отвязалось — `node tools/relocate.js`: он
перепривязывает статус-лайн, возвращает `exec`-бит скриптам, снимает карантин,
ставит `core.fileMode=false` и предупреждает про устаревший `tools/tg-venv`.

Пробелы в пути поддерживаются (`.../VibeCode/ABUSE HUB`), но в терминале путь
надо брать в кавычки: `cd "/Users/kirill/Documents/VibeCode/ABUSE HUB"`.

Дашборд: <http://localhost:8200/__switch>

## Что работает

- добавление аккаунтов в пулы (AgentRouter / GoRouter / Tabi Token / JustWoker / GitHub …),
- активация ключа → настройка `~/.claude/settings.json` одним кликом,
- **точный баланс** — куками профиля Chromium. Схема шифрования на macOS своя:
  БД в `Default/Cookies` (а не `Default/Network/Cookies`), ключ —
  `PBKDF2-SHA1('mock_password', 'saltysalt', 1003, 16)`, значение — `'v10'` +
  AES-128-CBC, IV = 16 пробелов (на Windows — DPAPI + AES-256-GCM). Пароль именно
  `mock_password`, потому что Playwright запускает Chromium с
  `--use-mock-keychain`. Проверено: 4 аккаунта, точные суммы за 2.7–6.2 с.
- **статус-лайн Claude Code** — провайдер/модель, баланс, контекстное окно.
  Включается установщиком; на готовой установке — `node tools/enable-statusline.js`
  и перезапуск `claude`.
- открытие ЛК в браузере (Playwright chromium),
- официальный Claude по OAuth (код уже умеет читать macOS Keychain).

## Диагностика, если что-то не сходится

| Команда | Что покажет |
| --- | --- |
| `node tools/mac-balance-probe.js ar` | весь путь точного баланса по шагам: профиль → ключ → куки → ответ сервера (`go`/`tb`/`xp`/`jw` — другие провайдеры) |
| `node tools/mac-cookie-probe.js` | подбор ключа куки: перебирает пароли × итерации × шифры и печатает форму данных |
| `node tools/mac-gh-seed-probe.js` | заселение GitHub-сессии: есть ли `user_session` в БД профиля, поднимает ли её браузер, сколько ей дней, есть ли куки провайдера |
| `node tools/enable-statusline.js` | включает статус-лайн в `~/.claude/settings.json` (с бэкапом) |

Оба пробника не печатают значения куки — только имена и длины.

## Ограничения / примечания

- Нужны: **Node.js ≥ 18**, git, Claude Code; Playwright chromium — для браузеров ЛК.
- `node-pty`/`better-sqlite3` собираются автоматически — нужен **Xcode Command Line
  Tools** (`xcode-select --install`), установщик ставит их сам.
- **Автореги GAZAI (Camoufox)** с 14.12.2026 ставит сам установщик — шаг
  «Python + CamouFox». Ставится в **отдельный venv** `tools/camoufox-venv`, а не в
  системный python: свежий pip требует `--break-system-packages` (PEP 668), а старый
  такого флага не знает вовсе — установка падала с `no such option`. Venv снимает
  вопрос: свой site-packages, системный python не трогается.
  Проверка: `tools/camoufox-venv/bin/python3 -c "from camoufox.sync_api import Camoufox; print('ok')"`.
  Добрать руками:
  `python3 -m venv tools/camoufox-venv && tools/camoufox-venv/bin/python3 -m pip install camoufox playwright && tools/camoufox-venv/bin/python3 -m camoufox fetch`.
  Браузер CamouFox — отдельная загрузка, около 300 МБ, один раз.
  Путь к интерпретатору знает `tools/camoufox-python.js` — им же пользуется хаб;
  переопределяется переменной `CAMOUFOX_PYTHON`.
- Telegram-пульт — вне охвата обёртки.
- Если код дашборда на Windows обновился — на Mac просто сделай
  `git pull` (или кнопка «Обновить» в самом дашборде) и перезапусти `DASHBOARD.command`.

## Windows-юзеры

Ничего не меняется: все `.bat`/`.ps1`/`.js` остаются прежними, обёртка — только
дополнительные файлы (`mac-support/`, `install-mac.sh`, `DASHBOARD.command`,
`routing/restart-dashboard.sh`).