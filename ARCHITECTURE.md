# Архитектура ABUSE HUB (репо `hub-cc`, папка `Autoreger_Clean`)

Документ для быстрого ввода в курс. Каждый раз, когда добавляем новый модуль,
обновляем этот файл **и** левый сайдбар дашборда (см. чек-лист в конце).

> Машина — **Windows** (хост `TURBINA`), git-bash/MINGW64. Системный env-блок
> Claude может врать про `darwin`/`/Users/dev` — игнорировать.

---

## macOS Chrome v11 cookies / GPT 6.1 (21.11.2026)

`routing/lib/newapi-account.js` supports macOS AES-128-CBC cookies with both
`v10` (`saltysalt`) and `v11` (`pepper`) PBKDF2 salts. Chrome's custom user-data
profiles can contain both formats; writeback preserves each row's encryption tag.
GitHub indexing uses the same cookie DB resolver as balance checks, including
`Default/Cookies`, instead of assuming `Default/Network/Cookies`.

Regression: `node tools/check-mac-cookie-v11.js` (synthetic v10/v11/mixed profiles,
read/write/tag preservation and index mtime). Live account self checks passed for
three profiles; production dashboard restart is a separate deployment step.

`normalizeCcModel` and dashboard `CC_1M_RE` recognize GPT 6.1 sol/luna/terra with
provider prefixes. The client suffix is idempotent and the context override is
1050000; GPT upstream IDs remain without `[1m]`. Regressions:
`tools/check-1m.js`, `tools/check-upstream-model.js`. An isolated Claude Code
2.1.330 accepted the explicit `/model agentrouter/gpt-6.1-sol[1m]`; the observed
historical 401 `Нет ключа AgentRouter` is not a suffix rejection.

## Premier - дневная квота

Вкладка `premier`, короткий префикс `pm`, keepalive `20189`, сайт `eide.pro`, API `api.eide.pro`
(переезд 15.12.2026: старый `eide.pro/v1` отвечает `410 api_moved`).
Каркас добавляет `tools/add-gateway.js`; панель своя, не New API.

- Ключи `prm_...`. Пул `~/.secrets/premier-sessions.json`, активный ключ
  `~/.secrets/premier-active-key.txt`. В репозитории только код и тир-карты.
- `premier/open-session.js` принимает `acct_<id>`; импортирует GitHub через существующий
  менеджер. Вход подтверждается `/api/auth/me`, затем `/api/dev/state`. Пользователь
  подтверждает OAuth в браузере; запуск процесса не считается успешным входом.
- `routing/lib/premier-api.js` читает `usage.pct/left/unlimited/resets_at` из `/api/dev/state`.
  Приём квоты требует ровно одной маски текущего ключа в кабинете аккаунта. Квота общая
  с веб-чатом; интерфейс показывает остаток в процентах и время сброса, без перевода
  в сообщения или USD. Старый `usage.used/limit` и сохранённые снимки читаются как legacy.
- Денежные итоги не учитывают Premier. При авторотации известный ненулевой остаток
  сравнивается по доле лимита; `FLAT_RATE_HOSTS` запрещает дубли, дневной 429 не
  ретраится как временная перегрузка.
- Префиксный путь использует `premier-routes-modelmap.json` с `default`, активный -
  `premier-modelmap.json`. Значения только из каталога ключа, не несуществующий Claude.
- Проверки: `node tools/check-premier.js`, `node tools/check-premier-render.js`,
  `node tools/check-premier-quota-refresh.js`. Браузерный тест гоняет настоящий HTML
  на desktop и mobile без доступа к реальным аккаунтам.

## Сервисы и порты

### Stock Hermes compact on AgentRouter (22.11.2026, source acceptance)

The OpenAI Front Door now recognizes the pinned stock Hermes checkpoint scaffold
before Bifrost conversion. `routing/lib/hermes-agentrouter-checkpoint.js` applies
only after the existing registry resolves the provider to `agentrouter`; ordinary
requests, tool calls, other providers, and unknown scaffold revisions pass unchanged.
The adapter separates instructions from the byte-preserved historical archive,
retains prior checkpoint/memory/focus/provenance/redaction rules, and requests a
concise checkpoint on the same model. Explicit reasoning settings still win.
It does not change credentials, route identity, response status, or usage accounting.

v1.0.7 scaffold (added 2026-12-19): stock Hermes commit
`364f6582025d4c9c85690e1030924699f175b02d` sends the instructions in the `system`
slot, the recorded turns in their real roles (`user`/`assistant`/`tool`) and the
pointer + language anchor in the final `user` message. The adapter rebuilds the
byte-exact flat archive from those typed roles (its template is byte-identical to
v0.23.1 when the lean session-log section is inlined), handles fresh/iterative,
with/without real user turns, focus/memory context and legacy flat mode, and returns
`template: hermes-364f658-checkpoint-v1`. Template drift, mixed provenance and
unknown revisions stay fail-closed NOOP. Synthetic fixtures live in
`tools/fixtures/hermes-v107-compact.js`.

Checks: `node tools/check-hermes-agentrouter-checkpoint.js` (11 cases),
`node tools/check-stock-hermes-checkpoint-stack.js` (10 cases with real pinned
Bifrost), Front Door selftest and API integration regressions. A clean Hermes
git-archive snapshot passed manual and automatic core compression through this
isolated stack on SQLite copies (416 -> 94, originals archived, no fallback).
Fixture summaries are test data. Parent live stock-core acceptance also passed
through the isolated stack and existing AgentRouter native relay: manual 328.310s,
automatic 168.741s, both 416 -> 94, real committed summaries, same model, no fallback.
Transport retries included two failed/cancelled attempts and two complete replies;
they are recorded rather than hidden. Production rollout remains separate.

Actual stock-core acceptance through the serving production Front Door on :20100
also passed: manual 208.647s and automatic 170.191s, both 416 -> 94, real SQLite
commits with original archive rows intact. The serving owned process started after
the adapter source; no additional hub restart was needed.

The shipped `HERMES_TUI_RPC_TIMEOUT_MS=660000` extends the stock client's manual
wait without modifying source. A prior idle-only renderer probe is not evidence
that normal stock compression animation is broken. Keep the stock renderer and
verify the actual turn path; do not retain a UI patch on that premise. The Hermes
source cleanup is owner-approved, but gateway reload cannot interrupt other live
sessions without separate permission. Canon: `ABUSE HUB API Gateway - единый вход
для Claude Code, OpenCode и Hermes`.

Our compact-specific Hermes runtime/shared/UI edits are now removed: 14 tracked
files match stock HEAD; 14 custom helpers/tests were moved to verified backups.
Unrelated source edits and user sessions/configuration remain intact. The stock
TUI was rebuilt. `node tools/launch-hermes.js [args]` launches installed stock
Hermes with its shipped 660-second RPC setting only when the user has not set it;
arguments, explicit settings, working directory and interactive stdio are preserved.
Launcher fixtures: 11 passed, 1 POSIX-only skip. Current open clients and gateway
still need their supported reload; no forced interruption of live sessions occurred.

Stock automatic animation is verified on the real prompt.submit/turn/status-event
path and stock Ink renderer in Windows ConPTY: 68 compacting redraws and two
distinct frames, followed by compacted and idle. Parent source/PTY/SQLite readback
passed (one summary, 51 archived rows, integrity OK, no remaining owned processes).
This animation test used a local HTTP fixture, not another provider generation.
Canonical idle manual comparison covered summary preparation only and is not a
complete slash/receipt animation acceptance. Do not generalize it to all stock UI.

### New API selected-account onboarding (19.11.2026, local source acceptance)

Fxqidian now uses the shared `newapi-onboarding.js` wrapper and explicit `/keys` console config. Its existing GitHub manager metadata opts into add-github -> session/open provision -> exact key readback, without a credentials popup or activating the account. The common runtime supports classic flat OAuth identity/list keys and JWT/reveal, uses the existing GitHub password/TOTP module, and rejects ambiguous tokens. Optional referrals/default paths are supported without migrating other existing provider configs. New explicitly supported generator targets receive the same wrapper, metadata and provision mode. Real Chromium local password/TOTP/token repeat and desktop/mobile manager fixtures pass; live fxqidian identity selection and production restart remain unperformed. Canon: `ABUSE HUB - New API onboarding - Surface Canon`.

### FreeGG (19.11.2026, source fix принят; live Mac rollout не выполнен)

Вкладка `freegg`, prefix `fg`: keepalive `20184` -> `freegg-proxy.js` на `20185` ->
`freegg.app/v1/responses`. Messages/Chat на площадке дают 410; live Responses и tool
cycle отвечали 200. Тиры указывают на `gpt-6.1-sol`; дубли выключены по умолчанию.

23.11 owner-approved account spread включён в работающем keepalive. Общая
`lib/rate-balance-policy.js` переиспользует `freegg-rate-policy.js`: verified panel
identity grouping, least-inflight, attempt-owned SSE leases, cooldown token429 и
не более одного pre-content fallback. Exact модель, safety refusals и начатый
content/tool-call не replay'ятся; active key/model и pool не переписываются.
Выбор в `~/.claude/freegg-rate-policy.json`: existing persisted object enabled:true
главнее env, malformed/array/nonboolean OFF, missing сохраняет legacy aliases.
FreeGG startup читает файл даже при старом dashboard spawn; selftest preference не читает.
Откат - persisted enabled:false/scope:off и restart только20184.

Live acceptance через Front Door: пять complete200 text/tool-loop/parallel responses,
два одновременно занятых verified account groups. Перезапущена только20184/20185 пара;
dashboard/Front Door/AgentRouter PID и keepalive cfg сохранены. Source тумблер
при старом dashboard404 показывает actual state через `/fg/keepalive/state`, readonly
до dashboard reload. Paired natural429 и vendor quota scope ещё не приняты.
Checks: policy legacy/generic, config17+2selftests, rate converter7+existing32,
stack30, toggle fixture, PS modes, whole UI1365/390; канон FreeGG в Obsidian.

PowerShell restart проверяет object-root до `ConvertFrom-Json` для registry и policy:
PowerShell7 иначе распаковывает singleton array в объект и обходил type guard.
`check-freegg-restart-rate.ps1 -RegistryArray` и existing modes проходят на7/5.1,
только extracted config-блок в scratch без запуска process lifecycle.
Browser gate ждёт settled POST status вместо optimistic aria-checked.

`tools/add-gateway.js` поддерживает явный `onboarding.kind:newapi-github` и генерирует
wrapper `freegg/open-session.js` к общему `routing/lib/newapi-onboarding.js` вместо
клона чужой формы. `provision freegg --id <existing-pool-id>` - сухой прогон;
`--write` обслуживает ровно выбранный профиль. Runtime подтверждает identity через
panel self, получает token с простым именем `1` (без бренда/login) и сохраняет полный ключ в точную запись с readback.
CAPTCHA/device checks требуют человека, 429 останавливает попытку. Сессии/пулы в gitignore.

Ручной live проход impeccableso принят: user 2533, JWT cookies, token 1964 с именем `1`.
Ключ сохранён отдельно `fg_impeccableso`, inactive; exact self balance $100. Generic key
reuse/reveal принят без дублей. Full unattended OAuth и production rollout ещё не приняты.
Канон и ограничения: Obsidian `FreeGG - вкладка и GitHub onboarding`.

Без persisted выбора rate-limit routing остаётся opt-in через env aliases:
`FG_RATE_BALANCE=1` и `FG_RATE_SCOPE=account|key|shared`. Existing persisted
FreeGG object имеет приоритет; его откат описан выше. Account/key scope допускает
один pre-content fallback с `Retry-After`; shared никогда не перебирает пул,
HTTP/SSE `server_error` не доказывает лимит. Естественная paired-429 проба всё ещё
не принята; опубликованный код не меняет включённый владельцем persisted state.

Журнал живого dashboard показал корень first-run сбоя: первый процесс завершался с
`referral_not_saved`, второй заход по той же рефке проходил. Общий runtime теперь делает один
ограниченный повтор bootstrap. FreeGG явно включён в manager `autoOnboarding`, а `fg/session/open`
сохраняет `mode: provision`: выбор GitHub создаёт одну inactive запись, получает ключ и принимает
его readback без ручного второго клика и credentials popup. Source TDD/UI/Mac lifecycle зелёные;
доставка другу на Mac и production restart остаются отдельной приёмкой.

У недавно купленного GitHub OAuth может запросить TOTP дважды: после password login и повторно
для sudo/authorization. Один onboarding run хранит использованные TOTP-коды и число фактических
отправок: тот же код не повторяется, максимум три отправки, `/sessions/sudo` переключается на
authenticator app. Любой уход с `https://github.com` до exact provider callback останавливает
автоматику; существующая `user_session` не завершает промежуточный 2FA/sudo экран. Real Chromium
fixture принимает полный password -> TOTP -> sudo -> новый TOTP -> OAuth callback -> key readback.

| Порт   | Сервис                  | Файл                           | Роль |
|--------|-------------------------|--------------------------------|------|
| `8200` | **ABUSE HUB / Dashboard** | `routing/transparent-proxy.js` | UI `/__switch` + все `/__switch/api/*`. Редактирует `~/.claude/settings.json`. **Не** проксирует трафик API. |
| `20100`| **Front Door** (фиксированный вход CC) | `routing/frontdoor-proxy.js` | Единственный адрес в `ANTHROPIC_BASE_URL` — **режим по умолчанию** (`routing/frontdoor.json`, `enabled:true`). На каждый запрос читает `~/.claude/active-backend.json` по mtime и форвардит в апстрим активного бэкенда: локальным (keepalive/конвертеры) — как есть, удалённым — с инжектом ключа из `<p>-active-key.txt` + срезом суффикса `[1m]` + `<p>-modelmap.json`. Ретраев нет (они в keepalive). Слушает только `127.0.0.1`. Самопроверка: `node routing/frontdoor-proxy.js selftest`. |
| `20126`| **FreeModel Key Rotator** | `routing/freemodel-rotator.js` | Менеджер прямых ключей для backend `freemodel_rotator`. Пишет ключ в `settings.json`. |
| `20130`| **FreeModel OpenAI Proxy** | `routing/freemodel-openai-proxy.js` | Anthropic→OpenAI конвертер (аналог claude-code-proxy): `/v1/messages` → `api.freemodel.dev/v1/chat/completions` (gpt-5.5, gpt-5.6-*, codex). Ключ из `fm-active-key.txt`. Маппинг моделей — `routing/fm-openai-config.json`. |
| `20131`| **VyceAI OpenAI Proxy** | `routing/vyceai-openai-proxy.js` | Anthropic→OpenAI конвертер: `/v1/messages` → `vyceai.com/v1/chat/completions`. Ключ из `vyceai/keys.txt`. Маппинг моделей — `vyceai/config.js` (opus→claude-sonnet-5, sonnet→claude-sonnet-4-6, haiku→claude-haiku-4-5). |
| `20150-20299`| **Custom OpenAI Proxies** (динамически) | `routing/custom-openai-proxy.js` | Anthropic→OpenAI конвертер для Custom-провайдеров с заполненным `modelMap`. Спавнится на активацию (детached), конфиг `~/.claude/custom-<id>-proxy.json`, ключ из `~/.claude/custom-active-key.txt`. Убивается при деактивации/удалении. |
| `20133`| **AgentRouter keepalive** | `routing/keepalive-proxy.js` | **Единая точка входа для agentrouter** (и `claude-*`, и `gpt-*`): держит SSE-паузы thinking-моделей, ретраит транзиентные ошибки, мульти-запросырует. `claude-*` форвардит в agentrouter.org 1-в-1, `gpt-*` переправляет в конвертер `:20132`. Режет `[1m]`-суффиксы, count_tokens отвечает локальной оценкой. Отказы content-filter (`sensitive words`/`content-blocked`) классифицированы как **постоянные** — не ретраятся. `PORT=20133`, `KEY_FILE=ar-active-key.txt`, `MODELMAP_FILE=ar-modelmap.json`. |
| `20132`| **AgentRouter Proxy** (конвертер) | `routing/agentrouter-proxy.js` | Anthropic→OpenAI конвертер для `gpt-*` (`/v1/chat/completions`); `claude-*` — pass-through в `/v1/messages`. Стоит **за** keepalive `:20133`, напрямую из CC больше не адресуется. `wafSanitize`/`WAF_PHRASES` нейтрализуют фразы из блок-листа шлюза на сериализованном теле (иначе `/model gpt-*` падает `500 sensitive words detected`), а `IMAGE_B64_RE` вырезает base64-образы (иначе запросы с картинками в сессии падают `400 content-blocked`). Cyrillic-bypass **отключён** флагом `CYR_BYPASS_ENABLED=false`. **Маппинг claude-тиров** (`ar-modelmap.json`) применяется на каждый запрос по mtime — БЕЗ рестарта. Ключ из `~/.claude/ar-active-key.txt`, CC-заголовки собирает сам. Самопроверка: `node routing/agentrouter-proxy.js selftest`. Отказ content-filter'а (`500 sensitive words` / `400 content-blocked`) кладёт **тело, реально ушедшее на шлюз**, в `%TEMP%\arpx-blocked-*.json` (последние 10) и пишет путь в лог; `node routing/agentrouter-proxy.js wafbisect <дамп> [--max N]` двоичным сужением сводит дамп к минимальной блокирующей подстроке. |
| `20155`| **Tabi Token keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для tabitoken.com. `PORT=20155`, `KEY_FILE=tabi-active-key.txt`, `MODELMAP_FILE=tabi-modelmap.json`. gpt-модели остаются на своём шлюзе: конвертер `:20132` — агентроутеровский (см. `GPT_PROXY_ENABLED`). |
| `20156`| **GoRouter keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для gorouter.app. `PORT=20156`, `KEY_FILE=gorouter-active-key.txt`, `MODELMAP_FILE=gorouter-modelmap.json`. gpt — там же, на своём шлюзе. |
| `20157`| **XPeach keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для xpeach.codes. `PORT=20157`, `KEY_FILE=xpeach-active-key.txt`, `MODELMAP_FILE=xpeach-modelmap.json`. claude-модели каталога помечены `anthropic+openai` → форвардятся нативно, конвертер не нужен. |
| `20158`| **JustWoker keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для `api.justwoker.icu`. `PORT=20158`, `KEY_FILE=justwoker-active-key.txt`, `MODELMAP_FILE=justwoker-modelmap.json`. 🪤 Апстрим — **корень без `/v1`**: `POST /v1/messages` отдаёт 200, `POST /v1/v1/messages` — 404 (замер 22.08). `/v1` нужен только листингу моделей. |
| `20159`| **SeekAi keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для `seekai.cc`. `PORT=20159`, `KEY_FILE=seekai-active-key.txt`, `MODELMAP_FILE=seekai-modelmap.json`. Апстрим — **корень без `/v1`** (тот же New-API, `POST /v1/v1/messages` → 404, замер 24.08). Мульти-запрос выключен из коробки: `seekai.cc` в `FLAT_RATE_HOSTS` — шлюз берёт почти фиксированную плату за вызов (~3.2¢ за ~211 токенов). |
| `20160`| **TrueSOTA keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для `true-sota.com`. `PORT=20160` (через `TS_KEEPALIVE_PORT`), `KEY_FILE=truesota-active-key.txt`, `MODELMAP_FILE=truesota-modelmap.json`. Апстрим — **корень без `/v1`** (`/v1` только для листинга моделей). Мульти-запрос выключен из коробки: `true-sota.com` в `FLAT_RATE_HOSTS` — тариф подписочный, дубль съедает окно плана. 🪤 Тир-карта **opus-only во всех тирах**: наш системный промпт исполняют только `claude-opus-5` и `claude-opus-5-thinking`, остальные 16 моделей каталога подменяют его промптом Kiro (замер 25.08). |
| `20162`| **HCNsec keepalive** | `routing/keepalive-proxy.js` | SSE keepalive для `api.hcnsec.cn`. `PORT=20162` (через `HN_KEEPALIVE_PORT`), `KEY_FILE=hcnsec-active-key.txt`, `MODELMAP_FILE=hcnsec-modelmap.json`. Апстрим — **корень без `/v1`** (`POST /v1/v1/messages` → 404 `Invalid URL`; 🔴 а `POST /messages` без `/v1` отдаёт 200 с HTML-страницей, то есть потерянный префикс выглядит успехом). `count_tokens` у шлюза 404. Хост **с поддоменом**, как у justwoker. В `FLAT_RATE_HOSTS` намеренно НЕ внесён — тариф по токенам (замер 31.08). |
| `20128`| **OmniRoute**           | внешний docker-контейнер       | Главный backend (`/v1`), модель `ComboWombo`. БД `~/.omniroute/storage.sqlite`. |
| `8190` | **Notion manager** (архив) | `notion/`                   | Дешёвый backend. Сейчас в архиве. |
| —      | **Telegram-пульт**      | `tgbot/bot.js`                 | Не слушает порт. Long-poll к Telegram. Управляет дашбордом :8200 по HTTP + живая claude-сессия. |

### Запуск, остановка, обновление — один хаб (2026-08-24)

Всё это делает **`hub.js`**, механика в **`routing/lifecycle.js`**. Двойной клик —
`HUB.bat` (Windows) или `HUB.command` (mac); из терминала —
`node hub.js start|stop|restart|update|status|doctor`.

| Операция | Что делает |
|---|---|
| `start` | Идемпотентно сохраняет здоровые свои процессы. Если required Node держит порт, но readiness не отвечает, ownership проверяется повторно, процесс останавливается по exact PID и поднимается заново. Чужой держатель не получает kill |
| `stop` | гасит всё: сервисы, front-door, keepalive **всех** провайдеров и конвертеры Custom-провайдеров (их порты читаются из `routing/custom-providers.json`, заранее они неизвестны) |
| `restart` | гасит сервисы и тех детей, которых дашборд поднимает обратно сам; keepalive неактивных провайдеров не трогает |
| `update` | `tools/git-pull-safe.js --stash` -> установщик (`install.sh` / `install-mac.sh`, `AUTO=1`, `HUB_SKIP_START=1`) -> один `restart` из свежего `hub.js`. Установщик только доставляет зависимости и не запускает второй restart |
| `check` | **«всё ли в порядке» списком вердиктов**, ничего не меняет: node, зависимости, git-bash, лежащие сервисы, куда реально смотрит Claude Code (`ANTHROPIC_BASE_URL` против живого front-door), та ли это папка (указатель `~/.claude/autoreger-root.txt`), пишется ли `logs/hub`, права |
| `doctor` | **полный отчёт для ОТПРАВКИ** — `tools/doctor.sh`, 168 строк про venv, PATH, порты, бэкенд, git → `logs/doctor-report.txt`. По нему нельзя понять состояние глазами, и это нормально: он для пересылки, а не для чтения. Разведены 25.08 — до этого «Диагностика» означала дамп, и было непонятно, что она делает |

Свои локальные коммиты больше не запирают `update`: если `git pull --ff-only` видит
разошедшуюся историю, `tools/git-pull-safe.js` ставит тег `backup/pre-update-*` и
молча перевозит свои коммиты наверх апстрима rebase'ом, сохраняя файлы состояния.
На конфликте rebase откатывается целиком (`git rebase --abort`), код возврата
по-прежнему 4 — тогда хаб спрашивает, продолжать ли на старом коде. Почему rebase,
а не push: push в апстрим из рабочей копии может быть недоступен, а `reset --hard`
выбросил бы свои коммиты. Проверка — `tools/test-git-pull-safe.js`, блоки G и G2.

Окон нет ни одного, и на Windows это стоило отдельной работы: нужны **три** свойства
сразу — окна нет, процесс переживает выход хаба, и у процесса **есть консоль**. Ни один
флаг `spawn` не даёт всех трёх:

| способ | окна нет | переживает родителя | консоль есть |
|---|---|---|---|
| `detached: true` (DETACHED_PROCESS) | да | да | **нет** |
| `windowsHide: true` (CREATE_NO_WINDOW) | да | **нет** | да |
| `Start-Process -WindowStyle Hidden` | да | да | да |

Третье требование неочевидно, но именно оно било по глазам: дашборд внутри себя зовёт
`netstat`, `taskkill`, `git`, `sqlite3` и `powershell` **синхронно и без `windowsHide`**
(47 мест, часть в циклах по портам). Пока он жил в видимом окне `start /MIN`, они молча
наследовали его консоль. Без консоли Windows обязана выдать каждому такому вызову
новую — **с окном**, и при рестарте по экрану идёт спам мигающих окон. Комбинировать
флаги нельзя: MSDN запрещает `DETACHED_PROCESS` вместе с `CREATE_NO_WINDOW`, а node
передаёт оба и выигрывает `detached`. Поэтому на Windows запуск идёт через
`Start-Process -WindowStyle Hidden` (им же поднимал прокси старый bat), на POSIX — через
`detached: true`.

Логи — **по файлу на сервис** в `logs/hub/<скрипт>.log`, ротация на 5 МБ. Один общий
файл не работает физически: cmd-редирект `>>` не может открыть лог, который уже держат
живые процессы стека, — cmd молча выходит, node не стартует, порт не занимается.
По файлу на сервис снимает конкуренцию и отвечает на «кто именно упал»: хаб печатает
хвост лога того сервиса, который не поднялся.

**UAC в обычном пути не спрашивается** — элевация из `restart-dashboard.bat`
была самоподдерживающейся: launcher элевировался, его дети становились
элевированными, и обычный `taskkill` их уже не брал. Хаб стартует без прав, а
элевацию предлагает отдельным пунктом меню, если порт реально не отдали.

Права видны в шапке **до** того, как что-то нажато (`net session`, один раз на
процесс, ~113 мс), и жёлтым помечен именно режим **администратора**: элевированный
хаб плодит элевированных детей, которых следующий обычный запуск уже не убьёт.

🪤 **Отказ в правах отвечает сразу, и это стоило отдельной починки.** Текст `taskkill`
разбирать нельзя: он печатает в OEM-кодировке (cp866 на русской Windows), а node
декодирует как utf8 — «Отказано в доступе» превращается в мусор, регулярка не
совпадает, и отказ проходил как «процесс уже умер». Дальше `killPort` честно
выжидал 8-секундный таймаут на каждый порт: на плане из 14 портов это до двух минут
тишины. Код возврата тоже не годится — у `taskkill` и «нет процесса», и «нет прав»
дают 1. Теперь результат спрашивается у системы: `process.kill(pid, 0)` (`EPERM` =
жив и чужой, `ESRCH` = нет), после убийства 300 мс на исчезновение, и если не умер
ни один держатель — выход немедленно с пометкой `fast`. На рестарте первый же отказ
прекращает работу целиком: поднимать всё равно не будем, а гасить остальное значило
бы уронить больше и всё равно не собрать. Регресс проверяет это на настоящем отказе —
порт, который слушает `System` (PID 4): его нельзя убить даже администратором, так
что попытка безопасна и всегда даёт нужный отказ.

Форвардеры в хаб (имена сохранены для ярлыков и чужих доков): `START.bat`,
`DASHBOARD.command`, `routing/restart-dashboard.{bat,sh}`,
`routing/stop-dashboard.sh`, а также помеченные DEPRECATED `routing/start-switcher.bat`
и `routing/start-proxy.bat`. Кнопка «перезапустить» в UI идёт через `launchHub()`
в `internal/dashboard-api.js` — до 24.08 на маке она была сломана (`bash` по `.bat`).

### Шапка и экран хаба (2026-08-25)

На экране: **картинка сверху** → строка дашборда → свёрнутое состояние → права → меню →
подсказка. Картинка — `internal/hub-art.txt` (9 строк × 65 символов брайля), данными, а
не в коде; источник — `wiki/WORKSPACE/ART.md`. Раскладку выбирает `layout()`: при
нехватке высоты сжимаются отступы, картинка уходит последней — уехавшее за экран меню
единственное, что дороже неё.

🪤 **Блочная надпись «ABUSE HUB» снята — с третьего раза.** Полублочный шрифт в две
строки врал (у `B` нет верхней перекладины, «ABUSE» читалось как «AЬUSE»). Пятистрочные
блоки читались верно, но заняли всю шапку. Компактный Calvin S под картинкой был всё ещё
сверху, а просили снизу. Перенесённый вниз — «уберём вот это, мне не нравится». Вывод не
про шрифты: я трижды решал за владельца, как должен выглядеть его инструмент. Название и
так стоит в заголовке окна (`title ABUSE HUB` в `HUB.bat`). Регресс следит, чтобы таблица
глифов не вернулась.

**Строка дашборда — единственная отдельная, и адрес кликабельный** (OSC 8; Windows
Terminal открывает по клику, в старом conhost остаётся текстом). Остальные пять сервисов
раньше занимали по строке каждый — «пусть оно в детях лежит»: теперь они в общей строке
`живы:` вместе с детьми дашборда. 🪤 Сворачивать можно только **живых**: лежащий сервис
обязан быть назван, иначе «10/13» — загадка, кого именно нет.

**Перерисовка только при изменении содержимого.** Раньше кадр рисовался заново на каждое
нажатие — экран мигал, и каждая перерисовка звала `netstat` (112 мс на стрелку впустую).
Теперь стрелка перерисовывает **ровно две строки** (снятую и надетую) через
cursor-up → erase → печать без перевода строки → cursor-down; полный кадр — только при
входе и после выполнения пункта.

**Элевация открывается в Windows Terminal.** `Start-Process -Verb RunAs` даёт
элевированному процессу своё окно, и это старый conhost — серый, с другим шрифтом и без
темы. Теперь запуск идёт через `wt.exe -w -1 new-tab`; нет `wt` (Windows 10 без него) —
падаем на прямой запуск.

### Безопасные глифы: шапка в старом conhost (2026-08-28)

Шапка нарисована **брайлем** (U+2800…28FF), метки — `✓` / `✗` / `❯`. Старый conhost
предлагает ровно два шрифта, **Consolas** и **Lucida Console**, и нужных глифов нет ни в
одном: замерено по `CharacterToGlyphMap` файлов шрифтов (WPF `GlyphTypeface`), а не на
глаз. У человека без Windows Terminal вместо картинки стена одинаковых квадратов — так это
и приехало 28.08 скриншотом от второго пользователя, с выводом «хаб сломан».

| Шрифт | брайль | `✓` | `✗` | `❯` | `●` | ` ░▒▓█▀▄`, `─`, `√`, `•`, `○`, стрелки |
|---|---|---|---|---|---|---|
| Consolas | нет | нет | нет | нет | есть | есть |
| Lucida Console | нет | нет | нет | нет | **нет** | есть |
| Cascadia Mono (есть у Windows Terminal) | есть | есть | **нет** | есть | есть | есть |

Отсюда `SAFE` в `hub.js`: в conhost шапка рисуется тем, что в его шрифтах есть.

- **Картинка** — второй файл `internal/hub-art-blocks.txt`, ` ░▒▓█▀▄`, те же 65×9. Он
  **генерируется**, а не рисуется: `node tools/make-art-blocks.js`. Брайлевый арт — это и
  есть битмап 130×36 точек (биты в коде символа), пересчёт механический, поэтому версии не
  разъезжаются. Регресс сверяет размеры и пересобирает файл байт в байт.
- **Цифры суммы** — полублочная таблица `DIGITS_SAFE`, ровно та, что стояла до 26.08.
  Знак доллара в этом наборе не рисуется вообще (он тоже брайлевый) — панель отдаёт его тем
  же путём, каким отдаёт при нехватке ширины.
- **Метки** — `√ x > •` вместо `✓ ✗ ❯ ●`. `●` подменяется из-за Lucida Console, `✗` в
  обычном виде остаётся (решение владельца: в Windows Terminal его рисует фолбэк терминала).
- **Проявление и капель выключены**, мерцание суммы — нет. `internal/art-anim.js` читает
  картинку как битмап (`code - 0x2800`) и дописывает точки в ячейку: на полублочной картинке
  он печатал бы поверх шапки случайный брайль. Мерцание только перекрашивает уже
  напечатанные строки цифр и от алфавита не зависит.
- **Строка-подсказка** под меню: «шапка упрощена: в шрифте окна нет брайля · winget install
  Microsoft.WindowsTerminal» (короткая форма в узком окне — перенос сломал бы высоту кадра).
  Без неё упрощённая картинка читается как своя же поломка.

🪤 **Признак — тот же, которым `moveToWindowsTerminal()` узнаёт conhost** (пустые `TERM` и
`TERM_PROGRAM`, нет `WT_SESSION`): два определения «плохого терминала» разъехались бы при
первой правке. **Не-TTY (кнопка перезапуска в дашборде, перенаправление в файл) — не
conhost:** там текст читает браузер, и подменять глифы значило бы менять вид владельцу.

🪤 **Подсказка уходит из кадра раньше картинки**, и это порядок циклов в `layout()`: для
каждой раскладки сначала пробуется вариант с ней, потом тот же без неё, и только затем
раскладка урезается. Иначе на 80×24 подсказка стоила бы картинки — то есть объясняла бы
то, чего на экране больше нет.

`HUB_SAFE_GLYPHS=1` включает набор принудительно, `=0` выключает даже в conhost. Регресс
`tools/check-hub.js` прибивает `=0` для себя (иначе из cmd.exe он валил бы проверки
анимации, а из Windows Terminal проходил) и проверяет безопасный набор отдельным процессом
`node tools/check-hub.js --frame-probe`: в кадре не должно остаться ни одного глифа вне
списка выше.

Регресс мерит высоту **не по дампу pty** — анимация оставляет в потоке кадры с cursor-up,
и реконструкция экрана из байтов врёт (проверено трижды). `hub.js` экспортирует свои
функции отрисовки под `require.main === module`, тест подменяет stdout и считает строки
на семи размерах окна; эталон — окно владельца 113×30.

### Фикс диктовки Orca — экран в хабе (2026-08-25)

Пункт `[9]`, только Windows (AutoHotkey на macOS нет). Механика —
`internal/dictation-fix.js`, сам скрипт — `tools/clip-as-typing/clip-as-typing.ahk`.

Почему экран, а не галочка: у фикса **четыре независимых признака** — процесс, ярлык
автозагрузки, задача сторожа, наличие AutoHotkey. Одно «вкл/выкл» их не описывает, и
когда диктовка снова начнёт теряться, по галочке не понять, что отвалилось. Логотип
Wispr (`internal/wispr-art.txt`, 19 строк) стоит **слева от состояния**: сверху он не
оставил бы места под текст на окне в 30 строк.

Три действия в логичном порядке: **установить и включить** → **выключить** (погасить,
снять ярлык и задачу, файлы оставить) → **удалить полностью**. Выключение и удаление
спрашивают подтверждение.

Грабли, все из живого опыта:

- 🪤 **Процесс искать по `CommandLine`, а не по имени образа.** На машине живёт второй
  AutoHotkey — индикатор раскладки в трее; `taskkill /IM AutoHotkey64.exe` однажды снёс
  именно его. Гасим строго по PID.
- 🪤 **Обёртки генерируются, а не копируются.** В оригинале сторож и его `.vbs`-шим
  ссылались на `D:\WORMALIENAIGIGANT\scripts` — то есть работали у одного человека. Хаб
  пишет их под пути машины в `%LOCALAPPDATA%\abuse-hub\clip-as-typing`.
- 🪤 **Сгенерированные `.ps1`/`.vbs` — строго ASCII.** Без BOM PowerShell 5.1 читает файл
  как ANSI и рушится на кириллице; с BOM ломается `irm … | iex`.
- 🪤 **Задача планировщика зовёт `wscript //B`, а не `powershell` напрямую** — прямой
  вызов мигает консольным окном каждые 10 минут, и `-WindowStyle Hidden` не спасает.
- 🪤 **Перед запуском проверить, не запущен ли уже.** У скрипта `#SingleInstance Force`:
  повторный запуск убил бы живой экземпляр и поставил новый.
- **AutoHotkey сам не ставится** — печатается `winget install AutoHotkey.AutoHotkey`.
- Состояние показывает, **из какой папки** запущен живой процесс: фикс мог стоять руками
  из другого места, и «процесс жив» рядом с «копии хаба нет» иначе читается как
  противоречие.

Вердикт про фикс встроен в «Проверку» одной строкой: мёртвый процесс при установленном
фиксе — это `✗`, потому что снаружи он выглядит как «диктовка опять теряется».

⚠️ Репозиторий публичный. `clip-as-typing.ahk` секретов не содержит, но факт публикации —
решение владельца: файл лежит в рабочем дереве, коммит не делался.

### Ещё три места, где хаб врал (найдено аудитом 25.08)

- **Занятый порт читался как «уже поднято», чей бы он ни был.** Посторонняя программа
  на `:8200` выглядела как успешно поднятый дашборд, и человек шёл искать, почему UI не
  отвечает. Теперь держатель порта сверяется по имени образа (`tasklist` / `ps`, оно не
  переводится ни на одной локали): чужой — отдельное сообщение с именем и PID, и
  честный отказ вместо «всё уже было поднято».
- **На macOS `ps -o comm=` возвращает путь Homebrew, а не голое имя.** После первого
  запуска свои же процессы выглядели как `/opt/homebrew/Cellar/node/.../bin/node`.
  Lifecycle теперь нормализует имя и требует expected script именно как Node entrypoint,
  а не где угодно в аргументах. Та же ownership-проверка стоит в start/status/stop/restart,
  дочерних сервисах и lazy provider start; перед exact-PID termination PID сверяется снова.
  Darwin argv читается через `tools/mac-process-identity.py` из KERN_PROCARGS2,
  а executable через proc_pidpath: BSD ps не сохраняет границы аргументов с пробелами.
  При невозможности прочитать identity процесс не считается своим и не получает kill.
- **Слушатели искались по слову `LISTENING`.** На части локалей Windows `netstat`
  переводит и состояния — заголовки его таблицы на этой машине уже переведены.
  Языконезависимая примета слушателя добавлена как второе условие: внешний адрес с
  портом `0` (`0.0.0.0:0`, `[::]:0`); у `ESTABLISHED` и `TIME_WAIT` там настоящий порт.
- **Порядок рестарта существовал в двух копиях**: `lifecycle.restart()` лежал мёртвым,
  а хаб собирал последовательность заново у себя. Это ровно та болезнь, из-за которой
  файл и появился. Теперь хаб зовёт общую реализацию и добавляет только текст; регресс
  падает, если своя копия вернётся.

Плюс «Остановить» теперь спрашивает подтверждение: клавиша `3` стоит рядом с `2`, а
последствие — все живые сессии агента остаются без бэкенда. У перезапуска подтверждения
нет намеренно, это частое и ожидаемое действие.

### Уборка корня (2026-08-24)

В корне было **30 файлов**, накопившихся с начала проекта. Стало **16**. Правило:
*в корне только то, что человек открывает или запускает руками, плюс то, что обязано
лежать по URL установки.* Держит правило тест `tools/check-hub.js` — он сверяет
содержимое корня с белым списком, поэтому новый файл там придётся либо обосновать,
либо положить в папку.

Переехало: `doctor.sh` и `share.sh` → `tools/` (внутри `cd ..`, они написаны от корня
репо; отчёт теперь `logs/doctor-report.txt`), `menu.js` → `internal/` (11 путей от
корня заменены на константу `ROOT`), `claude-settings.example.{json,README.md}` →
`docs/` (за ними пошли `install.sh`, `install-mac.sh` и ручка
`/__switch/api/settings/clean-template`), `omniroute-add-to-container.js` и
`test-dashboard-tg-click.js` → `tools/`, `ourtoken-signup` → `ourtoken/`.

Снято: `UPDATE.bat`, `update.sh`, `DOCTOR.bat`, `SHARE.bat` — обновление, диагностика
и «поделиться» стали пунктами меню хаба (`node hub.js update|doctor|share`); корневой
`restart-dashboard.bat` — форвардер в форвардер, лежавший в `.gitignore`.

Найдено по ходу и починено: **`autoreger.js` не существует** ни на диске, ни в git —
Devin свёрнут давно, а `package.json` объявлял его `main`, `npm start` звал его же,
кнопка «➕ Добавить аккаунт» на вкладке Devin вела на него, и `internal/build-release.js`
читал `internal/autoreger.js`, которого тоже нет. `main`/`start` переведены на `hub.js`,
кнопка и запись `devin-autoreg` сняты (вкладка Devin живая — сессии читаются, квоты
обновляются). 🪤 Корневой `config.js` при этом **не** мусор, хотя выглядит им: его
требует `internal/menu.js:48`. Проверка `require('./config')` без расширения этой
строки не видит.

Снято 24.08: `FIX.bat` / `fix.sh` (делали то же, что update, плюс рестарт — а без
рестарта обновление и не применялось) и `routing/dashboard.bat` (его
`dashboard-server.js` на `:8300` в репо нет).

ТГ-бот: `npm run tgbot` (нужен `tgbot/.env`, см. `tgbot/README.md`).

> `:20132`, `:20133` и `:20100` boot-спавнит сам `transparent-proxy.js`, поэтому хаб
> убивает их перед стартом — иначе они доживают на старом коде. `:20155`–`:20158`
> (keepalive провайдеров) при **рестарте** не трогаются: автоспавна у них нет,
> `settings.json` может смотреть ровно в один из них, а лежалых снимает сам дашборд
> (`bootSweepStaleChildren`). При **остановке** они гасятся — снять их потом будет некому.

Для точечного рестарта уже работающего дашборда есть аргумент `--preserve-boot-children`: штатные таймеры (в том числе проверка каталогов) запускаются, но boot не пересоздаёт Front Door, конвертеры и keepalive и не чистит соседние порты. Это не режим стенда `SWITCHER_NO_BOOT_CHILDREN=1`. На Windows старый дашборд для такого рестарта останавливают только по подтверждённому PID, без убийства дерева. Отдельный `POST /__switch/api/frontdoor/restart` нужен лишь при намеренной замене Front Door. Обычный запуск без аргумента не изменён.


## Свипер зомби-браузеров

> **Obsidian RAG on-demand снят 2026-08-17.** Контейнер `obsidian-rag` :8082, `rag-on.bat`/`rag-off.bat`,
> `rag-idle-stop.ps1`, задача планировщика «Autoreger RAG idle-stop» и тома Chroma удалены как
> оверинжиниринг: по 350 заметкам обычный `Grep` быстрее и точнее, а холодный старт стоил 55 с.
> Поиск по вики = `Grep` по `D:\WORMALIENAIGIGANT\wiki`. Историческое описание стека — в git-истории
> этого файла и `docs/archive/RAG-ONDEMAND-HANDOFF.md`.

| Что | Где | Поведение |
|---|---|---|
| Свипер зомби | `routing/cleanup-reg-procs.ps1` | Убивает `chrome/camoufox` с маркером `ms-playwright\|github\\profiles\|agentrouter\\sessions\|camoufox\\Cache`, если родитель мёртв или = `explorer.exe`. Живые LK-сессии — skip. ⚠️ **С 24.08 не вызывается автоматически ниоткуда.** Единственным вызывающим был `start-switcher.bat` (у `restart-dashboard.bat` его не было никогда), а он стал форвардером; в хаб свипер намеренно не вшит — убийство браузерных процессов это побочный эффект с радиусом, и включать его в каждый старт должен владелец, а не рефакторинг. Руками: `powershell -NoProfile -ExecutionPolicy Bypass -File routing\cleanup-reg-procs.ps1` |

---

## Backends (переключение ключа в settings.json)

Определены в `transparent-proxy.js` → `BACKENDS`:

- **omniroute** — `http://localhost:20128/v1`, модель `ComboWombo` (основной).
- **notion** — `http://localhost:8190` (дешёвый, архив).
- **freemodel_rotator** — `https://cc.freemodel.dev`, ключ резолвится из ротатора :20126.
- **fm_openai** — `http://localhost:20130` (freemodel-openai-proxy.js). Claude Code шлёт
  Anthropic-формат, прокси конвертит в OpenAI chat/completions на `api.freemodel.dev/v1`
  (там живут gpt-модели; `cc.freemodel.dev` — только claude). Ключ прокси читает сам из
  `fm-active-key.txt` (в settings.json пишется `dummy`). Маппинг claude-*→gpt-* правится
  в `routing/fm-openai-config.json` без рестарта (перечитывается по mtime).
- **vyce_openai** — `http://localhost:20131` (vyceai-openai-proxy.js). Claude Code шлёт
  Anthropic-формат, прокси конвертит в OpenAI chat/completions на `vyceai.com/v1`.
  Ключ прокси читает из `vyceai/keys.txt` (в settings.json пишется `dummy`).
  Маппинг claude-*→vyce-модели правится в `vyceai/config.js` без рестарта.
- **apihelper** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/fm-active-key.txt`,
  `ANTHROPIC_BASE_URL=cc.freemodel.dev`, TTL=0. Claude Code читает ключ из файла на
  каждый запрос → ключ можно менять **без перезапуска**. На этом построена авто-ротация.
- **aerolink** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/al-active-key.txt`,
  `ANTHROPIC_BASE_URL=capi.aerolink.lat/`, TTL=0. То же, что apihelper, но для пула
  Aerolink. Ключ читается на каждый запрос → смена на лету, без перезапуска.
- **evomap** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/ev-active-key.txt`,
  `ANTHROPIC_BASE_URL=api.evomap.ai/v1`, TTL=0. То же, что apihelper, но для пула
  Evomap. Ключ читается на каждый запрос → смена на лету, без перезапуска.
- **ourtoken** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/ot-active-key.txt`,
  `ANTHROPIC_BASE_URL=api.ourtoken.ai/v1`, TTL=0. То же, что apihelper, но для пула
  Ourtoken. Ключ читается на каждый запрос → смена на лету, без перезапуска.
- **conduit** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/cdt-active-key.txt`,
  `ANTHROPIC_BASE_URL=https://conduit.ozdoev.net/v1`, TTL=0. Anthropic-совместимый
  endpoint (ключи `sk-cdt-`), реги из Telegram. То же, что aerolink, но для пула Conduit.
- **svrtr** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/sr-active-key.txt`,
  `ANTHROPIC_BASE_URL=https://api.svrtr.org`, TTL=0. Anthropic-совместимый endpoint
  (ключи `sk-sr-v1-`), авторег через @svrtrbot (одна кнопка Login Start в боте).
  Файлы: `svrtr/lib/svrtr-api.js`, `svrtr/svrtr_autoreger.js`.
- **agentrouter** (прямой режим) — `ANTHROPIC_BASE_URL=http://localhost:20133` (SSE keepalive,
  форвард в agentrouter.org БЕЗ `/v1`), в `ANTHROPIC_AUTH_TOKEN` пишется заглушка `dummy`
  (не apiKeyHelper — WAF agentrouter не пускает helper-путь). Реальный ключ прокси читают
  из `~/.claude/ar-active-key.txt` на каждый запрос → смена аккаунта **бесшовна**, без новой
  сессии CC. `apiKeyHelper` удаляется,
  модель из `~/.claude/ar-active-model.txt`. Роутинг: и `claude-*`, и `gpt-*` идут в
  `:20133`, который сам переправляет gpt в конвертер `:20132`. Пул:
  `routing/agentrouter-sessions.json`.
- **gorouter** (прямой режим) — `ANTHROPIC_BASE_URL=http://localhost:20156` (SSE keepalive,
  форвард в gorouter.app), в `ANTHROPIC_AUTH_TOKEN` — `dummy`, реальный ключ keepalive берёт
  из `gorouter-active-key.txt` на каждый запрос,
  модель из `~/.claude/gorouter-active-model.txt` + `gorouter-modelmap.json`. Пул:
  `routing/gorouter-sessions.json`.
- **tabi** (прямой режим) — `ANTHROPIC_BASE_URL=http://localhost:20155` (SSE keepalive,
  форвард в tabitoken.com), в `ANTHROPIC_AUTH_TOKEN` — `dummy`, ключ из `tabi-active-key.txt`,
  модель из `~/.claude/tabi-active-model.txt` + `tabi-modelmap.json`. Пул:
  `routing/tabi-sessions.json`.
- **xpeach** (прямой режим) — `ANTHROPIC_BASE_URL=http://localhost:20157` (SSE keepalive,
  форвард в xpeach.codes), в `ANTHROPIC_AUTH_TOKEN` — `dummy`, ключ из `xpeach-active-key.txt`,
  модель из `~/.claude/xpeach-active-model.txt` + `xpeach-modelmap.json`. Пул:
  `routing/xpeach-sessions.json`. Валюта шлюза — 🍑 (курс к единице квоты как у $).
- **justwoker** (прямой режим) — `ANTHROPIC_BASE_URL=http://localhost:20158` (SSE keepalive,
  форвард в `https://api.justwoker.icu` — **корень, без `/v1`**), в `ANTHROPIC_AUTH_TOKEN` —
  `dummy`, ключ из `justwoker-active-key.txt`, модель из `~/.claude/justwoker-active-model.txt`
  + `justwoker-modelmap.json`. Пул: `routing/justwoker-sessions.json`. В каталоге шлюза
  **только opus** (`claude-opus-5`, `claude-opus-5-thinking`, `claude-opus-4-8`,
  `claude-opus-4-8-thinking`), апстрим — Amazon Kiro (`usage.kiro_credits` в ответе).
- **helpcoder** (виртуальный режим) — `apiKeyHelper` читает `~/.claude/hc-active-key.txt`,
  `ANTHROPIC_BASE_URL=https://helpcoder.cc`, TTL=0. OpenAI-совместимый New-API инстанс
  (ключи `sk-`), понимает и Anthropic-формат `/v1/messages`. Все модели `gpt-*`
  (11 шт: gpt-5 … gpt-5.4, codex). WAF нет — Cyrillic-bypass не нужен. Авторег чистым
  HTTP: `helpcoder/helpcoder_autoreg.js` (новый акк = $200 виртуальных кредитов).
  Аккаунты: `helpcoder/accounts/<dir>/`. Файлы: `helpcoder/lib/helpcoder-api.js`,
  `helpcoder/lib/helpcoder-manager.js`.

**⚠ Формат apiKeyHelper — только node-вариант** (`keyHelperCmd()` в transparent-proxy.js):
`node -e "...readFileSync(os.homedir()+'/.claude/<xx>-active-key.txt'...).trim()"`.
НЕ `cat ~/...`: CC запускает helper через системный шелл, где cat может отсутствовать
в PATH (дефолтная установка Git for Windows), `~` не резолвится без HOME, кириллица в
имени юзера ломает путь. Симптом — бесконечные ретраи по таймауту (НЕ auth-ошибка):
cat без файла виснет на stdin. Выяснено на чистой установке 2026-07-19.

Режим определяется по `settings.json` (`currentTarget`): apiKeyHelper с `fm-active-key.txt`
→ `apihelper`; с `al-active-key.txt` → `aerolink`; с `ev-active-key.txt` → `evomap`; с `ot-active-key.txt` → `ourtoken`; с `cdt-active-key.txt` → `conduit`; с `hc-active-key.txt` → `helpcoder`;
прямой ключ → backend по URL (base agentrouter.org → `agentrouter`).
**В режиме front-door** (см. ниже) base URL всегда `:20100`, и источник правды —
`~/.claude/active-backend.json`; правила выше остаются фолбэком для прямого режима.

### API Gateway - dual protocol, dashboard publication and client sync (09-11.11.2026)

ABUSE HUB exposes one public loopback authority for three clients:

- Claude Code keeps native Anthropic Messages at `http://127.0.0.1:20100`;
- OpenCode and Hermes use OpenAI Chat Completions at `http://127.0.0.1:20100/openai/v1`;
- canonical wire IDs are exact `provider/model`, split only at the first slash.

Canonical publication state:

- tracked `routing/api-gateway.default.json` is a small seed;
- owner-local `routing/api-gateway.json` is ignored and created only on first read;
- `routing/lib/api-gateway.js` validates providers against raw `backends.json.providers`, never aliases;
- publication affects `/models` and pickers only. Hidden canonical IDs remain callable;
- manifest plus Claude `modelPicker` save is one optimistic recoverable transaction with shared lock, source hashes, adjacent byte-exact backups, fsynced stages and a content-free journal;
- git update, archive update and rescue use the same lock.

OpenAI path:

- `GET /openai/v1/models` is served directly from the manifest and does not depend on Bifrost;
- Published model rows expose `context_length` from `contextTokens` and `max_output_tokens` from `outputTokens`. Hermes can discover the gateway's exact per-model bounds instead of falling back to its family catalog; these are metadata, not a new request-token enforcement layer. `check-api-gateway-hermes-metadata.js` runs the real Front Door on a dynamic port; `HERMES_METADATA_PYTHON` optionally exercises an installed Hermes resolver/compressor with an isolated home, stale cache and changed manifest. Existing runtime objects may keep their already-resolved window until re-resolution;
- `POST /openai/v1/chat/completions` delegates protocol conversion to checksum-pinned Bifrost v2.5.0 on `127.0.0.1:20135`;
- front-door authenticates each Bifrost callback with a one-use 256-bit capability bound to the exact canonical model;
- `x-route-final` plus `x-route-exact` suppress every tier/catalog/model/provider substitution, hedge and extra generation while same-provider key/account rotation remains allowed;
- every public JSON/SSE object restores the immutable canonical ID; truncated streams never receive synthetic success;
- the outer leg creates no usage row. The internal Messages leg creates the single usage row;
- Custom converters publish zero initial input for strict or authenticated exact streams: pinned Bifrost otherwise retains the preliminary estimate instead of final input. Final `message_delta` carries the provider-normalized input/output/cache buckets; non-exact legacy start estimates are unchanged. Regression: `node tools/check-bifrost-converter-usage.js` uses the real converter, usage tap and pinned binary on dynamic localhost ports;
- Windows cancellation is correlated through the callback registry and destroys the paid backend socket even when Bifrost does not propagate disconnects itself.

FX GLM source repair (22.11.2026; production activation is separate): physical 504/524 and proven Front Door transport timeouts retain `504 upstream_timeout`. After native keepalive precommit, only an authenticated exact hop emits the generated safe timeout envelope plus a physical-status trailer; the callback validates both before model output and never forwards the trailer to Bifrost or the public client. Vendor prose/status echoes/forged fields cannot manufacture that diagnosis. Ordinary400/content-policy403 and cancellation stay distinct; truncated tool output remains fail-closed.

Only the `fxqidian/glm-5.3-flash` converter-facing native SSE neutralizes provisional start input/cache counters so pinned Bifrost consumes final provider usage. The native client leg, final delta, request prompt/tools/thinking and other model IDs are unchanged. `tools/check-fxqidian-gateway-errors.js` exercises real pinned errors, final usage/cache/reasoning and cancellation; `tools/check-keepalive-timeout-identity.js` verifies the authenticated precommit seam. Source acceptance does not fix origin latency or prove running-PID loading. Canonical details and remaining activation: Obsidian's ABUSE HUB API Gateway page.

Local trust and lifecycle:

- Bifrost artifacts and local catalogs are hash-pinned for Windows, Linux and Darwin amd64/arm64;
- sidecar lifecycle verifies executable path/hash, generated config, command line, version and health, uses an allowlisted environment and exact-PID cleanup;
- local front-door, keepalive and protocol-adapter hops use role-separated HMAC tokens from a 32-byte secret under the user secrets directory. Tests always override this into temp state;
- generic Custom keepalive/adapter topologies persist exact PID and process identity. Stop, boot sweep and manual cleanup recheck ownership immediately before exact-PID termination and fail closed on stale port reuse;
- direct browser/localhost callers cannot forge exact privileges or spend an owner key through a converter.

Dashboard and clients:

- `routing/lib/api-gateway-dashboard.js` joins published manifest rows with shared candidate, passive traffic and probe evidence. Publication and health remain independent;
- `routing/vendor/api-gateway-tab.js` and `.css` render published rows globally first, candidates, independent evidence badges, sidecar/client cards, redacted OpenCode Preview/Sync and Hermes instructions;
- `routing/lib/api-gateway-opencode.js` updates only `provider.abuse-hub` across three injected target configs through a recoverable all-or-nothing transaction. It preserves `model`, `small_model`, agents, MCP, permissions, commands, secrets and other providers;
- Provider Models use a shared sibling `В API Gateway` switch (`modelPublicationChip`, `routing/vendor/model-publication.js/.css`). The strict `/__switch/api/api-gateway/publication` route reuses the existing manifest/Claude picker writer, preserves existing metadata, verifies the exact committed revision and automatically runs OpenCode Sync with three-target readback. Write conflicts, uncertain readback and committed-publication/failed-Sync are distinct. The switch never selects a model or activates a provider. Gateway metadata drafts keep their original revision across publication refresh; no second allowlist is introduced;
- `routing/lib/api-gateway-hermes.js` detects installation without creating a root. Current Hermes uses its loopback API to upsert only endpoint `abuse-hub`, requires one currently published model, keeps `make_default:false`, and never edits offline YAML;
- macOS uses XDG OpenCode paths and platform-specific Hermes instructions. Darwin amd64/arm64 artifacts have structural acceptance; live Mac execution was not claimed on the Windows host.

Automated acceptance uses temp homes/configs, dynamic loopback ports and owned child PIDs. It includes real pinned Bifrost and real isolated OpenCode 1.19.4 text plus read-only tool-result loop. Tests do not read or mutate the real Claude/OpenCode/Hermes configs. Production activation/restart and explicit real client Sync are separate owner-controlled actions.

Focused checks include `check-api-gateway-manifest.js`, `check-api-gateway-frontdoor.js`, `check-bifrost-stack.js`, `check-api-gateway-sync.js`, `check-api-gateway-candidates.js`, `check-api-gateway-dashboard.js`, `check-api-gateway-opencode.js`, `check-api-gateway-hermes.js`, `check-api-gateway-integration.js`, `check-api-gateway-ui-browser.js` and `check-api-gateway-opencode-real.js`.

Model publication/default policy (23.11.2026): common keepalive `maxHedges=0`,
unchanged attempts3/precommit10000; CFG_VERSION8 retains explicit saved overrides.
Provider placeholders/recommendations agree with runtime defaults. New publication
defaults are context1000000/output32000/opus behavior; exact IDs split once and
existing published metadata remain intact. Hide only removes the exact allowlist
entry and never changes current model/session. Tests include
`check-keepalive-defaults.js`, `check-api-gateway-publication.js`,
`check-model-publication-surface.js`, `check-model-publication-ui.js` and
`check-model-publication-http-ui.js`. The latter exercises real HTTP and isolated
Claude/native+legacy OpenCode file targets, on/off/F5, metadata drafts and409.
The scoped `.hermes/environment.json` runs real build/tests and a bounded
disposable preview HTTP readiness check; it neither starts production nor replaces
repository-wide check-hub/check-deps gates. Canon: Obsidian's
`ABUSE HUB - Model publication - Surface Canon`. Source/UI acceptance is not live
deployment, which still requires a separate approved reload.

Automatic additions are opt-in per provider, not a hardcoded Premier exception. A fresh installation enables none. Each Models panel with a canonical catalog uses the same server-backed preference (`POST /__switch/api/api-gateway/auto-add`); its revision is independent of the publication manifest. The owner's local selection enables Premier and AgentRouter, not Talos. Turning the switch off stops importing new IDs without removing existing publications. A model explicitly switched off remains excluded (`autoPublishOff` in the manifest) even across later provider toggles. A fresh text-model listing can introduce or restore a model; only a complete scoped catalog can hide a missing ID, and failure is not absence. Catalog updates do not change active selections, send inference requests or alter direct routing. The managed Claude picker, OpenCode and Front Door discovery use the same view. `node tools/check-premier-model-publication-ui.js` exercises the actual preference, first discovery, failure, disappearance and return against disposable clients.

Only Premier, Talos and AgentRouter have a background catalog reader. A publication or an enabled preference makes that provider eligible for a check. The other providers consume fresh results when their Models panels read them; a single account's omission is not evidence of a provider-wide removal. FreeModel's two canonical routes have independent preferences. `tools/check-picker-auto-add-ui.js` covers the controls across the model tabs; `tools/check-picker-catalog-registry.js` covers catalog evidence and scope.

Every provider Models panel keeps the main list for models the catalog actually returned. Missing and unverified publications move into two separate initially collapsed disclosures: “Сейчас недоступны (N)” for a completed check that did not list the model, and “Доступность не проверена (N)” for a partial or failed check. They are never mixed, because an inconclusive check is not proof of removal. `fold()` serves tabs that call `renderModelList`; `foldDom()` moves the already-rendered `missing` chips of tabs that build their own markup, and runs from `paint()`/`enhance()` so no tab needs to opt in. Copying the exact ID and switching the publication off stay available; applying an absent model is blocked. A model that returns to the catalog moves back to the main list, an emptied group hides itself, and repeated passes are idempotent. Unverified availability (`unknown`, failed or partial catalog) is never grouped as missing, because it is not evidence of absence. This is a dashboard view, not a client picker setting.

The publication helper assets use versioned dashboard URLs and revalidate, so pre-existing immutable copies cannot block model rendering. For native Premier requests only, Front Door removes a managed `[1m]` picker decoration before forwarding, with literal published IDs taking precedence. The public response keeps the exact client selection. No tier map or alternate model is involved.

Provider advanced UI (23.11.2026): UncensoredLabs/Xingchi/FreeGG/Fxqidian retain
the full Models catalog/select/copy/publication. The existing tier compatibility
selects/save now live in a default-closed details block below Models. Prefix-local
drafts retain unsaved and out-of-catalog targets through refresh; successful
HTTP saves acknowledge only submitted values, and F5 reads the saved map with
details closed. This does not change runtime mappings, Bifrost or main selection;
AgentRouter is the regression baseline and a6api is owned separately.
Checks: `check-provider-advanced-ui.js`8 provider/viewport cases1440/393 plus2 AR
regressions,190 assertions; prefix checks cover concurrent saves and HTTP failures.
Catalog/save fixtures are intercepted; real publication HTTP/readback remains
`check-model-publication-http-ui.js`. These are source checks, not live inference.

Xingchi daily Claim uses the existing per-account Chromium panel profile, not
the inference key. `xingchi-panel-session.js` reads panel-origin localStorage
through Chromium and saves the rotated pair to the same profile after a provider
refresh. Same-profile operations are serialized. `xingchi-checkin.js` retries
only the status GET after a 401; it does not retry a Claim POST. An open account
browser may hold the profile; close it before retrying. The runner's schedule
remains opt-in (`Asia/Shanghai`).

Tabs Manager now partitions navigation into Visible/Hidden drag columns. Moving
across columns changes sidebar visibility; moving inside Visible changes its
order. The v1 localStorage key/schema/default whitelist, unknown saved IDs and
separate Whoami/Memory `shown` sections remain intact. Successful drops commit;
no-op/cancelled moves do not persist. SortableJS and native mouse/touch fallback
support keyboard moves, empty targets, Escape and edge scrolling. The modal owns
a temporary mobile viewport only while open and restores legacy scale on close
and pagehide, so this does not restyle a6api or other tabs. No provider activation
or lifecycle is added. Canon: Obsidian's `ABUSE HUB - Tab visibility - Surface Canon`;
checks: `check-tabs-manager-state.js` and `check-tabs-manager-ui.js`.

Repository gate closure (24.11.2026): `check-hub`122PASS/0FAIL and `check-deps`
PASS. The dictation check normalizes only its extracted CRLF text;7focused
behavior/mutation cases retain the real one-clear/arrow repaint invariant.
The Windows utility checker follows every reference to the private snapshot
factory's existing Win32-only callsite;21platform cases include Darwin/Linux
without Windows utilities and one lazy Windows snapshot per status scope.
Neither `hub.js` nor lifecycle runtime behavior changed for these checker fixes.
Thirteen root artifacts were preserved: tracked historical scripts/handoff in
`_sandbox/archived-root-probes`, local ignored data in
`backups/root-cleanup-20261124-005056`. `install-mac.sh` has Git mode100755 with
the original blob. Exact missing code dependencies were registered without
committing, pushing, owner-config staging or changing a6api.
The full saved isolated verification recipe was rerun successfully:8phases,
171Node tests, real publication HTTP+readback, UI/Gateway/frontdoor and HTTP200
readiness. Owned disposable listeners exited; production was not restarted.
Fresh provider190assertions and tab114scenarios PASS. This does not constitute
owner visual approval, live provider inference, every test in the repository,
or Mac production acceptance. Exact receipt:
`C:/Users/WormAlien/AppData/Local/hermes/cache/scratch/hub-finish-20261124-005056/acceptance-final.json`.


### Front-door `:20100` — переключение провайдера без рестарта Claude Code

**Проблема.** `env` из `settings.json` Claude Code читает ОДИН раз, на старте процесса.
Пока свич менял `ANTHROPIC_BASE_URL`, каждое переключение провайдера требовало новой
сессии CC. С Orca, где одновременно живёт несколько pty с `claude`, это неприемлемо
(перезапускать все терминалы), а Claude Code Desktop вообще не читает `settings.json` —
он берёт gateway из Third-Party Inference, и вбивать туда меняющийся адрес бессмысленно.

**Решение.** `ANTHROPIC_BASE_URL` фиксируется на `http://127.0.0.1:20100`, а выбор бэкенда
переезжает в `~/.claude/active-backend.json`:

```json
{ "backend": "gorouter", "upstream": "http://127.0.0.1:20156",
  "keyFile": null, "modelmap": null, "updatedAt": 1755000000000 }
```

| Поле | Смысл |
|---|---|
| `upstream` | ровно тот адрес, который обработчик активации выставил бы в `settings.json` |
| `keyFile` | `null` для локальных апстримов (ключ ставит keepalive/конвертер), имя файла в `~/.claude/` для удалённых шлюзов |
| `modelmap` | `<префикс>-modelmap.json` по префиксу key-файла (`cdt-` → `cdt-modelmap.json`); файла может не быть |

**Чокпоинт один — `writeSettings()`** (`applyFrontdoor()` рядом с ним). 15+ обработчиков
активации **не правились**: они по-прежнему пишут свой base URL / `apiKeyHelper`, а чокпоинт
выводит из объекта бэкенд (`backendFromSettingsObj`), записывает состояние и подменяет
`env` на `:20100` + `AUTH_TOKEN=dummy`, снося `apiKeyHelper`/`ANTHROPIC_API_KEY`.
Правила, которые из этого следуют:

- запись, где base URL уже `:20100` (модель, тоггл, пресет, второй `writeSettings` подряд),
  состояние **не трогает** — иначе второй проход затирал бы активный бэкенд;
- официальный Claude (OAuth, пустой base URL) не front-door'ится вообще;
- ключ, записанный литералом (единственный такой путь — `freemodel_rotator`), переезжает в
  `~/.claude/fd-active-key.txt`: прокси читает ключи только из файлов, секретам в состоянии не место.

**Тумблер** — вкладка «Настройки» (`routing/frontdoor.json`, `{enabled, port}`, читается по
mtime). **В репо лежит `enabled:true` — это дефолтный режим:** после `git clone` + запуска
дашборда у любого пользователя один и тот же адрес `http://127.0.0.1:20100`, который он один
раз вбивает во все клиенты (терминал, Warp, Orca, Claude Code Desktop → Third-Party Inference,
ssh-туннель со второй машины) и больше не трогает. Реальный ключ во внешний клиент не нужен:
`AUTH_TOKEN=dummy`, ключ подставляет front-door. Адрес прописывается при первой активации
провайдера; выключать тумблер имеет смысл только для отладки прямого пути (откат — выключить
и кликнуть по ключу, либо восстановить бэкап `settings.json`).

**Плата за дефолт-ON:** пока режим включён, `:8200` должен быть запущен — front-door
boot-спавнится дашбордом, и без дашборда у CC нет бэкенда вообще. Для локальных бэкендов
(`ar/go/tb/xp` через keepalive) это было верно и раньше; новое — что теперь и helper-шлюзы
(conduit, svrtr, freemodel) тоже зависят от живого дашборда. Пока состояния нет, front-door
отвечает не молчанием, а `503` с текстом «открой дашборд :8200 и выбери провайдера».

**Грабли, уже закрытые:**

- у половины шлюзов base URL кончается на `/v1` (`api.evomap.ai/v1`, `api.ourtoken.ai/v1`,
  `conduit.ozdoev.net/v1`, `localhost:20128/v1`), а CC шлёт `/v1/messages` → наивная склейка
  даёт `/v1/v1/messages` и `404 Invalid URL`. Front-door дубль **схлопывает** (замерено на
  живых ourtoken/evomap 2026-08-20: одинарный `/v1` — единственная форма, на которую они отвечают);
- `wired.effectivePort` в Health — порт апстрима активного бэкенда, а не `:20100`. Без этого
  упавший keepalive активного провайдера числился бы мирным «не запущен» (см. `isIdle`);
- front-door — **единая точка отказа**: лёг `:20100` → лёг Claude Code целиком. Поэтому
  boot-спавн (`transparent-proxy.js`) + кнопка «🔄 перезапустить» в Health, а порт внесён в
  защищённые (`POST /api/health/kill` его не убьёт);
- **окна-запускалки больше не копятся** (21.08). `launchBatFile()` открывал бат через
  `cmd.exe /k`, а `restart-dashboard.bat` при нехватке прав поднимает элевированную копию и
  делает `exit /b` — тот завершает **скрипт, но не консоль**. С `/k` она оставалась жить в
  промпте: одно мёртвое окно на каждый клик «перезапустить», и они накапливались десятками
  (сама элевированная копия закрывалась нормально — её `choice`/`exit 0` в конце работают).
  Лечится с двух сторон: `/k` → `/c` в `internal/dashboard-api.js` и `exit /b` → `exit` в
  ветке элевации бата. Проверено сравнением трёх запусков: висит ровно комбинация
  `/k` + `exit /b`, оба новых варианта закрываются. Держать окно открытым — дело самого
  бата (`choice` + `pause` в конце), а не ключа запуска;
- **рестарт дашборда = рестарт всего стека** (21.08). Раньше на boot всё поднималось «мягко»:
  живой порт читался как «уже работает», и дети ПРОШЛОГО запуска доживали на **старом коде** —
  `restart-dashboard.bat` их даже не гасит (`:20155`–`:20158` в его KILLPORT нет
  намеренно). Снаружи это «нажимаю перезагрузить, а перезагружается не всё, потом добиваю
  руками»: обновление приезжало в `:8200`, а keepalive провайдера оставался прежним — именно так
  график времени ответа не появлялся на GoRouter, хотя запросы шли. Теперь на boot:
  `arProxySpawn({force})` пересоздаёт конвертер `:20132`, `keepaliveBring(force)` — `:20133` и
  keepalive **активного** бэкенда, `bootRecreateActiveCustomProxy()` — конвертер активного
  Custom-провайдера (строго на том же порту: `customSpawnProxy` при занятом порте уехал бы на
  другой, а на старый смотрят `settings.json`/`active-backend.json`), `bootSweepStaleChildren()`
  **снимает** keepalive неактивных провайдеров и осиротевшие custom-конвертеры. Обратно их
  поднимает активация — лежащий порт неактивного провайдера это покой, не поломка. Логика в
  Node, а не в bat: так «весь стек» перезапускается и из `START.bat`, и на mac;
- boot-спавн поднимает **и keepalive активного бэкенда** (`bootSpawnActiveBackend()`, порт из
  `active-backend.json`, а с выключенным тумблером — из `ANTHROPIC_BASE_URL`). Раньше на старте
  поднимался только agentrouter `:20133`, поэтому после рестарта дашборда активный
  gorouter/tabi/xpeach оставался мёртвым портом: front-door жив, состояние читается, а каждый
  запрос CC — `502` (поймано 2026-08-20 на `:20156`). Карта порт→спавн одна на boot и на кнопку
  в Health (`keepaliveInstances()`), чтобы новый keepalive не забыли ни там, ни там;
- **живость keepalive проверяется по HTTP, а не по bind** (`keepaliveBring()` — единственная
  дверь для всех путей: активация провайдера, boot, кнопка в Health). Спавны `xxKeepaliveSpawn()`
  поднимают процесс только на свободном порту и возвращают `ok` сразу после `spawn()`. По
  отдельности это разумно, вместе давало дыру в два шага: **занятый порт читался как «уже
  работает»** (`already: true`), даже если его держал зомби, а **ребёнок, умерший на старте, — как
  успех** (в логе бодрый pid, порт пустой). Поймано 2026-08-21 у второго пользователя: после
  обновления и добавления аккаунта GoRouter `:20156` не отвечал, активация и рестарт дашборда
  считали, что подняли, помогала только кнопка «перезапустить» в Health — единственный путь,
  который СНАЧАЛА убивал держателя порта. Теперь `keepaliveBring()` спрашивает `/status` (три
  попытки — живого-но-медленного прокси убивать нельзя, это обрыв всех сессий CC), снимает зомби
  с занятого порта и **ждёт живого `/status`** после спавна; активация возвращает результат в
  поле `keepalive` ответа, а панель мульти-запроса при мёртвом порту поднимает его сама и применяет
  конфиг заново (раньше цифры молча уходили в никуда). Смерть detached-ребёнка со
  `stdio: 'ignore'` больше не бесследна — `watchChildExit()` пишет код выхода в лог;
- boot-подъём keepalive выключается `SWITCHER_NO_BOOT_KEEPALIVE=1`. Нужен песочницам: порты
  keepalive захардкожены, своих у песочницы нет, а `keepaliveBring()` умеет убивать не
  отвечающего держателя порта — то есть боевой keepalive владельца;
- локальный апстрим front-door бьёт **строго в `127.0.0.1`**, не в `localhost`. На Windows
  `localhost` резолвится в `::1` первым, и connect в пустой IPv6-loopback отдаёт **`EACCES`**, а не
  `ECONNREFUSED` (замерено 2026-08-20 на `:20156`). Пока прокси жив, happy-eyeballs это прячет;
  стоит ему упасть — и падение выглядит как проблема прав, а подсказка «прокси не слушает» мимо.
  Поэтому же подсказка висит на наборе кодов (`UPSTREAM_DOWN`), а не на одном `ECONNREFUSED`.

**Регресс-тесты:** `node routing/frontdoor-proxy.js selftest` (логика прокси),
`node tools/check-keepalive-bring.js` (подъём keepalive: живой не трогаем, медленный не убиваем,
зомби снимаем, мёртвый ребёнок = честный провал, `force` перезапускает даже живого, карта
порт→спавн знает все пять инстансов) и `node tools/check-frontdoor.js` — поднимает
изолированную копию дашборда (свой `USERPROFILE`, свой порт, свой `frontdoor.json`) и
проверяет чокпоинт на всех формах записи: helper-режим, локальный апстрим keepalive
(в том числе `:20158`), литеральный ключ, официальный Claude, повторная запись,
выключенный тумблер.

### Запушенный код не должен требовать файлов вне репо

`node tools/check-deps-tracked.js` (он же `npm run check-deps`) обходит все отслеживаемые
`.js`, вытаскивает локальные `require('./x')` и пути `.js` внутри `spawn`/`fork`/`execFile`
и валится, если файл **на диске есть, а в git и в `.gitignore` его нет**. Все три условия
существенны: `config.js` и `notion/config.js` вне репо намеренно (секреты, рядом `.example`,
их создаёт установщик) — их скрипт перечисляет отдельной строкой и не считает провалом.
Провал — это забытый файл, про который никто не решал.

Зачем: 2026-08-21 `transparent-proxy.js` и `keepalive-proxy.js` уехали в master с
`require('./latency-store.js')`, а модуль остался untracked. У автора зелено — файл на
диске; у второго пользователя `UPDATE.bat` + рестарт = `MODULE_NOT_FOUND` на старте `:8200`,
то есть мёртвый дашборд. `git status` такое не подсвечивает: untracked-зависимость выглядит
как личный мусор.

Автоматом — хук `.githooks/pre-push`. Хуки git не клонируются, поэтому в каждой копии репо
его нужно включить один раз:

```
git config core.hooksPath .githooks
```

Разовый обход — `git push --no-verify`.

> ⚠️ Версию Claude Code фиксировать НЕ надо. Пин `2.1.153` + `DISABLE_AUTOUPDATER=1`/
> `autoUpdates:false` был основан на неверном выводе «новее ломает `apiKeyHelper`» —
> ротация ключей на лету работает на всех версиях. Из установщика и шаблона убраны.
> Для `apiKeyHelper`-режимов важно только `CLAUDE_CODE_API_KEY_HELPER_TTL_MS=0`
> (иначе CC кэширует ключ и смена на вкладке не подхватывается).

### Окно контекста: инвариант `[1m]` (иначе 200k)

**Инвариант:** после любой операции дашборда `settings.model` — непустая строка, и если
она `claude-(opus|sonnet)-*`, в ней есть `[1m]`. Без суффикса Claude Code считает окно
200k и режет историю втрое раньше; `[1m]` — метка CC, не API-модель, прокси её срезают
перед форвардом (`keepalive-proxy.js`), поэтому шлюзу она не мешает.

**Чокпоинт — `writeSettings()`** (`transparent-proxy.js`). Все записи `settings.json` идут
через него, и он же нормализует `model` и `env.ANTHROPIC_MODEL` через `normalizeCcModel()`.
Отдельные хендлеры суффикс больше не дотягивают — это была причина бессмертного симптома:
записей в файл было 24, а суффикс добавляли 4 места, каждый агент чинил свой путь.
Единственная разрешённая прямая запись — восстановление сырого текста из бэкапа
(`fs.writeFileSync(SETTINGS_FILE, raw, 'utf8')`, там строка, а не объект).

**`delete settings.model` = переход на дефолт Claude Code, то есть на 200k.** Поэтому
активация ключа модель больше не сбрасывает там, где есть свой источник правды:

| Провайдер | Источник модели при активации |
|---|---|
| agentrouter / gorouter / tabi / xpeach / justwoker / conduit | `<p>-active-model.txt` → в `settings.model` (суффикс дотянет `writeSettings`) |
| freemodel | своя модель, иначе явный дефолт `claude-opus-5[1m]` |

Остальные (aerolink, evomap, ourtoken, custom, svrtr, helpcoder, vyceai, omniroute) шлют
запросы через виртуальную модель шлюза (`ComboWombo` у OmniRoute) либо держат в каталоге
только `gpt-*` — им `delete` корректен, и **Claude Code считает окно по своему дефолту**
(реальное окно шлюза при этом может быть больше — см. ниже). Пинить модель вслепую нельзя:
сначала смотреть каталог шлюза, иначе глобальный пин положит запросы. У agentrouter
на 2026-08-18 в каталоге три модели — `claude-opus-4-8`, `claude-opus-5` (обе
`supported_endpoint_types: [anthropic, openai]`) и `gpt-5.6-sol` (только `openai`, поэтому
идёт через конвертер `:20132`).

**У GPT 5.6 `[1m]` живёт только на клиентской стороне.** `normalizeCcModel()` добавляет
суффикс к `gpt-5.6-{sol,luna,terra}`, чтобы Claude Code считал окно 1M; перед форвардом
`keepalive-proxy.js:upstreamModelFor()` снимает его с GPT-цели. Живой каталог JustWoker
11.09.2026 подтвердил только три голых id, а `gpt-5.6-sol[1m]` шлюз отвергает так же, как
несуществующую модель. Для claude-цели тот же helper переносит `[1m]` от клиентской модели.
Граница закреплена регрессом `tools/check-upstream-model.js`; исключение — Cun, где
front-door отдельно сохраняет суффикс по `preserveGpt56Suffix`.

Настоящее окно смотреть не у шлюза (ни `/v1/models`, ни `/api/pricing` длину контекста не
содержат), а в каталоге провайдера. `gpt-5.6-sol` — это публичная **OpenAI GPT-5.6 Sol:
контекст 1 050 000, выход 128k** (каталог OpenRouter `/api/v1/models`, 2026-08-18; всё
семейство 5.6 — Luna/Terra/Sol ±`-pro` — одинаково 1.05M/128k, а gpt-5.1/5.2/5.3-codex —
400k). То есть окно там **больше**, чем у claude-opus-5, а CC про модель не знает и режет
историю по своему дефолту.

Рычаг: **`CLAUDE_CODE_MAX_CONTEXT_TOKENS`** в `settings.json` → `env`. Его выставляет тот же
`writeSettings()`, что нормализует суффикс — по таблице `routing/model-windows.json`
(`модель → окно`, 59 записей, залита из каталога OpenRouter `/api/v1/models`, перечитывается
по mtime). Логика в `ccContextTokensFor()`:

- модель есть в таблице (`gpt-5.6-sol` → `1050000`) → ключ пишется, CC считает по нему, и
  знаменатель `⧉ N/M` в статуслайне становится правдой **сам**, без правок скрипта;
- модель `claude-*` → ключ **снимается**. Это обязательно: залипшие `1050000` на
  `claude-opus-5` (у которого реально 1M) — это переполнение контекста на апстриме;
- модели нет в таблице → ключ не пишется. Врать наугад хуже, чем молчать: CC хотя бы
  компактит консервативно.

Статуслайн при этом не трогаем принципиально. Врать в баре поверх чужой веры здесь уже
пробовали таблицей `real_max` — получалось «16% при реальной занятости 90%», потому что
автокомпакт CC идёт по своему числу, а не по нарисованному. Поэтому правится источник.

⚠️ Семантика `CLAUDE_CODE_MAX_CONTEXT_TOKENS` взята из имени и окружения в бинаре CC (переменная
лежит в кластере компакта, рядом с `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`,
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `DISABLE_AUTO_COMPACT`) — документации на неё нет. Финальная
проверка: перезапустить CC на gpt-модели и посмотреть знаменатель `⧉ N/M`.

**Регресс-тест:** `node tools/check-1m.js` — падает, если в живом `settings.json` модель без
суффикса, если кто-то пишет `settings.json` напрямую, если из `writeSettings()` убрали
нормализацию, или если `normalizeCcModel()` перестал держать таблицу кейсов.

**Проверять руками — не по транскрипту** (`message.model` там всегда без суффикса, прокси
режут): реальное окно последней сессии видно в `~/.claude.json` →
`projects["<cwd>"].lastModelUsage` (ключ либо `claude-opus-5[1m]`, либо `claude-opus-5`),
и в статуслайне (`model.id` от самого Claude Code). Подробный разбор — `docs/archive/HANDOFF-model-1m.md`.

---

## a6api: аккаунт, ключ и публикации моделей

Один платный аккаунт, несколько ключей из кабинета и один выбранный активный ключ.
Вкладка `a6api` показывает общий баланс, подготовленный ключ и открытый каталог моделей
с поиском и shared publication switches. Текущая модель выбирается в Claude Code,
Hermes или OpenCode, не в этой вкладке. Управление продавцами и создание ключей остаются
в кабинете a6api. Optional native default/activation сохранены в закрытой по умолчанию
«Совместимости Claude Code»; Opus/Sonnet/Haiku редактируются только в Routes.

На свежей установке вкладка сама показывает ручное подключение аккаунта: системный токен
кабинета и числовой user ID, без автоматизации браузера. Ссылка регистрации и входа ведёт
через реферал владельца `https://a6api.vip/?auth=register&aff=9eKT`. Данные проверяются через
`/api/user/self` до локальной durable-записи; модельный `sk-...` в эту форму не подходит.

- Публичные адреса после миграции 29.10.2026: сайт `https://a6api.vip`, API
  `https://api.a6api.vip`, OpenAI base URL `https://api.a6api.vip/v1`. Старые домены
  `a6api.com` и `api.a6api.com` в коде дашборда не используются; это сторожит
  `check-a6api-gateway`.
- `routing/lib/a6api-api.js`: клиент кабинета; используются чтение аккаунта/ключей/каталога
  и раскрытие выбранного ключа сервером. Прежние методы исследования продавцов не
  подключены к HTTP вкладки.
- `routing/lib/a6api-gateway.js`: локальная подготовка ключа, проверка разрешённых моделей,
  интеграция со штатными `writeSettings`, `writeTierMap`, `writeBackendsRegistry`.
- `validatePublication` проверяет prepared selected key, status/expiry/quota и permitted
  exact text model перед включением через общий API Gateway. Native tier/default maps
  не prerequisite публикации. Выключение не требует рабочего ключа/каталога; смена ключа
  не очищает manifest. Advanced edit существующей published metadata также не trapped
  credential проверкой. Безопасные a6api ошибки отличаются от manifest409.
- `routing/vendor/a6api-tab.js/.css`: один primary каталог из permitted моделей и уже
  опубликованных exact ID; metadata читается из shared manifest. Недоступная публикация
  остаётся видимой с причиной и removal switch. Search/copy не выбирают модель. Native
  default-only save проверяет неизменность всего Routes map и provider tiers/gpt.
- `a6ReadMap` возвращает complete map для readback, включая future JSON fields.
  `a6WriteMap` durable-сохраняет default-only native patch без общего tier mirror;
  untouched Routes bytes и разошедшиеся старые тиры остаются как были. Правка тира
  в Routes/full-tier patch сохраняет штатное зеркало. Общий writer других providers
  не менялся; nested map readback сравнивается по JSON value, не object identity.
- `routing/lib/a6api-routes.js`: GET `/__switch/api/a6api/state` и `/models?tokenId=...`;
  POST `/connect`, `/key`, `/modelmap`, `/activate`. `/connect` принимает только системный
  токен кабинета + user ID, проверяет их до записи; все записи только loopback + Origin/JSON guard.
  Старые `/route`, `/enable-model`, `/reveal`, `/reviews` и `/logs` удалены из HTTP-интерфейса.
- `a6api-modelmap.json` и `a6api-routes-modelmap.json`: активный и префиксный пути.
  Opus/Sonnet/Haiku зеркалируются штатным механизмом; default у каждого пути свой.
- `/model a6api[1m]` использует общий Front Door, зарегистрированные префиксы и каталоги
  вкладки «Маршруты». Полный ключ не передаётся в URL каталога или settings.json.
- Субагенты темы идут тирами a6api. Активация снимает глобальные
  `CLAUDE_CODE_SUBAGENT_MODEL`/`_FORCE`: чужой шлюз, форсом посаженный на всех агентов,
  обходил бы эти тиры. Кросс-провайдерные субагенты - virtual `multi` в «Маршрутах».
- Путь: Front Door -> keepalive **20191** -> `custom-openai-proxy.js` **20192** -> a6api.
  Конвертер использует opt-in `strictToolsVision:true`: reasoning, двухходовые tools,
  изображения из user/tool_result, проверенное завершение SSE. Старые инстансы без флага
  сохраняют прежнее поведение. `count_tokens` остаётся локальной оценкой.
- `PAID_SINGLE_KEY=1`: одна upstream-попытка, без хеджей, авторотации, автофолбэка модели
  и отдельного vision-моста. Опустевший баланс не лечится перебором ключей одного аккаунта.
- Секреты новой установки: `~/.secrets/a6api-config.json` (`userId`, `panelToken`),
  `a6api-gateway.json` (выбранный ID и хеш), `a6api-active-key.txt`. Старый формат
  `a6api.token` + `a6api-config.json` только с `userId` продолжает читаться. Runtime-конфиги
  и логи тоже в `.secrets`.
- Подъём ленивый, существующие порты проверяются по HTTP. Зарегистрирован в lifecycle,
  Health и fallback `keepalive-restart.ps1 -Port 20191`; чужой слушатель не убивается
  собственной процедурой a6api. Настройки/чтение UI сами не запускают шлюз.
- Регрессы: `check-a6api`, `check-a6api-gateway`, `check-a6api-routes`,
  `check-a6api-integration`, `check-a6api-converter`, `check-a6api-stack`,
  `check-a6api-tab`, `check-a6api-ui-browser` в `tools/`.
- Новая source-приёмка: `check-a6api-publication`, `check-a6api-models`,
  `check-a6api-map-preservation`, `check-model-publication-policy`; disposable full-dashboard fixture
  `a6api-models-preview` и owner-gated `check-a6api-models-http-ui --accept --visual-approved`.
  По текущему checkpoint проверен read-only boot1440/390 и отдельные RED/GREEN критерии;
  финальная whole-flow suite ещё не запускалась. Canon и pending acceptance - в
  Obsidian `a6api - модели, маршрутизация и баланс`. Не runtime/deployment claim.

## ThreeRouter: автоматическая капча и пакетная авторега

`smailpro/auto-add.py` по умолчанию решает slider/image-click капчу через
`tools/tr-solver/` и проводит весь API-диалог тем же pinned proxy transport, который
получил токен: смешивать Camoufox и solver transport нельзя, токен привязан к
отпечатку клиента. Ручной путь остаётся fallback. `TR_BATCH=N` задаёт параллельность
(по умолчанию 3); запись пула защищена lock-файлом, runtime lock и `_tmp-*.json`
исключены из git. Код решателя перенесён и адаптирован из
`F0Rextasy/threerouter-bulk-apikey`; upstream MIT-текст сохранён в
`tools/tr-solver/LICENSE`.

Наличие кода на диске не означает загруженный backend: рестарт и живая активация
выполняются только после разрешения владельца. Состояние приёмки и рабочие ID - в
приватной вике, страница «a6api - модели, маршрутизация и баланс».

## Модули дашборда (вкладки)

| Вкладка       | Состояние | Данные                              | Бэкенд-эндпоинты |
|---------------|-----------|-------------------------------------|------------------|
| **Switcher**  | активна (главная) | пресеты, hero, **глобальная шкала запаса** | `/api/status`, `/api/switch`, `/api/settings/*` |
| **FreeModel** | архив («Чтим память», 2026-08-22) | сессии + квоты (5h/7d, $), TG-пул, авто-ротация, **шкала запаса**. Убран из основного сайдбара как свёрнутое направление; аккаунты, ротатор `:20126` и конвертер `:20130` работают как раньше | `/api/freemodel/*` |
| **VyceAI**    | активна   | статус прокси, список моделей | `/__vyceai/api/status`, `/v1/models` |
| **Aerolink**  | активна   | ручной пул email+ключ, статус (пинг `/v1/me`), активация через API Helper | `/api/al/*` |
| **Evomap**    | активна   | ручной пул email+ключ (evomap.ai), статус (пинг `/v1/models`), активация через API Helper | `/api/ev/*` |
| **Ourtoken**  | активна   | ручной пул email+ключ (ourtoken.ai), статус (пинг `/v1/models`), активация через API Helper | `/api/ot/*` |
| **Custom**    | активна   | произвольные провайдеры: имя + baseUrl + пул ключей (`routing/custom-providers.json`), пинг/модели по `{baseUrl}/models`, активация через API Helper (`~/.claude/custom-active-key.txt`). Если задан `modelMap` (opus/sonnet/haiku) — активация поднимает Anthropic→OpenAI конвертер (`custom-openai-proxy.js`) и направляет CC на `localhost:<port>` | `/api/custom/*` |
| **Conduit**   | активна   | ТГ-аккаунты conduit.ozdoev.net, баланс/план/лимиты, реги из ТГ, активация через API Helper, **шкала запаса** | `/api/conduit/*` |
| **Svrtr**     | активна   | ТГ-аккаунты svrtr.org (api.svrtr.org), кредиты, реги через @svrtrbot, активация через API Helper | `/api/svrtr/*` |
| **AgentRouter** | активна | ручной пул ключей agentrouter.org, пинг `/v1/models` с CC-заголовками (live/dead), **баланс ключа** (выдача − потрачено, кеш в sessions.json), **🌐 ЛК** (open-session.js: нет ключа → регистрация по рефке `?aff=`, есть ключ → `/console/topup`, чек-ин +$25), **🎁 таймер чек-ина +$25** (колонка + бейдж `🎁N` в сайдваре и статуслайне, суточная граница из `ar-checkin.json`, отметка автоматом по росту выдачи), **⚡ автоподарок** (`mode=autocheckin`: разлогин + вход через GitHub без человека, отметка по `checked_in` от шлюза), **аккаунт без ключа** (`status: no_key`), выбор модели → `ar-active-model.txt` + `settings.model`; claude-* напрямую, gpt-* через прокси :20132, **маппинг claude-тиров** (`ar-modelmap.json`, применяется прокси по mtime) | `/api/ar/{sessions,ping,balance,set-grant,session/open,add,delete,models,activate,set-model,modelmap,checkin-config,checkin-mark,checkin-status}` |
| **GoRouter** | активна   | ручной пул ключей gorouter.app, GitHub-вход в консоль, **🌐 ЛК** (нет ключа → рефка `?aff=`, есть → `/wallet`), **аккаунт без ключа** (`status: no_key`), баланс (`grant + bonus − spent`, чек-ин «+5» шагом $5), маппинг моделей, **активация через SSE keepalive :20156** (keepalive-proxy.js → gorouter.app, срез `[1m]`, count_tokens fallback) | `/api/go/{sessions,ping,balance,set-grant,add-bonus,session/open,add,set-key,rename,delete,activate,set-model,modelmap,models}` |
| **Tabi Token** | активна  | ручной пул ключей tabitoken.com, GitHub-вход в консоль, **🌐 ЛК** (нет ключа → рефка `?aff=`, есть → `/wallet`), **аккаунт без ключа** (`status: no_key`), баланс (`grant + bonus − spent`, дефолт $100, реф-бонус $20), маппинг моделей, **активация через SSE keepalive :20155** (keepalive-proxy.js → tabitoken.com, срез `[1m]`, count_tokens fallback) | `/api/tb/{sessions,ping,balance,set-grant,session/open,add,set-key,rename,delete,activate,set-model,modelmap,models}` |
| **XPeach** | архив («Чтим память», 2026-08-22) | ручной пул ключей xpeach.codes («🍑 Code», New-API ветки tabitoken → `HOST_AUTH='jwt'`), GitHub-вход в консоль, **🌐 ЛК** (нет ключа → рефка `?aff=0lre`, есть → `/console/topup`), **аккаунт без ключа** (`status: no_key`), **точный баланс** из `/api/user/auth/refresh` (валюта 🍑, курс к единице квоты как у $), маппинг моделей, **активация через SSE keepalive :20157**. Каталог 32 модели: 8 claude `anthropic+openai` (ходят нативно) + grok/gpt-5.x/картинки/видео — они `openai`-only и помечены бейджем. Чек-ина нет (`checkin_enabled=false`). **Похоронен, потому что все ключи `403 banned` и регистрация не проходит**; код, пул и прокси не тронуты | `/api/xp/{sessions,ping,balance,set-balance,map-profiles,session/open,add,key,rename,delete,activate,set-model,modelmap,models,share,import,set-github}` |
| **JustWoker** | активна (с 2026-08-22) | ручной пул ключей `api.justwoker.icu` (New-API, `system_name: "JustDoWork"`, за Cloudflare) — **структурная копия вкладки GoRouter**. GitHub-вход в консоль, **🌐 ЛК** (нет ключа → рефка `?aff=IFYf`, есть → `/wallet`), **аккаунт без ключа** (`status: no_key`), баланс (`grant + bonus − spent`, `spent` из `/dashboard/billing/usage` как у GoRouter), маппинг моделей, **активация через SSE keepalive :20158**. Каталог — **только opus** (4 модели). Кнопки «+N» нет: `checkin_enabled: true`, но бонус **случайный** (мин/макс квота), обещать цифру нечем. 🪤 Регистрация только через GitHub (`password_register_enabled: false`) и только аккаунтом **старше 365 дней** (`github_minimum_account_age_days`) | `/api/jw/{sessions,ping,balance,set-balance,map-profiles,session/open,add,key,rename,delete,activate,set-model,active-model,modelmap,models,share,import,set-github,add-github,keepalive/*}` |
| **SeekAi** | архив («Чтим память», 2026-08-24 — в день заведения) | ручной пул ключей `seekai.cc` (New-API, `system_name: "SeekAi"`) — **структурная копия вкладки GoRouter/JustWoker**, код цел и покрыт регрессом. GitHub-вход, **🌐 ЛК** (нет ключа → рефка `?aff=prEx`, есть → `/wallet`), баланс, маппинг моделей, **активация через SSE keepalive :20159**, share/import, авторотация. Каталог 20 моделей, claude пять (opus-5 / opus-4-8 / opus-4-7 / sonnet-5 / fable-5). Авто-заведения (⚡) нет: у панели turnstile + подтверждение почты. 🪤 **Похоронен, потому что шлюз — реселл веб-Клода под видом API:** свой системный промпт (~200 токенов, инструменты claude.ai) он ставит ВМЕСТО нашего, а присланный `system` уезжает к модели как текст пользователя (замер 24.08). Claude Code через него работать не может — системный промпт агента выбрасывается. Коварство: `tools` при этом доезжают и `tool_use` работает, поэтому выглядит как «модель тупит» | `/api/sk/{sessions,ping,balance,set-balance,map-profiles,session/open,add,key,rename,delete,activate,set-model,active-model,modelmap,models,share,import,set-github,add-github,keepalive/*}` |
| **TrueSOTA** | активна (заведена 2026-08-25) | ручной пул ключей `true-sota.com` — **первая вкладка НЕ на New-API**: под панелью открытый **sub2api** (`github.com/Wei-Shaw/sub2api`, LGPL-3.0), раздающий квоту подписок как API-ключи. GitHub-вход, **🌐 ЛК** (`/register` → `/keys`), **🔑➕ ключ создаёт сама панель** (`POST /api/v1/keys` отдаёт значение целиком), **🎫 состояние токена** (`/auth/me` + подписки + число ключей), квота из `/subscriptions/summary` либо лимита ключа, маппинг моделей, активация через SSE keepalive `:20160`, share/import, авторотация. Авто-заведения (⚡) нет: Turnstile на регистрации + белый список почтовых доменов. 🪤 **Пригодных моделей две — `claude-opus-5` и `claude-opus-5-thinking`**: остальные 16 из каталога шлюз обслуживает реселлом **Kiro** — подставляет свой системный промпт (префикс 4.1–6.9к токенов), наш `system` до модели не доезжает (замер 25.08: «My name is Kiro» вместо «NAIL-7»). Непригодные модели отвечают 200 и вызывают инструменты, поэтому выглядит как «модель тупит» — отсюда метка в UI и opus-only тир-карта. Вход держится на JWT в **localStorage** профиля, а не на куке: снять токен можно только при закрытом браузере аккаунта | `/api/ts/{sessions,ping,balance,set-balance,map-profiles,session/open,add,key,key-create,token,rename,delete,activate,set-model,active-model,modelmap,models,share,import,set-github,add-github,keepalive/*}` |
| **GitHub аккаунты** | активна | хранилище купленных аккаунтов (логин/пароль/2FA-секрет/recovery/ник), **TOTP считается локально в браузере** (base32+HMAC-SHA1, RFC 6238, 30с+countdown), карточки-сетка, профиль браузера на аккаунт (сохраняет GitHub-сессию), статусы live/cooldown/dead вручную, **плашки «где уже используется»** по пяти шлюзам + ручные отметки занятости. ⚠️ Для JustWoker годятся только гитхабы **старше 365 дней** — шлюз проверяет возраст аккаунта | `/api/gh/{keys,add,import,delete,update,open,relink,mark}` |
| **Telegram аккаунты** | активна | менеджер общего ТГ-пула `freemodel/tg_pool.json`: **вся таблица целиком** (в отличие от блока «Telegram pool», свёрнутого до 3 строк), поиск (номер/ключ/кем занят), фильтры (статус, health, «свободен для сервиса»), сортировка, открытие в портативном Telegram Desktop, **переименование плейсхолдеров** `tg_xxxx` (роут `rename` до этого был без UI), **health-чек фоновый** (scope `unchecked`/`all` + прогресс, вместо блокирующего запроса на десятки минут), **колонки годности по сервисам** FM/CDT/SR/AM | `/api/tg/{list,add-bulk,add-session,delete,mark-free,rename,open,health-check,health-progress}` |
| **HelpCoder** | активна   | аккаунты helpcoder.cc (New-API, OpenAI-совместимый), квоты через cookie-`/api/user/self`, авторег username+password (без email/капчи), активация через API Helper | `/api/helpcoder/{sessions,active-key,refresh-quota,activate,add,autoreg,models}` |
| **Video API** | активна   | хранилище ключей видео-провайдеров (CRUD), триал-каталог | `/api/video/*` |
| **Картинки API** | активна | менеджер аккаунтов картинко-провайдеров (NanoBanana/fal/Replicate/Imagen…), email-метка + ключ, триал-каталог | `/api/image/*` |
| **Плагины / MCP / Скиллы** | активна | слева плагины Claude Code (тоггл `enabledPlugins`, ★ рекомендованные), справа MCP-серверы из `~/.claude.json`, снизу во всю ширину скиллы (тоггл `skillOverrides`) | `/api/plugins/list`, `/api/settings/apply`, `/api/mcp/list`, `/api/mcp/toggle`, `/api/skills/list` |
| **Настройки** | активна   | **выбор цветовой темы** (22 палитры: 2 под рабочий стол владельца / 4 спокойные / 14 ядрёные / 2 светлые; список свёрнут, активная закреплена; `localStorage: dashboard-theme`), обновление дашборда, OmniRoute env, JSON-редактор `settings.json` + бэкапы (список свёрнут, счётчик в заголовке), **тоггл статус-бара CC** и **автокомпакта** | `/api/settings/*`, `/api/env`, `/api/statusline/default`, `/api/dashboard/update-*` |
| **TokenRouter** | архив («Чтим память») | аккаунты, usage, health   | `/api/tokenrouter/*` |
| **Devin**     | архив     | сессии + квоты (daily/weekly %)     | `/api/session/*` |
| **Notion**    | архив     | сессии + карты                      | `/api/notion/*` |

### Таблица аккаунтов шлюза: порядок, закреп, фильтр, подвал (2026-08-22)

Общий контракт четырёх денежных вкладок (`ar`/`go`/`tb`/`jw`). До 22.08 порядок был
**зашит** в каждый рендер своей копией `.slice().sort()` — мёртвые вниз, внутри новые
сверху. На флоте 21/32/32/4 аккаунтов этого мало: от одного списка нужны два разных
взгляда — «кого добавили последним» и «где ещё остались деньги».

Ручек три, состояние **одно** (`localStorage['dash-sort-<prov>']`):

| Ручка | Что делает |
|---|---|
| `<select id="<prov>-sort">` | 6 режимов + 🎁 у AgentRouter, с подписями «где деньги» / «кто на нуле» |
| Клик по заголовку колонки | Email · Status · Баланс · 🎁 · Добавлен; повторный клик по активной **направленной** колонке разворачивает порядок |
| `<input id="<prov>-filter">` | матч по email, подписи и API-ключу (в том числе по полному ключу из буфера) |

Заголовок пишет режим **в селект**, а не в своё состояние: иначе две ручки показывают
разное, и «почему в селекте дата, а таблица по балансу» становится вопросом на полчаса.
Стрелка ↓↑ рисуется только у направленных пар (`NEWAPI_SORT_PAIR` — дата, баланс), у
остальных точка — обещать стрелкой то, чего клик не делает, хуже, чем не обещать.

Точки расширения — в `proxy-dashboard.html`:

| Что | Где |
|---|---|
| Режимы | `NEWAPI_SORT_FNS` (+ `NEWAPI_SORT_PAIR` для направленных, `NEWAPI_SORT_FLAT` для плоских) |
| Сорт + фильтр + полный счёт | `newapiRows(state.<key>, '<prov>')` → `{ list, total, q }` |
| Ячейка даты | `newapiCreatedCell(s)` |
| Подвал | `newapiFooter(list, total, prov, q)` |
| Перерисовка вкладки | `NEWAPI_RERENDER` + цикл восстановления селектов из localStorage |

**`table()` расширен аддитивно.** Четвёртый аргумент `{ sortProv, accent }` и поле
`sort` в описании колонки. Хелпер зовут **10 рендеров** дашборда, сортировка нужна
четырём: без `sort` заголовок остаётся обычным `<th>`, разметка не меняется ни на символ.
Это отдельный пункт в `tools/check-provider-sort.js` — правка `table()` иначе задевает
шесть чужих таблиц молча.

**Закреп «без ключа сверху» (`newapiPinTop`) — не режим сортировки.** Стоит **первым**
компаратором и обходит даже плоский «email A→Z»; селектом не выключается. Пока ключа нет,
строка не аккаунт, а незакрытая регистрация, и заводят её прямо сейчас — а любой
осмысленный порядок роняет её в середину списка на 21–32 строки: по дате её закрывают
чужие `created`, в «баланс ↓/↑» — отсутствие цифры (не опрошен = в конец), в алфавите —
почта. Мёртвые из закрепа исключены: `no_key` + `dead` — забаненная запись, регистрировать
там нечего, а обещание «мёртвые внизу» ломать нельзя.

Остальные неочевидные инварианты (каждый — пункт регресса):

- **Мёртвый ключ внизу в любом режиме, кроме «email A→Z»** — деньги на отозванном ключе
  не деньги (та же логика, что в `balanceUsable`), поэтому самый богатый мёртвый аккаунт
  не должен возглавлять «баланс ↓». Алфавит же обещает алфавит и обязан его дать.
- **«Баланс не опрошен» ≠ «ноль»** — такая строка уходит в конец при **обоих**
  направлениях, иначе в «баланс ↑» сверху встанут те, о ком мы ничего не знаем, вместо
  тех, кто на нуле. Приём взят у `cmpQuota` на вкладке Devin.
- **`ownerLast` (только Tabi) действует лишь в датных режимах** — личный аккаунт
  владельца не должен разрывать ряд рабочих в списке по дате, но в порядке по балансу это
  самая содержательная строка ($3086 против $200).
- **Неизвестный режим откатывается на `date-desc`** — в localStorage может лежать
  значение переименованного `option`, а набор пунктов у шлюзов разный (🎁 только у `ar`).
  Восстановление после F5 применяет сохранённое, только если такой `option` существует,
  иначе селект остался бы визуально пустым.
- **Порядок переживает F5, фильтр — нет.** Вернуться через сутки к таблице, которая молча
  показывает 1 запись из 32, — худший из возможных сюрпризов. Пустой результат объясняет
  себя сам: «по фильтру «xxx» ничего — 0 из 21».
- **Подвал считает то, что иначе считаешь глазами** — `21 ключ · 🟢 21 live · 🎁 11
  подарков`, при фильтре `показано 1 из 21 · …`, нули не печатаются. Денег там нет
  намеренно: сумма в гейдже прямо над таблицей, второе место для неё разъедется.
- **Колонка «Добавлен» показывает год только чужой** (`20.08` против `12.11.25`) — держит
  колонку узкой и не даёт спутать прошлогодние записи со свежими; полная дата и возраст в
  тултипе. Восьмая колонка в горизонтальную прокрутку не уводит: замер на 1600 px даёт
  `scrollWidth == clientWidth == 1290` на всех вкладках.

**XPeach сознательно вне этого контракта** — ни селекта, ни фильтра, ни колонки «Добавлен»:
вкладка легаси, все ключи `403 banned`. Расхождение с четырьмя живыми шлюзами не баг.

### Сайдбар: счётчики и бейдж Health заполняются на старте

`nav-count-*` исторически ставился **только внутри load-функции своей вкладки**, а та
висела на ленивой загрузке в `showTab()`. Итог: после рестарта дашборда весь сайдбар
стоял в `—`, пока по вкладкам не прокликаешь руками; то же с бейджем Health
(`loadHealth()` звался лишь при открытой вкладке).

Лечится `bootNavCounts()` в блоке INIT (`proxy-dashboard.html`) — один проход на boot:
`loadArSessionsLight` / `loadGoSessionsLight` / `loadTbSessionsLight` /
`loadXpSessionsLight` / `loadJwSessionsLight` / `loadGhKeys` / `loadTgPool` /
`loadCustomProviders` / `loadPlugins`, каждый в своём `try` (падение одного не глотает
остальные), плюс `loadHealth()`.

⚠️ Здесь можно вызывать **только то, что читает локальный JSON**. У ar/go/tb/xp/jw взяты
именно `*SessionsLight`: полные `loadXxSessions()` тянут ещё `loadXxModels()`, а это
запрос к шлюзу — он попал бы под рейт-лимит WAF на **каждом** открытии дашборда.
`?probe=1` / `?balance=1` по той же причине не передаются. `state.loaded.*`
намеренно НЕ трогается: первый заход на вкладку по-прежнему делает полную загрузку.

### Health: «не запущен» ≠ «упал»

Keepalive-инстансы `:20155` / `:20156` / `:20157` / `:20158` спавнятся **только при активации
своего провайдера** (boot-спавнится один `:20133`). Лежащий keepalive — нормальное
состояние покоя, поэтому красное «упал» на нём было ложной тревогой: при полностью
здоровой системе Health показывал три красные строки и бейдж `5↓`.

`isIdle(s)` в `renderHealth()` = `s.keepalive && status !== 'up' && s.port !== wired.port`
→ серый бейдж «не запущен» + подсказка «поднимется при активации провайдера», и такие
строки **не считаются** в бейдж сайдбара. Красным остаётся порт, в который реально
смотрит Claude Code (`wired.port`): если лёг он — это настоящая поломка.

Custom-конвертеры под правило НЕ попадают сознательно: у них `proxyPort` в
`custom-providers.json` выставлен только на время активации, поэтому «порт в конфиге
есть, процесса нет» — это протухшее состояние, а не покой, и его надо видеть.

**Но видеть его вечно не надо.** `proxyPort`/`proxyPid` снимались только на явных путях
(переключение провайдера, стоп, удаление), а если конвертер умирал сам — падал, попадал
под `KILLPORT` из `restart-dashboard.bat`, переживал ребут — запись оставалась навсегда, и
Health рисовал красное «упал» провайдеру, которым не пользуются (жило месяцами: `:20150`
BluesMinds с pid из позапрошлой загрузки). Теперь `handleHealth` при сборке проб сверяет
запись с `netstat`: порт никто не слушает **и** провайдер не активен → чистит
`proxyPort`/`proxyPid` в json, пишет строку в лог и пробу не создаёт. У **активного**
провайдера мёртвый конвертер остаётся красным — туда смотрит Claude Code, это авария.

Это единственное место в дашборде, где состояние процесса персистится на диск. Остальные
«занятости» (`ghProfileBusy`, `newapiLkBusy`, `ghIndexBuilding`, tg-health job) держат pid
в памяти и проверяют `process.kill(pid, 0)` — они умирают вместе с процессом и залипнуть
не могут. Новое состояние такого рода класть на диск без сверки с живостью нельзя.

### Мульти-запрос / ретраи keepalive — дефолты из коробки

Одинаковы для **всех семи** вкладок (AgentRouter / GoRouter / Tabi / XPeach / JustWoker /
SeekAi / TrueSOTA), потому что все семь — экземпляры одного `keepalive-proxy.js`. **Кроме одной
ручки:** мульти-запрос включён только у agentrouter, а у `tabitoken.com` / `gorouter.app` /
`xpeach.codes` / `api.justwoker.icu` / `seekai.cc` / `true-sota.com` `maxHedges` дефолтно `0`
(список `FLAT_RATE_HOSTS` в коде). Причина в биллинге, замер 21.08 (seekai — 24.08,
truesota — 25.08: тариф подписочный, дубль съедает окно плана и не ускоряет):

| шлюз | полный ответ | крошечный запрос | **убитый дубль** |
|---|---|---|---|
| `agentrouter.org` | 2.0066¢ | — | 0.0066¢ (**0.3%**) |
| `tabitoken.com` | 50¢ | 50¢ | **50¢ (100%)** |
| `gorouter.app` | 20¢ | 20¢ | **20¢ (100%)** |
| `seekai.cc` | — | 3.38¢ и 3.16¢ на ~211 токенов | **≈3.2¢ (100%)** |

У New-API-форков тариф **плоский за запрос**: цена не зависит ни от токенов, ни от того,
дочитали мы ответ или порвали его. Значит каждый мульти-запрос-дубль там стоит полную цену
запроса (+25% к счёту при 0.25 дубля на запрос) и не даёт ускорения — поэтому выключен.
Пре-коммит и пинги остаются: они бесплатны и именно они держат клиента. `xpeach` в списке
по аналогии, замерить не удалось — все ключи отдают `403 User has been banned`.
`api.justwoker.icu` — тоже по аналогии (тот же New-API), и там есть вторая причина:
шлюз подмешивает свой системный промпт, на тривиальном запросе `input_tokens: 7166`
(замер 22.08), то есть дубль дорог даже при токенном тарифе.

`seekai.cc` — единственный из форков, где плоскость **замерена напрямую**: два запроса
`claude-sonnet-5` по ~211 токенов (205 in / 6 out) сняли 3.38¢ и 3.16¢ по
`/dashboard/billing/usage`. Токенами такой ответ стоит доли цента — значит платим за
вызов, а не за токены.

Побочный вывод того же замера: `count_tokens`-fallback на плоских шлюзах экономит деньги,
а не только чинит `/model` — иначе каждый `/model` стоил бы 20–50¢. И гнать туда
haiku-тир сабагентов бессмысленно: короткий вызов стоит как полный ответ opus.

| ручка | дефолт | смысл |
|---|---|---|
| `hedgeMs` | `20000` | шлюз молчит 20с (нет даже заголовков) → уходит **параллельный дубль**, берём того, кто ответил первым. `0` = выкл |
| `maxHedges` | `1`, у плоскотарифных `0` | сколько ПАРАЛЛЕЛЬНЫХ дублей максимум на запрос. Свой счётчик, не бюджет `maxAttempts`. `0` = мульти-запрос выкл |
| `maxAttempts` | `3` | всего попыток на запрос (ретраи + мульти-запросы вместе) |
| `preCommitMs` | `10000` | 10с тишины на `stream:true` → открываем SSE клиенту и держим пингами. `0` = выкл |

`maxHedges` появилась 21.08 вместе со сменой `hedgeMs` 12с → 20с. Причина: `scheduleМульти-запрос`
перевзводил себя, и на молчащем шлюзе при `maxAttempts=3` в воздухе оказывались **три
копии** одного запроса, а бюджет попыток был выеден мульти-запросами — на транзиентную `500`
(`无可用渠道`) ретраить было нечем. Замер на живом :20133 (n=457): дубль приносил 18%
ответов, то есть **больше половины дублей были мусором**. Дубль при этом **не стоит
денег** — убитый на 20-й секунде списал 0.3% цены полного запроса (замер 21.08, шлюз
биллит по факту завершения генерации); он стоит полосы шлюза, пачек для WAF и
TLS-рукопожатий через туннель. Подробности и цифры — в `routing/KEEPALIVE-TUNING.md`.

Пул исходящих коннектов ограничен: `new https.Agent({ keepAlive: true, maxSockets: 16 })`
(`MAX_SOCKETS`). До этого глобальный агент Node жил с `maxSockets: Infinity`, и пачка
одновременных TLS-рукопожатий через `happ-tun` давала кластеры
`Client network socket disconnected before secure TLS`.

Приоритет: `keepalive-config-<PORT>.json` → env (`HEDGE_MS` / `MAX_ATTEMPTS` /
`MAX_HEDGES` / `PRE_COMMIT_MS`) → дефолты в коде (`routing/keepalive-proxy.js`, объект
`DEFAULT_CFG`). Файлы конфигов в `.gitignore` (per-machine runtime), поэтому **на свежей
установке работают именно дефолты кода** — менять «для всех» надо там, а не в json.
Крутилки в дашборде пишут в `POST /__config` → применяется без рестарта + сохраняется в
json.

**`DEFAULT_CFG` — единственное место с этими цифрами.** Прокси отдаёт их в `/__state`
рядом с текущим `cfg`, а дашборд оттуда берёт и плейсхолдеры инпутов, и кнопку
**«Рекомендованные»** (ставит поставочные значения одним нажатием). Своей копии чисел
дашборд не держит — их и так было четыре штуки в разных файлах, и они разъезжались.
Строка статуса карточки сравнивает `cfg` с `defaults` и при расхождении пишет
`⚠ не дефолт (hedgeMs, …)`.

**Чтобы новый дефолт реально доехал до людей — две защиты.**

1. **`CFG_VERSION` (сейчас `2`) — поднимать при КАЖДОЙ смене `DEFAULT_CFG`.** Конфиг с
   прошлой версией не читается вовсе: он уезжает в `keepalive-config-<PORT>.json.v<N>.bak`
   (в `.gitignore`), а файл перезаписывается новыми дефолтами. Без этого правка «дефолт
   для всех» не долетает до тех, кто однажды нажал «Применить»: `json` приоритетнее кода,
   и они навсегда остаются на настройках того дня — а это ровно те люди, которые потом
   жгут баланс старым агрессивным мульти-запросем. В логе видно строкой
   `config версии 1 устарел (сейчас 2) — беру дефолты кода`.
2. **Платный мульти-запрос прибит гвоздём над конфигом.** На хостах из `FLAT_RATE_HOSTS`
   `maxHedges` зажимается в `0` **после** чтения json и **на каждый** `POST /__config` —
   то есть его нельзя включить ни файлом, ни панелью, ни curl'ом. Единственная дверь —
   осознанный `ALLOW_PAID_HEDGE=1` в env процесса. Причина: дубль там стоит как полный
   ответ (таблица выше), и «уважать любую цифру в файле» дешевле, чем чужой сожжённый
   баланс. В `/__state` для этого есть `flatRate` и `paidМульти-запросLocked` — по ним дашборд
   глушит ручку, пишет причину в строку статуса и, если её всё же попытались поднять,
   говорит тостом, что прокси оставил `0`.

Обе защиты закрыты тестами `H` и `I` в `routing/test-hedge.js`.

**Копий дефолтов в других файлах быть не должно.** `keepalive-restart.ps1` и спавн из
`transparent-proxy.js` эти четыре ручки больше **не передают** вовсе (было: ps1 вёл
`HEDGE_MS=12000`, спавн — литерал `PRE_COMMIT_MS: '10000'`) — иначе ручной рестарт молча
возвращал вкладку к цифрам, замороженным в скрипте. Переопределить точечно всё ещё можно
через `AR_PRE_COMMIT_MS` / `GO_…` / `TB_…` / `XP_…`, но только если переменная реально
задана.

### Время ответа: цифра + суточный график

В карточке keepalive под ручками — **график времени ответа**, справа от него пресеты
окна **15м / 1ч / 6ч / 24ч** (по умолчанию сутки, выбор помнится в `localStorage`),
а в строке счётчиков — `ответ: 7.4s · 2м назад`.

Замеряется **TTFB победившей попытки** (`settle()` → `noteLatency`), не полное время
ответа: полное зависит от длины генерации, то есть от вопроса пользователя, и про шлюз
не говорит ничего. В историю идёт только победитель — убитый дубль показал бы величину
мульти-запроса, а сдохшая попытка таймаут.

Хранение — **агрегат по минутам, а не сырые замеры**: кольцо из 1440 бакетов
(`{m, n, sum, min, max}`) = сутки при фиксированной памяти, и любое окно нарезается без
пересчёта. Раз в минуту (если что-то менялось) кольцо пишется в
`routing/keepalive-latency-<PORT>.json` (`.gitignore`, per-machine) и читается на старте:
иначе каждое «Применить» — а оно поднимает процесс заново — обнуляло бы суточное окно.

| ручка | где |
|---|---|
| `GET /__latency?window=<сек>` | keepalive-прокси, отдаёт `{points:[{t,n,avg,min,max}], total, avg_ms, max_ms, last_ms, last_at}` |
| `GET /__switch/api/[go\|tb\|xp/]keepalive/latency?window=` | мост в `transparent-proxy.js` (`makeKeepaliveHandlers().latency`) |
| `latency: {last_ms, last_at}` в `/__state` | цифра «последний ответ» едет тем же поллингом, что счётчики |
| `routing/latency-store.js` | формат бакетов, нарезка окна и чтение файла — **один модуль на два процесса** |

**График работает у ВСЕХ провайдеров, а не только у активного.** keepalive поднимается под
активный бэкенд, остальные лежат — это норма, но история за сутки при этом лежит в файле
рядом. Поэтому мост отдаёт: живой процесс → из памяти (`source:'live'`), иначе → **прямо с
диска** (`source:'file'` + `proxy_state:'down'|'stale'`), а подпись под графиком честно
говорит «история с диска: keepalive :20156 не запущен, новых точек не будет». Ни процесса,
ни файла → пустое состояние объясняет, что провайдер не активен, а не «ответов не было».
Ловушка, из-за которой это вылезло: загрузка графика жила **внутри** `try` со `/state`, и у
неактивного провайдера `502` уносил её с собой — на вкладке GoRouter графика не было вовсе,
хотя данные лежали в файле. Теперь график грузится вне этого `try` (и в поллинге тоже).

Рисует дашборд сам, inline-SVG без библиотек (`latChartSvg`): яркая линия — среднее по
минуте, бледная — худший ответ минуты, минуты без запросов **рвут линию** (соединённая
прямая через час тишины выглядела бы как реальный замер). `viewBox` совпадает с
пиксельной шириной контейнера (перерисовка на `resize`), иначе растянутая кривая врёт о
крутизне.

**Курсор-полоска + tooltip** (`latBindCursor`, `latTip`): вертикальная линия по мыши,
маркеры на среднем и максимуме минуты, а цифры — во всплывающей плашке **у самого
курсора** (`01:25` / среднее · быстрейший · худший · ответов), цвета в ней те же, что у
линий. Подпись под графиком под мышью больше не подменяется: она держит контекст всего
окна (диапазон, суммарное среднее, предупреждение «история с диска»). Захват по всей
высоте, а не по точкам: наводить мышью на 2-пиксельный кружок невозможно, поэтому
нативные `<title>` с точек убраны. Пока мышь над графиком, поллинг **не перерисовывает**
карточку (`LAT_HOVER`) — иначе полоска и цифры исчезали бы из-под курсора раз в 18
секунд; свежие данные лежат в `LAT_DATA` и попадают в отрисовку, как только мышь уходит.

Плашка одна на все графики, лежит в `<body>` c `position:fixed` (внутри карточки её резала
бы геометрия — график всего 92px) и у правого края экрана разворачивается влево от
курсора. Две грабли, на которых это чинилось: **гасить подсказку на `scroll` нельзя** —
автообновление дашборда двигает высоту страницы, событие приходит при неподвижной мыши, и
подсказка мигала бы каждые пару секунд, поэтому на скролле она **наводится заново** по
последним координатам курсора (`LAT_TIP_SYNC`); и наоборот, если `svg` уже выброшен
перерисовкой (`!svg.isConnected`), подсказка гасится — иначе висела бы над мёртвым
графиком.


**[`routing/KEEPALIVE-TUNING.md`](routing/KEEPALIVE-TUNING.md)**.

`keepalive-proxy.js` — форк `v1tusha/life-support` (`proxy.js`). Чем наш файл разошёлся с
апстримом и что из этого стоит вернуть автору — `docs/HANDOFF-upstream-keepalive.md`
(сверено по `main` 2026-08-21). Оттуда же видно, что мы должны забрать у него: `retry-after`
и Origin-guard на служебных путях.

---

## Лига - рейтинг между установками

Витрина на вкладке «Лига» дашборда `:8200`: своя кривая и соседи по группе. Транспорт -
три ручки в `routing/transparent-proxy.js` (`/__switch/api/league`, `leagueSync`,
`leaguePeers`), приёмник на ноде - `routing/league-receiver.js`, подключение участника -
`tools/README-league.md`.

**Токены считает `routing/league-cc-stats.js`** - отдельный модуль, читающий
`~/.claude/stats-cache.json` и транскрипты по правилам самого Claude Code: общий итог =
вход + выход + чтение кеша + запись кеша из `modelUsage` плюс транскриптный хвост после
`lastComputedDate`; дни и часы по UTC; токены вложенных агентов входят, а их сессии и
активность - нет; стрик считается от сегодняшнего дня без «прощения» вчерашнего.

**Итог складывается из двух источников, и это видно в срезе.** `sources` перечисляет, кто
его набрал: `claude-code` с полным охватом (кеш плюс транскрипты) и записи журнала
front-door по харнессам (`opencode`, `curl`, `unknown`) с охватом `journal`. Записи
журнала с харнессом `claude-code` в счёт НЕ идут: тот же трафик виден в транскриптах, и
сложение дало бы двойной счёт. Охват журнала неполный по построению - он ротируется целыми
сутками, поэтому `journal.truncated` и границы периода едут в срезе, а не умалчиваются.
Харнесс со своим эндпоинтом не виден никому: ни front-door, ни Claude Code.

🪤 **Почему отдельным объектом, а не правкой `tok`.** В пятой версии своего кеша Claude Code
держит кеш ВНУТРИ дневного ряда (`tokensByModel`), и сумма дней там не равна общему итогу.
Прежняя метрика `tok` складывала `max(дневной ряд кеша, журнал front-door)` и называла суммой
дней общий итог - на этом Лига расходилась с `/stats` на 21 %. Прежняя метрика **убрана из
интерфейса 17.09**: два числа об одном и том же рядом не стоят. Поля `tok` и `tot.tok*`
продолжают ехать в срезе, пока их читают не обновившиеся соседи, но витрина их не показывает.
Участник без `ccStats` места не получает вовсе: прочерк и причина, а не ноль.

Скан 3,9 ГиБ транскриптов холодным проходом занимает ~21 с, поэтому снимок строится фоном
(`createStatsCache`, тик 5 минут, `unref`), а HTTP читает готовое; повторный проход читает
только изменившиеся файлы (~40 мс). Отказ по legacy-токенам не рушит срез, если канонический
счётчик полный: legacy-числа остаются прежними (`legacyHeld`, потолок неделя, потом ребейз).

Dashboard получает один готовый срез для Лиги и sidebar каждые30сек после settled
fetch; hidden document не polling, возврат и первый вход force refresh.20сек abort
освобождает single-flight lock. Канонический стрик0 остаётся0, отсутствие активности
не подменяется legacy; старый участник вообще без ccStats сохраняет свой счётчик.
Ошибка сохраняет last-good и draft/attachment/focus с явной подписью; nickname editor
не закрывается polling. `tools/check-league-refresh-ui.js` проверяет actual dashboard
desktop/mobile через isolated API и controlled clock. Backend5-минутный пересчёт
не менялся; новая страница подхватывает HTML без restart, старой нужен F5.

Тесты: `tools/check-league-cc-stats.js` (адаптер и кеш, синтетический fs),
`tools/check-league-cc-receiver.js` (белый список и проверки приёмника),
`tools/check-league-cc-ui.js` (витрина: прочерк вместо нуля, итог отдельно от ряда).

Композер чата не измеряет высоту внутри скрытой `display:none` вкладки: фоновая загрузка
лиц может построить оболочку до клика по Лиге. Существующий черновик перемеряется при
видимом render до data/hash early return, при вводе и resize; базовая высота46px,
предел120px, кнопки прижаты к низу. Регресс `node tools/check-league-composer-ui.js`
поднимает настоящий dashboard с локальными assets и полностью isolated API fixtures,
проходит desktop/mobile, возврат, перенос и отправку без live сообщений. Канон поверхности:
`D:/WORMALIENAIGIGANT/wiki/projects/ABUSE HUB - League - Surface Canon.md`.

---

## FreeModel — ключевая подсистема

Менеджер: `internal/freemodel-manager.js` (Playwright, парсит `freemodel.dev/dashboard/usage`).
API-обвязка: `internal/dashboard-api.js`.

- Аккаунты: `freemodel/accounts/<dir>/{session.json, account_info.txt}` (v3) +
  старый формат `manual_sessions/`.
- Ручное добавление: `POST /api/freemodel/add-manual` (имя + API-ключ) — создаёт
  `freemodel/accounts/manual_<ts>_ok_<имя>/` со stub `session.json` (`Backend: manual`),
  TG сразу помечается `tgPhone='manual'`. Квоты не парсятся (нет браузерной сессии),
  refresh такие аккаунты пропускает; ключ участвует в активации и авто-ротации как обычный.
- Квоты кеш: `logs/.freemodel_quota_cache.json`.
- Мета (apiKey/banned/cooldownUntil/tgPhone): `logs/.freemodel_meta.json`.

### Состояние аккаунта: `ok` / `cooldown` / `dead`

Считается в `fmClassify()` (`internal/freemodel-manager.js`), кладётся в квоту полями
`state`, `coolReason`, `cooldownUntil` (+ машиночитаемые `h5resetAt`, `d7resetAt`,
`money`, `planId`, `subActive`).

**Главное, что надо знать про `available`:** при активном 5h-окне это НЕ деньги, а
остаток окна — `availCents = min(money + headroom, headroom)`, а так как `money ≥ 0`,
получается ровно `headroom`. Поэтому `"$0.00"` у аккаунта с окном означает
«окно выжрано, нальётся в `resetsAt`», а не «аккаунт мёртв».

| state | когда | что делаем |
|---|---|---|
| `ok` | есть headroom окна, либо окон нет но кошелёк не пуст | обычный кандидат ротации |
| `cooldown` | окно 5h или 7d выбрано целиком | пропускаем в ротации, **не** баним, показываем ⏳ и обратный отсчёт |
| `dead` | окон нет (подписка не `active`) **и** денег нет | помечаем 🪫 **исчерпан** (`bannedReason:'exhausted'`) — см. ниже про сроки |
| нет поля | старый кеш или скрап без окон | не трогаем вообще |

Скрап (`scrapeFreemodelQuota`) `dead` не ставит никогда: со страницы не видно
кошелёк отдельно от headroom. Дефолт — «сомневаешься, не хорони».

**Когда именно помечаем 🪫 исчерпан.** Решает поле `src` в квоте:
- `src:'api'` **и** `subActive === false` → сразу. В `/api/billing` прямо видно
  `subscription.status: canceled` и `creditCents: 0` — гадать не о чем.
- всё остальное (скрап; либо подписка активна, но лимитов в `plans[]` не нашли) →
  только со **2-го подтверждения ≥6ч спустя** (`deadStrikes` / `deadSince`).

**🪫 ≠ 💀.** Исчерпанный аккаунт не забанен: он целый, просто на нём кончились
кредиты. Флаг в мете общий (`banned`, по нему работают фильтры и ротатор), но
различает их `autoBanned` + `bannedReason`, и UI показывает их раздельно —
`🪫 исчерпан` (amber) против `💀` (crimson), и в счётчиках пула тоже отдельно.
Ручной 💀 (`banned` без `autoBanned`) вечен; 🪫 снимается сам, как только рефреш
увидел живое окно или деньги.
- TG-пул для привязки: `freemodel/tg_pool.json` (либы в `freemodel/lib/`).
  **Пул общий** с Conduit (один ТГ можно регать на оба сервиса) — см. секцию Conduit.

### Авто-ротация (балансировка нагрузки) — режим API Helper

Движок в `transparent-proxy.js` (`fmAuto*`). В режиме apihelper переписывает
`~/.claude/fm-active-key.txt` лучшим (наименее использованным) ключом — без рестарта.

- **Метрика used%** = среднее по окнам 5h/7d (`fmUsedFraction`).
- **Логика тика** (по умолч. каждые 90с): рефреш квот активного + топ-K свободных →
  выбор минимального used% → свич если: нет активного / used ≥ потолок (70%) /
  кандидат свободнее текущего более чем на гистерезис (10%).
- **Эндпоинты:** `POST /api/freemodel/auto/start|stop`, `GET /api/freemodel/auto/status`.
- **Персист:** `logs/.freemodel_autorotate.json` (возобновляется на старте прокси).
- **Перезарядка:** кандидаты с `cooling` пропускаются. Если остывает весь пул — тик
  не хоронит никого, а логирует ближайший `cooldownUntil` и спит до него
  (`fmAutoWakeAt`/`fmNextDelay`, потолок 15 мин, чтобы ручной рефреш подхватился).
- Ограничение: трафик helper идёт напрямую на cc.freemodel.dev, ротатор его не видит —
  реагирует только на опрошенную квоту, не на реальные 429.

---

## Conduit — подсистема (по образцу FreeModel, без авто-ротации)

Endpoint `conduit.ozdoev.net` — Anthropic-совместимый (`/api/v1`, ключи `sk-cdt-`),
авторизация кабинета **только через Telegram** (device-code). Всё на cookie-fetch,
**без Playwright** (в отличие от FreeModel).

- Клиент: `conduit/lib/conduit-api.js` (`getMe/getUsage/summarize/authStart/authPoll`).
  `GET /api/me` отдаёт **полный ключ** + баланс/план/лимиты/refLink за один запрос.
- Менеджер: `conduit/lib/conduit-manager.js` (`getConduitAccounts/checkConduitQuota`).
  Аккаунты: `conduit/accounts/<dir>/{session.json, account_info.txt}`. Поддержан
  **key-only** аккаунт (без session.json, только ключ в account_info.txt).
- Автореги: `conduit/conduit_autoreger.js` — чистый gramjs + device-code. Берёт ТГ
  из **общего пула** `freemodel/tg_pool.json`, подписывается на `@conduitapi`, шлёт
  `/start` боту `@conduitoff_bot`, поллит `/api/auth`. Авто-перебор ТГ при бане.
  **Реф-цепочка ПАРАМИ 2+2:** пары изолированы (первый в паре — чистый без рефа,
  второй — по рефу первого; следующая пара заново) → бан одной пары не тянет всю
  цепочку. Без персиста (`.last_ref` нет).
- **Кросс-сервис:** один ТГ можно регать и на FreeModel, и на Conduit. Conduit ведёт
  свой `conduit/.tg_used.json` (`pickTg`/`markTgUsed`), общий `tgPool.status` (это
  маркер FreeModel) **не трогает**. `banned` — единственный глобальный статус.
- Рекордер сессии: `conduit/record_conduit.js` (видимый браузер, персистентный
  профиль + trigger-файл `_cmd.txt`: `s`=сохранить, `d`=дамп, `q`=выход).
- API-обвязка: conduit-функции в `internal/dashboard-api.js`
  (`listConduitSessions` cache|refresh|false, `refreshOneConduitQuota`,
  `getActiveConduitKey`, ветка `conduit` в `openSessionInBrowser`).
  Кеши: `logs/.conduit_quota_cache.json`, `logs/.conduit_meta.json`.
- Роуты: `transparent-proxy.js` `/__switch/api/conduit/{sessions,active-key,refresh-quota,activate,autoreg}`.
  Активация = записать ключ в `~/.claude/cdt-active-key.txt` + apiKeyHelper в settings.json.
- **Колонка «Сервисы» в ТГ-дашборде** (`tgServicesMap()` → `/api/tg/list` поле
  `services={freemodel?,conduit?}`): сводит из существующих источников без отдельного
  кэша. FreeModel = непустой `usedBy` в пуле ИЛИ `tgPhone` в `.freemodel_meta.json`;
  Conduit = phone в `.tg_used.json`. Бейджи 🆓 FM / 🚇 CDT (один ТГ может иметь оба).
- **Вкладка Conduit** (🚇): активация ключа, показ/копирование ключа (👁/📋),
  открыть в браузере (🌐, только для аккаунтов с session.json), пресет «Conduit ·
  API Helper» на главной. ТГ-пул — **зеркало** блока из FreeModel (общий пул:
  `renderTgPool` рисует во все `.tg-list`/`.tg-stats`).

---

## ТГ-пул — кто кого возьмёт (`status: used` ≠ «занят навсегда»)

Пул `freemodel/tg_pool.json` общий, но **`status` в нём — маркер только FreeModel**.
Остальные сервисы ведут свои `.tg_used.json` и `used` в пуле игнорируют, поэтому один ТГ
законно регается на несколько сервисов. На 2026-08-18 в пуле 300 записей: `free 2`,
`used 158`, `banned 140` — но кандидатов у Conduit 156, у Svrtr 150, у AnyModel 116.
`banned` — **единственный глобальный** статус (мёртвый ТГ мёртв везде).

| Сервис | Что реально возьмёт пикер | Где |
|---|---|---|
| FreeModel | `status === 'free' && !dead` | `tgPool.reserve()` — `freemodel/lib/tg-pool.js` |
| Conduit | `status !== 'banned' && !в conduit/.tg_used.json` | `pickTg()` — `conduit/conduit_autoreger.js` |
| Svrtr | `status !== 'banned' && !в svrtr/.tg_used.json` | `pickTg()` — `svrtr/svrtr_autoreger.js` |
| AnyModel | `status !== 'banned' && !dead && !в anymodel/.tg_used.json` | `pick()` — `anymodel/lib/tg-usage.js` |

`dead` — по `freemodel/.tg_health_cache.json` (`tgPool.isDead`). **Conduit и Svrtr его не
смотрят** — их пикер отдаст отозванный ключ; вкладка Telegram показывает это как есть
(годен + бейдж 🔴 dead), а не как хотелось бы.

Эти же правила продублированы в `tgFreeFor()` (`transparent-proxy.js`) — она считает поля
`freeFor`/`usedOn` записи и `stats.freeFor` для `/api/tg/list`. **Меняешь пикер — меняй и
её**, иначе цифры во вкладке разойдутся с реальностью. Проверка расхождения:

```bash
curl -s localhost:8200/__switch/api/tg/list | node -e "…stats.freeFor…"
node -e "console.log(require('./svrtr/svrtr_autoreger').svrtrAvail())"      # == freeFor.sr
node -e "console.log(require('./conduit/conduit_autoreger').conduitAvail())" # == freeFor.cdt
node -e "console.log(require('./anymodel/lib/tg-usage').stats().available)"  # == freeFor.am
node -e "console.log(require('./freemodel/lib/tg-pool').stats().usable)"     # == freeFor.fm
```

**Health-чек** (`freemodel/lib/tg-health.js`) — read-only connect+getMe, безбанный,
**последовательный** (одно подключение с твоего IP за раз, ~2-6 c на аккаунт). Массовый
прогон поэтому фоновый: `POST /api/tg/health-check {scope}` стартует и сразу отвечает,
состояние в памяти прокси (`tgHealthJob`), опрос — `GET /api/tg/health-progress`.
`scope:'unchecked'` = только те, кого нет в health-кэше; `'all'` = все не-banned.
Кэш пишется после **каждого** аккаунта, так что рестарт прокси на середине = стоп-кран
без потери проверенного. Пока прогон идёт, одиночный чек и повторный старт отдают `409`
(тот же ключ в двух коннектах = `AUTH_KEY_DUPLICATED`). **Отмены нет** — только рестарт
дашборда. Запрос **без** `scope` — старый блокирующий `checkAll`, им живут блоки пула в
4 вкладках.

**Грабля UI:** `paintTgLists()` затирает **все** контейнеры с классом `.tg-list` разметкой
свёрнутого блока (он один на FreeModel/Conduit/Svrtr/AnyModel). Таблица вкладки Telegram
живёт в `#tgm-list` **без** этого класса и рисуется своей `renderTgManager()`; данные общие
— `state.tg`, наполняется `loadTgPool()`, которая в конце дёргает оба рендера. Новый
контейнер пула вешать на `.tg-list` — да; новую независимую таблицу — нет.

---

## AgentRouter (ar) — WAF, Cyrillic-bypass, gpt через прокси

### Sol-only - 23.11.2026

Текущая вкладка показывает только `gpt-6.1-sol` и `gpt-5.6-sol` из каталога. Большие/
мини-часы, расписание партий, quota status и fallback selector удалены вместе с
самостоятельным dial script. Пустой каталог и ошибка различаются; публикация модели
по-прежнему принадлежит общему API Gateway, выбор и clipboard остаются отдельными.

Баланс, аккаунты, check-in и журнал сохранены. Client tier map свёрнут в
«Дополнительно», retired saved target не показывается и не превращается молча в
пустой тир: перед сохранением нужен явный выбор Sol. Ретраи/дубли/precommit не меняются.
Legacy quota probes, pool-drop/restore и saved fallback AgentRouter отключены в
source: старые quota endpoints возвращают retired/disabled, timer и schedule sync сняты.
Saved/env/API не включают fallback снова. Source принят isolated gates;
live activation требует отдельного production restart.
Старые карты/markers/backups не удаляются и не восстанавливаются автоматически.

Gates: `tools/check-ar-sol-ui.js`, `tools/check-ar-sol-control.js`,
`tools/check-ar-sol-keepalive.js`. Legacy quota/pooldrop/schedule/sound entrypoints
запускают эти retirement gates; sound live/watch отказ2. Исторические Claude/Astra/
партии ниже не текущий UI.

Пул в `routing/agentrouter-sessions.json` (`[{email, name, api_key, active, status}]`),
клик по ключу = активный. **Особенность agentrouter.org — WAF**, который пускает только
«настоящие» запросы Claude Code:

- Все probe/models обязаны нести CC-заголовки (`AR_CC_HEADERS`: `user-agent claude-cli/…`,
  `anthropic-version/beta`, `x-app: cli`) + `Authorization: Bearer <ключ>`. Без них — 401.
  Внутри самого Claude Code заголовки шлёт клиент, прокси их прокидывает как есть.
- **apiKeyHelper-путь WAF не пускает** — при активации `apiKeyHelper` удаляется,
  ключ пишется литералом в `ANTHROPIC_AUTH_TOKEN` (как в конфиге, который работает
  «как у друга»). `ANTHROPIC_API_KEY` чистится.
- **Маршрутизация моделей** (`arTargetFor`): **всё** идёт в keepalive `:20133`, и claude-*,
  и gpt-*. Keepalive форвардит `claude-*` в `agentrouter.org` 1-в-1, а `gpt-*` сам
  переправляет в конвертер `:20132` (у agentrouter gpt живёт только на OpenAI-эндпоинте).
  Раньше gpt шёл на `:20132` напрямую — там нет ни ретраев, ни keepalive-пингов, поэтому
  транзиентная 5xx всплывала жёсткой ошибкой, а длинная reasoning-пауза рвала стрим по
  watchdog'у Claude Code. Оба прокси поднимаются вместе (`arSpawnBoth`): конвертер нужен
  даже при claude-основной модели, т.к. туда уходят haiku-вызовы сабагентов по маппингу.
- **Маппинг claude-тиров** (`routing/ar-modelmap.json`, `{opus, sonnet, haiku}`): правится
  на вкладке AgentRouter (`GET/POST /__switch/api/ar/modelmap`). Прокси `:20132` и keepalive
  `:20133` перечитывают файл по mtime на каждый запрос — правка применяется **без рестарта**.
  Модель запроса (в т.ч. `claude-haiku-4-5` от Explore-агента) матчится по тиру → подменяется
  на целевую модель agentrouter; gpt-цель уходит через OpenAI-конвертер, claude-цель — pass-through.
  У agentrouter своих haiku-моделей нет, поэтому тир haiku закрывает сабагентов. Клик по
  чипу модели маппинг **не трогает** — это ручная настройка.
- **Конвертер `:20132` — только для agentrouter-инстанса** (`GPT_PROXY_ENABLED` в
  `keepalive-proxy.js`): он ходит на `agentrouter.org` ключом из `ar-active-key.txt`,
  поэтому уводить туда gpt с инстанса `:20155`/`:20156`/`:20157`/`:20158` нельзя — это молча жгло бы баланс
  AgentRouter чужим ключом и ловило его content-filter, пока в UI выбран другой шлюз.
  Гейт смотрит на `UPSTREAM` своего инстанса; перебить — `GPT_PROXY_FORCE=1`. Под гейтом
  же fallback `haiku→HAIKU_TO_MODEL` и gpt-цель тир-маппинга: без конвертера модель уходит
  на свой шлюз как есть. Состояние гейта пишется в лог при старте (`gpt-конвертер: …`).
- **Каталог у agentrouter маленький** (на 2026-08-16 — 3 модели): `claude-opus-4-8`,
  `claude-opus-5` (anthropic+openai) и `gpt-5.6-sol` (**только** openai). Модели с
  `supported_endpoint_types` без `anthropic` помечены на вкладке бейджем `openai` —
  они идут только через конвертер.

### Два разных фильтра: WAF (по заголовкам) и content-filter (по фразам)

Их легко спутать — ошибки разные и лечатся по-разному.

**1. WAF — смотрит на заголовки.** Пускает только запросы, похожие на Claude Code.
Ключевой признак — `user-agent`: `claude-cli/…` → 200, `curl/8.0` → `401 unauthorized
client detected` (проверено 2026-08-16, при прочих равных заголовках). `agentrouter-proxy.js`
собирает `CC_HEADERS` с нуля, `keepalive-proxy.js` форвардит клиентские и добивает
отсутствующие из `CC_FALLBACK_HEADERS` (`user-agent`/`anthropic-version`/`x-app`;
`anthropic-beta` намеренно НЕ ставим — инстансы `:20155`–`:20158` ходят на другие шлюзы).

**2. Content-filter — смотрит на текст.** На OpenAI-эндпоинте `/v1/chat/completions`
шлюз режет **точные подстроки** из своего блок-листа. Замеры (2026-08-16, дополнено
2026-08-17 — ≈40 проб `max_tokens=1`):

| текст в system / user / tool_result | итог |
|---|---|
| `You are a helpful assistant.` | ⛔ 500 sensitive words |
| `x-anthropic-billing-header:` | ⛔ 500 sensitive words |
| `You are a helpful assistant` (без точки) | ✅ 200 |
| `You are a helpful AI assistant.` | ✅ 200 |
| `Act as a helpful assistant.` / `helpful assistant.` | ✅ 200 |
| та же фраза в `description` тула | ✅ 200 (не сканируется) |
| та же фраза на claude-модели (Anthropic-passthrough) | ✅ 200 |
| `As an AI`, `api key`, `reminder`, `language model`, `AI model`, `<system>`, `You are Cursor.`, `You are ChatGPT.` | ⛔ 400 content-blocked, но **только в коротком теле** — внутри реалистичного промпта 200 |

Из этого: блок-лист 500 — регистронезависимая подстрока, режется в **любом** контексте и
только на gpt-пути. Список 400 срабатывает лишь на маленьких телах, реальный трафик CC им
не рвётся, поэтому в `WAF_PHRASES` он **не берётся**. Маскировка под `codex_cli_rs`
(как в гуляющем по гайдам python-прокси) на content-filter **не влияет** — та же фраза
даёт 500 и с `claude-cli`, и с `codex_cli_rs`; это фильтр по тексту, а не WAF.

Два практических эффекта, оба лечит `WAF_PHRASES`:

- **пробник валидации модели у Claude Code** (в логе прокси `stream=false msgs=2 tools=0`)
  шлёт generic-фразу `You are a helpful assistant.` как system — `/model gpt-5.6-sol`
  падал `500` детерминированно (12/12), хотя обычный чат работал;
- **CC 2.1.220** вписывает ПЕРВОЙ строкой системного промпта телеметрию
  `x-anthropic-billing-header: cc_version=…; cc_entrypoint=cli;`, а её имя лежит в
  блок-листе — с этим апдейтом 500 стал ловить **каждый** запрос CC на gpt-пути, даже
  «qq». Строка для модели бессмысленна, поэтому вырезается целиком.

Лечение — `WAF_PHRASES` + `wafSanitize()` в `agentrouter-proxy.js`: правка делается
**один раз на сериализованном теле** перед отправкой (единственная точка, которую нельзя
обойти — мультимодальная ветка конвертера отдаёт `parts` сырыми, а
`tool_calls[].function.arguments` вообще мимо текстовых хелперов). Замена семантически
нейтральная (`+ AI` / вырезание телеметрии), срабатывание пишется в лог
(`waf sanitize: N hit(s)`) и в `stats.sanitized` — молча менять текст запроса нельзя.
Таблицу держим **узкой**: только фразы, проверенные пробой, с датой; не эвристика.

**Base64-изображения — новый класс 400 (2026-08-18, главный реальный блокер).**
В отличие от «списка 400», который рвётся только на коротких телах, классификатор
режет **любой** base64-образ детерминированно, в любом контексте: даже
`/9j/4AAQSkZJRg==` (16 симв.) → `400 content-blocked`, `iVBOR…` → 400, а
`[image omitted]` → 200. С тулами-картинками (скриншоты, дампы экрана) сессия
накапливает образы в tool_result, body разрастается (в одном 12МБ-запросе 31 JPEG +
11 PNG = 7.5МБ из 7.7МБ корпуса) — и падает **каждый** запрос на gpt-пути. Проверка
на реальном корпусе: RAW дамп → 400, вырезка base64 → 200. Это та самая причина,
почему «waf sanitize: 1 hit(s)» в логе не спасал — ловились фразы, а тело резал шлюз.

Лечится в `wafSanitize` одним проходом `IMAGE_B64_RE`:
- `data:image/…;base64,…` (image_url от конвертера) → **валидная 1x1 PNG** — НЕ текст:
  апстрим декодирует base64 в image_url и на `[image omitted]` падает
  `500 failed to decode base64` (проверено живым пробником);
- сырые блобы магиков `/9j/`, `iVBOR`, `R0lGOD`, `UklGR`, `Qk0`, `Qk1`, `PHN2Zy`
  (в tool_result после `JSON.stringify` блока image) → `[image omitted]`.

Срабатывание пишется в лог (`waf sanitize: N base64-образ(а) → …`) и в `stats.sanitized`.
Живым пробником подтверждены оба пути: user-image → 200, tool_result-блоб → 200.
`wafbisect` по дампу дважды сходился к `(2160,` — это **артефакт**: `textCorpus()`
не извлекает image-блоки, поэтому реальный блокер (base64) выпадал из корпуса, а
сужение упиралось в случайные длинные строки рядом.

**Как найти следующую фразу, а не гадать.** Отказ content-filter'а кладёт тело, реально
ушедшее на шлюз, в `%TEMP%\arpx-blocked-*.json` (счётчики `blocked`/`lastBlockedDump` в
статусе `:20132`) — до этого логи конвертера жили только в RAM-буфере дашборда и умирали
с его рестартом. Дальше `node routing/agentrouter-proxy.js wafbisect <дамп> [--max N]`
сужает дамп двоично (строки → слова → срез краёв) до минимальной блокирующей подстроки:
живой 97к-запрос свёлся к 27 символам за 14 проб. Пробы дешёвые (`max_tokens=1`,
заблокированные вообще бесплатны), бюджет ограничен `--max` (по умолчанию 30).

В `keepalive-proxy.js` такой отказ классифицирован как **постоянный**
(`RETRY_NO_CONTENT = /sensitive words|content-blocked/i`): ответ детерминирован, ретраи
только жгли платные запросы (раньше проваливалось в fallback `status >= 500`).

**Cyrillic-bypass (историческое, отключено).** Раньше латиница резалась
`500 sensitive words detected`, и обходили заменой `c`→`с`. С 2026-08-15 наоборот: WAF
детектит кириллические хомоглифы → `400 content-blocked`, чистую латиницу пропускает.
Поэтому `cyrEncode`/`cyrDecode` остались, но **отключены** флагом
`CYR_BYPASS_ENABLED = false`. Если снова начнёт резать латиницу целиком — поднять флаг.

### Самопроверки прокси

`node routing/agentrouter-proxy.js selftest` и `node routing/keepalive-proxy.js selftest` —
оба стоят до `server.listen` и выходят через `process.exit(0)`, порт не занимают, поэтому
безопасны при поднятых рабочих прокси. Покрывают `wafSanitize` (в т.ч. мультимодальную
ветку и вырезание телеметрии CC), роутинг gpt→конвертер в **обеих** ветках гейта
(`GPT_PROXY_ENABLED` — `let`, прогон переключает его сам, поэтому результат не зависит от
`UPSTREAM` инстанса), классификатор ретраев и ручки мульти-запроса. `wafbisect` порт тоже не
занимает — `server.listen` в этом режиме не поднимается.

### Статус прокси

- Спавн: `arProxySpawn()` — проверяет свободу `:20132`, поднимает
  `agentrouter-proxy.js` detached (stdio: ignore). Уже запущен → `{already:true}`.
- Статус/статистика: `GET http://localhost:20132/__agentrouter/api/status`
  (`stats: requests/streamed/errors/lastModel`). Логи в консоли процесса
  (при ручном запуске — в `%TEMP%\arpx_foreground*.log`).
- В `start-switcher.bat` / `restart-dashboard.bat` порт `:20132` в списке KILLPORT.

### Баланс ключа (продажа на FunPay)

Точный остаток берётся из **аккаунтного** эндпоинта New-API, а не выводится из ключа.
Общий модуль на все пять вкладок (ar/go/tb/xp/jw) — `routing/lib/newapi-account.js`, общий
расчёт — `newapiBalance()` в `transparent-proxy.js` (одна реализация вместо пяти копий).

**Три источника** (поле `balanceSource` в записи). `usage` и `self` спрашиваются всегда,
анкер решает только то, какую цифру ПОКАЗАТЬ:

| приоритет показа | источник | бейдж | откуда |
|---|---|---|---|
| 1 | `anchor` | ✏️ вручную | вписанный из ЛК баланс как **поправка**: `balance = balanceAnchor + (granted − anchorGrantedSelf) − (spent − anchorSpent)` — убывает по расходу и растёт на пополнения шлюза |
| 2 | `self` | ⚡ точный | `GET /api/user/self` → `quota` (остаток) и `used_quota` (расход) в единицах квоты; USD = `quota / quota_per_unit` (500000, из `/api/status`) |
| 3 | `guess` | ~ прикидка | последний резерв: `max(база, ceil(spent/шаг)*шаг) − spent`. База 175 / 70 / 100 |

- ⚠️ **Вписанное вручную стоит ВЫШЕ «точного», и это осознанно** (порядок исправлен
  2026-08-20). Изначально `self` перебивал анкер, и это дважды выглядело как «ручное
  вписывание не работает»: цифра честно сохранялась в `*-sessions.json`, а в таблице тут же
  возвращалась прежняя — с тостом «анкер сохранён, но показывается точный баланс из ЛК
  аккаунта — он приоритетнее». Посылка «точное лучше вписанного руками» неверна: владелец
  вписывает ровно тогда, когда посмотрел ЛК глазами и цифра шлюза его не устроила (у GoRouter
  `quota` расходится с кошельком в ЛК). Возврат к точному — пустое поле в ✏️ (сброс анкера).
- ⚠️ **Приоритет показа ≠ право глушить `self`** (исправлено 2026-08-21). Первая версия
  возвращала анкер **до** запроса `self` — «побочно экономим запрос, для WAF полезно».
  Экономия сломала сразу две вещи, и обе выглядели как «аккаунт залагал»:
  1. цифра умела только убывать на расход. Пополнение и суточный бонус не попадали в неё
     никогда; `force` от клика по цифре не спасал — он снимает 20-минутный кеш `self`, до
     которого дело не доходило;
  2. **чек-ин не мог засчитаться в принципе** — детект смотрит на рост выдачи в ТОЧНОЙ цифре,
     а её у анкерной записи не существовало. `checkinAt` не обновлялся ни разу, 🎁 горел вечно
     (поймано на `lankymapping` и личном `wa`). Побочно `granted` у таких записей ещё и
     удалялся (`granted: null` в анкерной ветке) — сравнивать было нечем и задним числом.

  Теперь порядок ветвей: `usage` (живость ключа) → **`self`** → `anchor` → `guess`. Точная
  цифра приезжает вложенным полем `bal.self` даже когда показываем анкер, и на неё смотрит
  детект чек-ина в `newapiApplyBalance` (условие `balanceSource === 'self'` оттуда убрано).
  Поля: `anchorGrantedSelf` — выдача шлюза на момент вписывания (база прироста; у записей до
  фикса проставляется первым успешным `self`, поэтому цифра не прыгает, а сбрасывается вместе
  с анкером и при вписывании без ответа `self` — иначе прирост учёлся бы дважды);
  `selfBalance` — кеш точного остатка отдельно от `balance`, иначе кеш `SELF_REUSE_MS` у
  анкерной записи опирался бы на вписанное руками число.
- ⚠️ **Расход шлюза может поехать НАЗАД, и тогда анкер замирает.** Живой случай: `anchorSpent
  = 103.90` при текущем `usage = 59.10` (счётчик упал на $44.80 после вписывания). `drawn`
  отрицательный, режется в 0, вписанная цифра больше не убывает вообще. Лечение ручное —
  вписать заново; угадывать за шлюз реальный расход не на чем.

- `usage`-эндпоинт (`/dashboard/billing/usage`, `total_usage` **в центах**) зовётся всегда:
  он определяет живость **ключа** (401/403 = мёртв), а `self` говорит только про аккаунт —
  для продажи важно первое. Внимание: `total_usage` — расход **токена**, а не аккаунта, и при
  пересоздании токена занижен, поэтому при успехе `self` расход берётся из `used_quota`.
- **Авторизация аккаунтная, не ключевая**, и различается по версиям New-API:
  `agentrouter.org` / `gorouter.app` (classic) — cookie `session` + заголовок `New-Api-User: <id>`,
  причём **id читается локально из самой куки** (gorilla/sessions подписывает, но не шифрует);
  `tabitoken.com` (rc.23), `xpeach.codes` и `api.justwoker.icu` — `POST /api/user/auth/refresh`
  с кукой `new_api_refresh` → JWT. Схема на хост — `HOST_AUTH` в `newapi-account.js`.
  🪤 У JustWoker ключ в этой таблице **с поддоменом** (`api.justwoker.icu`): панель и API
  живут на одном хосте, а `justwoker.icu` не резолвится.
- **Куки берутся прямо из профилей Chromium** (`<provider>/profiles/<label>`), без запуска
  браузера: схема `v10`, ключ в `Local State` под DPAPI (раскрывается через PowerShell
  `ProtectedData.Unprotect`), сама БД читается копией через `better-sqlite3`.
- ⚠️ **Ключи профилей греются БАТЧЕМ, иначе чек рубит свои же запросы** (исправлено
  2026-08-21). `profileAesKey` зовёт PowerShell **синхронно** — 0.8–1.3 с на профиль, — и
  делает это внутри HTTP-обработчика; кеш ключей живёт в памяти процесса, то есть после
  рестарта дашборда он пуст. Итог, поймано живьём: рестарт в 21:10:59, «Балансы всех» на 22
  аккаунта сразу после — событийный цикл заблокирован по секунде на профиль, а у уже улетевших
  `fetch` тикает `AbortSignal.timeout(15000)` по **стенным часам**, и в 21:11:52 они
  отвалились с `The operation was aborted due to timeout`. Точная цифра при этом честно
  деградировала в `~ прикидку` — то есть один аборт давал оба симптома.
  `newapiWarmProfileKeys()` расшифровывает все профили **одним процессом** (`warmAesKeys`):
  **107 профилей за 784 мс** против 107 × ~966 мс по одному. Зовётся на boot (+2.5 с после
  `listen`) и перед `self`-шагом с гейтом 30 с; тёплый кеш — 0 мс, `readProfileCookies` с
  готовым ключом — 2–17 мс. Папки **без `Local State`** в батч не отдаются: `warmAesKeys`
  кеширует неудачу как `null` навсегда, а такая папка — это ЛК, который ещё не открывали.
  Не закрыто: сам вызов остаётся синхронным, холодный профиль по-прежнему стоит секунду цикла
  (см. § 6 про DPAPI ниже — там тот же класс, вылеченный отдельным процессом).
- **Свой cookie-jar** `routing/newapi-jar.json` (gitignored): refresh-кука у tabitoken
  **одноразовая** — сервер отдаёт новое значение в `set-cookie`, а в живую БД профиля
  (браузер открыт) писать нельзя. Jar же кеширует access-токен (~15 мин), чтобы повторный
  чек не жёг refresh. Пишется **перечитыванием диска по одному ключу**: пачка идёт по 3
  аккаунта, и запись снимка целиком затирала чужие свежие куки (та же грабля, что лечит `arSaveMerge`).
- **Обратная запись куки в профиль** (`writeProfileCookies` / `syncJarToProfile`, зовётся из
  `newapiSyncProfile`). Зачем: сам jar породил вторую беду — профиль оставался со значением,
  которое наш чек уже погасил, и при открытии ЛК браузер шёл refresh'ем по мёртвой куке →
  401 → **разлогин** (замерено: у 9 из 10 tabi-профилей значения расходились). Поэтому
  ротированная кука уезжает обратно в БД профиля — перед открытием ЛК, после точного чека
  и после сопоставления профилей. Тонкости:
  - Плейнтекст перед шифрованием обязан начинаться с **32 байт SHA-256 от `host_key`**
    (у сборок Chrome 130+), иначе браузер молча выбросит куку. Хеш считается от host_key
    **той самой строки** — у части куки он с ведущей точкой.
  - Писать только когда браузер профиля **закрыт**: Chromium держит куки в памяти и на выходе
    перезапишет файл своим состоянием. Проверка — по картам pid'ов открытых ЛК
    (`newapiLkBusy`), вторая линия — `busy_timeout` и отказ по `SQLITE_BUSY`.
  - Ротация **двусторонняя**: если ты сам входил в ЛК, последним куку ротировал браузер, и
    в jar лежит мёртвое значение. Поэтому сравниваем `last_update_utc` куки с `cookiesAt`
    записи jar: чья свежее — той и верим (`effectiveCookieHeader`), а свою погашенную из jar
    снимаем. Без этого «лечение» разлогинивало бы живые сессии.
- **Связка записи с профилем** — `profile` + `newApiUserId`, ставит `POST /api/{ar,go,tb}/map-profiles`
  (`newapiMapProfiles`, кнопка «🔗 Профили»). Сверка **по самому ключу**, не по github-логину:
  у GoRouter поля `email` оказались скопированы из AgentRouter. `GET /api/token/` отдаёт ключ
  по-разному — agentrouter полным (без префикса `sk-`), gorouter/tabi замаскированным
  (`sk-78xp******`), для второго случая полный раскрывается `POST /api/token/<id>/key`.
  Ответ роута также возвращает **бесхозные профили** — живые аккаунты, которых нет в пуле.
- **Резерв связки без сопоставления** (`newapiResolveProfile`, 2026-08-18): если метки `profile`
  нет, берётся детерминированная `acct_<id>` — папку профиля создаёт кнопка «🌐 ЛК» ровно под
  этим именем. Локально, без сети, подцепить чужой аккаунт не может (имя выведено из id самой
  записи). Зачем: на свежей машине (обновился, ЛК налогинил, про кнопку сопоставления не знает)
  точный баланс молча деградировал в «~ прикидку» с причиной «профиль не сопоставлен». Найденная
  метка закрепляется в пуле при первом успешном чеке (`profileUsed` → `newapiApplyBalance`).
- **Защита от рейт-лимитов.** У agentrouter перед API стоит Aliyun WAF: при частых запросах он
  отдаёт JS-заглушку **с кодом 200 вместо JSON**, у tabitoken `/auth/refresh` отвечает 429.
  Поэтому: запросы к хосту идут через шлюз частоты (`hostGate`, пауза 900мс, у agentrouter 2500мс),
  первый же отказ включает **остывание хоста на 10 минут** (остальные аккаунты пачки мгновенно
  уходят в резерв), а **ретраев нет сознательно** — они только продлевают блокировку.
  Плюс переиспользование: если прошлый `self` был < 20 мин назад и расход не сдвинулся,
  точная цифра берётся из кеша (`selfCheckedAt` / `usageSpentAtSelf`) и на шлюз не идём.
- **Остывание живёт в ПАМЯТИ прокси** (`HOST_COOLDOWN`), поэтому смена IP/VPN его не снимает,
  а рестарт дашборда — снимает мгновенно. Полезно знать, когда пул целиком просел в прикидку.
- **Шлюз частоты держит период между СТАРТАМИ запросов**, а не спит фиксированно после
  каждого (переделано 2026-08-20). Потолок частоты тот же — ≤1 запрос на gap к хосту, WAF
  считает именно частоту, — но исчезли две паузы на пустом месте: хвостовая (спали gap после
  ПОСЛЕДНЕГО запроса цепочки, хотя дальше ничего нет) и перекрытая (сам запрос идёт 0.5–2с,
  и это время уже входит в период). Замер: одиночный чек баланса **10с → 5.3с** (2.8с, если
  access-токен взят из jar), батч из 11 аккаунтов экономит ~27с только на хвостовых паузах.
  Дальше почти некуда: 3 обязательных запроса × 2.5с — это и есть пол. Сам gap не трогать,
  он выстрадан на пачке из 11 аккаунтов.
- **Кеш точной цифры и его инвалидация** (2026-08-18). «Расход не сдвинулся» перестало быть
  признаком «остаток тот же»: чек-ин и пополнение поднимают `quota`, не меняя `used_quota`.
  Ловилось живьём — после чек-ина на +$25 дашборд 15 минут показывал прежние `$175` с бейджем
  ⚡ точный, тогда как `/api/user/self` отдавал `$200`, и вписанные вручную `$200` этой же
  стряпнёй перебивались. Поэтому кеш снимается двумя путями:
  - `force` — явный клик по цифре (`GET /api/{ar,go,tb}/balance` без `nudge=1`) и любой
    `set-balance`: пользователь сравнивает с ЛК прямо сейчас. Тик статусбара (`nudge=1`)
    и батч «Балансы всех» остаются на кеше — это защита от WAF, а не экономия ради экономии;
  - **отметка визита в ЛК** (`newapiLkVisited` / `newapiLkOpenedAt`): открытие ЛК записывает
    метку профиля, и `self`-кеш, снятый раньше визита, больше не переиспользуется.
  `arBalanceOnce` хранит в карте in-flight не промис, а `{p, force}` — форсированный чек не
  подхватывает уже летящий мягкий, иначе клик снова вернул бы цифру из кеша.
- **Keepalive длинных батчей** (`jsonKeepalive`, 2026-08-18). «Балансы всех» и «🔗 Профили»
  считают минутами (шлюз частоты сериализует запросы, а неотвечающий хост съедает по 15с на
  fetch) и до конца молчат. Такое молчание рвут веб-антивирусы с MITM на localhost, расширения
  и корп-прокси — в браузере это `TypeError: Failed to fetch`, хотя расчёт шёл нормально и уже
  лёг на диск. Лечение: спустя 4с отдаём заголовки и капаем по пробелу каждые 5с (ведущие
  пробелы легальны в JSON, разбор на фронте не меняется). Капаем **лениво**, чтобы ранние отказы
  сохранили честный код 500; поздняя ошибка уходит с кодом 200 и полем `error` — поэтому в
  дашборде обязателен guard `if (!res.ok || data.error)`. `jsonRes` терпит уже начатый ответ.
- Кеш — прямо в `{agentrouter,gorouter,tabi,xpeach,justwoker}-sessions.json`: `spent/balance/balanceSource/granted/
  balanceAnchor/anchorSpent/anchorGrantedSelf/selfBalance/selfCheckedAt/balanceCheckedAt`,
  у AgentRouter плюс `checkinAt`/`checkinFrom` и `grantedSelf` (база сравнения для детекта
  чек-ина). `selfBalance` держит точный остаток отдельно от `balance`: у анкерной записи в
  `balance` лежит вписанное руками, и кеш `SELF_REUSE_MS` опирался бы на него.
  `balanceCheckedAt` штампуется при
  **любом** исходе (иначе статусбар долбит обновление на каждом промпте), причина недоступности
  точной цифры — в `selfError`.
- **Вписать баланс**: `POST /api/{ar,go,tb}/set-balance {api_key, balance}` → `newapiSetBalance`.
  `balance = null` сбрасывает привязку. Заменило собой `set-grant` / `add-bonus` / `add-referral`:
  три ручки (выдача + «+25» чек-ин + «+100» рефка) описывали одно число, требовали проклика
  после каждой траты и разъезжались до минусов (`−$7.40` у GoRouter). Старые поля
  `grantManual/bonus/referral/grant/grantSource` при загрузке просто **удаляются**
  (`newapiMigrateAnchors`), в анкер НЕ сворачиваются: анкер из них был бы выведен из того же
  сломанного угадывания и подставлялся бы вместо точной цифры при каждом рейт-лимите —
  именно так Tabi показывала `−$4.37` там, где в аккаунте лежало `$6.63`. Анкер бывает только
  вписанный руками, а если расход его обогнал (остаток ≤ 0) — запись честно уходит в «прикидку».
- UI: `newapiBalanceCell()` (одна на три вкладки) — сумма + бейдж источника + кнопка «✏️ вписать».
  Пороги цвета **абсолютные** (≥$20 emerald, ≥$5 amber, ниже crimson): при точном балансе гранта
  нет и брать долю не от чего. Отрицательное показывается как `$0.00` с подсказкой «привязка
  устарела». Статусбар (`gauge_from_balance_cache`) знаменатель шкалы берёт как
  `granted` → `balanceAnchor` → легаси `grant+bonus+referral`.
- **Причина «нет точной цифры» — читаемая, без доступа к машине** (2026-08-18). `cookieFailReason`
  в `newapi-account.js` различает: не собран `better-sqlite3` (нативный модуль, на свежей машине
  самая частая причина → `npm rebuild better-sqlite3`), нет БД куки в профиле, не расшифровался
  DPAPI-ключ, куки хоста в профиле нет. Текст уезжает в `selfError` → подсказку бейджа `~`.
  Плюс: прокси при старте громко пишет строку про несобранный модуль (`cookieBackendReady`),
  а тост батча называет самую частую причину (`balanceBatchToast`) — раньше он рапортовал
  «посчитано N» и причина не читалась ниоткуда.
  🪤 **Поправка 2026-09-21: до этой даты диагностика не срабатывала НИ РАЗУ.** Она ключевалась по
  падению `require('better-sqlite3')`, а нативный биндинг в 12.x грузится лениво, внутри
  конструктора (`better-sqlite3/lib/database.js`): `require` отвечает успехом и на модуле без
  собранной нативной части, падает только `new Database(':memory:')`. Поэтому отказ сборки молча
  уходил в прикидку, хелс-чек `:8200` печатал «бэкенд куки готов» на несобранном модуле, а
  `cookieFailReason` вместо «модуль не собран» выдавал «войди в ЛК заново» или «ключ профиля не
  расшифровался» — то есть уводил разбор туда, где дефекта нет. Теперь `sqliteModule()` пробует
  нативную часть (`new Database(':memory:')`) один раз на процесс и обнуляет `SQLITE_ERROR` на
  успехе; держит пробу `tools/check-cookie-backend.js`.

### Чек-ин +$25: таймер суточной границы (только AgentRouter)

Шлюз наливает **+$25 на аккаунт раз в сутки**, но только если владелец зайдёт в ЛК,
**разлогинится и войдёт заново через GitHub**. Раньше система об этом не знала ничего:
владелец обходил пул наугад, а кнопки «+25»/«+100» были осознанно удалены (см. выше).
Теперь по каждому аккаунту видно `🎁` (подарок лежит) или `📦 6ч 14м` (коробку унесли,
новая придёт после границы). Одна метафора, без слов: готовый подарок крупнее и в полную
яркость, забранная коробка приглушена (`opacity-60`) — глаз цепляет только строки, куда идти.
Слов в колонке нет намеренно, она узкая; расшифровка — в подсказке при наведении.

- **Сброс — суточная граница, а не скользящие 24ч.** Забрал в 20:14 при границе `20:30` →
  следующий заход возможен уже через 16 минут, а не через сутки. Именно поэтому днём после
  чек-ина деньги не капали, а после границы капали. Время границы — **наблюдение владельца, не
  факт из документации шлюза**, поэтому настраивается: `routing/ar-checkin.json`
  `{resetHhmmMsk: "20:30", bonusUsd: 25}`, читается по запросу (правка **без рестарта**
  прокси, как `ar-modelmap.json`), UI — поле в карточке `#ar-checkin`, роут
  `GET/POST /api/ar/checkin-config` (`handleArCheckinConfig`), ручная отметка —
  `POST /api/ar/checkin-mark {id, on}` (`handleArCheckinMark`).
- **Дефолт `20:30` зашит в ЧЕТЫРЁХ местах** — при смене править все, иначе разъедутся:
  `AR_CHECKIN_DEFAULTS` (`transparent-proxy.js`, отдаётся когда файла нет или он битый),
  `AR_CHECKIN_DEFAULT_HHMM` + внутренний фолбэк `isFinite(H) ? H : 20` и `placeholder`
  инпута (`proxy-dashboard.html`), `ar_hh=20; ar_mm=30` (`statusline-autoreger.sh`,
  свой парсер на `grep`, конфиг не импортирует). Сам `ar-checkin.json` в гите **есть**,
  поэтому в свежем клоне читается он, а не константы.
- **Расчёт границы** (`arCheckinWindowStart`, `proxy-dashboard.html`): МСК = UTC+3 без
  переходов на летнее время с 2014, поэтому `20:30 МСК = 17:30 UTC` жёстко; `Date.UTC` сам
  откатывает дату при `H−3 < 0` (актуально для ранних границ, если владелец поставит до 03:00).
  Если граница сегодня ещё не наступила — работает вчерашняя.
- **Поля в `agentrouter-sessions.json`**: `checkinAt` (ISO, когда зафиксирован забор) +
  `checkinFrom` (`self` | `anchor` | `manual` | `auto` — откуда узнали, видно в подсказке). В
  `BALANCE_CLEARABLE` их **нет**, поэтому `arSaveMerge()` их сохраняет и параллельный батч
  «💳 Балансы всех» не затирает. **Нет `checkinAt` → считаем «готово»**: мы просто не знаем,
  забирали ли, и лучше отправить владельца проверить, чем промолчать. Мёртвые и безключевые
  записи вне зачёта.
- **Отметку ставит бэкенд сам, кнопки «я забрал» нет.** Два источника:
  - `newapiApplyBalance(target, bal, {checkin:true})` — рост выдачи на ≥ `AR_CHECKIN_MIN_USD`
    ($20). Чек-ин поднимает `quota`, не двигая `used_quota`, поэтому выдача растёт только
    когда шлюз налил денег. Порог $20, а не ровно $25: цифры снимаются в разные моменты,
    между ними мог утечь расход.
  - **База сравнения живёт в отдельном поле `grantedSelf`, а не в `target.granted`.** Любой
    неточный чек между двумя точными (пауза WAF, истёкшая кука) перезаписывает
    `balanceSource` на `guess` и **стирает** `granted` — и рост уже не с чем сравнить.
    Именно так пропал забранный бонус `faithfulpho` (2026-08-20): $300 → пауза шлюза →
    $325, а базы к этому моменту не осталось, и колонка держала 🎁 даже после F5.
    `grantedSelf` обновляется ТОЛЬКО успешным `self` и переживает любые откаты на прикидку.
    Сравнение по-прежнему строго self↔self: `guess` это `ceil(spent/25)*25` — она сама
    прыгает на 25 при переходе расхода через порог и дала бы ложное «уже забрал»;
    анкер — цифра из головы пользователя.
  - ⚠️ **Точная цифра нужна и когда показываем анкер** (2026-08-21). Ветка детекта требовала
    `bal.balanceSource === 'self'`, а анкерный ответ возвращался раньше запроса `self` — у
    записи с вписанным балансом бонус не отмечался НИКОГДА, 🎁 горел вечно. Теперь `self`
    приезжает вложенным полем `bal.self` в любом ответе, и детект смотрит на него:
    `seen = bal.self ?? (balanceSource === 'self' ? bal : null)`.
  - `newapiSetBalance(..., {checkin:true})` — владелец вписал через ✏️ баланс, и полная
    выдача (`val + расход`) подскочила на ≥$20. Единственный путь для аккаунтов **без
    привязанного профиля**, где точной цифры нет никогда.
  - **Ручная отметка — клик по самой ячейке колонки** (`POST /api/ar/checkin-mark {id, on}`,
    `checkinFrom: 'manual'`; повторный клик по 📦 снимает). Добавлена 2026-08-21, потому что
    детект видит **только рост между двумя точными чеками**, а есть случаи, где роста не
    увидеть в принципе: бонус налился в паузу WAF или под анкером (пока тот глушил `self`),
    забран вне дашборда, либо шлюз перестал наливать этому аккаунту и 🎁 горело бы вечно.
    Восстановить пропущенный рост нечем — выдача уже новая, сравнивать не с чем. Не путать с
    кнопкой 🎁 в Actions: та открывает браузер за бонусом, ячейка лишь правит учёт.
  - Реф-бонус +$100 и реальное пополнение тоже отметятся как чек-ин: ошибка в **безопасную**
    сторону (таймер скажет «ждать», а не «иди зря»), и в тот заход владелец всё равно был в ЛК.
  - Детект включён **только у AgentRouter** (`arApplyBalance`, `handleArSetBalance`): у
    GoRouter чек-ина нет, у XPeach шлюз сам отдаёт `checkin_enabled: false`, а у JustWoker
    `checkin_enabled: true`, но бонус **случайный** (шлюз отдаёт мин/макс квоты) — цифру
    в колонке обещать нечем, поэтому колонки и кнопки «+N» на вкладке нет вовсе.
  - Открытие браузера отметку **не** ставит: это не доказательство, что вход состоялся
    (ср. `newapiLkVisited` — та метка про инвалидацию кеша, а не журнал чек-инов).
- **Кнопка 🎁 в строке** → `POST /api/ar/session/open {id, mode:'checkin'}` → новая ветка
  `mode=checkin` в `agentrouter/open-session.js`: best-effort `GET /api/user/logout` (роут
  New-API не задокументирован, результат не проверяем), затем
  `context.clearCookies({domain:'agentrouter.org'})` — вот это и есть гарантия разлогина, не
  зависящая от роутов сайта, — и `/login` + `reportRender`. Для `checkin` **пропускается
  `newapiSyncProfile`** — заливать в профиль ротированные куки прямо перед их удалением
  бессмысленно.
- **GitHub-куки чистить НЕЛЬЗЯ — в этом весь смысл режима.** Вход обратно должен быть одним
  кликом «Continue with GitHub»: у авторегов пароля и 2FA под рукой может не быть вообще.
- **⚠️ `context.clearCookies({domain})` для этого НЕ ГОДИТСЯ — ловушка, стоившая живой
  GitHub-сессии** (аккаунт `lankymapping`, 2026-08-20). Фильтр в Playwright реализован как
  «снести ВЕСЬ cookie-store и переставить обратно то, что не подошло под фильтр». В памяти
  всё правильно — лог честно печатал «GitHub 4/4 на месте», — но **удаление ложится в
  SQLite профиля сразу, а переставленные куки лениво**. Пользователь закрывает окно до
  флаша → GitHub-кук на диске больше нет. Замерено на чистых профилях с жёстким убийством
  процесса: `clearCookies`-фильтр → GitHub **0/3** на диске, CDP `Network.deleteCookies` →
  GitHub **3/3**, agentrouter в обоих случаях 0. Поэтому удаляем **точечно через CDP**
  (`Network.deleteCookies` по name+domain+path на каждую куку домена) — чужих записей оно
  не касается вообще, терять нечего. Последний резерв при отказе CDP — **не** чистить
  ничего и попросить разлогиниться руками: потерять вход одним кликом хуже, чем не забрать
  бонус.
- **Резервная копия GitHub-сессии** — `agentrouter/gh-sessions/<label>.json` (gitignore).
  Снимается перед каждым разлогином и после каждого успешного входа/открытия ЛК; хранятся
  только куки с ненулевым сроком (сессионные всё равно умирают с браузером), пустую копию
  не пишем — иначе один заход с уже мёртвым GitHub затёр бы годную. Копия нужна не только
  от нашего кода: GitHub сам гасит сессию, если тем же аккаунтом вошли в другом месте (см.
  memory `github-session-no-raw-probe`). При чек-ине сверяем GitHub-куки **по именам** (а не
  по количеству — видно, что именно пропало) и возвращаем недостающие: сначала из снимка
  «до», иначе из копии на диске. Возврат — это вставка, т.е. тоже ленивая запись; источником
  истины остаётся файл, и следующий чек-ин восстановит заново.
- `localStorage` не трогаем вообще: там реф-код `aff`.
- **Кнопка ⚡ «Автоподарок» (2026-08-22)** → тот же роут, `{id, mode:'autocheckin'}` → режим
  `autocheckin` в `agentrouter/open-session.js`: всё то же, что `checkin`, но вход через
  GitHub жмёт скрипт, а дашборд сам пересчитывает баланс и ставит отметку. Ручная 🎁
  остаётся путём отхода. Что выяснила разведка живой страницы входа (Playwright + бандл
  `assets/index-*.js`) и без чего это не работало:
  - **Кнопка входа — `<button>` с китайской подписью «使用 GitHub 继续»** и иконкой
    `.semi-icon-github_logo`; ссылки на `github.com` в подвале — не она. Селектор по тексту
    «Continue with GitHub» не нашёл бы ничего. Ждать появления обязательно: `reportRender`
    возвращается, когда `#root` непустой, а сторонние входы SPA дорисовывает позже.
  - **Поверх формы висит модалка «系统公告»** — Playwright честно ждёт её ухода, клик уходил
    в ретраи и терял элемент. Гасим `Escape`/`.semi-modal-close` (`dismissModals`).
  - **Клик открывает ПОПАП** (`window.open`), GitHub-вход и колбэк `/oauth/github?code=…`
    идут там, исходная вкладка остаётся на `/login`, `window.opener` сайт не использует.
    Ловим попап через `context.waitForEvent('page')`. Фолбэк без попапа — собрать
    `github.com/login/oauth/authorize?client_id=…&state=…&scope=user:email` самим:
    `client_id` из `/api/status` (не хардкодить), `state` из `/api/oauth/state?aff=…&mode=login`,
    плюс `localStorage.oauth_mode='login'`, как делает сайт.
  - **Успех входа — по ответу шлюза на колбэк, НЕ по куке.** `/api/oauth/state` сам ставит
    куку `session` (в ней сервер держит OAuth-state), она проходит `hasSessionCookie` — и
    первый прогон 2026-08-22 отрапортовал «вход выполнен» ещё до возврата с GitHub, увёл
    вкладку на консоль и **оборвал летящий колбэк**: сессия не создалась, точный баланс потом
    отвечал «сессия профиля недействительна (HTTP 401)». Ответ читаем перехватом
    `context.route('**/api/oauth/github*')` + `route.fetch()`/`fulfill` — в обработчике
    `'response'` тело не успевало прочитаться, SPA уже уводила страницу. Запасной признак —
    `/api/user/self` **с заголовком `New-Api-User`** (id из `localStorage['user']`, который
    пишет колбэк): одной куки New-API не хватает.
  - **`data.checked_in` в ответе колбэка** — слово самого шлюза про суточный чек-ин; отдаём
    его бэкенду последней строкой stdout `AUTOCHECKIN_RESULT {"checkedIn":…}`. `true` →
    `checkinAt` + `checkinFrom: 'auto'`; `false` → отметку не ставим и честно говорим, что
    окно не сменилось; `null` (маркер не поймали) → отметку решает прежний детект по росту
    выдачи. Коды возврата скрипта: `0` вход, `2` таймаут 90 с, `3` GitHub-сессия мертва
    (пароль и 2FA автоматика **не** вводит), `4` кнопку входа не нашёл, `5` шлюз отверг OAuth.
  - **Хвост на бэкенде** — `arAutoCheckinFinish` в обработчике `'exit'`: пауза 2 с (Chromium
    дописывает SQLite), `newapiLkVisited`, форсированный `arBalanceOnce`, отметка. Состояние
    прогона лежит в памяти (`AR_AUTO_CHECKIN`, TTL 10 мин), фронт поллит
    `GET /api/ar/checkin-status` раз в 3 с и на `done` дёргает тот же `arCheckBalance`, что
    кнопка 💰. Предохранитель `AR_CHECKIN_MAX_BROWSERS = 3` действует и на автоподарок.
- **Побочно починено тем же заходом**: `settleAfterCheckin` больше не делает `reload()`, стоя
  на колбэке `/oauth/github?code=…` (второй расход одноразового кода → «failed to fetch git
  token»), а уходит на консоль — приём из `gorouter/open-session.js`. И ручной `checkin`
  ждёт вход не по `page.url()` исходной вкладки (при попап-входе она с `/login` не уходит
  никогда), а по `/api/user/self`.
- **Где видно**: колонка «🎁 $25» в таблице AR (`arCheckinCell`), карточка-сводка
  `#ar-checkin` в шапке, бейдж `🎁N` в сайдваре (`arSetNavCount` вместо прямого
  присваивания `nav-count-agentrouter`), и статуслайн Claude Code.
- **Метка должна доезжать до UI без F5.** `GET /api/ar/balance` отдаёт `checkinAt`/`checkinFrom`
  вместе с балансом, а `arCheckBalance` переносит их в `state` и дёргает
  `arRenderCheckinCard() + arSetNavCount()`. Без этого колонка 🎁 менялась только после
  перезагрузки страницы: хендлер патчил запись точечно (по одному полю баланса), а метки в
  ответе не было. `arCheckAllBalances` и `arPing` тоже перерисовывают карточку и счётчик —
  батч подтягивает метки целиком в `state.agentrouter`, а `live→dead` меняет зачёт подарков.
  Первый детект сопровождается тостом «🎁 отмечено: бонус забран».
- **Живой тикер** — тот же приём, что у Grok-кулдауна: дедлайн в `data-ar-checkin`, один
  общий `setInterval(…, 1000)` переписывает только текст. Формат — свой `arLeftFmt` (в том же
  `<script>`-блоке, что и рендер AR): `grokCooldownFmt` лежит в **другом** блоке, а
  `fmtDuration` не годится — в ней нет секунд, а последнюю минуту хочется видеть тикающей.
  Когда
  таймер дотикал — разово `renderAr() + arRenderCheckinCard() + arSetNavCount()`, чтобы
  `📦` стало `🎁` без F5. Карточка отдельная, а не строка в гейдже: `renderEnergyGauge`
  диффит по сигнатуре, и меняющийся каждую секунду текст заставлял бы её пересобирать
  рамку целиком (мигание).
- **Статуслайн** (`statusline-autoreger.sh`) считает `ar_ready` **вне** ветки
  `provider = agentrouter`: бонус лежит на всём пуле, знать про него надо и сидя на
  FreeModel. `checkinAt` пишется `toISOString()` → UTC фиксированной ширины, поэтому
  лексикографическое сравнение строк в `awk` **и есть** хронологическое — на аккаунт не
  нужен свой форк `date`. Границу считаем секундами от начала UTC-суток: `date -d "…-1:30"`
  ломается, когда граница раньше 03:00 и час уходит в минус. Оценка сознательно
  приблизительная (`live − забравшие`): аккаунт, который забрал и потом умер, занижает счёт
  на 1 — точную цифру считает дашборд, здесь важна не арифметика, а «пора идти».

### Кнопка «🌐 ЛК» — рефка для новых, баланс для рабочих (общее для ar/go/tb)

- `POST /api/{ar,go,tb,jw}/session/open {id}` → `handle{Ar,Go,Tb,Jw}SessionOpen`: спавнит
  `<provider>/open-session.js <label> <mode>` detached + `unref()`, видимый Chromium
  с **персональным профилем** `<provider>/profiles/<label>/` (`label = acct_<id>` —
  стабильный, смена ключа и переименование не рвут профиль).
  `launchPersistentContext` сам пишет куки+localStorage+GitHub-OAuth на диск.
- **`mode` считает сервер по ключу аккаунта** (`isRealKey()` — настоящий ключ у всех
  NewAPI-провайдеров это `sk-` + 48):
  - ключа нет (заглушка `no-key-…`) → `register` → **реф-ссылка владельца**:
    `agentrouter.org/register?aff=oUm3`, `gorouter.app/sign-up?aff=dzj0`,
    `tabitoken.com/sign-up?aff=cUG3`, `api.justwoker.icu/sign-up?aff=IFYf`;
  - ключ есть → `console` → страница баланса: `agentrouter.org/console/topup`
    (там же чек-ин +$25), `gorouter.app/wallet`, `tabitoken.com/wallet`,
    `api.justwoker.icu/wallet`.
  - **AgentRouter, `mode=checkin`** приходит с фронта (кнопка 🎁) и перебивает расчёт по
    ключу: разлогин + страница входа, чтобы забрать суточные +$25 — см. подраздел выше.
  - `mode` уходит в ответ (`{mode}`) и в `logLine` — дашборд по нему выбирает тост,
    в Server Logs видно `session/open: … mode=register|console`.
  - При запуске скрипта руками режим по умолчанию `auto`: чистый профиль = `register`.
    Импортированный share-код всегда `console` — аккаунт друга уже зарегистрирован.
- **Реф-ссылки захардкожены в двух местах** (править парой): `REGISTER_URL` в
  `<provider>/open-session.js` и `href` в шапке/футере вкладки `proxy-dashboard.html`
  (заголовки вкладок ведут на регистрацию по рефке, а не на корень сайта — чтобы
  новый пользователь дашборда регистрировался по рефке владельца).
- **Порядок навигации при регистрации** (`openRegisterViaRef`, переписан 2026-08-18): на
  happy path — **одна** навигация по реф-ссылке. Реф-код все три сайта (NewAPI) держат в
  `localStorage.aff` и сажают его с первого захода (проверено в логе: `aff=dzj0` через 4с
  после старта), а страница регистрации на чистом профиле рисуется без прогрева корня.
  Прежняя схема «рефка → корень → рефка» давала ~11 секунд метания страницы, которое
  пользователь видел как «дрочь», и рвала OAuth-state, если сайт сам уезжал на GitHub-вход.
  Корень прогревается **только** если код с первого раза не осел, и заход прерывается,
  как только URL ушёл на `github.com` (`↪️ сайт сам ушёл на GitHub-вход`). Лог: `🤝 реф-код
  сохранён в профиль: aff=…` (или `…со второй попытки`).
- **После GitHub-логина — `settleAfterLogin()`**: сайт часто отвечает
  «failed to get user information», и лечится это обновлением страницы. Скрипт сам делает
  `reload`, проверяет текст ошибки на странице и до двух раз перезаходит по реф-ссылке.
  Если ошибка осталась — честно пишет «обнови страницу вручную (F5)», а не рапортует успех.
  Ветка `register` ждёт логина **независимо от свежести профиля**: упавшая первая попытка
  оставляет профиль непустым, а аккаунт — всё ещё без ключа.
- Dedup: `{ar,go,tb}LkPids` (label → pid), повторный клик при живом pid → `{already:true}`,
  второй браузер не плодится.
- **HTTP-кеш профиля выключен (`disableHttpCache`, 2026-08-17)** — иначе один-единственный
  404 на бандл SPA (`/assets/index-<hash>.js`, деплой сайта или затык WAF) оседает в кеше
  профиля навсегда: браузер открывается, логин и куки живые, а страница **белая** на каждом
  открытии (поймано на `lovingfairy`/`lankymapping`; с `Network.setCacheDisabled` тот же
  профиль отрисовал баланс сразу). Ставится через CDP на первую вкладку и на все новые
  (`context.on('page')`), профиль/сессию не трогает. Чистить `Default/Cache` руками не надо.
- **`reportRender(page)`** после захода в консоль пишет в Server Logs
  `✅ страница отрисовалась` либо `⚠️ белый экран: SPA не поднялась` — белый экран больше
  не выглядит как «успешно открыл». Проверка: `#root` набрал >200 символов за 15с.
- **GoRouter, регистрация: ответ сайта вместо «дрочи» (2026-08-17)** — `gorouter/open-session.js`
  разбирает, что сайт написал на странице (`SITE_ERRORS` + `siteError()`), а не ждёт молча:
  - `failed to fetch git token` — GitHub-код одноразовый, а `settleAfterLogin()` делал `reload`
    **на колбэке** `/oauth/github?code=…` и тратил его второй раз. Теперь на колбэке
    (`OAUTH_CALLBACK_RE`) вместо F5 уход на `CONSOLE_URL`; в логе — «code уже потрачен,
    жми "Продолжить с GitHub" заново».
  - `State parameter is empty or mismatched` (сайт отдаёт 403 на `/api/oauth/github`, проверено) —
    состояние OAuth рвали лишние навигации: `openRegisterViaRef()` больше **не перебивает**
    редирект, если страница сама уехала на `github.com`.
  - **Регистрация закрыта** (`new registration disabled by administrator` / `管理员关闭了新用户注册` /
    русская локаль) — `terminal: true`: скрипт печатает «❌ регистрация закрыта администратором»
    и не висит 10 минут в `waitForLogin`, браузер оставляет открытым с ответом сайта.
    `waitForLogin()` теперь возвращает `{ok, err}`.
- `stdio: 'pipe'` + ретрансляция stdout/stderr скрипта в `logLine()` — ошибки видны в Server Logs.

### Адрес прогона и SOCKS-мост (AgentRouter, 03.12.2026; повторно 13.12.2026)

- Адрес на весь прогон берётся из пула ДО спавна окна (`arTakeAddress` → `rotateFor`); нет
  адреса — окно не поднимается. Ребёнок получает его разовым файлом
  `routing/runtime/ar-proxy/<label>.json` (`{proxy:{server,username,password}}`) и съедает
  файл при чтении: ни аргументом, ни через env — список процессов виден с паролем.
- **Chromium не умеет SOCKS5 с логином/паролем** — такое он молча игнорирует и уходит
  напрямую. Поэтому для SOCKS с кредами `browserProxyFor()` в `agentrouter/open-session.js`
  поднимает локальный HTTP-мост `routing/lib/socks-bridge.js` (слушает только `127.0.0.1`,
  наружу — SOCKS5 с кредами) и отдаёт браузеру `http://127.0.0.1:<port>`.
- Регрессы: `tools/check-checkin-proxy.js` (мост, а не отказ), `tools/check-proxy-mapping.js`.
- 🪤 Правка жила только в рабочем дереве и 13.12 была снесена откатом файлов — код 7
  вернулся. Если снова откатывают, симптом тот же: `идёт через socks5://…` и сразу `код 7`
  без лога прогона (отказ срабатывает раньше, чем создаётся файл лога).
- Граница: срок жизни сессии провайдера 120 минут (`time-120`); истёкшая сессия не даёт
  соединения, и мост это не лечит.

### Аккаунт без ключа (`status: no_key`) — общее для ar/go/tb

Регистрация у всех трёх ручная через GitHub, и ключ появляется только после неё.
Поэтому `POST /api/{ar,go,tb}/add` принимает **пустой `api_key`**: вместо ключа кладём
уникальную заглушку `makeNoKeyStub()` = `no-key-<base36>` (уникальность обязательна —
`api_key` служит идентификатором в кликах активации/баланса, а `add` отбивает дубли).
Ответ `{ok, id, noKey}`; дашборд при `noKey` сразу открывает 🌐 → регистрацию по рефке.

- `add` → `status: 'no_key'`; `set-key` с настоящим `sk-…` снимает `no_key` → `unknown`.
- Guard'ы в одном месте на провайдера: `{ar,go,tb}Probe()` → `'no_key'`,
  `{ar,go,tb}Balance()` → `{status:'no_key'}`. Это закрывает сразу батчи
  `?probe=1`/`?balance=1`, `ping`, `balance`, `set-grant`, `add-bonus`, `add-referral` —
  иначе заглушка летела в `/v1/models`, получала 401 и красила свежий аккаунт в 🔴 DEAD.
- `{ar,go,tb}ApplyBalance()` при `no_key` не ставит `balanceError` и `balanceCheckedAt`:
  иначе гейдж пула зажигал «⚠ ошибка чека».
- `activate` на безключевом аккаунте → 400 (иначе заглушка уехала бы в
  `~/.claude/{ar,gorouter,tabi}-active-key.txt` и положила активный бэкенд).
- UI (`renderAr/renderGo/renderTb/renderXp`): вместо кнопки-ключа плашка «🔑 получи API-ключ
  после регистрации», статус `⚪ нет ключа`, баланс `—`, кнопки 📋/🤝/🩺 скрыты
  (остаются 🔑 ✏️ 🌐 🗑 🔗). Клиентский `isRealKey()` — зеркало серверного.
  Старые заглушки, вписанные руками (`"1"`, `"2"`, `"3"`), под правило попадают
  автоматически — миграция данных не нужна.
  Плашка — **`noKeyCell(onclick)`**, кликабельна целиком и вызывает то же, что кнопка 🔑
  (`{ar,go,tb,xp}SetKey`): у безключевого аккаунта это единственное осмысленное действие,
  а тянуться мышью через всю строку к иконке 6×6 px незачем. Одна функция на 4 вкладки;
  была константа `NO_KEY_CELL` без обработчика.

---

## GoRouter (go) — GitHub-вход, SSE keepalive :20156

Пул в `routing/gorouter-sessions.json`. Активация/работа — через **SSE keepalive `:20156`**
(второй экземпляр `keepalive-proxy.js`, форвард в `https://gorouter.app`, режет `[1m]`-суффиксы,
count_tokens fallback, держит SSE-паузы thinking-моделей). Ключ пишется литералом в
`ANTHROPIC_AUTH_TOKEN`, модель из `~/.claude/gorouter-active-model.txt`.

- **GitHub-вход в консоль** — `gorouter/open-session.js` (персональный профиль
  `gorouter/profiles/<label>/`), там же чек-ин бонуса. Ключа нет → открывается
  регистрация по рефке `gorouter.app/sign-up?aff=dzj0`, есть → `gorouter.app/wallet`
  (см. «Кнопка 🌐 ЛК» и «Аккаунт без ключа» в разделе AgentRouter).
- **Баланс** — `balance = grant + bonus − spent`. Сервис отдаёт только `total_usage` (центы).
  База выдачи `GO_DEFAULT_GRANT = 70`, шаг бонуса `GO_BONUS_STEP = 5` (кнопка «+5»),
  ручная выдача `grantManual` (✏️). Кеш: `spent/grant/bonus/balance/balanceCheckedAt` прямо
  в `gorouter-sessions.json` (`goBalance()` / `goApplyBalance()`).
- **Маппинг claude-тиров** — `routing/gorouter-modelmap.json`, применяется keepalive по mtime.
- **Share / import** — `gorouter/share-session.js` (🔗) / импорт из буфера (📥).
  Код = `base64url(JSON { v:1, provider, email, name, api_key, meta, session })`, где
  `meta` — цифры аккаунта (`grant/grantManual/grantSource/bonus/spent/balance/status/
  accessUntil/balanceCheckedAt/created/referral`), поэтому у получателя аккаунт появляется
  с той же выдачей и балансом, а не пустым. Белый список `SHARE_META_FIELDS` в
  `transparent-proxy.js` (общий для ar/go/tb): `active/id/api_key/ghId` из чужого кода
  не применяются. `v` остаётся `1` — поле аддитивное, старые дашборды его игнорируют.
  Клиент всегда показывает код в окне `#share-code-modal` (авто-копия ненадёжна: код
  приходит через ~7 с после клика, user gesture к тому моменту истёк).

---

## Tabi Token (tb) — GitHub-вход, SSE keepalive :20155

Пул в `routing/tabi-sessions.json`. Активация/работа — через **SSE keepalive `:20155`**
(как gorouter, форвард в `https://tabitoken.com`, БЕЗ `/v1` на корне usage). Ключ литералом
в `ANTHROPIC_AUTH_TOKEN`, модель из `~/.claude/tabi-active-model.txt`.

- **GitHub-вход в консоль** — `tabi/open-session.js` (профиль `tabi/profiles/<label>/`).
  Ключа нет → регистрация по рефке `tabitoken.com/sign-up?aff=cUG3`, есть →
  `tabitoken.com/wallet` (см. «Кнопка 🌐 ЛК» и «Аккаунт без ключа» у AgentRouter).
- **Баланс** — `balance = grant + bonus − spent`. Дефолт выдачи `TB_DEFAULT_GRANT = 100`,
  реф-бонус `TB_BONUS_STEP = 20` за приведённого, ручная выдача `grantManual` (✏️).
  Кеш в `tabi-sessions.json` (`tbBalance()` / `tbApplyBalance()`).
- **Маппинг claude-тиров** — `routing/tabi-modelmap.json`, применяется keepalive по mtime.
- **Share / import** — как у gorouter.

---

## XPeach (xp) — New-API «🍑 Code», SSE keepalive :20157

Пул в `routing/xpeach-sessions.json`. Активация/работа — через **SSE keepalive `:20157`**
(четвёртый экземпляр `keepalive-proxy.js`, форвард в `https://xpeach.codes`, БЕЗ `/v1`).
Ключ литералом в `ANTHROPIC_AUTH_TOKEN`, модель из `~/.claude/xpeach-active-model.txt`.

Разведка живыми пробами 2026-08-18 (`/api/status`, `/v1/models`, `/v1/messages`,
`/api/user/auth/refresh`) — вкладка сделана **клоном Tabi**, потому что все ключевые
свойства совпали:

| Свойство | Значение | Следствие |
|---|---|---|
| Схема New-API | кука `new_api_refresh` на пути `/api/user/auth` → JWT | `HOST_AUTH['xpeach.codes']='jwt'`, как tabitoken rc.23 |
| Anthropic-эндпоинт | `/v1/messages` → **200** (haiku ответил) | keepalive форвардит claude-* нативно, конвертер `:20132` не нужен |
| `quota_per_unit` | 500000 (стандарт) | арифметика `newapiBalance()` без правок |
| Валюта | `custom_currency_symbol: 🍑`, `custom_currency_exchange_rate: 1` | цифра та же, что была бы в $ — меняется **только символ** |
| Живость ключа | `/dashboard/billing/usage` на корне → `total_usage` (центы) | как у ar/go/tb |
| Чек-ин | `checkin_enabled: false` | кнопки «+$25» нет |
| Вход | GitHub OAuth + passkey + Google + email/пароль (`email_verification`, turnstile) | `xpeach/open-session.js` идёт GitHub-путём |

- **Валюта 🍑 в UI** — `newapiBalanceCell(s, kJ, prov, sym)` получил четвёртый
  необязательный параметр (дефолт `'$'`), вкладка передаёт `XP_SYM = '🍑'`. Форк общей
  ячейки ради символа делать не стали: курс к единице квоты тот же, врать долларом —
  единственное, чего нельзя. В «Общий запас» цифры складываются без пересчёта.
- **GitHub-вход в консоль** — `xpeach/open-session.js` (профиль `xpeach/profiles/<label>/`).
  Ключа нет → регистрация по рефке `xpeach.codes/sign-up?aff=0lre`, есть →
  `xpeach.codes/console/topup` (см. «Кнопка 🌐 ЛК» и «Аккаунт без ключа» у AgentRouter).
  Маршруты взяты из бандла SPA (`/static/js/index.<hash>.js`), не угаданы: там же
  `/console/token` — страница, где берётся сам ключ.
- **Каталог 32 модели.** 8 claude (`claude-fable-5`, `opus-4-6/4-7/4-8/5`, `sonnet-4-6/5`,
  `haiku-4-5-20251001`) помечены `anthropic+openai` — ходят через keepalive. Остальные
  (grok-*, gpt-5.x, `gpt-image-*`, `grok-imagine-video`) — `openai`-only, на вкладке
  помечены бейджем `openai`: keepalive их не отдаст. Владелец каталога — китайский
  реселлер (`owned_by: Claude｜Max 号池`).
- **Резерв «угадать грант»** — `XP_DEFAULT_GRANT = 10`, `XP_GRANT_STEP = 10` (выдача
  нового аккаунта 10 🍑). Работает только когда точная цифра недоступна.
- **Маппинг claude-тиров** — `routing/xpeach-modelmap.json`, применяется keepalive по mtime.
  **Дефолт — «как есть» (все три тира пустые)**, и это принципиально: клон Tabi унёс с собой
  и его маппинг (`opus → claude-opus-5`), из-за чего вкладка молча подменяла выбранную в
  списке модель на ту, которой на шлюзе нет канала. Пустое значение → `tierTargetFor()`
  отдаёт `null` → наверх уходит ровно выбранная модель. Ставить цель — только осознанно:
  маппинг **перебивает** выбор модели, а не дополняет его.
- ⚠️ **`claude-opus-5` на xpeach.codes нерабочая.** Каталог её показывает, канала под неё в
  группе `Claude｜Max 号池` нет: сперва `403 {"type":"bad_response_status_code","message":
  "Insufficient account balance"}`, после того как New-API отключил канал за hard-ошибку —
  `500 分组 Claude｜Max 号池 下模型 claude-opus-5 的可用渠道不存在` (живые пробы 2026-08-19, 2/2).
  **`Insufficient account balance` — это счёт РЕСЕЛЛЕРА внутри канала, а не наши 🍑**: та же
  проверка при живом ключе даёт `gpt-5.4-mini` → 200, `/dashboard/billing/usage` →
  `total_usage: 0`. Живые claude-модели, TTFB 3–5 с: `opus-4-8`, `opus-4-7`, `opus-4-6`,
  `sonnet-5`, `fable-5`, `haiku-4-5-20251001`; `sonnet-4-6` висел >90 с. Разовый таймаут на
  40 с — холодный канал, а не смерть (с `-m 90` те же модели отдают 200).
  На вкладке битые модели перечислены в `XP_DEAD_MODELS` (`proxy-dashboard.html`): бейдж
  `💀 нет канала` в списке моделей и в селектах маппинга + `confirm()` при попытке применить.
  Побочное: 403 с текстом `balance` не попадает в `RETRY_NO` прокси (там `billing|quota`),
  поэтому мёртвый канал ретраится `maxAttempts` раз — ~3.5 с пустой молотилки на запрос.
- **Share / import** — как у tabi/gorouter (`provider: 'xpeach'` в payload).
- ⚠️ **`:20157` НЕ в списке KILLPORT** у `start-switcher.bat` / `restart-dashboard.bat` —
  ровно как `:20155`/`:20156`/`:20158`. Автоспавна у них нет (boot-спавнится только `:20133`),
  поэтому убийство порта оставило бы активный бэкенд без слушателя. Рестарт — кнопкой
  в Health или `keepalive-restart.ps1 -Port 20157`.
- ⚠️ **В статуслайне правило `:20157` стоит ДО catch-all Custom-конвертеров**
  (`*localhost:2015[0-9]*` → `custom`), иначе xpeach определялся бы как Custom.

---

## JustWoker (jw) — New-API «JustDoWork», SSE keepalive :20158

Пул в `routing/justwoker-sessions.json`. Активация/работа — через **SSE keepalive `:20158`**
(пятый экземпляр `keepalive-proxy.js`). Ключ литералом в `ANTHROPIC_AUTH_TOKEN`, модель из
`~/.claude/justwoker-active-model.txt`. Вкладка сделана **структурной копией GoRouter**:
та же панель New-API, тот же механизм `spent` из `/dashboard/billing/usage`, тот же
GitHub-вход, те же кнопки. Отличаются адреса, реф-код и три вещи ниже.

Разведка живыми пробами 2026-08-22 (`/api/status`, `/v1/models`, `/v1/messages`,
`/dashboard/billing/usage`, `/api/user/self`):

| Свойство | Значение | Следствие |
|---|---|---|
| Панель | New API (QuantumNous), `system_name: "JustDoWork"`, за Cloudflare | вся механика New-API применима без правок |
| Anthropic-эндпоинт | `POST /v1/messages` → **200** с живым ответом Claude | keepalive форвардит claude-* нативно, конвертер не нужен |
| Двойной `/v1` | `POST /v1/v1/messages` → **404** | 🪤 апстрим keepalive = **корень** `https://api.justwoker.icu` |
| Каталог | **только opus**: `claude-opus-5`, `claude-opus-5-thinking`, `claude-opus-4-8`, `claude-opus-4-8-thinking` | тир-карта обязана уметь `opus`, иначе пина модели нет и CC стартует на 200k |
| Расход | `GET /dashboard/billing/usage` → `{"object":"list","total_usage":0}` | `spent` считается как у GoRouter |
| Точный баланс | `GET /api/user/self` по Bearer → **401** | нужны куки профиля, как у остальных четырёх |
| Регистрация | `github_oauth: true`, `password_register_enabled: false` | только GitHub, email/пароля нет вообще |
| Возраст гитхаба | `github_minimum_account_age_days: 365` | ⚠️ свежие аккаунты из менеджера сайт **отвергает** |
| Чек-ин | `checkin_enabled: true`, бонус **случайный** (мин/макс квота) | колонки и кнопки «+N» нет, как у GoRouter |
| Апстрим шлюза | в ответе `usage.kiro_credits` | под капотом Amazon Kiro |

- 🪤 **База для Claude Code — БЕЗ `/v1`.** `JW_UPSTREAM = 'https://api.justwoker.icu'`, а
  `/v1` живёт отдельной константой `JW_BASE_URL` и используется **только листингом моделей**
  (`GET /v1/models`). Перепутать легко, а симптом непрозрачный: keepalive сам добавляет
  `/v1/messages`, и с базой `…/v1` получается `/v1/v1/messages` → 404 на каждый запрос CC.
- ⚠️ **GitHub-аккаунту нужен год.** Единственный шлюз с таким требованием: панель отдаёт
  `github_minimum_account_age_days: 365`, то есть купленные в менеджере свежие гитхабы тут
  не проходят, и это **ответ сайта, а не баг** `open-session.js`. Скрипт распознаёт такой
  отказ (`SITE_ERRORS`, код `gh_age`) и печатает объяснение, но **не** считает его
  терминальным: точная формулировка бэкенда по исходнику new-api не сверена, а ложное
  срабатывание не должно рубить живую регистрацию.
- **GitHub-вход в консоль** — `justwoker/open-session.js` (профиль
  `justwoker/profiles/<label>/`). Ключа нет → регистрация по рефке
  `api.justwoker.icu/sign-up?aff=IFYf`, есть → `api.justwoker.icu/wallet` (роут проверен по
  бандлу панели, это алиас `/console/topup`).
- **Хост с поддоменом обязателен везде** — `api.justwoker.icu`, потому что голый
  `justwoker.icu` не резолвится. Это касается `NEWAPI_PROFILE_DIRS`, `MONEY_GW`,
  `GW_BY_HOST` в `keepalive-proxy.js` и `FLAT_RATE_HOSTS`. Отдельная ловушка для
  диагностик (`tools/mac-*-probe.js`): искать куки профиля по первой метке хоста нельзя —
  она `api`, поэтому у записи есть отдельный `token: 'justwoker'`.
- **Баланс** — `balance = grant + bonus − spent`. База выдачи `JW_DEFAULT_GRANT = 10`,
  шаг `JW_GRANT_STEP = 5`, ручная выдача `grantManual` (✏️). Кеш — в
  `justwoker-sessions.json` (`jwBalance()` / `jwApplyBalance()`).
- **Маппинг claude-тиров** — `routing/justwoker-modelmap.json`, применяется keepalive по
  mtime. В каталоге только opus, поэтому пустым его оставлять нельзя: без `opus` в карте
  `resolveCcModel()` не пинит модель и Claude Code уезжает на 200k (это ловит
  `node tools/check-1m.js`).
- **Share / import** — как у gorouter (`provider: 'justwoker'` в payload).
- ⚠️ **`:20158` НЕ в списке KILLPORT** у `start-switcher.bat` / `restart-dashboard.bat` —
  ровно как `:20155`–`:20157`. Рестарт — кнопкой в Health или
  `keepalive-restart.ps1 -Port 20158`.
- ⚠️ **В статуслайне правило `:20158` стоит ДО catch-all Custom-конвертеров**
  (`*localhost:2015[0-9]*` → `custom`), иначе JustWoker определялся бы как Custom.
- **Регресс на полноту копии** — `node tools/check-justwoker.js`: статически (без сети и без
  запущенного дашборда) сверяет множества констант, хендлеров, роутов, id элементов и всех
  реестров с эталоном `go`. Проверка «на каждый `/__switch/api/go/…` есть парный
  `/__switch/api/jw/…`» — ключевая: забытый роут выглядит как кнопка, которая молча ничего
  не делает.

---

## TrueSOTA (ts) — sub2api, SSE keepalive :20160 · заведена 2026-08-25

Седьмой шлюз и **первый не на New-API**. Под `true-sota.com` — открытый
[**sub2api**](https://github.com/Wei-Shaw/sub2api) (Go+Vue, LGPL-3.0): он берёт квоту
ПОДПИСОК (Claude, Codex, Gemini, Grok, Antigravity) и раздаёт её как API-ключи. Пул в
`routing/truesota-sessions.json`, активный ключ/модель — `~/.claude/truesota-active-*`,
работа через SSE keepalive `:20160` (в `ANTHROPIC_AUTH_TOKEN` уезжает `dummy`).

> [!WARNING] Рабочих моделей ДВЕ: `claude-opus-5` и `claude-opus-5-thinking`
> Остальные 16 из каталога шлюз обслуживает **реселлом Kiro**: подставляет свой
> системный промпт (префикс 4.1–6.9к токенов на тривиальном запросе), а наш `system`
> до модели не доезжает. Замер 25.08 на `system: «тебя зовут NAIL-7»`:
> `sonnet-4-6`, `sonnet-5`, `opus-4-5/4-6/4-7/4-8`, `haiku-4-5` отвечают «My name is
> Kiro» — и то же самое, когда инструкция уехала в сообщение пользователя;
> `claude-opus-5` отвечает «NAIL-7», держит роль («ORACLE-9, yes.») и корректно
> возвращает `tool_use` с id `toolu_bdrk_…`, то есть идёт каналом через Bedrock.
> 🪤 Коварство: непригодные модели отвечают **200** и вызывают инструменты — со
> стороны это «модель тупит», а не поломка шлюза. Поэтому `truesota-modelmap.json`
> **opus-only во всех трёх тирах** (пустой тир роняет запрос без ретрая), каталог в
> UI помечает непригодные (`systemHonored: false`), а `set-model` пишет предупреждение
> в лог. Это же отличает TrueSOTA от [SeekAi](#seekai-sk--new-api-seekai-sse-keepalive-20159--легаси-с-2026-08-24):
> там непригодны были ВСЕ модели, здесь — все кроме opus-5, поэтому вкладка живая.

Что устроено иначе, чем у пяти New-API-вкладок (замеры 2026-08-25):

| Свойство | New-API (go/tb/jw/…) | TrueSOTA (sub2api) |
|---|---|---|
| Панель | `/api/*`, `GET /api/status` отдаёт конфиг | `/api/v1/*`, `/api/status` → **404**; конфиг в `/api/v1/settings/public` |
| Вход | кука `session` либо `new_api_refresh` | **JWT в localStorage** (`auth_token` + `refresh_token`), обмен `POST /api/v1/auth/refresh` |
| Баланс | кошелёк: `quota − used_quota` из `/api/user/self` | остаток **квоты**: лимит ключа (`/keys`) либо самое узкое окно подписки (`/subscriptions/summary`) |
| Ключ | берёшь глазами в вебе, вставляешь 🔑 | **`POST /api/v1/keys` отдаёт ключ целиком** → кнопка 🔑➕ заводит его сама |
| Модуль | `routing/lib/newapi-account.js` | `routing/lib/truesota-account.js` |
| Регистрация | `/sign-up?aff=` | `/register?aff=` (Vue кладёт код в localStorage `aff`, дальше он уезжает в `complete-registration` полем `aff_code`) |

Отсюда две ручки, которых нет у других вкладок: `POST /api/ts/key-create` (снять токен
с профиля → создать ключ → вписать в пул → сразу посчитать квоту) и `GET /api/ts/token`
(жив ли вход: `/auth/me`, подписки, число ключей). Разделение важно: **ключ и вход —
независимые факты**, ключ живёт месяцами после истечения токена панели.

🪤 **Токен снимается только при ЗАКРЫТОМ браузере аккаунта.** localStorage лежит в
leveldb профиля, поэтому модуль поднимает тот же профиль headless на 2–3 секунды и
читает его страницей. Открытое окно ЛК держит профиль исключительно — ответ в этом
случае прямо просит закрыть окно, а не «токен не найден» (иначе владелец идёт открывать
ЛК ещё раз и держит замок дальше — та же петля, что описана у `newapi-account.js`).

Регистрация: `registration_enabled: true`, `github_oauth_enabled: true`,
`turnstile_enabled: true`, `invitation_code_enabled: false`, почта — только домены из
белого списка (`@gmail.com`, `@qq.com`, `@foxmail.com`, `@linux.do`, `*.edu.cn`…).
Поэтому путь один: **GitHub-вход руками**, авто-заведения (⚡) у вкладки нет намеренно.
Дефолтного реф-кода владельца **нет** — аккаунта на шлюзе не было, а выдуманный код это
молча потерянный реф; `url('truesota')` отдаёт корень, свой код вписывается через 💩 в
«Настройках».

Регресс полноты вкладки: `node tools/check-truesota.js` (93 проверки, сети не нужно).

---

## KKtoken (kk) — New-API «KKtoken AI» поверх Kiro, SSE keepalive :20161 · заведена 2026-08-31

Восьмой шлюз и **второй Kiro-реселл, который оказался пригоден**. Панель под
`kktoken.cc` — New API `v1.0.0-rc.25` (`x-oneapi-request-id` на каждом 200,
`/api/status` → `system_name: "KKtoken AI"`, `quota_per_unit: 500000`,
`usd_exchange_rate: 7.3`), апстрим — **Amazon Kiro** (`kiro_credits` в `usage`).
Структурная копия вкладки GoRouter: пул `routing/kktoken-sessions.json`, активный
ключ/модель `~/.claude/kktoken-active-*`, работа через SSE keepalive `:20161`
(в `ANTHROPIC_AUTH_TOKEN` уезжает `dummy`).

> [!WARNING] Каждый четвёртый `POST /v1/messages` — пустой 403
> Замер 31.08: 20 запросов подряд → отказы на позициях **4, 8, 12, 16, 20**; с паузой
> 6 с картина та же (4 и 8); параллельно — 2 из 8. У отказа `Content-Length: 0`,
> `Content-Type: application/octet-stream`, `Server: cloudflare` и **нет**
> `x-oneapi-request-id`, то есть до бэкенда one-api запрос не доехал; приходит быстро,
> 0.8–0.9 с против 2–3 с у нормального ответа. Похоже на круговой перебор четырёх
> апстримов, из которых один мёртв.
> ✅ **Ретрай лечит полностью:** 12 логических запросов → 12/12, четыре лишние попытки,
> ноль потерь, вторая попытка ни разу не понадобилась дважды. Отдельного кода не
> потребовалось — `shouldRetryStatus` в `keepalive-proxy.js` уже включает 403. Отсюда и
> активация через мост: прямой `baseUrl` отдавал бы каждый четвёртый отказ в лицо CC.
> ✅ **Пинг ключа флап не задевает:** `GET /v1/models` — 16/16 `200`, битый ключ 8/8
> `401`, поэтому `kkProbe` (копия `goProbe`, где `401|403 → dead`) живой ключ мёртвым
> не помечает.
> 🪤 **Запрещённая модель отдаёт ТАКОЙ ЖЕ пустой 403.** `claude-sonnet-5` и `gpt-5` —
> 403 в шести попытках из шести. Отличить «модели нет» от флапа по ответу нельзя;
> вывод про модель делать только после 3–6 повторов.

Каталог токена — **ровно четыре модели, все Opus**: `claude-opus-5`,
`claude-opus-5-thinking`, `claude-opus-4-8`, `claude-opus-4-8-thinking`, у всех
`supported_endpoint_types: ["anthropic","openai"]`, и оба протокола работают. Поэтому
`kktoken-modelmap.json` **opus-only во всех трёх тирах** (`opus → claude-opus-5`,
`sonnet` и `haiku` → `claude-opus-4-8`): пустой тир роняет запрос без ретрая.
🪤 Суффикс `-thinking` почти декоративный — блоки `thinking` с подписью приходят и без
параметра `thinking`, разница между id около 90 входных токенов префикса.

✅ **Наш системный промпт шлюз исполняет** — тот тест, на котором похоронены SeekAi и
16 моделей TrueSOTA. Метка в `system` («тебя зовут NAIL-7») возвращается как `NAIL-7`,
та же инструкция в сообщении пользователя тоже, а с ролью CLI-агента и `tools` шлюз
отвечает в роли и зовёт `Bash` (`stop_reason: tool_use`). Тулзы работают полностью:
`tool_use` с распарсенным объектом в `input`, round-trip с `tool_result`, два вызова в
одном ходу, тулзы в стриме с `content_block_start`/`input_json_delta`, OpenAI-форма
`tool_calls`. На прямой вопрос о себе модель говорит «I'm Claude, an AI agent from AWS».

Три вещи, которые ломают ожидания и на которые нельзя опираться:

| Что | Как ведёт себя | Следствие |
|---|---|---|
| `max_tokens` | **игнорируется**: на 5 приходит 681 токен и `stop_reason: end_turn` | расход сверху не ограничить; пинг тир-карты стоит 0.2 кредита вместо 0.03 |
| `tool_choice` | молча выбрасывается: `200`, обычный текст, ноль блоков | принудительный вызов тулзы невозможен, обнаружить — только по отсутствию блока |
| кеш промпта | полей `cache_read_input_tokens`/`cache_creation_input_tokens` в `usage` НЕТ вовсе | повтор идентичного запроса дешевле на ~40%, но счётчик экономии покажет ноль |

Деньги: `cost = kiro_credits × 0.02` ровно, во всех замерах. Пол — **около 6850 входных
токенов на любой запрос** (инжектируемый системный префикс Kiro), это $0.0006 даже за
односложный ответ. Маржинально вход ≈ **$0.14/M**, выход ≈ **$6–9/M** — против прайса
Anthropic на Opus ($15 / $75) это ~100× дешевле по входу и ~10× по выходу. Линейной
формулой от полей `usage` расход не восстанавливается: два одинаковых запроса с
`input_tokens: 9804` дали 0.0694 и 0.0424 кредита — считается по числам, которых в
`usage` нет (скрытые thinking-токены). Поэтому `kktoken.cc` внесён в `FLAT_RATE_HOSTS`
(`maxHedges: 0`), хотя тариф не плоский: брошенный дубль апстрим досчитывает за наши
деньги, а `max_tokens` его не обрежет.

Баланс: `GET /v1/dashboard/billing/usage` → `{"total_usage": …}` в центах — это только
**расход**. Остатка ключом не отдают вовсе (`/api/user/self` с Bearer от `sk` → 401,
`/v1/credits` → 404, лимиты в `/v1/dashboard/billing/subscription` фальшивые
`100000000`), поэтому точная цифра — из `/api/user/self` куками профиля, как у остальных
New-API-вкладок. ⚠️ `HOST_AUTH['kktoken.cc']` поставлен `jwt` **предположением** (у этого
поколения New API так) и не проверен живым входом: `POST /api/user/auth/refresh` без кук
отдаёт 403, а у kktoken 403 неинформативен. Проверить первым логином — промах в эту
сторону молча роняет точный баланс в «угадать грант».

Гранта у шлюза нет: панель платная, бонуса при регистрации не заявлено. Поэтому
`KK_DEFAULT_GRANT = 5` / `KK_GRANT_STEP = 5` — резерв просто округляет расход вверх до
$5 и честно светится бейджем `~`. Врать про $70, как шлюзы с грантом, здесь нельзя:
авторотация предпочла бы такой аккаунт живому.

Регистрация: `github_oauth: true`, `turnstile_check: true` — поэтому путь один,
**GitHub-вход руками**, авто-заведения (⚡) у вкладки нет намеренно. Реф-код владельца —
`Sog2`, форма ссылки `https://kktoken.cc/sign-up?aff=Sog2`.

Регресс полноты вкладки: `node tools/check-kktoken.js` (сети не нужно).

---

## HCNsec (hn) — New API, 公益-шлюз 新疆幻城网安科技, SSE keepalive :20162 · заведена 2026-08-31

Девятый шлюз и второй за один день. Под `api.hcnsec.cn` — **форк New API**:
`x-oneapi-request-id` на ответах, тела ошибок `new_api_error`, живой `/api/setup`.
🪤 Версию форка по `/api/status` не определить — поле **пустое** (сборка без ldflags), то
есть трюк KKtoken («`v1.0.0-rc.25` → значит jwt-поколение») здесь не работает, поколение
придётся выяснять живым входом. Владелец домена — 新疆幻城网安科技, `system_name` —
«新疆幻城网安科技公益大模型安全网关», то есть шлюз заявлен как **公益, общественный и
бесплатный**. Наш токен в группе `default` (бесплатный тир), `quota_per_unit = 500000`,
`usd_exchange_rate = 7.3`, отображение квоты в CNY. Фронт — nginx за Tencent EdgeOne.

Пул в `routing/hcnsec-sessions.json`, активный ключ/модель — `~/.claude/hcnsec-active-*`,
работа через SSE keepalive `:20162` (в `ANTHROPIC_AUTH_TOKEN` уезжает `dummy`).

🪤 **Тег вкладки — `hn`, а НЕ `hc`.** `hc` занят HelpCoder: `HC_ACTIVE_KEY_FILE` →
`~/.claude/hc-active-key.txt` в `transparent-proxy.js` и `internal/dashboard-api.js`, плюс
ветка `helper.includes('hc-active-key.txt')` в определении активного бэкенда. «Поправить»
`hn` на `hc` по первым буквам домена = увести определение провайдера в легаси-пул, и
молча. Отсюда же `hn/balance` в статуслайне и `GW_BY_HOST['api.hcnsec.cn'] = 'hn'`
(`keepalive-proxy.js`) — хост **с поддоменом**, как у JustWoker: панель и API на одном
адресе, `hcnsec.cn` без `api.` не наш адрес вовсе.

Транспорт (живые пробы 2026-08-31):

| Проба | Ответ | Следствие |
|---|---|---|
| `POST /v1/messages` (`x-api-key` + `anthropic-version`) | **200**, `tools` работают, SSE корректный | keepalive форвардит нативно, конвертер не нужен; сам `anthropic-version` не обязателен |
| `POST /v1/chat/completions` | **200**, `tool_calls` работают | живы **оба** протокола |
| `supported_endpoint_types` из каталога | **не enforced**: `kimi-k3` заявлена `openai`-only и через `/v1/messages` работает штатно, включая `tool_use` | бейдж `openai` в UI — подсказка каталога, а не запрет |
| `POST /v1/messages/count_tokens` | **404** | 🪤 Claude Code не посчитает контекст через API — остаётся локальная оценка keepalive |
| `POST /v1/v1/messages` | **404** `Invalid URL` | апстрим keepalive = **корень** `https://api.hcnsec.cn` |
| `POST /messages` (без `/v1`) | 🔴 **200 с HTML-страницей** | потеря префикса отдаёт клиенту мусор вместо ошибки |

- 🪤 **База для Claude Code — БЕЗ `/v1`**, как у jw/sk/kk: `HN_UPSTREAM =
  'https://api.hcnsec.cn'`, а `/v1` живёт отдельной константой `HN_BASE_URL` и нужен
  **только листингу моделей** (`GET /v1/models`). Ту же пару значений держит
  `keepalive-restart.ps1` (`20162 = @{ UPSTREAM = 'https://api.hcnsec.cn'; … }`).
  Здесь ошибка опаснее, чем у соседей, и в обе стороны: лишний `/v1` даёт честный 404 на
  каждый запрос, а **потерянный** — 200 с HTML, то есть клиент получит «успешный» мусор,
  и в логах это не отказ.

### Баланс: ключом не читается вообще

Остаток **не отдаётся API-ключом ни одним из ~15 проверенных путей** (пробы 31.08), и это
не «ещё не нашли», а свойство токена:

- `GET /v1/dashboard/billing/subscription` → `hard_limit_usd = 100000000`. Это **sentinel**
  токена с unlimited-quota, а не лимит: цифра не сдвинулась после прожига 960 тыс. токенов.
- `usage.total_usage` **растёт**, но во внутренних quota-единицах (дельта 102 728 за те же
  960 тыс. токенов), в доллары не переводится, а даты в запросе игнорируются — то есть за
  период расход не выделить.
- Панельные `/api/user/self` и `/api/token/` на `Bearer sk-…` отвечают
  `Unauthorized, invalid access token` **под кодом 200**. 🪤 Ошибку здесь нельзя ловить по
  HTTP-коду: у соседей на этом месте честный 401, и скопированная проверка «`res.ok` →
  значит цифра пришла» примет отказ за данные.
- Приём с `预扣费额度失败`, которым остаток вытаскивают у других форков New-API
  (предоплатная проверка выдаёт «нужно N, есть M»), здесь **мёртв**: `max_tokens:
  99000000` проходит с кодом 200 — на unlimited-токене предоплаты нет.

**Решение владельца:** точная цифра берётся **куки-сессией профиля Chromium** через
`/api/user/self`, как канон GoRouter, а анкер ✏️ путём не считается. Арифметика
`grant + bonus − spent` тут вообще бессмысленна: у бесплатного 公益-тира нет ни выдачи в
долларах, ни цены запроса — считать нечего, поэтому «прикидка» не альтернатива кукам, а
пустое место. Отсюда и то, что `HN_GRANT_STEP` / `HN_DEFAULT_GRANT` в
`transparent-proxy.js` **нет намеренно** (путь TrueSOTA), прикидка выдачи прибита нулём
(`guessGrant: () => 0`), а в реестре `MONEY_GW` шлюз стоит обычной строкой
`hn: { tag: 'hcnsec', host: 'api.hcnsec.cn', … }` с `hnBalance` / `hnApplyBalance` поверх
общего `newapiBalance`.

⚠️ **Куками цифра тоже пока не пришла.** Живой замер 05.09: у аккаунта пула
`selfError: refresh: HTTP 404`, `balanceSource: unknown`, `balance: null`. Куки в профиле
есть — иначе ошибка была бы «нет профиля с куками», — а вот jwt-обмен
`POST /api/user/auth/refresh` отвечает **404**. Значит одно из двух: либо в профиле нет
живой сессии ЛК, либо панель не jwt-поколения и догадка
`HOST_AUTH['api.hcnsec.cn'] = 'jwt'` (`routing/lib/newapi-account.js`) неверна. Догадка
поставлена по набору флагов `/api/status` (есть `passkey_login`), версией сборки не
подтверждается — поле пустое, см. выше. Громкой ошибкой это не будет: путь выбирается по
содержимому профиля (есть кука `new_api_refresh` → jwt), таблица осталась подсказкой на
случай, когда профиля ещё нет. Закрывается первым живым логином в ЛК: цифра обязана
прийти из `/api/user/self`, а не из прикидки.

✅ **Расход читается, и адрес подтверждён живьём.** `spent` у аккаунта заполнен (замер
05.09) — то есть `GET /dashboard/billing/usage` **на корне** отвечает, и `/v1`-форма, на
которой сидит KKtoken, здесь не понадобилась. Открытый конец, висевший с 31.08, закрыт.

🪤 **Показывается в юанях, считается в долларах.** `/api/status` отдаёт
`quota_display_type: CNY` и `usd_exchange_rate: 7.3` (замер 05.09), поэтому
`newapi-account.js` кладёт рядом **добавочные** поля `balanceLocal` / `spentLocal` /
`grantedLocal`, а `balance` / `spent` / `granted` остаются долларовыми: на них построены
сортировка таблиц, сумма в шапке хаба и порог годности авторотации ($2). Вкладка рисует
сверху родную цифру панели (`¥`), под ней мелким `≈ $`. Курс **не захардкожен** — он
настройка панели и меняется её админом, поэтому берётся из `/api/status` на процесс
(`statusMeta`, кеш по хосту). Цвет «мало денег» считается по долларам: ¥ в 7.3 раза
крупнее и всегда выглядели бы зелёными. `null` остаётся `null` и на курс не умножается.
`custom_currency_*` панель заполнила «для галочки» (symbol `¤`, rate 1) — читаем, но в
расчёт не берём.

### Каталог: 13 моделей, годны четыре

Методика трёх запросов (`tools` → `tool_use`; метка в `system`; `input_tokens` на «hi») —
раздел SeekAi ниже и `wiki/meta/Debug Reference — приложения и сервисы.md`. Прогнана
поштучно по всем 13:

| Модель | Вердикт | Чем подтверждено |
|---|---|---|
| `kimi-k3` | ✅ верх тир-карты | держит наш `system`, отдаёт `tool_use`/`tool_calls`, замыкает круг `tool_use → tool_result`; честно называет себя `moonshotai/kimi-k3` в 16 запросах из 16, медиана 1.4 с. Цена: ≈85 токенов чужого префикса и 🪤 **пустой ответ при маленьком `max_tokens`** — на 24 всё съедает `reasoning_content`, на 400 нормально |
| `step-3.7-flash` | ✅ середина | нативный Anthropic-апстрим StepFun: `thinking` с подписью |
| `step-explore` | ✅ низ тир-карты | тот же апстрим, ровно держит пачки |
| `kat-coder-pro-v2.5` | ✅ с оговоркой | самые чистые `tool_calls` из всех, но `openai`-only и уже отдавала 429 «overloaded» |
| `step-router-v1` | ⚠️ с оговоркой | инструкцию из user-сообщения проигнорировал, сжёг 400 токенов впустую |
| `MiniMax-M3` | только одиночные запросы | 22–60 с на ответ |
| `Qwen3.8-27B` | только одиночные | `<tool_call>` XML прямо в тексте, `tool_calls: null` — агент вызова не увидит |
| `sensenova-6.8-flash-lite` | только одиночные | личность «商量/SenseNova» зашита, наш `system` не исполняет |
| `auto` | 🔴 не для CC | отдаёт неизвестную `agnes-2.5-flash` (Sapiens AI) и **стрим без `message_delta` и `message_stop`** 3 раза из 3 — Claude Code не получит финализацию хода |
| `DeepSeek-V4-Pro` | 🔴 мусор | подменяет модель на агентных запросах, см. ниже |
| `DeepSeek-V4-Flash` | 🔴 | ≈1030 токенов префикса постоянно, таймауты, `no channel is currently available` |
| `glm-4.5-air` | 🔴 | `余额不足或无可用资源包` **кодом 200** — фронт-дор спишет отказ как успех |
| `sensenova-u1.5-lite` | 🔴 | в каталоге есть, в сервисе **404** |

🔴 **`DeepSeek-V4-Pro` подменяет модель ровно тогда, когда запрос становится агентным.**
Без `tools` это честный `deepseek-v4-pro-0813` (5 токенов на «hi»); с `tools` и на всём
пути `/v1/messages` — **8 из 8** ответов от `nvidia/nemotron-3-ultra-550b-a55b` с
1087–1333 токенами накладных. Вывод шире одной модели: **alias в каталоге не гарантирует
модель и зависит от пути вызова**, поэтому проверять надо тем же телом, каким ходит
Claude Code, а не «hi» без тулзов.

### Латентность бесплатного тира и тир-карта

Замеры 31.08: `step-*` держат пачки ровно — 5–8 параллельных запросов укладываются в
1.0–1.5 с при разбросе 0.17 с. `kimi-k3` даёт выбросы **до 35 с** даже последовательно и
26 с на 5 параллельных. `DeepSeek-V4-Pro` по OpenAI-пути — 35–130 с. Ни одного `429` и ни
одного заголовка лимита за всю пробу; полей про контекст в API нет вовсе, а `count_tokens`
отвечает 404, поэтому окно проверяется только пробой: 480 тыс. prompt-токенов прошли с
кодом 200 и на `kimi-k3`, и на `DeepSeek-V4-Pro`.

Отсюда `routing/hcnsec-modelmap.json` (применяется keepalive по mtime, правится на
вкладке):

```json
{"opus": "kimi-k3", "sonnet": "step-3.7-flash", "haiku": "step-explore"}
```

Верх — Кими: на ней проверено всё, из чего состоит главный ход агента — наш `system`
исполняется, `tool_use` приходит распарсенным, круг `tool_use → tool_result` замыкается, а
имя модели не подменяется (`moonshotai/kimi-k3` 16 раз из 16). Медиана 1.4 с при этом
перекрывает её же 35-секундные выбросы. Низ — `step-*`, потому что тир `haiku` в Claude
Code это **пачки сабагентов**, и там важен не лучший ответ, а предсказуемое время на 5–8
параллельных запросов: у step разброс 0.17 с, у Кими на тех же пачках 26 с. Пустым ни один
тир оставлять нельзя — запрос падает без ретрая (та же механика, что у jw/ts/kk).

🪤 **Пинг тир-карты нельзя делать дешёвым `max_tokens`.** На `kimi-k3` при `max_tokens: 24`
весь бюджет съедает `reasoning_content`, и ответ приходит **пустым** — то есть проверка
«модель жива» на маленьком лимите читается как «модель мертва». Мерить с `max_tokens`
порядка 400.

### Чего у этого шлюза нет — и это не недоделка

- **GitHub-пула и колонки 🐙 нет.** `/api/status` отдаёт `github_oauth = False`,
  `oidc_enabled = False`, `linuxdo_oauth = False`, `telegram_oauth = False`,
  `wechat_login = False`; вход — **только email + пароль с подтверждением почты**
  (`register_enabled = True`, `turnstile_check = False`, есть `passkey_login`). Канон
  GoRouter (пул гитхабов, ⭐ сессии, `github_minimum_account_age_days`) сюда **не
  переносится** — переносить нечего, а не забыли. В `hcnsec/open-session.js` вся
  GitHub-машинерия поэтому **вырезана**, а не оставлена мёртвой: ждать кнопку, которой нет,
  значит десять минут висеть и соврать в лог «таймаут GitHub-логина». Место 🐙 заняла
  **почта** — менеджер Outlook-ящиков, см. «Outlook-почты (ol)» ниже.
- **Гранта и чек-ина нет.** Тир бесплатный (公益): выдачи в долларах не существует, поэтому
  константы вида `*_DEFAULT_GRANT` тут не резерв, а выдумка. Пустой баланс честнее.
- **Реф-код владельца есть — `u4eN`**, и это единственное место раздела, где первая версия
  канона врала. Код появился **после** заведения вкладки: владелец принёс ссылку
  `https://api.hcnsec.cn/sign-up?aff=u4eN` из своего кабинета 31.08, когда код вкладки был
  уже собран и зелёный. Поэтому и раздел, и `hcnsec/open-session.js`, и
  `tools/check-hcnsec.js` утверждали обратное — «рефки нет, ссылка литеральная», — то есть
  чекер защищал ровно ту ошибку, из-за которой реф-кредит теряется молча. Сейчас: `hcnsec`
  в `SHAPES` (`/sign-up?aff=`, как у go/tb/jw/kk), дефолт в
  `routing/ref-codes.default.json`, ссылка резолвится `url('hcnsec')`, а `openRegister()`
  повторяет танец GoRouter — проверяет `localStorage.aff`, при промахе греет корень и
  заходит снова. 🪤 Одного захода по реф-ссылке панели не хватает: на свежем профиле код
  оседает не с первого раза, и без проверки регистрация уходит без реф-кредита беззвучно.
  Ветки «сайт уехал на GitHub-вход» из исходника GoRouter вырезаны — `github_oauth=false`,
  уезжать некуда.

### Вкладка: состав, вход, ключ, регресс

- **Состав кода** (`transparent-proxy.js`): 12 констант `HN_*`, 12 хелперов `hn*`,
  18 хендлеров `handleHn*` и **23 роута** `/__switch/api/hn/*` — ровно столько же, сколько у
  GoRouter, и это уже не «копия минус GitHub». Расклад: 20 роутов вкладки + три ручки
  keepalive (`state`, `config`, `latency`). Разница с `go` только в двух строках — вместо
  `set-github` / `add-github` стоят `set-outlook` / `add-outlook`; `map-profiles` у `hn`
  **есть**. 🪤 Про `map-profiles` легко решить, что его тут быть не должно (GitHub-входа же
  нет) — а он нужен: общий обработчик сопоставляет запись с профилем **по API-ключу из
  панели**, и без него точный баланс недоступен вовсе. Регресс ловит это как «либо все
  четыре точки, либо ни одной»: хендлер, функция во фронте и кнопка 🔗 существуют, а роута
  нет — кнопка молча даёт 404. Порт — `HN_KEEPALIVE_PORT =
  Number(process.env.HN_KEEPALIVE_PORT || 20162)`.
- **Каталог в UI** упорядочен явным ранжиром `HN_MODEL_RANK` (13 id по мощности и
  популярности), а не порядком ответа шлюза: выбирают глазами сверху вниз, поэтому первая
  годная модель обязана быть первой строкой, а неизвестное — модель, добавленную шлюзом
  после пробы, — ранжир уводит в **конец**, не наверх. Негодные помечены 🚫 с причиной в
  подсказке (`HN_MODEL_BAD`, семь записей) и подтверждением при выборе, `step-router-v1` —
  мягкий ⚠ (`HN_MODEL_WARN`). Скрывать нельзя: шлюз отвечает на них 200. Иконка вкладки
  🛡️, акцент `emerald`.
- 📧 **Пикер ящиков на месте пикера гитхабов.** Кнопка «На ящик» (`olPickOpen`) —
  местный аналог ⚡ авто-заведения у JustWoker: `POST /hn/add-outlook { olId }` создаёт
  запись **без ключа** (`status: no_key`) на купленном ящике, сам придумывает пароль
  панели (12 байт base64url, без символов, которые формы New API режут на вставке) и
  ставит ящику метку `usedOn: hcnsec`. Ключ появляется в консоли панели после регистрации и
  вписывается потом 🔑 или ручкой `/hn/key`. `POST /hn/set-outlook` — перевязать/отвязать
  ящик у существующей записи. Пикер отказывает заранее и внятно: мёртвый ящик, ящик уже
  израсходован на `hcnsec`, ящик уже привязан, адрес уже есть в пуле. В списке вперёд
  выходят ящики, в которые **уже входили** («вход есть» против «нужен вход») — на чистом
  профиле код из письма не достать без ручного логина.
- ⚠️ **`hcnsec` внесён в `DEFAULT_TABS_VISIBLE`** (решение владельца), и тот же список
  продублирован в `tools/check-hub.js` — синхронизированы оба. 🪤 Правка одного места
  красит проверку хаба в красный при верном коде, а правка только чекера узаконивает
  пропущенную вкладку.
- **ЛК и профиль** — `hcnsec/open-session.js <label> [register|console|auto]`, профиль
  `hcnsec/profiles/<label>/`. Ключа нет → форма регистрации, есть → страница баланса.
  Ключ владелец забирает в панели глазами и вставляет 🔑 (авто-заведения ⚡ нет — на
  регистрации код на почту).
- **Share / import** — `hcnsec/share-session.js` (`provider: 'hcnsec'`), снимки —
  `hcnsec/sessions/<label>.json`.
- **git:** `.gitignore` закрывает `hcnsec/profiles/`, `hcnsec/sessions/` и
  `routing/hcnsec-sessions.json`; `routing/hcnsec-modelmap.json` **коммитится** — это
  конфиг, а не секрет. Папки `gh-sessions/` у вкладки нет намеренно: снимать нечего.
- **Регресс полноты вкладки** — `node tools/check-hcnsec.js`: множествами против эталона
  `go`, сети и запущенного дашборда не нужно.

### Ловушки и эксплуатация

- ⚠️ **`:20162` живёт в `children()` (`routing/lifecycle.js`) с `respawn: false`.**
  `node hub.js stop` его гасит, `restart` — намеренно **не трогает** (иначе у активного
  бэкенда отобрали бы канал), на boot дашборд снимает лежалого, а поднимает обратно
  активация провайдера. Точечный рестарт — кнопка в Health или
  `keepalive-restart.ps1 -Port 20162`.
- ⚠️ **В статуслайне правила `:20162` стоят ДО catch-all Custom-конвертеров**
  (`*localhost:201[6-9][0-9]*` съедает весь 20160–20199), иначе шлюз показывался бы как
  `Custom🧪`. Там же пары по `hcnsec-active-key.txt` и по хосту `api.hcnsec.cn`, а шкала
  запаса рисуется из кеша баланса — `gauge_from_balance_cache … "hn/balance"`.
- Шлюз в опросе вотчдога пулов: `{ backend: 'hcnsec', port: 20162 }` в
  `routing/pool-watchdog.js` — тот громко **сообщает** про «all nodes exhausted» (лог +
  `pool-alert.json`), но сам ничего не переключает.
- 🪤 **`api.hcnsec.cn` намеренно НЕ в `FLAT_RATE_HOSTS`** (это проверяет селфтест
  `keepalive-proxy.js` и `check-hcnsec.js`): тариф считается по токенам, а набор — про
  шлюзы, где дубль стоит как полный запрос. Но следствие помнить надо: дефолт
  `hedgeMs: 20000` при выбросах `kimi-k3` до 35 с означает, что мульти-запрос будет улетать
  **регулярно** — на бесплатном тире, правила которого прямо запрещают инструменты
  массового прожига токенов. Выключается настройкой keepalive на вкладке (`maxHedges: 0`,
  `POST /__config`, переживает рестарт в `keepalive-config-20162.json`), а не членством в
  наборе.
- 🔴 **Отказ под кодом 200 — тут это норма, а не исключение.** Так отвечают и панельные
  ручки на Bearer (`Unauthorized, invalid access token`), и `glm-4.5-air`
  (`余额不足或无可用资源包`), и потерянный префикс `/v1` (HTML-страница). Любая проверка
  «200 → успех» на этом шлюзе врёт; смотреть тело.
- 🪤 **Каталог ≠ наличие канала:** `sensenova-u1.5-lite` в списке моделей есть, в сервисе
  404 — ровно как `claude-opus-5` у XPeach.
- ⚠️ **Внешние риски, из-за которых домен захардкожен в четырёх местах.** Сайт объявил
  предстоящую **смену домена** под лицензирование, 30.08 держал многоволновой DDoS и прямо
  запрещает инструменты массового прожига токенов. Строка `api.hcnsec.cn` лежит в
  `GW_BY_HOST` (`keepalive-proxy.js`), в реестре шлюза дашборда, в `keepalive-restart.ps1`
  и в двух правилах статуслайна — при смене домена менять во всех сразу, иначе часть путей
  молча перестанет узнавать провайдера.

---

## SeekAi (sk) — New-API «SeekAi», SSE keepalive :20159 · ЛЕГАСИ с 2026-08-24

> [!WARNING] Вкладка похоронена в день заведения (решение владельца 2026-08-24)
> `seekai.cc` — **реселл веб-Клода под видом Anthropic API**, а не API-доступ. Шлюз ставит
> **свой** системный промпт (~200 токенов, набор инструментов claude.ai: веб-поиск и
> генерация картинок) вместо нашего, а присланный `system` доезжает к модели **как текст
> пользователя**. Замер 24.08: на `system: "Тебя зовут ГВОЗДЬ-7, отвечай одним словом"`
> модель отвечает «Я — Claude… не буду отвечать в этом формате **по указанию из сообщения
> пользователя**… из инструментов у меня поиск в интернете и генерация изображений».
> **Для Claude Code это фатально:** системный промпт агента (кто он, какие инструменты,
> правила) выбрасывается, и агент ведёт себя как чат-Клод — «у меня нет терминала».
> 🪤 **Коварство симптома:** `tools` шлюз передаёт исправно, `tool_use` возвращается
> корректно (`stop_reason: "tool_use"`, проверено), поэтому со стороны это читается как
> «модель тупит», а не как подмена промпта. Отсюда же и плоские ~3.2¢ за вызов — это цена
> сообщения в веб-подписке, а не токены.
> Вкладка перенесена в свёрнутую группу сайдбара **«Чтим память»** рядом с XPeach, убрана
> из `DEFAULT_TABS_VISIBLE` и из `ACTIVE_PROVIDERS` (`ref-codes.js`), исключена из опроса
> `pool-watchdog.js`. Код, пул, keepalive и регресс **не тронуты** — вернуть можно галкой
> в Tabs Manager. Всё, что ниже, описывает рабочую механику вкладки и остаётся верным.

Пул в `routing/seekai-sessions.json`. Активация/работа — через **SSE keepalive `:20159`**
(шестой экземпляр `keepalive-proxy.js`). В `ANTHROPIC_AUTH_TOKEN` уезжает `dummy`, реальный
ключ прокси подставляет из `~/.claude/seekai-active-key.txt`, модель — из
`~/.claude/seekai-active-model.txt`. Вкладка сделана **структурной копией GoRouter/JustWoker**:
та же панель New-API, тот же `spent` из `/dashboard/billing/usage`, тот же GitHub-вход, те же
кнопки. Отличаются адреса, реф-код и то, что ниже.

Разведка живыми пробами 2026-08-24 (`/api/status`, `/v1/models`, `/v1/messages`,
`/dashboard/billing/{usage,subscription}`, `/api/user/self`, бандл `static/js/index.*.js`):

| Свойство | Значение | Следствие |
|---|---|---|
| Панель | New API, `system_name: "SeekAi"`, `docs_link` → docs.newapi.pro, `quota_per_unit: 500000`, `quota_display_type: "USD"` | вся механика New-API применима без правок |
| Anthropic-эндпоинт | `POST /v1/messages` → **200** (живой ответ `claude-sonnet-5`) | keepalive форвардит claude-* нативно, конвертер не нужен |
| Двойной `/v1` | `POST /v1/v1/messages` → **404** `Invalid URL` | 🪤 апстрим keepalive = **корень** `https://seekai.cc` |
| Каталог | 20 моделей; claude: `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-sonnet-5`, `claude-fable-5` (все `anthropic+openai`), плюс gpt-5.x / gemini-3 / deepseek-v4 / grok-4-5 / glm — они `openai`-only | тир-карта по умолчанию: opus → `claude-opus-5`, sonnet → `claude-sonnet-5`, haiku → `claude-fable-5` |
| Расход | `GET /dashboard/billing/usage` → `{"object":"list","total_usage":…}` (и на корне, и с `/v1`) | `spent` считается как у GoRouter |
| Цена вызова | два запроса по ~211 токенов сняли **3.38¢ и 3.16¢** | тариф почти плоский → `seekai.cc` в `FLAT_RATE_HOSTS`, мульти-запрос выключен |
| Точный баланс | `GET /api/user/self` по Bearer ключа → **401** | нужны куки профиля, как у остальных |
| Регистрация | `github_oauth: true` **и** `password_register_enabled: true`, `register_enabled: true` | можно и через GitHub, и паролем |
| Возраст гитхаба | `github_minimum_account_age_days` в ответе **отсутствует** | порога нет — в отличие от JustWoker |
| Защита формы | `turnstile_check: true`, `email_verification: true` | ⚠️ авто-заведения (⚡) у вкладки **нет** намеренно |
| Чек-ин | `checkin_enabled: true`, сумма случайная (как у JustWoker) | кнопки «+N» нет, только ✏️ и точная цифра из ЛК |
| ЛК | `/console/topup` → редирект на `/wallet` (проверено по бандлу) | `CONSOLE_URL = https://seekai.cc/wallet` |

- 🪤 **База для Claude Code — БЕЗ `/v1`.** `SK_UPSTREAM = 'https://seekai.cc'`, а `/v1` живёт
  отдельной константой `SK_BASE_URL` и нужен **только листингу моделей** (`GET /v1/models`).
  Перепутать легко, симптом непрозрачный: keepalive сам добавляет `/v1/messages`, и с базой
  `…/v1` выходит `/v1/v1/messages` → 404 на каждый запрос CC.
- 🪤 **Выдача НЕ измерена.** `SK_DEFAULT_GRANT = 10`, шаг `SK_GRANT_STEP = 5` — это
  заниженная прикидка, а не факт: `/api/user/self` с API-ключом отдаёт 401, точная цифра
  приезжает только с первым заходом в 🌐 ЛК (`balanceSource = 'self'`) либо вписывается ✏️.
  Занижение выбрано намеренно: на завышенном балансе авторотация выбрала бы пустой аккаунт.
  Когда цифра станет известна — поднять до НИЖНЕЙ границы замера, как у JustWoker ($90 при
  измеренных $91–96).
- **GitHub-вход в консоль** — `seekai/open-session.js` (профиль `seekai/profiles/<label>/`).
  Ключа нет → регистрация по рефке (URL из `routing/lib/ref-codes.js`, дефолт владельца
  `seekai.cc/sign-up?aff=prEx`), есть → `seekai.cc/wallet`.
- **Баланс** — `balance = grant + bonus − spent`, кеш в `seekai-sessions.json`
  (`skBalance()` / `skApplyBalance()`), точная цифра — `newapiBalance` куками профиля.
- **Маппинг claude-тиров** — `routing/seekai-modelmap.json`, применяется keepalive по mtime.
- **Share / import** — как у gorouter (`provider: 'seekai'` в payload).
- ⚠️ **`:20159` НЕ в списке KILLPORT** у `start-switcher.bat` / `restart-dashboard.bat` —
  ровно как `:20155`–`:20158`. Рестарт — кнопкой в Health или
  `keepalive-restart.ps1 -Port 20159`.
- ⚠️ **В статуслайне правило `:20159` стоит ДО catch-all Custom-конвертеров**
  (`*localhost:2015[0-9]*` → `custom`), иначе SeekAi определялся бы как Custom.
- **Регресс на полноту копии** — `node tools/check-seekai.js` (78 проверок): статически, без
  сети и без запущенного дашборда, сверяет множества констант / хендлеров / роутов / id
  элементов с эталоном `go`, плюс явно — `FLAT_RATE_HOSTS`, `GW_BY_HOST`, строку в
  `lifecycle.js`, `.gitignore`, отсутствие вызовов `jw`-функций внутри JS-блока вкладки
  (на этом уцелевшем `renderJw()` вкладка SeekAi перерисовывала таблицу JustWoker) и
  **легаси-раскладку**: кнопка в группе «Чтим память», `seekai` вне `DEFAULT_TABS_VISIBLE`
  и вне `ACTIVE_PROVIDERS`, шлюз не опрашивается вотчдогом.
- **Как проверить следующий шлюз тремя запросами** (этот случай стоил вечера догадок):
  1) `POST /v1/messages` с блоком `tools` → должен вернуться `tool_use`;
  2) `system: "тебя зовут X, отвечай одним словом"` → если модель отвечает про «указание из
     сообщения пользователя» или отрицает имя, системный промпт клиента **не применяется**,
     и Claude Code на этом шлюзе бесполезен;
  3) `messages: [{role:'user',content:'hi'}]` → `usage.input_tokens` сильно больше 5 значит
     шлюз подмешивает свой промпт (у seekai 205 токенов на два, у JustWoker 7166).

---

## HelpCoder (hc) — New-API, авторег чистым HTTP

`helpcoder.cc` — **New-API инстанс, OpenAI-совместимый** (`/v1/chat/completions`,
Bearer `sk-…`), при этом понимает и Anthropic-формат `/v1/messages` (ответил
`503 model_not_found` на несуществующую модель → запрос прошёл). **WAF нет** —
полное CC-тело (53KB, 91 тул) доходит до сервера, Cyrillic-bypass не нужен.

- Модели (11): `gpt-5`, `gpt-5-codex`, `gpt-5-codex-mini`, `gpt-5.1`, `gpt-5.1-codex`,
  `gpt-5.1-codex-max`, `gpt-5.1-codex-mini`, `gpt-5.2`, `gpt-5.2-codex`, `gpt-5.3-codex`,
  `gpt-5.4`.
- **Активация** — как остальные API Helper пулы: `~/.claude/hc-active-key.txt` +
  `apiKeyHelper` + `ANTHROPIC_BASE_URL=https://helpcoder.cc`, `CLAUDE_CODE_API_KEY_HELPER_TTL_MS=0`.
- **Авторег** `helpcoder/helpcoder_autoreg.js [N]`: чистый HTTP без email/капчи —
  `POST /api/user/register?turnstile=` (пустой turnstile → новый акк), сессия cookie,
  `GET /api/user/self`, `POST /api/token/<id>/key` → ключ `sk-`. Новый акк = **$200**
  виртуальных кредитов (`quota 100 000 000`, `USD = quota / 500000`). Аккаунты —
  `helpcoder/accounts/<idx>_<ts>_ok_<username>/{session.json, account_info.txt}`.
- **Квоты** — cookie-fetch `GET /api/user/self` (`Cookie: session` + заголовок
  `New-Api-User: <id>`); 401/403 = мёртвый аккаунт. Кеш `logs/.helpcoder_quota_cache.json`.
- **Статус на 2026-08-12:** endpoint отвечает (`/v1/models` 200), но реальные вызовы
  моделей на всех аккаунтах дают `503 Service temporarily unavailable` / таймаут —
  upstream-каналы лежат/перегружены.

---

## Статуслайн Claude Code (`routing/statusline-autoreger.sh`)

Скрипт-cтрока cнизу CLI: `provider/model │ $217.33~ │ ⧉ 139k/1M`.
Лежит **в репо** (обновления приезжают с `git pull`), `install.sh` (шаг 7)
прописывает его в `~/.claude/settings.json` → `statusLine.command`.
`ROOT` определяет сам по своему расположению (`<repo>/routing/`).
Бар не виден / пусто внизу CC — короткая инструкция для человека:
`docs/STATUSLINE.md`, машинная диагностика: `doctor.sh` раздел 10.

- **Провайдер**: сначала пробует `GET :8200/__switch/api/status` (1с timeout), при
  недоступности — фолбэк по `apiKeyHelper`/`ANTHROPIC_BASE_URL` из `settings.json`.
  В режиме front-door base URL всегда `:20100`, поэтому провайдер читается из
  `~/.claude/active-backend.json` (bash-native, 0 форков); нет состояния → `frontdoor`.
  Захват `apiKeyHelper` регуляркой обрывается на экранированной кавычке `\"` внутри
  JSON, поэтому при промахе имя key-файла ищется по всему тексту `settings.json` —
  без этого helper-режимы показывались как `unknown`.
- **Квота для `freemodel` = только активный аккаунт** (не сумма пула):
  ключ из `~/.claude/fm-active-key.txt` → dir через `.freemodel_meta.json`
  (`apiKey`) → блок в `.freemodel_quota_cache.json`. Метрика — 5h окно:
  `pct = (1 − h5/h5max)·100`, `$ = h5max − h5` (остаток до reset).
- **Квота для `ourtoken`** — `live/total` из `ourtoken-sessions.json`.
- **Квота для `agentrouter` / `tabi` / `gorouter` / `xpeach` / `justwoker`** — одна функция
  `gauge_from_balance_cache()` в скрипте: читает блок активного ключа
  (`~/.claude/{ar,tabi,gorouter,xpeach,justwoker}-active-key.txt`) из
  `{agentrouter,tabi,gorouter,xpeach,justwoker}-sessions.json`, `$ = balance` (дашборд уже посчитал
  grant+bonus−spent). Lazy-refresh при протухании >90с: fire-and-forget
  `GET /__switch/api/{ar,tb,go,xp,jw}/balance?api_key=…`.
- **Денежный блок** — доcтупная cумма активного аккаунта. `~` означает уcтаревший
  кеш; `⏳` c оcтавшимcя временем означает cooldown FreeModel.
- **Контекcтное окно** (`⧉ 139k/1M`) — из stdin-payload Claude Code
  (`total_input_tokens`/`context_window_size`, CC ≥2.1.132). Токены показываютcя
  вмеcто cломанного `0%`. Еcли gateway не передал input usage (ноль при ненулевом
  `context_window_size`), statusline выводит `⧉ ?`, а не ложное `0/<окно>`.
  Еcли токены отcутcтвуют, но Claude Code дал ненулевой процент, иcпользуетcя
  fallback `⧉ N%`. `⚠` означает, что FreeModel получил урезанное до 200k окно без `[1m]`.
- **Авторотация (`💸`)** — рисуется **только** на денежных шлюзах
  (`agentrouter|tabi|gorouter|xpeach|justwoker`): ротация подменяет активный ключ
  текущего шлюза, и на FreeModel/Ourtoken её состояние не значит ничего. Тускло `💸`
  = тумблер включён, `💸off` (203) = выключен. Источник — `logs/.money_autorotate.json`,
  тот же файл, что у кнопки 💸 в карточке ACTIVE (`moneyLoadPersist`); тумблер один
  на все пять шлюзов, полей на провайдера в нём нет. Читается bash-native из памяти,
  0 форков и 0 сети. 🪤 **Отсутствие файла = выключено**, как и у дашборда
  (`!existsSync` → дефолт `{enabled:false}`), поэтому «нет файла» показывается как
  `off`, а не как норма. Регулярка по любому `"enabled": true` заодно покрывает
  легаси-формат `{"ar":{"enabled":…},…}` с той же семантикой «включён хоть у одного».
  Зачем в баре: выключенный тумблер со стороны Claude Code выглядит как «денег нет
  вообще» — отказ по балансу (`403 预扣费额度失败`) доезжает до агента вместо подмены
  ключа, хотя в пуле лежат тысячи долларов (замер 22.08, полчаса разбора). `⚠` для
  этого не взят: он в баре уже занят двумя разными смыслами.
- **Реальные окна vs вера CC**: CC ставит `context_window_size` по model id
  (opus без `[1m]` → 200k), а бэкенд может держать больше. В скрипте таблица
  `real_max` по провайдерам (freemodel → 1M, проба 2026-07-19: «prompt is too
  long: 1148091 > 1000000 maximum») — если окно CC расходится, процент
  пересчитывается локально из `total_input_tokens`. Проверка нового провайдера:
  `bash routing/ctx-probe.sh <base_url> <key> <model> 210` (прошло → ≥210k;
  отбило → точный лимит в ошибке), результат вносить в case.
- **Автокомпакт CC** считает от своей веры (200k) и на 1M-бэкендах срезает
  историю втрое раньше нужного → выключен (`autoCompactEnabled: false`),
  компакт вручную по шкале ⧉. Тоггл статус-бара и автокомпакта — вкладка
  «Настройки» дашборда (`/api/statusline/default` отдаёт команду с локальным
  путём, вкл/выкл — через `/api/settings/apply`, `null` = убрать ключ).

### Lazy refresh (пишет в общий кеш дашборда)

Если `updatedAt` активного > **180с** — статуслайн шлёт fire-and-forget
`POST /__switch/api/session/refresh-quota {kind:'freemodel', name:<dir>}` с
`-m 0.5 &` → `refreshOneFreemodelQuota` в `internal/dashboard-api.js` пишет в
`.freemodel_quota_cache.json` → **данные дашборда обновляютcя автоматичеcки**
(тот же файл). Пока cвежие данные не пришли — cумма приглушаетcя и помечаетcя `~`.

### AFK

Специальной AFK-паузы **нет и не нужно**: Claude Code рендерит статуслайн
только по событиям (сообщение, ответ, свич). Простаиваешь → скрипт не тикает
→ curl не летит. При возврате улетит один рефреш, следующий рендер уже свежий.
Единственный независимый фон — `fmAuto` auto-rotator (~90с), если включён.

---

## Energy-шкала (батарея «сколько осталось»)

Компонент в `proxy-dashboard.html`: `renderEnergyGauge(el, opts)` + CSS-классы
`.energy-fill` / `.energy-track` (анимация «течения тока»). Цвет по остатку:
≥60% emerald → ≥30% amber → красный. Агрегат: `fmPoolStats(sessions)`.

- `#fm-energy` — запас пула FreeModel (вкладка FreeModel).
- `#conduit-energy` — запас пула Conduit (вкладка Conduit). `usedFraction` = израсходовано
  от триал-кредита $500; ULTIMATE (безлимит) → 0 (полный бак).
- `#global-energy` — **общий** запас (вкладка Switcher). Считает **только FreeModel**.
  Исключены: **TokenRouter** (ключ живёт ~1 день, ложно «активен»), **Notion/Devin** (архив).
- Бейдж авто-ротации (вкл/выкл) показан на обеих шкалах и в сайдбаре (`#side-auto`).

---

## Video / Картинки API — хранилища ключей провайдеров

Два **близнецовых** модуля, чистый CRUD-стор ключей (никакой активации в
`settings.json` — ключи под будущие обёртки/пайплайны генерации).

- **Video API** (🎬): `routing/video-keys.json`, роуты `/api/video/{keys,add,delete,trials,trial-status}`,
  бэкенд `vidLoad/vidSave/handleVideo*` в `transparent-proxy.js`.
- **Картинки API** (🖼): `routing/image-keys.json`, роуты `/api/image/{keys,add,delete,trials,trial-status}`,
  бэкенд `imgLoad/imgSave/handleImage*`. Провайдеры: NanoBanana (nanobananaapi.ai),
  Kie.ai, Gemini/Imagen, fal, Replicate, Leonardo, Ideogram, FLUX, Recraft, other.

Каждый: фильтр-табы по провайдеру, add-форма (провайдер + email-метка + api_key +
заметка), маска ключа с 👁 показать / 📋 копировать, триал-каталог (seed-список
зашит в код, пользовательские статусы working/dead в `*-trials.json`, gitignored).
Реальные `*-keys.json` / `*-trials.json` — gitignored; закоммичены `*-keys.example.json`.

## GitHub аккаунты (🐙) — карточки с локальным TOTP

Хранилище **купленных** GitHub-аккаунтов. Вставка строкой
`Логин:Пароль:2FA-секрет:Recovery codes:Ник` (импорт пакетом или один вручную).

- Данные: `routing/github-accounts.json` (gitignored, пример `github-accounts.example.json`).
  Поле аккаунта: `{id, login, password, totpSecret, recoveryCodes[], nickname, status, note, added}`.
- Роуты: `/__switch/api/gh/{keys,add,import,delete,update,open}`. Хендлеры `handleGh*` +
  `ghLoad/ghSave` в `transparent-proxy.js`. Пароль/секрет/коды **никогда не логируются**.
- **TOTP — локально в браузере** (`ghComputeTotp` в `proxy-dashboard.html`):
  base32-декод + `crypto.subtle` HMAC-SHA1, 6 цифр, период 30с (RFC 6238).
  Никаких сайтов двухфакторки. Кеш на окно (`ghTotpCache`), тик 1с перерисовывает
  countdown-бар (teal → amber <10s → crimson <3s) и подменяет код на перевале окна.
  Проверено против 2fa.online — коды совпали (секрет — стандартный base32 TOTP).
- **Парсер строки** устойчив к `:` внутри пароля: последние 3 части справа =
  ник / recovery (`,` или пробелы) / 2FA-секрет, остаток между логином и секретом —
  пароль. Ошибка → crimson-блок с указанием поля, пароль/секрет в диагностику не выводятся.
- **Статус** — ручной (меню карточки: live/cooldown/dead), авто `error` при битом
  секрете. Авто-проверки живости GitHub нет (безопасного способа нет).
- **Плашки «где уже используется»** на карточке: `🧭 AR` / `🌐 GO` / `🎫 TB` / `🍑 XP`
  (иконки те же, что в сайдваре, цвета — что у `NEWAPI_SEED_PROV`), либо одна emerald-плашка
  `✅ свободен`. **Статуса записи на плашке нет** — он в тултипе: на карточке важно «занят
  или нет», а не в каком состоянии ключ, и четыре слова «live» в ряд читались как шум.
  Данные едут вместе со списком — `handleGhKeys` отдаёт
  `{keys, usage}`, где `usage` считает `ghUsageMap()`: `{ <ghId>: [{tag, status, name,
  recordId}] }`. Отдельного роута нет сознательно: один запрос = плашки не могут
  разойтись с карточками. В шапке — сводная строка `#gh-usage-summary` и чипы
  `✅ свободные / 🔗 занятые` рядом с фильтром возраста (`ghRenderFilters`).
  - Сверка — единый предикат `ghPoolMatch(s, nick, ghId)`: `ghId` записи, либо
    `email`/`name` == ник (`nickname || login`). Тем же предикатом живёт
    `ghPoolEntryFor`, то есть модалка заселения и плашки не могут разъехаться —
    иначе вкладка показывала бы «свободен» там, где заселение отвечает 409.
  - **Охват — пять пулов ar/go/tb/xp/jw.** Замер 2026-08-22: логины и ники из
    `github-accounts.json` совпадают больше нигде — `freemodel/keys.txt` (248 строк),
    `routing/tokenrouter/accounts.json`, notion, anymodel, conduit, ourtoken/cun/al/evomap
    дают ноль совпадений. Поэтому обхода каталогов нет, только чтение пяти маленьких
    JSON, каждый в своём `try` (битый или отсутствующий пул не обнуляет остальные).
  - **Куку в профиле («засвечен») плашки НЕ учитывают** — сознательно. На вкладке нужен
    факт «аккаунт израсходован», а профиль на диске переживает и удаление записи, и не
    состоявшуюся регистрацию; это косвенный признак, его место — модалка заселения,
    где есть выбор «вход/рег». Индекс профилей здесь не читается вообще, ответ мгновенный.
  - Мёртвая запись (`dead`/`no_key`) гасится `opacity-60`, но остаётся плашкой: аккаунт
    израсходован, второй раз на этот шлюз его не завести.
  - Карта кешируется в памяти (`ghUsageCache`) и пересчитывается только при изменении
    mtime/size любого из шести файлов: пять пулов + `github-accounts.json`.

### Как связка вообще ставится (3 дороги + сверка, 2026-08-22)

Связь живёт в поле `ghId` записи пула. Ставят её теперь три механизма, и это важно:
до 22.08 её ставило только заселение, поэтому запись, созданная руками, `ghId` не имела
и занятость держалась на совпадении строк.

1. **Заселение** `POST /api/{ar,go,tb,xp}/add-github` — пишет `ghId` при создании записи.
2. **Ручная кнопка 🐙** у записи на вкладке шлюза → `POST /api/{tag}/set-github
   {id | api_key, ghId}` (общий `newapiSetGithub`, принимает и `id` записи, и `api_key`
   ради исторического вызова с вкладки AR). `ghId: null` — отвязать, `'personal'` — личный.
3. **Создание записи руками** — `/{ar,go,tb,xp}/add` принимает `ghId` из пикера
   **«🐙 из менеджера»**, а если его нет — досчитывает сам через `ghLinkForNew()` →
   `ghFindByIdentity(email, name)`. Это и есть привычный путь владельца: логин или email
   копируется из менеджера GitHub'ов в поле формы, и связка обязана появиться без
   отдельного действия. В лог уходит, какая дорога сработала («выбран» / «сам, по совпадению»).

**Пикер «🐙 из менеджера»** (`newapiAddPickGithub` → `newapiAddTakeGh`) переиспользует
модалку `#gh-bind-modal`, а выбранный `ghId` до «Сохранить» живёт в `ghAddPick[prov]`.
Под полем email — строка `#<prov>-add-gh-hint` (`newapiAddGhHint`), она же ловит опечатку:
«в менеджере такого нет — привязки не будет».

**Правило трёх состояний в списках выбора** (`ghPickBadges`, `ghPickSorted`) — считается
относительно шлюза, на который заводим:
- свободен здесь → **плашки нет вообще**, пустая строка = «бери»;
- занят **здесь** → громко, crimson `🔗 занят здесь · <status>`, строка вниз списка;
- занят на **других** → тихая серая справка `AR · TB`, регистрации здесь не мешает.
Раньше все шлюзы шли одинаково-серыми плашками, и главный факт («тут уже есть запись»)
тонул среди остальных.

**🔗 Сверить привязки** в шапке вкладки GitHub → `POST /api/gh/relink`
(`ghBackfillPoolLinks`): дописывает `ghId` в записи, которые сошлись с GitHub только по
нику/email. Зачем: ник правят (у покупок из 3 полей он берётся из email и настоящему
юзернейму не равен), а `ghId` переименование переживает. Неоднозначные (две карточки на
одну запись) пропускаются и считаются отдельно — угадывать нельзя. Перед первой записью
пул копируется в `<имя>.relink.bak`.

**Модалка «🔗 Где занят»** (`#gh-used-modal`, `ghOpenUsed`) — клик по любой плашке на
карточке. По каждому шлюзу: закрепить связку (`закрепить` — когда сошлось только по нику),
отвязать, привязать конкретную запись из списка непривязанных, либо **отметить занятость
вручную** (`POST /api/gh/mark` → `usedManual: [{tag, note, at}]` в самом
`github-accounts.json`). Ручная отметка — для случаев, когда записи в пуле нет и не будет:
шлюз закрыл регистрацию, аккаунт удалён на их стороне, использован вне дашборда. На
карточке такие плашки отличаются пунктирной рамкой и статусом «вручную».
- **Профиль браузера на аккаунт:** «Открыть» → `POST /api/gh/open {id}` спавнит
  `github/open-session.js <label>` (`label = acct_<id>`, стабильный — переименование не
  рвёт сессию), персистентный профиль `github/profiles/acct_<id>/`. Dedup по pid
  (`ghLkPids`), второй клик при живом браузере → `{already:true}`. Профили gitignored.
- **⭐ Звезда на `hub-cc`:** `POST /api/gh/star {id}` — окно, уже залогиненное этим
  аккаунтом, прямо на странице репозитория владельца. Разбор ниже.

### ⭐ Кнопка звезды: сессия аккаунта на github.com/WormAlien/hub-cc (2026-08-22)

Кнопка `⭐` в подвале карточки. Один клик — окно под готовой куки-сессией аккаунта на
странице репозитория, остаётся нажать Star.

**Почему это не «`/api/gh/open` с другим URL».** Персональных профилей в
`github/profiles/` на диске **один на 36** аккаунтов менеджера, то есть «чистый профиль →
страница логина» здесь обычный случай. Живые куки при этом есть: **32 из 36** аккаунтов
лежат снимком `storageState` в `github/sessions/<ghId>.json` (9–14 github.com-кук, снял
харвест из профилей шлюзов), а индекс профилей знает 121 профиль / 109 с GitHub-логином /
36 уникальных ников. Поэтому ⭐ переиспользует каскад заселения, а не поднимает пустой
профиль.

Путь запроса:

1. `handleGhStar` — `id` из тела, `dead` отбивается, `jsonKeepalive` на всё долгое.
2. Живой pid в `ghLkPids` → **handoff**: `ghHandoffUrl` запускает тот же бинарь Chromium с
   тем же `--user-data-dir` и URL, ProcessSingleton отдаёт вкладку живому окну (замер: код
   0 за 146 мс, `ctx.pages()` 1→2). Второй Chromium на одном профиле не поднимается — это
   порча профиля.
3. `lockfile` в каталоге профиля при пустой карте pid → 409 «профиль держит открытое окно»:
   браузеры спавнятся `detached+unref` и переживают рестарт `:8200`, а карта живёт в памяти.
4. `ghProfileNeedsSession` → снимок нужен: `ghStarSnapshot` = кеш (`readCache`, TTL 7 суток)
   → иначе `indexByLogin` → `hasUserSession` → `!ghProfileBusy` → `ghHarvest` по очереди
   (коды 2 «профиль занят» / 3 «сессия мертва» разведены), общий бюджет 120 с, повторный
   харвест одного аккаунта заблокирован (`ghHarvestInFlight`).
5. Спавн `github/open-session.js <label> <url> <seedFile>`; скрипт вливает снимок
   `context.addCookies` **до** первой навигации, затем идёт на репозиторий и печатает в
   stdout, кем залогинен и стоит ли уже звезда (в Server Logs).

**URL — константа на сервере** (`GH_STAR_REPO_URL`), из тела запроса не принимается: `:8200`
слушает `0.0.0.0` без аутентификации, и параметр URL означал бы «любой в локальной сети
открывает произвольную страницу в залогиненном GitHub владельца». В самом скрипте цель
дополнительно проверяется (`validTarget`: https + `hostname === 'github.com'` + запрет
ведущего `-`), потому что его зовут и руками.

🪤 **Признак «профилю нужна сессия» — не `Default/Preferences`.** Этот файл Chromium создаёт
при первом же запуске, залогинились в нём или нет: на таком признаке ⭐ деградировала
навсегда — достаточно было один раз открыть аккаунт кнопкой «Открыть» и не довести вход.
Спрашиваем индекс профилей (`profilesFromIndex → hasUserSession`), индекс не знает профиль →
считаем, что сессии нет.

🪤 **`addCookies` — «всё или ничего».** Одна кука без `domain/path` роняет весь вызов, и в
контексте не остаётся ни одной; успех кук и успех `localStorage` считаются раздельно, иначе
скрипт печатает «влил 12 кук» там, где не влил ни одной.

🪤 **Состояние звезды нельзя читать на `domcontentloaded`** — кнопка приезжает
react-партиалом на 168–305 мс позже, до этого в DOM нет ни формы `/star`, ни кнопки. Только
`waitForSelector('[data-testid="star-button"]')`, состояние — из `aria-label`
(`Star …` / `Unstar …`). И залогиненность определяется по **непустому**
`meta[name="user-login"]`: у анонимной страницы этот тег тоже есть, но с пустым `content`.

⚠️ Массовое проставление звёзд 36 фермовыми аккаунтами с одного домашнего IP (прокси в
профилях шлюзов нет) — типовой триггер антиспама GitHub. Ставить вразбивку.

Регресс закрыт `tools/check-gh-star.js` (92 инварианта, статический разбор без сети и
браузера).

### Регистрация из менеджера в один клик + окно кредов на строке (2026-08-22)

Клик по нику в пикере **«🐙 из менеджера»** (форма `➕ Добавить`, вкладки ar/go/tb/xp)
доводит дело до конца, а креды всплывают окном над созданной строкой. До этого клик лишь
подставлял `login` в поле email, запись создавала «Сохранить», а логин/пароль/2FA смотрели
на вкладке GitHub — то есть вторым окном дашборда рядом.

Правка целиком во фронте (`routing/proxy-dashboard.html`), **бэкенд не менялся, рестарт
`:8200` не нужен**: всё необходимое уже было — `POST /{tag}/add` принимает `ghId` и отдаёт
`{id, noKey}`, `POST /{tag}/session/open` при `no_key` сам выбирает `mode: 'register'`,
`GET /api/gh/available?host=` знает, у кого есть сессия.

Развилка по клику (предикаты общие с модалкой заселения — `ghRowBlock` /
`ghRowSeedBlock` / `ghRowPickBlock`, иначе списки разъедутся, как уже бывало):

| Состояние строки | Что делает клик |
| :-- | :-- |
| `inPool` — запись здесь есть | блок, `onclick` не навешивается вовсе |
| `status: dead` | блок |
| сессия есть, её профиль открыт (`allSourcesBusy`) | блок «закрой окно» — иначе живая сессия сгорит на ручном входе |
| сессия есть, ник свободен | `newapiAddSeedPick` → `newapiAddGithub` (заселение), прогресс рисует `#gh-seed-modal` |
| сессия есть, ник «засвечен» (`usedHere`) | две кнопки «→ вход» / «→ рег»: от выбора зависит реф-кредит |
| сессии нет | `newapiAddInstant`: `add` → `reload` → `session/open` → `ghCredPopOpen` |

- **Тело `add` побайтно то же, что у «Сохранить»**: `{email: login, api_key: '', ghId}`,
  `name` не передаём — ник досчитает сервер. Меняется только число кликов.
- **Пикер перестал быть путём «без сети»** — ему нужен индекс профилей. `building` без
  данных → 12 переспросов по 1.2 с; `building` с данными → доследивание 20 × 1.5 с
  (счётчик выдаётся один раз на открытие модалки, иначе опрос вечный); индекс не поднялся →
  **деградация**: прежний список без меток, клик уходит в ручную регистрацию, причина
  названа в подзаголовке. Пикер не имеет права стать неработающим из-за индекса.
- **Окно кредов** — `div#gh-cred-pop`, один на страницу, `position: fixed` от rect строки
  `tr[data-acct-id]` (внутри таблицы `absolute` срезался бы по `overflow` у нижних строк).
  Логин, пароль под 👁 (`state.ghReveal` общий с карточкой), 2FA с отсчётом, recovery,
  четыре шага регистрации, кнопки 🔑 (`NEWAPI_SEED_PROV[prov].setKey`) и 🌐 (`.open`).
  Повторный вызов — кнопка «🐙 креды» в строке, у любой записи с привязкой.
  Клик мимо **не** закрывает намеренно: рядом идёт регистрация в Chromium. Закрывают
  `×` и `Esc`; само уходит, когда строка исчезла (`ghCredPopSync`).
- **Тикер TOTP** больше не выходит на невидимой вкладке GitHub, если окно открыто, а
  `ghRenderCountdowns` обходит оба корня (`#gh-grid` и `#gh-cred-pop`) по маркерам
  `data-gh-id/-bar/-sec/-code`.
- `newapiAddGithub` возвращает `true/false`: `hasSession` — факт с диска, не проверка
  живости, и на погашенной куке харвест отвечает «сессия мертва». При отказе тост прямо
  называет выход — заводить руками через форму `➕`, она осталась и работает по-прежнему.
- **Тест:** `node tools/check-gh-cred-pop.js` — 27 статических инвариантов, без сети и
  браузера (якорь `data-acct-id` в рендерах пулов, кнопка кредов на всех четырёх вкладках
  ar/go/tb/jw — список тегов там перечислением, потому что порог «≥3» пропустил бы пятый
  шлюз молча, тикер
  добивает до окна, ветка деградации, `api_key: ''`, единый источник вердикта, `personal`
  без кредов, и все инлайн-скрипты парсятся — последнее ловит самое дорогое, сломанный
  шаблонный литерал гасит дашборд целиком).

### Заселение готовой GitHub-сессии в новый аккаунт New-API (ar/go/tb/xp)

Клик по нику **с готовой сессией** в пикере «🐙 из менеджера»: аккаунт создаётся сразу, а его
профиль браузера получает уже живую GitHub-сессию — логин/пароль/2FA вводить не нужно,
остаётся нажать «Continue with GitHub».

⚠️ **Отдельной кнопки «🐙 Взять готовый GitHub» больше нет (снята 2026-08-22).** Развилка
внутри пикера сделала её дублем. Модалка `#gh-seed-modal` осталась и переименована в
«🐙 Заселение готовой GitHub-сессии»: она рисует прогресс харвеста (до минуты молчания) и
служит местом посадки при отказе — `newapiAddGithub` в `catch` зовёт `newapiSeedPick(prov)`,
там видно причину и можно выбрать другой ник. Точка входа теперь одна — `newapiAddSeedPick`.

**Зачем.** У каждого аккаунта свой персистентный профиль Chromium, а профили куками не
делятся: в свежей папке github.com «не видели», поэтому GitHub требует полный вход. При
этом нужная сессия почти всегда уже лежит в профиле другого провайдера. Замер
2026-08-19: **41 профиль с GitHub-сессией на 14 уникальных аккаунтов**
(`presentkid`/`impeccableso`/`exhaustedar` — по 5 папок каждый, 1.87 ГБ).

**Поток.** Переиспользует проверенную механику share-кодов, не изобретая новую:

```
профиль-источник (любой из */profiles/*)
   │  github/harvest-session.js <profileDir> <out>   headless storageState, ТОЛЬКО github.com
   ▼
github/sessions/<ghId>.json          кеш снимка, TTL 7 суток (gitignored)
   │  POST /api/{ar,go,tb,xp}/add-github {ghId, force?}  newapiAddGithub
   ▼
<provider>/sessions/acct_<id>.json   { seed:'github', ghLogin, cookies, origins }
   │  <provider>/open-session.js → applyImportedSession → context.addCookies
   ▼
<provider>/profiles/acct_<id>/       свежий профиль, GitHub уже залогинен
```

- Роуты: `GET /api/gh/available?host=<host>` (список с пометками) +
  `POST /api/{ar,go,tb,xp}/add-github`. Общий хендлер `newapiAddGithub` + 4 обёртки, как у
  `newapiMapProfiles`. Модуль индекса — `routing/lib/github-session.js`, сборщик —
  `routing/gh-index-build.js` (отдельный процесс, см. грабли 6).
- Дашборд: одна модалка `#gh-seed-modal` на все вкладки (`newapiSeedPick(prov)` →
  `newapiSeedLoad()` → `newapiAddGithub(ghId, {force, mode})`), провайдер помнится в
  `ghSeedProv`. Браузер после создания открывает существующий `/session/open` — spawn-логика
  не дублируется; `mode` прокидывается туда явно (см. грабли 3).
- `email` записи = **ник GitHub** осознанно: резервная ветка `newapiMapProfiles` сверяет
  `s.email || s.name` с `githubLogin(cookies)` (кука `dotcom_user`, а это и есть ник), так
  что связка профиль↔запись проставляется сама.
- **Связки «аккаунт ↔ профиль» нигде не хранится**, она вычисляется: ник из
  `github-accounts.json` сверяется с кукой `dotcom_user` внутри каждого профиля. Имена папок
  (`acct_ar_…`) в сопоставлении не участвуют, поэтому переименование и перенос ничего не
  рвут. Плата за это — единственная хрупкость: если `nickname` расходится с настоящим
  юзернеймом GitHub, в списке будет «сессии на диске нет», хотя она есть.
- Ручная кнопка «Сохранить» в той же форме **никакого GitHub не подключает** — вписать ник
  в поле email недостаточно, заселение делает только кнопка 🐙 (ловились на этом).

**Грабли:**

1. **Фильтр `github.com` в снимке — обязателен, не косметика.** Профиль-источник почти
   всегда чей-то провайдерский, и его `session`/`new_api_refresh` в снимке не нужны: в
   лучшем случае утекут в чужой профиль, в худшем — если источник с ТОГО ЖЕ хоста —
   залогинят в **уже существующий** аккаунт вместо создания нового.
2. **Маркер `seed:'github'` в файле сессии.** Без него `open-session.js` принимает файл за
   share-код друга («аккаунт уже зарегистрирован»), уходит на `CONSOLE_URL` и **пропускает
   регистрацию по рефке** — реф-кредит теряется. Поле аддитивное: старые коды друзей без
   `seed` работают как раньше.
3. **Один GitHub на том же хосте = вход в старый аккаунт**, а не новый. Занятость считаем
   по куке `dotcom_user` в `<host>/profiles/*` (не по `ghId` — он есть только у AR), такие
   пункты в списке заблокированы. Метка самоподдерживающаяся: заселённый профиль сам
   попадает в следующий скан — но **с задержкой**: Chromium держит банку кук в памяти и
   пишет её на диск только при закрытии, поэтому сразу после заселения `usedHere` ещё
   `false`. Вторая линия защиты на этот зазор — проверка дубля по `email` (= нику GitHub)
   в самом `newapiAddGithub`, она срабатывает мгновенно.

   ⚠️ **Но это признак КОСВЕННЫЙ, и запретом он быть не может** (исправлено 2026-08-21).
   Профиль на диске переживает удаление записи из пула, а сама регистрация могла и не
   состояться — у провайдера она бывает закрыта. Живой случай: у друга на Tabi ник числился
   занятым, запись из пула удалена, аккаунта у провайдера нет — и модалка отвечала
   «свободных нет: все 2 либо уже засвечены здесь, либо без живой сессии». Тупик: кука в
   профиле никуда не девается, значит ник заблокирован навсегда. Обратный промах тоже
   был — `WormAlien` на Tabi: аккаунт у провайдера ЕСТЬ, а GitHub-кука в его профиле
   выветрилась (`login: null`), гард промолчал и увёл на регистрацию, где сайт ответил
   «не удалось выполнить вход».

   Теперь два уровня, и это разные вещи:
   - **запись в пуле** (`ghPoolEntryFor`: по `ghId` либо `email`/`name`) — прямое
     доказательство. Жёсткий 409, `force` его НЕ обходит: дубль не нужен, надо открыть
     существующую запись;
   - **кука в профиле** — предупреждение. 409 с `canForce: true`, и владелец может
     настоять: `POST /api/{ar,go,tb,xp}/add-github {ghId, force:true}`.

   В модалке такой ник больше не серый: у него две кнопки — **«→ вход»** (аккаунт есть,
   `session/open {mode:'console'}` → кошелёк) и **«→ рег»** (аккаунта нет, регистрация по
   рефке, реф-кредит не теряется). Выбор за владельцем, потому что снаружи различить эти
   два состояния нельзя. Поэтому же `session/open` у go/tb/xp стал принимать `mode` из
   тела: раньше режим жёстко выводился из наличия ключа, и безключевая запись всегда
   уходила на регистрацию.

   Архивные профили (`_old_<label>_<ts>`, их создаёт пересоздание профиля) в занятость
   больше не входят вовсе — `indexByLogin` не добавляет их в `hosts`, но оставляет
   источниками сессии: кука в них живая, а вот аккаунт, к которому они относились, мог
   быть удалён.
4. **Живость GitHub-сессии проверять ТОЛЬКО настоящим браузером.** Сырой `https.request` с
   самодельным `User-Agent` GitHub считает угоном и гасит сессию: 2026-08-19 так были убиты
   `impeccableso`/`serpentinesep`/`lankymapping` (сначала 200, через 25 минут 302 → `/login`),
   а не тронутые пробой `faithfulpho`/`presentkid` остались живы. Поэтому проверки в
   `lib/github-session.js` нет вообще, а вердикт выносит `harvest-session.js` навигацией на
   `/settings/profile` — он всё равно открывает профиль ради снимка. Код выхода 3 = мертва.
   Балансовый чекер New-API куки сырым запросом шлёт спокойно: там авторизация к UA не
   привязана, запрет касается именно github.com.
5. Дублирование профилей (одна сессия в 3–5 папках) оказалось не только мусором, но и
   резервом: у всех трёх убитых аккаунтов живая сессия нашлась в другом профиле, и
   `newapiAddGithub` перебирает источники по очереди именно поэтому.
6. **Скан профилей стоит DPAPI, поэтому его НЕТ в пути запроса.** `profileAesKey` поднимает
   процесс PowerShell на КАЖДЫЙ профиль, и вызов **синхронный** — он блокирует событийный
   цикл, то есть дашборд не отвечает НИ НА ЧТО, пока идёт скан. На 48 профилях это 30
   секунд; на элевированном процессе (`restart-dashboard.bat` поднимает дашборд от
   администратора) он однажды не вернулся вообще: `:8200` слушал, соединения копились в
   `CLOSE_WAIT`, `/api/logs` тоже молчал, а в `tasklist` из обычной консоли ни node, ни его
   powershell даже не видны. Поэтому:
   - индекс строит **отдельный процесс** `routing/gh-index-build.js`
     (`ghRebuildIndex()` спавнит его detached, `--force` — перечитать всё);
   - дашборд только читает JSON: `indexInfo()` / `profilesFromIndex()` /
     `indexOutdatedDirs()` (последняя — чистый `stat`, без расшифровки). **3 мс.**
     `indexByLogin()` по умолчанию берёт индекс с диска, а не свежий скан;
   - индекса нет → `/api/gh/available` отдаёт `building:true` и **не ждёт**; модалка
     показывает «строю индекс профилей» и переспрашивает раз в 1.2 с (до 12 раз);
   - **индекс УСТАРЕЛ (данные есть, но пересобираются в фоне) → модалка тоже
     доследивает.** Раньше фронт в этом случае рисовал старый список один раз и
     замирал: только что зарегистрированный аккаунт числился свободным, а закрытый
     браузер — «профиль занят», и правду показывал лишь F5 всей страницы. Теперь
     пока приходит `building:true`, `newapiSeedLoad()` перечитывает и
     перерисовывает сам — раз в 1.5 с, до 20 раз, только при открытой модалке
     (таймер гасится в `closeGhSeedModal`), в подсказке «список обновится сам»;
   - `ghWarmIndexOnBoot()` запускает сборку через 1.5 с после старта.
   Кеш индекса — `github/sessions/_profile-index.json`, годность по **mtime файла
   `Default/Network/Cookies`**: DPAPI платится один раз в жизни профиля.
   Замеры: сборка с нуля **734 мс**, повторная **6 мс**, ответ эндпоинта **8–92 мс**.
7. **`-args` не работает с `powershell -Command`** (только с `-File`). Ловушка стоила
   получаса: `$args[0]` оказывался пуст, `ReadAllLines('')` падал, `warmAesKeys` молча
   откатывался на процесс-на-профиль — 30 с вместо 0.7 с, и в логе ни слова. Теперь путь к
   файлу блобов вклеен в саму команду (кавычки удвоены), а ошибка батча **не глушится**:
   `gh-index` пишет в Server Logs `⚠️ DPAPI-батч упал: …`. Мораль общая: молчаливый откат на
   медленный путь неотличим от зависания.

## Outlook-почты (ol) — менеджер купленных ящиков · заведён 2026-08-31

Второй менеджер покупок рядом с 🐙: там гитхабы, здесь **почта**. Появился под HCNsec — у
`api.hcnsec.cn` `github_oauth = false`, единственный вход в панель это email + пароль с
кодом подтверждения, и без своего пула ящиков девятый шлюз не заводится вовсе. Вкладка 📧
«Outlook-почты», счётчик в сайдбаре — живых из всех.

🔴 **Почему у ящика есть профиль браузера, а не только пара логин-пароль.** Живая проба
31.08: `outlook.office365.com:993` отвечает `AUTH=XOAUTH2 LOGINDISABLED` — базовую
авторизацию Microsoft выключил, пароль ящика к IMAP **не подходит**. Значит письмо с кодом
читается только из залогиненной сессии, и пароль в записи нужен для входа **в профиль**, а
не в почту. Отсюда вся конструкция: профиль Chromium на ящик, снимок сессии, читалка на
Playwright.

Файлы: `outlook/accounts.json` — пул (в `.gitignore`; пишется через `.tmp` + `rename`,
иначе два процесса теряют запись), `outlook/profiles/acct_<id>/` — профиль на ящик,
`outlook/sessions/<id>.json` — снимок `storageState`. Запись: `id` вида `ol_<ts>_<n>`,
`email`, `password`, `kind` (`personal` | `student` — по домену, `*.edu`, `*.edu.<cc>`,
`*.ac.<cc>`), `nickname`, `status` (`unknown` | `live` | `dead` | `locked`), `usedOn` —
метки «израсходован на этом шлюзе» с датой, `sessionAt`, `lastCheck`.

Роутов **12**, все в `transparent-proxy.js`: `list`, `import`, `add`, `rename`, `delete`,
`status`, `mark`, `open`, `code`, `available`, `health-check`, `health-progress`. Логика
пула вынесена в `routing/lib/outlook-pool.js` — по образцу `freemodel/lib/tg-pool.js`, но
без его минусов (у GitHub-пула она размазана по трём файлам, и его собственные регрессы на
это жалуются).

### Парсер чеков: почему он на сервере и с обязательным превью

Файл из магазина — это **письмо-чек**, а не список: сверху «Заказ: …», реклама со
ссылками, рамка `↓↓↓↓ Ваш заказ: ↓↓↓↓`, и только потом строки. Поэтому парсер чистого
ввода не требует: строку берём, если в ней есть адрес почты, остальное — шум (`NOISE_RE`).
Разделитель **ищется, а не задаётся**: магазины отдают `:`, `;`, `|` и табы. Позиции полей
тоже не фиксированы — у восьми ящиков это `почта:пароль`, но в тех же чеках соседние
строки бывают шестипольными, и правило «второе поле = пароль» на них врёт: ищем адрес,
пароль — первое непустое поле после него, хвост (резервная почта, дата, токены) храним как
есть.

🪤 **В одном чеке лежат строки ДРУГОЙ покупки.** Формат `почта:пароль:2FA-секрет` — это
GitHub-аккаунт, и его пароль к ящику не подходит: завёл такую строку почтой — получил
профиль, в который не войти, и узнал об этом только руками. Отсекаем по хвосту:
base32-секрет (`A-Z2-7`, от 10 символов) в пароль и в резервную почту не попадает никогда.
Проверено на живых файлах: два чека по 10 и 3 строки с outlook в конце отсекаются как «нет
пароля», третий (10 строк `gmail:пароль:2FA`) — этой проверкой. Отсюда же `dryRun` у
`/ol/import` — не удобство, а обязательный шаг: превью показывает, что парсер понял, **до**
записи на диск.

### Код из письма, занятость, health

- **`POST /ol/code { id }` → `outlook/read-code.js acct_<id>`.** В stdout ровно одна строка
  JSON (`{ok, code, from, subject, at, link}`), вся отладка в stderr; дашборд отдаёт ответ
  читалки **как есть**, не переупаковывая — разбор письма живёт в одном месте. Коды
  возврата: `0` код найден, `1` ошибка, `2` таймаут 60 с, `3` `session_expired`. Последний
  значит «скажи человеку открыть ящик и войти», а не «кода нет», и это разные вердикты.
  Осматриваются 3 верхних письма. Селекторы — только ARIA-роли и служебные атрибуты: язык
  интерфейса купленного ящика заранее неизвестен, на подписи вида «Список сообщений»
  опираться нельзя. Студенческие ящики Microsoft держит на других хостах, поэтому «почтой»
  считается любой из `outlook.{live,office,office365}.com` и `outlook.cloud.microsoft` —
  иначе на школьном ящике вернём `session_expired` при живой сессии.
- 🪤 **Одно окно на профиль.** Второй Chromium на тот же профиль не поднимется
  (ProcessSingleton), а снаружи это «кнопка молча не работает». Живые окна держит
  `olLkPids`; при открытом окне `/ol/code` отвечает **409** с внятным «код видно в нём».
  Карта живёт в памяти процесса — рестарт прокси её теряет, и тогда повторный клик упрётся
  в занятый профиль с той же понятной ошибкой.
- **Занятость — `usedOn` + `/ol/mark`.** `GET /ol/available?tag=hcnsec` отдаёт первый
  годный ящик под регистрацию: годен = статус не `dead` и нет метки этого тега. Внутри
  годных вперёд ставятся те, в которые **уже входили** (есть профиль или снимок): на
  чистом профиле автоподстановка встанет насмерть, хотя рядом лежит готовый. Ту же связку
  зовёт `/hn/add-outlook`, только напрямую функцией, а не по HTTP — лишний round-trip на
  себя же был бы ещё одним местом, где половина операции может не доехать.
- **Health — фоновый прогон** со `scope: unchecked | all`, прогресс отдельной ручкой
  `/ol/health-progress` (для подписей кнопок). 🪤 Внутри цикла обязательна уступка циклу
  событий (`setImmediate`), иначе весь прогон уходит в один тик и прогресс прыгает с 0 на
  100. Итог в лог: свежих / старых / без снимка.
- **Отказ читалки едет под кодом 200** с `ok: false` и текстом: HTTP-запрос прошёл
  нормально, не сложилось у читалки. Как у остальных ручек этого файла — фронт разбирает
  тело, а не код.

## Плагины / MCP / Скиллы — вкл/выкл

`GET /api/plugins/list` отдаёт объединение установленных
(`~/.claude/plugins/installed_plugins.json`) и включённых
(`settings.enabledPlugins`). Тоггл шлёт **весь** `enabledPlugins` через
`/api/settings/apply` (shallow-merge верхних ключей). Рекомендованный набор —
константа `PLUGIN_RECO` в `proxy-dashboard.html`; кнопка «★ Включить
рекомендованные» добавляет их, не трогая остальные. Установка новых из
маркетплейса не реализована (нужен `claude plugin install`).

MCP-серверы (правая колонка): `GET /api/mcp/list` читает `~/.claude.json` —
глобальные `mcpServers` + проектные `projects[*].mcpServers`. У Claude Code нет
флага «выключен», поэтому `POST /api/mcp/toggle` перекладывает конфиг сервера
в стэш-ключ `_disabledMcpServers` (Claude Code его игнорирует) и обратно.
Перед каждой записью — timestamped-бэкап `~/.claude.json.bak-*`.

Скиллы (секция во всю ширину, добавлена 2026-09-11): `GET /api/skills/list` —
59 записей из трёх источников, потому что списка скиллов не отдаёт ни CLI, ни
какой-либо файл (`/skills` не показывает встроенные, `/context` интерактивен).
Личные сканируются из `~/.claude/skills/*/SKILL.md`, плагинные — из
`installPath` каждого плагина (`skills/*/SKILL.md` **и** `commands/*.md`:
команды Claude Code отдаёт тем же Skill-тулом), встроенные держатся
захардкоженным снимком. Тоггл шлёт **весь** `skillOverrides` через
`/api/settings/apply`, как и плагины.

Три вещи, которые ломают наивную реализацию:

- **Ключ — имя каталога, а не `name` из frontmatter.** У 8 из 14 личных скиллов
  они расходятся (`taste-brutalist-skill` → `industrial-brutalist-ui`), а CC
  зовёт их по каталогу. Ключ по frontmatter записался бы молча и не сработал.
- **Плагинные скиллы `skillOverrides` не управляются вообще** — формы ключа
  `plugin:skill` нет, выключатель один: весь плагин. Отдаются `controllable:false`.
- **Проектный scope бьёт пользовательский** (`.claude/settings.json` >
  `~/.claude/settings.json`), а панель пишет в самый слабый — поэтому список
  отдаёт `shadowedBy`, иначе он показывал бы «ВКЛ» на выключенном скилле.

Значения `skillOverrides`: `on` / `name-only` / `user-invocable-only` / `off`,
**отсутствие ключа = `on`** (включение = удаление ключа). Рестарт Claude Code,
в отличие от плагинов и MCP, не нужен — он следит за файлами настроек.

---

## Telegram-пульт (`tgbot/`)

Удалёнка с телефона: переключать бэкенды/ключи как на дашборде + клодкодить.
Тонкий слой — логику ротации НЕ дублирует, дёргает `:8200` по HTTP.

- `tgbot/bot.js` — telegraf, long-poll. **Whitelist** по `ALLOWED_USERS` (Telegram ID)
  обязателен: бот выполняет произвольный код. Команды: `/status`, `/backends`
  (inline-кнопки свича), `/cd`, `/pwd`, `/new`, `/stop`; свободный текст → claude.
- `tgbot/dashboard-api.js` — fetch-обёртки к `/__switch/api/{status,switch,
  freemodel/*,al/*,conduit/*,freemodel/auto/*}`. Кнопки пула активируют «лучший»
  ключ (fm — через авто-ротатор, al/cdt — первый из `*/sessions`).
- `tgbot/claude-session.js` — headless `claude -p <текст> --output-format json
  --dangerously-skip-permissions [--continue]` в выбранном cwd. Контекст между
  сообщениями держит сам claude через `--continue`; `--output-format json` даёт
  чистый `{result, total_cost_usd, is_error}` без TUI-мусора (поэтому node-pty НЕ
  нужен). cwd ограничен `ALLOWED_ROOTS` (Autoreger_Clean + D:\WORMALIENAIGIGANT).
- **apiKeyHelper-связь:** бот не трогает ключи — `claude` сам читает активный
  `*-active-key.txt` из settings.json на каждый запрос (TTL=0). Свич бэкенда в ТГ
  → следующий запрос claude едет на новом ключе без перезапуска.
- Секрет `tgbot/.env` (BOT_TOKEN, ALLOWED_USERS) — gitignored. Шаблон `.env.example`
  закоммичен. Запуск: `npm run tgbot`.

---

## VPS-режим («Экран VPS» для друга)

Опциональный режим: дашборд крутится на арендованной VPS, друг заходит через
HTTPS+пароль и видит рабочий стол VPS прямо во вкладке. Браузеры
(Chrome/Playwright/Camoufox) запускаются **headed** в desktop-сессии, не headless.

- **VPS:** Ubuntu 24.04, 2–4 CPU / 4–8 GB RAM. Графику ставим сами (XFCE +
  tigervnc-standalone + novnc), не берём «VPS с GUI» как услугу.
- **Порты:** наружу только `443` (дашборд) и `22` (по ключу, лучше allowlist).
  VNC/noVNC/internal API слушают `127.0.0.1`/docker net и наружу не светятся.
- **Reverse proxy:** один Caddy/Nginx терминирует HTTPS и проксирует:
  `/` → дашборд `:8200`, `/vnc` → noVNC (только после auth дашборда, не отдельным портом).
- **Auth:** вход на дашборд по паролю (basic-auth у reverse proxy ИЛИ своя
  сессия в `transparent-proxy.js`). noVNC отдельного пароля не имеет — закрыт
  за дашбордом. Админские `/__switch/api/*` наружу без auth не отдавать.
- **Вкладка «Экран VPS»:** `<div data-tab-content="vps">` с noVNC-клиентом
  (iframe на `/vnc/vnc.html?host=...&path=...` или JS-клиент в самой вкладке).
  Кнопки: «Открыть Chrome», «Открыть Camoufox», «Перезапустить экран», «Стоп браузеры».
- **Браузеры:** `headless:false`, запуск внутри XFCE-сессии VNC. Playwright
  `launch({headless:false})`, Camoufox — обычный headed. Для CLI-запуска ставим
  `DISPLAY=:1` (или через `xvfb-run`, если отдельная headless-сессия всё же нужна).
- **Секреты:** токены/ключи в `~/.claude/` на VPS; бэкап `freemodel/`,
  `conduit/accounts/`, `routing/*-keys.json` обязателен. VPS без бэкапа = потеря пула.

> Ponytail: вместо отдельного VNC-сервиса в дашборде можно проксировать `/vnc`
> прямо в Caddy и встроить iframe — меньше кода, чем тащить noVNC-клиент в HTML.
> Добавлять свой VNC-клиент в `proxy-dashboard.html` только если reverse-proxy
> вариант не заживёт.

---

## Перенос папки репо (можно куда угодно)

Внутри репо абсолютных путей нет: все скрипты считают корень от своего файла
(`__dirname` / `Path(__file__)` / `%~dp0` / `$PSScriptRoot`), `tgbot` берёт корень
от себя (`DEFAULT_CWD` пустой = корень репо, битое значение игнорируется),
`freemodel/lib` и `internal/*` подключаются относительными require. Порты не
зависят от пути.

Снаружи репо остаются ссылки, которые переезд ломает:

| Что | Где | Кто чинит |
|---|---|---|
| `statusLine.command` → шим `~/.claude/autoreger-statusline.sh` | `~/.claude/settings.json` | дашборд сам при старте (`healStatuslinePath`: пишет указатель на корень, копирует шим, переводит на шим прямой/мёртвый путь; бэкап в `settings-backups/`) |
| ключ проекта + `githubRepoPaths` | `~/.claude.json` | `tools/fix-paths-after-move.ps1` |
| история сессий и **память агента** (`memory/`) | `~/.claude/projects/<слаг-пути>/` | тот же скрипт (переименовывает каталог; слаг = путь, где всё не-буквенно-цифровое → `-`) |
| `DEFAULT_CWD` | `tgbot/.env` | тот же скрипт (обнуляет) |
| `tools/tg-venv` | venv помнит место создания | тот же скрипт (проверяет импорты, при поломке пересобирает по `tools/tg-venv-requirements.txt`) |

Порядок: погасить сервисы (папку держат cwd процессов — дашборд `:8200`,
конвертеры `:20126/20130/20131/20132`, keepalive `:20133/20155/20156/20157/20158`; последний
обслуживает Claude Code, поэтому переносить из обычного терминала, а не из-под CC)
→ переместить папку → `powershell -NoProfile -ExecutionPolicy Bypass -File
tools\fix-paths-after-move.ps1` (есть `-DryRun` и `-OldPath`) →
`routing\restart-dashboard.bat`.

Мелочь про длину пути: самые глубокие файлы — профили браузера в
`freemodel/lib/camoufox_*_profile_*` (одноразовые, gitignored, вместе дают
десятки ГБ). Перед переносом их проще снести — и MAX_PATH не упрётся, и копирование
станет быстрым.

## Обновление кода: один безопасный pull на всех входах

Два входа — кнопка «⬇ Обновить дашборд» в Настройках (ручка
`POST /__switch/api/dashboard/update-pull`) и пункт «Обновить» в хабе
(`node hub.js update`). Реализация одна: **`tools/git-pull-safe.js`**. Дублировать
«умный» шаг нельзя — уже пробовали, и глупый путь однажды оказался единственным
доступным (разбор — Obsidian, `Debug Reference — приложения и сервисы`).

> До 24.08 входов было три: `UPDATE.bat` → `update.sh` тянул код, а рестарт стека в
> конце делал только `FIX.bat` → `fix.sh`. Из-за этого «обновил» и «обновление
> применилось» были разными событиями — на диске новый код, в памяти старый. Теперь
> обновление всегда заканчивается перезапуском, а `FIX` снят.

Проблема, из которой всё выросло: рабочая копия у пользователя почти никогда не
чистая. Дашборд сам перезаписывает **трекаемые** JSON'ы (тир-карты провайдеров,
`proxy-target.json`, `fm-openai-config.json`, `ar-checkin.json`, тумблер
`frontdoor.json`), поэтому наивный `git pull --ff-only` упирался в «local changes
would be overwritten» навсегда — а починка этого доезжает только через тот же pull.

| Расклад | Что делает `pullSafe()` |
| :--- | :--- |
| грязный трекаемый файл состояния | контент в память → `git checkout --` → pull → вписать назад, молча (`preserved`) |
| **untracked** тир-карта (дашборд создал файл раньше, чем он появился в апстриме) | то же, но убирает `fs.unlink` — git'у откатывать нечего |
| правки в коде | `blocking` → 409 в UI со списком, `--stash` прячет по подтверждению |
| **untracked** чужой файл, который завёл апстрим | то же; `git stash push` получает `-u` |
| свои коммиты разошлись с master | `diverged: true` + текст «История разошлась: N своих / M в апстриме» и `git pull --rebase`. Автопочинки нет |
| файл состояния **грязный только переводами строк** | то же, что грязный трекаемый — но найти его умеет лишь `git diff-files`, см. ниже |

Что важно не сломать:

- **Состояние определяется паттерном, а не списком.** Любой трекаемый
  `routing/<что-то>-modelmap.json` — файл состояния: его единственный писатель
  это вкладка провайдера. Перечисление `LOCAL_STATE_FILES` осталось якорем для
  теста; заводя провайдера, забытую карту уронит проверка D.
- **Untracked приходится парсить из текста git'а.** `git diff --name-only HEAD`
  неотслеживаемое не видит в принципе — файла нет ни в индексе, ни в HEAD.
- **Грязь спрашивается ДВУМЯ командами, потому что одна врёт.**
  `git diff --name-only HEAD` сравнивает после нормализации переводов строк,
  поэтому файл, разошедшийся с индексом только CRLF/LF, для него чистый — а
  `git pull` в него всё равно упирается. Дашборд пишет состояние из Node
  (`JSON.stringify + '\n'` = LF), `*.json text` + `core.autocrlf=true` требуют в
  рабочей копии CRLF: `git diff` по файлу ПУСТ (откатывать нечего), pull встаёт.
  Ловит только `git diff-files`; берётся объединение обеих команд. Плюс
  `.gitattributes` держит `eol=lf` на всех файлах состояния — тогда расхождение
  не возникает вовсе и обычный `git pull` из консоли тоже не встаёт.
- **Коды выхода CLI — контракт с батниками:** `0` обновлено · `3` мешают правки
  кода · **`4` история разошлась** · `1` прочее (нет сети, конфликт, не репо).
  По 4 вызывающий обязан остановиться: ниже в обоих скриптах лежит
  `git fetch && git reset --hard origin/master`, который выбросил бы ровно те
  коммиты, из-за которых pull и не прошёл. Раньше именно так и происходило —
  батник был опаснее кнопки, хотя считался путём обхода для запертых.
- **Сам reset закрыт вторым замком:** `git rev-list --count @{u}..HEAD` > 0 →
  не ресетим. Нужен для пути «node не найден», где кода 4 не будет вовсе.
- **stash только по подтверждению и только по путям.** Молча спрятать чужие
  правки — сюрприз, пусть и обратимый; `git stash push -- <пути>` без
  ограничения путями уносит и то, что pull'у не мешало.
- **Регресс-тест:** `node tools/test-git-pull-safe.js` — 56 проверок в
  одноразовом репо, включая H, который вырезает блок обновления из **живых**
  `update.sh` / `fix.sh` и проверяет, что на расхождении HEAD не сдвинулся, и K,
  который требует `eol=lf` на каждом файле состояния через `git check-attr`
  (по тексту `.gitattributes` проверять смысла нет — строчку забыть так же
  легко, как забыли `xpeach-modelmap.json` в перечислении).
  Гонять после любой правки апдейтера.
- **После обновления нужен рестарт дашборда** — HTML читается с диска, а живой
  процесс держит старый `transparent-proxy.js`. Поп-ап после апдейта предлагает
  отдельную кнопку.

## Установщики: база / тяжёлый стек / общие хелперы

Разделено 2026-08-20. Было: один `install.sh` на 543 строки и ~20 вопросов —
он одновременно ставил зависимости, выпрашивал секреты в терминале, тянул
Python-стек и в хвосте диагностировал ключ курлом. `install-mac.sh` при этом
вышел на 266 строк и два вопроса, и разница читалась как «виндовый наляпистый».

| Файл | Роль |
| :--- | :--- |
| `install.sh` | Windows-база, ~240 строк, **3 вопроса**: winget (если нет node/git) · git identity (если не настроен) · запустить дашборд |
| `install-deps.sh` | Тяжёлое и опциональное: Python 3.11 + Camoufox + grok-launcher + tg-venv + портативный Telegram, `sqlite3.exe`, OmniRoute в Docker, `.env` ТГ-бота. Зовётся в конце `install.sh`, работает и сам по себе |
| `install-lib.sh` | `b/ok/warn/err/step/have/ask/prompt/set_env` + режим `AUTO`. Общий для двух файлов выше |
| `install-mac.sh` | macOS, **standalone**: качается одним файлом через `curl` в bootstrap-однострочнике, поэтому `. install-lib.sh` ему нельзя — свои 6 хелперов он держит сам |

Что важно не сломать:

- **Установщик выбирается по ОС, а не «один на всех».** `update.sh:82` и
  `fix.sh:69`: `[ "$(uname -s)" = "Darwin" ] && INSTALLER=install-mac.sh`. Файлы
  НЕ взаимозаменяемы (`install.sh` правит user-PATH, ищет `Git\usr\bin` с
  `cat.exe`, рассчитывает на Git Credential Manager; `install-mac.sh` — CLT,
  Homebrew, `brew shellenv`), а защиты по ОС внутри `install.sh` нет ни строки.
  Без развилки обновление на маке тянуло код и разваливалось в чужом
  установщике: код уже новый, а человек видел ошибку про Git for Windows и
  читал её как «обновление не пришло» (первый маковский пользователь так и
  застрял на версии от 20.08 — 29 коммитов).
- **`AUTO=1` — контракт `update.sh` и `fix.sh`, и его обязаны понимать ВСЕ
  установщики.** В этом режиме ни одного `read`, а дефолты вопросов в
  `install-deps.sh` ровно те, что были в старом install.sh (Python `Y`, sqlite3
  `Y`, OmniRoute `N`, ТГ-бот `N`). Поднимешь дефолт — и обновление у друга
  начнёт молча ставить Docker. `install-mac.sh` определял неинтерактивность
  только по отсутствию tty (`! -t 0`), поэтому из апдейтера с живым терминалом
  всё равно вставал на вопросах: у него теперь `AUTO=${AUTO:-0}` + предикат
  `noask()` = «AUTO или нет tty». `ask()` из `install-lib.sh` ему брать нельзя —
  при bootstrap-запуске одной строкой репо на диске ещё нет, а первый вопрос
  задаётся до клонирования.
- **Паузы «дождись GUI и нажми Enter» в авто-режиме запрещены.** Xcode CLT
  подтверждаются в графическом окне, ждать там некому: под `noask` скрипт падает
  с внятной причиной вместо вечного ожидания ввода.
- **Секреты установщик не спрашивает.** Ввод API-ключа, `BOT_TOKEN` и
  `OMNIROUTE_API_KEY` из базы убран: в терминале секрет остаётся в скроллбэке и
  в истории шелла. Ключ бэкенда вписывается в дашборде. (`BOT_TOKEN` и
  OmniRoute-ключ остались в `install-deps.sh` — там это осознанный опт-ин.)
- **Диагностика — в `doctor.sh`, не в установщике.** Проверка ключа переехала
  туда разделом 11 и по пути стала полезнее: пингует `ANTHROPIC_BASE_URL` даже
  когда `apiKeyHelper` нет вовсе (сейчас типичный случай — базовый URL смотрит
  в локальный `keepalive-proxy`, ключ подставляет прокси). Различает `000`
  (прокси не поднят), `401/403` (ключ дохлый), `502/503/504` (жив, но апстрим
  лежит) и `404/405` (норма для локального прокси).
- **`install.ps1` не тронут** — 102 строки bootstrap'а, зовёт `bash install.sh`.

### `tools/tg-venv-python.js` — где интерпретатор venv

`python -m venv` раскладывает venv по-разному: `Scripts/python.exe` на Windows,
`bin/python` на macOS. Виндовый вариант был **захардкожен** в четырёх местах
(`transparent-proxy.js` `handleTgOpen`, `tgbot/stt.js`, `doctor.sh`, `fix.sh`), из-за
чего на маке «✈ Открыть TG» и STT отдавали «venv не создан» при полностью живом
venv. Теперь один резолвер: перебор `Scripts/python.exe` → `bin/python3` →
`bin/python`, переопределение через `TG_VENV_PYTHON` (у STT исторически ещё и
`STT_PYTHON`), а при отсутствии venv он возвращает **ожидаемый на этой платформе**
путь — вызывающий печатает его в ошибке, иначе юзеру нечего искать.

`handleTgOpen` спрашивает резолвер **на каждый запрос**, а не один раз при загрузке
модуля: venv мог появиться после старта дашборда (UPDATE.bat), и закешированный
«не найден» держался бы до рестарта прокси. Сам `require` обёрнут в `try`: если
обновление приехало не целиком, дашборд не должен умирать на загрузке из-за одной
кнопки — откат на виндовый layout, ломается только ✈. То же в `tgbot/stt.js`
(иначе падал бы весь бот), и `install.sh` так же проверяет наличие `install-lib.sh`
/ `install-deps.sh` до первого их использования и выходит с кодом 1 и внятной
причиной вместо каскада «ask: command not found».

### ТГ-менеджер на macOS (написано вслепую, не проверено на Darwin)

Поддержан **только** ТГ-менеджер, не автореги. Camoufox сюда не входит осознанно:
пины (`camoufox==0.4.11`, `playwright==1.60.0`) подобраны на Windows, мак-колёса не
проверялись, и вслепую они дают сломанную установку вместо работающей.

- **venv** (`install-deps.sh`, ветка `IS_MAC`): Python 3.11 берётся по абсолютному
  пути из `brew --prefix python@3.11` — brew не кладёт свои питоны в PATH под этим
  именем гарантированно (та же грабля, что с `brew shellenv` в `install-mac.sh`).
  Запасной вариант — системный `python3`. Реквизиты те же
  (`tools/tg-venv-requirements.txt`), лог сборки в `$TMPDIR/tg-venv-install.log`, при
  падении печатается хвост: вероятные виновники на маке — `PyQt5` или `TgCrypto`
  без готового колеса под arm64.
- **Клиент** (`tools/tg-open.py`): портативной сборки Telegram под мак не
  существует, поэтому `telegram_candidates()` ищет `.app` — свой в репо, затем
  `/Applications`, затем `~/Applications` (её ставит `brew install --cask telegram`).
  Изоляция профилей держится на `-workdir`, а не на копии бинаря, так что общий
  `.app` аккаунты не смешивает.
- **Отвязка процесса**: `DETACHED_PROCESS` — виндовый флаг, `start_new_session`
  (setsid) — POSIX-ный, и передавать его на Windows нельзя (`subprocess` бросит
  `ValueError`). Поэтому kwargs собираются по `sys.platform`, а виндовая ветка
  осталась ровно той же — проверено здесь: `--check` проходит, клиент резолвится в
  прежний портативный `Telegram.exe`, `Popen` те же kwargs принимает.

Что на маке ещё **не** заработает: Camoufox-автореги (см. выше) и всё, что тянет
`sqlite3.exe`-специфику — но сам `sqlite3` в macOS системный, `install-deps.sh` его
только проверяет.

## macOS: обёртка-совместимость (ноль правок Windows-кода)

Дашборд рассчитан на Windows, но весь функционал (ключи ar/go/tb, балансы,
добавление аккаунтов, ЛК-браузеры) работает и на Mac друга через **обёртку**:
дополнительные файлы в репо, существующий код не тронут.

**Почему это работает.** Весь Windows-код в дашборде сводится к:
`netstat -ano` + `taskkill /F /PID` (в try/catch, парсинг по regex
`:PORT\s+\S+\s+LISTENING\s+(\d+)` — transparent-proxy.js ~3487/3295/7573,
keepalive-spawn.js:23) + `sqlite3` + `python` + `curl.exe`/`clip.exe`.
Обёртка подменяет их **shim-ами в PATH** и env `SQLITE3=/usr/bin/sqlite3` —
код начинает работать на macOS без единой правки.

| Файл | Роль |
|---|---|
| `mac-support/shims/netstat` | эмитит Windows-формат из `lsof -nP -iTCP -sTCP:LISTEN` (BSD sed, без gawk) |
| `mac-support/shims/taskkill` | `/F /PID N` → `kill -9 N`, `/F /IM x` → `pkill -9 -x x` |
| `mac-support/shims/curl.exe`, `clip.exe`, `python`, `python.exe` | прокладки на curl/pbcopy/python3 |
| `routing/restart-dashboard.sh` | аналог `restart-dashboard.bat`: чистит 8 портов через `lsof -ti`, `PATH`+`SQLITE3`, старт fm-rot :20126 / fm-oa :20130 / vyce :20131 / transparent-proxy :8200, poll статуса, `open` UI |
| `install-mac.sh` | bootstrap (git → clone → `exec` себя из клона) → Xcode CLT → Homebrew → node/git → `npm install` → `npx playwright install chromium` → `npm i -g @anthropic-ai/claude-code` → копирует `*.example` → `chmod +x` + `xattr -cr` |
| `DASHBOARD.command` | двойной клик: `xattr -cr .` + `bash routing/restart-dashboard.sh` |
| `docs/MAC-SETUP.md` | инструкция для друга |
| `docs/STATUSLINE.md` | «внизу CC пусто» — починка в одну команду + почему ломалось (Windows и mac) |

Установка одной строкой на голом маке (она же в README) — симметрично `install.ps1`:
`/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/WormAlien/hub-cc/master/install-mac.sh)"`

Bootstrap-блок в начале скрипта: если рядом нет `package.json` и
`routing/restart-dashboard.sh` — значит запущено вне репо, ставим CLT (в них git),
`git clone` в `$PWD` (или `HUBCC_DIR`, старое имя `VCACM_DIR` — фолбэк), `exec bash <clone>/install-mac.sh`.
Путь скрипта берётся из `${BASH_SOURCE[0]:-$0}`: при `bash -c` он пуст, `$0` = `bash`,
`dirname` даёт `.` → cwd → уходим в bootstrap; при `bash install-mac.sh` — папка репо.

**Только `bash -c "$(curl …)"`, не `curl … | bash`:** при пайпе stdin занят телом
скрипта, и `read` (ожидание CLT, «запустить дашборд?») читает остаток скрипта
вместо ответа юзера. Так же бутстрапится Homebrew.

Нюансы:
- git с Windows **не выставляет exec-bit сам**, поэтому он прописан прямо в индексе
  (`git update-index --chmod=+x` → режим `100755` у `DASHBOARD.command`, `install*.sh`,
  `routing/*.sh`, `mac-support/shims/*`). До этого файлы приезжали как `100644`:
  права ставил только установщик, и первый же `git pull`, задевший
  `DASHBOARD.command`, снова их сбивал — двойной клик падал с «нет прав доступа»
  (поймано живьём после переноса папки). Плюс `restart-dashboard.sh` восстанавливает
  права на shim-ы, `routing/*.sh` и `DASHBOARD.command` при каждом старте — на
  случай старых копий репо, где в индексе ещё `100644`.
- Балансы AR/GO/TB — чистый HTTP через `keepalive-proxy.js`, там Windows-вызовов
  нет; OAuth Keychain macOS уже обработан кодом (transparent-proxy.js ~282-283).
- `better-sqlite3`/`node-pty` собираются на Mac автоматически (нужен Xcode CLT);
  `better-sqlite3` нужен для точного баланса (ленивый биндинг: `sqliteModule()` в
  `newapi-account.js` пробует `new Database(':memory:')` — иначе отказ сборки не виден).
- Автореги (Camoufox/rebrowser/Telegram) — вне охвата обёртки, для сценария
  «свои аккаунты» не нужны.
- `.gitattributes`: `mac-support/shims/*` и `*.command` — строго `eol=lf`.
- **Две грабли чистого мака** (обе пофикшены, но не проверены на живом Darwin):
  `command -v git` **врёт** — `/usr/bin/git` есть всегда, но без CLT это shim,
  который лишь открывает диалог «установить инструменты разработчика» и падает.
  Годность git → `xcode-select -p`, не наличие файла. И установщик Homebrew
  **не кладёт brew в PATH**: на Apple Silicon это `/opt/homebrew/bin`, которого в
  дефолтном PATH нет → `brew install node` упал бы с `command not found`, а
  поставленный node не нашёлся бы потом в `DASHBOARD.command`. Функция
  `brew_shellenv()` делает `eval "$(brew shellenv)"` в сессию **и** дописывает
  строку в `~/.zprofile` (двойной клик `.command` → login-shell zsh → подхватит).

- **Точный баланс на macOS — своя схема куки** (замер на живом маке 2026-08-20,
  Chrome for Testing 148, Intel: 11/11 куки в 6 профилях). БД лежит в
  `Default/Cookies`, **не** в `Default/Network/Cookies` — путь проверяется по
  обоим (`cookieDbPath`). Ключ: `PBKDF2-SHA1('mock_password', 'saltysalt', 1003, 16)`,
  значение: `'v10'` + **AES-128-CBC**, IV = 16 пробелов, PKCS#7 (на Windows —
  DPAPI + AES-256-GCM). Пароль именно `mock_password`: Playwright стартует
  Chromium с `--use-mock-keychain`, и `MockAppleKeychain` отдаёт эту константу —
  ни `peanuts` (Linux-схема), ни Keychain-запись «Chromium Safe Storage» (на маке
  есть, но от другого браузера) не подходят. К Keychain код лезет только если
  дешёвые кандидаты не сработали: `security find-generic-password` поднимает
  диалог пароля в КАЖДОМ процессе (пробник + дашборд + keepalive'ы = 8 окон).
  Диагностика — `node tools/mac-cookie-probe.js` (перебирает матрицу
  пароль × итерации × шифр и печатает форму данных).
- **`git config core.fileMode false` обязателен на маке.** Права не едут с
  Windows (всё 100644), мы их доставляем `chmod`'ом — git видит 644→755 как
  локальную правку и `git pull` встаёт с «your local changes would be
  overwritten». Ставится в bootstrap после clone и при обычном запуске из репо.
- **`npm install -g` на маке падает с EACCES**, если npm-префикс системный
  (`/usr/local` — Homebrew на Intel): `claude` не ставится, юзер получает
  `command not found`. Установщик переносит префикс в `~/.npm-global` и
  дописывает PATH в `~/.zprofile`.

- **`tools/relocate.js`** — ручная кнопка «перенёс папку, что-то отвязалось»
  (обычно не нужна: пункты 1-2 делает `restart-dashboard` при каждом старте).
  Одна для Windows и macOS: перепривязывает статус-лайн, возвращает `exec`-бит
  скриптам и shim-ам, снимает карантин `xattr`, ставит `core.fileMode=false` и
  проверяет `tools/tg-venv` — Python-venv запоминает АБСОЛЮТНЫЙ путь в
  `pyvenv.cfg` при создании и после переноса не работает (пересоздаётся только
  установщиком, поэтому там лишь предупреждение).
- **Пробелы в пути репо поддерживаются** (проверено на `.../VibeCode/ABUSE HUB`):
  все подстановки путей в mac-скриптах в кавычках, шим `exec bash "$target"`.
- **Статус-лайн не хранит путь к репо.** В `settings.json` прописан шим
  `~/.claude/autoreger-statusline.sh` (эталон — `routing/statusline-shim.sh`), а он
  читает актуальный корень из `~/.claude/autoreger-root.txt`. Указатель и копию
  шима перезаписывают `restart-dashboard.sh` и `restart-dashboard.bat` при каждом
  старте, поэтому перенос/переименование папки проекта лечится сам: остановил →
  перенёс → запустил из нового места. Прямой путь в `settings.json` ломался молча,
  а копия самого `statusline-autoreger.sh` в `~/.claude` окаменевала (репа
  обновляется, CC гоняет древний файл) — шим решает обе проблемы сразу. Если
  указатель битый, шим выходит с пустым выводом: непустой CC покажет прямо в баре,
  и ошибка на каждый рендер хуже пустой строки.
- **`routing/stop-dashboard.sh`** — на маке всё стартует через `nohup … &` и живёт
  в фоне, закрытие окна Terminal процессы не убивает (на Windows окно видимое и
  закрывается вместе с ними). Гасит те же 8 портов, что поднимает рестарт.
- **Статус-лайн: три GNU-зависимости, которых на маке нет.** `timeout 2 cat` для
  чтения payload от CC (timeout из coreutils) — подстановка молча давала пустую
  строку, `model_id` становился `unknown`, контекстное окно не рисовалось вообще;
  заменено на bash-native `read -r -d '' -t 2` (0 форков, работает и в bash 3.2).
  `date -d <ISO> +%s` — GNU-синтаксис, у BSD `-d` это флаг летнего времени →
  возраст кеша баланса и остаток cooldown не считались; `date +%s%3N` BSD не
  умеет и оставляет `%3N` в строке → арифметика возраста ломалась молча. Обе
  подменены на `_iso_epoch()` / `_now_ms()` с BSD-ветками.
- **Статус-лайн: остальные грабли «пусто внизу CC» (закрыто 2026-08-20).** Симптом
  всегда один — внизу видно только подсказку `← for agents`, строки бара нет,
  ошибок нигде; поэтому кажется, что мешает подсказка. Причины были:
  - **CRLF в указателе.** `restart-dashboard.bat` пишет `autoreger-root.txt` через
    cmd `echo`, то есть с `\r`. Шим читал путь вместе с `\r`, файла по
    `C:/repo\r/routing/…` нет → пустой вывод. Теперь шим срезает `\r` и хвостовой
    слэш сам (лечит любой источник указателя, включая чужие копии).
  - **Шим искал `.claude` только по `$HOME`.** Если `bash` в PATH — WSL-овский
    (`$HOME=/home/user`), указателя там нет; воркер такой фолбэк имел, шим — нет.
    Добавлен тот же `%USERPROFILE%` + `wslpath`/`cygpath`.
  - **Запуск в обход `restart-dashboard`.** `START.bat` и `node routing/transparent-proxy.js`
    руками указатель не писали, шим смотрел в старый корень. Теперь указатель и
    копию шима пишет сам дашборд в `healStatuslinePath()` — при любом способе старта.
  - **`healStatuslinePath` не узнавал шим.** Проверка шла по имени
    `statusline-autoreger.sh`, а в `settings.json` с новой схемы стоит
    `autoreger-statusline.sh` → самопочинка была no-op для всех свежих установок,
    и мёртвый POSIX-путь (`/Users/<старый юзер>/…`) не лечился вообще (правился
    только путь с буквой диска). Теперь: путь из команды проверяется
    `fs.existsSync`, всё наше и битое переводится на шим, чужой statusLine не трогается.
  - **`ar_ready` (`🎁N`) на маке не показывался никогда:** граница суток считалась
    через GNU `date -u -d`, на BSD подстановка давала 0 и весь блок пропускался.
    Заменено арифметикой (`now - now % 86400`), ISO-граница — `date -u -r` с
    GNU-фолбэком.
  - **awk-классы `[[:space:]]`** в разборе кеша FreeModel: BWK awk на macOS до
    Ventura их не понимает → имя активного аккаунта не находилось и шкала баланса
    молча исчезала. Заменены на `[ \t]`.
  - **Диагностика.** `doctor.sh` раздел 10: путь из `statusLine.command` (парсит
    нодой — в JSON он в экранированных кавычках), существует ли файл, указатель и
    воркер по нему, живой прогон бара с тестовым payload.
- **Статус-лайн был выключен по умолчанию:** в `claude-settings.example.json`
  секции `statusLine` нет, а существующий `settings.json` установщики не
  перезаписывают. Оба установщика (`install.sh` и `install-mac.sh`) подключают его
  одним и тем же `node tools/enable-statusline.js`, который пишет команду
  `bash "<repo>/routing/statusline-autoreger.sh"` (через шим в `~/.claude/`, чтобы
  переживать перенос папки); WSL-обёртка с payload
  через `env STATUSLINE_PAYLOAD` включается только когда `bash` в PATH реально
  WSL-овский (проверка по `WSL_DISTRO_NAME`/`uname -r`, а не по платформе).
- **Пауза «Нажми Enter» только по флагу `DASHBOARD_WAIT_ENTER=1`.** Раньше стояло
  `[ -t 0 ]`, и `read` съедал следующую строку вставленного в терминал блока
  команд — на маке из-за этого молча не запускался пробник баланса. Флаг ставит
  `DASHBOARD.command` (там окно Terminal закрывается вместе с выводом).
- **Пробники для мака** (значения куки не печатают): `tools/mac-balance-probe.js
  [ar|go|tb|xp]` — весь путь точного баланса по шагам (профиль → ключ → куки →
  ответ сервера, с временем); `tools/mac-cookie-probe.js` — подбор ключа куки,
  матрица пароль × итерации × шифр плюс форма данных (по кратности длины 16
  видно, блочный ли шифр).

## Orca (внешний оркестратор агентов) — что о ней надо знать

[Orca](https://www.onorca.dev) (`stablyai/orca`, у нас 1.4.185) — desktop-IDE, которая гоняет
CLI-агентов в pty-терминалах по изолированным git-worktree. **Своих моделей у неё нет** и в
путь запроса она не входит: детектит локальный бинарь (`claude` из PATH) и запускает его с
нашим же `~/.claude/settings.json`. Проверено на живой машине 2026-08-20:

| Что | Где / значение |
|---|---|
| CLI | `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe` — **добавлен в пользовательский PATH**. `orca.cmd` отказывается форвардить `orchestration send/reply` (cmd портит тело сообщения) — там звать `.exe` напрямую |
| Конфиг агентов | `%APPDATA%\orca\profiles\local-default\orca-data.json` → `settings` |
| Наш роутинг не затеняется | `agentCmdOverrides = {}`, `agentDefaultEnv` = только `{goose:…}` — никаких `ANTHROPIC_*` |
| Модель | `agentDefaultArgs.claude = "--dangerously-skip-permissions"`, `--model` **не передаётся** → модель берётся из `settings.model`. Пояс при желании: дописать туда `--model "claude-opus-5[1m]"` |
| Свой аккаунт-свитчер | `orca account list --json` → `claude.accounts: []` — OAuth поверх нашего роутинга Orca не подсовывает |
| Скилл для агентов | `orca skills install --skill orca-cli --agent claude-code` → `~/.claude/skills/orca-cli`. Полная справка команд — `orca agent-context` |

Зачем ей front-door: терминалов с `claude` много, `env` каждый читает на старте — без
фиксированного `:20100` любой свич провайдера требовал бы перезапуска всех.

⚠️ **Никакой id из каталога Orca** (`--model aws-bedrock-opus-5` и подобные) не должен
доехать до наших шлюзов: флаг сильнее `settings.json`, а такой модели у шлюза нет.
⚠️ N агентов Orca = **один ключ шлюза**. Front-door не ретраит, но мульти-запросы keepalive × N
агентов жгут квоту и ловят рейт-лимит WAF — за балансом следить.

---

## Чек-лист: добавляем новый модуль

1. **Бэкенд:** хендлеры в `transparent-proxy.js` (роуты `/__switch/api/<module>/*`),
   при необходимости — логика в `internal/dashboard-api.js`.
2. **Сайдбар:** кнопка `<button class="nav-btn" data-tab="<module>">` в `<nav>`
   (`proxy-dashboard.html`, ~строка 106). Активные модули — в основном списке,
   архивные — в блоке «Чтим память».
3. **⚠ Whitelist видимости:** добавить имя в `DEFAULT_TABS_VISIBLE`
   (`proxy-dashboard.html`, ~строка 24866 — искать по имени константы, номер уезжает).
   Без этого `applyTabsConfig()` ставит кнопке класс `hidden` — вкладка есть в DOM, но в
   сайдбаре её не видно, и выглядит это как «вкладка не добавилась».
   🪤 **Этот список дублируется в `tools/check-hub.js`** (тест «дефолтный набор вкладок
   дашборда» сверяет массив `want` байт в байт; сейчас в обоих 14 имён). Правка только в
   HTML красит проверку хаба в красный при верном коде, правка только в чекере — наоборот,
   узаконивает пропущенную вкладку. Менять оба места одной правкой.
4. **Вкладка:** `<div data-tab-content="<module>">…</div>` в `<main>`.
5. **Загрузка:** ветка в `showTab()` (ленивая загрузка при первом открытии).
6. **Счётчик:** `#nav-count-<module>` + обновление в load-функции.
7. **Шкала (опц.):** если у модуля есть квота — переиспользовать `renderEnergyGauge`.
8. **Порт (если модуль слушает):** внести в `children()` (`routing/lifecycle.js`) —
   `respawn: false` для keepalive неактивного провайдера, `true` для того, что дашборд
   поднимает сам на boot. 🪤 **Диапазон Custom-конвертеров `20150–20299` накрывает
   keepalive-порты вкладок** (`:20155`–`:20162` сидят внутри него).
   `customFindFreePort()` исключает только порты, уже записанные Custom-провайдерам, а
   чужие номера проверяет единственным способом — «слушает ли кто-то сейчас». Keepalive
   неактивного шлюза не слушает, поэтому Custom-конвертер может занять именно его порт, и
   упадёт это позже, на активации шлюза, `EADDRINUSE` — не там, где причина.
9. **Обнови этот файл.**

Для нового NewAPI-провайдера по образцу ar/go/tb/xp/jw список длиннее — см. разделы
«XPeach (xp)» и «JustWoker (jw)»: там же перечислены грабли (whitelist сайдбара, порядок
правил в статуслайне относительно catch-all Custom, отсутствие `:2015x` в KILLPORT, хост
с поддоменом, база апстрима без `/v1`). Таблицу аккаунтов при этом **не** переписывать —
порядок, закреп, фильтр и подвал общие, подключаются четырьмя строками (`newapiRows`,
`newapiCreatedCell`, `newapiFooter`, `{ sortProv, accent }` в `table()`) плюс селект и
инпут в тулбар и запись в `NEWAPI_RERENDER` с циклом восстановления; контракт — раздел
«Таблица аккаунтов шлюза».

**Не переписывай проверку с нуля — скопируй `tools/check-justwoker.js`.** Он сверяет
пятую вкладку с эталоном `go` множествами (константы, хендлеры, хелперы, роуты, id
элементов, все реестры), а не списком строк из спецификации, поэтому ловит и то, о чём
при заведении провайдера никто не подумал. Заодно поднять счётчики в чекерах, где
теги перечислены руками: `tools/check-autorotate.js` (`MONEY_TAGS`),
`tools/check-gh-cred-pop.js` (`CRED_TAGS`), `tools/check-provider-sort.js` (селекты
`<tag>-sort`), `tools/check-1m.js` (кейсы `resolveCcModel`), `tools/mac-balance-probe.js`
и `tools/mac-cookie-probe.js` (хост + `token` для поиска куки). Перечисление там
намеренное: единственная альтернатива — регулярка по двум буквам, а она пропускает
нового провайдера **молча**, оставляя проверку зелёной.
