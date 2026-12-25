#!/usr/bin/env bash
# Autoreger statusline: provider/model │ $217.33~ │ ⧉ 139k/1M
set -u

# ---- stdin from Claude Code: model info -----------------------------------
# Первично берём payload из env STATUSLINE_PAYLOAD (кладёт его wrapper-команда
# из settings.json ДО запуска скрипта — надёжнее, чем гонять пайп через
# wslpath/cygpath, которые могут украсть stdin). Если env нет — читаем stdin,
# но ПЕРВЫМ делом, до любых subprocess-ов: WSL-интероп cmd.exe жрёт stdin-пайп,
# и потом cat не получает ничего → model_id "unknown" и мерцающий статус.
# timeout на cat: без payload в env и с открытым-но-пустым stdin cat блокируется
# НАВСЕГДА → CC убивает statusline по своему таймауту → бар пропадает целиком
# (и контекст, и баланс). 2с — потолок, обычно env есть и cat не вызывается.
#
# ВАЖНО: `timeout` — из GNU coreutils, на macOS его НЕТ. Раньше здесь стоял
# `timeout 2 cat`, и на маке подстановка молча давала пустую строку: model_id
# становился «unknown», а контекстное окно не показывалось вообще (поймано на
# живом маке 2026-08-20). Поэтому читаем bash-native `read -t` — без внешних
# утилит и без форка, работает и в git-bash, и в bash 3.2 из macOS.
payload="${STATUSLINE_PAYLOAD:-}"
if [ -z "$payload" ]; then
    IFS= read -r -d '' -t 2 payload 2>/dev/null || true
    payload="${payload:-}"
fi

# ---- дата: GNU и BSD расходятся, а на маке date только BSD ------------------
# `date -d <ISO>` — GNU-синтаксис; у BSD -d это флаг летнего времени, и разбор
# ISO падает. `date +%s%3N` (миллисекунды) BSD тоже не умеет — оставляет «%3N»
# в строке, из-за чего арифметика возраста кеша ломалась молча.
_iso_epoch() {   # ISO8601 → epoch, 0 если не разобрали
    local iso="$1" s
    s="$(date -d "$iso" +%s 2>/dev/null)" && [ -n "$s" ] && { printf '%s' "$s"; return 0; }
    iso="${iso%%.*}"; iso="${iso%Z}"; iso="${iso%%+*}"
    date -j -u -f '%Y-%m-%dT%H:%M:%S' "$iso" +%s 2>/dev/null || echo 0
}
_now_ms() {      # epoch в миллисекундах; на BSD добиваем нулями до секунды
    local s
    s="$(date +%s%3N 2>/dev/null)"
    case "$s" in
        ''|*[!0-9]*) printf '%s000' "$(date +%s)" ;;
        *)           printf '%s' "$s" ;;
    esac
}

# ROOT = корень репо (скрипт лежит в <repo>/routing/). ${BASH_SOURCE%/*} вместо
# $(dirname) — без форка.
_self="${BASH_SOURCE[0]}"
_dir="${_self%/*}"
ROOT="$(cd "$_dir/.." && pwd)"
ROUTING="$ROOT/routing"
LOGS="$ROOT/logs"

# отладка: `touch logs/.statusline-debug` → сырой payload от CC копится в .jsonl
[ -f "$LOGS/.statusline-debug" ] && printf '%s\n' "$payload" >> "$LOGS/.statusline-debug.jsonl"

# ---- home пользователя (WSL/MSYS-совместимо) ------------------------------
# `bash` в PATH у нас WSL-шный: $HOME=/home/wormalien, а .claude лежит в
# C:\Users\WormAlien. Если настроек по $HOME нет — берём Windows-профиль
# через cmd.exe %USERPROFILE% и конвертируем wslpath/cygpath.
if [ -f "$HOME/.claude/settings.json" ]; then
    PROF="$HOME"
else
    up="$(cmd.exe /c "echo %USERPROFILE%" 2>/dev/null | tr -d '\r')"
    if [ -n "$up" ]; then
        if command -v wslpath >/dev/null 2>&1; then PROF="$(wslpath -u "$up")"
        elif command -v cygpath >/dev/null 2>&1; then PROF="$(cygpath -u "$up")"
        else PROF="$HOME"
        fi
    else
        PROF="$HOME"
    fi
fi
SETTINGS="$PROF/.claude/settings.json"

# curl, который достаёт localhost Windows-хоста и из WSL, и из git-bash:
# curl.exe (Windows-native) работает в обоих, plain curl в WSL2 туда не ходит.
if command -v curl.exe >/dev/null 2>&1; then CURL_BIN="curl.exe"; else CURL_BIN="curl"; fi

