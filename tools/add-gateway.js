#!/usr/bin/env node
/**
 * add-gateway.js — проверка полноты вкладки шлюза ABUSE HUB по машиночитаемой спеке.
 *
 * Зачем. Вкладка шлюза — не один блок кода, а ~40 упоминаний, размазанных по десяти
 * файлам, два из которых по 25 тысяч строк. Забыть одну строчку легко, а симптом при
 * этом не «не собралось», а тихая полуработа: вкладка есть, а баланс не считается;
 * аккаунт добавляется, а активация не поднимает keepalive; авторотация молча обходит
 * шлюз стороной. Инструкция (wiki/abuse-hub/ADDING-A-GATEWAY.md) описывает всё верно,
 * но описывает ПРОЗОЙ и с номерами строк — а номера гниют после первой же правки.
 * Замер 13.09.2026: в инструкции массив `pools` из 9 pid-карт, в коде 12; в инструкции
 * `xxLoadSessionsLight`, в коде `loadKkSessionsLight`. Обе расхождения — молчаливые.
 *
 * Поэтому спека лежит отдельным JSON (gateways.spec.json), где каждая точка задана
 * ЯКОРЕМ-СТРОКОЙ, а не номером строки: строка переживает правки файла, номер — нет.
 *
 * Что делает: `check` — отчёт о пропусках, `plan` — та же спека, но инструкцией к
 * действию (якорь + живой номер строки + готовая строка), `apply` — вставки по живому
 * коду эталона (по умолчанию СУХОЙ прогон, запись — только явным `--write`), `list` —
 * известные шлюзы. Сети нет, дашборд не нужен, без `--write` файлы не трогаются.
 *
 * Сторожа при `apply`: регион эталона не должен нести артефактов ЧУЖОГО шлюза -
 * ни в разметке (`foreignMarkers`), ни в коде (`codeArtifacts`: чужие константы,
 * функции, файлы, хосты, порты). Найдено на nova 17.09: регион констант проглотил
 * блок Odyssey, а запись `$perPort` несла вложенную копию записи getunikey.
 *
 * Отличие `plan` от `check`. `check` отвечает «полно ли», `plan` — «что и куда
 * писать». Номер строки берётся ЖИВЫМ поиском по файлу на момент запуска (в спеке
 * номеров нет и быть не должно — они гниют): рядом с ним печатается сама строка-якорь,
 * и по ней видно, туда ли попал. Не нашлось — печатается «не найден», а не выдуманный
 * номер. Точки идут по файлам в порядке правки: внутри файла сверху вниз, чтобы файл
 * проходился один раз и глазами, а не прыжками. Не путать с номером из инструкции:
 * он снят на дату написания прозы и после первой же правки выше по файлу уехал.
 *
 * Запуск:
 *   node tools/add-gateway.js check kktoken      # эталон, обязан быть ПОЛНО
 *   node tools/add-gateway.js check hcnsec       # копия минус GitHub
 *   node tools/add-gateway.js plan  kktoken      # то же, но «что писать и где»
 *   node tools/add-gateway.js apply fluxnat      # сухой прогон вставок
 *   node tools/add-gateway.js apply fluxnat --write   # вставить (бэкап + node --check)
 *   node tools/add-gateway.js provision freegg --id <existing-pool-id> [--write]
 *       # dry-run by default; write provisions exactly this existing account
 *   node tools/add-gateway.js list
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const SPEC_FILE = path.join(__dirname, 'gateways.spec.json');
const CONFIG_FILE = path.join(__dirname, 'gateways.config.json');

// ── конфиги шлюзов ───────────────────────────────────────────────────────────

function loadConfig() {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

/** x-форма: kk → Kk, hn → Hn (для handleKk*, renderKkGauge) */
function xForm(p) {
    return p.charAt(0).toUpperCase() + p.slice(1);
}

/** Подстановка токенов %p% %x% %P% %full% %NAME% %HOST% %PORT% %FOLDER% %ICON% %COLOR% %REF% */
function subst(text, gw) {
    return String(text)
        .replace(/%p%/g, gw.p)
        .replace(/%x%/g, xForm(gw.p))
        .replace(/%P%/g, gw.P)
        .replace(/%full%/g, gw.full)
        .replace(/%NAME%/g, gw.NAME)
        .replace(/%HOST%/g, gw.HOST)
        .replace(/%PORT%/g, String(gw.PORT))
        .replace(/%FOLDER%/g, gw.FOLDER || gw.full)
        .replace(/%ICON%/g, gw.ICON || '')
        .replace(/%COLOR%/g, gw.COLOR || '')
        .replace(/%REF%/g, gw.REF || '')
        // Пути статуслайна: большинство шлюзов держит пул и активный ключ по полному
        // имени. Исключения (например premier в .secrets) задают их в конфиге.
        .replace(/%SESSIONSFILE%/g, gw.SESSIONSFILE || `$ROUTING/${gw.full}-sessions.json`)
        .replace(/%KEYFILE%/g, gw.KEYFILE || `$PROF/.claude/${gw.full}-active-key.txt`);
}

// ── трансформация кода эталона в код цели ────────────────────────────────────
//
// `apply` не хранит шаблонов: шаблон — это ЖИВОЙ код эталона. Инструкция говорит
// «копипаста KKtoken-блока + замена значений», и это ровно то, что здесь происходит
// механически: найти строку (или блок) эталона, заменить имена, вставить рядом.
//
// 🪤 Почему не хранить блоки в спеке: 93 блока продублировали бы код, который и так
// лежит в файле. Копия разошлась бы с оригиналом на первой же правке — и чекер бы
// этого не заметил, потому что проверяет он ПРИСУТСТВИЕ, а не совпадение.

/** Обязательные поля конфига: без них трансформа оставит в коде чужое имя. */
const REQUIRED_IN_CONFIG = ['p', 'P', 'full', 'NAME', 'HOST', 'PORT'];

/**
 * Пары «как у эталона» → «как у цели», из двух конфигов.
 *
 * Имена эталона живут в ТРЁХ регистрах сразу — `kktoken` (полное), `KK_` (константа),
 * `Kk` (x-форма в `handleKk*`, `renderKkGauge`, `keepaliveKk`) — плюс короткий `kk`
 * в роутах и реестрах, `KKtoken` в человекочитаемом, хост, порт, иконка, цвет, реф-код.
 *
 * 🪤 Порядок замен — от длинного к короткому, иначе `kk` съест начало `kktoken`
 * и на выходе получится `fluxtoken`. Поэтому пары сортируются по длине левой части.
 *
 * 🪤 Пара `[P, P]` без подчёркивания заведена 17.09 отдельно: до неё `KK_` заменялось,
 * а ГОЛЫЙ `KK` — нет, и в короткой подписи UI (`short: 'KK'` в `GH_USE_META`) у нового
 * шлюза оставалась чужая подпись. Симптом тихий: значок свой, буквы чужие, ни одна
 * проверка `check` этого не видит (точка 2.9 проверяет только `%p%: { icon: '%ICON%'`).
 *
 * 🪤 Пустые значения отбрасываются: `''` совпадает со всем и строка превратилась бы
 * в кашу. У fluxnat пуст `REF` — это нормально, реф-точки ослаблены флагом.
 */
function tokenPairs(src, dst) {
    if (!src || !dst) return [];
    const raw = [
        [src.HOST, dst.HOST],
        [src.NAME, dst.NAME],
        [`${src.P}_`, `${dst.P}_`],
        [xForm(src.p), xForm(dst.p)],
        [src.full, dst.full],
        [src.p, dst.p],
        [src.P, dst.P],
        [String(src.PORT), String(dst.PORT)],
        [src.ICON, dst.ICON],
        [src.COLOR, dst.COLOR],
        [src.REF, dst.REF],
        // Статуслайн копии держат пути пула и активного ключа, а у части шлюзов они
        // лежат не в `.claude`/`routing` (Premier — в `.secrets`). Без этой пары `apply`
        // вставил бы путь эталона при верных `check`/`plan`.
        [`$PROF/.claude/${src.full}-active-key.txt`, dst.KEYFILE || `$PROF/.claude/${dst.full}-active-key.txt`],
        [`$ROUTING/${src.full}-sessions.json`, dst.SESSIONSFILE || `$ROUTING/${dst.full}-sessions.json`],
    ];
    return raw
        .filter(([from, to]) => from && to && from !== to)
        .sort((a, b) => b[0].length - a[0].length);
}

/** Строка кода эталона → та же строка для цели. */
function toTarget(text, pairs) {
    let out = String(text);
    for (const [from, to] of pairs) out = out.split(from).join(to);
    return out;
}

// ── explicitly verified generic onboarding (never a site-code clone) ─────────
function validateOnboarding(gw) {
    if (!gw || gw.onboarding == null) return null;
    const o = gw.onboarding;
    const fail = () => { throw new Error('Invalid generic onboarding configuration; no files written'); };
    if (!o || typeof o !== 'object' || Array.isArray(o)
        || Object.keys(o).some(k => !['kind', 'consolePath', 'callbackPath', 'browserCallbackPath', 'tokenName'].includes(k))
        || o.kind !== 'newapi-github' || gw.github !== true || gw.customPanel !== false
        || (gw.ref !== undefined && typeof gw.ref !== 'boolean')) fail();
    if (!/^[a-z][a-z0-9_-]*$/.test(gw.full || '') || !/^[a-z][a-z0-9_-]*$/.test(gw.FOLDER || gw.full || '')
        || !/^[a-z][a-z0-9]*$/.test(gw.p || '') || !/^[A-Z][A-Z0-9]*$/.test(gw.P || '')
        || typeof gw.HOST !== 'string' || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/.test(gw.HOST)
        || (gw.ref === true && (typeof gw.REF !== 'string' || !/^[A-Za-z0-9_-]+$/.test(gw.REF)))) fail();
    const normalized = {
        ...o,
        consolePath: o.consolePath === undefined ? '/console/token' : o.consolePath,
        callbackPath: o.callbackPath === undefined ? '/api/oauth/github' : o.callbackPath,
        tokenName: o.tokenName === undefined ? '1' : o.tokenName,
    };
    const origin = `https://${gw.HOST}`;
    for (const key of ['consolePath', 'callbackPath', ...(normalized.browserCallbackPath === undefined ? [] : ['browserCallbackPath'])]) {
        const value = normalized[key];
        // Root-relative paths only. Reject normalization, query secrets and redirects.
        if (typeof value !== 'string' || !/^\/[A-Za-z0-9/_-]*$/.test(value)
            || value.includes('//') || new URL(value, origin).origin !== origin) fail();
    }
    if (typeof normalized.tokenName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/.test(normalized.tokenName)
        || /^(sk-|gh[pousr]_|github_pat_)/i.test(normalized.tokenName)) fail();
    return normalized;
}
function renderSeedMetadata(text, gw) {
    // Transform the existing registry entry, never create a second registry.
    const clean = text.replace(/\bautoOnboarding\s*:\s*(?:true|false)\s*,\s*/g, '');
    return gw.onboarding?.kind === 'newapi-github'
        ? clean.replace(/(\blabel:\s*'[^']*',)/, '$1 autoOnboarding: true,') : clean;
}

// ── Блок маппинга тиров на новой вкладке: свёрнут и пуст ─────────────────────
// Правило владельца 12.12.2026: «маппинг скрыть надо как на остальных вкладках…
// по умолчанию как есть было выбрано, тк у нас щас выбор моделей через /model».
//
// Зачем преобразование, а не копия как есть. Панель вкладки клонируется из эталона
// (точка 2.2, регион `lines:158`), а у kktoken блок маппинга — открытая карточка
// `<div id="kk-modelmap">`. Клон такой карточки ставит её на видное место в каждой
// новой вкладке, хотя тир-карта нужна только клиентам, которые присылают
// `claude-opus-5` вместо точного id. С 12.12 модель выбирают через `/model`, и
// открытая карточка превращается в приглашение сломать маршрут: пустой тир = «model
// not supported» без ретрая, а заполненный не тем id = 404 от площадки.
//
// Поэтому регион панели при клонировании переводится в свёрнутый `<details>`:
//   <div id="<p>-modelmap" …>            → <details id="<p>-modelmap" …>
//   (первый вложенный <div …> заголовка) → <summary>…</summary> + <div …>
//   закрывающий </div> блока             → </details>
// Содержимое (селекты + кнопка) не меняется — открыл, настроил, сохранил.
function collapseModelMapCard(lines) {
    const openRe = /^(\s*)<div id="([a-z]+)-modelmap"([^>]*)>\s*$/;
    const idx = lines.findIndex(l => openRe.test(l));
    if (idx < 0) return lines;
    const indent = lines[idx].match(openRe)[1];
    // Ближайший на том же отступе `</div>` после открывающего — граница карточки.
    // Считаем вложенность: у карточки внутри два `<div>` (шапка и селект-контейнер).
    let depth = 0, end = -1;
    for (let i = idx; i < lines.length; i++) {
        const opens = (lines[i].match(/<div\b/g) || []).length;
        const closes = (lines[i].match(/<\/div>/g) || []).length;
        depth += opens - closes;
        if (depth === 0) { end = i; break; }
    }
    if (end < 0) return lines;
    const out = lines.slice();
    out[idx] = out[idx].replace(/^(\s*)<div /, '$1<details ')
        .replace(/<div id="/, '<details id="');
    // Строка-шапка (`<div class="flex items-center justify-between mb-3">`) становится
    // summary: заголовок h2 и кнопка ↻ остаются в теле, но видно их только после клика.
    const headIdx = idx + 1;
    out.splice(headIdx, 0, `${indent}  <summary class="text-sm font-semibold tracking-tight cursor-pointer break-words">Дополнительно - маппинг тиров</summary>`);
    // Текст заголовка эталона — тоже свойство kktoken («каталог opus-only»). У новой
    // вкладки каталог другой, и такая подпись врала бы. Пишем нейтральную.
    for (let i = idx; i < end + 2 && i < out.length; i++) {
        if (/<h2[^>]*>[^<]*[Мм]аппинг/.test(out[i])) {
            out[i] = out[i].replace(/(<h2[^>]*>)[\s\S]*?(<\/h2>)/,
                '$1Маппинг тиров — необязательно; по умолчанию «как есть» (клиент присылает свою модель)$2');
        }
    }
    // Закрывающий тег карточки — теперь `</details>`. Индексы сдвинуты на +1 вставкой.
    const closeIdx = end + 1;
    out[closeIdx] = out[closeIdx].replace(/^(\s*)<\/div>/, '$1</details>');
    // Перемещаем свёрнутый блок modelmap ПОСЛЕ `#<p>-models`, как на современных вкладках
    // (fxqidian/xpeach/freegg), чтобы модели были выше сгиба страницы.
    const detailsBlock = out.slice(idx, closeIdx + 1);
    const modelsOpenRe = /^\s*<div id="([a-z]+)-models"[^>]*>\s*$/;
    const mIdx = out.findIndex((l, i) => i > closeIdx && modelsOpenRe.test(l));
    if (mIdx >= 0) {
        let mDepth = 0, mEnd = -1;
        for (let i = mIdx; i < out.length; i++) {
            const opens = (out[i].match(/<div/g) || []).length;
            const closes = (out[i].match(new RegExp('</div>', 'g')) || []).length;
            mDepth += opens - closes;
            if (mDepth === 0) { mEnd = i; break; }
        }
        if (mEnd >= 0) {
            out.splice(mEnd + 1, 0, '', ...detailsBlock);
            out.splice(idx, closeIdx - idx + 1);
        }
    }
    return out;
}

// Чистим клонированную панель (точка 2.2) под флаги цели:
// - ref: false -> убираем унаследованный ?aff=... из ссылок на хост;
// - github: false -> убираем кнопки `🔗 Профили` и `🐙 из менеджера`;
// - убираем чужую kktoken-подпись про «23 модели / только /v1/responses / гранта нет».
function sanitizeClonedPanel(lines, dst) {
    let out = collapseModelMapCard(lines);
    if (!dst.ref) {
        out = out.map(l => l.replace(/\?aff=[^"'&\s<]+/g, '').replace(/\s*data-ref-link="[^"]+"/g, ''));
    }
    if (!dst.github) {
        out = out.filter(l => !l.includes(`onclick="${dst.p}MapProfiles()"`) && !l.includes(`newapiAddPickGithub('${dst.p}')`));
    }
    out = out.map(l => {
        if (l.includes('площадка отдаёт <b>только') && l.includes('/v1/responses')) {
            return l.replace(new RegExp(' · каталог <b>23 модели</b>[\s\S]*?панель платная'), '');
        }
        return l;
    });
    return out;
}

// Для nonSkKey-площадок: меняем хардкод `prompt(msg, 'sk-')` и `!/^sk-/.test(newKey)`
// на нейтральный `prompt(msg, '')` и `if (!isRealKey(newKey))` (требование точки 2.21).
function sanitizeClonedJs(lines, dst) {
    if (!dst.nonSkKey) return lines;
    return lines.map(l => l
        .replace(new RegExp("prompt\(msg,\s*'sk-'\)", 'g'), "prompt(msg, '')")
        .replace(new RegExp('if\s*\(!/\^sk-/\.test\(newKey\)\)', 'g'), 'if (!isRealKey(newKey))')
        .replace(/Ключ не похож на sk-…/g, 'Ключ не похож на рабочий…'));
}

// Пустая тир-карта: «как есть». Пишется при создании файла точки 3.9, чтобы новая
// вкладка не наследовала карту эталона (opus → claude-opus-5 — свойство kktoken,
// а не закона природы: у площадки такого id может не быть вовсе).
function emptyModelMap() {
    return '{\n  "opus": "",\n  "sonnet": "",\n  "haiku": ""\n}\n';
}

function renderOnboardingWrapper(gw) {
    if (!validateOnboarding(gw)) return null;
    return "'use strict';\n// Generated generic New API onboarding; no provider-specific browser code.\n"
        + "Promise.resolve().then(() => require('../routing/lib/newapi-onboarding').runProvider({\n"
        + `    provider: '${gw.full}', moduleDir: __dirname, label: process.argv[2], mode: process.argv[3] || 'auto',\n`
        + "})).catch(e => { console.error(String((e && (e.code || e.message)) || 'Onboarding failed; inspect the selected account locally.')); process.exitCode = 1; });\n";
}

function onboardingFileState(gw) {
    const text = renderOnboardingWrapper(gw);
    if (text === null) return null;
    const rel = `${gw.FOLDER || gw.full}/open-session.js`;
    if (!fs.existsSync(path.join(REPO, 'routing', 'lib', 'newapi-onboarding.js'))) {
        return { rel, status: 'bad', note: 'generic newapi-github runtime missing; no files written' };
    }
    const abs = path.join(REPO, rel);
    if (fs.existsSync(abs)) {
        return fs.readFileSync(abs, 'utf8') === text
            ? { rel, status: 'done', note: 'generic newapi-github wrapper already present' }
            : { rel, status: 'bad', note: 'existing open-session.js is not the generic wrapper; refusing to overwrite' };
    }
    return { rel, status: 'insert', create: { text, exclusive: true }, note: 'generate generic newapi-github wrapper' };
}

// ── проверка одной точки ─────────────────────────────────────────────────────

function countOccurrences(hay, needle) {
    if (!needle) return 0;
    let n = 0, i = 0;
    for (;;) {
        const at = hay.indexOf(needle, i);
        if (at === -1) return n;
        n += 1;
        i = at + needle.length;
    }
}

/**
 * `within`: ожидание должно стоять не дальше WITHIN_LINES строк от маркера.
 * Нужно там, где сама по себе строка не уникальна: `kkLkPids` встречается в файле
 * много раз, а важен он ровно в массиве `pools` внутри `newapiLkBusy` — забыть его
 * там значит потерять детект открытого браузера профиля (грабля #21).
 */
const WITHIN_LINES = 6;

/** Строка без хвостового CR: файлы репо бывают и в CRLF, а печатать `\r` незачем. */
function stripCr(s) {
    return s.replace(/\r$/, '');
}

/**
 * Якорь для точки с `within`. Возвращает `{ line, text, found, markerLine }`, где
 * `line` — строка самого ожидания, если оно уже стоит рядом с маркером, иначе строка
 * маркера (в неё и надо дописать). `found=false` значит «вставлять», а не «всё плохо»:
 * маркер на месте, ожидания рядом нет. Если нет и маркера — null.
 *
 * Одна реализация на два вызова намеренно: `check` спрашивает только `found`, `plan` —
 * ещё и номер. Разъедься они, план начнёт указывать не туда, куда смотрит отчёт.
 */
function findWithinLine(hay, marker, needle) {
    const lines = hay.split('\n');
    let first = -1;
    for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].includes(marker)) continue;
        if (first === -1) first = i;
        const stop = Math.min(i + WITHIN_LINES, lines.length);
        for (let j = i; j < stop; j += 1) {
            if (lines[j].includes(needle)) {
                return { line: j + 1, text: stripCr(lines[j]), found: true, markerLine: i + 1 };
            }
        }
    }
    if (first === -1) return null;
    return { line: first + 1, text: stripCr(lines[first]), found: false, markerLine: first + 1 };
}

function withinMarker(hay, marker, needle) {
    const hit = findWithinLine(hay, marker, needle);
    return !!(hit && hit.found);
}

/**
 * Невыполненные условия точки. В `when` пишется имя флага, который обязан быть ВКЛЮЧЁН,
 * либо `!имя` — флага, который обязан быть ВЫКЛЮЧЕН.
 *
 * Отрицание понадобилось 28.09.2026, на artbloom: у вкладки без скрипта снимка
 * (`shareScript: false`) обработчик «Поделиться» обязан быть ДРУГОЙ формы — он читает снимок
 * с диска, а не спавнит скрипт. Это не ослабление существующей точки, а отдельная точка
 * (`1.18n`), и включаться она должна ровно тогда, когда флаг выключен.
 */
function flagsOff(point, gw) {
    if (!Array.isArray(point.when)) return [];
    return point.when.filter(f => (f.startsWith('!') ? !!gw[f.slice(1)] : !gw[f]));
}

/** Как назвать невыполненное условие человеку: «нет shareScript» / «включён shareScript». */
function flagsOffNote(off) {
    return off.map(f => (f.startsWith('!') ? `включён ${f.slice(1)}` : `нет ${f}`)).join(', ');
}

function checkPoint(point, gw, files) {
    // Ослабление по флагам конфига
    const off = flagsOff(point, gw);
    if (off.length) {
        return { status: 'absent', note: `ослабление: ${flagsOffNote(off)}` };
    }

    const rel = subst(point.file, gw);
    const abs = files[point.file] || path.join(REPO, rel);

    if (point.kind === 'file') {
        if (point.file === '%FOLDER%/open-session.js' && gw.onboarding) {
            const state = onboardingFileState(gw);
            return state.status === 'done' ? { status: 'ok' } : { status: 'missing', note: state.note };
        }
        return fs.existsSync(abs)
            ? { status: 'ok' }
            : { status: 'missing', note: `нет файла ${rel}` };
    }

    if (!fs.existsSync(abs)) {
        return { status: 'missing', note: `нет файла ${rel}` };
    }
    const hay = fs.readFileSync(abs, 'utf8');

    const expects = Array.isArray(point.expect) ? point.expect : [point.expect];

    if (point.kind === 'must-not-count') {
        const needle = subst(expects[0], gw);
        const n = countOccurrences(hay, needle);
        if (point.expectMin != null && n < point.expectMin) {
            return { status: 'missing', note: `${needle} — ${n} шт, нужно ≥${point.expectMin}`, count: n };
        }
        if (point.max != null && n > point.max) {
            return { status: 'missing', note: `дубль: ${needle} — ${n} шт (грабля #19)`, count: n };
        }
        return { status: 'ok', count: n };
    }

    const absent = [];
    for (const e of expects) {
        const needle = subst(e, gw);
        if (point.within) {
            const marker = subst(point.within, gw);
            if (!withinMarker(hay, marker, needle)) {
                absent.push(`${needle}  (не найден рядом с «${marker}»)`);
            }
        } else if (!hay.includes(needle)) {
            absent.push(needle);
        }
    }

    return absent.length
        ? { status: 'missing', note: absent.join(' · ') }
        : { status: 'ok' };
}

/**
 * `must-any` — точка выполнена, если найден ХОТЯ БЫ ОДИН из вариантов.
 * Нужна там, где форма строки законно разошлась между шлюзами: константа порта
 * у старых `= 20161;`, у новых `= Number(process.env.HN_KEEPALIVE_PORT || 20162)`.
 * Инструкция описывает только первую форму — вторая молча считается пропуском.
 */
function checkAny(point, gw, files) {
    const offAny = flagsOff(point, gw);
    if (offAny.length) return { status: 'absent', note: `ослабление: ${flagsOffNote(offAny)}` };

    const rel = subst(point.file, gw);
    const abs = files[point.file] || path.join(REPO, rel);
    if (!fs.existsSync(abs)) return { status: 'missing', note: `нет файла ${rel}` };

    const hay = fs.readFileSync(abs, 'utf8');
    // У `must-any` близость к маркеру считается так же, как у `must`: иначе у точки
    // «список ручек ротации» (1.8m) хватило бы ЛЮБОГО `|bd|` в файле, в том числе из
    // совсем другого списка — и пропуск в нужной строке прошёл бы зелёным.
    const found = (point.any || []).some(v => {
        const needle = subst(v, gw);
        return point.within ? withinMarker(hay, subst(point.within, gw), needle) : hay.includes(needle);
    });
    return found ? { status: 'ok' } : { status: 'missing', note: (point.any || []).map(v => subst(v, gw)).join('  |  ') };
}

// ── план правок ──────────────────────────────────────────────────────────────

/** Сколько символов строки-якоря печатать: хватает, чтобы узнать строку глазами. */
const ANCHOR_CHARS = 80;

/** Якорь точки в живом файле: номер строки (1-based) и её текст. null — не найден. */
function findAnchor(hay, needle) {
    if (!needle) return null;
    const at = hay.indexOf(needle);
    if (at === -1) return null;
    const start = hay.lastIndexOf('\n', at - 1) + 1;
    let end = hay.indexOf('\n', at);
    if (end === -1) end = hay.length;
    return {
        line: hay.slice(0, at).split('\n').length,
        text: stripCr(hay.slice(start, end)),
    };
}

/** Все вхождения — по строке на каждое: дубль (грабля #19) виден только списком. */
function findAllLines(hay, needle) {
    const hits = [];
    hay.split('\n').forEach((text, i) => {
        if (needle && text.includes(needle)) hits.push({ line: i + 1, text: stripCr(text) });
    });
    return hits;
}

/**
 * Точка спеки → шаг плана: что писать, куда и в каком она состоянии.
 * state: done — уже на месте · todo — вписать · bad — дефект (дубль, нет файла) ·
 * skip — ослабление по флагам конфига (точки нет намеренно, писать нечего).
 */
function planPoint(point, gw, files, src) {
    // В спеке file — либо алиас из files, либо путь от корня (modelmap, папка шлюза,
    // .gitignore). Печатать надо путь: алиас «backend» человеку ничего не говорит и в
    // редакторе не открывается, поэтому путь считаем от корня и в прямых слэшах.
    const abs = files[point.file] || path.join(REPO, subst(point.file, gw));
    const rel = path.relative(REPO, abs).split(path.sep).join('/');
    const p = { id: point.id, title: point.title, rel, anchor: null, ready: [], note: '', state: 'todo', fileOnly: false };

    const offPlan = flagsOff(point, gw);
    if (offPlan.length) {
        p.state = 'skip';
        p.note = `ослабление: ${flagsOffNote(offPlan)}`;
        return p;
    }

    const exists = fs.existsSync(abs);

    // Файл: строк не бывает, шаг — «создать файл». Печатаем это всегда, даже когда
    // файл уже есть: план читают и как чеклист, а не только как список недостач.
    if (point.kind === 'file') {
        p.fileOnly = true;
        p.state = exists ? 'done' : 'todo';
        if (point.file === '%FOLDER%/open-session.js' && gw.onboarding) {
            const state = onboardingFileState(gw);
            p.state = { done: 'done', insert: 'todo', bad: 'bad' }[state.status];
            p.note = state.note;
        }
        return p;
    }

    const expects = (Array.isArray(point.expect) ? point.expect : [point.expect]).map(e => subst(e, gw));
    const need = text => ({ how: 'надо', text });

    if (!exists) {
        p.state = 'bad';
        p.note = `нет файла ${rel}`;
        p.ready = expects.map(need);
        return p;
    }

    const hay = fs.readFileSync(abs, 'utf8');

    if (point.kind === 'must-not-count') {
        const hits = findAllLines(hay, expects[0]);
        p.anchor = hits[0] || null;
        p.ready = [need(expects[0])];
        if (!hits.length || (point.expectMin != null && hits.length < point.expectMin)) {
            p.state = 'todo';
        } else if (point.max != null && hits.length > point.max) {
            p.state = 'bad';
            p.note = `дубль: ${hits.length} шт на строках ${hits.map(h => h.line).join(', ')} — оставить одну (грабля #19)`;
        } else {
            p.state = 'done';
            if (hits.length > 1) p.note = `вхождений ${hits.length}: строки ${hits.map(h => h.line).join(', ')}`;
        }
        return p;
    }

    if (point.kind === 'must-any') {
        const variants = (point.any || []).map(v => subst(v, gw));
        const hit = variants.find(v => hay.includes(v));
        if (hit) {
            p.state = 'done';
            p.anchor = findAnchor(hay, hit);
            p.ready = [need(hit)];
        } else {
            // Формы законно расходятся между шлюзами, поэтому «либо», а не «надо»:
            // обе строки в файл не пишутся, выбирается одна.
            p.ready = variants.map((text, i) => ({ how: i ? 'либо' : 'надо', text }));
            p.note = 'формы расходятся между шлюзами — вписать одну';
        }
        return p;
    }

    if (point.within) {
        // 🪤 Маркер ищем у ЦЕЛИ, а если его там ещё нет — у ИСТОЧНИКА. Раньше здесь стоял
        // только целевой, и у новой вкладки он не находится ПО ОПРЕДЕЛЕНИЮ: маркер создаёт
        // сама вставка, которой ещё не было. План объявлял дефектом каждую такую точку
        // (2.14 у cleanapis, 01.10), тогда как `apply` искал по источнику и писал молча.
        // Два вывода одной спеки расходились, и верить надо было записи. Теперь обе ветки
        // смотрят одинаково.
        const markerDst = subst(point.within, gw);
        const markerSrc = subst(point.within, src || gw);
        let hit = findWithinLine(hay, markerDst, expects[0]);
        let marker = markerDst;
        if (!hit && markerSrc !== markerDst) {
            hit = findWithinLine(hay, markerSrc, expects[0]);
            marker = markerSrc;
        }
        p.ready = expects.map(need);
        if (hit && hit.found) {
            p.state = 'done';
            // Именно строка из окна маркера, а не первое вхождение по файлу: `kkLkPids`
            // живёт ещё и в других пулах, и якорь «где попало» увёл бы править не туда.
            p.anchor = { line: hit.line, text: hit.text };
        } else if (hit) {
            // Маркер есть, ожидания рядом нет: номер — от маркера, туда и дописывать.
            p.state = 'todo';
            p.anchor = { line: hit.line, text: hit.text };
            p.note = `вписать рядом с маркером (строка ${hit.markerLine}): ${marker}`;
        } else {
            p.state = 'bad';
            p.note = `маркер не найден ни у цели, ни у эталона: ${markerDst}`;
        }
        return p;
    }

    // must: якорь — первое найденное из ожиданий (expect бывает массивом строк блока).
    p.anchor = expects.reduce((acc, t) => acc || findAnchor(hay, t), null);
    p.ready = expects.map(need);
    p.state = p.anchor ? 'done' : 'todo';
    return p;
}

// ── вывод ────────────────────────────────────────────────────────────────────

const C = process.stdout.isTTY
    ? { ok: '\x1b[32m', bad: '\x1b[31m', warn: '\x1b[33m', dim: '\x1b[2m', off: '\x1b[0m', b: '\x1b[1m' }
    : { ok: '', bad: '', warn: '', dim: '', off: '', b: '' };

const FLAGS = ['github', 'ref', 'flatRate', 'anthropic', 'pool', 'shareScript', 'customPanel', 'paidHedge', 'hedgesTuned', 'nonSkKey'];

/**
 * Что инструмент НЕ может решить за чужую панель. Печатается, когда вкладка помечена `customPanel`.
 * Флаг не «проверка», а ЧЕСТНОЕ ПРИЗНАНИЕ ГРАНИЦЫ: у площадки со своим API нет ни New-API-шных
 * ручек, ни его конвенций, а `check` умеет сверять только то, что знает спека.
 */
const CUSTOM_PANEL_TODO = [
    'баланс: у площадки свой API и ручек New API нет — цифру читать своим способом, а имя источника записать в конфиг (`balanceSource`)',
    'авторизация: `HOST_AUTH` в routing/lib/newapi-account.js инструмент пишет КОПИЕЙ эталона — значение проверить живьём, а не на слово',
    'комментарии: регионы склонированы вместе с чужими утверждениями о мире — перечитать (список печатает `apply`) и переписать',
    'каталог и тексты вкладки: имена и число моделей берутся с витрины площадки, а не от эталона',
];

/** Конфиг шлюза или выход: без него и check, и plan печатают одно и то же. */
function gwOrDie(name, config) {
    const gw = config[name];
    if (gw) return gw;
    console.error(`${C.bad}Нет конфига шлюза «${name}» в ${path.basename(CONFIG_FILE)}${C.off}`);
    console.error(`Известные: ${Object.keys(config).join(', ') || '(пусто)'}`);
    process.exit(2);
}

/** Шапка отчёта: кто это и с какими флагами. Одна на check и plan. */
function gwHead(gw) {
    console.log(`${C.b}${gw.NAME}${C.off}  ${C.dim}(${gw.full}, префикс ${gw.p}, порт ${gw.PORT})${C.off}`);
    console.log(`${C.dim}флаги: ${FLAGS.map(f => `${f}=${gw[f] ? 'да' : 'нет'}`).join('  ')}${C.off}`);
    // 🪤 Своя панель (не New API) — единственный случай, когда инструмент ЧЕСТНО не знает, как
    // читать и проверять. Живой случай 28.09.2026, artbloom: цифра баланса не приходила ни одной
    // ветвью (била в ручку, которой у площадки нет), от этого молча умерла авторотация, а тот
    // дефект МАСКИРОВАЛ второй — `HOST_AUTH` копией от эталона, который вылез бы сразу после
    // починки первого. Поэтому вместо тихой полуработы печатаем то, что обязан решить человек.
    if (gw.customPanel) {
        console.log(`${C.warn}своя панель (не New API) — инструмент это не проверит, реши руками:${C.off}`);
        for (const t of CUSTOM_PANEL_TODO) console.log(`${C.dim}  • ${t}${C.off}`);
    }
}

/** Пути всех файлов спеки, ключ — алиас из spec.files. */
function specFiles(spec) {
    const files = {};
    for (const [alias, rel] of Object.entries(spec.files || {})) {
        files[alias] = path.join(REPO, rel);
    }
    return files;
}

// ── сторож портов ────────────────────────────────────────────────────────────
//
// Порт — единственная точка вкладки, которую инструмент брал из конфига и НИ С ЧЕМ не
// сверял. Живой случай 10.10.2026, vani: конфиг просил 20166, а тот уже держал rumeng —
// вкладка, заведённая РУКАМИ (`RM_KEEPALIVE_PORT ... || 20166` в transparent-proxy.js, в
// gateways.config.json её нет вовсе). На диске обе записи легли молча, а в бою карта
// спавна `maps.spawn` получила два одинаковых ключа - и `keepaliveBring(20166)` поднимал
// rumeng вместо vani. Симптом «вкладка не поднимается» лечился не там, где причина.
//
// Поэтому перед check/plan/apply порт шлюза сверяется с ТРЕМЯ источниками сразу:
//   1. gateways.config.json - PORT каждого шлюза (владелец = ключ конфига);
//   2. routing/lifecycle.js - `port: N, name: '<NAME> keepalive'`;
//   3. routing/transparent-proxy.js - `const <P>_KEEPALIVE_PORT = N;` (и форма с env).
// Владелец каждой заявки резолвится в ключ конфига (по NAME и по префиксу); не
// резолвился - значит вкладка заведена руками, и это тоже повод сказать, а не молчать.

function readFileSafe(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }

/** Заявки на порты: Map<порт, Set<владелец>> + подписи владельцев для отчёта. */
function portAudit(config) {
    const claims = new Map();
    const labels = new Map();
    const add = (port, owner, label) => {
        const p = Number(port);
        if (!p) return;
        if (!claims.has(p)) claims.set(p, new Set());
        claims.get(p).add(owner);
        if (!labels.has(owner)) labels.set(owner, label);
    };

    const byName = {}, byPrefix = {};
    for (const [key, gw] of Object.entries(config)) {
        if (key.startsWith('_')) continue;
        byName[String(gw.NAME || '').toLowerCase()] = key;
        byPrefix[String(gw.P || '').toUpperCase()] = key;
        add(gw.PORT, key, `${gw.NAME || key} (gateways.config.json)`);
    }

    const life = readFileSafe(path.join(REPO, 'routing', 'lifecycle.js'));
    for (const m of life.matchAll(/port:\s*(\d+)\s*,\s*name:\s*'([^']+)'/g)) {
        const nm = m[2].replace(/\s+keepalive\s*$/i, '').trim();
        const owner = byName[nm.toLowerCase()] || ('lifecycle:' + nm.toLowerCase());
        add(m[1], owner, `${m[2]} (lifecycle.js)`);
    }

    const tp = readFileSafe(path.join(REPO, 'routing', 'transparent-proxy.js'));
    for (const m of tp.matchAll(/const\s+([A-Z0-9]+)_KEEPALIVE_PORT\s*=\s*(?:Number\(\s*process\.env\.[A-Z0-9_]+\s*\|\|\s*)?(\d+)/g)) {
        const owner = byPrefix[m[1]] || ('prefix:' + m[1].toLowerCase());
        add(m[2], owner, `${m[1]}_KEEPALIVE_PORT (transparent-proxy.js)`);
    }

    return { claims, labels };
}

/** Чужие заявки на порт шлюза -> массив подписей. Свои (ключ/NAME/префикс) отброшены. */
function portConflicts(gw, name, config) {
    const { claims, labels } = portAudit(config);
    const own = new Set([
        name,
        `lifecycle:${String(gw.NAME || '').toLowerCase()}`,
        `prefix:${String(gw.P || '').toLowerCase()}`,
    ]);
    const foreign = [];
    for (const o of (claims.get(Number(gw.PORT)) || new Set())) {
        if (own.has(o)) continue;
        foreign.push(labels.get(o) || o);
    }
    return foreign;
}

/** Печать сторожа перед check/plan/apply. true - порт занят чужим (заводить нельзя). */
function portGuard(name, gw, config) {
    const foreign = portConflicts(gw, name, config);
    if (!foreign.length) return false;
    console.log(`${C.bad}${C.b}🔴 ПОРТ ${gw.PORT} ЗАНЯТ ЧУЖИМ ШЛЮЗОМ${C.off}`);
    for (const f of foreign) console.log(`${C.bad}   • ${f}${C.off}`);
    console.log(`${C.dim}   Порт кейсует карту спавна keepalive: при дубле поднимется ПОСЛЕДНИЙ, и вкладка молча уйдёт на чужой шлюз. Возьми свободный порт в gateways.config.json.${C.off}`);
    console.log('');
    return true;
}

// ── сторож формы ключа ───────────────────────────────────────────────────────
//
// Живой случай 10.10.2026, vani: общий `isRealKey` знал только `/^sk-/`, а ключи vani -
// `vani_<64hex>`. Вкладка показывала `no_key` при ЖИВОМ ключе, и правили руками в ДВУХ
// зеркалах (бэкенд `transparent-proxy.js` + дашборд `proxy-dashboard.html`). Форма ключа -
// свойство ПЛОЩАДКИ, а не эталона, поэтому заявлена в конфиге шлюза полем `KEY_RE`
// (JS-литерал регекспа целиком, со слэшами). Сторож проверяет, что форма ЗАШИТА в ОБА
// зеркала: разъедутся - дашборд покажет ключ, а бэкенд сочтёт его заглушкой (`no_key`).

const KEY_MIRRORS = [
    ['бэкенд', path.join(REPO, 'routing', 'transparent-proxy.js')],
    ['дашборд', path.join(REPO, 'routing', 'proxy-dashboard.html')],
];

/** Печать сторожа формы ключа. true - форма заявлена, но не зашита в зеркало(-а). */
function keyGuard(name, gw, config) {
    if (!gw.KEY_RE) return false;
    const missing = [];
    for (const [label, file] of KEY_MIRRORS) {
        if (!readFileSafe(file).includes(gw.KEY_RE)) missing.push(label);
    }
    if (!missing.length) return false;
    console.log(`${C.bad}${C.b}🔴 ФОРМА КЛЮЧА ${gw.KEY_RE} НЕ ЗАШИТА: ${missing.join(', ')}${C.off}`);
    console.log(`${C.dim}   Ключи такой формы сочтут заглушкой - вкладка покажет «нет ключа» при живом ключе. Впиши ветку в оба зеркала isRealKey().${C.off}`);
    console.log('');
    return true;
}

function runCheck(name, spec, config) {
    const gw = gwOrDie(name, config);
    const files = specFiles(spec);

    gwHead(gw);
    const clash = portGuard(name, gw, config);
    const badKey = keyGuard(name, gw, config);
    console.log('');

    let ok = 0, absent = 0;
    const missing = [];

    for (const point of spec.points) {
        const r = point.kind === 'must-any'
            ? checkAny(point, gw, files)
            : checkPoint(point, gw, files);
        if (r.status === 'ok') { ok += 1; continue; }
        if (r.status === 'absent') { absent += 1; continue; }
        missing.push({ point, note: r.note });
    }

    // Группируем пропуски по файлу — так глазами видно, куда идти
    if (missing.length) {
        const byFile = new Map();
        for (const m of missing) {
            const key = m.point.file;
            if (!byFile.has(key)) byFile.set(key, []);
            byFile.get(key).push(m);
        }
        for (const [file, items] of byFile) {
            const rel = subst(file, gw);
            console.log(`${C.bad}✗ ${rel}${C.off}  ${C.dim}(${items.length})${C.off}`);
            for (const { point, note } of items) {
                console.log(`   ${C.bad}${point.id.padEnd(6)}${C.off} ${point.title}`);
                console.log(`   ${C.dim}       ${note}${C.off}`);
            }
            console.log('');
        }
    }

    const total = ok + absent + missing.length;
    const head = missing.length
        ? `${C.bad}${C.b}НЕПОЛНО${C.off}`
        : `${C.ok}${C.b}ПОЛНО${C.off}`;
    console.log(`${head}  —  ${ok}/${total} точек на месте, ${absent} ослаблений, ${C.bad}${missing.length} пропусков${C.off}`);
    if (absent) {
        const list = spec.points
            .filter(p => flagsOff(p, gw).length)
            .map(p => p.id);
        console.log(`${C.dim}ослабления (ожидаемы): ${list.join(', ')}${C.off}`);
    }
    if (clash || badKey) console.log(`${C.bad}${C.b}ВЕРДИКТ КРАСНЫЙ НЕ ИЗ-ЗА ТОЧЕК - порт занят или форма ключа не зашита.${C.off}`);

    return (missing.length || clash || badKey) ? 1 : 0;
}

// ── план правок (вывод) ──────────────────────────────────────────────────────

const STATE = {
    todo: { mark: '+', color: C.warn, plain: 'вписать' },
    done: { mark: '=', color: C.ok, plain: 'уже на месте' },
    bad: { mark: '!', color: C.bad, plain: 'дефект' },
    skip: { mark: '~', color: C.dim, plain: 'ослаблено флагами' },
};

/**
 * План = та же спека, но инструкцией: для каждой точки — файл, номер строки-якоря,
 * сама строка и готовая к вставке строка с подставленными токенами. Отчёт `check`
 * нужен, чтобы узнать «полно ли»; план — чтобы сесть и дописать.
 */
function runPlan(name, spec, config) {
    const gw = gwOrDie(name, config);
    const src = config[spec.source || 'kktoken'] || gw;
    const items = spec.points.map(pt => planPoint(pt, gw, specFiles(spec), src));

    // Группировка по файлу: порядок файлов — как в спеке (он же порядок работы), внутри
    // файла — по номеру строки. Так файл на 25 тысяч строк проходится сверху вниз за
    // один заход, а не прыжками между 199-й и 13931-й строкой.
    const groups = new Map();
    for (const it of items) {
        if (!groups.has(it.rel)) groups.set(it.rel, []);
        groups.get(it.rel).push(it);
    }
    const lineOf = it => (it.anchor ? it.anchor.line : Number.MAX_SAFE_INTEGER);
    for (const list of groups.values()) list.sort((a, b) => lineOf(a) - lineOf(b));

    const tally = { todo: 0, done: 0, bad: 0, skip: 0 };
    for (const it of items) tally[it.state] += 1;

    gwHead(gw);
    const clash = portGuard(name, gw, config);
    const badKey = keyGuard(name, gw, config);
    console.log(`${C.dim}легенда: ${Object.values(STATE).map(s => `${s.mark} ${s.plain}`).join(' · ')}${C.off}`);
    console.log(`${C.dim}файлов: ${groups.size}, точек: ${items.length}; внутри файла — сверху вниз${C.off}\n`);

    for (const [rel, list] of groups) {
        console.log(`${C.b}── ${rel}${C.off}  ${C.dim}(${list.length})${C.off}`);
        for (const it of list) {
            const st = STATE[it.state];
            console.log(`  ${st.color}${st.mark}${C.off}  ${it.id.padEnd(6)} ${it.title}`);

            if (it.fileOnly) {
                const tail = it.state === 'done' ? `${C.dim}  (уже есть)${C.off}` : '';
                console.log(`      ${C.dim}создать файл${C.off}  ${it.rel}${tail}`);
                if (it.note) console.log(`${C.warn}      ↑ ${it.note}${C.off}`);
                console.log('');
                continue;
            }

            // Номер — от живого поиска. Нет якоря — так и говорим: выдуманный номер
            // хуже отсутствующего, по нему пойдут править не туда.
            const num = it.anchor ? String(it.anchor.line) : 'не найден';
            const text = it.anchor ? it.anchor.text : '';
            const cut = text.length > ANCHOR_CHARS ? `${text.slice(0, ANCHOR_CHARS)}…` : text;
            console.log(`${C.dim}      ${num.padEnd(9)}${C.off}${cut}`);
            for (const r of it.ready) {
                console.log(`${C.dim}      ${r.how.padEnd(6)}${C.off}${r.text}`);
            }
            if (it.note) console.log(`${C.warn}      ↑ ${it.note}${C.off}`);
            console.log('');
        }
    }

    console.log(
        `ПЛАН  —  ${tally.done} уже на месте, ${C.warn}${tally.todo} вписать${C.off}, `
        + `${tally.skip} ослаблений, ${C.bad}${tally.bad} дефектов${C.off}`,
    );
    if (tally.skip) {
        const list = items.filter(i => i.state === 'skip').map(i => i.id);
        console.log(`${C.dim}ослабления (ожидаемы): ${list.join(', ')}${C.off}`);
    }
    if (clash || badKey) console.log(`${C.bad}${C.b}ПОРТ ЗАНЯТ ИЛИ ФОРМА КЛЮЧА НЕ ЗАШИТА - заводить нельзя.${C.off}`);

    return (tally.bad || clash || badKey) ? 1 : 0;
}

// ── apply: вставка кода эталона в целевые файлы ──────────────────────────────
//
// 🎯 Главная мысль: шаблон НЕ хранится в спеке. Шаблон — это живой код эталона
// (kktoken). `apply` находит регион эталона по иголке из `expect`, заменяет имена
// на имена цели и вставляет копию рядом. Дублировать 93 блока в JSON значило бы
// завести копию, которая разойдётся с оригиналом на первой же правке — и чекер бы
// этого не заметил, потому что проверяет он присутствие, а не совпадение.
//
// 🪤 Почему сухой прогон по умолчанию, а не `--dry-run`: файлы по 25 тысяч строк
// обслуживают живой дашборд, а ошибка здесь — SyntaxError в проде (грабля #1).
// Запись должна быть осознанным действием, а не побочным эффектом любопытства.

/**
 * Ближайшая к подсказке `guess` граница региона, на которой блок запечатан и кончается
 * объявлением. Счётчик `lines:N` в спеке — подсказка; истина — структура кода эталона.
 *
 * Порядок поиска: сначала назад (регион короче подсказки), потом вперёд — так «съехавший
 * на пару строк» блок исправляется без правки спеки. Требование «кончается объявлением»
 * (`}` в нулевой колонке или `;`) отделяет настоящий конец блока от случайного нуля баланса
 * посреди выражения.
 */
function nearestSealedEnd(lines, start, guess) {
    for (let d = 0; d <= 40; d += 1) {
        if (!regionEndVerdict(lines, start, guess + d)) return guess + d;
    }
    return null;
}

/**
 * Годится ли `end` как граница МНОГОСТРОЧНОГО региона: запечатан по скобкам, кончается
 * закрытием/точкой с запятой/запятой и дальше начинается новое объявление в нулевой колонке.
 * Возвращает `null` если годится, иначе причину (её печатает сторож).
 */
function regionEndVerdict(lines, start, end) {
    if (end < start) return 'граница раньше начала';
    const text = lines.slice(start, end + 1).join('\n');
    const bal = regionBalance(text);
    if (!bal.sealed) {
        return `регион не запечатан: не закрыто круглых ${bal.round}, фигурных ${bal.curly}, `
            + `квадратных ${bal.square} — граница обрывается внутри чужого блока`;
    }
    let tail = '';
    for (let k = end; k >= start; k -= 1) if (lines[k].trim() !== '') { tail = lines[k].trim(); break; }
    if (!/[}\];,]\s*$/.test(tail)) {
        return `регион кончается посреди выражения: «${tail.slice(0, 60)}»`;
    }
    for (let k = end + 1; k < lines.length; k += 1) {
        if (!lines[k].trim()) continue;
        if (/^\s/.test(lines[k])) return `после региона продолжается чужое тело: «${lines[k].trim().slice(0, 60)}»`;
        if (!/^(async\s+function|function|const|let|var|class|\/\/|\/\*)/.test(lines[k].trim())) {
            return `после региона нет нового объявления: «${lines[k].trim().slice(0, 60)}»`;
        }
        return null;
    }
    return null;    // до конца файла
}