# ---- payload → поля (bash-native regex, БЕЗ форков) ------------------------
# Раньше это были 6 вызовов sed|head. Каждый форк на Windows ~30-60мс, statusline
# зовётся часто и с таймаутом → скрипт должен быть быстрым. =~ читает всё in-proc.
model_id=""
if [[ "$payload" =~ \"model\"[^}]*\"id\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
    model_id="${BASH_REMATCH[1]}"
elif [[ "$payload" =~ \"display_name\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
    model_id="${BASH_REMATCH[1]}"
fi
[ -z "$model_id" ] && model_id="unknown"

# context window: used_percentage приходит готовым (CC ≥2.1.132)
ctx_pct=""; [[ "$payload" =~ \"used_percentage\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && ctx_pct="${BASH_REMATCH[1]}"
ctx_tok=""; [[ "$payload" =~ \"total_input_tokens\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && ctx_tok="${BASH_REMATCH[1]}"
ctx_max=""; [[ "$payload" =~ \"context_window_size\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && ctx_max="${BASH_REMATCH[1]}"

# /effort: уровень усилий ИМЕННО ЭТОЙ сессии. Источник — payload, а не
# settings.json: `effortLevel` в настройках это лишь дефолт для новых сессий, а
# `/effort` в живой сессии его не переписывает (и `ultracode` не пишет вообще).
# Поэтому по файлу настроек нельзя понять, что выбрано в текущем окне — ради
# этого блок и появился. Поле приходит только у моделей, поддерживающих effort:
# нет поля → ничего не рисуем.
# Значения: low | medium | high | xhigh | max (CC: `CD=["low","medium","high","xhigh","max"]`).
# 🪤 `ultracode` в бар не доедет: CC разворачивает его в `xhigh` до отправки
# payload (`qoe()` → `effortValue = "xhigh"`), отдельного флага в payload нет.
# Поэтому «ultracode» и «xhigh» в баре выглядят одинаково — фиолетовым.
effort=""
[[ "$payload" =~ \"effort\"[^}]*\"level\"[[:space:]]*:[[:space:]]*\"([a-z]+)\" ]] && effort="${BASH_REMATCH[1]}"

# git-воркtree: имя, если сессия открыта не в основном рабочем дереве. Поле
# `workspace.git_worktree`, а НЕ верхнеуровневый объект `worktree` — тот приходит
# только у воркtree, созданных самим CC (`EnterWorktree`), и за месяц отладочного
# лога не пришёл ни разу. А `git_worktree` пришёл 655 раз: так выглядят рабочие
# копии Orca (`orca\workspaces\<репо>\<имя>`). Зачем в баре: при нескольких
# открытых окнах по одному репо перепутать, в каком дереве правишь, — вопрос
# времени, и цена ошибки — правка в чужую ветку.
worktree=""
[[ "$payload" =~ \"git_worktree\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && worktree="${BASH_REMATCH[1]}"

# ---- active provider: из settings.json (bash-native, БЕЗ сети) ------------
# Раньше тут был блокирующий `curl :8200` в КАЖДОМ вызове statusline — сеть в
# горячем пути. Провайдер однозначно определяется по apiKeyHelper/ANTHROPIC_BASE_URL
# в settings.json, читаем файл целиком в память и парсим =~ (0 форков, 0 сети).
raw_target=""
settings_raw=""
[ -f "$SETTINGS" ] && settings_raw="$(<"$SETTINGS")"
helper=""; [[ "$settings_raw" =~ \"apiKeyHelper\"[[:space:]]*:[[:space:]]*\"([^\"]*)\" ]] && helper="${BASH_REMATCH[1]}"
# Команда helper'а — это node -e "…" с ЭКРАНИРОВАННЫМИ кавычками внутри JSON, а
# захват выше обрывается на первом `\`. Поэтому если имени key-файла в захвате нет,
# ищем его во всём тексте settings.json: правила ниже всё равно матчат подстрокой.
case "$helper" in
    *-active-key.txt*) ;;
    *) [[ "$settings_raw" == *'"apiKeyHelper"'* ]] && helper="$settings_raw" ;;
esac
base_url=""; [[ "$settings_raw" =~ \"ANTHROPIC_BASE_URL\"[[:space:]]*:[[:space:]]*\"([^\"]*)\" ]] && base_url="${BASH_REMATCH[1]}"
# Режим front-door: base URL всегда :20100, поэтому провайдера по нему уже не
# опознать — источник правды переезжает в ~/.claude/active-backend.json (его пишет
# writeSettings() дашборда). Читаем файл целиком в память, как и settings.json:
# 0 форков, 0 сети. Правила ниже остаются фолбэком для прямого режима.
case "$base_url" in
    *:20100|*:20100/*)
        fd_state=""
        [ -f "$PROF/.claude/active-backend.json" ] && fd_state="$(<"$PROF/.claude/active-backend.json")"
        if [[ "$fd_state" =~ \"backend\"[[:space:]]*:[[:space:]]*\"([^\"]*)\" ]]; then
            raw_target="${BASH_REMATCH[1]}"
        else
            raw_target="frontdoor"      # прокси есть, состояния нет — так и скажем
        fi
        ;;
esac
# ---- Шлюз назван в имени модели: `aipm/claude-opus-4-6[1m]` и `agentrouter[1m]` ---
# Такой запрос уехал НЕ к активному бэкенду, а к названному шлюзу (routeByModel в
# frontdoor-proxy.js). Бар обязан показать фактический маршрут — иначе получится
# двойной провайдер `agentrouter/aipm/claude-opus-4-6`, а стрелка маппинга ниже
# возьмёт тир-карту глобального бэкенда для трафика, ушедшего совсем в другое место.
#
# Форм ДВЕ, и различать их обязательно (заявка владельца 12.09):
#   `aipm/claude-opus-4-6[1m]` — шлюз назван И модель названа;
#   `agentrouter[1m]`          — назван ТОЛЬКО шлюз, модель выбирает routes-карта.
# 🪤 Вторая форма до 13.09 здесь не распознавалась (`case */*)` требовал слэш), и бар
# врал сразу трижды: провайдер брался от АКТИВНОГО бэкенда, поэтому имя шлюза уезжало
# во вторую половину строки и печаталось дважды (`agentrouter/agentrouter[1m]`), баланс
# считался для чужого шлюза, а стрелки развёртки не было вовсе.
#
# Реестр читаем целиком в память, как settings.json выше: 0 форков, 0 сети. Блокирующий
# `curl :8200` отсюда убран намеренно (см. коммент на :119) — возвращать его нельзя.
#
# 🪤 Имя обязано быть КЛЮЧОМ (`"aipm":`), а не просто подстрокой: в том же файле лежит
# `"modelmap": "aipm-modelmap.json"`, и поиск по голому `aipm` совпадал бы всегда.
#
# Алиас (`ar`) резолвим в полное имя ЗНАЧЕНИЕМ ключа: у провайдера значение — объект
# (`"aipm": {`), regex на строку не сматчится и останется само имя; у алиаса значение —
# строка (`"ar": "agentrouter"`), и мы берём её. Это важно: подписи и `map_prefix` ниже
# знают только полные имена, короткий `ar` провалился бы в catch-all без тир-карты.
route_prefixed=0   # 1 = шлюз назван в имени модели (любой из двух форм) → routes-карта
route_bare=0       # 1 = модель НЕ названа → тир `default`, печатать второе слово нечем
win_suffix=""      # `[1m]` источника; на цель переносится как в upstreamModelFor()
case "$model_id" in *'[1m]') win_suffix="[1m]" ;; esac
case "$model_id" in
    */*) mp_head="${model_id%%/*}"; mp_bare=0 ;;
    # 🪤 Голое имя: суффикс окна снимаем ПЕРЕД поиском в реестре — ровно как
    # routeByModel (frontdoor-proxy.js:386). `normalizeCcModel` вешает `[1m]` на всё
    # похожее на 1M-модель, поэтому `agentrouter[1m]` возникает сам собой, и без среза
    # имя в реестре не нашлось бы. `%%\[*` вместо regex: bash 3.2 без `${x//}`-магии.
    *)   mp_head="${model_id%%\[*}"; mp_bare=1 ;;
esac
# Обычное имя модели (`claude-opus-5`) сюда тоже заходит и обязано ничего не менять:
# ключа с таким именем в реестре нет, ветка молчит. Так же устроен и front-door — он
# ищет в реестре КАЖДОЕ имя без слэша (`reg.get(bare)`), а промах считает штатным.
#
# 🪤 Регистр имени не важен: front-door кладёт ключи реестра в нижнем регистре и ищет
# `reg.get(bare.toLowerCase())` (frontdoor-proxy.js:230/401/434), поэтому `/model AIPM/…`
# у него уезжает на aipm, а бар без `nocasematch` показывал бы такой запрос как обычную
# модель на активном шлюзе — то есть врал бы про маршрут. `${x,,}` для этого нельзя:
# bash 4+, а скрипт держит 3.2 (macOS). `shopt nocasematch` есть и в 3.2.
# Включаем ТОЛЬКО на этот блок: ниже по файлу есть `case` с регистро-зависимыми
# шаблонами (`Custom*`, `*[Oo]pus*`), и глобальный nocasematch их поведение изменил бы.
shopt -s nocasematch
mp_hit=""      # имя шлюза, найденное в реестре; пусто = имя не наше
if [[ "$mp_head" =~ ^[A-Za-z0-9_.-]+$ ]]; then
    mp_reg=""
    [ -f "$PROF/.claude/backends.json" ] && mp_reg="$(<"$PROF/.claude/backends.json")"
    if [ -n "$mp_reg" ] && [[ "$mp_reg" == *"\"$mp_head\":"* ]]; then
        # Имя берём КАНОНИЧНЫМ написанием ИЗ ФАЙЛА (первая группа), а не как его набрал
        # человек: подписи ниже (`case "$raw_target"`) и `map_prefix` сравнивают точные
        # строки, и `AIPM` провалился бы в catch-all без тир-карты и без баланса.
        if [[ "$mp_reg" =~ \"($mp_head)\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9_.-]+)\" ]]; then
            mp_hit="${BASH_REMATCH[2]}"         # алиас → полное имя (значение ключа)
        elif [[ "$mp_reg" =~ \"($mp_head)\"[[:space:]]*: ]]; then
            mp_hit="${BASH_REMATCH[1]}"         # сам провайдер
        fi
    fi
    # 🪤 Проверять `[ -n "$raw_target" ]` здесь НЕЛЬЗЯ: блок front-door выше уже заполнил
    # его активным бэкендом из `active-backend.json`, поэтому такое условие было бы верным
    # для ЛЮБОГО имени модели — и обычный `claude-opus-5` объявился бы шлюзом. Признак
    # попадания только один: имя нашлось в реестре (`mp_hit`).
    if [ -n "$mp_hit" ]; then
        raw_target="$mp_hit"
        route_prefixed=1
        if [ "$mp_bare" = "1" ]; then
            route_bare=1
            model_id=""                         # модель не названа — печатать нечего
            # 🪤 Путь routes-карты берём ИЗ ЗАПИСИ РЕЕСТРА, а не из своей таблицы
            # префиксов: front-door выводит его ровно так — `routesMapFor()`
            # (frontdoor-proxy.js:376) делает `state.modelmap.replace(/-modelmap\.json$/,
            # '-routes-modelmap.json')`, а при `modelmap: null` возвращает null и отвечает
            # 400 «default не задан». Замер 13.09: в живом реестре у agentrouter лежит
            # именно `null` (реестр писал старый `transparent-proxy.js`, до рестарта
            # :8200), и по своей таблице бар нарисовал бы развёртку на запросе, который
            # фактически вернёт 400. Пустой `mp_map` ниже = «карты нет» — так и покажем.
            #
            # Ищем поле внутри блока СВОЕГО провайдера: `raw_target` уже полное имя, а
            # значение алиаса — строка, поэтому от хвоста после `"agentrouter":` до первой
            # `}`. Без этого сузить нельзя — `"modelmap"` есть у каждого провайдера.
            mp_map=""
            mp_tail="${mp_reg#*\"$raw_target\":}"
            mp_blk="${mp_tail%%\}*}"
            if [[ "$mp_blk" =~ \"modelmap\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
                mp_map="${BASH_REMATCH[1]}"
            fi
        else
            model_id="${model_id#*/}"
        fi
    fi
fi
# Обратно СРАЗУ: ниже `case "$raw_target"`, `Custom*` и `*[Oo]pus*` — регистро-зависимые,
# и при включённом nocasematch провайдер `custom` совпал бы с шаблоном `Custom*`, получив
# подпись `Custom🧪` вместо своей.
shopt -u nocasematch
if [ -z "$raw_target" ]; then
case "$helper" in
    *fm-active-key.txt*|*freemodel*) raw_target="apihelper" ;;
    *al-active-key.txt*)             raw_target="aerolink" ;;
    *cdt-active-key.txt*)            raw_target="conduit" ;;
    *ev-active-key.txt*)             raw_target="evomap" ;;
    *ot-active-key.txt*)             raw_target="ourtoken" ;;
    *om-active-key.txt*)             raw_target="omniroute" ;;
    *vyceai-active-key.txt*)         raw_target="vyce_openai" ;;
    *ar-active-key.txt*)             raw_target="agentrouter" ;;
    *tabi-active-key.txt*)           raw_target="tabi" ;;
    *gorouter-active-key.txt*)       raw_target="gorouter" ;;
    *xpeach-active-key.txt*)         raw_target="xpeach" ;;
    *justwoker-active-key.txt*)      raw_target="justwoker" ;;
    *seekai-active-key.txt*)         raw_target="seekai" ;;
    *truesota-active-key.txt*)       raw_target="truesota" ;;
    *kktoken-active-key.txt*)        raw_target="kktoken" ;;
    *hcnsec-active-key.txt*)         raw_target="hcnsec" ;;
    *aipm-active-key.txt*)           raw_target="aipm" ;;
    *aikeysapi-active-key.txt*)      raw_target="aikeysapi" ;;
    *rumeng-active-key.txt*)         raw_target="rumeng" ;;
    *wisdomsatan-active-key.txt*)    raw_target="wisdomsatan" ;;
    # Inferway и Nous (12.12.2026): прямой режим без фронт-дора. Без этих строк
    # apiKeyHelper у них не опознаётся, и провайдер уезжает в `Custom🧪` без шкалы.
    *inferway-active-key.txt*)       raw_target="inferway" ;;
    *nous-active-key.txt*)           raw_target="nous" ;;
    # DeepSeek (официальный API, 14.12.2026): ключ лежит в .claude, как у остальных.
    *deepseek-active-key.txt*)       raw_target="deepseek" ;;
    *custom-active-key.txt*)         raw_target="custom" ;;
esac
if [ -z "$raw_target" ]; then
    case "$base_url" in
        https://api.ourtoken.ai*) raw_target="ourtoken" ;;
        *localhost:20128*)        raw_target="omniroute" ;;
        *localhost:20131*)        raw_target="vyce_openai" ;;
        *localhost:20132*|*localhost:20133*)  raw_target="agentrouter" ;;
        *127.0.0.1:20132*|*127.0.0.1:20133*)  raw_target="agentrouter" ;;
        *localhost:20155*)        raw_target="tabi" ;;
        *localhost:20156*)        raw_target="gorouter" ;;
        *127.0.0.1:20155*)        raw_target="tabi" ;;
        *127.0.0.1:20156*)        raw_target="gorouter" ;;
        # :20157 обязан стоять ДО catch-all Custom-конвертеров ниже (2015[0-9]),
        # иначе xpeach определялся бы как custom. То же и :20158 (justwoker), :20159 (seekai).
        *localhost:20157*)        raw_target="xpeach" ;;
        *127.0.0.1:20157*)        raw_target="xpeach" ;;
        *localhost:20158*)        raw_target="justwoker" ;;
        *127.0.0.1:20158*)        raw_target="justwoker" ;;
        *localhost:20159*)        raw_target="seekai" ;;
        *127.0.0.1:20159*)        raw_target="seekai" ;;
        *localhost:20160*)        raw_target="truesota" ;;
        *127.0.0.1:20160*)        raw_target="truesota" ;;
        *localhost:20161*)        raw_target="kktoken" ;;
        *127.0.0.1:20161*)        raw_target="kktoken" ;;
        # :20162 (hcnsec) — тоже ВЫШЕ catch-all Custom-конвертеров: шаблон
        # `*localhost:201[6-9][0-9]*` съедает весь диапазон 20160–20199, и без явной
        # пары строк шлюз показывался бы как `Custom🧪`.
        *localhost:20162*)        raw_target="hcnsec" ;;
        *127.0.0.1:20162*)        raw_target="hcnsec" ;;
        *localhost:20163*)        raw_target="aipm" ;;
        *127.0.0.1:20163*)        raw_target="aipm" ;;
        # :20164 (wisdomsatan) — та же причина, что у :20162 выше: без явной пары строк
        # порт попадает под catch-all `*localhost:201[6-9][0-9]*` и шлюз показывается
        # как `Custom🧪`.
        *localhost:20164*)        raw_target="wisdomsatan" ;;
        *127.0.0.1:20164*)        raw_target="wisdomsatan" ;;
        *localhost:20165*)        raw_target="aikeysapi" ;;
        *127.0.0.1:20165*)        raw_target="aikeysapi" ;;
        *localhost:20166*)        raw_target="rumeng" ;;
        *127.0.0.1:20166*)        raw_target="rumeng" ;;
        *localhost:20191*)        raw_target="a6api" ;;
        *127.0.0.1:20191*)        raw_target="a6api" ;;
        # :20197 (inferway) и :20198 (nous) — ОБЯЗАТЕЛЬНО выше catch-all
        # `*localhost:201[6-9][0-9]*` (см. строку 327): без явной пары строк порты
        # попадают в него, и вкладка показывается как `Custom🧪` — без шкалы баланса,
        # без тир-карты. Та же грабля, что у :20162 и :20164.
        *localhost:20197*)        raw_target="inferway" ;;
        *127.0.0.1:20197*)        raw_target="inferway" ;;
        *localhost:20198*)        raw_target="nous" ;;
        *127.0.0.1:20198*)        raw_target="nous" ;;
        # :20200 (deepseek) — та же причина: без явной пары строк порт попадает под
        # catch-all `*localhost:202[0-5][0-9]*` ниже и бар покажет `Custom🧪`.
        *localhost:20200*)        raw_target="deepseek" ;;
        *127.0.0.1:20200*)        raw_target="deepseek" ;;
        *tabitoken.com*)          raw_target="tabi" ;;
        *gorouter.app*)           raw_target="gorouter" ;;
        *xpeach.codes*)           raw_target="xpeach" ;;
        *justwoker.icu*)          raw_target="justwoker" ;;
        *seekai.cc*)              raw_target="seekai" ;;
        *true-sota.com*)          raw_target="truesota" ;;
        *kktoken.cc*)             raw_target="kktoken" ;;
        *api.hcnsec.cn*)          raw_target="hcnsec" ;;
        *aipm9527.online*)        raw_target="aipm" ;;
        *api.wisdomsatan.club*)   raw_target="wisdomsatan" ;;
        *localhost:8190*)         raw_target="notion" ;;
        *agentrouter.org*)        raw_target="agentrouter" ;;
        *cc.freemodel.dev*)       raw_target="apihelper" ;;
        # Custom OpenAI Proxy (Anthropic→OpenAI конвертер) — порты 20150–20250
        *localhost:2015[0-9]*|*localhost:201[6-9][0-9]*|*localhost:202[0-5][0-9]*)  raw_target="custom" ;;
    esac