/** Сколько строк занимает регион эталона, начиная с якорной. */
function extractRegion(lines, start, span) {
    if (span === 'line') return { end: start };
    if (/^lines:\d+$/.test(span)) {
        const n = Number(span.slice('lines:'.length));
        if (start + n > lines.length) return { error: `нужно ${n} строк, а файл кончается на ${lines.length}` };
        // 🪤 Счётчик `lines:N` устаревает молча, когда эталон растёт: 03.12.2026 блок функций
        // kktoken стал 530 строк, а в спеке стояло 520 — регион обрывался на середине
        // `kkSaveModelMap`, и копия садилась ВНУТРЬ чужого тела (`SyntaxError` в дашборде при
        // «0 дефектов»). Поэтому для JS-подобных регионов N — подсказка, а не истина: берём
        // ближайшую к нему границу, где регион запечатан и кончается объявлением.
        // Разметку (панель вкладки, `lines:158`) не трогаем: скобки в атрибутах не балансируются.
        const exact = start + n - 1;
        if (!looksLikeJs(lines.slice(start, exact + 1).join('\n'))) return { end: exact };
        const near = nearestSealedEnd(lines, start, exact);
        if (near == null) return { end: exact };     // структура не подтвердила — судит сторож
        return { end: near, adjusted: near !== exact ? { from: n, to: near - start + 1 } : null };
    }
    if (span === 'until-blank') {
        let i = start + 1;
        while (i < lines.length && lines[i].trim() !== '') i += 1;
        return { end: i - 1 };
    }
    if (span === 'braces') {
        // 🪤 Скобки в строковых литералах не считаем: `'{'` в тексте сбило бы счётчик
        // и регион уехал бы за пределы блока. Снимаем литералы построчно.
        const strip = s => s.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/`(?:[^`\\]|\\.)*`/g, '``');
        const count = s => {
            let d = 0;
            for (const ch of strip(s)) { if (ch === '{') d += 1; else if (ch === '}') d -= 1; }
            return d;
        };
        let depth = 0;
        for (let i = start; i < lines.length && i < start + 500; i += 1) {
            depth += count(lines[i]);
            if (i === start && depth <= 0) {
                return { error: `якорь «${lines[start].trim().slice(0, 40)}» не открывает блок — span «braces» тут не годится` };
            }
            if (depth === 0) return { end: i };
        }
        return { error: 'скобки не закрылись за 500 строк' };
    }
    return { error: `неизвестный span «${span}»` };
}

/** Иголка в коде ЭТАЛОНА для этой точки. */

/**
 * Артефакты ЧУЖОГО шлюза внутри региона эталона. Эталон и цель живут в ОДНОМ файле, поэтому
 * копия уже испорченного региона размножает чужую поломку: 15.09 кнопка вкладки getunikey
 * влезла внутрь кнопки kktoken (вставка шла после якорной строки), и следующий шлюз склонировал
 * мусор — в сайдбаре оказались четыре открывающих <button> на три закрывающих.
 */
function foreignMarkers(text, srcName, config) {
    const out = [];
    const names = Object.values(config || {}).filter(v => v && v.full && v.full !== srcName).map(v => v.full);
    for (const n of names) {
        const probes = ['data-tab="' + n + '"', 'data-tab-content="' + n + '"', 'nav-count-' + n + '"'];
        const hit = probes.find(s => text.includes(s));
        if (hit) out.push(n);
    }
    return out;
}

/**
 * Артефакты чужого шлюза в КОДЕ копируемого региона — то, чего не видит `foreignMarkers`
 * (тот смотрит разметку) и не видит `node --check` (дубли объявлений он ловит ПОСЛЕ записи,
 * а вложенную запись реестра — вообще нет: PowerShell и JS разбирают её молча).
 *
 * Найдено на nova 17.09, дважды за один прогон:
 *   • регион констант `until-blank` проглотил блок Odyssey (между блоками не было пустой
 *     строки) — в клон уехали `OD_SESSIONS_FILE`, `OD_BASE_URL` и весь блок целиком;
 *   • регион записи `20161` в `keepalive-restart.ps1` содержал ВЛОЖЕННУЮ копию записи
 *     getunikey — клон её размножил, и у UniKey пропал ключ верхнего уровня `20168`.
 *
 * Оба раза сухой прогон печатал «строк 40» вместо 25 и «0 дефектов». Сторож ловит оба
 * ДО записи: копировать регион с чужим кодом нельзя — это размножение чужой поломки.
 *
 * 🪤 Комментарии снимаются построчно, поэтому законное упоминание соседа в комментарии
 * («у odyssey такого нет, это свойство kktoken») дефектом не считается. Порт соседа
 * ищется в коде, а не в тексте, — иначе строка «как у tabi :20155» красила бы регион.
 */
function codeArtifacts(text, srcName, config) {
    const out = [];
    const others = Object.values(config || {}).filter(v => v && v.full && v.full !== srcName);
    const body = String(text).split('\n').filter((l) => {
        const t = l.trim();
        return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('#') || t.startsWith('<!--'));
    }).join('\n');
    for (const g of others) {
        const x = xForm(g.p);
        const probes = [
            [new RegExp(`\\b${g.P}_[A-Z0-9_]+`), `${g.P}_ (константа)`],
            [new RegExp(`\\bhandle${x}[A-Z]`), `handle${x}* (хендлер)`],
            [new RegExp(`\\b${g.p}(Load|Save|Probe|Balance|ApplyBalance|ReadActiveModel|ReadActiveKey|ReadModelMap|KeepaliveSpawn|LkPids|PidAlive|PoolStats|SetKey|OpenLk)\\b`), `${g.p}* (функция)`],
            [new RegExp(`'${g.full}-[a-z-]+\\.(json|txt)'`), `${g.full}-… (файл шлюза)`],
            [new RegExp(`'${g.HOST}'`), `хост ${g.HOST}`],
            // 🪤 Порт ищем ТОЛЬКО в форме кода: `20168 = @{` (запись $perPort), `|| 20170`
            // (env-фолбэк константы), `port: 20170` (реестры). Голое число не годится —
            // в тексте подсказок вкладки живёт «как у tabi :20155», и это не артефакт.
            // Так же и ключ: проба «`%p%: `» ловила поле `fn:` в NAV_COUNT_JOBS, где
            // `fn` — обычное имя поля, а не префикс FluxRouter.
            [new RegExp(`(^|\\s)${g.PORT}\\s*=\\s*@\\{`), `запись ${g.PORT} = @{`],
            [new RegExp(`\\|\\|\\s*${g.PORT}\\b`), `фолбэк порта ${g.PORT}`],
            [new RegExp(`port\\s*:\\s*${g.PORT}\\b`), `port: ${g.PORT}`],
        ];
        const hit = probes.find(([re]) => re.test(body));
        if (hit) out.push(`${g.full} (${hit[1]})`);
    }
    return out;
}

/**
 * Записи-«матрёшки»: начало записи реестра, оказавшееся ВНУТРИ другой такой же.
 *
 * Так выглядит дефект «вставка разрубила запись соседа»: первая строка новой записи
 * садится сразу после первой строки предыдущей, хвост — после её хвоста. JS и PowerShell
 * разбирают такую вложенность молча, поэтому симптом не «упало», а «пропало»: у UniKey
 * ключ `20168` уехал внутрь четырёх чужих записей, и `-Port 20168` отвечал «Unknown port».
 *
 * `entryRe` — шаблон начала записи с ключом в первой группе, например:
 *   /^  (\d{5}) = @\{/        для `$perPort` в keepalive-restart.ps1
 *   /^    ([a-z_0-9]+): \{/   для объекта JavaScript
 * Скобки считаются по всем строкам подряд, включая строковые литералы: в этих реестрах
 * фигурных скобок внутри строк нет, а свои скобки есть только у самой записи.
 */
function nestedEntries(text, entryRe) {
    const out = [];
    const lines = String(text).split('\n');
    let depth = 0;
    let open = null;
    for (let i = 0; i < lines.length; i += 1) {
        const m = entryRe.exec(lines[i]);
        if (m && !/^\s*(\/\/|\*|#)/.test(lines[i])) {
            if (open) out.push({ line: i + 1, key: m[1], inside: open.key, text: lines[i].trim().slice(0, 70) });
            if (lines[i].includes('{')) open = { key: m[1], depth: depth + 1 };
        }
        for (const ch of lines[i]) {
            if (ch === '{') depth += 1;
            else if (ch === '}') depth -= 1;
        }
        if (open && depth < open.depth) open = null;
    }
    return out;
}

/**
 * Структурная проверка разметки дашборда — то, что node --check в HTML не видит.
 * Обе поломки 15.09 ловились бы здесь: дубль id (nav-count-getunikey дважды от клона мусора)
 * и кнопка навигации, не закрытая до следующей (обрыв, из-за которого поехали пункты меню).
 */
function checkHtmlStructure(text) {
    const problems = [];
    // 🪤 id-вхождения внутри <script> — не разметка: вкладка Лиги рендерит один и тот же id
    // из двух взаимоисключающих JS-функций (lgJoinHtml / lgReceiverNotAccepted), в статическом
    // DOM дубля нет, но слепой скан файла видел «дубль» и отменял запись целиком
    // (uncensoredlabs, 23.11.2026). Резка бэктиков не годится: в шаблонах есть ВЛОЖЕННЫЕ
    // литералы через ${...}, и линейный regex рвётся. Сканируем только разметку вне <script>.
    const htmlOnly = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script></script>');
    const ids = new Map();
    for (const m of htmlOnly.matchAll(/\sid="([^"]+)"/g)) {
        if (/\$\{|<%|\{\{/.test(m[1])) continue;
        ids.set(m[1], (ids.get(m[1]) || 0) + 1);
    }
    for (const [id, n] of ids) if (n > 1) problems.push('дубль id «' + id + '» ×' + n);
    const nav = [...htmlOnly.matchAll(/<button[^>]*data-tab="[^"]+"/g)];
    if (nav.length) {
        const seg = htmlOnly.slice(nav[0].index, nav[nav.length - 1].index);
        const parts = seg.split(/<button[^>]*data-tab="/).slice(1);
        parts.slice(0, -1).forEach((part, i) => {
            if (!part.includes('</button>')) problems.push('кнопка вкладки №' + (i + 1) + ' не закрыта до следующей');
        });
    }
    return problems;
}

/**
 * Компиляция inline-`<script>` дашборда — то, чего не видит НИ `node --check` (файл `.html`),
 * НИ `checkHtmlStructure` (она про разметку).
 *
 * 🪤 Живой случай 03.12.2026, TalosAPI: вставка села внутрь чужого тела функции (спан
 * `lines:520` устарел и заканчивался на середине `kkSaveModelMap`), страница перестала
 * парситься целиком (`SyntaxError: Unexpected identifier`), а отчёт был зелёным — оба
 * сторожа молчат, потому что JS внутри HTML не проверял никто.
 */
function checkInlineScripts(text) {
    const vm = require('vm');
    const problems = [];
    let n = 0;
    for (const m of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = m[1] || '';
        if (/\bsrc\s*=/.test(attrs)) continue;                 // внешний файл — не наш текст
        const body = m[2];
        if (!body.trim()) continue;
        n += 1;
        const before = text.slice(0, m.index).split('\n').length;   // ≈ строка начала скрипта
        try {
            new vm.Script(body, { filename: 'inline-' + n });
        } catch (e) {
            const rel = String(e.stack || '').match(/inline-\d+:(\d+)/);
            const at = rel ? ` (строка ~${before + Number(rel[1])})` : '';
            problems.push(`inline <script> №${n}${at}: ${String(e.message || e).split('\n')[0]}`);
        }
    }
    if (!n) problems.push('inline <script> не найдено — проверять нечего, файл не похож на дашборд');
    return problems;
}

/**
 * Запечатан ли регион: закрыты ли все скобки внутри него.
 *
 * 🪤 Зачем. `span: "lines:N"` — фиксированный счётчик, который молча устаревает, когда ЭТАЛОН
 * растёт. У TalosAPI (03.12.2026) блок функций занимал больше 520 строк, регион обрывался на
 * середине `kkSaveModelMap`, и копия вставлялась ВНУТРЬ чужого тела: `check` и `apply` при этом
 * печатали «0 дефектов». Скобки считаем по тексту без строковых литералов и комментариев —
 * иначе `'{'` в подсказке сбивает счётчик.
 */
/** Текст без строковых литералов, регекспов и комментариев — для счёта скобок и поиска тегов. */
function stripJsLiterals(s) {
    return String(s)
        // 🪤 Регексп-литералы маскируем ПЕРВЫМИ. Иначе `/\\//g` внутри `.replace(…)` выглядит
        // как начало однострочного комментария, строка обрезается и теряется закрывающая
        // скобка: живой ложный дефект 03.12.2026 на `kkB64UrlEncode` (баланс круглых 1).
        // Начало регекспа узнаём по предыдущему значимому символу — так же, как это делает
        // лексер, но без полного парсера.
        .replace(/(^|[=(,:;[!&|?{}~]|\breturn\s+|\btypeof\s+)\/(?![*/])(?:\\.|\[[^\]]*\]|[^/\\\n])+\/[gimsuy]*/g,
            (m, pre) => pre + ' R ')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/`(?:[^`\\]|\\.)*`/g, '``')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function regionBalance(text) {
    let round = 0, curly = 0, square = 0;
    for (const ch of stripJsLiterals(text)) {
        if (ch === '(') round += 1; else if (ch === ')') round -= 1;
        else if (ch === '{') curly += 1; else if (ch === '}') curly -= 1;
        else if (ch === '[') square += 1; else if (ch === ']') square -= 1;
    }
    return { round, curly, square, sealed: round === 0 && curly === 0 && square === 0 };
}

/**
 * Регион — это JS, а не разметка. 🪤 Первая версия искала `<` во всём тексте и считала JS-блок
 * разметкой: в шаблонных литералах вкладки живут `<span …>` и `<option …>`, и проверка
 * отключалась ровно там, где нужна. Поэтому литералы снимаем и смотрим только на код.
 */
function looksLikeJs(text) {
    const code = stripJsLiterals(text);
    const tags = (code.match(/<\/?[a-zA-Z][\w-]*/g) || []).length;
    return tags < 3;
}

function refFor(point, rule, src) {
    return subst(rule.ref != null ? rule.ref : (Array.isArray(point.expect) ? point.expect[0] : point.expect), src);
}

/**
 * Что `apply` сделает с одной точкой. Ничего не пишет — только считает.
 * status: 'insert' (вставит) · 'done' (уже есть) · 'skip' (ослаблена флагом) ·
 * 'manual' (правила нет, руками) · 'bad' (якорь не найден и т.п.)
 */
/**
 * Иголки точек, которые у ЭТОЙ цели ослаблены флагами. Их код клонировать нельзя: опоры
 * (константы, функции, реестра) у цели нет вовсе — точка, которая её создаёт, погашена флагом.
 *
 * Живой случай 28.09.2026, artbloom: обработчик `share` клонирован из эталона и зовёт константу
 * скрипта снимка, а у вкладки с `shareScript: false` её не объявляет никто. Клик по кнопке 🔗
 * падал с `ReferenceError`, и `check` этого не видел: сама точка 1.18 у цели «на месте».
 */
function relaxedNeedles(spec, gw) {
    const out = [];
    for (const pt of (spec && spec.points) || []) {
        if (!flagsOff(pt, gw).length) continue;
        // 🪤 Участие ЯВНОЕ (поле `guard`), а не «любой expect». Первая версия сторожа брала
        // expect каждой ослабленной точки — и краснела на хосте: у точки 3.2 (`flatRate`)
        // иголка это просто `'<хост>'`, а он в любом регионе законен и ничей опоры не требует.
        // Пустой прогон пустого слота дал 16 таких дефектов сразу. `guard` же ставится ровно
        // там, где ослабленная точка чего-то НЕ СОЗДАЁТ, а клон на это ссылается.
        if (pt.guard == null) continue;
        out.push([pt.id, subst(pt.guard, gw)]);
    }
    return out;
}

function applyPoint(point, rule, src, dst, pairs, files, spec) {
    const p = { id: point.id, title: point.title, status: 'insert', rel: '', at: null, anchor: '', lines: [], note: '' };
    if (point.kind === 'file' && point.file === '%FOLDER%/open-session.js' && dst.onboarding) {
        return { ...p, ...onboardingFileState(dst) };
    }

    const offApply = flagsOff(point, dst);
    if (offApply.length) {
        p.status = 'skip';
        p.note = `ослабление: ${flagsOffNote(offApply)}`;
        return p;
    }
    if (!rule) { p.status = 'manual'; return p; }

    const abs = files[point.file] || path.join(REPO, subst(point.file, dst));
    p.rel = path.relative(REPO, abs).split(path.sep).join('/');

    // ── создание файла ───────────────────────────────────────────────────────
    // `kind: "file"` умел только «файла нет» и потому был вечным пропуском: инструмент
    // файлов не создавал вовсе, и каждая новая вкладка оставляла за собой
    // `routing/<шлюз>-modelmap.json` и `<шлюз>/open-session.js` на руки. Точка объявляет
    // это полем правила: `inserts["3.9"] = { "create": "fromSource" }` — файл берётся у
    // ИСТОЧНИКА по тому же шаблону пути и переводится парами токенов его конфига.
    // 🪤 Годится только для файлов, форма которых от шлюза НЕ зависит (тир-карта: те же
    // три ключа у всех 37 карт). Скрипты вроде `open-session.js` сайт-специфичны — адрес
    // консоли, эвристика «залогинен ли», тексты ошибок площадки, — и клон чужого дал бы
    // ровно ту тихую полуработу, от которой инструмент и защищает. Поэтому такие точки
    // создаются только явным `source`, и по умолчанию их никто не включает.
    if (rule.create === 'fromSource') {
        if (fs.existsSync(abs)) { p.status = 'done'; p.note = 'уже на месте'; return p; }
        if (src === dst) { p.status = 'bad'; p.note = 'источник и цель совпали, а файла у цели нет'; return p; }
        const fromRel = subst(point.file, src);
        const fromAbs = files[point.file] || path.join(REPO, fromRel);
        if (!fs.existsSync(fromAbs)) { p.status = 'bad'; p.note = `у источника нет файла ${fromRel}`; return p; }
        const text = toTarget(fs.readFileSync(fromAbs, 'utf8'), pairs);
        p.status = 'insert';
        p.create = { text };
        p.note = `создать из ${path.relative(REPO, fromAbs).split(path.sep).join('/')}`;
        return p;
    }

    // ── создание файла по литералу из спеки ─────────────────────────────────
    // `{"create": "default", "text": "…"}` — файл, у которого нет осмысленного
    // источника-шлюза, но есть одна правильная форма. Первый такой — per-port конфиг
    // keepalive: новая вкладка обязана стартовать БЕЗ параллельных дублей запроса
    // (`maxHedges: 0`), иначе один неверный хедж на платной или квотируемой площадке
    // молча списывает второй запрос. Дубли включаются осознанно на вкладке, когда
    // замер покажет, что площадка их терпит и они бесплатны.
    if (rule.create === 'default') {
        if (fs.existsSync(abs)) { p.status = 'done'; p.note = 'уже на месте'; return p; }
        p.status = 'insert';
        p.create = { text: toTarget(String(rule.text || ''), pairs) };
        p.note = 'создать по шаблону спеки';
        return p;
    }

    if (!fs.existsSync(abs)) { p.status = 'bad'; p.note = `нет файла ${p.rel}`; return p; }

    const hay = fs.readFileSync(abs, 'utf8');
    const lines = hay.split('\n');

    // Идемпотентность: если результат уже на месте — не трогаем. Иначе повторный
    // прогон удвоил бы записи, а это ровно та порча, которую дорого искать глазами.
    // 🪤 Иглу ищем ТАМ ЖЕ, где стоит маркер, у точек с `within`: у 2.20 игла `'bd',`
    // живёт в файле ещё девять раз (другие списки вкладок), и глобальный `includes`
    // объявил бы вставку сделанной, оставив `check` красным по этому же пункту.
    // У `must-any` берём первый вариант `any`: `expect` там пуст, и `subst(undefined)`
    // дал бы иглу «undefined», то есть точку, которая всегда «уже на месте».
    const needleSrc = Array.isArray(point.expect) ? point.expect[0]
        : (point.expect != null ? point.expect : (point.any || [])[0]);
    const targetNeedle = needleSrc == null ? null : subst(needleSrc, dst);
    const alreadyThere = (needle) => {
        if (needle == null) return false;
        return point.within ? withinMarker(hay, subst(point.within, dst), needle) : hay.includes(needle);
    };
    if (!rule.mode || rule.mode === 'after') {
        if (alreadyThere(targetNeedle)) { p.status = 'done'; p.note = 'уже на месте'; return p; }
    } else if (rule.mode === 'inline') {
        if (alreadyThere(subst(rule.add, dst))) { p.status = 'done'; p.note = 'уже на месте'; return p; }
    }

    // 🪤 Источник и цель совпали - это НЕ ошибка сама по себе, и раньше здесь стоял жёсткий
    // `process.exit(2)` в главном цикле. Он срабатывал ДО этой проверки, поэтому шлюз, который
    // сам служит источником для точки-подмены, не мог ни проверить себя, ни записаться: у
    // `artbloom` (источник точки 1.18m, `source: "artbloom"`) регион давно на месте, клонировать
    // нечего, а `apply artbloom` умирал на «источник и цель совпали». Ошибка тут только одна:
    // клонировать ЕСТЬ ЧТО, а взять неоткуда. Её и оставляем.
    if (point.source && src === dst) {
        p.status = 'bad';
        p.note = `источник и цель совпали, а регион «${targetNeedle}» у цели не на месте`;
        return p;
    }

    const ref = refFor(point, rule, src);

    // Где искать якорь. Обычно — единственное вхождение в файле. Но у точек с `within`
    // иголка заведомо не уникальна (`kkLkPids` живёт и в своём объявлении, и в пулах
    // других шлюзов), поэтому линию задаёт маркер, а не первое вхождение.
    let start;
    if (point.within) {
        const marker = subst(point.within, src);
        const hit = findWithinLine(hay, marker, ref);
        if (!hit) { p.status = 'bad'; p.note = `маркер не найден: ${marker}`; return p; }
        if (!hit.found) { p.status = 'bad'; p.note = `рядом с «${marker}» нет «${ref}»`; return p; }
        start = hit.line - 1;
    } else {
        start = lines.findIndex(l => l.includes(ref));
        if (start < 0) { p.status = 'bad'; p.note = `якорь эталона не найден: ${ref}`; return p; }

        // Второе вхождение — уже неоднозначность: вставлять «куда попало» нельзя.
        if (lines.findIndex((l, i) => i > start && l.includes(ref)) >= 0) {
            p.status = 'bad';
            p.note = `якорь эталона встречается больше одного раза: ${ref}`;
            return p;
        }
    }

    if (rule.mode === 'inline') {
        const findSrc = subst(rule.find, src);
        if (!lines[start].includes(findSrc)) {
            p.status = 'bad';
            p.note = `на якорной строке нет «${findSrc}»`;
            return p;
        }
        const addDst = subst(rule.add, dst);
        const at = lines[start].indexOf(findSrc) + findSrc.length;
        p.at = start + 1;
        p.anchor = stripCr(lines[start]);
        p.lines = [{ index: start, text: lines[start].slice(0, at) + addDst + lines[start].slice(at) }];
        p.delta = { from: findSrc, to: addDst };
        p.note = 'дописать в якорную строку';
        return p;
    }

    const span = rule.span || 'line';
    const region = extractRegion(lines, start, span);
    if (region.error) { p.status = 'bad'; p.note = region.error; return p; }
    // 🪤 Регион эталона может быть уже испорчен предыдущей вставкой (эталон и цель — один файл).
    // Копия такого региона размножает чужую поломку, поэтому это дефект, а не копирование.
    {
        const regionText = lines.slice(start, region.end + 1).join('\n');
        const cfg = loadConfig();
        const foreign = foreignMarkers(regionText, src.full, cfg);
        if (foreign.length) {
            p.status = 'bad';
            p.note = 'в регионе эталона артефакты чужого шлюза: ' + foreign.join(', ');
            return p;
        }
        // 🪤 Второй сторож по тому же региону, но про КОД, а не разметку: чужие константы,
        // функции, файлы, ключи и порты. Ловит «регион проглотил блок соседа» (nova/odyssey
        // 17.09) и «регион несёт вложенную запись соседа» (там же, keepalive-restart.ps1).
        const artifacts = codeArtifacts(regionText, src.full, cfg);
        if (artifacts.length) {
            p.status = 'bad';
            p.note = `в регионе эталона код чужого шлюза: ${artifacts.join(', ')} — граница региона не там `
                + '(частая причина: между блоками эталона и соседа нет пустой строки при span until-blank)';
            return p;
        }
    }

    // 🪤 Сторож ЗАПЕЧАТАННОСТИ региона (03.12.2026, TalosAPI). `span: "lines:N"` — счётчик,
    // который молча устаревает, когда эталон растёт: блок функций kktoken стал длиннее 520
    // строк, регион обрывался на середине `kkSaveModelMap`, копия садилась ВНУТРЬ чужого тела
    // и роняла парсинг всей страницы (`SyntaxError`), а `apply` печатал «0 дефектов».
    // Проверяем ДО записи и только для JS-подобного многострочного текста: у HTML-панели
    // скобки в атрибутах законно несбалансированы, а у одиночной строки (`line`, запись
    // реестра `kk: {...},`) границей служит сама эта строка.
    if (span !== 'line' && span !== 'braces' && /\.(js|html)$/i.test(String(p.rel || abs || ''))) {
        const regionLines = lines.slice(start, region.end + 1);
        if (looksLikeJs(regionLines.join('\n'))) {
            const why = regionEndVerdict(lines, start, region.end);
            if (why) {
                p.status = 'bad';
                p.note = `${why} (span «${span}») — обнови span: подсказка стоит не на границе блока`;
                return p;
            }
        }
    }

    // 🪤 Регион вставляется ПОСЛЕ своей последней строки, а не после якорной: иначе копия
    // влезает ВНУТРЬ копируемого объекта или функции (проверено на kktoken/CC_HEADERS:
    // SyntaxError, и на функциях — вложенные копии, грабля #19).
    p.at = region.end + 1;
    p.anchor = stripCr(lines[start]);
    p.lines = lines
        .slice(start, region.end + 1)
        .map(l => toTarget(l, pairs))
        .map(l => point.id === '2.15' ? renderSeedMetadata(l, dst) : l)
        .map(l => point.id === '1.17' && dst.onboarding?.kind === 'newapi-github'
            ? l.replace("wantMode === 'register')", "wantMode === 'register' || wantMode === 'provision')") : l)
        // Отступ новой записи берём от эталона — он уже выровнен по файлу.
        .map(l => (l === '' ? l : l));
    // Блок маппинга тиров в панели вкладки — свёрнутый `<details>` (правило владельца
    // 12.12.2026). Делается ПОСЛЕ построчных замен: трансформация многстрочная, ей нужен
    // весь регион, а не одна строка.
    if (point.id === '2.2') p.lines = sanitizeClonedPanel(p.lines, dst);
    if (point.id === '2.14') p.lines = sanitizeClonedJs(p.lines, dst);
    p.note = `${span}, строк ${region.end - start + 1}`;
    if (region.adjusted) {
        p.note = `lines:${region.adjusted.from} → ${region.adjusted.to} (счётчик устарел, граница взята по структуре)`;
    }

    // 🪤 Клон может принести код, опора которого у ЦЕЛИ выключена флагом (см. `relaxedNeedles`).
    // Проверяем ДО записи: ReferenceError по кнопке ищется глазами дороже, чем строка в отчёте.
    {
        const cloned = p.lines.join('\n');
        const broken = relaxedNeedles(spec, dst).filter(([, needle]) => needle && cloned.includes(needle));
        if (broken.length) {
            p.status = 'bad';
            p.note = `клон несёт код ослабленных у цели точек: ${broken.map(([id, n]) => `${id} («${n}»)`).join(', ')}`
                + ' — опоры нет, будет ReferenceError. Регион брать из другого источника (`source`) '
                + 'или заводить точку с обратным флагом';
            return p;
        }
    }

    // 🪤 `until-blank` — единственный регион, чья граница держится на ПУСТОЙ СТРОКЕ,
    // и копия обязана эту границу сохранить. 17.09 на nova вышло иначе: блок Nova встал
    // вплотную к блоку KKtoken (пустая строка уехала под копию), и следующий шлюз получил
    // регион из ДВУХ блоков — сухой прогон показал «строк 40» вместо 25, а клон унёс бы
    // в себе весь блок предыдущего шлюза. Поэтому копия садится ПОСЛЕ разделяющей пустой
    // строки и заканчивается своей — тогда инвариант «блок, пустая строка, блок» держится
    // сам, без ручной правки файла перед каждым следующим заведением.
    if (span === 'until-blank') {
        p.at = region.end + 2;
        p.lines = [...p.lines, ''];
        p.note += ', с пустой строкой после';
    }
    return p;
}

/**
 * Комментарии-УТВЕРЖДЕНИЯ из региона эталона. Регион копируется вместе с ними, переименование
 * меняет в тексте только имена — смысл остаётся чужим, и в новой вкладке он врёт.
 *
 * Живой случай 28.09.2026: в дашборд artbloom уехали шесть таких утверждений — «каждый
 * четвёртый ответ пустой 403 от кромки Cloudflare (замер 31.08)», «гранта НЕТ, панель платная»,
 * «каталог — ровно четыре модели, все Opus». Ни одно не ловится ни `check`, ни сторожами:
 * это утверждение о МИРЕ, а не о коде, и проверить его может только человек замером.
 *
 * Отбираем не все комментарии (в регионе панели их сотни), а те, что похожи на факт: замер,
 * дата, число, «каждый/всегда», проценты, упоминание чужой кромки или гранта.
 */
function claimComments(lines) {
    const isComment = /^\s*(\/\/|<!--|\*|#)/;
    const looksFact = /(замер|проверено|грабл|каждый|никогда|всегда|грант|панель|лимит|облач|Cloudflare|Cloudflare|403|429|5\d\d|\d{2}\.\d{2}|20\d\d-\d\d)/i;
    const out = [];
    for (const raw of lines) {
        const t = stripCr(String(raw)).trim();
        if (!isComment.test(t) || !looksFact.test(t)) continue;
        out.push(t);
    }
    return out;
}

function runApply(name, spec, config, write) {
    const dst = gwOrDie(name, config);
    const srcName = spec.source || 'kktoken';
    const src = config[srcName];
    if (!src) { console.error(`нет конфига эталона «${srcName}» в ${path.basename(CONFIG_FILE)}`); return 2; }
    if (srcName === name) { console.error('Эталон и цель — один шлюз, клонировать нечего.'); return 2; }

    // 🪤 Пустое поле конфига = незаменённое имя эталона в коде. Проверяем ДО правки:
    // после неё чинить придётся по живому файлу в 25 тысяч строк.
    const lack = REQUIRED_IN_CONFIG.filter(k => !dst[k]);
    if (lack.length) {
        console.error(`У шлюза «${name}» пустые обязательные поля: ${lack.join(', ')} — трансформа оставит чужие имена.`);
        return 2;
    }

    const pairs = tokenPairs(src, dst);
    const files = specFiles(spec);
    const inserts = spec.inserts || {};
    // 🪤 Источник бывает ПОТОЧЕЧНЫЙ. Вся вкладка клонируется с эталона (kktoken), но
    // машинерия автореги у эталона отсутствует вовсе — она есть у `aikeysapi`, и точка
    // с `"source": "aikeysapi"` берёт регион оттуда. Пара «источник → цель» при этом
    // строится своя: у ak свой префикс, свой хост и свой порт, и общие пары kktoken
    // оставили бы в скопированном коде чужие имена.
    const pairsFor = (srcCfg) => (srcCfg === src ? pairs : tokenPairs(srcCfg, dst));
    const items = spec.points.map(pt => {
        const ptSrc = pt.source ? config[pt.source] : src;
        if (!ptSrc) { console.error(`точка ${pt.id}: нет конфига источника «${pt.source}»`); process.exit(2); }
        // «Источник и цель совпали» проверяется внутри `applyPoint` и только тогда, когда регион
        // у цели действительно не на месте (см. комментарий там). Здесь этой проверки быть не
        // должно: она валила шлюз-источник ещё до того, как он успевал сказать «уже на месте».
        return applyPoint(pt, inserts[pt.id], ptSrc, dst, pairsFor(ptSrc), files, spec);
    });

    const tally = { insert: 0, done: 0, skip: 0, manual: 0, bad: 0 };
    for (const it of items) tally[it.status] += 1;

    gwHead(dst);
    // 🔴 Правило владельца 31.10: новая вкладка заводится БЕЗ параллельных дублей запроса,
    // дубли включаются потом осознанно, когда замер покажет что площадка их терпит.
    // Безопасный путь — по умолчанию: поле `hedgesTuned` ставится только старым вкладкам,
    // у которых дубли уже настроены владельцем. У нового шлюза поля нет, точка 3.13
    // активна, и apply создаёт keepalive-конфиг с maxHedges 0 — иначе код стартует с
    // дефолтом `maxHedges: 1`, и каждый молчащий запрос шлётся вторым. На платной или
    // квотируемой площадке это списание за ответ, который никто не увидел.
    if (dst.hedgesTuned) {
        console.log(`${C.dim}дубли: вкладка помечена hedgesTuned — tools/gateways.config.json её keepalive не трогает.${C.off}\n`);
    } else if (!fs.existsSync(path.join(REPO, 'routing', `keepalive-config-${dst.PORT}.json`))) {
        console.log(`${C.ok}дубли: новый шлюз — создаю routing/keepalive-config-${dst.PORT}.json с maxHedges 0 (без параллельных дублей).${C.off}\n`);
    }
    const clash = portGuard(name, dst, config);
    const badKey = keyGuard(name, dst, config);
    console.log(`${C.dim}эталон: ${srcName} · режим: ${write ? `${C.bad}ЗАПИСЬ${C.off}` : `${C.ok}сухой прогон${C.off} — файлы не тронуты`}${C.off}\n`);

    for (const it of items) {
        if (it.status === 'skip') continue;
        const mark = it.status === 'insert' ? '＋' : it.status === 'done' ? '=' : it.status === 'bad' ? '!' : '·';
        const color = it.status === 'insert' ? C.ok : it.status === 'bad' ? C.bad : C.dim;
        const lineNo = it.at ? String(it.at).padEnd(8) : ''.padEnd(8);
        console.log(`${color}${mark}${C.off} ${it.id.padEnd(6)} ${lineNo} ${it.rel}${C.dim}  ${it.title}${it.note ? ` — ${it.note}` : ''}${C.off}`);
        if (it.status === 'insert' && it.lines.length) {
            // Для inline показываем САМУ вставку, а не строку в 200 символов: в длинной
            // строке реестра добавленный фрагмент иначе не разглядеть.
            if (it.delta) {
                console.log(`${C.dim}        ↓ ${it.delta.from}${C.off}${C.ok}${it.delta.to}${C.off}`);
            } else {
                for (const l of it.lines) {
                    console.log(`${C.dim}        ↓ ${stripCr(String(l.text != null ? l.text : l)).slice(0, 130)}${C.off}`);
                }
            }
        }
        if (it.status === 'bad') console.log(`${C.warn}        ↑ ${it.note}${C.off}`);
    }

    // Комментарии клона — до ИТОГа: их надо прочитать глазами, а не искать потом по файлу.
    {
        let commentTotal = 0;
        const facts = [];
        for (const it of items) {
            if (it.status !== 'insert') continue;
            const lines = it.lines.map(l => (l && l.text != null ? String(l.text) : String(l)));
            commentTotal += lines.filter(l => /^\s*(\/\/|<!--|\*|#)/.test(stripCr(l))).length;
            for (const c of claimComments(lines)) facts.push(`${it.id}: ${c}`);
        }
        if (commentTotal) {
            console.log(`\n${C.warn}Склонировано комментариев: ${commentTotal}. Прочитать и переписать под свой шлюз.${C.off}`);
            console.log(`${C.dim}Переименование меняет в них только имена: даты, «замеры», «грант» и коды ответа остаются свойствами ЭТАЛОНА.${C.off}`);
            for (const c of facts.slice(0, 12)) console.log(`${C.dim}  ${c.slice(0, 132)}${C.off}`);
            if (facts.length > 12) console.log(`${C.dim}  … и ещё ${facts.length - 12} похожих на факт${C.off}`);
        }
    }

    console.log(
        `\nИТОГ  —  ${C.ok}${tally.insert} вставить${C.off}, ${tally.done} уже на месте, `
        + `${tally.skip} ослаблений, ${C.dim}${tally.manual} руками${C.off}, ${C.bad}${tally.bad} дефектов${C.off}`,
    );

    if (!write) {
        console.log(`${C.dim}Сухой прогон. Записать: npm-скрипт не нужен, добавь --write.${C.off}`);
        return tally.bad ? 1 : 0;
    }

    // 🪤 Дефект при записи — стоп целиком: часть вкладки в файле хуже, чем ни одной,
    // потому что «наполовину заведённый» шлюз выглядит рабочим. Порт-коллизия — тот же
    // стоп, только раньше: дублирующийся порт ломает карту спавна молча.
    if (clash || badKey) {
        console.error(`\n${C.bad}Порт занят или форма ключа не зашита — запись отменена целиком, файлы не тронуты.${C.off}`);
        return 1;
    }
    if (tally.bad) {
        console.error(`\n${C.bad}Есть дефекты (${tally.bad}) — запись отменена целиком, файлы не тронуты.${C.off}`);
        return 1;
    }

    // A repeat apply must not write anything, including an empty backup directory.
    if (!tally.insert) return 0;

    // Бэкап в отдельную папку с меткой времени: откат должен быть рукой подать.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupDir = path.join(REPO, 'routing', '.backup', `apply-${dst.full}-${stamp}`);
    fs.mkdirSync(backupDir, { recursive: true });

    const byFile = new Map();
    for (const it of items) {
        if (it.status !== 'insert') continue;
        if (it.create) continue;   // создание файлов идёт отдельным проходом ниже
        if (!byFile.has(it.rel)) byFile.set(it.rel, []);
        byFile.get(it.rel).push(it);
    }

    let written = 0;
    const pending = [];
    for (const [rel, list] of byFile) {
        const abs = path.join(REPO, rel);
        const original = fs.readFileSync(abs, 'utf8');
        fs.writeFileSync(path.join(backupDir, rel.replace(/[\\/]/g, '__')), original, 'utf8');

        let lines = original.split('\n');
        // 🪤 Снизу вверх: вставка сдвигает номера всех строк ниже, и при проходе
        // сверху вниз вторая вставка уехала бы не туда.
        const sorted = [...list].sort((a, b) => b.at - a.at);
        for (const it of sorted) {
            if (it.lines.length === 1 && it.lines[0].index != null) {
                lines[it.lines[0].index] = it.lines[0].text;              // inline
            } else {
                lines.splice(it.at, 0, ...it.lines);                      // after
            }
            written += 1;
        }
        pending.push({ rel, abs, text: lines.join('\n'), points: list.length });
    }

    // 🪤 ПРОВЕРКА ДО ЗАПИСИ (03.12.2026). Раньше файл писали сразу, а проверяли потом —
    // и «потом» видело только `.js` (`node --check`) и разметку. JS внутри
    // `proxy-dashboard.html` не проверял никто, поэтому вставка, севшая внутрь чужого тела,
    // роняла парсинг всей страницы при зелёном отчёте. Теперь сначала собираем содержимое
    // в памяти, компилируем его и только потом пишем: на дефекте не трогается ни один файл.
    {
        const bad = [];
        for (const f of pending) {
            if (f.rel.endsWith('.html')) {
                const problems = [...checkInlineScripts(f.text), ...checkHtmlStructure(f.text)];
                if (problems.length) bad.push(`${f.rel}: ${problems.slice(0, 3).join(' · ')}`);
            } else if (f.rel.endsWith('.js')) {
                // 🪤 `new vm.Script()` ≠ `node --check` (03.12.2026). Перед проверкой вставок
                // он казался дешёвой заменой `<node> --check <файл>`, но синтаксис у них
                // РАЗНЫЙ: `vm.Script` компилирует тело скрипта, поэтому законный `return`
                // на верхнем уровне CommonJS-файла (живой случай — `tools/check-hub.js`,
                // `read()` в TypeScript-подобной обёртке) даёт ложное «Illegal return
                // statement», и `apply` отказывается писать ЛЮБОМУ шлюзу целиком.
                // Проверяем так, как написано в шапке инструмента: настоящим `node --check`
                // по временному файлу — он парсит файл как CommonJS-модуль.
                const probe = path.join(os.tmpdir(), `add-gateway-check-${process.pid}-${Math.random().toString(36).slice(2)}.js`);
                try {
                    fs.writeFileSync(probe, f.text, 'utf8');
                    const r = spawnSync(process.execPath, ['--check', probe], { encoding: 'utf8' });
                    if (r.status !== 0) {
                        const msg = String(r.stderr || r.error?.message || `exit ${r.status}`).split('\n').filter(Boolean)
                            .find(l => /^[A-Za-z]*Error|Error:/.test(l)) || String(r.stderr || '').trim().split('\n')[0] || 'node --check failed';
                        bad.push(`${f.rel}: ${msg}`);
                    }
                } finally { try { fs.unlinkSync(probe); } catch {} }
            }
        }
        if (bad.length) {
            console.error(`\n${C.bad}${C.b}ВСТАВКА ЛОМАЕТ ФАЙЛ — запись отменена целиком, файлы не тронуты.${C.off}`);
            for (const b of bad) console.error(`  ${C.bad}✗${C.off} ${b}`);
            console.error(`${C.dim}Это дефект региона/якоря, а не площадки: посмотри, где кончается регион `
                + `точки (span «lines:N» устаревает, когда эталон растёт).${C.off}`);
            return 1;
        }
    }

    for (const f of pending) {
        fs.writeFileSync(f.abs, f.text, 'utf8');
        console.log(`${C.ok}записано${C.off} ${f.rel}  ${C.dim}(${f.points} точек)${C.off}`);
    }
    console.log(`${C.dim}бэкап: ${path.relative(REPO, backupDir).split(path.sep).join('/')}${C.off}`);

    // Создание файлов — своим проходом: у них нет ни строк, ни якоря, и в общей сортировке
    // по `at` они бы только мешали. Папку создаём сами: `<шлюз>/open-session.js` лежит там,
    // где до него не было ничего.
    const createdRels = [];
    for (const it of items.filter((x) => x.status === 'insert' && x.create)) {
        const abs = path.join(REPO, it.rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, it.create.text, { encoding: 'utf8', flag: it.create.exclusive ? 'wx' : 'w' });
        createdRels.push(it.rel);
        written += 1;
        console.log(`${C.ok}создано${C.off} ${it.rel}  ${C.dim}(${it.note})${C.off}`);
    }

    // Синтаксис — сразу, ДО любых советов про рестарт: SyntaxError роняет прод.
    const jsFiles = [...byFile.keys(), ...createdRels].filter(f => f.endsWith('.js'));
    let syntaxOk = true;
    for (const rel of jsFiles) {
        const r = require('child_process').spawnSync(process.execPath, ['--check', path.join(REPO, rel)], { encoding: 'utf8' });
        const ok = r.status === 0;
        if (!ok) syntaxOk = false;
        console.log(`${ok ? C.ok + 'синтаксис ок' : C.bad + 'СИНТАКСИС СЛОМАН'}${C.off} ${rel}${ok ? '' : `\n${r.stderr.slice(0, 400)}`}`);
    }

    for (const rel of [...byFile.keys()].filter(f => f.endsWith('.html'))) {
        const problems = checkHtmlStructure(fs.readFileSync(path.join(REPO, rel), 'utf8'));
        if (problems.length) {
            syntaxOk = false;
            console.log(C.bad + 'РАЗМЕТКА СЛОМАНА' + C.off + ' ' + rel + '\n  ' + problems.slice(0, 6).join('\n  '));
        } else {
            console.log(C.ok + 'разметка ок' + C.off + ' ' + rel);
        }
    }
    if (!syntaxOk) {
        console.error(`\n${C.bad}Файлы сломаны. Откат: скопируй из ${path.relative(REPO, backupDir).split(path.sep).join('/')}${C.off}`);
        return 1;
    }

    // Автопрогон check: стало хуже — сказать, а не промолчать.
    console.log('');
    const before = 0;
    runCheck(name, spec, config);

    // 🪤 28.09.2026: инструмент завёл три карты из четырёх, а четвёртую — индекс профилей
    // GitHub — не знал вовсе. Стык ловит ЧУЖОЙ чекер `check-gh-seed-hosts.js`, и он его и поймал
    // на artbloom. Гоняем здесь: дефект этой вкладки виден сразу после записи, а не через
    // неделю в модалке «неизвестный хост». Медленный `check-hub.js` (около минуты) не берём —
    // о нём напоминаем строкой.
    const guards = [
        ['check-gh-seed-hosts.js', 'индекс профилей GitHub сходится с таблицей заселения'],
        ['check-spec-tokens.js', 'токены подстановки в спеке целы'],
    ];
    for (const [file, what] of guards) {
        const abs = path.join(__dirname, file);
        if (!fs.existsSync(abs)) continue;
        const r = require('child_process').spawnSync(process.execPath, [abs], { encoding: 'utf8' });
        const bad = r.status !== 0;
        const tail = String(r.stdout || '').trim().split('\n').filter(Boolean).slice(-1)[0] || '';
        console.log(`${bad ? C.bad + 'СТОРОЖ КРАСНЫЙ' : C.ok + 'сторож ок'}${C.off} ${file} — ${what}`
            + (bad ? `\n${C.warn}   ${tail.slice(0, 200)}${C.off}` : ''));
    }
    console.log(`${C.dim}ещё прогнать руками: node tools/check-hub.js (около минуты, проверяет имена вкладок и разметку)${C.off}`);

    console.log(`\n${C.dim}вставок: ${written}. Перезапуск дашборда — задачей владельцу (рестарт рвёт его же сессию).${C.off}`);
    return 0;
}

// ── selected existing-account provision (write opt-in; no batches) ────────────
function runProvision(name, args, spec, config) {
    try {
        const gw = config[name];
        if (!gw || gw.full !== name || !validateOnboarding(gw)) throw new Error();
        let id = null, write = false;
        for (let i = 0; i < args.length; i += 1) {
            if (args[i] === '--write' && !write) { write = true; continue; }
            if (args[i] === '--id' && id === null && i + 1 < args.length) { id = args[++i]; continue; }
            throw new Error();
        }
        // Stable IDs are never trimmed, repaired, migrated or picked by email/key.
        if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error();
        if (onboardingFileState(gw).status !== 'done') throw new Error();
        const files = specFiles(spec);
        if (spec.points.some(pt => {
            const r = pt.kind === 'must-any' ? checkAny(pt, gw, files) : checkPoint(pt, gw, files);
            return r.status === 'missing';
        }) || portConflicts(gw, name, config).length) throw new Error();
        const os = require('os');
        const poolFile = gw.SESSIONSFILE == null ? path.join(REPO, 'routing', `${gw.full}-sessions.json`)
            : /^\$ROUTING\/[A-Za-z0-9_/-]+\.json$/.test(gw.SESSIONSFILE)
                ? path.join(REPO, 'routing', gw.SESSIONSFILE.slice('$ROUTING/'.length))
                : /^\$PROF\/[.A-Za-z0-9_/-]+\.json$/.test(gw.SESSIONSFILE)
                    && !gw.SESSIONSFILE.split('/').includes('..')
                    ? path.join(os.homedir(), gw.SESSIONSFILE.slice('$PROF/'.length)) : null;
        if (!poolFile) throw new Error();
        const pool = JSON.parse(fs.readFileSync(poolFile, 'utf8').replace(/^\uFEFF/, ''));
        if (!Array.isArray(pool) || pool.filter(row => row && row.id === id).length !== 1) throw new Error();
        const label = `acct_${id}`;
        const port = process.env.SWITCH_PORT || '8200';
        if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error();
        if (!write) {
            console.log(`Dry-run: provision ${name} ${label} using local HUB :${port}. No browser, network or writes; add --write.`);
            return 0;
        }
        // Do not inherit child stdout/stderr: even a vendor failure may contain keys.
        const result = require('child_process').spawnSync(process.execPath,
            [path.join(REPO, gw.FOLDER || gw.full, 'open-session.js'), label, 'provision'],
            { cwd: REPO, env: { ...process.env, SWITCH_PORT: port, NEWAPI_HUB_ORIGIN: `http://127.0.0.1:${port}` }, stdio: ['inherit', 'ignore', 'ignore'] });
        if (result.error || result.status !== 0) {
            console.error('Provision failed for the selected account; inspect its local state.');
            return 1;
        }
        console.log(`Provision completed: ${name} ${label}. Key values are never printed.`);
        return 0;
    } catch {
        console.error('Provision refused: require a valid generic tab/runtime and exactly one existing pool --id; no files written.');
        return 2;
    }
}

// ── вход ─────────────────────────────────────────────────────────────────────

function main() {
    const [cmd, arg] = process.argv.slice(2);
    const spec = JSON.parse(fs.readFileSync(SPEC_FILE, 'utf8'));
    const config = loadConfig();
    // Reject invalid explicit onboarding before headers can expose unsafe config.
    if (config[arg] && ['check', 'plan', 'apply', 'provision'].includes(cmd)) {
        try { validateOnboarding(config[arg]); }
        catch { console.error('Invalid generic onboarding configuration; no files written'); return 2; }
    }

    if (cmd === 'list' || !cmd) {
        const gates = Object.entries(config).filter(([k]) => !k.startsWith('_'));   // `_readme` — документация, не шлюз
        console.log(`${C.b}Спека:${C.off} ${spec.points.length} точек в ${Object.keys(spec.files || {}).length} файлах`);
        console.log(`${C.b}Шлюзы:${C.off} ${gates.length}`);
        for (const [k, v] of gates) {
            console.log(`  ${k.padEnd(12)} ${String(v.NAME).padEnd(12)} порт ${String(v.PORT).padEnd(6)} ${v.HOST}`);
        }
        console.log(`\n${C.dim}node tools/add-gateway.js check <шлюз>   — что уже на месте${C.off}`);
        console.log(`${C.dim}node tools/add-gateway.js plan  <шлюз>   — что и куда писать${C.off}`);
        console.log(`${C.dim}node tools/add-gateway.js provision <шлюз> --id <existing-pool-id> [--write] — selected account only; dry-run default${C.off}`);
        return 0;
    }

    if (cmd === 'check' || cmd === 'plan') {
        if (!arg) { console.error(`Укажи шлюз: ${cmd} <имя>`); return 2; }
        return cmd === 'check' ? runCheck(arg, spec, config) : runPlan(arg, spec, config);
    }

    if (cmd === 'apply') {
        if (!arg) { console.error('Укажи шлюз: apply <имя> [--write]'); return 2; }
        return runApply(arg, spec, config, process.argv.includes('--write'));
    }

    if (cmd === 'provision') return runProvision(arg, process.argv.slice(4), spec, config);

    console.error(`Неизвестная команда «${cmd}». Есть: check, plan, apply, provision, list`);
    return 2;
}

// Запуск только при прямом вызове: прогоны (`check-add-gateway.js`) импортируют
// функции отсюда, и без этой развилки импорт выполнял бы `main()` с чужим argv.
if (require.main === module) process.exit(main());

module.exports = { validateOnboarding, renderOnboardingWrapper, subst, xForm, tokenPairs, toTarget, loadConfig, specFiles, foreignMarkers, codeArtifacts, nestedEntries, checkHtmlStructure, checkInlineScripts, regionBalance, looksLikeJs, regionEndVerdict, nearestSealedEnd, extractRegion, flagsOff, relaxedNeedles, claimComments, portAudit, portConflicts, portGuard, keyGuard, collapseModelMapCard, sanitizeClonedPanel, sanitizeClonedJs, emptyModelMap };