fi
fi   # закрывает ветку «front-door не сработал»

# LABELS mirror proxy-dashboard.html:1261 (lowercased for /model format)
case "$raw_target" in
    apihelper|freemodel_rotator) provider="freemodel" ;;
    omniroute)                   provider="omniroute" ;;
    agentrouter)                 provider="agentrouter" ;;
    notion)                      provider="notion" ;;
    aerolink)                    provider="aerolink" ;;
    evomap)                      provider="evomap" ;;
    ourtoken)                    provider="ourtoken" ;;
    conduit)                     provider="conduit" ;;
    vyce_openai)                 provider="vyceai" ;;
    tabi)                        provider="tabi" ;;
    gorouter)                    provider="gorouter" ;;
    xpeach)                      provider="xpeach" ;;
    justwoker)                   provider="justwoker" ;;
    seekai)                      provider="seekai" ;;
    truesota)                    provider="truesota" ;;
    aikeysapi)                  provider="aikeysapi" ;;
    rumeng)                      provider="rumeng" ;;
    kktoken)                     provider="kktoken" ;;
    hcnsec)                      provider="hcnsec" ;;
    aipm)                        provider="aipm" ;;
    wisdomsatan)                 provider="wisdomsatan" ;;
    custom)
        # Custom-витрина: если её активный baseUrl — шлюз со своей вкладкой, показываем
        # шлюз, а не «Custom». Иначе статуслайн не находит ни тир-карту, ни баланс.
        custom_cfg=""; [ -f "$PROF/.claude/custom-active-provider.json" ] && custom_cfg="$(<"$PROF/.claude/custom-active-provider.json")"
        case "$custom_cfg" in
            *api.threerouter.com*) provider="threerouter" ;;
            *)                     provider="Custom🧪" ;;
        esac ;;
    "")                          provider="unknown" ;;
    *)                           provider="$raw_target" ;;
esac

# ---- modelmap: показать фактическую модель, если тир-карта переписывает ----
# Читаем тир-карту (тот же файл, что keepalive-proxy), матчим тир модели из payload,
# и если карта подменяет имя — дописываем →target в рендер.
# БЕЗ форков: jq/python не зовём, разбираем JSON двумя regex.
#
# 🪤 Карт ДВЕ, и путь определяет, какую брать (инвариант 12.09, вика «Маршруты — своя
# тир-карта и имя без модели»): `<prefix>-modelmap.json` обслуживает запрос БЕЗ имени
# шлюза (окно сидит на активном бэкенде), `<prefix>-routes-modelmap.json` — запрос, где
# шлюз назван. Это ровно `readModelMap(routes)` из keepalive-proxy.js:127, куда флаг
# приезжает заголовком `x-route-prefixed` от front-door. Прочитать не ту карту — значит
# показать модель, которой в этом запросе нет.
map_target=""
if [ -n "$provider" ] && [ "$model_id" != "unknown" ] \
   && { [ -n "$model_id" ] || [ "$route_bare" = "1" ]; }; then
    # CC_MODEL_PREFIX из transparent-proxy.js (урезанная копия — только провайдеры
    # с keepalive, у которых маппинг работает).
    map_prefix=""
    # 🔴 ЭТО НЕ КОПИЯ «НА ПАМЯТЬ», А МЕСТО, КОТОРОЕ УЖЕ РАСХОДИЛОСЬ.
    # Источник истины - `CC_MODEL_PREFIX` в routing/transparent-proxy.js. Здесь он
    # продублирован поимённо, потому что скрипт держится bash 3.2 и без форков
    # (jq/python не зовём). Живой случай 10.10.2026: у `vani` записи НЕ было, и
    # `map_prefix` оставался пустым - блок тир-карты пропускался ЦЕЛИКОМ, статусбар
    # показывал `claude-opus-5.5`, хотя запрос уезжал на `openai/gpt-6-astra`.
    # Владелец прочитал это как «идёт на опус». Добавил нового шлюза - СВЕРЬ оба списка.
    case "$provider" in
        a6api)       map_prefix="a6api" ;;
        threerouter) map_prefix="threerouter" ;;
        agentrouter) map_prefix="ar" ;;
        gorouter)    map_prefix="gorouter" ;;
        tabi)        map_prefix="tabi" ;;
        xpeach)      map_prefix="xpeach" ;;
        justwoker)   map_prefix="justwoker" ;;
        seekai)      map_prefix="seekai" ;;
        truesota)    map_prefix="truesota" ;;
        kktoken)     map_prefix="kktoken" ;;
        vani)        map_prefix="vani" ;;
        dacall)      map_prefix="dacall" ;;
        cleanapis)   map_prefix="cleanapis" ;;
        artbloom)    map_prefix="artbloom" ;;
        fxqidian)    map_prefix="fxqidian" ;;
        lsapi)       map_prefix="lsapi" ;;
        budsin)      map_prefix="budsin" ;;
        nova)        map_prefix="nova" ;;
        odyssey)     map_prefix="odyssey" ;;
        bai)         map_prefix="bai" ;;
        getunikey)   map_prefix="getunikey" ;;
        aipm)        map_prefix="aipm" ;;
        aikeysapi)   map_prefix="aikeysapi" ;;
        ak)          map_prefix="aikeysapi" ;;
        gemini)      map_prefix="gemini" ;;
        rumeng)      map_prefix="rumeng" ;;
        hcnsec)      map_prefix="hcnsec" ;;
        ourtoken)    map_prefix="ot" ;;
        cun)         map_prefix="cun" ;;
        conduit)     map_prefix="cdt" ;;
        Custom*)     map_prefix="custom" ;;
    esac
    if [ -n "$map_prefix" ] || [ "$route_bare" = "1" ]; then
        if [ "$route_bare" = "1" ]; then
            # Голое имя обслуживает front-door, и карту он берёт из поля реестра (см.
            # 🪤 выше). Относительный путь резолвится от `routing/` — как `path.join(
            # __dirname, file)` в readModelMap (frontdoor-proxy.js:265).
            mmf=""
            case "$mp_map" in
                "")            mmf="" ;;                       # modelmap: null → 400
                /*|[A-Za-z]:*) mmf="${mp_map%-modelmap.json}-routes-modelmap.json" ;;
                *)             mmf="$ROUTING/${mp_map%-modelmap.json}-routes-modelmap.json" ;;
            esac
        elif [ "$route_prefixed" = "1" ]; then
            mmf="$ROUTING/${map_prefix}-routes-modelmap.json"
        else
            mmf="$ROUTING/${map_prefix}-modelmap.json"
        fi
        if [ -n "$mmf" ] && [ -f "$mmf" ]; then
            mm_raw="$(<"$mmf")"
            # определяем тир модели (зеркало TIER_RE + isGptLike из keepalive-proxy.js)
            #
            # 🪤 gpt проверяется ПЕРВЫМ и отдельно от тиров — ровно так же, как в прокси:
            # ветка isGptLike() там стоит ДО маппинга тиров (keepalive-proxy.js:1192,
            # «gpt-модели уходят на конвертер всегда — до и независимо от маппинга»),
            # и `mm.gpt` перебивает всё остальное. Без этой ветки бар печатал
            # `agentrouter/gpt-5.6-sol[1m]` на запросе, который прокси уже переписал в
            # `claude-opus-5[1m]` — то есть врал про фактическую модель ровно в том
            # случае, ради которого стрелка и заведена (поймано владельцем 2026-09-11).
            #
            # Классы посимвольно, а не `${model_id,,}`: нижний регистр через `,,` — это
            # bash 4+, а на macOS bash 3.2, и весь скрипт намеренно держится 3.2 (см.
            # комментарии про BSD выше). `chatgpt` отдельной альтернативы не требует —
            # он содержит `gpt` и покрыт первым классом.
            #
            # 🪤 Голое имя шлюза (`/model agentrouter`) — тир `default`, а НЕ тир по
            # имени: имени модели в запросе нет вовсе. Без этой ветки `mm_tier` оставался
            # пустым и стрелка не рисовалась совсем (баг до 13.09). `default` — отдельный
            # ключ карты, а не переиспользованный `opus`: «CC попросил opus» и «модель не
            # названа» — разные события, их склейка и была причиной разбора 12.09.
            mm_tier=""
            if [ "$route_bare" = "1" ]; then
                mm_tier="default"
            elif [[ "$model_id" =~ [Gg][Pp][Tt]|[Oo][0-9]|[Dd][Aa][Vv][Ii][Nn][Cc][Ii] ]]; then
                mm_tier="gpt"
            else
                case "$model_id" in
                    *[Oo]pus*)   mm_tier="opus" ;;
                    *[Ss]onnet*) mm_tier="sonnet" ;;
                    *[Hh]aiku*)  mm_tier="haiku" ;;
                esac
            fi
            if [ -n "$mm_tier" ]; then
                # извлекаем значение тира из JSON ("opus": "claude-opus-5")
                mm_val=""
                if [[ "$mm_raw" =~ \"$mm_tier\"[[:space:]]*:[[:space:]]*\"([^\"]*)\" ]]; then
                    mm_val="${BASH_REMATCH[1]}"
                fi
                # показываем стрелку только если карта подменяет модель (без учёта [1m]).
                # У голого имени сравнивать не с чем — модель не названа, поэтому цель
                # карты и есть вся информация о том, что уедет наверх.
                mm_bare="${model_id%\[1m\]}"
                if [ -n "$mm_val" ] && { [ "$route_bare" = "1" ] || [ "$mm_val" != "$mm_bare" ]; }; then
                    # сокращаем: claude-opus-5 → opus-5, gpt-5.6-sol → gpt-5.6-sol
                    mm_short="$mm_val"
                    mm_short="${mm_short#claude-}"
                    # дописываем [1m] если исходная модель пришла с ним И цель — claude
                    # (зеркало upstreamModelFor + echoModelFor: клиенту окно возвращают,
                    # шлюзу суффикс не показывают). `win_suffix` снят с ИСХОДНОГО имени
                    # до среза префикса — у голого `agentrouter[1m]` другого источника нет.
                    if [ -n "$win_suffix" ]; then
                        case "$mm_val" in
                            claude-*|*opus*|*sonnet*|*haiku*|*fable*) mm_short="${mm_short}${win_suffix}" ;;
                        esac
                    fi
                    map_target="$mm_short"
                fi
            fi
        fi
    fi
fi
# 🪤 Голое имя без цели в карте — это не «нечего показать», а гарантированный отказ:
# front-door отдаёт 400 «`default` в Маршрутах не задан» (frontdoor-proxy.js:397,
# noTarget). Молча напечатать одно имя шлюза значило бы показать нормально выглядящий
# бар на запросе, который наверх не уйдёт вообще.
route_nomap=0
[ "$route_bare" = "1" ] && [ -z "$map_target" ] && route_nomap=1

# ---- ходы модели у провайдера, который считает их на диалог ------------------
# Xingchi: лимит ответов на диалог, потом 400 «达到上限» с просьбой /compact.
# Цифру пишет конвертер (`routing/xingchi-turns.json`) - он видит историю запроса, и его
# счёт падает после компакта. Транскрипт для этого не годится (см. шапку скрипта).
turns_now=""; turns_limit=""
if [ "$provider" = "xingchi" ] && [ -f "$ROUTING/statusline-xingchi-turns.js" ]; then
    # Лимит - 105 (замер 12.12.2026), переопределяется env XGATE_XINGCHI_TURNS.
    turns_limit="${XGATE_XINGCHI_TURNS:-105}"
    # Файл общий на несколько клиентов (Claude Code, Hermes). Ключ - `sid:<id>` из
    # payload, если клиент его присылает; Claude Code не присылает, и тогда конвертер
    # развёл записи по UA: для него ключ `cc`.
    turns_key=""
    if [[ "$payload" =~ \"session_id\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
        turns_key="sid:${BASH_REMATCH[1]}"
    else
        turns_key="cc"
    fi
    turns_raw="$(node "$ROUTING/statusline-xingchi-turns.js" "$ROUTING/xingchi-turns.json" \
        --limit="$turns_limit" --key="$turns_key" 2>/dev/null)"
    case "$turns_raw" in
        v1*) IFS=$'\t' read -r _turns_v turns_now turns_limit <<< "$turns_raw" ;;
    esac
fi

# ---- balance/quota gauge (mirrors dashboard) -------------------------------
pct=0
avail_sum=0
pool_balance_total=""
active_account_label=""
have_gauge=0
cool_str=""     # непустая = аккаунт на перезарядке, тут остаток времени
quota_mode=0    # 1 = в баре не доллары, а дневная квота токенов (Malibu)
quota_rem=0
quota_lim=0
# Второй сегмент квоты. Нужен там, где поверх одной шкалы есть ВТОРОЙ лимит:
#   Inferway — два дневных бюджета токенов (Qwen3.8 600k, Qwen4 2M): сумма в шкале,
#              остатки по моделям справа (`⧉600k|2M`);
#   Nous     — недельный доллар в шкале, часовое окно ($0.50) справа (`⏱0/.50h`).
# Пустые значения = сегмента нет: старые шлюзы правки не чувствуют.
quota2_kind=""  # 'models' | 'hour' | ''
quota2_text=""

parse_dollars_sum() {  # print sum of "$X.XX" values in file
    grep -oE '"available"[[:space:]]*:[[:space:]]*"\$[0-9]+\.[0-9]+"' "$1" 2>/dev/null \
        | grep -oE '[0-9]+\.[0-9]+' \
        | awk '{s+=$1} END { printf "%.2f", (s+0) }'
}

stale_age_s=0
stale=0
balance_age_s=-1   # возраст цифры баланса в секундах; -1 = провайдер без кеша баланса
balance_err=""     # непустая = последняя проверка баланса не удалась (таймаут/dead)
active_name=""
ar_state_loaded=0
ar_ready=0
ar_have_gauge=0
ar_balance="0.00"
ar_percent=0
ar_balance_age_s=-1
ar_balance_error=0

# AgentRouter needs both the active balance and the all-account check-in count. One
# bounded Node parse replaces a slow Bash scan plus two grep/awk scans of the same JSON.
load_agentrouter_state() {
    [ "$ar_state_loaded" = "0" ] || return 0
    ar_state_loaded=1
    [ -f "$ROUTING/agentrouter-sessions.json" ] || return 0
    [ -f "$ROUTING/statusline-agentrouter-state.js" ] || return 0

    local ar_state_raw ar_version
    ar_state_raw="$(node "$ROUTING/statusline-agentrouter-state.js" \
        "$ROUTING/agentrouter-sessions.json" \
        "$PROF/.claude/ar-active-key.txt" \
        "$ROUTING/ar-checkin.json" 2>/dev/null)" || return 0
    IFS=$'\t' read -r ar_version ar_have_gauge ar_balance ar_percent \
        ar_balance_age_s ar_balance_error ar_ready <<< "$ar_state_raw"
    [ "$ar_version" = "v1" ] || return 0
}

# Общий gauge для провайдеров с кешем баланса в <sessions_file> (agentrouter/tabi/gorouter/xpeach/justwoker/seekai/truesota/kktoken/hcnsec):
# дашборд держит там balance/granted/balanceCheckedAt активного ключа. Читаем блок активного
# ключа bash-native (0 форков), avail_sum = balance как есть (дашборд уже посчитал точную
# цифру из /api/user/self либо вывел из вписанного анкера), pct = balance/granted. Ленивый
# рефреш через GET /__switch/api/<endpoint_path>?api_key=… если кеш протух (> <stale_s>).
# Хвост записи пула: символы после ключа до закрывающей `}` НА ВЕРХНЕМ уровне.
# Нужен потому, что запись несёт вложенные объекты (`quota.byModel`, `quotaHour`), а
# `%%\}*` режет по первой `}` и теряет всё, что внутри вложенных. Считаем глубину
# вручную: +1 на `{`, −1 на `}`; строковые литералы не разбираем - в записях хаба
# фигурных скобок внутри значений не бывает (ключ/имя/хост/ISO-дата).
_obj_tail() {
    local s="$1" out="" i=0 ch depth=0 n=${#1}
    while [ "$i" -lt "$n" ]; do
        ch="${s:i:1}"
        case "$ch" in
            '{') depth=$(( depth + 1 )) ;;
            '}')
                [ "$depth" -eq 0 ] && { printf '%s' "$out"; return 0; }
                depth=$(( depth - 1 ))
                ;;
        esac
        out="$out$ch"
        i=$(( i + 1 ))
    done
    printf '%s' "$out"
}

gauge_from_balance_cache() {
    local sessions_file="$1" active_key_file="$2" endpoint_path="$3" stale_threshold="$4"
    local key raw after before head_obj tail_obj block bal granted anchor grant bonus referral chk bal_i grant_i chk_ts now_s name email id
    have_gauge=0
    pool_balance_total=""
    active_account_label=""

    key=""
    # Файла может не быть вовсе (ключ не активировали) - не шумим в stderr:
    # statusline вызывается на каждый промпт, лишняя строка в баре не нужна.
    [ -f "$active_key_file" ] && { read -r key < "$active_key_file" 2>/dev/null || true; }
    key="${key//[$' \t\r\n']/}"

    # весь файл в память, вырезаем объект ключа между соседними {…}
    raw="$(<"$sessions_file")"
    # Модель выбрана через пикер по префиксу шлюза (`xingchi/...`): запрос уходит в пул
    # по routeByModel, а активного ключа в ~/.claude может не быть вовсе - файл пишет
    # только кнопка «Активировать». Тогда баланс провайдера не показывался (25.11).
    # Берём первый ключ пула: для одного аккаунта это он и есть, для нескольких - цифра
    # первого, что честнее пустого места и совпадает с порядком пула в дашборде.
    if [ -z "$key" ] || [[ "$raw" != *"$key"* ]]; then
        key="$(printf '%s' "$raw" | grep -oE '"api_key"[[:space:]]*:[[:space:]]*"[^"]+"' \
            | head -n1 | sed 's/.*"\([^"]*\)"$/\1/')"
    fi
    [ -n "$key" ] || return 0
    after="${raw#*"$key"}"        # хвост от ключа
    before="${raw%%"$key"*}"      # голова до ключа
    head_obj="${before##*\{}"     # от последней { перед ключом
    # 🪤 Хвост режется НЕ по первому `}`: запись может нести ВЛОЖЕННЫЕ объекты
    # (`quota.byModel`, `quotaHour`), и первая закрывающая скобка стоит внутри них.
    # До 12.12.2026 этого не было видно, потому что у Malibu квота плоская
    # (`quota:{unit,limit,remaining,…}`), и её `}` заодно закрывала запись. С
    # массивом byModel обрез по первой `}` терял вторую модель, и бар показывал
    # `⧉599.8k` вместо двух остатков - снаружи выглядело как «вторая квота не читается».
    # Берём до `}` на верхнем уровне записи, считая глубину вложенности.
    tail_obj="$(_obj_tail "$after")"
    block="{$head_obj$key$tail_obj}"
    [ -n "$block" ] || return 0

    name=""; [[ "$block" =~ \"name\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && name="${BASH_REMATCH[1]}"
    email=""; [[ "$block" =~ \"email\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && email="${BASH_REMATCH[1]}"
    id=""; [[ "$block" =~ \"id\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && id="${BASH_REMATCH[1]}"
    active_account_label="${name:-${email:-${id}}}"

    have_gauge=1
    bal=0;   [[ "$block" =~ \"balance\"[[:space:]]*:[[:space:]]*(-?[0-9]+(\.[0-9]+)?) ]] && bal="${BASH_REMATCH[1]}"
    chk="";  [[ "$block" =~ \"balanceCheckedAt\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && chk="${BASH_REMATCH[1]}"
    # balanceError пишет сервер, когда billing не ответил — цифра не просто стара, а под вопросом
    balance_err=""; [[ "$block" =~ \"balanceError\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && balance_err="${BASH_REMATCH[1]}"
    # Знаменатель шкалы. Приоритет тот же, что у сервера при расчёте balance:
    #   granted       — точная сумма выданного (остаток+расход) из /api/user/self
    #   balanceAnchor — вписанный руками баланс, если точного нет
    #   grant+bonus+referral — легаси-поля старых записей (до перехода на анкер)
    # Знаменатель обязан быть тем же, из которого посчитан balance, иначе шкала
    # уезжает за 100% и перестаёт двигаться.
    granted=0;  [[ "$block" =~ \"granted\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && granted="${BASH_REMATCH[1]}"
    # Дневная квота токенов (Malibu). У donation-аккаунта `balance` = 0, и бар
    # показывал «$0.00» при 867k доступных токенов - то есть врал «пусто».
    # Квота лежит вложенным объектом `quota` той же записи пула; её поля - целые.
    quota_mode=0; quota_rem=0; quota_lim=0
    quota2_kind=""; quota2_text=""
    if [[ "$block" =~ \"unit\"[[:space:]]*:[[:space:]]*\"tokens\" ]]; then
        local qr=0 ql=0
        [[ "$block" =~ \"remaining\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && qr="${BASH_REMATCH[1]}"
        [[ "$block" =~ \"limit\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && ql="${BASH_REMATCH[1]}"
        if [ "${ql:-0}" -gt 0 ] 2>/dev/null; then
            quota_mode=1; quota_rem="$qr"; quota_lim="$ql"
        fi
    fi
    # ── Inferway: остатки по моделям рядом с суммой ───────────────────────────
    # В записи пула `quota.byModel` = [{model, limit, used, remaining}, …]. Сумма
    # уже показана шкалой, поэтому печатаем ТОЛЬКО остатки через `|` в короткой
    # форме (600k / 2M). Лимиты моделей знает вкладка - дублировать их в баре некуда.
    # Берём хвост ПОСЛЕ `"byModel":`: снаружи объекта `remaining` встречается раньше
    # (это сумма), и без отсечки она попала бы первым сегментом.
    #
    # 🪤 Строку отрезаем по ИНДЕКСУ найденного совпадения, а не `${rest#шаблон}`:
    # подстановка `#` понимает только glob-шаблоны, а не regex, поэтому
    # `${rest#*\"remaining\"[[:space:]]*…}` не отрезал НИЧЕГО - цикл крутился на
    # первой модели, пока не кончался буфер, и вешал статусбар (поймано 12.12.2026
    # на фикстуре: seg собирался из сотен «599.8k|»).
    if [ "$provider" = "inferway" ] && [[ "$block" == *'"byModel"'* ]]; then
        local rest="${block#*\"byModel\"}" rem2 txt seg="" segs=0
        while [[ "$rest" =~ \"remaining\"[[:space:]]*:[[:space:]]*([0-9]+) ]]; do
            rem2="${BASH_REMATCH[1]}"
            # printf -v: подстановочный форк в горячем пути бара запрещён
            if [ "$rem2" -ge 1000000 ]; then
                if [ $(( rem2 % 1000000 / 100000 )) -eq 0 ]; then printf -v txt '%sM' $(( rem2 / 1000000 ))
                else printf -v txt '%s.%sM' $(( rem2 / 1000000 )) $(( rem2 % 1000000 / 100000 )); fi
            elif [ "$rem2" -ge 1000 ]; then
                if [ $(( rem2 % 1000 )) -eq 0 ]; then printf -v txt '%sk' $(( rem2 / 1000 ))
                else printf -v txt '%s.%sk' $(( rem2 / 1000 )) $(( rem2 % 1000 / 100 )); fi
            else
                txt="$rem2"
            fi
            seg="${seg:+$seg|}$txt"
            segs=$(( segs + 1 ))
            # Отрезаем ВСЁ до конца найденного значения: остаток строки начинается
            # со следующего `remaining` (следующая модель) или кончается вовсе.
            # 🪤 Сравниваем ДО и ПОСЛЕ отрезания: проверка «не изменилось ли» через
            # повторную подстановку на уже обрезанной строке всегда давала «не
            # изменилось» и обрывала цикл на первой же модели (поймано на фикстуре).
            local prev="$rest"
            rest="${rest#*${BASH_REMATCH[0]}}"
            [ "$rest" = "$prev" ] && break     # больше совпадений нет
            [ "$segs" -ge 8 ] && break         # в бар больше моделей не влезает
        done
        [ "$segs" -gt 0 ] && { quota2_kind="models"; quota2_text="$seg"; }
    fi
    # ── Nous: часовое окно рядом с недельным ──────────────────────────────────
    # В записи пула `quotaHour = {used, limit}` - расход за скользящие 60 минут.
    # Пишет его nsApplyBalance из ряда недельного остатка (в заголовках API часа нет).
    # 🪤 Печатаем ОСТАТОК, а не расход: рядом стоит недельный остаток `$1.81`, и
    # `0.47/.50h` читалось как «осталось 0.47» при фактических 0.03 (владелец
    # 14.12.2026: «визуально не понятно, сколько лимита осталось, сколько из скольких»).
    # Оба сегмента бара теперь значат одно - сколько ОСТАЛОСЬ из лимита.
    if [ "$provider" = "nous" ] && [[ "$block" == *'"quotaHour"'* ]]; then
        local hrest="${block#*\"quotaHour\"}" hu hl
        hu=""; [[ "$hrest" =~ \"used\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && hu="${BASH_REMATCH[1]}"
        hl=""; [[ "$hrest" =~ \"limit\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && hl="${BASH_REMATCH[1]}"
        if [ -n "$hu" ] && [ -n "$hl" ]; then
            # Считаем в СОТЫХ на целых числах: подстановка команды была бы форком на
            # каждый промпт, а бар рендерится постоянно.
            local hi hf li lf hc lc rc rs
            hi="${hu%%.*}"; hf="${hu#*.}"; [ "$hf" = "$hu" ] && hf="00"
            li="${hl%%.*}"; lf="${hl#*.}"; [ "$lf" = "$hl" ] && lf="00"
            hc=$(( 10#${hi:-0} * 100 + 10#${hf:0:2} ))
            lc=$(( 10#${li:-0} * 100 + 10#${lf:0:2} ))
            rc=$(( lc - hc )); [ "$rc" -lt 0 ] && rc=0
            if [ "$rc" -eq 0 ]; then rs="0"
            else printf -v rs '%d.%02d' $(( rc / 100 )) $(( rc % 100 )); fi
            [[ "$hl" == 0.5* ]] && hl=".50"
            quota2_kind="hour"; quota2_text="${rs}/${hl}h"
        fi
    fi
    # ── DeepSeek: юани рядом с долларами ──────────────────────────────────────
    # 🪤 У официального DeepSeek баланс приходит в ЮАНЯХ, а хаб считает деньги в
    # долларах. Сервер (`routing/lib/deepseek-balance.js`) кладёт в запись пула ОБА
    # числа: `balance` (USD, основной сегмент) и `balanceLocal` (CNY, второй).
    # Курс в баре НЕ запрашивается - бар рендерится на каждый промпт, сеть там
    # запрещена; курс держит сервер и отдаёт готовую цифру.
    # Печатаем ОСТАТОК, как у Nous: второй сегмент значит то же, что первый.
    if [ "$provider" = "deepseek" ] && [[ "$block" == *'"balanceLocal"'* ]]; then
        local dloc
        dloc=""; [[ "$block" =~ \"balanceLocal\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && dloc="${BASH_REMATCH[1]}"
        # Один знак после точки: юань мелкая на глаз, а «¥93.48» в бар не влезает
        # рядом с долларом. Целочисленная арифметика - форков в горячем пути нет.
        if [ -n "$dloc" ]; then
            local di df dr
            di="${dloc%%.*}"; df="${dloc#*.}"; [ "$df" = "$dloc" ] && df="0"
            dr=$(( 10#${di:-0} * 10 + 10#${df:0:1} ))
            printf -v dloc '%d.%d' $(( dr / 10 )) $(( dr % 10 ))
            quota2_kind="local"; quota2_text="$dloc"
        fi
    fi
    anchor=0;   [[ "$block" =~ \"balanceAnchor\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && anchor="${BASH_REMATCH[1]}"
    grant=0;    [[ "$block" =~ \"grant\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && grant="${BASH_REMATCH[1]}"
    bonus=0;    [[ "$block" =~ \"bonus\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && bonus="${BASH_REMATCH[1]}"
    referral=0; [[ "$block" =~ \"referral\"[[:space:]]*:[[:space:]]*([0-9]+(\.[0-9]+)?) ]] && referral="${BASH_REMATCH[1]}"
    [[ "$bal" == -* ]] && bal=0
    avail_sum="$bal"
    printf -v avail_sum '%.2f' "$avail_sum" 2>/dev/null || avail_sum="$bal"
    if [ "$provider" = "aikeysapi" ]; then
        pool_balance_total="$(grep -oE '"balance"[[:space:]]*:[[:space:]]*[0-9]+(\.[0-9]+)?' "$sessions_file" 2>/dev/null \
            | grep -oE '[0-9]+(\.[0-9]+)?' \
            | awk '{ s += $1 } END { if (NR > 0) printf "%d", s }')"
    fi
    bal_i="${bal%.*}"
    if [ "${granted%.*}" -gt 0 ] 2>/dev/null; then
        grant_i="${granted%.*}"
    elif [ "${anchor%.*}" -gt 0 ] 2>/dev/null; then
        grant_i="${anchor%.*}"
    else
        grant_i=$(( ${grant%.*} + ${bonus%.*} + ${referral%.*} ))
    fi
    if [ "$quota_mode" = "1" ]; then
        pct=$(( quota_rem * 100 / quota_lim ))
    elif [ "${grant_i:-0}" -gt 0 ] 2>/dev/null; then pct=$(( bal_i * 100 / grant_i )); else pct=0; fi

    # свежесть по balanceCheckedAt (ISO). balance_age_s наружу — рендер строки
    # показывает возраст цифры, чтобы было видно, обновляется квота или залипла.
    if [ -n "$chk" ]; then
        chk_ts="$(_iso_epoch "$chk")"
        now_s="$(date +%s)"
        [ "$chk_ts" -gt 0 ] && stale_age_s=$(( now_s - chk_ts ))
        [ "$stale_age_s" -lt 0 ] && stale_age_s=0
    else
        # штампа нет вообще — цифра неизвестного возраста, считаем протухшей
        stale_age_s=$(( stale_threshold + 1 ))
    fi
    balance_age_s="$stale_age_s"
    if [ "$stale_age_s" -gt "$stale_threshold" ]; then
        stale=1
        # Только ПИНАЕМ дашборд: `nudge=1` отвечает мгновенно и считает баланс в
        # своём процессе. Раньше здесь висел `curl -m 0.5 … &`, который должен был
        # дождаться медленного (1-2с) billing-эндпоинта — но statusline завершается
        # через ~50мс, и сиротский фоновый curl на Windows сносило вместе с группой
        # процессов, часто ДО отправки запроса. Итог: balanceCheckedAt не двигался
        # часами, а пинок уходил на каждом промпте. Дедуп и троттлинг — на сервере.
        ("$CURL_BIN" -s -m 1 "http://localhost:8200/__switch/api/$endpoint_path?api_key=$key&nudge=1" >/dev/null 2>&1 &) >/dev/null 2>&1
    fi
}

# a6api: один платный аккаунт, общий баланс. Кеш пишет дашборд при чтении вкладки
# и при активации (`routing/lib/a6api-gateway.js` → `~/.secrets/a6api-balance.json`).
# Гранта нет, шкала процентов не рисуется; показываем цифру и возраст.
gauge_from_a6api_balance() {
    local file="$1" raw chk now_s
    have_gauge=0
    [ -f "$file" ] || return 0
    raw="$(<"$file")"
    [[ "$raw" =~ \"balanceUsd\"[[:space:]]*:[[:space:]]*(-?[0-9]+(\.[0-9]+)?) ]] || return 0
    have_gauge=1
    avail_sum="${BASH_REMATCH[1]}"
    [[ "$avail_sum" == -* ]] && avail_sum=0
    printf -v avail_sum '%.2f' "$avail_sum" 2>/dev/null || avail_sum=0
    pct=100
    balance_err=""
    chk=""
    [[ "$raw" =~ \"checkedAt\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]] && chk="${BASH_REMATCH[1]}"
    if [ -n "$chk" ]; then
        now_s="$(date +%s)"
        chk_ts="$(_iso_epoch "$chk")"
        [ "$chk_ts" -gt 0 ] && stale_age_s=$(( now_s - chk_ts ))
        [ "$stale_age_s" -lt 0 ] && stale_age_s=0
    else
        stale_age_s=91
    fi
    balance_age_s="$stale_age_s"
    [ "$stale_age_s" -gt 90 ] && stale=1
    # 🎯 Пинаем хаб, когда цифра протухла. Раньше кеш писался ТОЛЬКО при открытии
    # вкладки a6api и при активации: работая в терминале, владелец видел `$4.88~29м`,
    # то есть верную, но получасовую цифру. Ручей тот же, что у денежных шлюзов -
    # `nudge=1`: хаб отвечает сразу и считает баланс в своём процессе, потому что
    # статусбар живёт доли секунды и фоновый curl умирает вместе с ним.
    # Дедуп на стороне сервера не нужен: `/api/user/self` лёгкая и не тарифицируется,
    # а тик статусбара и так идёт не чаще одного раза на промпт.
    # Порог 90с - тот же, по которому цифра выше помечается протухшей (`~2м`).
    if [ "$stale_age_s" -gt 90 ]; then
        ("$CURL_BIN" -s -m 1 "http://localhost:8200/__switch/api/a6api/balance?nudge=1" >/dev/null 2>&1 &) >/dev/null 2>&1
    fi
}

if [ "$provider" = "freemodel" ] && [ -f "$LOGS/.freemodel_quota_cache.json" ] && [ -f "$LOGS/.freemodel_meta.json" ]; then
    active_key="$(cat "$PROF/.claude/fm-active-key.txt" 2>/dev/null | tr -d '[:space:]')"
    if [ -n "$active_key" ]; then
        # найти dir аккаунта в meta по apiKey
        # `[ \t]` вместо `[[:space:]]`: awk на маке — BWK, и POSIX-классы он понял
        # только в сборке 2020 года (Ventura+). На более старых macOS класс
        # трактуется как набор литералов, имя аккаунта не находилось и шкала
        # баланса FreeModel просто не выводилась — без единого сообщения.
        active_name="$(awk -v key="$active_key" '
            BEGIN { RS="}"; name=""; found_ok=""; found_any="" }
            {
                if (match($0, /"[^"]+"[ \t]*:[ \t]*\{/)) {
                    n=substr($0,RSTART,RLENGTH); gsub(/["{: \t]/,"",n); name=n
                }
                if (index($0, key) > 0) {
                    found_any=name
                    if (index(name, "_ok_") > 0) found_ok=name
                }
            }
            END { print (found_ok != "" ? found_ok : found_any) }
        ' "$LOGS/.freemodel_meta.json")"
    fi

    if [ -n "$active_name" ]; then
        # вырезаем блок конкретного аккаунта и парсим h5/h5max/updatedAt
        block="$(awk -v n="$active_name" '
            $0 ~ "\""n"\"[ \t]*:[ \t]*\\{" { flag=1 }
            flag { print }
            flag && /^[ \t]*\}/ { exit }
        ' "$LOGS/.freemodel_quota_cache.json")"
        if [ -n "$block" ]; then
            have_gauge=1
            h5="$(printf '%s' "$block"  | grep -oE '"h5"[^0-9]*\$[0-9]+\.[0-9]+'    | grep -oE '[0-9]+\.[0-9]+' | head -n1)"
            h5m="$(printf '%s' "$block" | grep -oE '"h5max"[^0-9]*\$[0-9]+\.[0-9]+' | grep -oE '[0-9]+\.[0-9]+' | head -n1)"
            upd="$(printf '%s' "$block" | grep -oE '"updatedAt"[[:space:]]*:[[:space:]]*[0-9]+' | grep -oE '[0-9]+' | head -n1)"
            # Баланс ("AVAILABLE NOW") = min(деньги, остаток 5h-окна) — источник
            # правды. Окно без денег непригодно, поэтому остаток режем балансом.
            av="$(printf '%s' "$block"  | grep -oE '"available"[^0-9]*\$[0-9]+\.[0-9]+' | grep -oE '[0-9]+\.[0-9]+' | head -n1)"
            [ -z "$h5" ]  && h5=0
            [ -z "$h5m" ] && h5m=0
            [ -z "$upd" ] && upd=0
            [ -z "$av" ]  && av=-1     # -1 = баланс не спарсился, идём по окну

            # Перезарядка: $0.00 при живом окне — это не смерть аккаунта, а ожидание
            # налива. Показываем сколько ждать, иначе шкала в нуле выглядит как «всё».
            fm_state="$(printf '%s' "$block" | grep -oE '"state"[[:space:]]*:[[:space:]]*"[a-z]+"' | grep -oE '(ok|cooldown|dead)' | head -n1)"
            cool_until="$(printf '%s' "$block" | grep -oE '"cooldownUntil"[[:space:]]*:[[:space:]]*"[^"]+"' | sed 's/.*"\([^"]*\)"$/\1/' | head -n1)"
            if [ "$fm_state" = "cooldown" ]; then
                cool_str="?"
                if [ -n "$cool_until" ]; then
                    cool_ts="$(_iso_epoch "$cool_until")"
                    now_s="$(date +%s)"
                    if [ "$cool_ts" -gt "$now_s" ]; then
                        cool_left=$(( cool_ts - now_s ))
                        if [ "$cool_left" -lt 3600 ]; then cool_str="$((cool_left/60))м"
                        else cool_str="$((cool_left/3600))ч$(( (cool_left%3600)/60 ))м"
                        fi
                    else
                        cool_str="вот-вот"
                    fi
                fi
            fi

            avail_sum="$(awk -v u="$h5" -v m="$h5m" -v a="$av" 'BEGIN { r=m-u; if (r<0) r=0; if (a>=0 && a<r) r=a; printf "%.2f", r }')"
            pct="$(awk -v u="$h5" -v m="$h5m" -v a="$av" 'BEGIN { r=m-u; if (r<0) r=0; if (a>=0 && a<r) r=a; if (m>0) printf "%d",(r/m)*100; else print (a==0 ? "0" : "100") }')"

            # свежесть по updatedAt (ms)
            now_ms="$(_now_ms)"
            [ "$upd" -gt 0 ] && stale_age_s=$(( (now_ms - upd) / 1000 ))
            [ "$stale_age_s" -lt 0 ] && stale_age_s=0
            balance_age_s="$stale_age_s"   # возраст цифры → в рендер (см. age_mark)

            # lazy refresh: асинхронный дёрг рефреша (пишет в общий кэш).
            # Порог 30с, а не 180: рефреш идёт по JSON-API (~1.5с), браузер не
            # поднимается, поэтому держать три минуты устаревшую цифру незачем.
            if [ "$stale_age_s" -gt 30 ]; then
                stale=1
                ("$CURL_BIN" -s -m 0.5 -X POST -H 'content-type: application/json' \
                    --data "{\"kind\":\"freemodel\",\"name\":\"$active_name\"}" \
                    http://localhost:8200/__switch/api/session/refresh-quota >/dev/null 2>&1 &) >/dev/null 2>&1
            fi
        fi
    fi
elif [ "$provider" = "ourtoken" ] && [ -f "$ROUTING/ourtoken-sessions.json" ]; then
    # ourtoken: $1 за LIVE ключ (правило из дашборда), % = live/total
    have_gauge=1
    total="$(grep -c '"api_key"' "$ROUTING/ourtoken-sessions.json" 2>/dev/null | head -n1 | tr -cd 0-9)"
    live="$(grep -c '"status"[[:space:]]*:[[:space:]]*"live"' "$ROUTING/ourtoken-sessions.json" 2>/dev/null | head -n1 | tr -cd 0-9)"
    [ -z "$total" ] && total=0
    [ -z "$live" ] && live=0
elif [ "$provider" = "rumeng" ] && [ -f "$ROUTING/rumeng-sessions.json" ]; then
    # rumeng/sub2api: balance — wallet field from /auth/me, cached by dashboard.
    # There is no subscription grant; dashboard's balance is the authoritative value.
    gauge_from_balance_cache "$ROUTING/rumeng-sessions.json" "$PROF/.claude/rumeng-active-key.txt" "rm/balance" 90
elif [ "$provider" = "agentrouter" ] && [ -f "$ROUTING/agentrouter-sessions.json" ]; then
    load_agentrouter_state
    if [ "$ar_have_gauge" = "1" ]; then
        have_gauge=1
        avail_sum="$ar_balance"
        pct="$ar_percent"
        balance_age_s="$ar_balance_age_s"
        stale_age_s="$ar_balance_age_s"
        [ "$ar_balance_error" = "1" ] && balance_err="error"
        if [ "$stale_age_s" -gt 90 ] 2>/dev/null; then
            stale=1
            ar_key=""; read -r ar_key < "$PROF/.claude/ar-active-key.txt" 2>/dev/null || true
            ar_key="${ar_key//[$' \t\r\n']/}"
            [ -n "$ar_key" ] && ("$CURL_BIN" -s -m 1 \
                "http://localhost:8200/__switch/api/ar/balance?api_key=$ar_key&nudge=1" \
                >/dev/null 2>&1 &) >/dev/null 2>&1
        fi
    fi
elif [ "$provider" = "tabi" ] && [ -f "$ROUTING/tabi-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/tabi-sessions.json" "$PROF/.claude/tabi-active-key.txt" "tb/balance" 90
elif [ "$provider" = "gorouter" ] && [ -f "$ROUTING/gorouter-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/gorouter-sessions.json" "$PROF/.claude/gorouter-active-key.txt" "go/balance" 90
elif [ "$provider" = "xpeach" ] && [ -f "$ROUTING/xpeach-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/xpeach-sessions.json" "$PROF/.claude/xpeach-active-key.txt" "xp/balance" 90
elif [ "$provider" = "justwoker" ] && [ -f "$ROUTING/justwoker-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/justwoker-sessions.json" "$PROF/.claude/justwoker-active-key.txt" "jw/balance" 90
elif [ "$provider" = "seekai" ] && [ -f "$ROUTING/seekai-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/seekai-sessions.json" "$PROF/.claude/seekai-active-key.txt" "sk/balance" 90
# TrueSOTA: тот же кеш, но цифра там — остаток КВОТЫ ПОДПИСКИ (или лимита ключа), а не
# кошелька, и её может не быть вовсе (у аккаунта без лимитов balance = null). Пустой
# balance gauge просто не покажет — это штатно, а не «баланс не прочитался».
elif [ "$provider" = "truesota" ] && [ -f "$ROUTING/truesota-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/truesota-sessions.json" "$PROF/.claude/truesota-active-key.txt" "ts/balance" 90
elif [ "$provider" = "kktoken" ] && [ -f "$ROUTING/kktoken-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/kktoken-sessions.json" "$PROF/.claude/kktoken-active-key.txt" "kk/balance" 90
elif [ "$provider" = "duduplus" ] && [ -f "$ROUTING/duduplus-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/duduplus-sessions.json" "$PROF/.claude/duduplus-active-key.txt" "du/balance" 90
elif [ "$provider" = "openpool" ] && [ -f "$ROUTING/openpool-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/openpool-sessions.json" "$PROF/.claude/openpool-active-key.txt" "op/balance" 90
elif [ "$provider" = "hollow" ] && [ -f "$ROUTING/hollow-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/hollow-sessions.json" "$PROF/.claude/hollow-active-key.txt" "hl/balance" 90
elif [ "$provider" = "jarvis" ] && [ -f "$ROUTING/jarvis-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/jarvis-sessions.json" "$PROF/.claude/jarvis-active-key.txt" "jv/balance" 90
elif [ "$provider" = "deepseek" ] && [ -f "$ROUTING/deepseek-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/deepseek-sessions.json" "$PROF/.claude/deepseek-active-key.txt" "ds/balance" 90
elif [ "$provider" = "openmo" ] && [ -f "$ROUTING/openmo-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/openmo-sessions.json" "$PROF/.claude/openmo-active-key.txt" "opm/balance" 90
elif [ "$provider" = "nous" ] && [ -f "$ROUTING/nous-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/nous-sessions.json" "$PROF/.claude/nous-active-key.txt" "ns/balance" 90
elif [ "$provider" = "inferway" ] && [ -f "$ROUTING/inferway-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/inferway-sessions.json" "$PROF/.claude/inferway-active-key.txt" "iw/balance" 90
elif [ "$provider" = "malibu" ] && [ -f "$ROUTING/malibu-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/malibu-sessions.json" "$PROF/.claude/malibu-active-key.txt" "mb/balance" 90
elif [ "$provider" = "talos" ] && [ -f "$ROUTING/talos-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/talos-sessions.json" "$PROF/.claude/talos-active-key.txt" "tq/balance" 90
elif [ "$provider" = "uncensoredlabs" ] && [ -f "$ROUTING/uncensoredlabs-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/uncensoredlabs-sessions.json" "$PROF/.claude/uncensoredlabs-active-key.txt" "uc/balance" 90
elif [ "$provider" = "xingchi" ] && [ -f "$ROUTING/xingchi-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/xingchi-sessions.json" "$PROF/.claude/xingchi-active-key.txt" "xc/balance" 90
elif [ "$provider" = "fxqidian" ] && [ -f "$ROUTING/fxqidian-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/fxqidian-sessions.json" "$PROF/.claude/fxqidian-active-key.txt" "fx/balance" 90
elif [ "$provider" = "freegg" ] && [ -f "$ROUTING/freegg-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/freegg-sessions.json" "$PROF/.claude/freegg-active-key.txt" "fg/balance" 90
elif [ "$provider" = "apinex" ] && [ -f "$ROUTING/apinex-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/apinex-sessions.json" "$PROF/.claude/apinex-active-key.txt" "ax/balance" 90
elif [ "$provider" = "kvotum" ] && [ -f "$ROUTING/kvotum-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/kvotum-sessions.json" "$PROF/.claude/kvotum-active-key.txt" "kv/balance" 90
elif [ "$provider" = "threerouter" ] && [ -f "$ROUTING/threerouter-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/threerouter-sessions.json" "$PROF/.claude/threerouter-active-key.txt" "tr/balance" 90
elif [ "$provider" = "a6api" ]; then
    gauge_from_a6api_balance "$PROF/.secrets/a6api-balance.json"
elif [ "$provider" = "aipm" ] && [ -f "$ROUTING/aipm-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/aipm-sessions.json" "$PROF/.claude/aipm-active-key.txt" "ap/balance" 90
elif [ "$provider" = "aikeysapi" ] && [ -f "$ROUTING/aikeysapi-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/aikeysapi-sessions.json" "$PROF/.claude/aikeysapi-active-key.txt" "ak/balance" 90
elif [ "$provider" = "wisdomsatan" ] && [ -f "$ROUTING/wisdomsatan-sessions.json" ]; then
    gauge_from_balance_cache "$ROUTING/wisdomsatan-sessions.json" "$PROF/.claude/wisdomsatan-active-key.txt" "ws/balance" 90
fi

# ---- render ----------------------------------------------------------------
RESET=$'\033[0m'
DIM=$'\033[2m'
MODEL_COL=$'\033[38;5;180m'
SEP=$'\033[38;5;240m'
MONEY=$'\033[38;5;42m'
if [ -n "$map_target" ]; then
    MAP_ARROW=$'\033[38;5;243m'
    MAP_VAL=$'\033[38;5;114m'
    # 🪤 У голого имени шлюза второго слова НЕТ — модель не названа, и печатать вместо
    # неё имя шлюза второй раз (`agentrouter/agentrouter[1m]`) значит показать выбор,
    # которого владелец не делал. Поэтому здесь `agentrouter→opus-5[1m]`: слева шлюз,
    # справа во что развернётся, ровно один раз каждое.
    if [ "$route_bare" = "1" ]; then
        printf '%s%s%s%s→%s%s%s' "$MODEL_COL" "$provider" "$MAP_ARROW" "$RESET" "$MAP_VAL" "$map_target" "$RESET"
    else
        printf '%s%s/%s%s%s→%s%s%s' "$MODEL_COL" "$provider" "$model_id" "$MAP_ARROW" "$RESET" "$MAP_VAL" "$map_target" "$RESET"
    fi
elif [ "$route_nomap" = "1" ]; then
    # Цель не задана → front-door ответит 400, запрос наверх не уйдёт. Красным, а не
    # тускло: это отказ, а не «просто нет стрелки».
    printf '%s%s%s→%s%s?%s' "$MODEL_COL" "$provider" $'\033[38;5;243m' "$RESET" $'\033[1;38;2;255;107;128m' "$RESET"
else
    printf '%s%s/%s%s' "$MODEL_COL" "$provider" "$model_id" "$RESET"
fi

# ---- /effort: тем же цветом, каким уровень подсвечен в самом Claude Code -----
# Цвета не выдуманы, а сняты из бандла CC (2.1.220), чтобы бар и его собственный
# слайдер `/effort` говорили одно и то же. Соответствие уровень → токен темы:
#   low    → warning      rgb(255,193,7)     жёлтый
#   medium → success      rgb(78,186,101)    зелёный
#   high   → permission   rgb(177,185,249)   сине-сиреневый
#   xhigh  → autoAccept   rgb(175,135,255)   фиолетовый (он же ultracode, см. выше)
#   max    → rainbow-animated: радуга rainbow_red…rainbow_violet
# Значения взяты из ТЁМНОЙ палитры (`text:"rgb(255,255,255)"`) — терминал тут
# тёмный, а `theme: auto` в settings.json к statusline отношения не имеет: CC
# цвет бара не навязывает, escape-последовательности пишем мы сами.
# Truecolor (38;2;R;G;B) вместо 38;5;N по всему блоку намеренно: попадание в
# 256-цветную палитру исказило бы именно те оттенки, ради совпадения с которыми
# всё и делается. Warp и Windows Terminal truecolor понимают.
if [ -n "$effort" ]; then
    printf ' %s·%s ' "$SEP" "$RESET"
    case "$effort" in
        low)    printf '%s%s%s' $'\033[38;2;255;193;7m'     "$effort" "$RESET" ;;
        medium) printf '%s%s%s' $'\033[38;2;78;186;101m'    "$effort" "$RESET" ;;
        high)   printf '%s%s%s' $'\033[38;2;177;185;249m'   "$effort" "$RESET" ;;
        xhigh)  printf '%s%s%s' $'\033[1;38;2;175;135;255m' "$effort" "$RESET" ;;
        max)
            # Радуга по буквам. Шаг 2 по кольцу из 7 цветов, а не 1: на трёх
            # символах соседние оттенки дали бы тёплый градиент, который читается
            # не как радуга, а как «оранжевый». Шаг 2 = красный/жёлтый/синий.
            # Фаза вращается по секундам — статуслайн перерисовывается на каждом
            # событии, и `max` за счёт этого переливается, как «rainbow-animated»
            # в самом CC. Форк `date` здесь единственный и только на уровне max.
            rb=( '235;95;87' '245;139;87' '250;195;95' '145;200;130' '130;170;220' '155;130;200' '200;130;180' )
            ph=$(( $(date +%s) % 7 ))
            i=0
            while [ "$i" -lt "${#effort}" ]; do
                printf '\033[1;38;2;%sm%s' "${rb[$(( (ph + i * 2) % 7 ))]}" "${effort:$i:1}"
                i=$(( i + 1 ))
            done
            printf '%s' "$RESET"
            ;;
        *)      printf '%s%s%s' "$DIM" "$effort" "$RESET" ;;
    esac
fi

# ---- ⑂ воркtree: в каком рабочем дереве эта сессия ---------------------------
# Показываем ТОЛЬКО когда дерево не основное: в обычном репо поля нет, и лишнего
# символа в баре не появляется. Цвет `planMode` rgb(72,150,140) выбран потому, что
# бирюзовый в этом баре больше нигде не занят — уровень effort, деньги, контекст и
# 💸 его не используют, так что пятно читается как отдельная сущность, а не как
# продолжение модели.
[ -n "$worktree" ] && printf ' %s⑂%s%s' $'\033[38;2;72;150;140m' "$worktree" "$RESET"

# ---- ходы модели: сколько из лимита площадки уже израсходовано --------------
# Xingchi считает ответы модели на диалог (105) и после них отказывает до /compact.
# Показываем всегда у xingchi: цифра нужна до отказа, а не после. Цвет по остатку:
# больше 20 ходов в запасе - тускло, 20 и меньше - янтарный, 5 и меньше - красный.
# 🪤 Один лишний форк node на рендер: у этого шлюза лимит реальный, а не косметика.
if [ -n "$turns_now" ] && [ -n "$turns_limit" ] && [ "$turns_limit" -gt 0 ] 2>/dev/null; then
    turns_left=$(( turns_limit - turns_now ))
    [ "$turns_left" -lt 0 ] && turns_left=0
    if   [ "$turns_left" -le 5 ];  then turns_col=$'\033[1;38;2;255;107;128m'
    elif [ "$turns_left" -le 20 ]; then turns_col=$'\033[38;2;255;193;7m'
    else                               turns_col=$DIM
    fi
    printf ' %s⧗%s%s%d/%d%s%s' "$turns_col" "$RESET" "$turns_col" "$turns_now" "$turns_limit" "$RESET" ""
fi

if [ "$have_gauge" = "1" ]; then
    # Возраст цифры показываем текстом: раньше был только тусклый `~`, по которому
    # нельзя было понять «обновляется, просто чуть отстало» или «залипло часы назад».
    # Свежее порога — цвет денег без пометки; протухло — тускло + возраст (2м/3ч/5д).
    age_mark=""
    if [ "$stale" = "1" ]; then
        money_col="$DIM"
        if [ "${balance_age_s:--1}" -ge 0 ] 2>/dev/null; then
            if   [ "$balance_age_s" -lt 3600 ];  then age_mark="~$(( balance_age_s / 60 ))м"
            elif [ "$balance_age_s" -lt 86400 ]; then age_mark="~$(( balance_age_s / 3600 ))ч"
            else                                      age_mark="~$(( balance_age_s / 86400 ))д"
            fi
        else
            age_mark="~"
        fi
        # ошибка последней проверки (таймаут billing / dead-ключ) — цифра не просто стара
        [ -n "$balance_err" ] && age_mark="$age_mark⚠"
    else
        money_col="$MONEY"
    fi

    if [ "$quota_mode" = "1" ]; then
        # Дневная квота токенов вместо долларов (Malibu): «867.8k/1M tok».
        # Форматирование через printf -v: команда-подстановка была бы форком на
        # каждый промпт, а бар рендерится постоянно.
        if [ "$quota_rem" -ge 1000000 ]; then
            if [ $(( quota_rem % 1000000 / 100000 )) -eq 0 ]; then
                printf -v rem_s '%sM' $(( quota_rem / 1000000 ))
            else
                printf -v rem_s '%s.%sM' $(( quota_rem / 1000000 )) $(( quota_rem % 1000000 / 100000 ))
            fi
        elif [ "$quota_rem" -ge 10000 ]; then
            printf -v rem_s '%s.%sk' $(( quota_rem / 1000 )) $(( quota_rem % 1000 / 100 ))
        else
            rem_s="$quota_rem"
        fi
        if [ "$quota_lim" -ge 1000000 ]; then
            if [ $(( quota_lim % 1000000 / 100000 )) -eq 0 ]; then
                printf -v lim_s '%sM' $(( quota_lim / 1000000 ))
            else
                printf -v lim_s '%s.%sM' $(( quota_lim / 1000000 )) $(( quota_lim % 1000000 / 100000 ))
            fi
        elif [ "$quota_lim" -ge 10000 ]; then
            printf -v lim_s '%s.%sk' $(( quota_lim / 1000 )) $(( quota_lim % 1000 / 100 ))
        else
            lim_s="$quota_lim"
        fi
        printf ' %s│%s %s%s/%s tok%s%s' \
            "$SEP" "$RESET" \
            "$money_col" "$rem_s" "$lim_s" "$age_mark" "$RESET"
    elif [ "$provider" = "aikeysapi" ] && [ -n "$pool_balance_total" ]; then
        avail_display="$(awk -v v="$avail_sum" 'BEGIN { printf "%.2f", v }')/\$$pool_balance_total"
        printf ' %s│%s %s$%s%s%s' \
            "$SEP" "$RESET" \
            "$money_col" "$avail_display" "$age_mark" "$RESET"
    else
        avail_display="$avail_sum"
        printf ' %s│%s %s$%s%s%s' \
            "$SEP" "$RESET" \
            "$money_col" "$avail_display" "$age_mark" "$RESET"
    fi

    # Второй сегмент квоты. Печатается ПОСЛЕ основного и с тем же цветом денег:
    #   Inferway - `⧉600k|2M` (остатки двух дневных бюджетов);
    #   Nous     - `⏱0/.50h` (часовое окно поверх недельного);
    #   DeepSeek - `¥93.5` (остаток в юанях, доллары уже стоят основным сегментом).
    # Пустой quota2_text = сегмента нет (старый кэш/не тот провайдер), и бар
    # выглядит ровно как до этой правки. Расход места - один пробел и значок.
    if [ -n "$quota2_text" ]; then
        case "$quota2_kind" in
            models) printf ' %s⧉%s%s%s' "$money_col" "$quota2_text" "$RESET" ;;
            hour)   printf ' %s⏱%s%s%s' "$money_col" "$quota2_text" "$RESET" ;;
            local)  printf ' %s¥%s%s%s' "$money_col" "$quota2_text" "$RESET" ;;
        esac
    fi

    # ⏳ перезарядка: окно выжрано, аккаунт живой и ждёт налива
    if [ -n "$cool_str" ]; then
        printf ' %s⏳%s%s' $'\033[38;5;220m' "$cool_str" "$RESET"
    fi
fi

# ---- context window: ⧉ 139k/1M --------------------------------------------
# Точные токены показываем вмеcто округлённого used_percentage.
ctx_warn=""
if [ -n "$ctx_max" ] && [ "$provider" = "freemodel" ] && [ "$ctx_max" -lt 1000000 ]; then
    case "$model_id" in
        *"[1m]"*) ;;
        *) ctx_warn="⚠" ;;
    esac
fi

# Цвет по заполненности. До 2026-08-31 здесь стоял безусловный $DIM — то есть
# предупреждения о близком автокомпакте в баре не было вообще, ни на 80%, ни на
# 95%: цифра одинаково тускла и на 17%, и за минуту до того, как CC срежет
# контекст. (Вика утверждала, что «цветовые пороги cохранены» — это было неправдой
# с самого перехода на компактный формат.) Пороги 70/85 выбраны от места
# срабатывания автокомпакта: он бьёт в районе 90%+, значит жёлтый должен успеть
# предупредить, а красный — застать ещё с запасом на `/compact` руками.
ctx_col="$DIM"
ctx_pct_calc=""
if [ -n "$ctx_tok" ] && [ -n "$ctx_max" ] && [ "$ctx_max" -gt 0 ] 2>/dev/null; then
    ctx_pct_calc=$(( ctx_tok * 100 / ctx_max ))
elif [ -n "$ctx_pct" ]; then
    ctx_pct_calc="$ctx_pct"
fi
if [ -n "$ctx_pct_calc" ]; then
    if   [ "$ctx_pct_calc" -ge 85 ]; then ctx_col=$'\033[1;38;2;255;107;128m'   # error, жирный
    elif [ "$ctx_pct_calc" -ge 70 ]; then ctx_col=$'\033[38;2;255;193;7m'       # warning
    fi
fi

if [ -n "$ctx_tok" ] && [ "$ctx_tok" -gt 0 ] && [ -n "$ctx_max" ] && [ "$ctx_max" -gt 0 ]; then
    format_tokens() {
        local tokens="$1" out_var="$2" formatted
        if [ "$tokens" -ge 1000000 ]; then formatted="$((tokens / 1000000))M"
        elif [ "$tokens" -ge 1000 ]; then formatted="$((tokens / 1000))k"
        else formatted="$tokens"
        fi
        printf -v "$out_var" '%s' "$formatted"
    }

    format_tokens "$ctx_tok" ctx_tok_h
    format_tokens "$ctx_max" ctx_max_h
    printf ' %s│%s %s⧉ %s/%s%s' \
        "$SEP" "$RESET" \
        "$ctx_col" "$ctx_tok_h" "$ctx_max_h" "$RESET"
else
    # Старые/неполные payload: процент пригоден только еcли Claude Code его поcчитал.
    if [ -n "$ctx_pct" ] && [ "$ctx_pct" -gt 0 ]; then
        [ "$ctx_pct" -gt 100 ] && ctx_pct=100
        printf ' %s│%s %s⧉ %d%%%s' \
            "$SEP" "$RESET" \
            "$ctx_col" "$ctx_pct" "$RESET"
    elif [ -n "$ctx_max" ] && [ "$ctx_max" -gt 0 ]; then
        # Нулевой usage от gateway не означает пуcтую живую cеccию.
        printf ' %s│%s %s⧉ ?%s' "$SEP" "$RESET" "$DIM" "$RESET"
    fi
fi
[ -n "$ctx_warn" ] && printf '%s%s%s' $'\033[38;5;220m' "$ctx_warn" "$RESET"

# ---- AgentRouter: сколько аккаунтов готовы забрать +$25 --------------------
# Считаем ВСЕГДА, а не только когда активен agentrouter: бонус лежит на всём пуле, и
# знать про него надо, даже сидя на FreeModel. Тот же bounded Node-проход уже считает
# live/checkinAt вместе с активным балансом, чтобы не сканировать session JSON повторно.
load_agentrouter_state
[ "$ar_ready" -gt 0 ] 2>/dev/null && printf ' %s🎁%d%s' $'\033[38;5;214m' "$ar_ready" "$RESET"

# ---- 💸 авторотация: выключенный тумблер обязан быть виден ------------------
# Зачем в баре. Общий тумблер авторотации стоял `false` неизвестно сколько (замер
# 22.08), и со стороны Claude Code это выглядит как «денег нет вообще»: отказ шлюза
# по балансу (`403 预扣费额度失败`) доезжает до агента вместо подмены ключа, хотя в
# пуле лежат тысячи долларов. Полчаса разбора ушло на то, что видно одним символом.
#
# Источник правды — `logs/.money_autorotate.json`, тот же файл, что читает дашборд
# (`transparent-proxy.js` → moneyLoadPersist). Тумблер ОДИН на все пять шлюзов,
# полей на провайдера в нём нет. Читаем файл целиком в память и матчим bash-native:
# 0 форков, 0 сети — правило горячего пути.
#
# 🪤 Отсутствие файла = ВЫКЛЮЧЕНО, а не «включено по умолчанию»: дашборд при
# `!existsSync` оставляет дефолт `{enabled:false}`. Показывать в этом случае «on»
# значило бы врать ровно в том сценарии, из-за которого блок и появился.
#
# Регулярка заодно покрывает легаси-формат `{"ar":{"enabled":true},…}`: у дашборда
# он читается как «включён хоть у одного = включён», и совпадение по любому
# `"enabled": true` даёт тот же ответ.
#
# Показываем только на денежных шлюзах: ротация подменяет активный ключ текущего
# шлюза, и на FreeModel/Ourtoken её состояние не значит ничего — «off» там был бы
# ложной тревогой. Это отличает блок от 🎁, который считается всегда намеренно
# (бонус лежит на пуле и важен, даже когда сидишь на другом провайдере).
case "$provider" in
    agentrouter|tabi|gorouter|xpeach|justwoker|seekai|truesota|rumeng|kktoken|hcnsec|aipm)
        rot_raw=""
        [ -f "$LOGS/.money_autorotate.json" ] && rot_raw="$(<"$LOGS/.money_autorotate.json")"
        if [[ "$rot_raw" =~ \"enabled\"[[:space:]]*:[[:space:]]*true ]]; then
            # Норма: тускло и одним символом, чтобы бар не пестрил. Строка ниже —
            # то, что выпиливается первой, если 💸 в норме окажется лишним шумом.
            printf ' %s💸%s' "$DIM" "$RESET"
        else
            # Не `⚠`: он в этом баре уже занят двумя разными смыслами (протухший
            # баланс тускло и урезанное окно FreeModel жёлтым).
            printf ' %s💸off%s' $'\033[38;5;203m' "$RESET"
        fi
        ;;
esac

# statusline вcегда уcпешен: поcледняя уcловная команда при пуcтом значении
# может дать exit 1, а Claude Code может cчеcть ненулевой код cбоем.
exit 0
