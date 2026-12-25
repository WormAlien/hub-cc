/*
 * keepalive-proxy.js — SSE keepalive proxy между Claude Code и Anthropic-совместимым
 * шлюзом (agentrouter.org / New API), который НЕ пересылает `event: ping` во время
 * длинных thinking-пауз, из-за чего watchdog Claude Code (~20с без байт) рвёт
 * поток и ретраит запрос до бесконечности.
 *
 * Канонический исходник: https://github.com/v1tusha/sse-keepalive-proxy (MIT).
 * Дополнение для дашборда: GET /__keepalive/api/status → 200 {"ok":true,...}.
 *
 * ФИКСЫ (2026-08-13), все под env-флагами:
 *   1. count_tokens fallback (COUNT_TOKENS_FALLBACK=1): шлюз 404-ит
 *      POST /v1/messages/count_tokens, CC читает input_tokens с тела ошибки и
 *      падает "Unable to validate model... z.usage.input_tokens", /model не
 *      переключается. Прокси отвечает сам локальной оценкой.
 *   2. Пре-коммит (PRE_COMMIT_MS): для POST /v1/messages со stream:true через
 *      cfg.preCommitMs тишины открываем SSE-ответ клиенту И держим поток
 *      keepalive'ами, ретраи идут за кулисами. Друг измерил: клиент сдаётся сам,
 *      получив 0 байт за ~18с, поэтому дефолт 10с — с запасом до дедлайна.
 *      Финальные ошибки уходят in-band как `event: error`.
 *   3. Upstream-таймаут (UPSTREAM_TIMEOUT_MS): каждая попытка ограничена по
 *      времени — устраняет висящие минутами запросы (в логах были 129с).
 *   4. Не ретраить после отмены клиентом (проверка aborted перед retry).
 *   5. NOSTREAM (2026-10-06, гейт по апстриму justwoker.icu / UPSTREAM_NOSTREAM=1): у
 *      justwoker по `stream:true` блоки приходят БЕЗ текста, а без стрима ответ
 *      нормальный. Наверх уходит `stream:false`, а SSE для Claude Code рисует
 *      jsonMessageToSse. Цена: ответ приходит одним куском через ~4-12с.
 *
 * Запуск:
 *   node keepalive-proxy.js
 *   PORT=20133 UPSTREAM=https://agentrouter.org IDLE_MS=5000 node keepalive-proxy.js
 *
 * Переключение Claude Code (~/.claude/settings.json):
 *   "ANTHROPIC_BASE_URL": "http://127.0.0.1:20133"
 * Заголовки запроса релеятся БЕЗ изменений. authorization нигде не логируется.
 */

'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { PassThrough } = require('stream');
const evStore = require('./event-store.js');

const PORT = Number(process.env.PORT || 8787);
const PAID_SINGLE_KEY = process.env.PAID_SINGLE_KEY === '1';
const UPSTREAM = process.env.UPSTREAM || 'https://agentrouter.org';
const IDLE_MS = Number(process.env.IDLE_MS || 5000);
// Файл лога ЭТОГО инстанса — всегда по порту. Это не косметика, а две разные поломки.
// 🪤 До 29.08 путь брался из `LOG_FILE`, и получалось ровно наоборот от задуманного:
//   1) кому переменную не передали — тот не писал НИКУДА. Дашборд поднимает keepalive
//      шлюзов (jw/go/tb/xp/sk/ts) с `stdio: 'ignore'` и без `LOG_FILE`, поэтому от них
//      оставалось только кольцо в памяти дашборда, которое сам же keepalive забивает
//      пингами за секунды (transparent-proxy.js § /api/logs) и которое умирает вместе с
//      рестартом — а рестарт это первое, что делают, когда шлюз залагал. То есть лога не
//      было именно там и тогда, где он нужен;
//   2) а кому передали — писали в ОДИН файл. `LOG_FILE` наследуется дочерними процессами
//      (childEnv отдаёт весь process.env), поэтому достаточно одного экспорта в оболочке,
//      из которой поднят дашборд, чтобы все инстансы слились в `keepalive-proxy.log` без
//      единой пометки, чей это шлюз. Так и вырос тот файл на 18 МБ, по которому «не
//      разбирается, какой провайдер» — замечено живьём 29.08.
// Поэтому `LOG_FILE` здесь сознательно НЕ участвует: имя считает сам процесс, который
// единственный точно знает свой порт. Явный override оставлен под отдельным именем,
// которое ничего не наследует случайно.
const IS_SELFTEST = process.argv[2] === 'selftest';
const LOCAL_HOP_SELFTEST_FILE = IS_SELFTEST
  ? path.join(require('node:os').tmpdir(), `abuse-hub-local-hop-keepalive-selftest-${process.pid}.key`)
  : '';
if (LOCAL_HOP_SELFTEST_FILE) process.env.ABUSE_HUB_LOCAL_HOP_KEY_FILE = LOCAL_HOP_SELFTEST_FILE;
const LOG_FILE = process.env.KEEPALIVE_LOG_FILE
  || (IS_SELFTEST ? '' : path.join(__dirname, `keepalive-${PORT}.log`));
// Ротация: до этого лог не крутился вообще и дорос до 18 МБ. Порог и правило те же, что
// у lifecycle.rotateLog — переименовать в `.1`, глубина истории один файл.
const LOG_MAX = Number(process.env.LOG_MAX || 5 * 1024 * 1024);
const RETRY_DELAY_MS = Number(process.env.RETRY_DELAY_MS || 1500);
// ── Быстрый 5xx — отказ канала, а не перегрузка (замер 17.09) ────────────────
// Шлюз Odyssey на мёртвой модели ответил за 0.49с телом
// `502 {"type":"error","error":{"type":"api_error","message":"error code: 502"}}`.
// Структурных полей в теле нет → isTransientBody считал это транзиентным, прокси
// отработал 6 повторов и 55 секунд, клиент сдался на `Unable to validate model:
// socket closed`. Перегрузка приходит МЕДЛЕННО (очередь, таймаут nginx), а «канала
// под эту модель нет» — мгновенно, ещё на входе. Порог и разделяет эти два случая:
// быстрее порога 5xx без структурного вердикта повтором не лечится (см. isFastFail5xx).
const RETRY_FAST_FAIL_MS = Number(process.env.RETRY_FAST_FAIL_MS || 2000);
// ── Удержание запроса при обрыве пути (2026-09-03) ───────────────────────────
// Сколько раз максимум переспросить шлюз за окно cfg.holdMs и с какими отступами.
// Потолок нужен ровно из-за плоского тарифа: kktoken игнорирует `max_tokens` и
// досчитывает брошенную генерацию до конца, выставляя полный счёт, — значит попытка,
// успевшая дойти до генерации, платная независимо от нас. Гейт по достижимости
// (probePath) убирает большинство таких попыток — в мёртвый путь мы не стреляем вовсе, —
// а потолок страхует от патологии вроде шлюза, который рвёт соединение на первом байте.
const HOLD_MAX_LAUNCHES = Number(process.env.HOLD_MAX_LAUNCHES || 6);
const HOLD_BACKOFF_MS = [2000, 4000, 8000, 10000];
const HOLD_PROBE_TIMEOUT_MS = Number(process.env.HOLD_PROBE_TIMEOUT_MS || 3000);
// Сколько раз переигрывать ПУСТОЙ поток (заголовки пришли, содержимого нет). Два —
// потому что это уже не «сеть мигнула», а поведение шлюза: третий заход в тот же
// молчащий шлюз только жжёт запрос.
const EMPTY_MAX_RETRIES = Number(process.env.EMPTY_MAX_RETRIES || 2);
const COUNT_TOKENS_FALLBACK = process.env.COUNT_TOKENS_FALLBACK !== '0';
// UPSTREAM_TIMEOUT_MS переехал в cfg (см. DEFAULT_CFG.upstreamTimeoutMs): он стал
// такой же крутилкой, как мульти-запрос и пре-коммит, и правится на живом процессе через
// POST /__config. Env-переменная с прежним именем по-прежнему работает — ею уже
// запускают процессы в bat/ps1 и в спавне дашборда.

// Активный ключ agentrouter: keepalive инжектит его в исходящие заголовки на каждый
// запрос, поэтому переключение ключа на вкладке дашборда работает на лету (без
// рестарта Claude Code). В settings.json лежит заглушка AUTH_TOKEN='dummy'.
// KEY_FILE параметризован env'ом: второй экземпляр прокси (Tabi) инжектит свой ключ.
const AR_ACTIVE_KEY_FILE = process.env.KEY_FILE
    || path.join(require('os').homedir(), '.claude', 'ar-active-key.txt');

// 🎯 Пул аккаунтов того же шлюза: если файла активации нет, ключ берём оттуда. Без этого
// маршрут через префикс падал на `401 This API key is not valid` - наверх уходил клиентский
// токен от АКТИВНОГО шлюза, и чужой шлюз его отвергал (живой замер 16.09, odyssey).
// Имя файла пула приходит env'ом от того, кто запускает прокси (spawn в transparent-proxy).
const SESSIONS_FILE = process.env.SESSIONS_FILE || '';
const activeKeyLib = require('./lib/active-key');
const { createRateBalancePolicy, errorInfo: rateBalanceErrorInfo } = require('./lib/rate-balance-policy');
const hasGenericRateBalance = process.env.RATE_BALANCE != null
    && !(process.env.CUSTOM_PROVIDER_ID === 'freegg' && process.env.FREEGG_RATE_BALANCE === '1');
let RATE_BALANCE_ENABLED = hasGenericRateBalance
    ? process.env.RATE_BALANCE === '1'
    : process.env.FREEGG_RATE_BALANCE === '1';
let RATE_BALANCE_SCOPE = String(hasGenericRateBalance
    ? (process.env.RATE_BALANCE_SCOPE || 'off')
    : (process.env.FREEGG_RATE_SCOPE || 'off')).toLowerCase();
// An older dashboard may respawn FreeGG without the new environment. Its persisted
// switch is authoritative for FreeGG only; a missing file retains exact env aliases.
// Invalid/unreadable existing config fails closed and never changes another provider.
// Pure selftests must never consult the owner's persisted preference.
if (!IS_SELFTEST && process.env.CUSTOM_PROVIDER_ID === 'freegg') {
    const freeggRateConfigFile = process.env.FREEGG_RATE_CONFIG_FILE
        || path.join(require('node:os').homedir(), '.claude', 'freegg-rate-policy.json');
    try {
        const persisted = JSON.parse(fs.readFileSync(freeggRateConfigFile, 'utf8').replace(/^\uFEFF/, ''));
        RATE_BALANCE_ENABLED = !!persisted && typeof persisted === 'object'
            && !Array.isArray(persisted) && persisted.enabled === true;
        RATE_BALANCE_SCOPE = RATE_BALANCE_ENABLED ? 'account' : 'off';
    } catch (error) {
        if (error.code !== 'ENOENT') {
            RATE_BALANCE_ENABLED = false;
            RATE_BALANCE_SCOPE = 'off';
        }
    }
}
const RATE_BALANCE_TEST_CONTROL = process.env.RATE_BALANCE_TEST_CONTROL === '1' || process.env.FREEGG_RATE_TEST_CONTROL === '1';
const rateFallbackRaw = Number(process.env.RATE_BALANCE_MAX_FALLBACKS || process.env.FREEGG_RATE_MAX_FALLBACKS || 1);
const RATE_BALANCE_MAX_FALLBACKS = Number.isFinite(rateFallbackRaw) ? Math.max(0, Math.min(1, Math.round(rateFallbackRaw))) : 1;
const rateBudgetRaw = Number(process.env.RATE_BALANCE_BUDGET_MS || process.env.FREEGG_RATE_BUDGET_MS || 120000);
const RATE_BALANCE_BUDGET_MS = Number.isFinite(rateBudgetRaw) ? Math.max(1000, rateBudgetRaw) : 120000;
const rateBalance = createRateBalancePolicy({
    enabled: RATE_BALANCE_ENABLED && !!process.env.CUSTOM_PROVIDER_ID,
    scope: RATE_BALANCE_SCOPE,
    sessionsFile: SESSIONS_FILE,
    defaultCooldownMs: Number(process.env.RATE_BALANCE_COOLDOWN_MS || process.env.FREEGG_RATE_COOLDOWN_MS || 60000),
    jitterMs: Number(process.env.RATE_BALANCE_JITTER_MS || process.env.FREEGG_RATE_JITTER_MS || 1000),
});

let poolKeyLogged = '';                       // чтобы «взял из пула» не сыпалось в лог каждый запрос
// Свободный ключ того же пула для ОДНОГО субагентского запроса. Активный файл не трогаем.
// Предпочитаем наибольший остаток, исключаем уже опробованные и мёртвые.
function spareKeyFromRows(rows, current, tried, opts = {}) {
    const avoidGroup = opts.notGroup ? String(opts.notGroup) : '';
    const avoidGroups = opts.notGroups instanceof Set ? opts.notGroups
        : Array.isArray(opts.notGroups) ? new Set(opts.notGroups.map(String)) : null;
    const onlyGroup = opts.onlyGroup ? String(opts.onlyGroup) : '';
    const onlyGroups = opts.onlyGroups instanceof Set ? opts.onlyGroups
        : Array.isArray(opts.onlyGroups) ? new Set(opts.onlyGroups.map(String)) : null;
    const filtered = (rows || []).filter(x => x && x.api_key && String(x.api_key).trim() && x.status !== 'dead'
        // Группа аккаунта в пуле появляется из /api/user/self (см. дашборд).
        // Неизвестная группа не исключается при avoid, но при onlyGroups отбираем явно подходящие.
        && !(avoidGroup && x.group === avoidGroup)
        && !(avoidGroups && x.group && avoidGroups.has(String(x.group)))
        && !(onlyGroup && x.group !== onlyGroup)
        && !(onlyGroups && onlyGroups.size && !onlyGroups.has(String(x.group || ''))));
    const keys = [...new Set(filtered.map(x => String(x.api_key).trim()))]
        .filter(k => k !== current && !(tried && tried.has(k)));
    if (!keys.length) return '';
    const bal = k => {
        const row = filtered.find(x => String(x.api_key).trim() === k);
        const n = Number(row && row.balance);
        return Number.isFinite(n) ? n : 0;
    };
    return keys.sort((a, b) => bal(b) - bal(a))[0];
}
function spareKeyFor(current, tried, opts = {}) {
    if (!SESSIONS_FILE) return '';
    return spareKeyFromRows(activeKeyLib.poolAccounts(SESSIONS_FILE), current, tried, opts);
}

// ── Групповая политика AgentRouter: DeepSeek → default, Gemini/Astra → core ──
// 18.12.2026: группа `default` видит только deepseek-v4.1-flash (замер: core —
// deepseek/gemini-4-carbon/gemini-4-neon, default — deepseek). 24.12.2026: astra
// (gpt-6.3-astra) по /api/pricing тоже только в core/core1/neon/svip/test и в
// default отвечает `503 无可用渠道`. Тумблер на вкладке (по умолчанию ВЫКЛ: у части
// пользователей core-аккаунтов нет вовсе, и без фолбэка DeepSeek у них не работал бы).
// Включённый: модель, доступная на default, уходит с default-ключа (баланс core
// остаётся под Gemini и Astra); Gemini и Astra — с core.
const AR_GROUP_POLICY_FILE = process.env.AR_GROUP_POLICY_FILE
    || path.join(__dirname, 'runtime', 'ar-group-policy.json');
const arGroupPolicyCache = { mtime: -1, data: null };
function arGroupPolicy() {
    // Без пула (SESSIONS_FILE) группе взяться неоткуда: не читаем даже файл — иначе
    // изолированные прогоны keepalive видят лишнее обращение к состоянию владельца.
    if (IS_SELFTEST || !SESSIONS_FILE) return { enabled: false };
    try {
        const st = fs.statSync(AR_GROUP_POLICY_FILE);
        if (arGroupPolicyCache.data && arGroupPolicyCache.mtime === st.mtimeMs) return arGroupPolicyCache.data;
        const j = JSON.parse(fs.readFileSync(AR_GROUP_POLICY_FILE, 'utf8').replace(/^﻿/, '')) || {};
        arGroupPolicyCache.mtime = st.mtimeMs;
        arGroupPolicyCache.data = { enabled: j.enabled === true };
        return arGroupPolicyCache.data;
    } catch { return { enabled: false }; }
}
// Каталог моделей по группам пула AgentRouter (кэш 5 минут на группу).
// Замер 25.12.2026: `core` отдаёт deepseek/gemini, а `gpt-6.3-astra` есть только в `core1`
// (позже апстрим может добавить её и на `core`, и на другие группы). Поэтому вместо жёсткого
// списка групп кешируем `/v1/models` по одному живому ключу на каждую группу из пула и
// выбираем аккаунт из тех групп, где модель реально есть в каталоге.
const AR_GROUP_CATALOG_TTL_MS = 300_000;
const arGroupModels = new Map(); // group -> { ids: Set<string>, at: number, fetching: boolean }
function arGroupsForModelFromCache(model, groupMap = arGroupModels) {
    const bare = String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
    if (!bare) return null;
    const allowed = new Set();
    let anyLoaded = false;
    for (const [group, entry] of groupMap.entries()) {
        if (!entry || !entry.ids) continue;
        anyLoaded = true;
        if (entry.ids.has(bare)) allowed.add(group);
    }
    return anyLoaded ? allowed : null;
}
function refreshArGroupCatalog(group, key) {
    if (!group || !key || IS_SELFTEST) return;
    let entry = arGroupModels.get(group);
    if (!entry) { entry = { ids: null, at: 0, fetching: false }; arGroupModels.set(group, entry); }
    if (entry.fetching) return;
    entry.fetching = true;
    try {
        const req = upRequester({
            hostname: upstream.hostname,
            port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
            method: 'GET',
            path: `${upBase}/v1/models`,
            headers: Object.assign({ accept: 'application/json', 'accept-encoding': 'identity',
                authorization: `Bearer ${key}`, 'x-api-key': key }, CC_FALLBACK_HEADERS),
            timeout: 10000,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                try {
                    const doc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const list = Array.isArray(doc.data) ? doc.data : [];
                    const ids = list.map((x) => String((x && (x.id || x.name)) || x || '')).filter(Boolean);
                    if (ids.length) { entry.ids = new Set(ids); entry.at = Date.now(); }
                } catch (e) { /* каталог группы недоступен — остаётся прежний кэш */ }
                entry.fetching = false;
            });
            res.on('error', () => { entry.fetching = false; });
        });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', () => { entry.fetching = false; });
        req.end();
    } catch (e) { entry.fetching = false; }
}
function isAgentRouterInstance() {
    return AGENTROUTER_UPSTREAM || /^(?:ar|agentrouter)$/i.test(String(process.env.ROTATE_PROVIDER || ''));
}
function ensureArGroupCatalogs(force = false) {
    if (!isAgentRouterInstance() || !SESSIONS_FILE || IS_SELFTEST) return;
    let rows = [];
    try { rows = activeKeyLib.poolAccounts(SESSIONS_FILE) || []; } catch { return; }
    const perGroup = new Map();
    for (const x of rows) {
        if (!x || !x.api_key || !String(x.api_key).trim() || x.status === 'dead') continue;
        const g = x.group ? String(x.group) : '';
        if (!g || perGroup.has(g)) continue;
        perGroup.set(g, String(x.api_key).trim());
    }
    const now = Date.now();
    for (const [g, key] of perGroup.entries()) {
        const entry = arGroupModels.get(g);
        if (force || !entry || !entry.ids || now - entry.at > AR_GROUP_CATALOG_TTL_MS) {
            refreshArGroupCatalog(g, key);
        }
    }
}
function arDefaultGroupHas(model, groupMap = arGroupModels) {
    const bare = String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
    if (!bare) return false;
    if (groupMap === arGroupModels) ensureArGroupCatalogs(false);
    const entry = groupMap.get('default');
    if (entry && entry.ids) return entry.ids.has(bare);
    if (needsCoreGroup(bare)) return false;
    return /^deepseek/i.test(bare);
}
// Куда брать ключ для ЛЮБОЙ модели AgentRouter при старте и повторах:
// - определяем группы динамически по живому `/v1/models` каждой группы пула (TTL 5 мин);
// - если включена групповая политика и модель есть в `default` — предпочитаем `default`
//   (включая случай, когда шлюз откроет Astra/Gemini на default);
// - иначе берём любые группы из кэша, где модель реально есть (сейчас `core1`, завтра
//   `core` + `core1` + `default` или новая группа — без хардкода);
// - пока кэш не прогрет — безопасный фолбэк: для gemini/astra вне default, для default-политики default.
function spareKeyOptsFor(model, opts = {}) {
    const bare = String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
    const groupMap = opts.groupMap || arGroupModels;
    const isAr = opts.isAr !== undefined ? opts.isAr : isAgentRouterInstance();
    const policyOn = opts.policyEnabled !== undefined ? opts.policyEnabled : (isAr && arGroupPolicy().enabled);
    if (!bare) return {};
    const allowed = arGroupsForModelFromCache(bare, groupMap);
    if (allowed && allowed.size) {
        if (policyOn && allowed.has('default')) return { onlyGroup: 'default' };
        return { onlyGroups: allowed };
    }
    if (needsCoreGroup(bare)) return { notGroup: 'default' };
    if (policyOn && arDefaultGroupHas(bare, groupMap)) return { onlyGroup: 'default' };
    return {};
}
function arModelMissingInGroup(model, group, groupMap = arGroupModels) {
    const bare = String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
    if (!bare || !group) return false;
    const entry = groupMap.get(String(group));
    if (entry && entry.ids) return !entry.ids.has(bare);
    return needsCoreGroup(bare) && String(group) === 'default';
}

// 🔀 Раскидка основных запросов по живым ключам пула (KEY_SPREAD=1, включается env'ом
// только для ThreeRouter). Лимит конкурентности у апстрима ДЕЙСТВУЕТ НА АККАУНТ, поэтому
// весь трафик через один активный ключ упирался в 429 Concurrency limit, а соседние
// ключи пула молчали (утро 29.10: медиана первого байта 31с против 2-3с прямым запросом,
// 16x 429 за час; свежерегнутые ключи выжигались ротацией за десятки минут). Круговой
// обход по живым ключам, упорядоченным по остатку (жирный идёт первым); ретраи с
// keyOverride не трогаем - там ключ уже выбран, а spareKeyFor обходит triedKeys сам.
const KEY_SPREAD = process.env.KEY_SPREAD === '1';
let spreadIdx = 0;
let spreadLogged = '';
function spreadKey(tried) {
    if (!KEY_SPREAD || !SESSIONS_FILE) return '';
    const rows = activeKeyLib.poolAccounts(SESSIONS_FILE)
        .filter(x => x && x.api_key && String(x.api_key).trim() && x.status !== 'dead');
    const keys = [...new Set(rows.map(x => String(x.api_key).trim()))]
        .filter(k => !(tried && tried.has(k)));
    if (keys.length <= 1) return '';
    const bal = k => {
        const row = rows.find(x => String(x.api_key).trim() === k);
        const n = Number(row && row.balance);
        return Number.isFinite(n) ? n : 0;
    };
    keys.sort((a, b) => bal(b) - bal(a));
    const k = keys[spreadIdx % keys.length];
    spreadIdx += 1;
    if (spreadLogged !== k) {
        spreadLogged = k;
        log(`KEY_SPREAD: запрос уходит на ключ пула ***${k.slice(-6)} (живых в пуле ${keys.length})`);
    }
    return k;
}

// 🔒 ЛИПКИЙ СПРЕД (KEY_STICKY_SPREAD=1, только там где лимит привязан к ключу, а кэш
// важен): новый диалог закрепляется за менее занятым живым ключом пула и ВЕСЬ идёт туда,
// чтобы `prompt_cache_key` и прогретый префикс не размазывались по разным ключам.
// Круговой KEY_SPREAD (выше) для этого не годится: он крутит ключи на каждый запрос и
// рушит процент попаданий в кэш. При 429 закреплённый ключ снимается и диалог
// переезжает на другой (см. ветку exact-ретрая).
const KEY_STICKY_SPREAD = process.env.KEY_STICKY_SPREAD === '1' || process.env.CUSTOM_PROVIDER_ID === 'xingchi';
const STICKY_TTL_MS = 6 * 60 * 60 * 1000;
const STICKY_MAX = 512;
const stickySessions = new Map();   // отпечаток диалога → { key, at }
function stickyFingerprint(req, bodyBuf) {
    const h = (req && req.headers) || {};
    const sid = String(h['x-session-id'] || '').trim();
    if (sid) return 'sid:' + crypto.createHash('sha1').update(sid).digest('hex').slice(0, 20);
    let j = null;
    try { j = JSON.parse(bodyBuf.toString('utf8')); } catch { return ''; }
    if (!j || typeof j !== 'object') return '';
    const meta = j.metadata;
    const raw = meta && (meta.session_id || meta.sessionId || meta.user_id);
    if (raw) {
        let s = String(raw);
        try { const p = JSON.parse(s); s = String(p.session_id || p.sessionId || s); } catch { /* не JSON — как есть */ }
        if (s.trim()) return 'meta:' + crypto.createHash('sha1').update(s.trim()).digest('hex').slice(0, 20);
    }
    const sys = typeof j.system === 'string' ? j.system.slice(0, 2000) : JSON.stringify(j.system || '').slice(0, 2000);
    const msgs = Array.isArray(j.messages) ? j.messages : [];
    const firstUser = msgs.find(m => m && m.role === 'user');
    const head = JSON.stringify((firstUser && firstUser.content) || '').slice(0, 500);
    if (!sys && !head) return '';
    return 'h:' + crypto.createHash('sha1').update(sys + '|' + head).digest('hex').slice(0, 20);
}
function stickyKeyFor(fp) {
    if (!KEY_STICKY_SPREAD || !SESSIONS_FILE || !fp) return '';
    const rows = activeKeyLib.poolAccounts(SESSIONS_FILE)
        .filter(x => x && x.api_key && String(x.api_key).trim() && x.status !== 'dead');
    const keys = [...new Set(rows.map(x => String(x.api_key).trim()))];
    if (keys.length <= 1) return '';
    const now = Date.now();
    const hit = stickySessions.get(fp);
    if (hit && now - hit.at <= STICKY_TTL_MS && keys.includes(hit.key)) {
        hit.at = now;
        return hit.key;
    }
    if (hit) stickySessions.delete(fp);
    // Новый диалог — ключ с наименьшим числом закреплённых диалогов, при равенстве жирнее.
    const counts = new Map(keys.map(k => [k, 0]));
    for (const v of stickySessions.values()) {
        if (now - v.at <= STICKY_TTL_MS && counts.has(v.key)) counts.set(v.key, counts.get(v.key) + 1);
    }
    const bal = k => {
        const row = rows.find(x => String(x.api_key).trim() === k);
        const n = Number(row && row.balance);
        return Number.isFinite(n) ? n : 0;
    };
    const pick = keys.slice().sort((a, b) => counts.get(a) - counts.get(b) || bal(b) - bal(a))[0];
    if (!pick) return '';
    stickySessions.set(fp, { key: pick, at: now });
    while (stickySessions.size > STICKY_MAX) stickySessions.delete(stickySessions.keys().next().value);
    log(`STICKY_SPREAD: новый диалог → ключ пула ***${pick.slice(-6)} (живых ${keys.length})`);
    return pick;
}
function stickyReassign(fp, key) {
    if (!KEY_STICKY_SPREAD || !fp || !key) return;
    stickySessions.set(fp, { key, at: Date.now() });
    while (stickySessions.size > STICKY_MAX) stickySessions.delete(stickySessions.keys().next().value);
}

// Группа аккаунта по его ключу — из пула (`group` пишет дашборд из /api/user/self).
// Нужна, чтобы ДО запроса понять, видит ли ключ модель: Gemini у группы `default`
// отсутствует вовсе (замер 05.12.2026). Нет записи или поля — пустая строка, то есть
// «неизвестно»: такой ключ фильтры не отбрасывают.
function poolGroupOf(key) {
    if (!SESSIONS_FILE || !key) return '';
    try {
        const rows = activeKeyLib.poolAccounts(SESSIONS_FILE);
        const row = rows.find(x => x && String(x.api_key || '').trim() === key);
        return row && row.group ? String(row.group) : '';
    } catch { return ''; }
}

function activeKeyNow() {
    const r = activeKeyLib.resolveKey({ keyFile: AR_ACTIVE_KEY_FILE, sessionsFile: SESSIONS_FILE });
    if (r.source === 'pool' && poolKeyLogged !== r.key) {
        poolKeyLogged = r.key;
        logLine(`ключ активации не задан - беру из пула аккаунтов ***${r.key.slice(-6)}`);
    }
    return r.key;
}

// Ремап claude-haiku* (CC шлёт для быстрых подзадач) на gpt-модель через локальный
// agentrouter-proxy :20132 (у agentrouter gpt через /v1/messages сломан — нужен
// Anthropic→OpenAI конвертер; эмулируем gpt-прокси, не меняя claude-путь).
// Приоритет маппинга: routing/ar-modelmap.json (правится на вкладке AgentRouter,
// перечитывается по mtime) → env HAIKU_TO_MODEL.
const HAIKU_REMAP = process.env.HAIKU_REMAP !== '0';
const HAIKU_TO_MODEL = process.env.HAIKU_TO_MODEL || 'gpt-5.6-sol';
const HAIKU_GPT_PROXY = process.env.HAIKU_GPT_PROXY || 'http://127.0.0.1:20132';
// Файл маппинга claude-тиров параметризован env'ом: второй экземпляр прокси (Tabi)
// читает свой tabi-modelmap.json; первый (AgentRouter) — как раньше, ar-modelmap.json.
const AR_MODELMAP_FILE = process.env.MODELMAP_FILE
    || path.join(__dirname, 'ar-modelmap.json');
// Карта ПРЕФИКСНОГО пути: её правит вкладка «Маршруты», а обычную — вкладка шлюза.
// До 12.09 файл был один на оба смысла, поэтому правка на одной вкладке молча меняла
// поведение другой (владелец: «маршруты работают нелогично»).
const AR_ROUTES_MODELMAP_FILE = AR_MODELMAP_FILE.replace(/-modelmap\.json$/, '-routes-modelmap.json');

// Заголовки, по которым WAF agentrouter узнаёт Claude Code. Ставим только те,
// которых нет в запросе клиента (см. makeUpstream). Копия CC_HEADERS из
// agentrouter-proxy.js — при обновлении версии CLI менять в обоих местах.
const CC_FALLBACK_HEADERS = {
    'user-agent': 'claude-cli/2.1.158 (external, sdk-cli)',
    'anthropic-version': '2023-06-01',
    'x-app': 'cli',
};

// 🪤 Кеш на КАЖДЫЙ файл, а не один слот: карт теперь две (обычная и routes), и на
// чередующихся запросах одиночный слот промахивался бы всегда, то есть читал бы диск
// на каждый запрос. Та же правка, что во front-door (`mapCache`, frontdoor-proxy.js:261).
const modelMapCache = new Map();          // путь → { data, mtime }
const EMPTY_TIERS = { default: '', opus: '', sonnet: '', haiku: '', gpt: '' };
// ── Legacy quota memory for providers still using pool fallback ────────────
// AgentRouter is unconditionally excluded by provider policy, not by model name,
// AUTOROTATE, or a mutable config knob. Other providers retain model → time memory
// and preemptive fallback (poolFallbackFor / tierTargetFor).
// 🪤 Почему именно ПАМЯТЬ, а не «один раз реактивно отреагировали»: тир-карту на диске
// переписывает дашборд, а он может быть и не поднят. Память — страховка на этот случай.
// 🔁 И почему память СБРАСЫВАЕТСЯ сменой mtime карты (см. readModelMap): как только
// владелец переключил карту руками или дашборд вернул её из бэкапа после наливки, память
// не должна спорить с тем, что лежит на диске. TTL cfg.poolDeadMs — вторая страховка,
// на случай, когда ни карту записать, ни сбросить память было некому.
const poolDead = new Map();               // модель → ts последнего 402 по ней
// 🪤 Ключ памяти НОРМАЛИЗУЕМ, снимая клиентский суффикс окна (`[1m]`/`[200k]`).
// Без этого память не срабатывала бы на самом частом пути: в тир-карте лежит голое
// `claude-opus-5`, а на провод уходит `claude-opus-5[1m]` (upstreamModelFor переносит
// суффикс на claude-цель, а CC его присылает). Помечали бы `…[1m]`, а `tierTargetFor`
// спрашивал бы про голое имя — промах, и следующий запрос снова шёл бы в сухой пул.
// Модель-то одна: `[1m]` — вариант окна той же модели, а не другой пул.
function poolDeadKey(id) {
  return String(id || '').replace(/\s*\[[^\]]*\]\s*$/, '');
}
function markPoolDead(id) {
  if (AGENTROUTER_QUOTA_RETIRED) return;
  const key = poolDeadKey(id);
  if (key) poolDead.set(key, Date.now());
}
function poolDeadActive(id) {
  if (AGENTROUTER_QUOTA_RETIRED) return false;
  if (!(cfg.poolDeadMs > 0)) return false;   // 0 = не помнить вовсе
  const key = poolDeadKey(id);
  const ts = poolDead.get(key);
  if (!ts) return false;
  if (Date.now() - ts > cfg.poolDeadMs) { poolDead.delete(key); return false; }
  return true;
}
function readModelMap(routes) {
    const file = routes ? AR_ROUTES_MODELMAP_FILE : AR_MODELMAP_FILE;
    try {
        const st = fs.statSync(file);
        const hit = modelMapCache.get(file);
        if (hit && st.mtimeMs === hit.mtime) return hit.data;
        const raw = fs.readFileSync(file, 'utf8');
        const doc = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw) || {};
        const data = { ...EMPTY_TIERS, ...doc };
        modelMapCache.set(file, { data, mtime: st.mtimeMs });
        // Карта изменилась на диске — значит её правил человек или восстановил дашборд.
        // Наша память о мёртвой модели в этот момент устарела: снимаем её целиком, чтобы
        // она не спорила с картой и не подменяла цель, которую владелец только что вернул.
        poolDead.clear();
        return data;
    } catch { return { ...EMPTY_TIERS }; }
}

// Маппинг claude-тира → целевая модель (как в agentrouter-proxy.js).
const TIER_RE = [{ tier: 'opus', re: /(^|[-_.\/])?opus([-\/]|$)/i }, { tier: 'sonnet', re: /(^|[-_.\/])?sonnet([-\/]|$)/i }, { tier: 'haiku', re: /(^|[-_.\/])?haiku([-\/]|$)/i }];
function tierTargetFor(model, routes) {
    const mm = readModelMap(routes);
    // Клиент присылает метку окна (`claude-sonnet-5[1m]`), а карта тиров и каталог шлюза
    // живут ГОЛЫМИ именами. Сравнивать их с суффиксом значит считать живую модель
    // отсутствующей: 12.11 замена `claude-opus-4-8 → claude-opus-5` уезжала на провод
    // как `claude-opus-5[1m]`, каталог её не узнавал, и запрос сабагента падал 503.
    // Суффикс на цель переносит `upstreamModelFor` — уже после выбора.
    const bareModel = String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '');
    for (const { tier, re } of TIER_RE) {
        if (mm[tier] && re.test(bareModel)) {
            const target = mm[tier];
            // ── Пул наливки пуст: уходим в беспуловую модель ДО всего остального ──
            // Проверка стоит первой намеренно. Если модель уже помечена мёртвой
            // (402 «пул исчерпан»), то availableTarget искал бы замену внутри того же
            // пулового семейства — то есть вёл бы в другой пул, который сух ровно так же.
            // Здесь же мы уходим из пула целиком, и последующие запросы в мёртвую модель
            // не ходят вовсе: не жгут 0.4-1с на 402 и не дёргают дашборд повторно.
            const pf = poolFallbackFor(target);
            if (pf) return { tier, target: pf, from: target, substituted: true };
            // Карта — пожелание, каталог шлюза — факт. Если цели у шлюза нет, берём
            // живую замену: иначе запрос гарантированно умрёт на 503 model_not_found
            // (03.09: justwoker убрал claude-opus-4-8, и 255 запросов сабагентов легли).
            const alt = availableTarget(tier, target, bareModel, mm);
            if (alt) return { tier, target: alt, from: target, substituted: true };
            return { tier, target };
        }
    }
    return null;
}
function isGptLike(model) {
    return /gpt|o[0-9]|davinci|chatgpt/i.test(String(model || ''));
}
// Новый Gemini у AgentRouter живёт ТОЛЬКО на OpenAI chat-пути. Замер 05.12.2026, один
// ключ, одна секунда: `/v1/chat/completions` → 200 «OK», `/v1/messages` и `/v1/responses`
// → `503 当前分组 core 下对于模型 gemini-4-carbon 无可用渠道`. Поэтому gemini идёт тем же
// конвертером :20132, что и gpt: конвертер сам решает chat vs responses.
function isGeminiModel(model) {
    return /^gemini/i.test(String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim());
}
// Astra (gpt-6.3-astra) по /api/pricing живёт в тех же группах, что и Gemini
// (`core`, `core1`, `neon`, `svip`, `test`), а в `default` её нет вовсе:
// `503 当前分组 default 下对于模型 gpt-6.3-astra 无可用渠道`. Значит для неё
// действуют те же групповые правила, что и для Gemini: ключ вне `default`.
function isAstraModel(model) {
    return /astra/i.test(String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim());
}
// Модели, которых нет в группе `default`: им нужен ключ аккаунта другой группы.
function needsCoreGroup(model) {
    return isGeminiModel(model) || isAstraModel(model);
}
// Кому нужен OpenAI-конвертер :20132 вместо нативного /v1/messages.
function usesChatConverter(model) {
    return isGptLike(model) || isGeminiModel(model);
}

// Граница клиентского имени и model id на проводе. Claude Code использует `[1m]`
// как локальную метку окна и поэтому источник приходит с суффиксом. В GPT-цели
// его не переносим: большинство шлюзов, включая JustWoker, публикуют и принимают
// только голый id. Для claude-цели сохраняем окно источника, предварительно снимая
// возможный старый суффикс цели.
// 🪤 11.09, живой бой: `[1m]` нельзя переносить и на ПРОЧИЕ цели. AgentRouter
// отвергал прямые `glm-5.3[1m]` как неизвестную модель («Upstream rejected the
// request as invalid», 500), при этом голый `glm-5.3` по тем же картам работал.
// Перенос оставлен только для целей, начинающихся с `claude`: у них `[1m]` —
// настоящий вариант модели (1M-окно), а не клиентская метка.
function upstreamModelFor(target, sourceModel) {
    const bareTarget = String(target || '').replace(/\s*\[[^\]]*\]\s*$/, '');
    if (isGptLike(bareTarget) || isGeminiModel(bareTarget)) return bareTarget;
    const ctxSuffix = /^claude[-_]/i.test(bareTarget) && /\[1m\]$/.test(String(sourceModel || '')) ? '[1m]' : '';
    return bareTarget + ctxSuffix;
}
// Поля Claude API, которые НЕ-claude каналы шлюзов не понимают и отвергают весь
// запрос (11.09, AgentRouter + glm-5.3: 400/500 «Upstream rejected the request
// as invalid» стабильно на каждом запросе с ними, без них — 200). Возвращает
// новое тело или null, если срезать нечего / тело не-JSON.
const CLAUDE_ONLY_FIELDS = ['context_management', 'output_config'];
function stripClaudeOnlyFields(body) {
    try {
        const j = JSON.parse(body.toString('utf8') || '{}');
        if (!CLAUDE_ONLY_FIELDS.some(k => k in j)) return null;
        for (const k of CLAUDE_ONLY_FIELDS) delete j[k];
        return Buffer.from(JSON.stringify(j), 'utf8');
    } catch (e) { return null; }
}
// ── mid-conversation system в messages[] (12.12.2026) ────────────────────────
// 🔴 Живой случай: владелец переключил Claude Code на Malibu и получил
//   `400 messages[1].role must be user or assistant`.
// Причина — новая beta самого клиента. Claude Code 2.1.270 (проверено по снимку
// заголовков `runtime/faildump/reqhdr-*.json`) шлёт в `anthropic-beta` набор
// `mid-conversation-system-2026-04-07` и `mid-conversation-tool-changes-2026-07-01`,
// и по этому контракту инструкции посреди диалога живут ВНУТРИ `messages[]`
// элементами `{role:"system"}`. Настоящий Anthropic это принимает, сторонние шлюзы
// (Malibu — замер: `messages[1].role must be user or assistant`, `unsupported_content_shape`)
// — нет, и сессия умирает на каждом ходу, потому что история едет с собой.
//
// Лечение: для НЕ-claude цели вынимаем такие элементы из `messages[]` и приклеиваем
// их текст в конец top-level `system`. Семантика mid-conversation чуть теряется
// (инструкция начинает действовать с начала, а не с середины), зато запрос живёт.
// Обратная сторона важнее: альтернативой был полный отказ канала.
//
// 🪤 Порядок и роли. Вынутый элемент НЕЛЬЗЯ оставлять дыркой: `messages[]` обязан
// остаться строгим чередованием user/assistant, иначе следующий же шлюз ругнётся на
// «два user подряд». Поэтому соседние однотипные ходы после вынимания склеиваем.
// Пустой `messages[]` не отдаём — такой запрос бессмысленен для любой модели.
function hoistMidConversationSystem(body) {
    let j;
    try { j = JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return null; }
    if (!Array.isArray(j.messages) || !j.messages.length) return null;
    if (!j.messages.some(m => m && m.role === 'system')) return null;

    const sysText = c => (typeof c === 'string' ? c
        : Array.isArray(c) ? c.map(b => (b && b.text) || '').join('\n') : '').trim();
    const lifted = [];
    const kept = [];
    for (const m of j.messages) {
        if (m && m.role === 'system') { const t = sysText(m.content); if (t) lifted.push(t); continue; }
        // Склейка однотипных соседей: «два user подряд» отвергают и New-API-шлюзы.
        const prev = kept[kept.length - 1];
        if (prev && m && prev.role === m.role && m.role === 'user') {
            const a = typeof prev.content === 'string' ? [{ type: 'text', text: prev.content }] : prev.content;
            const b = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
            prev.content = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])];
            continue;
        }
        kept.push(m);
    }
    if (!lifted.length) return null;
    if (!kept.length) return null;

    const joined = lifted.join('\n\n');
    if (typeof j.system === 'string') j.system = j.system.trim() ? `${j.system}\n\n${joined}` : joined;
    else if (Array.isArray(j.system)) j.system = [...j.system, { type: 'text', text: joined }];
    else j.system = joined;
    j.messages = kept;
    return { body: Buffer.from(JSON.stringify(j), 'utf8'), lifted: lifted.length };
}
// ── Длинная история на нативном /v1/messages: потолки вендора ─────────────────
// 19.12.2026: OpenCode на deepseek-v4.1-flash, сессия 2822 сообщения / 17.3 МБ,
// через exact-режим уходит нативно в agentrouter.org/v1/messages — вендор отвечает
// `500 Upstream rejected the request as invalid`. Бисект живых дампов показал ДВА
// потолка, оба дают этот 500:
//   • БАЙТЫ тела ~6 МБ: 5 994 533 Б → 200, 5 994 583 Б → 500 при том же составе;
//   • ТОКЕНЫ окна 1 048 576: tiktoken-оценка проходящего среза 1 043 364, падающего
//     1 047 997 (+картинки ~1300 каждая) → 500. Тело меньше 6 МБ, но 1.2М токенов
//     тоже падает — значит лимит не один.
// У gemini эту роль делает trimGeminiHistory в конвертере :20132, но deepseek
// exact идёт мимо конвертера (passthrough /v1/messages).
// Режем СТАРЫЕ ходы с начала, свежий хвост и top-level system остаются; первый
// оставленный ход — настоящий пользовательский, сироты tool_result выкидываются.
const NATIVE_BODY_MAX_BYTES = Number(process.env.NATIVE_BODY_MAX_BYTES || 5_500_000);
const NATIVE_TOKEN_MAX = Number(process.env.NATIVE_TOKEN_MAX || 980_000);
// Оценка токенов без tiktoken (его в node нет): калибровка по tiktoken o200k_base
// на живых дампах — отношение реальных токенов к оценке 1.047-1.056, берём 1.06
// сверху. Кириллица дешевле латиницы по символам (2.2 против 3.6), картинка ~1300.
const IMAGE_TOKENS = 1300;
function estTextTokens(text) {
    let cyr = 0;
    for (let i = 0; i < text.length; i += 1) {
        const c = text.charCodeAt(i);
        if ((c >= 0x410 && c <= 0x44f) || c === 0x401 || c === 0x451) cyr += 1;
    }
    return Math.ceil((cyr / 2.2 + (text.length - cyr) / 3.6) * 1.06);
}
// Токены и байты одного сообщения. Base64 картинок в оценку НЕ идёт (иначе 2МБ
// картинки дали бы полмиллиона «токенов»); вместо него IMAGE_TOKENS на картинку.
function nativeMessageCost(m) {
    let images = 0;
    const strip = (v) => {
        if (Array.isArray(v)) return v.map(strip);
        if (v && typeof v === 'object') {
            if (v.type === 'image') { images += 1; return { type: 'image' }; }
            const out = {};
            for (const k of Object.keys(v)) out[k] = strip(v[k]);
            return out;
        }
        return v;
    };
    const clean = strip(m);
    return {
        bytes: Buffer.byteLength(JSON.stringify(m), 'utf8') + 1,
        tokens: estTextTokens(JSON.stringify(clean)) + images * IMAGE_TOKENS + 4,
    };
}
function trimNativeHistory(body, limits = {}) {
    const maxBytes = limits.maxBytes || NATIVE_BODY_MAX_BYTES;
    const maxTokens = limits.maxTokens || NATIVE_TOKEN_MAX;
    let j;
    try { j = JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return null; }
    if (!Array.isArray(j.messages) || j.messages.length < 2) return null;
    // Обвязка без messages (system, tools, model...) остаётся как есть — её вычитаем.
    const overheadObj = Object.assign({}, j, { messages: [] });
    const overheadBytes = Buffer.byteLength(JSON.stringify(overheadObj), 'utf8');
    const overheadTokens = estTextTokens(JSON.stringify(overheadObj));
    const msgs = j.messages;
    const costs = msgs.map(nativeMessageCost);
    let totalBytes = 0, totalTokens = 0;
    for (const c of costs) { totalBytes += c.bytes; totalTokens += c.tokens; }
    if (overheadBytes + totalBytes <= maxBytes && overheadTokens + totalTokens <= maxTokens) return null;
    const budgetBytes = Math.max(0, maxBytes - overheadBytes);
    const budgetTokens = Math.max(0, maxTokens - overheadTokens);
    let bytes = 0, tokens = 0;
    let keepFrom = msgs.length;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const c = costs[i];
        if ((bytes + c.bytes > budgetBytes || tokens + c.tokens > budgetTokens) && i < msgs.length - 1) break;
        bytes += c.bytes;
        tokens += c.tokens;
        keepFrom = i;
    }
    if (keepFrom <= 0) return null;
    // Хвост должен начинаться с настоящего пользовательского хода (текст/картинка),
    // а не с assistant-ответа и не с голого tool_result, чей tool_use выброшен.
    const isRealUser = (m) => {
        if (!m || m.role !== 'user') return false;
        if (typeof m.content === 'string') return true;
        return Array.isArray(m.content) && m.content.some(b => b && b.type !== 'tool_result');
    };
    let start = keepFrom;
    while (start < msgs.length && !isRealUser(msgs[start])) start += 1;
    if (start >= msgs.length) return null;
    const kept = msgs.slice(start);
    // tool_result без своего tool_use в оставшейся части — сирота, выкидываем.
    // Если от хода не осталось ни одного блока — выкидываем и ход.
    const ids = new Set();
    for (const m of kept) {
        if (m.role === 'assistant' && Array.isArray(m.content)) {
            for (const b of m.content) if (b && b.type === 'tool_use' && b.id) ids.add(b.id);
        }
    }
    const filtered = [];
    for (const m of kept) {
        if (m.role === 'user' && Array.isArray(m.content)) {
            const parts = m.content.filter(b => !(b && b.type === 'tool_result' && b.tool_use_id && !ids.has(b.tool_use_id)));
            if (!parts.length) continue;
            filtered.push(parts.length === m.content.length ? m : { ...m, content: parts });
        } else {
            filtered.push(m);
        }
    }
    if (!filtered.length) return null;
    j.messages = filtered;
    const out = Buffer.from(JSON.stringify(j), 'utf8');
    return { body: out, dropped: msgs.length - filtered.length };
}
// ── Поддельные подписи thinking-блоков (2026-09-21) ──────────────────────────
// В телах, упавших с `400 ... Invalid \`signature\` in \`thinking\` block`, ВСЕ подписи
// оказались обычными UUID — 117 из 117, вида `8445635e-7434-4ebe-ba00-6f2113768f60`,
// ровно 36 символов, — тогда как настоящая подпись Anthropic это сотни символов
// base64. Их синтезирует шлюз: reasoner-модели он отдаёт в форме Anthropic, а
// подписать не может. Пока запрос живёт на канале шлюза, это никому не мешает;
// стоит ему попасть на канал, который подпись РЕАЛЬНО проверяет, — 400 на весь
// запрос, и окно клиента мертво навсегда: `context_management: keep "all"` гонит
// ту же историю в каждом ходу, поэтому отказ повторяется до последнего сообщения.
//
// 🎯 Версия «сессию провели через дипсик, оттуда чужие подписи» (17.09) оказалась
// лишь частным случаем: ломает не подмена модели, а выбор канала на стороне шлюза.
// Проба tools/check-thinking-signature.js — 5 сообщений, ~200 токенов — дала три
// ответа подряд: подписи как есть → 400; чистка одной ИСТОРИИ, последний ход цел →
// снова 400 (яруса «чистить прошлое» мало); чистка ВЕЗДЕ, включая последний
// ассистентский ход с tool_use, → 200 и осмысленный ответ. Документация Anthropic
// последнее сообщение трогать запрещает («edited, reordered, filtered out»), живой
// шлюз его чистку принимает — верим замеру, но держим рубильник THINK_STRIP=0.
const THINK_STRIP = String(process.env.THINK_STRIP || '1') !== '0';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Порог 64 отделяет настоящую подпись и от UUID, и от пустой строки, не полагаясь
// на одну лишь форму UUID: завтра шлюз начнёт синтезировать её иначе, а короткой
// она останется — подписать по-настоящему ему всё равно нечем.
function fakeSignature(sig) {
    const s = String(sig || '');
    return !s || s.length < 64 || UUID_RE.test(s);
}
// all=false — режем только блоки с ПОДДЕЛЬНОЙ подписью: обычный путь, чужие
// настоящие подписи не трогаем, потому что их апстрим принимает.
// all=true — режем ВСЕ thinking-блоки: лечение уже упавшего запроса, когда подпись
// выглядит настоящей, но принадлежит другому аккаунту (случай 19.09, сессия
// c05d2daa: 261 подписанный блок, все отвергнуты).
// 🪤 tool_use и tool_result не трогаем НИКОГДА. Соблазн «откатить последний ход
// целиком» есть, но это заставило бы модель переиграть уже выполненную команду —
// в агентском окне она бывает разрушительной.
// 🪤 Ход, который после чистки остался бы ПУСТЫМ, не трогаем вовсе: пустой
// content апстрим отвергает, а выкинуть сообщение нельзя — роли обязаны
// чередоваться. В 27 реальных телах таких ходов ноль, сторож на будущее.
// Возвращает {body, cut} или null, если резать нечего / тело не-JSON.
function stripFakeThinking(body, all) {
    try {
        const j = JSON.parse(body.toString('utf8') || '{}');
        if (!Array.isArray(j.messages)) return null;
        let cut = 0;
        for (const m of j.messages) {
            if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue;
            const kept = m.content.filter((b) => {
                if (!b || b.type !== 'thinking') return true;
                return !all && !fakeSignature(b.signature);
            });
            if (kept.length === m.content.length || kept.length === 0) continue;
            cut += m.content.length - kept.length;
            m.content = kept;
        }
        if (!cut) return null;
        return { body: Buffer.from(JSON.stringify(j), 'utf8'), cut };
    } catch (e) { return null; }
}
// Текст отказа, ради которого всё это: его же ловит ветка лечения на 400.
const SIG_ERR_RE = /Invalid\s+`?signature`?\s+in\s+`?thinking`?\s+block/i;

// ── Premier: хвост истории должен быть обычным пользовательским ходом ─────────
// Живой отказ 25.10 (тело fail-perm-2026-10-25T08-03-12-186Z.json):
// `400 This reasoning model requires previous reasoning_content in multi-turn requests`.
// Догадка «виноваты чужие подписи thinking» замером ОТВЕРГНУТА - проба
// tools/probe-premier-reasoning.js прогнала варианты подписи, tool-цикла и роли system,
// все 200. Двоичный поиск по живому телу показал настоящую причину: КОНЕЦ запроса.
//   конец = user с одним tool_result            -> 400 (это и есть каждый агентский ход)
//   конец = тот же ход + текст "Continue."      -> 200
//   конец = role:system (клиент так шлёт напоминания) -> 400
//   конец = system + любой user-текст           -> 200
// То есть шлюз склеивает tool_result в роль `tool`, а его апстрим в reasoning-режиме
// требует, чтобы разговор заканчивался пользовательским текстом. Текст берём
// минимальный: он платный по квоте сообщений, но не по токенам смысла.
// 🎯 Только Premier (api.eide.pro): у остальных шлюзов хвост и так проходит, а лишний
// текст в истории - это подмена запроса клиента, такую правку нельзя делать «на всякий».
const PREMIER_TAIL_TEXT = 'Continue.';
// Рубильник: PREMIER_TAIL=0 выключает дописку, гейт по хосту считается в PREMIER_TAIL ниже.
// PREMIER_TAIL_HOST - только для тестов: регресс поднимает настоящий прокси против
// локального макета, и подменить хост иначе нечем. Старый eide.pro оставлен рядом:
// 15.12.2026 API переехал на api.eide.pro, а уже запущенные конфиги могли сохранить
// прежний адрес.
const PREMIER_TAIL_HOST = process.env.PREMIER_TAIL_HOST || '';
const PREMIER_TAIL_HOSTS = new Set(PREMIER_TAIL_HOST ? [PREMIER_TAIL_HOST] : ['api.eide.pro', 'eide.pro']);
const REASONING_REQ_RE = /requires previous reasoning_content|must be passed back to the API/i;
function hasTextBlock(c) {
    if (typeof c === 'string') return c.trim().length > 0;
    return Array.isArray(c) && c.some(b => b && b.type === 'text' && String(b.text || '').trim());
}
// Возвращает {body, added} или null, если хвост уже в порядке.
function ensureTrailingUserText(body) {
    try {
        const j = JSON.parse(body.toString('utf8') || '{}');
        if (!Array.isArray(j.messages) || !j.messages.length) return null;
        const last = j.messages[j.messages.length - 1];
        if (last && last.role === 'user' && hasTextBlock(last.content)) return null;
        if (last && last.role === 'user') {
            // Ход с одним tool_result: текст кладём В ТОТ ЖЕ ход, роли остаются чередоваться.
            const block = { type: 'text', text: PREMIER_TAIL_TEXT };
            if (Array.isArray(last.content)) last.content.push(block);
            else last.content = [{ type: 'text', text: String(last.content || '') }, block];
        } else {
            j.messages.push({ role: 'user', content: [{ type: 'text', text: PREMIER_TAIL_TEXT }] });
        }
        return { body: Buffer.from(JSON.stringify(j), 'utf8'), added: true };
    } catch (e) { return null; }
}
// 🪤 Срезка image-блоков (была 11.09) СНЯТА 12.09 по прямой пробе зрения
// (probe-vision.js): канал glm-5.3 снова принимает картинки и модель честно
// отвечает «НЕ ВИЖУ ИЗОБРАЖЕНИЕ», а deepseek-v4-flash РЕАЛЬНО ВИДИТ и описывает
// скрин — срезка слепила работающую vision-модель. Отвергающий канал AgentRouter
// прожил ~11 часов и ушёл вместе с ротацией. Если вернётся — дампы
// runtime/faildump/ (fail-perm + reqhdr) поймают за минуты, вернуть функцию:
// git show 0b3462b (stripImageBlocks).
// Какая модель реально лежит в теле запроса — нужно, чтобы сравнить «что послали» с
// «что получилось после подмены» и не повторять запрос той же самой моделью.
function modelInBody(buf) {
    try { return String(JSON.parse((buf || Buffer.alloc(0)).toString('utf8') || '{}').model || ''); } catch { return ''; }
}

// Exact routes bind one opaque bare model before any mapping. This guard is pure so every
// vendor attempt can prove that no retry, account rotation, or future branch changed it.
function assertExactAttemptModel(reqBody, exactModel) {
    let body;
    try { body = JSON.parse((reqBody || Buffer.alloc(0)).toString('utf8')); }
    catch { throw new Error('exact route body is not valid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.model !== 'string' || !exactModel || body.model !== exactModel) {
        throw new Error('exact route model invariant failed');
    }
    return true;
}
// ── Vision-мост ────────────────────────────────────────────────────────────────
// Шлюзы вроде vani картинки НЕ принимают (400 на image-блок), а AgentRouter их ВИДИТ:
// замер 12.09 (probe-vision.js) - `deepseek-v4-flash` «РЕАЛЬНО ВИДИТ и описывает скрин».
// Мост берёт каждый image-блок из тела запроса, просит AR описать его и ПОДМЕНЯЕТ блок
// текстом перед форвардом. Включается ручкой cfg.visionBridge (тумблер на вкладке шлюза),
// модель - cfg.visionModel. Кэш по хэшу картинки гасит повторные вызовы AR.
const AR_KEY_FILE = path.join(require('os').homedir(), '.claude', 'ar-active-key.txt');
const VISION_CACHE = new Map();
const VISION_CACHE_MAX = 50;
function arKeyNow() {
    try { return fs.readFileSync(AR_KEY_FILE, 'utf8').trim(); } catch (e) { return ''; }
}
function describeImage(imgBlock, model) {
    return new Promise((resolve) => {
        const key = arKeyNow();
        const src = (imgBlock && imgBlock.source) || {};
        if (!key || !src.data) return resolve(null);
        const payload = Buffer.from(JSON.stringify({
            model, max_tokens: 1024, stream: false,
            messages: [{ role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: src.media_type || 'image/png', data: src.data } },
                { type: 'text', text: 'Опиши ПОДРОБНО, что изображено на картинке. Текст на ней перепиши дословно. Если изображения не видишь - ответь ровно: НЕ ВИЖУ ИЗОБРАЖЕНИЕ.' },
            ] }],
        }), 'utf8');
        const r = https.request({
            hostname: 'agentrouter.org', port: 443, method: 'POST', path: '/v1/messages?beta=true',
            headers: {
                'content-type': 'application/json', 'content-length': payload.length,
                'authorization': `Bearer ${key}`, 'x-api-key': key,
                'user-agent': 'claude-cli/2.1.220 (external, sdk-cli)', 'x-app': 'cli',
                'anthropic-version': '2023-06-01', 'accept': 'application/json', 'accept-encoding': 'identity',
            }, timeout: 30000,
        }, (res) => {
            let buf = '';
            res.on('data', (c) => { buf += c; });
            res.on('end', () => {
                try {
                    const j = JSON.parse(buf);
                    const txt = Array.isArray(j.content)
                        ? j.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
                    resolve(txt && txt.trim() ? txt.trim() : null);
                } catch (e) { resolve(null); }
            });
        });
        r.on('error', () => resolve(null));
        r.on('timeout', () => { r.destroy(); resolve(null); });
        r.end(payload);
    });
}
// Возвращает новое тело (Buffer) со подменёнными картинками, либо null, если картинок нет
// (текстовые запросы не трогаем - на них цена ноль). Ошибка AR не ломает запрос: блок
// заменяется честной пометкой, форвард идёт дальше.
async function visionBridgeBody(body) {
    let j;
    try { j = JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return null; }
    if (!Array.isArray(j.messages)) return null;
    const crypto = require('crypto');

    // 1. Собрать ВСЕ image-блоки, где бы они ни лежали. Обход РЕКУРСИВНЫЙ: картинка
    // приезжает не только верхним уровнем сообщения, но и внутри `tool_result.content[]` -
    // именно так её кладёт `Read` PNG-файла (набор скриншотов в сессии → тул-результаты).
    // 🪤 Плоский обход верхнего уровня её ПРОПУСКАЛ, и vani отвечал
    // `400 Unsupported Anthropic request field: source` - живая поломка 10.10.2026
    // (дамп fail-perm-…: шесть картинок внутри tool_result, мост не сработал ни на одной).
    const spots = [];   // { arr, i, b, h }
    const walk = (arr) => {
        if (!Array.isArray(arr)) return;
        for (let i = 0; i < arr.length; i++) {
            const b = arr[i];
            if (!b || typeof b !== 'object') continue;
            if (b.type === 'image' && b.source && b.source.data) {
                spots.push({ arr, i, b, h: crypto.createHash('sha1').update(String(b.source.data)).digest('hex') });
                continue;
            }
            if (Array.isArray(b.content)) walk(b.content);   // tool_result и родня
        }
    };
    for (const m of j.messages) if (m && Array.isArray(m.content)) walk(m.content);
    if (!spots.length) return null;

    // 2. Описать УНИКАЛЬНЫЕ картинки ПАРАЛЛЕЛЬНО. Последовательный обход стоил ~5с на
    // картинку, а в рабочей сессии их десятки (Read по PNG) - это минуты ожидания.
    // Отказ одной не должен ронять весь мост: тело вернулось бы непреобразованным, и
    // vani снова ответил бы 400.
    const uniq = [...new Set(spots.map(s => s.h))];
    const need = uniq.filter(h => !VISION_CACHE.has(h));
    await Promise.all(need.map(async (h) => {
        let desc = '';
        try { desc = await describeImage(spots.find(s => s.h === h).b, cfg.visionModel); } catch (e) { /* ниже подставим заглушку */ }
        VISION_CACHE.set(h, desc || '[vision-мост: изображение не удалось распознать]');
    }));
    while (VISION_CACHE.size > VISION_CACHE_MAX) VISION_CACHE.delete(VISION_CACHE.keys().next().value);

    // 3. Подменить блоки описанием - клиент получает ответ, будто шлюз «увидел» картинку.
    for (const s of spots) {
        s.arr[s.i] = { type: 'text', text: `[vision-мост · ${cfg.visionModel}] ${VISION_CACHE.get(s.h)}` };
    }
    log(`vision-мост: ${spots.length} картинок (${need.length} новых) → ${cfg.visionModel}`);
    return Buffer.from(JSON.stringify(j), 'utf8');
}
// 🔬 11.09 (вечер): тело запроса, умершего в бою, — на диск: и при исчерпании бюджета
// ретраев, и на постоянной ошибке. Синтетические пробы проходят любую форму (1.35 МБ
// разнородного текста, max_tokens 64000, тул-пара WebSearch — все 200), а реальные
// запросы ночной сессии падают стабильно — без тела не найти, ЧТО в содержимом
// отвергает канал. Ротация: fail-*, последних 5; reqhdr-* и утилиты не трогаем.
// Глубина ротации дампов. Было 4 (а держалось 5 из-за чистки до записи) - мало: разбор 19.09
// показал, что тела отказов 11:56-12:08 исчезли раньше, чем понадобились для повторной пробы.
// 40 файлов это ~120 МБ в худшем случае, тело бывает ~3 МБ.
const FAILDUMP_KEEP = Number(process.env.FAILDUMP_KEEP || 40);
function dumpFailBody(kind, body) {
    try {
        // FAILDUMP_DIR - для тестов и разборов: регресс со сценариями постоянных ошибок не должен
        // писать в живой каталог улик (проверено на себе: мои же пробы вытеснили тела 11:56 и 12:02).
        const dumpDir = process.env.FAILDUMP_DIR || path.join(__dirname, 'runtime', 'faildump');
        fs.mkdirSync(dumpDir, { recursive: true });
        // 🪤 Сортировка по mtime, а не по имени: имя начинается с вида дампа (`fail-perm-`,
        // `fail-budget-`), и сортировка по имени выедала дампы одного вида целиком.
        const olds = fs.readdirSync(dumpDir).filter((f) => f.startsWith('fail-'))
            .map((f) => { try { return { f, t: fs.statSync(path.join(dumpDir, f)).mtimeMs }; } catch (e) { return { f, t: 0 }; } })
            .sort((a, b) => a.t - b.t);
        // Чистка идёт ДО записи, поэтому оставляем на один файл меньше итоговой глубины.
        for (const x of olds.slice(0, Math.max(0, olds.length - (FAILDUMP_KEEP - 1)))) fs.unlinkSync(path.join(dumpDir, x.f));
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(dumpDir, `fail-${kind}-${stamp}.json`), body);
        log(`дамп упавшего тела: runtime/faildump/fail-${kind}-${stamp}.json (${body.length}Б)`);
    } catch (e) { /* дамп — диагностика, не обязан работать */ }
}

// ── Имя модели в ОТВЕТЕ: возвращаем клиенту то, что он просил ──
// Шлюзы (gorouter/agentrouter) отдают в ответе своё внутреннее имя модели,
// например `anthropic/claude-opus-5-ps-aws-dst` вместо `claude-opus-5`. Claude Code
// берёт его из ответа и показывает в статусбаре, дописывая наш суффикс окна:
// `gorouter/anthropic/claude-opus-5-ps-aws-dst[1m]`. Мало того что это мусор в баре —
// по такому имени не понять, какое окно реально активно, и юзер лезет набирать
// /model руками, теряя суффикс [1m] и получая 200k вместо 1M.
// Поэтому подменяем имя обратно на запрошенное клиентом.
// Работает и для ремапа тиров: haiku-вызов сабагента вернётся как haiku, а не как
// целевая модель — CC ожидает ровно то, что отправлял.
// MODEL_ECHO=0 выключает (для отладки: увидеть реальное имя модели у шлюза).
const MODEL_ECHO = process.env.MODEL_ECHO !== '0';
const MODEL_FIELD_RE = /"model"\s*:\s*"(?:[^"\\]|\\.)*"/;
// Сжатый ответ апстрима. zstd обязателен в списке: свежий Claude Code шлёт
// `accept-encoding: zstd`, шлюз отвечает zstd — а тело мы для MODEL_ECHO прогоняли
// через toString('utf8'), где каждый невалидный UTF-8 байт становится U+FFFD.
// Клиент получал битые байты с `content-encoding: zstd` и падал в
// ZstdDecompressionError на /model. Сжатые тела не трогаем вообще.
const RESP_COMPRESSED_RE = /\b(?:gzip|deflate|br|zstd|compress)\b/i;
function isCompressedBody(headers) {
    const enc = String((headers && headers['content-encoding']) || '').trim();
    return enc !== '' && !/^identity$/i.test(enc);
}
function rewriteModelJson(text, clientModel) {
    if (!MODEL_ECHO || !clientModel) return text;
    if (!MODEL_FIELD_RE.test(text)) return text;
    return text.replace(MODEL_FIELD_RE, `"model":${JSON.stringify(clientModel)}`);
}
function createAnthropicSseTerminalTracker(maxLineBytes = 1024 * 1024) {
  let pending = Buffer.alloc(0);
  let eventType = '';
  let dataLines = [];
  let dataBytes = 0;
  let discardUntilLf = false;
  let terminal = false;

  const resetEvent = () => {
    eventType = '';
    dataLines = [];
    dataBytes = 0;
  };
  const dispatch = () => {
    let objectType = '';
    if (dataLines.length && dataBytes <= maxLineBytes) {
      try {
        const value = JSON.parse(dataLines.join('\n'));
        if (value && typeof value === 'object' && !Array.isArray(value)) objectType = value.type;
      } catch (e) { /* non-JSON SSE data is not a terminal Anthropic object */ }
    }
    if (eventType === 'message_stop' || objectType === 'message_stop') terminal = true;
    resetEvent();
  };
  const consumeLine = (rawLine) => {
    let line = rawLine;
    if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
    if (line.length === 0) { dispatch(); return; }
    if (line[0] === 0x3a) return;
    const colon = line.indexOf(0x3a);
    const field = (colon < 0 ? line : line.subarray(0, colon)).toString('utf8');
    let value = colon < 0 ? Buffer.alloc(0) : line.subarray(colon + 1);
    if (value.length && value[0] === 0x20) value = value.subarray(1);
    if (field === 'event') {
      eventType = value.toString('utf8');
    } else if (field === 'data') {
      dataBytes += value.length;
      if (dataBytes <= maxLineBytes) dataLines.push(value.toString('utf8'));
    }
  };

  return {
    feed(chunk) {
      if (terminal || !chunk || chunk.length === 0) return terminal;
      let input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (discardUntilLf) {
        const lf = input.indexOf(0x0a);
        if (lf < 0) return false;
        input = input.subarray(lf + 1);
        discardUntilLf = false;
      }
      pending = pending.length ? Buffer.concat([pending, input]) : input;
      let lf;
      while ((lf = pending.indexOf(0x0a)) >= 0) {
        const line = pending.subarray(0, lf);
        pending = pending.subarray(lf + 1);
        if (line.length > maxLineBytes) resetEvent();
        else consumeLine(line);
      }
      if (pending.length > maxLineBytes) {
        pending = Buffer.alloc(0);
        discardUntilLf = true;
        resetEvent();
      }
      return terminal;
    },
  };
}
// 🎯 12.09, решение владельца («1m работает везде, не убеждайся»): эхо-инъекция [1m].
// Оркестраторы (Orca-спавны, сабагенты CC) и иногда новое окно CC создают модель
// БЕЗ суффикса — клиент верит в 200k и живёт в нём (живой случай:
// sonnet→gpt-5.6-luna усох до 121k/200k). В ответном имени всегда дописываем
// [1m], если суффикса нет: это управляет окном КЛИЕНТА и не меняет model id,
// отправленный шлюзу. Явный суффикс ([200k], [1m]) уважаем и не переписываем.
// РЕВЕРС: MODEL_ECHO_INJECT=0 при запуске возвращает старое поведение.
const INJECT_1M = process.env.MODEL_ECHO_INJECT !== '0';
function echoModelFor(clientModel) {
    if (!INJECT_1M || !clientModel) return clientModel;
    if (/\[[^\]]*\]\s*$/.test(clientModel)) return clientModel;
    return clientModel + '[1m]';
}

const upstream = new URL(UPSTREAM);
const LOCAL_EXACT_ADAPTER_HEADER = 'x-abuse-hub-local-exact';
// Adapter identity is explicit generated topology, never a paid-account side effect or
// a broad localhost guess. The transport check is only a fail-closed boundary: even a
// mistaken opt-in cannot send the trusted marker to a remote or non-IPv4-loopback hop.
// 🪤 Adapter включается по ОДНОМУ признаку апстрима, а не только по env. Дважды
// (09.11 и 12.11) живой `:20133` поднимался без `LOCAL_EXACT_ADAPTER=1`, потому что
// его спавнил другой владелец (boot lifecycle вместо дашборда), и точные GPT-запросы
// уходили прямо в agentrouter.org `/v1/messages`. Там связка «function tools +
// reasoning» отвергается: `Function tools with reasoning_effort are not supported …
// use /v1/responses`. Конвертер `:20132` — локальный и агентроутеровский по
// определению, поэтому для этого апстрима режим включаем сами. Граница безопасности
// не меняется: `isLocalExactAdapterTransport` всё равно требует http + 127.0.0.1.
const AGENTROUTER_UPSTREAM = /(^|\.)agentrouter\.org$/i.test(upstream.hostname);
// AgentRouter retired pool fallback for every model. Recognize both upstreams and
// explicit local-adapter provider aliases; do not change adapter/account-rotation policy.
// No saved config, environment override, API patch, or rotation switch can opt back in.
const AGENTROUTER_QUOTA_RETIRED = AGENTROUTER_UPSTREAM
    || upstream.hostname === 'ps.air-outer.com'
    || /^(?:ar|agentrouter)$/i.test(String(process.env.ROTATE_PROVIDER || ''));
const LOCAL_EXACT_ADAPTER = process.env.LOCAL_EXACT_ADAPTER === '1'
    || (AGENTROUTER_UPSTREAM && process.env.LOCAL_EXACT_ADAPTER !== '0');
const CUSTOM_PROVIDER_ID = String(process.env.CUSTOM_PROVIDER_ID || '');
const CUSTOM_PROVIDER_NAME = String(process.env.CUSTOM_PROVIDER_NAME || '');
const { createLocalHopAuth } = require('./lib/local-hop-auth.js');
const localHopAuth = createLocalHopAuth();
let keepaliveAdapterAuth = '';
function trustedKeepaliveAdapterAuth() {
  if (!keepaliveAdapterAuth) keepaliveAdapterAuth = localHopAuth.token('keepalive-to-adapter');
  return keepaliveAdapterAuth;
}
// 🪤 `localhost` — тоже петля. Раньше требовалось ровно `127.0.0.1`, а адрес конвертера
// приходит из `AR_PROXY_URL` как `http://localhost:20132`. Из-за строкового сравнения
// точный режим молча выключался (`localExactAdapter: false` в /__state), GPT-запросы с
// tools уходили прямо в agentrouter.org и падали 400 «use /v1/responses» — 12.11 на этом
// сгорел весь Hermes. Граница та же: http + петля + явный флаг + локальный hop-токен.
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
function isLocalExactAdapterTransport(transport) {
  return LOCAL_EXACT_ADAPTER && transport && transport.requester === http.request
    && LOOPBACK_HOSTNAMES.has(String(transport.hostname || '').toLowerCase());
}
function hasExactAdapterTransport() {
  if (isLocalExactAdapterTransport({ requester: upRequester, hostname: upstream.hostname })) return true;
  return GPT_PROXY_ENABLED
    && isLocalExactAdapterTransport({ requester: gptRequester, hostname: gptProxy.hostname });
}
// Дописка хвоста включена только у Premier: см. ensureTrailingUserText.
const PREMIER_TAIL = process.env.PREMIER_TAIL !== '0' && PREMIER_TAIL_HOSTS.has(upstream.hostname);
const upRequester = upstream.protocol === 'https:' ? https.request : http.request;
const upBase = upstream.pathname.replace(/\/+$/, '');
// Пул исходящих коннектов. В глобальном агенте Node 24 keepAlive уже включён, но
// maxSockets = Infinity: мульти-дубль плюс ретраи давали пачку одновременных TLS-
// рукопожатий через туннель (happ-tun/sing-tun часть их роняет — в логе это выглядело
// как `Client network socket disconnected before secure TLS`). Явный лимит гасит эти
// кластеры обрывов и заодно переиспользует сокет: замер 20.08 — первое рукопожатие
// ~0.5с, дальше запросы идут за ~0.25с.
// 🎯 32 → 256 (12.09, владелец: «по максимуму потолок»): давка вернулась с оркестрацией.
// Замер ночи 12.09: 8 агентов Orca одновременно → кластер `Client network socket
// disconnected before secure TLS` и очередь пула — клиент видел тишину, hold-механика
// не помогала (запрос в очереди ещё НЕ ОТПРАВЛЕН). Сутки на 32 сокетах: 231 clientgone,
// 116 abort. Арифметика потолка: сокет держится всю жизнь стрима (минуты), 8 орк-агентов
// × стримы + сабагенты CC легко > 32; 256 = потолок «не упираться в очередь вообще»
// при любой разумной оркестрации. Риск «кластеры TLS-рукопожатий через happ-tun»
// снимается тем, что очередь и была причиной шторма: запросы врываются скопом,
// когда освобождается место. Контроль после выката: `pool.queued` в /__state под
// живой нагрузкой — если снова > 0, значит давит что-то другое, и это следующий замер.
// Разбор — вики, [[Обрывы пути к шлюзам — план удержания запроса]].
const MAX_SOCKETS = Number(process.env.MAX_SOCKETS || 256);
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: MAX_SOCKETS });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: MAX_SOCKETS });
const agentFor = requester => (requester === https.request ? httpsAgent : httpAgent);
// Пул keep-alive: край/туннель закрывает простаивающее соединение за 10-15 с.
// Замер стенда 20.10.2026 (LTE через CDN): простой 10 с - сокет жив, 15 с - EOF за
// 0-6 мс. Если взять такой сокет из пула, запрос уходит в мёртвую трубу и ждёт до
// upstreamTimeoutMs (300 с), а клиент видит минуты тишины. Сбрасываем ТОЛЬКО
// свободные сокеты - активные стримы не трогаем.
const IDLE_FLUSH_MS = Number(process.env.IDLE_FLUSH_MS || 10000);
function flushFreeSockets(requester) {
  const a = agentFor(requester || upRequester);
  let n = 0;
  for (const list of Object.values(a.freeSockets || {})) {
    for (const s of list) { try { s.destroy(); n += 1; } catch (e) { /* уже мёртв */ } }
  }
  return n;
}
// ── Трассировка исходящего соединения: почему первый запрос после простоя тормозит ──
// Симптом (28.08): после АФК активный шлюз «не раздупляет», и лечит только перезапуск
// процесса — значит портится состояние ЗДЕСЬ, а не у шлюза (Cloudflare и квота от
// рестарта не чинятся). Улика при этом живёт только до рестарта, а рестарт — первое,
// что делает человек. Поэтому пишем её в лог на каждом запросе, а не ловим живьём.
// Три причины разводятся тремя цифрами одной строки:
//   • `в очереди N` > 0 — сокеты выедены зависшими запросами: свободных нет, и новый
//     запрос ЖДЁТ в очереди агента, не отправив ещё ни байта. Единственная из трёх, что
//     объясняет, почему помогает только рестарт: он рвёт все сокеты разом.
//   • `сокет из пула` + огромный «первый байт» при пустых dns/tcp/tls — взяли соединение,
//     которое апстрим (или NAT/туннель) закрыл молча: пишем в мёртвую трубу и ждём до
//     upstreamTimeoutMs, а это 300с.
//   • большие `dns`/`tcp`/`tls` — тормозит сам канал, прокси не при чём.
const CONN_TRACE = process.env.CONN_TRACE !== '0';
// `agent.requests` — очередь запросов, которым не досталось сокета; `sockets` — занятые,
// `freeSockets` — живые простаивающие. Все три объекта вида {хост: [...]}, поэтому счёт
// идёт по длинам массивов, а не по числу ключей.
function poolSnapshot(requester) {
  const a = agentFor(requester || upRequester);
  const cnt = o => Object.values(o || {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
  return { active: cnt(a.sockets), free: cnt(a.freeSockets), queued: cnt(a.requests), max: MAX_SOCKETS };
}
// Простой считаем от ПРЕДЫДУЩЕЙ отправки, а не от времени ответа: интересен разрыв между
// обращениями, за который сокет успевает отмереть незамеченным.
let lastUpAt = 0;
function traceConn(upReq, requester) {
  const t0 = Date.now();
  const tr = {
    t0, idleMs: lastUpAt ? t0 - lastUpAt : -1, pool: poolSnapshot(requester),
    reused: null, socketMs: null, dnsMs: null, tcpMs: null, tlsMs: null,
  };
  lastUpAt = t0;
  upReq.on('socket', (s) => {
    tr.socketMs = Date.now() - t0;
    // Свежий сокет на момент события ещё соединяется, взятый из пула — уже нет.
    // `__kaSeen` — страховка: если Node изменит момент выдачи события, флаг переживёт.
    tr.reused = s.connecting === false && s.__kaSeen === true;
    s.__kaSeen = true;
    if (tr.reused) return;
    s.once('lookup', () => { tr.dnsMs = Date.now() - t0; });
    s.once('connect', () => { tr.tcpMs = Date.now() - t0; });
    s.once('secureConnect', () => { tr.tlsMs = Date.now() - t0; });
  });
  return tr;
}
function fmtConn(tr) {
  const p = tr.pool;
  const ms = v => (v === null ? '—' : `${v}мс`);
  const born = tr.reused === null
    ? 'сокета не дождался'
    : tr.reused
      ? 'сокет из пула'
      : `сокет новый (dns ${ms(tr.dnsMs)}, tcp ${ms(tr.tcpMs)}, tls ${ms(tr.tlsMs)})`;
  return `${p.queued > 0 ? '⚠ ' : ''}простой ${tr.idleMs < 0 ? '—' : Math.round(tr.idleMs / 1000) + 'с'}`
    + ` · ${born} за ${ms(tr.socketMs)}`
    + ` · пул ${p.active}/${p.max} занято, ${p.free} свободно, ${p.queued} в очереди`
    + ` · первый байт ${Date.now() - tr.t0}мс`;
}
const gptProxy = new URL(HAIKU_GPT_PROXY);
const gptRequester = gptProxy.protocol === 'https:' ? https.request : http.request;
const gptBase = gptProxy.pathname.replace(/\/+$/, '');
// Конвертер :20132 — агентроутеровский: он ходит на agentrouter.org и берёт ключ из
// ar-active-key.txt. Уводить туда gpt-запросы инстанса, который смотрит на ДРУГОЙ шлюз
// (tabi :20155 / gorouter :20156), значит молча тратить баланс AgentRouter чужим ключом
// и ловить его content-filter вместо своего шлюза. Поэтому конвертер включён только для
// инстанса с UPSTREAM=agentrouter.org; принудительно — GPT_PROXY_FORCE=1.
// `let`, а не `const`, чтобы selftest мог проверить обе ветки роутинга.
let GPT_PROXY_ENABLED = !!HAIKU_GPT_PROXY
  && (process.env.GPT_PROXY_FORCE === '1' || /(^|\.)agentrouter\.org$/i.test(upstream.hostname));

function selectExactTransport(model) {
  const primary = {
    requester: upRequester,
    hostname: upstream.hostname,
    port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
    base: upBase,
    host: upstream.host,
  };
  // Some providers expose native Anthropic for Claude models but require their generated
  // custom-openai adapter for GPT models (Odyssey). This is protocol selection only: the
  // opaque model/body remain unchanged, and only an explicitly opted-in IPv4-loopback
  // adapter may win.
  if (usesChatConverter(model) && GPT_PROXY_ENABLED) {
    const adapter = {
      requester: gptRequester,
      hostname: gptProxy.hostname,
      port: gptProxy.port || (gptProxy.protocol === 'https:' ? 443 : 80),
      base: gptBase,
      host: gptProxy.host,
    };
    if (isLocalExactAdapterTransport(adapter)) return Object.freeze(adapter);
  }
  return Object.freeze(primary);
}

// ── Odyssey: чиним кривой SSE tool-ответа (фикс 19.09) ────────────────────────
// odyssey в /v1/messages со stream:true отдаёт НЕВАЛИДНЫЙ Anthropic-поток: открывает
// пустой `content_block_start {type:text,text:""}`, в который дельта либо не приходит
// вовсе (tool-ответ), либо приходит ПОЗЖЕ — после блока thinking (обычный ответ); блоки
// идут не по порядку, а thinking порой не закрывается вовсе. В не-стриме тот же ответ
// корректен — баг ровно в их SSE. Пустой text-блок Anthropic на обратном пути отвергает,
// и Claude Code уходит в повтор: реплика модели пропадает («молча ответит»), а история
// с пустым блоком дёргает повторы («500 раз переспросит»). Замер и разбор — вика
// [[odyssey - тест ключа, прайс и нулевой usage]]. Гейт по апстриму: правка нужна только
// odyssey (как прочие per-шлюз gpt-правки). EMPTY_TEXT_FIX=1 — принудительно.
let EMPTY_TEXT_FIX = process.env.EMPTY_TEXT_FIX === '1'
  || /(^|\.)odysseyapi\.tech$/i.test(upstream.hostname);

// ── NOSTREAM: аварийный режим для шлюза, у которого пропал текст в потоке ───────
// Включён был для justwoker с 06.10 (тогда его стрим отдавал блоки без текста). 09.10
// выключен: шлюз починил потоковую отдачу - замер даёт текст, thinking и `tool_use` прямо
// в потоке, первый байт ~1.7с против 8-10с у не-стрима. И не-стрим оказался структурно
// хуже: ответ обязан уложиться в лимит Cloudflare (~100с), иначе `524` и обрыв - а поток
// таких длинных ответов не боится, потому что данные идут непрерывно.
// 🪤 Включать ТОЛЬКО если у шлюза снова пропадёт текст в потоке: UPSTREAM_NOSTREAM=1.
const UPSTREAM_NOSTREAM = process.env.UPSTREAM_NOSTREAM === '1';

// Разворот готового JSON-сообщения в валидный Anthropic-SSE (гейт UPSTREAM_NOSTREAM).
// Текст берём из не-стрима и отдаём одним текстовым блоком с индексом 0: индексация
// своя, поэтому кривизна их потока (блок размышлений с `index:1` и без блока 0) не
// доезжает до клиента вовсе. Возвращает null, если тело не похоже на сообщение -
// тогда путь остаётся прежним (ошибку отдаём как раньше).
function jsonMessageToSse(text, echoName) {
  let m;
  try { m = JSON.parse(text); } catch (e) { return null; }
  if (!m || !Array.isArray(m.content)) return null;
  const u = m.usage || {};
  const ev = (t, d) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`;
  let out = ev('message_start', { type: 'message_start', message: {
    id: m.id || `msg_${Date.now().toString(36)}`, type: 'message', role: 'assistant',
    // echoName, а не их model: иначе потеряется [1m]-инъекция и клиент посчитает окно по 200k
    model: echoName || m.model || '', content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: u.input_tokens || 0, output_tokens: 0 } } });
  let idx = 0;
  let sawTool = false;
  for (const b of m.content) {
    if (!b) continue;
    if (b.type === 'text') {
      const t = b.text || '';
      if (!t) continue;                        // пустой блок клиенту не нужен
      out += ev('content_block_start', { type: 'content_block_start', index: idx,
        content_block: { type: 'text', text: '' } });
      out += ev('content_block_delta', { type: 'content_block_delta', index: idx,
        delta: { type: 'text_delta', text: t } });
      out += ev('content_block_stop', { type: 'content_block_stop', index: idx });
      idx += 1;
    } else if (b.type === 'tool_use') {
      // 🪤 09.10, регрессия первой версии: переносились ТОЛЬКО текстовые блоки, и вызов
      // инструмента пропадал целиком. Клиент видел один текст без вызова и отвечал
      // «The model's tool call could not be parsed (retry also failed)» - то есть на
      // justwoker переставали работать все инструменты, хотя ответы шли.
      sawTool = true;
      out += ev('content_block_start', { type: 'content_block_start', index: idx,
        content_block: { type: 'tool_use', id: b.id || `toolu_${Date.now().toString(36)}_${idx}`,
          name: b.name || '', input: {} } });
      out += ev('content_block_delta', { type: 'content_block_delta', index: idx,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input || {}) } });
      out += ev('content_block_stop', { type: 'content_block_stop', index: idx });
      idx += 1;
    }
    // thinking и прочее не переносим: подпись блока может быть поддельной, и её всё
    // равно срежет stripFakeThinking на следующем ходу
  }
  if (idx === 0) {                             // ответ без содержимого - отдаём пустой текст
    out += ev('content_block_start', { type: 'content_block_start', index: 0,
      content_block: { type: 'text', text: '' } });
    out += ev('content_block_stop', { type: 'content_block_stop', index: 0 });
  }
  out += ev('message_delta', { type: 'message_delta',
    // stop_reason=end_turn при живом вызове клиент прочитал бы как «вызова нет»
    delta: { stop_reason: sawTool ? 'tool_use' : (m.stop_reason || 'end_turn'), stop_sequence: null },
    usage: { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0 } });
  out += ev('message_stop', { type: 'message_stop' });
  return out;
}

// Стейт-машина над ГОТОВЫМИ SSE-событиями (режем по `\n\n`; одиночный \n границей не
// считается, поэтому многобайтный UTF-8 на стыке чанков не рвётся). Пересобирает поток в
// валидный Anthropic, СОХРАНЯЯ потоковость:
//   • выходные индексы назначаем сами, ПОДРЯД, в порядке реальной отдачи стартов
//     (map: индекс odyssey → наш индекс) — дырок не бывает;
//   • текстовый content_block_start ДЕРЖИМ: отдаём его лишь по ПЕРВОЙ его дельте (блок
//     живой); если пришёл его content_block_stop или конец сообщения без единой дельты —
//     блок пустой, выбрасываем целиком (и старт, и stop);
//   • перед message_delta/message_stop синтезируем content_block_stop для всех блоков,
//     оставшихся открытыми (odyssey не закрывает thinking).
// Дельты и stop переиндексовываются через map; событие неизвестного индекса глотаем.
function makeEmptyTextFilter() {
  let buf = Buffer.alloc(0);
  let held = null;              // { start, odyIndex } — текстовый старт в ожидании вердикта
  const map = new Map();        // индекс odyssey → наш выходной индекс
  const openOut = new Set();    // наши индексы открытых (не закрытых) блоков
  let nextOut = 0;
  const SEP = Buffer.from('\n\n');

  const parse = (ev) => {
    const type = (ev.match(/"type":"([a-z_]+)"/) || [])[1] || '';
    const idxM = ev.match(/"index":(\d+)/);
    const index = idxM ? Number(idxM[1]) : null;
    const cbType = type === 'content_block_start'
      ? (ev.match(/"content_block":\{"type":"([a-z_]+)"/) || [])[1] || '' : '';
    return { type, index, cbType };
  };
  const setIndex = (ev, idx) => ev.replace(/"index":\d+/, `"index":${idx}`);
  const openStart = (ev, odyIndex) => {          // назначить наш индекс и отдать старт
    const out = nextOut; nextOut += 1;
    map.set(odyIndex, out); openOut.add(out);
    return setIndex(ev, out) + '\n\n';
  };
  const dropHeldEmpty = () => { held = null; };  // пустой текст — просто забываем
  const closeOpen = () => {                      // синтетические stop для незакрытых блоков
    let out = '';
    for (const oi of [...openOut].sort((a, b) => a - b)) {
      out += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${oi}}\n\n`;
    }
    openOut.clear();
    return out;
  };

  const handle = (ev) => {
    const p = parse(ev);

    if (p.type === 'content_block_start') {
      if (p.cbType === 'text') {                 // текст держим до первой дельты
        if (held) dropHeldEmpty();               // два текста подряд — прежний был пуст
        held = { start: ev, odyIndex: p.index };
        return '';
      }
      return openStart(ev, p.index);             // thinking/tool_use — сразу
    }

    if (p.type === 'content_block_delta') {
      if (held && p.index === held.odyIndex) {   // текст ожил — отдаём его старт, затем дельту
        let out = openStart(held.start, held.odyIndex);
        held = null;
        return out + setIndex(ev, map.get(p.index)) + '\n\n';
      }
      if (!map.has(p.index)) return '';          // дельта неизвестного блока — глотаем
      return setIndex(ev, map.get(p.index)) + '\n\n';
    }

    if (p.type === 'content_block_stop') {
      if (held && p.index === held.odyIndex) { dropHeldEmpty(); return ''; } // пустой текст
      if (!map.has(p.index)) return '';
      const oi = map.get(p.index); openOut.delete(oi);
      return setIndex(ev, oi) + '\n\n';
    }

    if (p.type === 'message_delta' || p.type === 'message_stop') {
      if (held) dropHeldEmpty();                 // текст без дельт к концу — пуст
      return closeOpen() + ev + '\n\n';          // закрыть незакрытые блоки перед финалом
    }

    return ev + '\n\n';                          // message_start, ping и пр. — как есть
  };

  return {
    feed(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let out = '';
      let pos;
      while ((pos = buf.indexOf(SEP)) >= 0) {
        const ev = buf.subarray(0, pos).toString('utf8');
        buf = buf.subarray(pos + 2);
        if (ev.length) out += handle(ev);
      }
      return Buffer.from(out, 'utf8');
    },
    end() {
      const tail = buf.toString('utf8'); buf = Buffer.alloc(0);
      dropHeldEmpty();                            // недождавшийся текст в хвосте — пуст
      return Buffer.from(tail, 'utf8');
    },
  };
}
// Настоящее SSE-событие на границе событий: watchdog клиента считает только
// реальные события (замер v1tusha), комментарий его НЕ сбрасывает.
const PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const KEEPALIVE_COMMENT = ': keepalive\n';

const { createLogger } = require('./proxy-logger.js');
const { logLine } = createLogger('keepalive');

// Крутим по размеру, а не по дате: инстансы живут от минут до недель, и «файл за сутки»
// у неактивного шлюза был бы пустым. Проверка не на каждой строке — statSync на каждый
// ping это лишний сисколл; раз в 2000 строк при пороге 5 МБ даёт перебег максимум на
// пару сотен килобайт. Первая же строка после старта попадает на проверку (счётчик с 0).
const LOG_KEEP = Number(process.env.LOG_KEEP || 5);
let logWrites = 0;
function rotateLogIfBig() {
  try {
    if (fs.statSync(LOG_FILE).size <= LOG_MAX) return;
  } catch (e) { return; }            // файла нет — первый запуск, крутить нечего
  // 🪤 Имя архива со ВРЕМЕНЕМ, а не один слот `.1`. Слот стоил живой истории 29.08:
  // проверка размера идёт на первой строке КАЖДОГО процесса, поэтому два коротких
  // запуска подряд дают две ротации — и вторая переименовывает поверх архива первой.
  // Так 18 МБ лога :20133 уехали в `.1`, а следующий инстанс затёр этот `.1` своими
  // двумя килобайтами. С временной меткой перезаписать чужой архив невозможно.
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  try { fs.renameSync(LOG_FILE, `${LOG_FILE}.${stamp}`); } catch (e) { return; }
  // Оставляем последние LOG_KEEP архивов — иначе на долгоживущем прокси они копятся без
  // предела. Под нож идут только файлы, которые создала эта же ротация: узнаём их по
  // своему префиксу И по формату метки, чужого рядом не тронем.
  try {
    const dir = path.dirname(LOG_FILE);
    const base = path.basename(LOG_FILE) + '.';
    const olds = fs.readdirSync(dir)
      .filter(f => f.startsWith(base) && /\.\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(f))
      .sort();
    for (const f of olds.slice(0, Math.max(0, olds.length - LOG_KEEP))) fs.unlinkSync(path.join(dir, f));
  } catch (e) { /* уборка не критична */ }
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stderr.write(line);
  if (LOG_FILE) {
    try {
      if ((logWrites++ % 2000) === 0) rotateLogIfBig();
      fs.appendFileSync(LOG_FILE, line);
    } catch (e) {
      /* ignore */
    }
  }
  logLine(msg);
}

// --- Runtime-конфиг мульти-запросынга (меняется на лету через POST /__config) ---
// Мульти-запрос: если шлюз молчит дольше cfg.hedgeMs, пускаем ПАРАЛЛЕЛЬНЫЙ дубль запроса и
// берём того, кто ответил первым, остальных рвём. Дефолты замерены на живом
// agentrouter (v1tusha, 15.08.2026): hedgeMs=5000 + 5 попыток дали ~3x нагрузку и
// рост ответов 8с → 15-30с; 20с/2 вернули 6.6–8.6с. А/Б 20.08 на медиане: 12с/3 и
// 20с/2 идут одинаково (20.4с против 19.3с — шум), но дублей на запрос ≈0.99 против
// ≈0.50. Дубль стоит НЕ денег (замер 21.08: убитый на 20-й секунде списал 0.3% цены
// полного запроса — биллинг идёт по факту завершения генерации), а полосы шлюза,
// пачек для WAF и TLS-рукопожатий через туннель. Дубли теперь только по явному opt-in:
// дефолт 0 дублей; hedgeMs 20с, бюджет 3 попытки и пре-коммит 10с не меняются.
// Сохранённый явный maxHedges имеет приоритет, кроме независимых paid guards.
// Менять — в дашборде (POST /__config, без рестарта), файл
// keepalive-config-<PORT>.json переживает рестарт и имеет приоритет над этими
// дефолтами. 0 = выключить.
// CONFIG_FILE кейсуется по PORT — у нас 6 экземпляров прокси на одном скрипте
// (:20133 agentrouter, :20155 tabi, :20156 gorouter, :20157 xpeach, :20158 justwoker,
// :20159 seekai).
const CONFIG_FILE = process.env.CONFIG_FILE
  || path.join(__dirname, `keepalive-config-${Number(process.env.PORT || 8787)}.json`);
// ЕДИНСТВЕННОЕ место, где живут обкатанные цифры. Дашборд не хранит их копию, а
// читает отсюда через /__state → `defaults`: плейсхолдеры инпутов и кнопка
// «Рекомендованные» берутся из этого объекта. Раньше цифры были и в коде, и в
// плейсхолдерах, и в keepalive-restart.ps1, и в спавне дашборда — и разъезжались.
// Замерено на agentrouter (см. routing/KEEPALIVE-TUNING.md):
//   hedgeMs 20000    — 75-й перцентиль ответа ≈20с, то есть дубль летит только в
//                      худшую четверть запросов; на 20с побеждают 67% дублей
//                      против 47% на 12с
//   maxHedges 0      - параллельные дубли выключены по умолчанию, включаются явно
//   maxAttempts 3    - прежний бюджет попыток, теперь по умолчанию только последовательных
//   preCommitMs 10000 — шлюз молчит >10с на 46% запросов, а клиент при нуле байт
//                      сдаётся сам на ~18-20с; 10с оставляют запас на пинги
const DEFAULT_CFG = {
  hedgeMs: 20000,
  maxAttempts: 3,
  maxHedges: 0,
  preCommitMs: 10000,
  // Vision-мост: image-блоки уходят в AgentRouter (deepseek) за описанием. Дефолт - ВЫКЛ.
  visionBridge: false,
  visionModel: 'deepseek-v4-flash',
  // Таймаут ПРОСТОЯ сокета на попытку. Был константой 600000 мимо конфига — и это
  // единственная ручка, которую нельзя было покрутить, не пересобрав процесс.
  //
  // Почему 600с плохо: это таймаут БЕЗДЕЙСТВИЯ, живой стрим его сбрасывает каждым
  // чанком, поэтому длинным ответам он не мешает вообще. Зато мёртвый запрос висел
  // десять минут на попытку, а при maxAttempts 3 — до получаса. Симптом наблюдался
  // живьём: `POST /v1/messages?beta=true justwoker: таймаут 600000мс` во
  // frontdoor-proxy.log (22.08), плюс max 325с в суточной истории латентности.
  //
  // Почему 300с, а не 150с и не 60с. Первая версия этой правки поставила 150с по
  // своему замеру (максимум наблюдённого молчания до первого события — 65.8с). Это
  // было МАЛО: хендофф автора апстрима (`docs/HANDOFF-upstream-keepalive.md` § 1.2)
  // приводит замеры на порядок шире — n=153: медиана 20.4с, p75 32.5с, худший ответ
  // 135.3с; n=376 в другом окне: худший **159.6с**. То есть 150с режет не аномалию, а
  // хвост нормального распределения, и каждый такой обрыв ещё и жжёт попытку.
  // Рекомендация того же документа — минимум 300с. Берём её: она стоит на 529
  // наблюдениях против моих двадцати.
  upstreamTimeoutMs: 300000,
  // Окно УДЕРЖАНИЯ запроса, пока лежит путь до шлюза. Считается отдельно от maxAttempts
  // намеренно: попытки измеряют, сколько раз мы спросили шлюз, а держать клиента надо
  // столько, сколько лежит СЕТЬ. Замер 03.09: три попытки с отступами 1500 и 3000 мс
  // исчерпываются за ~5 с, а переключение VPN на станции роняет путь на 5–30 с — то есть
  // попытки кончались раньше простоя, и запрос умирал в момент, когда чинить было ещё
  // нечего. Цена смерти несоразмерна: подагент Claude Code от одной ошибки API умирает
  // целиком, а ошибок за сутки 246 на 3376 запросов (7.3%) на justwoker и 47 на 1583 на
  // kktoken. 120с покрывают наблюдавшиеся простои с запасом. 0 = удержание выключено.
  // Разбор — вики, «Обрывы пути к шлюзам — план удержания запроса».
  holdMs: 120000,
  // Сколько ждать СОДЕРЖИМОГО после того, как поток уже открылся. Отдельная болезнь и
  // отдельная ручка: 03.09 в 21:13 kktoken принял запрос на 564k контекста, отдал
  // заголовки — и молчал **пять минут**, пока прокси честно кормил клиента пингами
  // (60 пингов, ноль байт содержимого), после чего оборвал соединение сам. Claude Code
  // увидел `Stream idle timeout - no chunks received`: пинги для него не содержимое.
  // Таких обрывов у kktoken за сутки 55.
  // 🪤 Наш собственный таймаут сокета (upstreamTimeoutMs) в этой сцене НЕ срабатывает:
  // после прихода заголовков стоит `finished`, а обработчик `timeout` под этим флагом
  // выходит молча — то есть молчащий поток жил бы неограниченно долго.
  // 180с выбраны с запасом над честным максимумом (по хендоффу автора апстрима худший
  // наблюдённый ответ 159.6с): живой медленный шлюз не обрываем, мёртвый не ждём вечно.
  // 0 = выключить.
  emptyStreamMs: 180000,
  // ── Бюджет ВРЕМЕНИ на повторы (2026-09-05) ──────────────────────────────────
  // Считать попытки было мало: `524` от Cloudflare («origin не ответил») приходит
  // примерно через 100 с, и три попытки складываются в **381 с** ожидания при нуле
  // содержимого — замер 05.09, четыре запроса justwoker умерли ровно так, а агенты
  // владельца вместе с ними. Клиент к этой секунде ушёл давно, то есть вторая и третья
  // попытки не спасали никого, а только жгли время.
  // 🪤 Запрещать ретрай ПО КЛАССУ ошибки здесь нельзя: 23.08 `522` уже был записан в
  // постоянные ошибки, ретрая не стало вовсе — и это положило агентов (см. RETRY_NO).
  // Поэтому режем не класс, а безнадёжно долгий повтор: дешёвый отказ (медиана
  // `ECONNRESET` 11 с, p90 22.8 с) переигрываем как раньше, дорогой отдаём клиенту,
  // пока он ещё жив и может переспросить сам.
  // 90с — под наблюдавшийся потолок Cloudflare: первый `524` приходит позже, значит
  // повтора не будет; всё, что упало быстрее, ретраится по-прежнему.
  // 0 = бюджет выключен, поведение ровно как до 05.09.
  retryBudgetMs: 90000,
  // Как часто перечитывать каталог моделей шлюза — и он же выключатель подмены.
  // **0 = каталога нет вовсе**: маппинг работает строго по карте, ровно как до 04.09.
  // Ручка нужна не для тюнинга, а для отката: если шлюз в `/v1/models` СОВРЁТ (не покажет
  // модель, которую на самом деле отдаёт), подмена заменит рабочую цель на другую — и
  // выключить это надо будет на живом процессе, без рестарта.
  catalogTtlMs: 600000,
  // ── Удержание НЕ-стримового запроса (2026-09-04) ────────────────────────────
  // Пре-коммит и пинги применимы только к потоку: пинг это событие SSE, и в ответ,
  // который клиент ждёт обычным JSON, его не вставить — клиент попытается разобрать
  // `event: ping` как JSON и упадёт с мусором вместо таймаута. Поэтому не-стримовый
  // запрос до сих пор не получал НИ ОДНОГО байта, пока шлюз не закончит генерацию, а
  // Claude Code сдаётся на ~20 с тишины: так падал `/compact`
  // (`Stream idle timeout - no chunks received`). Замер 03.09: 216 не-стримовых
  // ответов за сутки, 78 из них дольше 20 с, максимум 245 с.
  // Лечение: через jsonHoldMs тишины открываем `200 application/json` чанками и капаем
  // ПРОБЕЛ каждые IDLE_MS. Ведущие пробелы — легальный JSON (RFC 8259 § 2), парсер
  // клиента их игнорирует, а байтовый таймер не срабатывает.
  // 🪤 Плата: после коммита 200 честный код ошибки уже не отдать — останется обрыв
  // соединения (его клиент читает как повторяемый). Поэтому порог не маленький: быстрые
  // отказы шлюза (400/403/model_not_found) приходят за секунды и до коммита не доживают,
  // то есть платим только за те запросы, которые и так уже долго считаются.
  // 0 = выключить, тогда поведение ровно прежнее.
  jsonHoldMs: 15000,
  // Поток ВСТАЛ посреди ответа: содержимое уже пошло, потом байты кончились и не
  // возобновились. Переиграть такое нельзя (клиенту ушла часть ответа), но и висеть
  // вечно нельзя — а именно вечно оно и висело: наш таймаут сокета после прихода
  // заголовков не работает (`if (finished || aborted) return` в обработчике timeout).
  // Для вызывающей стороны бесконечное ожидание хуже ошибки: сессия, ждущая подагента,
  // не узнаёт об этом никогда. Поэтому рвём и даём клиенту увидеть обрыв.
  // 180с — тот же запас, что у пустого потока: живой thinking такие паузы не делает.
  // 0 = выключить.
  stallMs: 180000,
  // Legacy fallback on canonical budget-pool 402; retained only for other providers.
  // AgentRouter recommendations and effective cfg always disable it, even if stale
  // saved/env/API values try to opt in. Empty remains the ordinary non-AR off switch.
  poolFallbackModel: AGENTROUTER_QUOTA_RETIRED ? '' : 'deepseek-v4-flash',
  // Other providers keep their existing TTL/mtime invalidation. AgentRouter records
  // no quota-dead models and never suppresses the next request using this memory.
  poolDeadMs: AGENTROUTER_QUOTA_RETIRED ? 0 : 900000,
};
// Шлюзы с ПЛОСКИМ тарифом за запрос — там мульти-запрос выключен из коробки.
// Замер 21.08: tabitoken списывает 50¢, gorouter 20¢ — одинаково за полный ответ на
// 2000 токенов, за крошечный на 16 токенов И за дубль, который мы порвали на 20-й
// секунде. То есть на них страховка от висяка покупается по полной цене запроса, а не
// за 0.3% как на agentrouter (тот считает по токенам и убитую генерацию не берёт).
// При 0.25 дубля на запрос это +25% к счёту за то, что ускорения не даёт.
// Пре-коммит и пинги остаются: они не стоят ничего и именно они держат клиента.
// xpeach здесь по аналогии (тот же форк New-API) — замерить не удалось, все три ключа
// отдают 403 «User has been banned». Заработает — замер повторить и решить по цифрам.
// justwoker (22.08) — тоже по аналогии и тоже не замерен: тот же форк New-API, у него
// вообще только opus-модели. 🪤 Ошибка тут не симметрична: не внести хост = дубли по
// полной цене запроса молча, внести зря = потеря страховки от висяка. Поэтому вносим
// до замера, а не после.
// seekai.cc (24.08) — ЗАМЕРЕН, и он плоский: два запроса по ~211 токенов
// (`claude-sonnet-5`, 205 in / 6 out) сняли 3.38¢ и 3.16¢ по
// `/dashboard/billing/usage`. Токенами такой ответ стоит доли цента, то есть шлюз
// берёт почти фиксированную ставку за вызов — мульти-запрос удвоил бы счёт без ускорения.
// true-sota.com (sub2api) добавлен 2026-08-25 по той же причине, но обоснование другое:
// тариф там ПОДПИСОЧНЫЙ (квота плана, а не токены), плюс шлюз приклеивает к каждому
// запросу свой префикс 4.1–6.9к токенов — дубль съедает окно плана целиком, а
// ускорения не даёт.
// kktoken.cc (2026-08-31) — тариф у него НЕ плоский (считает по токенам), но хост здесь
// намеренно: шлюз ИГНОРИРУЕТ `max_tokens`, поэтому брошенный на 20-й секунде дубль
// апстрим досчитывает до конца и выставляет нам полный счёт за ответ, который никто не
// увидел. То есть цена дубля та же, что у плоского тарифа, — хедж запрещаем
// (maxHedges: 0). Пре-коммит и пинги остаются, они бесплатны.
const FLAT_RATE_HOSTS = new Set(['tabitoken.com', 'gorouter.app', 'xpeach.codes', 'api.justwoker.icu', 'seekai.cc', 'true-sota.com', 'kktoken.cc', 'hollow.kz.ci', 'api.deepseek.com', 'api.xingchiapi.com', 'api.eide.pro', 'eide.pro', 'emtf.aipm9527.site', 'www.aikeysapi.com', 'api.apinex.bond']);
if (FLAT_RATE_HOSTS.has(upstream.hostname)) DEFAULT_CFG.maxHedges = 0;
// Мульти-запрос считается выключенным и при maxHedges=0, и при hedgeMs=0 — для логов и UI.
const hedgeOff = c => !(c.hedgeMs > 0 && c.maxHedges > 0);
const cfg = {
  hedgeMs: Number(process.env.HEDGE_MS || DEFAULT_CFG.hedgeMs),
  maxAttempts: Number(process.env.MAX_ATTEMPTS || process.env.MAX_RETRIES || DEFAULT_CFG.maxAttempts),
  // Сколько ПАРАЛЛЕЛЬНЫХ дублей максимум на один запрос. Раньше ограничения не было:
  // scheduleHedge перевзводил себя, и при maxAttempts=3 на молчащем шлюзе в воздухе
  // оказывалось три копии, а бюджет попыток был выеден мульти-запросами — на транзиентную 500
  // ретрая не оставалось. Счётчик отдельный именно поэтому. 0 = мульти-запрос выкл.
  maxHedges: Number(process.env.MAX_HEDGES || DEFAULT_CFG.maxHedges),
  preCommitMs: Number(process.env.PRE_COMMIT_MS || DEFAULT_CFG.preCommitMs),
  // Старое имя переменной сохранено: им уже запускают процессы в bat/ps1 и в спавне
  // дашборда, ломать совместимость ради красоты нельзя.
  upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS || DEFAULT_CFG.upstreamTimeoutMs),
  holdMs: Number(process.env.HOLD_MS || DEFAULT_CFG.holdMs),
  retryBudgetMs: Number(process.env.RETRY_BUDGET_MS || DEFAULT_CFG.retryBudgetMs),
  emptyStreamMs: Number(process.env.EMPTY_STREAM_MS || DEFAULT_CFG.emptyStreamMs),
  catalogTtlMs: Number(process.env.CATALOG_TTL_MS || DEFAULT_CFG.catalogTtlMs),
  jsonHoldMs: Number(process.env.JSON_HOLD_MS || DEFAULT_CFG.jsonHoldMs),
  stallMs: Number(process.env.STALL_MS || DEFAULT_CFG.stallMs),
  // Строковая ручка — не по образцу соседей: `Number(... || DEFAULT)` для неё
  // бессмыслен, а `|| DEFAULT` не дал бы ВЫКЛЮЧИТЬ фичу пустой строкой (она бы
  // подменилась дефолтом). Поэтому env уважаем любой, включая пустой, а дефолт берём
  // только когда переменной нет вовсе.
  poolFallbackModel: process.env.POOL_FALLBACK_MODEL === undefined
    ? DEFAULT_CFG.poolFallbackModel
    : String(process.env.POOL_FALLBACK_MODEL),
  poolDeadMs: Number(process.env.POOL_DEAD_MS || DEFAULT_CFG.poolDeadMs),
  // Vision-мост: шлюз картинки не принимает (vani отвечает 400 на image-блок), а AgentRouter
  // их видит. Мост вытаскивает image-блоки из запроса, просит `deepseek-v4-flash` описать
  // их и подменяет картинки описанием перед форвардом. Ручка на вкладке шлюза, по умолчанию
  // ВЫКЛ - у соседей картинки проходят родным путём, и включать мост им нельзя.
  visionBridge: process.env.VISION_BRIDGE === '1',
  visionModel: process.env.VISION_MODEL || 'deepseek-v4-flash',
};

// Числовая ручка из патча: мусор игнорируем, дурь зажимаем (иначе опечатка
// hedgeMs:5 устроит шлюзу лавину дублей).
function patchNum(v, min, max, allowZero) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (allowZero && n === 0) return 0;
  return Math.min(max, Math.max(min, Math.round(n)));
}
// Версия схемы и явных reset-migrations. Несовпадение архивирует и сбрасывает ВЕСЬ
// конфиг, а не одну ручку. Default-only maxHedges=0 намеренно остаётся на v8: явные
// сохранённые overrides и остальные настройки должны пережить эту смену дефолта.
// Поднимать версию только при намеренном полном сбросе, не для default-only правки.
// v3 (2026-08-25): в DEFAULT_CFG добавлен upstreamTimeoutMs (150с вместо константы
// 600с). Версию поднимаем ровно по правилу выше — иначе у того, кто однажды нажал
// «Применить», в json нет этого поля, cfg остался бы на дефолте кода, а вот прежние
// мульти-запрос/пре-коммит из файла применились бы: полусостояние, которое не отладить.
// v5 (2026-09-04): добавлены emptyStreamMs, catalogTtlMs и jsonHoldMs — правило то же.
// v4 (2026-09-03): в DEFAULT_CFG добавлен holdMs — окно удержания запроса, пока лежит
// путь до шлюза. Правило то же: без поднятия версии у тех, кто однажды нажал «Применить»,
// в json нет нового поля, удержание осталось бы на дефолте кода, а старые цифры доехали
// бы из файла — полусостояние, в котором непонятно, что именно работает.
// v7 (2026-09-15): добавлены poolFallbackModel и poolDeadMs — фолбэк на беспуловую
// модель, когда пул наливки agentrouter пуст (`402 Budget pool quota has been exhausted`).
// Правило то же. 🪤 Поднятие версии АРХИВИРУЕТ keepalive-config-<порт>.json в
// `.v6.bak` и переписывает его дефолтами: ручные preCommitMs/holdMs, выставленные на
// живом инстансе, при первом же изменении настроек слетят к поставочным.
// v8 (2026-10-10): добавлены visionBridge и visionModel — vision-мост шлюза: картинки
// уходят в AgentRouter за описанием, которое подменяет image-блоки. Правило то же: без
// поднятия версии у тех, кто однажды нажал «Применить», нового поля в json нет. 🪤 Как и
// у v3-v7 - версия АРХИВИРУЕТ keepalive-config-<порт>.json и переписывает дефолтами.
const CFG_VERSION = 8;
// Платный мульти-запрос: на плоскотарифных шлюзах дубль стоит полную цену запроса, поэтому там
// его нельзя включить ни из json, ни из панели, ни curl'ом — только осознанным
// ALLOW_PAID_HEDGE=1 при запуске процесса. Гвоздь прибит НАД конфигом намеренно:
// «не высасывать баланс» важнее, чем «уважать любую цифру в файле».
const ALLOW_PAID_HEDGE = process.env.ALLOW_PAID_HEDGE === '1';
const PAID_HEDGE_HOST = FLAT_RATE_HOSTS.has(upstream.hostname) && !ALLOW_PAID_HEDGE;
function clampPaidHedge(why) {
  if (!PAID_HEDGE_HOST || !(cfg.maxHedges > 0)) return false;
  log(`${why}: у ${upstream.hostname} тариф плоский за запрос — дубль стоит столько же, `
    + `сколько сам ответ. maxHedges ${cfg.maxHedges} → 0 (перебить: ALLOW_PAID_HEDGE=1)`);
  cfg.maxHedges = 0;
  return true;
}
function clampSingleKey() {
  if (!PAID_SINGLE_KEY) return false;
  const limits = { maxAttempts: 1, maxHedges: 0, hedgeMs: 0, holdMs: 0,
    emptyStreamMs: 0, catalogTtlMs: 0, poolFallbackModel: '', poolDeadMs: 0, visionBridge: false };
  const changed = Object.entries(limits).some(([k, v]) => cfg[k] !== v);
  Object.assign(cfg, limits);
  return changed;
}
function clampRetiredAgentRouterQuota() {
  if (!AGENTROUTER_QUOTA_RETIRED) return false;
  const changed = cfg.poolFallbackModel !== '' || cfg.poolDeadMs !== 0;
  cfg.poolFallbackModel = '';
  cfg.poolDeadMs = 0;
  poolDead.clear();
  return changed;
}
function loadConfig() {
  let raw;
  try { raw = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch (e) { return; }
  let c;
  try { c = JSON.parse(raw); } catch (e) { log(`config.json битый, игнорирую: ${e.message}`); return; }
  const was = Number(c.v) || 1;
  if (was !== CFG_VERSION) {
    const bak = `${CONFIG_FILE}.v${was}.bak`;
    try { fs.writeFileSync(bak, raw); } catch (e) { /* бэкап не критичен */ }
    log(`config версии ${was} устарел (сейчас ${CFG_VERSION}) — беру дефолты кода, `
      + `прежние настройки в ${path.basename(bak)}`);
    saveConfig();
    return;
  }
  const h = patchNum(c.hedgeMs, 1000, 120000, true);
  if (h !== null) cfg.hedgeMs = h;
  const a = patchNum(c.maxAttempts, 1, 10, false);
  if (a !== null) cfg.maxAttempts = a;
  const mh = patchNum(c.maxHedges, 1, 5, true);
  if (mh !== null) cfg.maxHedges = mh;
  const p = patchNum(c.preCommitMs, 2000, 120000, true);
  if (p !== null) cfg.preCommitMs = p;
  // Нижняя граница 20с не случайна: наблюдалось честное молчание 65.8с, и порог ниже
  // него превратил бы таймаут из страховки в генератор лишних платных ретраев.
  const ut = patchNum(c.upstreamTimeoutMs, 20000, 600000, false);
  if (ut !== null) cfg.upstreamTimeoutMs = ut;
  // 0 выключает удержание целиком. Нижняя граница 5с: окно короче этого не покрывает
  // даже самый быстрый флап и только создаёт иллюзию защиты. Верхняя 600с — дальше
  // клиент уйдёт сам, держать его дольше бессмысленно.
  const hm = patchNum(c.holdMs, 5000, 600000, true);
  if (hm !== null) cfg.holdMs = hm;
  const es = patchNum(c.emptyStreamMs, 30000, 600000, true);
  if (es !== null) cfg.emptyStreamMs = es;
  const rb = patchNum(c.retryBudgetMs, 10000, 600000, true);
  if (rb !== null) cfg.retryBudgetMs = rb;
  const ct = patchNum(c.catalogTtlMs, 60000, 3600000, true);
  if (ct !== null) cfg.catalogTtlMs = ct;
  const jh = patchNum(c.jsonHoldMs, 3000, 60000, true);
  if (jh !== null) cfg.jsonHoldMs = jh;
  const sm = patchNum(c.stallMs, 30000, 900000, true);
  if (sm !== null) cfg.stallMs = sm;
  // Строковая ручка: не число, поэтому без patchNum. Берём только строку, обрезаем —
  // лишний пробел в id модели превратил бы фолбэк в «модели не существует».
  // Пустая строка уважается: это и есть выключатель фичи.
  if (typeof c.poolFallbackModel === 'string') cfg.poolFallbackModel = c.poolFallbackModel.trim();
  const pd = patchNum(c.poolDeadMs, 60000, 86400000, true);
  if (pd !== null) cfg.poolDeadMs = pd;
  if (typeof c.visionBridge === 'boolean') cfg.visionBridge = c.visionBridge;
  if (typeof c.visionModel === 'string' && c.visionModel.trim()) cfg.visionModel = c.visionModel.trim();
}
function saveConfig() {
  clampRetiredAgentRouterQuota();
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(Object.assign({ v: CFG_VERSION }, cfg), null, 2)); } catch (e) { log(`config save error: ${e.message}`); }
}
function applyPatch(p) {
  if ('hedgeMs' in p) {
    const h = patchNum(p.hedgeMs, 1000, 120000, true);
    if (h !== null) cfg.hedgeMs = h;
  }
  if ('maxAttempts' in p) {
    const a = patchNum(p.maxAttempts, 1, 10, false);
    if (a !== null) cfg.maxAttempts = a;
  }
  if ('maxHedges' in p) {
    const mh = patchNum(p.maxHedges, 1, 5, true);
    if (mh !== null) cfg.maxHedges = mh;
  }
  if ('preCommitMs' in p) {
    const pc = patchNum(p.preCommitMs, 2000, 120000, true);
    if (pc !== null) cfg.preCommitMs = pc;
  }
  if ('upstreamTimeoutMs' in p) {
    const ut = patchNum(p.upstreamTimeoutMs, 20000, 600000, false);
    if (ut !== null) cfg.upstreamTimeoutMs = ut;
  }
  if ('holdMs' in p) {
    const hm = patchNum(p.holdMs, 5000, 600000, true);
    if (hm !== null) cfg.holdMs = hm;
  }
  if ('emptyStreamMs' in p) {
    const es = patchNum(p.emptyStreamMs, 30000, 600000, true);
    if (es !== null) cfg.emptyStreamMs = es;
  }
  if ('retryBudgetMs' in p) {
    const rb = patchNum(p.retryBudgetMs, 10000, 600000, true);
    if (rb !== null) cfg.retryBudgetMs = rb;
  }
  if ('catalogTtlMs' in p) {
    const ct = patchNum(p.catalogTtlMs, 60000, 3600000, true);
    if (ct !== null) cfg.catalogTtlMs = ct;
  }
  if ('jsonHoldMs' in p) {
    const jh = patchNum(p.jsonHoldMs, 3000, 60000, true);
    if (jh !== null) cfg.jsonHoldMs = jh;
  }
  if ('stallMs' in p) {
    const sm = patchNum(p.stallMs, 30000, 900000, true);
    if (sm !== null) cfg.stallMs = sm;
  }
  if ('poolFallbackModel' in p) {
    // Пустая строка — легальное значение (выключить фичу), поэтому `if (v)` тут нельзя.
    if (typeof p.poolFallbackModel === 'string') cfg.poolFallbackModel = p.poolFallbackModel.trim();
  }
  if ('poolDeadMs' in p) {
    const pd = patchNum(p.poolDeadMs, 60000, 86400000, true);
    if (pd !== null) cfg.poolDeadMs = pd;
  }
  if ('visionBridge' in p) cfg.visionBridge = !!p.visionBridge;
  if ('visionModel' in p && typeof p.visionModel === 'string') {
    cfg.visionModel = p.visionModel.trim() || 'deepseek-v4-flash';
  }
  const quotaClamped = clampRetiredAgentRouterQuota();
  const singleClamped = clampSingleKey();
  const clamped = clampPaidHedge('патч конфига') || singleClamped || quotaClamped;
  saveConfig();
  log(`config updated: мульти-запрос ${hedgeOff(cfg) ? 'выкл' : `${cfg.hedgeMs}ms`}, копий максимум ${cfg.maxHedges}, попыток на запрос ${cfg.maxAttempts}, пре-коммит ${cfg.preCommitMs ? `${cfg.preCommitMs}ms` : 'выкл'}, таймаут апстрима ${cfg.upstreamTimeoutMs}ms, удержание ${cfg.holdMs ? `${cfg.holdMs}ms` : 'выкл'}, пустой поток ${cfg.emptyStreamMs ? `${cfg.emptyStreamMs}ms` : 'выкл'}, каталог ${cfg.catalogTtlMs ? `${cfg.catalogTtlMs}ms` : 'выкл'}, JSON-удержание ${cfg.jsonHoldMs ? `${cfg.jsonHoldMs}ms` : 'выкл'}, вставший поток ${cfg.stallMs ? `${cfg.stallMs}ms` : 'выкл'}, фолбэк пула ${cfg.poolFallbackModel ? `${cfg.poolFallbackModel} (память ${cfg.poolDeadMs ? `${cfg.poolDeadMs}ms` : 'выкл'})` : 'выкл'}`);
  return clamped;
}
function publicState() {
  return {
    cfg: Object.assign({}, cfg),
    defaults: Object.assign({}, DEFAULT_CFG),
    // flatRate — чтобы панель могла объяснить, почему дублей 0, а не делать вид, что
    // юзер сам так настроил. paidHedgeLocked = ручку крутить бессмысленно, зажмём.
    flatRate: FLAT_RATE_HOSTS.has(upstream.hostname),
    paidHedgeLocked: PAID_HEDGE_HOST,
    cfgVersion: CFG_VERSION,
    // История событий за сутки — она переживает рестарт, в отличие от stats.
    events24h: evStore.summarize(ev.snapshot(), 86400).totals,
    upstream: UPSTREAM, port: PORT, idle_ms: IDLE_MS, localExactAdapter: hasExactAdapterTransport(),
    uptime_ms: Date.now() - startedAt,
    // Авторотация: включена ли и в какой пул звоним. Без этого в панели невозможно
    // отличить «тумблер выключен» от «прокси не знает этот шлюз».
    rotate: { on: ROTATE_ON, provider: ROTATE_PROVIDER || null, maxPerRequest: MAX_ROTATIONS },
    rateBalance: rateBalance.snapshot(),
    freeggRate: CUSTOM_PROVIDER_ID === 'freegg' ? rateBalance.snapshot() : undefined,
    stats: Object.assign({}, stats),
    // Время последнего ответа — в /__state, чтобы панель показывала цифру тем же
    // поллингом, что и счётчики, не дёргая график.
    latency: { last_ms: lat.lastMs, last_at: lat.lastAt },
    // Пул исходящих сокетов ПРЯМО СЕЙЧАС. `queued` > 0 = запросам не хватает сокетов и
    // они стоят в очереди агента — та самая цифра, которую иначе пришлось бы ловить
    // netstat'ом в момент лага, до перезапуска (см. traceConn).
    pool: poolSnapshot(),
  };
}
// Счётчики «с момента старта процесса»: показываются в дашборде на вкладке
// AgentRouter в том же блоке, что и крутилки мульти-запроса. retries — всего повторов,
// byStatus/byModel — распределение финальных ответов для отладки.
// winBy — КТО принёс ответ: `первый` / `мульти-запрос` / `ретрай`. Это единственная цифра,
// по которой можно настраивать hedgeMs не наугад: если `мульти-запрос` почти нулевой, дубли
// только грузят шлюз (его WAF чувствителен к пачкам) и hedgeMs надо ПОДНИМАТЬ.
const stats = { requests: 0, remaps: 0, keepalives: 0, hedges: 0, errors: 0, retries: 0, holds: 0, rotations: 0, keyFallbacks: 0, byStatus: {}, byModel: {}, winBy: {} };
const startedAt = Date.now();
// ── Мягкая остановка ────────────────────────────────────────────────────────────
// Рестарт хаба гасит прокси, и каждый запрос в полёте превращается для клиента в
// `Connection closed mid-response` / `ECONNRESET`. Мягко погасить чужой процесс на
// Windows нельзя (SIGTERM не доставляется, `taskkill` без `/F` для node бесполезен),
// поэтому сигнал внутриполосный: `POST /__drain` — перестать принимать новые
// соединения, дожать начатые, выйти. Потолок обязателен: один 12-минутный ответ иначе
// держал бы рестарт бесконечно.
let draining = false;
let inflight = 0;
const DRAIN_MAX_MS = Number(process.env.DRAIN_MAX_MS || 120000);

// ── История времени ответа: минутные бакеты за сутки ────────────────────────
// Одна цифра «последний ответ» ничего не объясняет: шлюз то отдаёт за 3с, то за 40с,
// и увидеть это можно только по форме кривой. Поэтому держим агрегат ПО МИНУТАМ, а не
// сырые замеры: 1440 бакетов = сутки при фиксированной памяти (~100КБ), и на график
// ложится любое окно от 5 минут до 24 часов без пересчёта.
// Замеряем время до ПЕРВЫХ БАЙТ победившей попытки (TTFB) — ровно то, чем шлюз
// отличается медленный от быстрого. Полное время ответа зависит от длины генерации,
// то есть от вопроса пользователя, и про шлюз не говорит ничего.
// Формат бакетов, нарезка окна и файл — в `latency-store.js`: тот же модуль читает
// дашборд, чтобы показывать график провайдера, чей прокси СЕЙЧАС не запущен. Держать
// две копии этой арифметики нельзя — разъедутся, и на диске окажется формат, который
// вторая сторона молча прочитает неправильно.
const latStore = require('./latency-store.js');
const LAT_BUCKET_MS = latStore.BUCKET_MS;
const LAT_BUCKETS = latStore.BUCKETS;             // 24ч при бакете в минуту
// Файл кейсуется по PORT — как keepalive-config-<PORT>.json: на одном скрипте живут
// пять прокси, и общая история слепила бы agentrouter с tabi в одну кривую.
const LAT_FILE = process.env.LATENCY_FILE || latStore.fileFor(PORT, __dirname);
// История СОБЫТИЙ переживает рестарт — в отличие от stats в памяти, которые обнуляются.
// 05.09 дашборд поднимался четыре раза за час, и каждый раз картина начиналась с нуля;
// разбирая отказ, приходилось искать в логе `listening on` и складывать вручную.
const EVENTS_FILE = process.env.EVENTS_FILE || evStore.fileFor(PORT, __dirname);
const ev = evStore.createWriter(EVENTS_FILE, { onError: (e) => log(`история событий: ${e.message}`) });
const lat = { slots: new Array(LAT_BUCKETS).fill(null), lastMs: 0, lastAt: 0 };
let latDirty = false;

function noteLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  lat.lastMs = Math.round(ms);
  lat.lastAt = Date.now();
  const m = Math.floor(lat.lastAt / LAT_BUCKET_MS);
  const i = ((m % LAT_BUCKETS) + LAT_BUCKETS) % LAT_BUCKETS;
  const b = lat.slots[i];
  // Слот занят ЧУЖОЙ минутой = кольцо провернулось на сутки, перезаписываем.
  if (!b || b.m !== m) lat.slots[i] = { m, n: 1, sum: lat.lastMs, min: lat.lastMs, max: lat.lastMs };
  else {
    b.n += 1; b.sum += lat.lastMs;
    if (lat.lastMs < b.min) b.min = lat.lastMs;
    if (lat.lastMs > b.max) b.max = lat.lastMs;
  }
  latDirty = true;
}

const latSeries = (windowSec) => latStore.series(
  lat.slots.filter(Boolean), windowSec, { last_ms: lat.lastMs, last_at: lat.lastAt });

// История переживает рестарт прокси: иначе после каждого «Применить» (а он поднимает
// процесс заново) суточный график обнулялся бы, и смысл суточного окна пропадал.
function latLoad() {
  const st = latStore.readFile(LAT_FILE);
  if (!st) return;
  for (const b of st.buckets) {
    lat.slots[((b.m % LAT_BUCKETS) + LAT_BUCKETS) % LAT_BUCKETS] = b;
  }
  if (st.last_at > 0) { lat.lastMs = st.last_ms; lat.lastAt = st.last_at; }
}
function latSave() {
  if (!latDirty) return;
  latDirty = false;
  const buckets = lat.slots.filter(Boolean);
  try {
    fs.writeFileSync(LAT_FILE, JSON.stringify({ v: 1, last_ms: lat.lastMs, last_at: lat.lastAt, buckets }));
  } catch (e) { log(`latency-история не сохранилась: ${e.message}`); }
}
latLoad();
// Раз в минуту, и только если что-то менялось: сброс на диск чаще смысла не имеет —
// бакет всё равно минутный.
setInterval(latSave, LAT_BUCKET_MS).unref();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { latSave(); process.exit(0); });
// Служебные пути: статус (health-check дашборда), состояние и патч конфига.
function handleControl(req, res, reqPath, presentedRouteAuth) {
  if (req.method === 'GET' && reqPath === '/__keepalive/api/status') {
    const detailed = localHopAuth.verify(presentedRouteAuth, 'status-inspection');
    const body = {
      ok: true,
      role: 'keepalive',
      providerId: CUSTOM_PROVIDER_ID,
      providerName: CUSTOM_PROVIDER_NAME,
      ...(detailed ? {
        pid: process.pid,
        port: PORT,
        upstream: UPSTREAM,
        adapterUrl: hasExactAdapterTransport() ? UPSTREAM : '',
        localExactAdapter: hasExactAdapterTransport(),
        idle_ms: IDLE_MS,
        retries: cfg.maxAttempts,
        hedge_ms: cfg.hedgeMs,
        max_hedges: cfg.maxHedges,
        rateBalance: rateBalance.snapshot(),
        freeggRate: CUSTOM_PROVIDER_ID === 'freegg' ? rateBalance.snapshot() : undefined,
      } : {}),
    };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }
  if (req.method === 'GET' && reqPath === '/__state') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(publicState()));
    return;
  }
  if (RATE_BALANCE_TEST_CONTROL && req.method === 'POST'
      && (reqPath === '/__rate-balance/reset' || reqPath === '/__freegg-rate/reset')) {
    rateBalance.reset();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end('{"ok":true}');
    return;
  }
  // GET /__latency?window=<сек> — история времени ответа для графика в панели.
  // Отдельно от /__state: точек до 1440, таскать их на каждом тике счётчиков незачем.
  if (req.method === 'GET' && reqPath.split('?')[0] === '/__latency') {
    const q = reqPath.indexOf('?') >= 0 ? new URLSearchParams(reqPath.slice(reqPath.indexOf('?') + 1)) : null;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(latSeries(q && q.get('window'))));
    return;
  }
  if (req.method === 'POST' && reqPath === '/__config') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        applyPatch(patch);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(publicState()));
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    req.on('error', () => {});
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');
}

// Жив ли путь до шлюза. Дешёвая проба: TCP-connect и сразу разрыв — ни запроса, ни тела,
// ни денег. Нужна для удержания: пока путь лежит, повторять бессмысленно, а на плоском
// тарифе ещё и платно.
// 🪤 На рабочей станции под happ-tun проба может СОВРАТЬ «путь жив»: туннель завершает
// handshake локально для любого адреса (та же ловушка, из-за которой пробы портов на
// нодах врут). Удержание от этого не ломается, потому что гейт здесь — оптимизация, а не
// механизм: соврала в плюс — повторим сразу, как было до правки; сказала «лежит» —
// сэкономили платную попытку в мёртвую сеть.
function probePath(hostname, port, cb) {
  let done = false;
  const finish = (ok) => { if (!done) { done = true; cb(ok); } };
  let s;
  try {
    s = net.connect({ host: hostname, port: Number(port) });
  } catch (e) {
    finish(false);
    return;
  }
  s.setTimeout(HOLD_PROBE_TIMEOUT_MS);
  s.once('connect', () => { finish(true); s.destroy(); });
  s.once('timeout', () => { finish(false); s.destroy(); });
  s.once('error', () => finish(false));
}

// ── Каталог моделей шлюза: чем маппинг проверяет себя ────────────────────────
// Зачем. Карта тиров (`*-modelmap.json`) — это НАШЕ пожелание, а не факт. Шлюзы
// меняют ассортимент без предупреждения: 03.09 justwoker убрал `claude-opus-4-8`, на
// который у нас указывали тиры `sonnet` и `haiku`, и каждый запрос сабагента стал
// умирать (`503 model_not_found: No available channel`). Замер того дня: 255 запросов
// `sonnet→claude-opus-4-8` — все мёртвые, при 256 живых `opus→claude-opus-5`; шлюз при
// этом отдавал по `/v1/models` ровно две модели: `claude-opus-5` и `-thinking`.
// Поэтому спрашиваем у шлюза его список и, если цель тира в нём отсутствует, берём
// живую замену вместо гарантированной ошибки.
//
// Каталог НИКОГДА не блокирует запрос: пустой или устаревший — работаем по карте как
// раньше, а обновление идёт в фоне. Точный момент, когда он нужен, — ответ
// `model_not_found`: там мы обновляем список принудительно и повторяем запрос уже с
// живой моделью (см. ROUTE_MISS_RE в makeUpstream).
const catalog = { ids: null, at: 0, fetching: false };

// Каталог выключен ручкой → ведём себя ровно как до его появления: подмен нет,
// решает только карта тиров.
function catalogOff() {
  return !(cfg.catalogTtlMs > 0);
}
function catalogStale() {
  if (catalogOff()) return false;
  return catalog.ids === null || Date.now() - catalog.at > cfg.catalogTtlMs;
}
// null = каталога нет (или он выключен), судить не берёмся. true/false = модель есть/нет.
function catalogHas(id) {
  if (catalogOff() || !catalog.ids) return null;
  return catalog.ids.has(String(id || ''));
}
// 🔴 Только СВЕЖИЙ и полный каталог имеет право объявить модель отсутствующей.
// Живой случай 01.12.2026: agentrouter.org снял `gpt-6.2-astra` из каталога, а тир-карты
// остались на мёртвых id. Клиент ждал отказ 2-30 с (а через конвертер и дольше), хотя
// ответ был известен заранее. Каталог при этом ошибается в обе стороны - пустой `200`
// и `401` без CC-заголовков уже видели, - поэтому устаревший или выключенный каталог
// ничего не блокирует: пропускаем запрос и работаем как до этой проверки.
function catalogSaysMissing(id) {
  if (!id || catalogStale() || catalogHas(id) === null) return false;
  return catalogHas(id) === false;
}
function refreshCatalog(force, cb) {
  const done = (ok) => { catalog.fetching = false; if (cb) cb(ok); };
  if (catalogOff()) { if (cb) cb(false); return; }
  if (catalog.fetching) { if (cb) cb(false); return; }
  if (!force && !catalogStale()) { if (cb) cb(true); return; }
  catalog.fetching = true;
  // Ключ тот же, что у запросов: файл активации, а без него - пул. Каталог молчал
  // (`401: пустой список`) ровно потому, что файла не было, а пул никто не спрашивал.
  const key = activeKeyNow();
  const headers = Object.assign({ accept: 'application/json', 'accept-encoding': 'identity' }, CC_FALLBACK_HEADERS);
  if (key) { headers.authorization = `Bearer ${key}`; headers['x-api-key'] = key; }
  const req = upRequester({
    hostname: upstream.hostname,
    port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
    method: 'GET',
    path: `${upBase}/v1/models`,
    headers,
    agent: agentFor(upRequester),
    timeout: 15000,
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      try {
        const doc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const list = Array.isArray(doc.data) ? doc.data : (Array.isArray(doc.models) ? doc.models : []);
        const ids = list.map((x) => String((x && (x.id || x.name)) || x || '')).filter(Boolean);
        if (!ids.length) throw new Error('пустой список');
        catalog.ids = new Set(ids);
        catalog.at = Date.now();
        log(`каталог ${upstream.host}: ${ids.length} моделей (${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ', …' : ''})`);
        done(true);
      } catch (e) {
        // 404/HTML/мусор — у шлюза может не быть этого эндпоинта. Молчим и работаем
        // по карте: отсутствие каталога не должно менять поведение.
        log(`каталог ${upstream.host} недоступен (${res.statusCode}: ${e.message}) — маппинг работает по карте`);
        done(false);
      }
    });
    res.on('error', () => done(false));
  });
  req.on('timeout', () => { req.destroy(new Error('timeout')); });
  req.on('error', (e) => { log(`каталог ${upstream.host}: ${e.message}`); done(false); });
  req.end();
}

// Живая замена мёртвой цели тира. null = менять не надо или нечем.
// Порядок кандидатов: цели соседних тиров из той же карты (их владелец уже выбрал
// осознанно) → то, что просил клиент → модель каталога с тем же словом тира →
// любая claude-модель каталога. Первый кандидат, который есть у шлюза, побеждает.
function availableTarget(tier, target, clientModel, mm) {
  if (catalogHas(target) !== false) return null;
  const order = tier === 'haiku' ? ['sonnet', 'opus'] : (tier === 'sonnet' ? ['opus', 'haiku'] : ['sonnet', 'haiku']);
  const cands = [];
  for (const t of order) if (mm[t] && mm[t] !== target) cands.push(mm[t]);
  cands.push(String(clientModel || '').replace(/\s*\[[^\]]*\]\s*$/, ''));
  const ids = Array.from(catalog.ids || []);
  const tierRe = new RegExp(tier, 'i');
  for (const id of ids) if (tierRe.test(id)) cands.push(id);
  for (const id of ids) if (/claude/i.test(id)) cands.push(id);
  for (const c of cands) if (c && c !== target && catalogHas(c) === true) return c;
  return null;
}

function shouldRetryStatus(status) {
  return status === 400 || status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599);
}

// 🪤 `required` раньше стоял голым словом — и матчил `owner_action_required` внутри
// тела Cloudflare на 522. То есть «origin не отвечает, попробуй ещё» классифицировалось
// как ПОСТОЯННАЯ ошибка, ретрая не было вовсе, и 23.08 это положило агентов. Ловушка
// общая: угадывать класс ошибки по прозе — значит ловить подстроки в чужих
// идентификаторах. Отрицательный lookbehind оставляет «field X is required» (это
// правда постоянная ошибка) и снимает `*_required` / `*-required`.
const RETRY_NO = /invalid|authentication|api[ _-]?key|expired|billing|quota|permission|denied|bad request|missing|(?<![_-])required|incorrect|not supported|bad gateway upstream/i;
// Отклонение контента шлюзом — ДЕТЕРМИНИРОВАННОЕ: тот же body даёт тот же ответ,
// ретрай только жжёт запросы (проверено 2026-08-16: фраза из блок-листа → 500
// "sensitive words detected" стабильно 12/12). Без этого правила такая ошибка
// проваливалась в fallback `status >= 500` и уходила наверх maxAttempts раз.
// Нейтрализация самих фраз — в agentrouter-proxy.js (WAF_PHRASES).
const RETRY_NO_CONTENT = /sensitive words|content-blocked/i;
// Постоянные ошибки New API на китайском (не ретраить): нет прав, неверный/
// просроченный токен, нет средств/квоты, модель/канал не существует.
const RETRY_NO_ZH = /无权|权限|无效|过期|余额|额度|欠费|不存在|认证|封禁|禁用/;
// Переполнение контекста — ОКОНЧАТЕЛЬНЫЙ отказ: тот же body при повторе даёт тот же
// ответ, контекст от ретрая не уменьшается. Проверять надо ДО fallback `status >= 500`,
// иначе 5xx с этой прозой считался транзиентным, и прокси держал клиента удержаниями и
// повторами вместо мгновенной отдачи — а клиент, не увидев настоящую ошибку, не уходил
// в компакт. Живое тело из нашего лога 03.11:
//   prompt is too long: The input (710799 tokens) is longer than the model's context window
// На 400 его ловил RETRY_NO, но 5xx/413 от того же шлюза проходил как «транзиентный».
const RETRY_NO_CONTEXT = /exceeds the context window|prompt is too long|input is too long|context[_ ]length[_ ]exceeded|maximum context length|reduce the length of the messages/i;
const RETRY_OK = /unauthorized client detected|overloaded|too many|rate limit|internal|upstream|temporar|busy|unavailable/i;
// ── Промах МАРШРУТА, а не сбой шлюза ─────────────────────────────────────────
// Шлюз отвечает 503, но означает это «такой модели у меня нет ни на одном канале».
// Повтор канала не создаёт: 03.09 на justwoker это дало **179 смертей из 220** —
// тир `sonnet`/`haiku` указывает на `claude-opus-4-8`, группа `g` шлюза её не отдаёт,
// и прокси трижды спрашивал одно и то же, прежде чем убить вызывающего.
// 🪤 Ни один словарь эту формулировку не ловил, и промах был неочевиден: в теле стоит
// `No available channel`, а в RETRY_OK — `unavailable`; подстроки разные, поэтому решал
// fallback `status >= 500` → «транзиентно». Классическая цена угадывания класса ошибки
// по прозе (тот же род ошибки, что `owner_action_required` на 522, см. RETRY_NO).
// Почему отдать сразу лучше, чем ретраить: отказ успевает уйти ДО пре-коммита, то есть
// обычным HTTP-кодом, который клиент умеет повторить, а не `event: error` внутрь уже
// открытого потока — начатый поток Claude Code повторить не может и убивает подагента.
const ROUTE_MISS_RE = /model_not_found|no available channel|no channel available|无可用渠道|渠道不存在/i;

// ── ПУЛ НАЛИВКИ кончился (2026-09-15) ────────────────────────────────────────
// 15.09 в 04:52 МСК живая сессия встала на `402 Budget pool quota has been exhausted.
// Please ask an administrator to increase the limit or select another budget pool.`
// Шлюз agentrouter выдаёт claude- и gpt-модели ТОЛЬКО во время наливки (пул «用完即止»):
// ночная партия 03:00 МСК налилась, в 03:08 проба дала `available`, в 04:52 пул уже пуст.
// Лечение владелец нашёл руками — переписал `ar-modelmap.json` на `deepseek-v4-flash`
// (беспуловая модель) и продолжил работу. Здесь — автоматика того же хода.
// 🪤 Формулировку НЕ выдумывать и китайские варианты не досочинять: канонический текст
// ровно один (выше). Любой 402 всё равно логируется телом ЦЕЛИКОМ, поэтому новая
// формулировка будет видна в логе сразу, и её допишут по факту, а не по догадке.
const POOL_QUOTA_RE = /budget pool quota has been exhausted/i;
// «Модель из пула наливки». Владелец 15.09: Claude и GPT agentrouter выдаёт только во
// время наливки, `deepseek-*` и `glm-*` пулу не подчинены вовсе. То есть переключаем
// ровно те тиры, что смотрят в пуловое семейство, а беспуловые цели не трогаем.
const POOL_MODEL_RE = /^(claude|gpt)[-_]/i;
// 🪤 Почему решение о «доступности» НЕЛЬЗЯ вешать на каталог `/v1/models`: он ВРЁТ при
// пустом пуле. Замер 15.09 01:50 UTC — шлюз отдал все 6 моделей (`claude-opus-4-8`,
// `claude-opus-5`, `deepseek-v4-flash`, `glm-5.3`, `gpt-5.6-sol`, `gpt-6-astra`), при
// этом `claude-opus-5` тут же отвечал 402. Каталог годится только как ОТРИЦАТЕЛЬНЫЙ
// фильтр («модели, которой у шлюза точно нет, не подставляем») — см. poolFallbackFor.

// ── Shared legacy fallback decision, with unconditional AgentRouter refusal ──
// Возвращает модель-фолбэк или null («подставлять нечего, работаем как раньше»).
// AgentRouter always returns null before any legacy model/catalog/memory checks.
// Все четыре условия обязательны, и каждое закрывает свой способ ошибиться:
//   1. фолбэк задан — пустая строка выключает фичу целиком (ручка отката);
//   2. цель ПУЛОВАЯ — беспуловые `glm-*`/`deepseek-*` пулу не подчинены, их не трогаем
//      (владелец 15.09: именно поэтому `haiku` → `glm-5.3` в правке не участвует);
//   3. цель помечена мёртвой в памяти — без этого мы бы подменяли ЖИВУЮ модель;
//   4. каталог НЕ утверждает, что фолбэка у шлюза нет. `null` от catalogHas
//      (каталог выключен, пуст или устарел) подстановку НЕ запрещает — иначе фича
//      молча не работала бы у всех, кто отключил каталог ручкой catalogTtlMs=0.
// 🪤 Каталог здесь именно ОТРИЦАТЕЛЬНЫЙ фильтр и никогда положительный: при пустом
// пуле `/v1/models` отдаёт и `claude-opus-5`, который тут же отвечает 402 (замер
// 15.09 01:50 UTC). Положиться на «модель есть в каталоге» = не заметить пустой пул.
// Второй аргумент — «это РЕАКТИВНЫЙ вызов», из ветки живого 402: мёртвость модели там
// ДОКАЗАНА ответом шлюза, а не памятью.
// 🪤 Спрашивать память в реактивном пути нельзя, и это не придирка: ветка 402 ставит
// `markPoolDead` НИЖЕ своего же гейта, поэтому на первом 402 памяти ещё нет, решение
// выходило `null`, и клиент получал сырой 402 — ровно та смерть сессии, ради которой
// фича и делалась. Фича при этом выглядела живой: `selftest` ставит память руками и
// потому был зелёным. Поймано только прогоном боевого файла (`tools/check-pool-fallback.js`).
// Для упреждающего пути (`tierTargetFor`) память обязательна — там доказательства нет.
function poolFallbackFor(target, reactive) {
  if (AGENTROUTER_QUOTA_RETIRED) return null;
  const fb = String(cfg.poolFallbackModel || '');
  if (!fb) return null;
  if (!POOL_MODEL_RE.test(String(target || ''))) return null;
  // «Фолбэк» в ту же самую модель фолбэком не является: повтор ушёл бы в тот же пул
  // и получил бы второй 402, только уже без права на ответ клиенту.
  if (poolDeadKey(fb) === poolDeadKey(target)) return null;
  if (!reactive && !poolDeadActive(target)) return null;
  if (catalogHas(fb) === false) return null;
  return fb;
}

// ── Структурный ответ вместо угадывания по прозе ──────────────────────────────
// Cloudflare и часть шлюзов СООБЩАЮТ класс ошибки полями, а не текстом:
//   {"retryable": true, "retry_after": 120, "error_category": "origin", …}
// Читать их надо ДО словарей: поле — это утверждение сервера, а регулярка по прозе —
// наша догадка, и на 522 догадка была неверной (см. RETRY_NO выше).
// Возвращает true / false / null («ничего структурного не нашли, решай словарями»).
function structuredRetry(s) {
  let doc;
  try { doc = JSON.parse(s); } catch { return null; }
  if (!doc || typeof doc !== 'object') return null;
  // Поле может лежать и в корне, и внутри error — проверяем оба места.
  const nodes = [doc, doc.error].filter((x) => x && typeof x === 'object');
  for (const n of nodes) {
    if (typeof n.retryable === 'boolean') return n.retryable;
  }
  for (const n of nodes) {
    const cat = String(n.error_category || n.errorCategory || '').toLowerCase();
    // origin/timeout/upstream — не отвечает сторона ЗА шлюзом, это транзиентно.
    if (/^(origin|timeout|upstream|gateway)$/.test(cat)) return true;
    // конфигурация и авторизация повтором не лечатся
    if (/^(auth|authorization|configuration|validation|billing)$/.test(cat)) return false;
  }
  return null;
}

// Сколько шлюз просит подождать. Мы этому НЕ подчиняемся буквально: `retry_after: 120`
// больше терпения клиента (~18-20с без байт), и честнее отдать ошибку, чем держать
// его две минуты. Но в лог пишем — по этой цифре видно, что шлюз считает себя
// лежачим надолго, и это повод переключить провайдера руками.
function retryAfterSec(s) {
  let doc;
  try { doc = JSON.parse(s); } catch { return null; }
  for (const n of [doc, doc && doc.error].filter((x) => x && typeof x === 'object')) {
    const v = Number(n.retry_after || n.retryAfter);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

function isTransientBody(status, buf) {
  const s = buf.toString('utf8');
  if (!s.trim()) return true;
  // Структурный вердикт приоритетнее словарей: сервер сам сказал, повторять или нет.
  const structured = structuredRetry(s);
  if (structured !== null) {
    const ra = retryAfterSec(s);
    if (ra) log(`тело ответа: retryable=${structured}, шлюз просит ${ra}с (ждать столько не будем)`);
    return structured;
  }
  // Промах маршрута — постоянная ошибка, но проверяем ПОСЛЕ структурного вердикта:
  // если шлюз сам сказал `retryable: true`, это его утверждение, а наше — догадка.
  if (ROUTE_MISS_RE.test(s)) return false;
  // Bedrock-канал AgentRouter прислал свой model identifier — повтор пойдёт на другой канал.
  // Проверяем ДО RETRY_NO, потому что `bad request` из RETRY_NO ловит и Bedrock-ответ.
  if (status === 400 && /ValidationException|model identifier|InvokeModel|Bedrock/i.test(s)) return true;
  if (status === 429 && /daily message limit reached|сообщения на сегодня закончились/i.test(s)) return false;
  // Переполнение контекста — раньше fallback `status >= 500` объявлял его транзиентным.
  if (RETRY_NO_CONTEXT.test(s)) return false;
  if (RETRY_NO.test(s) || RETRY_NO_ZH.test(s) || RETRY_NO_CONTENT.test(s)) return false;
  if (RETRY_OK.test(s)) return true;
  return status >= 500 || status === 429 || status === 401 || status === 403;
}

// Быстрый 5xx = у шлюза нет канала под модель, повтор его не создаст (см. RETRY_FAST_FAIL_MS).
// Отдельной функцией, а не строкой в isTransientBody: решает не тело, а ВРЕМЯ ответа, и
// вызывающему (колбэк ответа) оно известно только там. Структурный вердикт сервера
// (`retryable`/`retry_after`) остаётся сильнее догадки по времени: если шлюз сам назвал
// ошибку повторяемой, повторяем, даже когда ответил мгновенно (404 на перегруженном
// Cloudflare-пуле так и выглядит — 522 с `retry_after: 120`).
function isFastFail5xx(status, buf, elapsedMs) {
  if (status < 500) return false;
  if (elapsedMs >= RETRY_FAST_FAIL_MS) return false;
  const s = buf.toString('utf8');
  // 🪤 Пустое тело — это сбой прослойки (nginx/Cloudflare отдал голый 502 без байт),
  // и он лечится повтором чаще, чем не лечится: правило по времени про такие ответы
  // ничего не знает. Оставляем им прежнее поведение (`isTransientBody` считает пустое
  // тело транзиентным).
  if (!s.trim()) return false;
  // 🪤 Проза, которую наши словари уже считают транзиентной (`service unavailable`,
  // `upstream`, `overloaded`), сильнее догадки по времени: мгновенный 503 с таким
  // текстом — это «канал есть, но занят», повтор осмыслен. Меренный случай 17.09 в
  // словари не попадал вовсе — ровно поэтому и понадобилось правило по времени.
  if (RETRY_OK.test(s)) return false;
  return structuredRetry(s) === null && retryAfterSec(s) === null;
}

// ── Отказ по деньгам и мёртвый ключ: причина сменить аккаунт, а не умереть ────
// Один и тот же смысл шлюз говорит ТРЕМЯ способами, и до авторотации все ветки
// вели в тупик (замеры 22.08 по keepalive-proxy.log):
//   • `预扣费额度失败, 用户剩余额度: $0.309854, 需要预扣费额度: $0.800000` — предоплата
//     под запрос не прошла. Ловилось RETRY_NO_ZH (`额度`) как постоянная ошибка и
//     улетало в Claude Code как `403`, роняя задачу.
//   • `Insufficient account balance` — ни один список не совпадал, fallback
//     `status === 403` считал её ТРАНЗИЕНТНОЙ: три попытки в пустой аккаунт и `502`.
//   • `pre-consume quota failed, user quota: ＄0.055238, need quota: ＄1.797580` —
//     англоязычный перевод той же китайской предоплаты (`预扣费额度失败` дословно и есть
//     «pre-consume quota failed»). Пойман живьём 22.08 дважды подряд. В OUT_OF_BALANCE
//     не совпадал ничем, зато RETRY_NO матчил слово `quota` → снова «постоянная
//     ошибка» и `403` в лицо. Доллар в этой формулировке ПОЛНОШИРИННЫЙ `＄` (U+FF04),
//     поэтому суммы не читались и планка кандидата не поднималась до нужной — см. moneyNum.
// Поэтому проверка стоит ВЫШЕ isTransientBody и решает раньше него.
// 🔴 Odyssey (свой шлюз, не New-API) отказал по деньгам СВОЕЙ формулировкой и статусом 402,
// снято живьём 17.09 с боевого `:20170`:
//   {"type":"error","error":{"type":"billing_error","message":"Your credit balance is empty.
//    Add credit or start an Odyssey subscription to keep making requests."}}
// Ни одно слово из списка ниже её не ловило, поэтому 402 уезжал клиенту как есть, хотя в пуле
// лежали живые аккаунты. 🪤 `type` в этой ошибке НЕ константа (у той же площадки в логе стоит
// `invalid_request_error`) - матчим по тексту сообщения, а не по типу.
// 🔴 AgentRouter/New-API (17.09, четыре раза за вечер) отказал по деньгам ПЕРЕВЁРНУТОЙ
// формулировкой того же смысла, снято с боевого `:20133`:
//   {"error":{"message":"user quota is not enough (request id: …)","type":"new_api_error"}}
// и второй её вид, тем же телом в конверте Anthropic:
//   {"type":"error","error":{"type":"invalid_request_error","message":"user quota is not enough …"}}
// `insufficient user quota` ловилось, а `user quota is not enough` - нет: слова те же, порядок
// другой. 403 доезжал до клиента, и Claude Code показывал владельцу «Please run /login» вместо
// того, чтобы молча сменить аккаунт. 🪤 Ловим ФРАЗУ, а не слово `quota`: рядом живёт
// `quota exceeded for this model` («нет прав на модель»), на которой ротация крутила бы пул зря.
// 🪤 Хвост `daily message limit|сообщения … закончились` добавлен 25.10: Premier на исчерпанную
// дневную квоту отвечает 429 текстом «Сообщения на сегодня закончились (50 на тарифе Free…) /
// Daily message limit reached», и НИ ОДНА прежняя метка его не ловила. Снаружи это выглядело
// как «авторотация не работает»: пул из шести аккаунтов стоял нетронутым, хотя у четырёх квота
// была живой (замер tools/probe-premier-reasoning.js --accounts). Отбор по смыслу сохранён:
// обычный «too many requests» по-прежнему аккаунт не меняет.
// 🪤 `insufficient available credit` — формулировка UncensoredLabs (24.11): «Insufficient
// available credit for this request. Available credit: $0.014398906. This request needs
// $0.016115400 reserved for input and up to 32000 output tokens». Прежний шаблон требовал
// сразу `balance|quota|credit` после `insufficient `, слово `available` его рвало, и отказ
// по деньгам уезжал клиенту как чужая ошибка запроса.
// 🪤 `daily limit reached` / `дневной лимит исчерпан` — новая формулировка Premier (01.12.2026).
// Кабинет перешёл со «сколько сообщений» на проценты, и вместе с счётчиком сменился ТЕКСТ
// отказа: «Дневной лимит исчерпан (он общий с чатом)… / Daily limit reached; it resets at
// 00:00 Moscow time». Ни одна прежняя метка его не ловила, rotateReason отвечал null,
// 429 уезжал клиенту, и в пуле стояли аккаунты с 98-100% - снаружи «авторотация сломалась».
// Ущерб ограничен: лимит НА МОДЕЛЬ (`quota exceeded for this model`) по-прежнему не ловится.
// 🪤 JarvisAI (17.12.2026): дневная квота на СЕМЕЙСТВО моделей, а не на баланс.
// `403 {"error":{"code":"astra_daily_limit","message":"Astra 系列（gpt-6.3-astra / gpt-6-astra）
// 今日份已用光（$100.52 / $100.00）… Today's Astra allowance is used up."}}` при живых $595
// на счету. Ни одна метка ниже это не ловила (`今日份已用光` - не `额度已用完`, а в
// `Today's Astra allowance` между `day's` и `allowance` стоит слово) - 403 уезжал в
// Claude Code как «Upstream request failed», хотя в пуле три аккаунта с квотой.
const OUT_OF_BALANCE_RE = /insufficient (?:account |user |available )?(?:balance|quota|credit)|existing requests are holding enough credit|exceeds your available credit|credit balance is empty|credit balance is empty|pre[- ]?consumed?\s+quota\s+failed|user\s+quota\s+is\s+not\s+enough|余额不足|额度不足|预扣费额度失败|额度已用完|欠费|(?:day|week|month)'?s allowance|hourly\s+allowance|more than the\s+\$[0-9.]+\s+left in your|need(?:s)? a paid plan|daily message limit|daily\s+limit\s+reached|message limit reached|daily free limit(?:\s*\([^)]*\))?\s+is\s+used\s+up|сообщения\s+(?:на сегодня\s+)?закончились|дневной\s+лимит\s+исчерпан|(?:оставшегося\s+)?дневного\s+лимита\s+не\s+хватает|not\s+enough\s+(?:of\s+)?the\s+daily\s+limit|выберите\s+модель\s+полегче|pick\s+a\s+lighter\s+model|недостаточно\s+средств|astra_daily_limit|今日份已用光|Astra allowance is used up|payment\s+required|free\s+daily\s+allowance|account_benefits_restricted|free\s+text\s+use\s+is\s+temporarily\s+restricted/i;
// Ключ отозван/забанен — деньги на нём не помогут, аккаунт надо пометить мёртвым.
// `无效的令牌` = «недействительный токен», `令牌已过期` = «токен истёк».
// 🔴 `User account is not active` ДОБАВЛЕНО 14.12.2026. Так площадка Xingchi отвечает,
// когда аккаунт помечен неактивным: `401 {"error":{"message":"User account is not active"}}`
// при живом балансе. Формулировки в списке не было, rotateReason отвечал null — и
// пул из двух аккаунтов стоял нетронутым, хотя второй был рабочим: Hermes получал
// 503 на каждой попытке. Соседние варианты той же мысли у разных панелей:
// `account is inactive`, `account is not enabled`, `账号未激活`.
const DEAD_KEY_RE = /has been banned|account (?:is )?(?:banned|disabled|suspended|inactive|not\s+active|not\s+enabled)|user\s+account\s+is\s+not\s+active|无效的令牌|令牌已过期|令牌不存在|用户已被封禁|账号未激活|账户未激活|账号不可用|token has expired|invalid (?:api[ _-]?key|token|access token)/i;
// Числа из текста ошибки. `需要预扣费额度` / `need quota` — сколько шлюз хочет придержать
// под запрос, `用户剩余额度` / `user quota` — сколько реально осталось на аккаунте. Первое
// отбирает кандидата (иначе уйдём на аккаунт, которому тоже не хватит), второе бесплатно
// уточняет кеш баланса в дашборде — точнее, чем анкер и угадывание.
// Метки пробуются ПО ПОРЯДКУ, китайская первой: у английской формулировки те же числа, но
// своя разметка и полноширинный `＄` (U+FF04) вместо `$`. Без него `need quota: ＄1.797580`
// не читалось вовсе, а молча непрочитанная сумма опаснее ошибки: планка годности кандидата
// падала до MONEY_MIN_BAL, и ротация уходила на аккаунт, которому тоже не хватит.
function moneyNum(s, ...labels) {
  for (const label of labels) {
    const m = new RegExp(label + '\\s*[:：]?\\s*[$＄]?\\s*(-?[0-9]+(?:\\.[0-9]+)?)', 'i').exec(s);
    if (!m) continue;
    const v = Number(m[1]);
    if (Number.isFinite(v)) return v;
  }
  return null;
}
// 🪤 Площадка может называть те же две цифры своими словами, и метка обязана их знать:
// UncensoredLabs на 402 пишет «This request needs $0.016115400 reserved for input and up to
// 32000 output tokens … Available credit: $0.014398906». Без этих меток need/left оставались
// null: планка кандидата падала до MONEY_MIN_BAL, а ушедший аккаунт не получал настоящий
// остаток из текста отказа и возвращался в кандидаты со старой цифрой.
function neededUsd(s) { return moneyNum(s, '需要预扣费额度', 'need\\s+quota', 'needs?\\s+\\$', 'costs?\\s+about\\s+\\$'); }
function leftUsd(s) { return moneyNum(s, '用户剩余额度', 'user\\s+quota', 'available\\s+credit', 'left\\s+in\\s+your', 'more\\s+than\\s+the\\s+\\$'); }
// Причина ротации по ответу шлюза: 'out-of-balance' | 'dead' | null.
// Статус проверяем, чтобы фраза из чужого контекста (эхо тела в 200) не считалась
// отказом. 402 сюда добавлен на будущее: в HTTP это и есть Payment Required.
// 23.12.2026: Inferway, исчерпав дневную квоту, отвечает 429 с ОБЩИМ телом
// `rate_limit_error: Rate limit exceeded.` - ни одной фразы из OUT_OF_BALANCE_RE в нём
// нет, зато есть заголовки `x-ratelimit-remaining: 0`, `x-ratelimit-limit: 1500000` и
// `x-ratelimit-reset` на 00:00 UTC (retry-after ~ до полуночи). Раньше такой 429 уходил
// клиенту как rate limit, хотя это конец квоты аккаунта, и ротация не срабатывала.
// Смотрим заголовки: ноль остатка при большом лимите токенов (или долгий retry-after) -
// это исчерпанная квота, а не короткий RPS-лимит.
function rotateReason(status, buf, headers) {
  // 🪤 429 здесь ОБЯЗАТЕЛЕН, и его отсутствие тихо выключало ротацию у целого класса шлюзов.
  // Живой случай 10.10.2026, vani: план отвечает `429 {"error":{"message":"You have used this
  // week's allowance…"}}` - то есть ЛИМИТ КВОТЫ приходит как 429, а не 402. Без 429 ротация
  // не срабатывала никогда: keepalive брал удержание (ждал до 120с), пул из семи живых
  // аккаунтов стоял нетронутым, а снаружи это выглядело как «шлюз завис».
  // Отбор по СМЫСЛУ остаётся: 429 ротирует только при совпадении с OUT_OF_BALANCE_RE
  // (или по заголовкам исчерпанной квоты), поэтому рядовой rate-limit аккаунт не меняет.
  if (status !== 401 && status !== 402 && status !== 403 && status !== 429) return null;
  if (status === 429 && headers) {
    const remaining = headers['x-ratelimit-remaining'];
    if (remaining !== undefined && remaining !== null && String(remaining).trim() !== ''
        && Number(remaining) === 0) {
      const limit = Number(headers['x-ratelimit-limit']);
      const retryAfter = Number(headers['retry-after']);
      if ((Number.isFinite(limit) && limit >= 100000) || (Number.isFinite(retryAfter) && retryAfter >= 3600)) {
        return 'out-of-balance';
      }
    }
  }
  const s = buf.toString('utf8');
  // 23.12.2026: Inferway, когда запрошена ПЛАТНАЯ/исчерпанная модель, отвечает 402
  // billing_error `Payment required ... or switch to <модель>, which has a free daily
  // allowance`. Это отказ МОДЕЛИ (у аккаунта нет депозита или кончилась квота этой
  // модели), а не конец квоты аккаунта: ротация аккаунтов не поможет и только сжигает
  // пул. Живой случай 10:49-10:51 UTC: запрос `inferway/qwen3.8-27b-uncensored` (стал
  // платным) прокрутил все 9 аккаунтов, каждому обнулив `quota.remaining`, и упёрся в
  // 403-ограниченный faithfulpho. Позже (20:44 UTC) платформа в подсказке перечислила
  // другую модель - `switch to inferway/qwen3.8-27b-uncensored`. Поэтому матчим не
  // конкретный id, а сам оборот «switch to ... which has a free daily allowance».
  // Возвращаем null - клиент получает честный 402 с подсказкой сменить модель.
  if (status === 402 && /switch to [a-z0-9/_.-]+,\s*which has a free daily allowance/i.test(s)) return null;
  if (OUT_OF_BALANCE_RE.test(s)) return 'out-of-balance';
  if (DEAD_KEY_RE.test(s)) return 'dead';
  return null;
}

// Куда звонить за подменой аккаунта. Префикс ВЫВОДИМ из апстрима, а не получаем
// env'ом: спавнов прокси минимум три (дашборд на провайдера, keepalive-spawn.js,
// keepalive-restart.ps1) и env в них уже разъезжался — новая переменная просто не
// доехала бы до части путей запуска. Хосты те же строки, что в MONEY_GW дашборда.
const GW_BY_HOST = {
  'agentrouter.org': 'ar',
  'gorouter.app': 'go',
  'tabitoken.com': 'tb',
  'xpeach.codes': 'xp',
  // 🪤 У JustWoker панель и API на одном хосте, поэтому ключ здесь с поддоменом —
  // `api.justwoker.icu` буквально как в MONEY_GW дашборда. `justwoker.icu` не резолвится,
  // и опечатка в этой строке выглядит не ошибкой, а молча выключенной авторотацией.
  'api.justwoker.icu': 'jw',
  'seekai.cc': 'sk',
  'true-sota.com': 'ts',
  'kktoken.cc': 'kk',
  'api.duduplus.cv': 'du',
  'openpool.top': 'op',
  'hollow.kz.ci': 'hl',
  'jarvisai.to': 'jv',
  'api.deepseek.com': 'ds',
  'openmo.dev': 'opm',
  'nousai.site': 'ns',
  'api.inferway.ai': 'iw',
  // api.malibu.tech - РОВНО хост апстрима: панель и API у Malibu на разных хостах
  // (`malibu.tech` отдаёт /api/mp/v1/*, `api.malibu.tech` - инференс /v1/messages),
  // а keepalive выводит шлюз из `upstream.hostname`. Строка `malibu.tech` здесь
  // не срабатывала, и авторотация была выключена молча (найдено 12.12.2026).
  'api.malibu.tech': 'mb',
  'malibu.tech': 'mb',
  'talosapi.com': 'tq',
  'uncensoredlabs.dev': 'uc',
  'api.xingchiapi.com': 'xc',
  'freegg.app': 'fg',
  'api.apinex.bond': 'ax',
  'myapi.buzz': 'kv',
  'api.threerouter.com': 'tr',
  'api.eide.pro': 'pm',
  'eide.pro': 'pm',
  'api.vani.ai': 'vn',
  'api-ru.dacall.ai': 'dc',
  'cleanapis.com': 'cp',
  'api.artbloom.tech': 'ab',
  'fxqidian.de5.net': 'fx',
  'lsapi.cloud': 'ls',
  'apichat.budsin.dev': 'bd',
  'nova.vcrauo.com': 'nv',
  'odysseyapi.tech': 'od',
  'chat.b.ai': 'bai',
  'www.getunikey.ai': 'uk',
  'emtf.aipm9527.site': 'ap',
  'www.aikeysapi.com': 'ak',
  // api.hcnsec.cn — ключ С ПОДДОМЕНОМ, как у justwoker: панель и API на одном хосте,
  // `hcnsec.cn` без `api.` не наш адрес вовсе. 🪤 Забыть эту строку = молча выключенная
  // авторотация: прокси просто не знает, в какой пул звонить, и ошибки в логе нет.
  'api.hcnsec.cn': 'hn',
  // api.wisdomsatan.club — тоже С ПОДДОМЕНОМ. 🪤 У этой панели есть ВТОРОЙ домен:
  // `/api/status` объявляет `server_address: https://api.hczhw.com`, но он отдаёт нам
  // 403 (замер 2026-09-10). Ключ здесь обязан быть ровно тем хостом, на который
  // реально ходит keepalive, иначе авторотация промолчит.
  'api.wisdomsatan.club': 'ws',
};
// 🪤 Таблица хостов не видит ЛОКАЛЬНЫХ апстримов: у шлюзов со своим конвертером
// (uncensoredlabs, xingchi, freegg, kvotum, odyssey…) `upstream.hostname` — `127.0.0.1`,
// записи о петле в GW_BY_HOST нет, и `ROTATE_ON` оставался false. Снаружи это выглядело
// как «авторотация не работает»: пул аккаунтов стоял нетронутым, а клиент получал 402
// (живой случай 24.11: 21×402 на uncensoredlabs при пяти аккаунтах по $0.10 в пуле).
// Поэтому вторым источником стал `CUSTOM_PROVIDER_ID` — тот же самый идентификатор,
// которым спавн уже называет шлюз для rate-balance и публикации. Он едет в env ЛЮБЫМ
// путём спавна, а значит не разъезжается между дашбордом, keepalive-spawn.js и ps1.
// `ROTATE_PROVIDER` остаётся перебивкой (тесты и смена домена у площадки).
const CUSTOM_IDS_WITH_MONEY_GW = new Set([
  'uncensoredlabs', 'xingchi', 'freegg', 'kvotum', 'odyssey', 'premier', 'vani', 'dacall',
  'cleanapis', 'artbloom', 'fxqidian', 'lsapi', 'budsin', 'nova', 'threerouter', 'apinex',
  'aipm', 'aikeysapi', 'hcnsec', 'getunikey', 'bai', 'jarvis', 'openpool',
]);
const PROVIDER_KEY_BY_CUSTOM_ID = {
  openpool: 'op', uncensoredlabs: 'uc', xingchi: 'xc', freegg: 'fg', kvotum: 'kv', odyssey: 'od',
  premier: 'pm', vani: 'vn', dacall: 'dc', cleanapis: 'cp', artbloom: 'ab',
  fxqidian: 'fx', lsapi: 'ls', budsin: 'bd', nova: 'nv', threerouter: 'tr',
  apinex: 'ax', aipm: 'ap', aikeysapi: 'ak', hcnsec: 'hn', getunikey: 'uk', bai: 'bai',
  jarvis: 'jv',
};
const ROTATE_P = GW_BY_HOST[upstream.hostname] || '';
const ROTATE_FROM_CUSTOM_ID = PROVIDER_KEY_BY_CUSTOM_ID[String(process.env.CUSTOM_PROVIDER_ID || '')] || '';
// ROTATE_PROVIDER — только для тестов (routing/test-rotate.js прогоняет весь путь
// против фейкового шлюза на 127.0.0.1, которого в таблице хостов нет) и как аварийный
// ход, если шлюз сменит домен. Основной путь остаётся выводом из апстрима: env,
// который надо помнить в трёх местах спавна, уже разъезжался.
const ROTATE_PROVIDER = process.env.ROTATE_PROVIDER || ROTATE_P || ROTATE_FROM_CUSTOM_ID;
const DASH_URL = process.env.DASHBOARD_URL || `http://127.0.0.1:${process.env.SWITCHER_PORT || 8200}`;
// Не наш шлюз (или AUTOROTATE=0) → фича спит, поведение прежнее.
const ROTATE_ON = !PAID_SINGLE_KEY && process.env.AUTOROTATE !== '0' && !!ROTATE_PROVIDER;
// Потолок цепочки на ОДИН запрос. Владелец выбрал стратегию «самый маленький
// достаточный»: на маленьком может не хватить, тогда идём дальше. Без потолка
// единственный запрос мог бы прокрутить весь пул.
const MAX_ROTATIONS = Number(process.env.MAX_ROTATIONS || 5);
// Сколько РАЗНЫХ ключей пула можно попробовать в ОДНОМ субагентском запросе при 429.
// Активный ключ при этом не меняется: основной остаётся выбранным (у владельца там
// основной баланс), а свободный берётся только на этот запрос.
const MAX_KEY_FALLBACKS = Number(process.env.MAX_KEY_FALLBACKS || 3);
function isTierModelName(m) { return /(^|[-_/])(opus|sonnet|haiku)([-_/]|$)/i.test(String(m || '')); }

// Просьба к дашборду сменить активный ключ. Возвращает {ok, already?, email, mask}.
function askRotate(payload) {
  return askRotateAt(DASH_URL, payload).then((res) => {
    // 🪤 Дашборд, к которому мы ходим, наследуется из окружения, и 14.12.2026 keepalive
    // :20133 поднялся с чужим портом от прежнего прогона аудита: `ECONNREFUSED` на каждую
    // просьбу о подмене, а 403 уезжал клиенту - снаружи «авторотация не работает» при
    // полном пуле. Дашборд по умолчанию живёт на :8200, поэтому один повтор туда - дешёвая
    // страховка: если и там нет, честно отдаём ошибку исходного адреса.
    const fallback = 'http://127.0.0.1:8200';
    if (res && res.ok) return res;
    if (/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|not found/i.test(String(res && res.error || '')) && DASH_URL !== fallback) {
      return askRotateAt(fallback, payload).then((r2) => {
        if (r2 && r2.ok) log(`ротация: ${DASH_URL} не ответил (${res.error}) - подменил ключ через ${fallback}`);
        else if (!r2 || !r2.ok) log(`ротация: ни ${DASH_URL} (${res.error}), ни ${fallback} (${r2 && r2.error}) не ответили`);
        return r2 && r2.ok ? r2 : res;
      });
    }
    return res;
  });
}

function askRotateAt(base, payload) {
  return new Promise((resolve) => {
    let body;
    try { body = Buffer.from(JSON.stringify(payload)); } catch (e) { return resolve({ ok: false, error: e.message }); }
    const u = new URL(`${base}/__switch/api/${ROTATE_PROVIDER}/rotate`);
    const requester = u.protocol === 'https:' ? https.request : http.request;
    const r = requester({
      hostname: u.hostname, port: u.port, method: 'POST', path: u.pathname,
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: 35000,
    }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch (e) { resolve({ ok: false, error: 'дашборд ответил не JSON' }); }
      });
      resp.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
    r.on('timeout', () => { r.destroy(new Error('rotate timeout')); });
    r.on('error', (e) => resolve({ ok: false, error: e.message }));
    r.end(body);
  });
}

// Legacy non-AgentRouter request to rewrite a tier map on pool exhaustion.
// AgentRouter refuses locally before any dashboard request or map side effect.
// Просьба к дашборду переписать тир-карту на беспуловый фолбэк: пул наливки кончился,
// и следующий запрос должен уехать уже по новому маппингу — в том числе после рестарта
// процесса, когда память о мёртвой модели обнулится.
// 🎯 Best-effort по образцу askRotate: дашборд не ответил — строка в лог, и фича
// ПРОДОЛЖАЕТ работать в памяти процесса. Молча ничего не делаем только в одном случае —
// когда провайдера не знаем вовсе: тогда и ручки такой у дашборда нет.
// 🪤 Гейтить по ROTATE_ON здесь НЕЛЬЗЯ: это флаг АВТОротации аккаунта, а не фолбэка.
// С AUTOROTATE=0 подстановка обязана работать ровно так же — иначе фича, которая держит
// сессию живой, отключалась бы тумблером, который про другое.
function askPoolDrop(deadModel, fallback) {
  if (AGENTROUTER_QUOTA_RETIRED) {
    return Promise.resolve({ ok: false, error: 'AgentRouter quota fallback retired' });
  }
  return new Promise((resolve) => {
    // Провайдера берём так же, как askRotate: ROTATE_PROVIDER (env-перебивка + вывод из
    // хоста апстрима), а если он пуст — смотрим таблицу хостов напрямую. Для
    // agentrouter.org это `ar`.
    const provider = ROTATE_PROVIDER || GW_BY_HOST[upstream.hostname] || '';
    if (!provider) {
      log(`${deadModel}: пул пуст, но провайдер не опознан (${upstream.hostname}) — карту на диске не прошу`);
      return resolve({ ok: false, error: 'провайдер не опознан' });
    }
    let body;
    try { body = Buffer.from(JSON.stringify({ provider, model: deadModel, fallback })); }
    catch (e) { return resolve({ ok: false, error: e.message }); }
    const u = new URL(`${DASH_URL}/__switch/api/routes/pool-drop`);
    const requester = u.protocol === 'https:' ? https.request : http.request;
    const r = requester({
      hostname: u.hostname, port: u.port, method: 'POST', path: u.pathname,
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: 20000,
    }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        let doc = {};
        try { doc = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
        catch (e) { doc = { ok: false, error: 'дашборд ответил не JSON' }; }
        if (doc && doc.ok) {
          log(`тир-карта ${provider} переключена на ${fallback} (дашборд${doc.already ? ': уже была' : ''})`);
        } else {
          log(`дашборд не переписал карту ${provider}: ${(doc && doc.error) || `HTTP ${resp.statusCode}`} — фича работает в памяти`);
        }
        resolve(doc);
      });
      resp.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
    r.on('timeout', () => { r.destroy(new Error('pool-drop timeout')); });
    r.on('error', (e) => resolve({ ok: false, error: e.message }));
    r.end(body);
  }).catch((e) => {
    log(`просьба о pool-drop упала: ${e.message} — фича работает в памяти`);
    return { ok: false, error: e.message };
  });
}

const COUNT_TOKENS_PATH = '/v1/messages/count_tokens';

function isCountTokens(method, reqPath) {
  return method === 'POST' && reqPath.replace(/\?.*$/, '') === COUNT_TOKENS_PATH;
}

// Грубая оценка на случай, когда апстрим не умеет count_tokens: ~4 символа на токен.
// Считаем только то, что реально видит клиент — system + текст сообщений + входы tool_use.
// Точность здесь не важна: Claude Code использует это как проверку «модель существует».
function estimateTokens(body) {
  try {
    const r = JSON.parse(body.toString('utf8') || '{}');
    const sys = typeof r.system === 'string'
      ? r.system
      : Array.isArray(r.system) ? r.system.map((b) => (b && b.text) || '').join('') : '';
    let chars = sys.length;
    for (const m of r.messages || []) {
      if (typeof m.content === 'string') {
        chars += m.content.length;
      } else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          chars += ((b && b.text) || '').length;
          if (b && b.type === 'tool_use') chars += JSON.stringify(b.input || {}).length;
        }
      }
    }
    return Math.max(1, Math.ceil(chars / 4));
  } catch (e) {
    return 1;   // тело битое/пустое — лучше отдать 1, чем пробросить 404
  }
}

function isModelValidationProbe(method, reqPath, body) {
  if (method !== 'POST' || reqPath.replace(/\?.*$/, '') !== '/v1/messages') return false;
  try {
    const r = JSON.parse(body.toString('utf8') || '{}');
    if (r.stream === true || r.max_tokens !== 1 || (Array.isArray(r.tools) && r.tools.length)) return false;
    if (!Array.isArray(r.messages) || r.messages.length !== 1 || r.messages[0].role !== 'user') return false;
    const c = r.messages[0].content;
    const text = typeof c === 'string' ? c : Array.isArray(c)
      ? c.filter(b => b && b.type === 'text').map(b => b.text || '').join('') : '';
    const sys = typeof r.system === 'string' ? r.system : Array.isArray(r.system)
      ? r.system.map(b => (b && b.text) || '').join('\n') : '';
    return text.trim() === 'Hi' && /Claude Code, Anthropic's official CLI/i.test(sys);
  } catch (e) {
    return false;
  }
}

// stream:true в теле POST /v1/messages или accept: text/event-stream?
// Только такие запросы кандидаты на ранний SSE.
function wantsStream(method, reqPath, headers, body) {
  if (method !== 'POST') return false;
  const p = reqPath.replace(/\?.*$/, '');
  if (p !== '/v1/messages') return false;
  if (/text\/event-stream/i.test(String((headers && headers.accept) || ''))) return true;
  try {
    return JSON.parse(body.toString('utf8') || '{}').stream === true;
  } catch (e) {
    return false;
  }
}

// Ремап маршрутизации для POST /v1/messages:
//   • claude-haiku/opus/sonnet с замапленным тиром в ar-modelmap.json →
//     переписываем модель на целевую; gpt-цель → gpt-прокси :20132,
//     claude-цель → agentrouter как есть (pass-through);
//   • claude-haiku* без маппинга в файле → fallback env HAIKU_TO_MODEL (gpt);
//   • gpt-*/прочие   → gpt-прокси как есть (у agentrouter gpt через /v1/messages сломан —
//                      нужен Anthropic→OpenAI конвертер :20132);
//   • claude-* с суффиксом контекста ([1m], [200k] и т.п.) → срезаем суффикс,
//                      шлём в agentrouter как есть (таких имён у него в /v1/models нет → 503);
//   • claude-*        → null (passthrough напрямую в agentrouter).
// HAIKU_REMAP=0 выключает ТОЛЬКО маппинг тиров (haiku и ar-modelmap.json). Роутинг
// gpt-моделей на конвертер :20132 под флаг не попадает: у agentrouter gpt живёт лишь
// на OpenAI-эндпоинте, и «выключенный ремап» означал бы gpt голым в /v1/messages —
// т.е. ровно ту поломку, ради которой конвертер и написан.
// Возвращает { body, requester, hostname, port, base, host } или null.
// Пятый аргумент `overrideModel` необязателен и нужен ровно одному вызывающему —
// ветке 402 «пул исчерпан» в makeUpstream.
function remapHaiku(method, reqPath, body, routes, overrideModel, final) {
  if (method !== 'POST') return null;
  const p = reqPath.replace(/\?.*$/, '');
  if (p !== '/v1/messages') return null;
  let j;
  try {
    j = JSON.parse(body.toString('utf8') || '{}');
  } catch (e) {
    return null;
  }
  if (typeof j.model !== 'string') return null;
  const model = j.model;
  // ── Виртуальный /model multi: модель УЖЕ конечная, тир-карту не спрашивать ────
  // front-door сам выбрал провайдера и модель по multi-карте и пометил запрос
  // заголовком x-route-final. Если пропустить его через tierTargetFor, routes-карта
  // резолвленного шлюза подменила бы выбор multi повторно (напр. opus → glm у самого
  // шлюза), и кросс-шлюзовой выбор владельца потерялся бы молча. Трактуем модель как
  // принудительную цель — та же ветка, что и пул-фолбэк: upstreamModelFor нормализует
  // `[1m]` (снимет для не-claude, сохранит для claude), gpt-цель уйдёт на конвертер,
  // если он у этого шлюза есть. Пул-фолбэк (overrideModel) приоритетнее.
  if (final && !overrideModel) overrideModel = model;
  // ── Принудительная цель: пул наливки пуст, уходим на беспуловую модель ───────
  // 🪤 Карта тиров здесь НЕ спрашивается ВООБЩЕ, и это не оптимизация, а защита от
  // цикла: фолбэк вида `claude-*` прошёл бы через tierTargetFor и замапился бы обратно
  // в ту самую мёртвую модель, из которой мы уходим (а если её уже помечали мёртвой —
  // то и в неё же по памяти, и так по кругу).
  // Дальше — ровно как для обычной цели: `upstreamModelFor` (снимает чужой суффикс окна
  // и переносит `[1m]` только на claude-цель) и выбор апстрима по типу цели.
  if (overrideModel) {
    const finalTarget = upstreamModelFor(overrideModel, model);
    const newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: finalTarget })), 'utf8');
    log(`${method} ${reqPath} ⛔ пул пуст: ${finalTarget} вместо ${model}`);
    if (usesChatConverter(finalTarget) && GPT_PROXY_ENABLED) {
      return { body: newBody, requester: gptRequester, hostname: gptProxy.hostname, port: gptProxy.port || 80, base: gptBase, host: gptProxy.host };
    }
    // В том числе gpt-цель на ЧУЖОМ шлюзе (конвертер :20132 агентроутеровский): уводить
    // туда запрос инстанса tabi/gorouter нельзя — чужой ключ и чужой content-filter.
    return { body: newBody, requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host };
  }
  // gpt-модели уходят на конвертер всегда — до и независимо от маппинга тиров.
  // Но только если конвертер наш (см. GPT_PROXY_ENABLED): на tabi/gorouter gpt остаётся
  // на своём шлюзе, иначе запрос уходит чужим ключом на agentrouter.
  if (isGptLike(model)) {
    // mm.gpt позволяет перенаправить GPT-запросы на произвольную цель через дашборд —
    // без правки конфига Claude Code. Пустая строка = старое поведение (конвертер).
    const mmg = readModelMap(routes);
    if (mmg.gpt) {
      const target = mmg.gpt;
      const finalTarget = upstreamModelFor(target, model);
      if (isGptLike(target)) {
        const newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: finalTarget })), 'utf8');
        if (!GPT_PROXY_ENABLED) {
          log(`${method} ${reqPath} gpt→${finalTarget} (mm.gpt, gpt, без конвертера) via ${upstream.host}`);
          return { body: newBody, requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host };
        }
        log(`${method} ${reqPath} gpt→${finalTarget} (mm.gpt, gpt) via ${HAIKU_GPT_PROXY}`);
        return { body: newBody, requester: gptRequester, hostname: gptProxy.hostname, port: gptProxy.port || 80, base: gptBase, host: gptProxy.host };
      }
      // claude-цель: убираем чужой суффикс, переносим [1m] от источника
      const newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: finalTarget })), 'utf8');
      log(`${method} ${reqPath} gpt→${finalTarget} (mm.gpt, claude) via ${upstream.host}`);
      return { body: newBody, requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host };
    }
    if (!GPT_PROXY_ENABLED) return null;
    log(`${method} ${reqPath} ${model} via ${HAIKU_GPT_PROXY}`);
    return { body, requester: gptRequester, hostname: gptProxy.hostname, port: gptProxy.port || 80, base: gptBase, host: gptProxy.host };
  }
  // Gemini — только на chat-путь и независимо от HAIKU_REMAP (тот выключает лишь
  // маппинг тиров). mm.gpt к gemini НЕ применяем: это переключатель GPT-запросов.
  // Без своего конвертера (tabi/gorouter) отдаём как есть — чужой ключ туда не шлём.
  if (isGeminiModel(model)) {
    if (!GPT_PROXY_ENABLED) return null;
    const bareGemini = model.replace(/\s*\[[^\]]*\]\s*$/, '');
    const newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: bareGemini })), 'utf8');
    log(`${method} ${reqPath} gemini ${bareGemini} via ${HAIKU_GPT_PROXY}`);
    return { body: newBody, requester: gptRequester, hostname: gptProxy.hostname, port: gptProxy.port || 80, base: gptBase, host: gptProxy.host };
  }
  if (!HAIKU_REMAP) return null;
  // Суффикс контекстного окна вида `[1m]`, `[200k]` — у agentrouter таких моделей нет.
  const bare = model.replace(/\s*\[[^\]]*\]\s*$/, '');
  let newBody = null;
  let label = null;

  // Маппинг из ar-modelmap.json (вкладка AgentRouter) — приоритетнее env.
  // `[1m]` — клиентская метка окна. На claude-цель переносим её, а GPT-цель
  // отправляем голым model id: JustWoker и большинство шлюзов суффикс не публикуют.
  const tm = tierTargetFor(model, routes);
  if (tm && tm.target && tm.target !== bare) {
    const target = tm.target;
    const finalTarget = upstreamModelFor(target, model);
    if (usesChatConverter(target)) {
      newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: finalTarget })), 'utf8');
      // Конвертера нет (не агентроутеровский инстанс) — маппинг уважаем, но модель
      // отдаём своему же шлюзу, а не чужому конвертеру.
      if (!GPT_PROXY_ENABLED) {
        label = `${tm.tier}→${target} (map, gpt, без конвертера)`;
        log(`${method} ${reqPath} ${label} via ${upstream.host}`);
        return { body: newBody, requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host };
      }
      label = `${tm.tier}→${target} (map, gpt)`;
      log(`${method} ${reqPath} ${label} via ${HAIKU_GPT_PROXY}`);
      return { body: newBody, requester: gptRequester, hostname: gptProxy.hostname, port: gptProxy.port || 80, base: gptBase, host: gptProxy.host };
    }
    // claude-модель: upstreamModelFor переносит [1m] от клиентской модели
    newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: finalTarget })), 'utf8');
    label = tm.substituted
      ? `${tm.tier}→${finalTarget} (map, claude; ПОДМЕНА: ${tm.from} нет у шлюза)`
      : `${tm.tier}→${finalTarget} (map, claude)`;
    log(`${method} ${reqPath} ${label} via ${upstream.host}`);
    return { body: newBody, requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host };
  }

  if (/haiku/i.test(model)) {
    // Fallback-цель HAIKU_TO_MODEL — gpt-модель, а значит нужна через конвертер.
    // Без конвертера рвать haiku некуда: отдаём как есть.
    if (!GPT_PROXY_ENABLED) return null;
    newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: HAIKU_TO_MODEL })), 'utf8');
    label = `haiku→${HAIKU_TO_MODEL}`;
  } else if (bare !== model) {
    newBody = Buffer.from(JSON.stringify(Object.assign({}, j, { model: bare })), 'utf8');
    label = `${model}→${bare}`;
    log(`${method} ${reqPath} ${label} via ${upstream.host}`);
    return { body: newBody, requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host };
  } else {
    return null;
  }
  log(`${method} ${reqPath} ${label} via ${HAIKU_GPT_PROXY}`);
  return { body: newBody, requester: gptRequester, hostname: gptProxy.hostname, port: gptProxy.port || 80, base: gptBase, host: gptProxy.host };
}

function maybeExitAfterDrain() {
  if (!draining || inflight > 0) return;
  log('дренаж закончен: запросов в полёте нет, выхожу');
  ev.flush();
  const t = setTimeout(() => process.exit(0), 250)   // запас на дослив последнего ответа в сокет;
  if (t.unref) t.unref();
}

function startDrain(res) {
  const body = JSON.stringify({ ok: true, draining: true, inflight });
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
  if (draining) return;
  draining = true;
  log(`дренаж: закрываю слушателя, в полёте ${inflight} запрос(ов), потолок ${DRAIN_MAX_MS}мс`);
  try { server.close(); } catch (e) { /* уже закрыт */ }
  const t = setTimeout(() => {
    if (!draining) return;
    log(`дренаж: потолок ${DRAIN_MAX_MS}мс истёк, в полёте ещё ${inflight} — выхожу`);
    ev.flush();
    process.exit(0);
  }, DRAIN_MAX_MS);
  if (t.unref) t.unref();
  maybeExitAfterDrain();
}

const server = http.createServer((req, res) => {
  const reqPath = req.url;
  const started = Date.now();
  let sseTimer = null;
  let keepalives = 0;
  let aborted = false;
  let clientSSE = false;          // мы уже открыли SSE-ответ клиенту (ранний SSE)
  // То же для НЕ-стримового запроса: заголовки `200 application/json` уже отданы, и
  // тело дописывается пробелами, пока шлюз считает. См. DEFAULT_CFG.jsonHoldMs.
  let clientJSON = false;
  let jsonTimer = null;           // таймер отложенного коммита JSON
  let jsonTick = null;            // таймер капания пробела
  let jsonDrips = 0;
  let stallTimer = null;          // страховка от потока, который встал посреди ответа
  let sentBytes = 0;              // сколько байт СОДЕРЖИМОГО ушло клиенту (для разбора уходов)
  let tail = Buffer.alloc(0);     // последние ≤4 байта отправленного клиенту (для формата keepalive)
  let activeSet = new Set();      // все живые попытки (ретраи + мульти-дубли)
  let winner = null;              // победитель гонки
  let finished = false;           // исход решён (победитель или сдались)
  let launched = 0;               // сколько попыток/дублей уже запущено
  let hedgesLaunched = 0;         // из них ПАРАЛЛЕЛЬНЫХ дублей (кэп cfg.maxHedges)
  // Ротаций аккаунта в этом запросе и подаренных за них попыток. Бюджет ОТДЕЛЬНЫЙ от
  // cfg.maxAttempts намеренно: цепочка «самый маленький аккаунт → не хватило →
  // следующий» иначе съела бы попытки, отложенные на транзиентную 500, и запрос
  // умирал бы ровно там, где ротация начала работать. Потолок — MAX_ROTATIONS.
  let rotations = 0;
  let bonusAttempts = 0;
  // Субагентский запрос: при 429 пробуем ДРУГОЙ ключ пула, не меняя активный файл.
  let keyOverride = '';
  let keyFallbacks = 0;
  const failedChannelGroups = new Set();
  let stickyFp = '';              // отпечаток диалога для липкого спреда (KEY_STICKY_SPREAD)
  // Отказы Antigravity-канала Gemini плавающие: тот же клиент и та же модель за минуту
  // до и после проходят (замер 07.12.2026 на хабе друга). Повтор того же запроса с
  // задержкой реально вытягивает вызов, поэтому это не ошибка формата, а транзиент.
  let antigravityRetries = 0;
  const ANTIGRAVITY_BLOCK_RE = /unsupported client for Antigravity channel|requests are rejected upstream by Google|switch to an official API channel|missing a thought_signature/i;
  const triedKeys = new Set();
  const triedRateBalanceGroups = new Set();
  // Ownership belongs to an upstream attempt, not to the client request: retries
  // and hedges may overlap and must release exactly their own account lease.
  const releaseAttemptLease = (attemptReq) => {
    if (!attemptReq || !attemptReq.__rateBalanceLease) return;
    const lease = attemptReq.__rateBalanceLease;
    attemptReq.__rateBalanceLease = null;
    lease.release();
  };
  // 🔴 18.12.2026: `429 RPS limit exceeded, limit=5 (base=5)` — троттлинг вендора на
  // всплеск запросов. В exact-режиме (боевой путь front door) любой не-200 раньше
  // уходил клиенту без повтора, и OpenCode видел «Upstream request failed.». Тело
  // заморожено, модель и ключ те же — ждём и повторяем ТОТ ЖЕ запрос.
  const exactRateLimitExhausted = () => {
    log(`${req.method} ${reqPath} exact route: 429 RPS limit повторили ${exactRateLimitRetries} раз — отдаю клиенту`);
    if (res.headersSent) { try { res.destroy(); } catch {} return; }
    const error = { type: 'error', error: { type: 'rate_limit_error', code: 'rate_limit_exceeded',
      message: 'Rate limit exceeded. Retry later.' } };
    res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '5' });
    res.end(JSON.stringify(error));
  };
  let rotating = false;           // ждём ответа дашборда — новых попыток не пускаем
  // Удержание запроса, пока лежит путь до шлюза (см. DEFAULT_CFG.holdMs). Бюджет свой,
  // отдельно и от maxAttempts, и от ротации: он мерит не «сколько раз спросили», а
  // «сколько ждали сеть», и подаренные им попытки не должны выедать ретраи на 500.
  let holdLaunches = 0;
  let holdProbing = false;        // ждём, пока путь оживёт — сдаваться и пускать попытки нельзя
  // Пустой поток: заголовки от шлюза пришли, содержимое — нет. Пока `contentSent` false,
  // наружу ушли максимум пинги, значит попытку ещё можно переиграть незаметно для клиента.
  let contentSent = false;
  // ── Целостность ответа: поток Messages обязан закончиться `message_stop` ──────
  // Без этой проверки обрыв шлюза ПОСЛЕ первой дельты невидим по устройству: мы
  // честно пересылаем байты, апстрим кончается, мы закрываем ответ штатным `end()` —
  // и в наших логах нет ни строки, а человек видит `Connection closed mid-response`.
  // Замер 05.09 21:55: три агента подряд умерли так, при этом ни у keepalive, ни у
  // front-door не было ни ошибки, ни ухода клиента. Считаем по ВЫХОДНОМУ потоку и
  // держим хвост: событие SSE легко разрезается границей чанка.
  let sawStop = false;
  const exactTerminalTracker = createAnthropicSseTerminalTracker();
  let stopTail = '';
  // Какой блок содержимого открыт СЕЙЧАС: text | thinking | tool_use. Нужно ровно для
  // одного решения: можно ли вместо `event: ping` капнуть синтетическую дельту с пробелом
  // (пинги CC не считает содержимым, дельты считает). Пробел безопасен только в `text`:
  // в `thinking` он ломает подпись блока, в `tool_use` — JSON аргументов. Пока просто
  // пишем в строку пинга, чтобы измерить, ГДЕ случаются длинные паузы. Замера нет —
  // приёма не пишем.
  let openBlock = '';
  const BLOCK_START_RE = /"content_block":\{"type":"([a-z_]+)"/g;
  const noteStop = (buf) => {
    const s = stopTail + buf.toString('latin1');
    if (!sawStop) {
      if (exactMode) sawStop = exactTerminalTracker.feed(buf);
      else if (s.includes('message_stop')) sawStop = true;
    }
    // Состояние задаёт ПОСЛЕДНИЙ маркер в потоке: старт блока или его конец. Хвост даёт
    // перехлёст между чанками — событие SSE легко режется границей.
    let last = null;
    let m;
    BLOCK_START_RE.lastIndex = 0;
    while ((m = BLOCK_START_RE.exec(s)) !== null) last = { at: m.index, type: m[1] };
    const stopAt = s.lastIndexOf('content_block_stop');
    if (last && (stopAt < 0 || last.at > stopAt)) openBlock = last.type;
    else if (stopAt >= 0) openBlock = '';
    stopTail = s.slice(-256);
  };
  const noteTruncated = () => {
    if (sawStop) return false;
    if (exactMode) {
      stats.truncated = (stats.truncated || 0) + 1;
      ev.note('truncated');
      // ── Обрыв посреди вызова инструмента ─────────────────────────────────
      // 17.11 23:25 AgentRouter закрыл поток при открытом блоке `tool_use`:
      // ушло 16 КБ, `message_stop` не пришёл, и клиент выбросил вызов
      // («Partial stream dropped tool call(s) ['delegate_task']»), продолжив
      // ход как будто всё в порядке.
      //
      // 🪤 Соблазнительно отдать in-band `event: error` со словом retry. Так
      // делать НЕЛЬЗЯ: exact-режим обязан не синтезировать терминальные и
      // ошибочные события, иначе клиент считает обрезанный `tool_use` целым —
      // это ловит check-keepalive-exact-routing (aborted === true). Поэтому
      // единственное, что здесь можно и нужно, — назвать причину в логе, чтобы
      // потеря действия была видна человеку, а не выглядела тишиной.
      if (openBlock === 'tool_use') {
        log(`${req.method} ${reqPath} exact route: обрыв внутри tool_use (отдано ${sentBytes}Б) — вызов инструмента потерян, клиент должен повторить`);
      } else {
        log(`${req.method} ${reqPath} exact route: шлюз закрыл поток без message_stop, рву без досинтеза`);
      }
      if (openBlock === 'tool_use') ev.note('truncated_tool_use');
      if (!res.writableEnded && !res.destroyed) res.destroy(new Error('exact route truncated stream'));
      return true;
    }
    if (!contentSent) return false;
    stats.truncated = (stats.truncated || 0) + 1;
    ev.note('truncated');
    // Досинтез: вписываем пометку и закрываем поток корректно, чтобы сессия CC выжила.
    // Без этого клиент видит ECONNRESET, а с ним — обрезанный, но живой ответ.
    try {
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\\n\\n⚠️ ответ обрезан шлюзом"}}\n\n');
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":0}}\n\n');
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    } catch (e) { /* клиент уже ушёл */ }
    log(`${req.method} ${reqPath} 🔴 шлюз закрыл поток без message_stop: досинтез (отдано ${sentBytes}Б)`);
  };
  let emptyTimer = null;
  let emptyRetries = 0;
  let hedgeTimer = null;          // таймер мульти-дубля
  let preTimer = null;            // таймер отложенного пре-коммита (preCommitMs)
  let reqBody = Buffer.alloc(0);  // тело запроса (после ремапа)
  let rawBody = Buffer.alloc(0);  // тело КАК ПРИШЛО: нужно, чтобы переиграть ремап на другую модель
  let routeFixTried = false;      // подмену модели по ответу «нет такой модели» пробуем один раз
  // Пул наливки кончился — уходим на беспуловый фолбэк. РОВНО ОДИН раз на запрос:
  // если фолбэк сам отдаст 402, клиент получит честную ошибку, а не цикл.
  let poolDropTried = false;
  // Лечение отказа по подписи thinking-блока. Тоже РОВНО ОДИН раз на запрос:
  // упреждающая срезка (stripFakeThinking на входе) снимает поддельные подписи, а
  // сюда доходит редкий остаток — настоящая подпись чужого аккаунта. Режем тогда
  // все блоки подряд; не помогло — клиент получает честную ошибку, а не цикл.
  let thinkStripTried = false;
  let tgt = null;                 // результат remapHaiku
  let streaming = false;          // стримовый запрос (ранний SSE + identity)
  let noStreamSynth = false;      // NOSTREAM: наверх без стрима, SSE рисуем сами (jsonMessageToSse)
  let clientModel = '';           // модель, которую просил КЛИЕНТ (до ремапа) — см. rewriteModelJson
  let echoName = '';              // имя для ответа клиенту: clientModel + [1m]-инъекция (echoModelFor)
  let modelEchoDone = false;      // имя модели в ответе уже подменено (message_start)
  // Trusted exact mode exists only when front-door supplied both markers. Capture the
  // request-local model and transport once, consume the markers here, and never expose
  // either control header to a vendor.
  const routeFinalMarker = req.headers['x-route-final'] === '1';
  const routeExact = req.headers['x-route-exact'] === '1';
  const presentedRouteAuth = req.headers[localHopAuth.headerName];
  localHopAuth.strip(req.headers);
  let trustedRoute = false;
  let routeAuthChecked = false;
  const requireTrustedRoute = () => {
    if (!routeAuthChecked) {
      trustedRoute = localHopAuth.verify(presentedRouteAuth, 'frontdoor-to-keepalive');
      routeAuthChecked = true;
    }
    return trustedRoute;
  };
  const exactMode = routeFinalMarker && routeExact && requireTrustedRoute();
  const localAdapterCallerAllowed = !LOCAL_EXACT_ADAPTER || requireTrustedRoute();
  const routeFinalTrusted = routeFinalMarker && requireTrustedRoute();
  const routePrefixed = req.headers['x-route-prefixed'] === '1' && requireTrustedRoute();
  delete req.headers['x-route-final'];
  delete req.headers['x-route-exact'];
  delete req.headers['x-route-prefixed'];
  delete req.headers['x-route-tier'];
  delete req.headers[LOCAL_EXACT_ADAPTER_HEADER];
  let exactModel = '';
  let exactBody = null;
  let exactTransport = null;
  let exactPreconnectRetried = false;
  // 18.12.2026: вендор отвечает `429 RPS limit exceeded, limit=5` на всплеск запросов
  // (OpenCode шлёт ход за ходом). В exact-режиме любой не-200 раньше уходил клиенту
  // без повтора — и OpenCode показывал «Upstream request failed.». Тело заморожено,
  // модель и ключ те же: ждём и повторяем ТОТ ЖЕ запрос.
  let exactRateLimitRetries = 0;
  // 23.12.2026: Xingchi изредка отвечает на живой запрос 404 «Upstream request failed»
  // (одиночный блип площадки, не отсутствие модели: в каталоге модель есть, в соседних
  // окнах в ту же минуту 200). Front Door переводит любой 404 в `model_not_found`, и
  // Hermes пишет «Model '...' isn't available», не повторяя. Повторяем в exact-режиме
  // другим ключом пула, затем тем же, тот же замороженный запрос.
  let exactUpstream404Retries = 0;

  if (req.method === 'POST' && reqPath.replace(/\?.*$/, '') === '/__drain') return startDrain(res);
  if (!localAdapterCallerAllowed && !req.url.startsWith('/__')) {
    const body = JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'Local route authorization required.' } });
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  inflight += 1;
  res.on('close', () => { inflight -= 1; maybeExitAfterDrain(); });

  // Служебные пути: статус (health-check дашборда), состояние, runtime-конфиг.
  if (req.url.startsWith('/__')) {
    handleControl(req, res, req.url, presentedRouteAuth);
    return;
  }

  log(`>> ${req.method} ${reqPath} start`);
  stats.requests += 1;
  ev.note('req');

  // ФИКС 1 — count_tokens fallback: шлюз обычно 404-ит этот endpoint, CC читает
  // input_tokens с тела ошибки и падает на валидации модели (/model не работает).
  if (COUNT_TOKENS_FALLBACK && isCountTokens(req.method, reqPath)) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (aborted) return;
      const tokens = estimateTokens(Buffer.concat(chunks));
      log(`${req.method} ${reqPath} -> 200 (local estimate ${tokens})`);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ input_tokens: tokens }));
    });
    req.on('error', () => { aborted = true; if (!res.writableEnded) res.destroy(); });
    return;
  }

  if (CUSTOM_PROVIDER_ID === 'freegg' && !activeKeyNow()) {
    const body = JSON.stringify({ type: 'error', error: { type: 'authentication_error',
      message: 'No selected FreeGG key. Select an account key in the dashboard.' } });
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }

  const stopTimer = () => {
    if (sseTimer !== null) {
      clearTimeout(sseTimer);
      sseTimer = null;
    }
    if (preTimer !== null) {
      clearTimeout(preTimer);
      preTimer = null;
    }
    if (emptyTimer !== null) {
      clearTimeout(emptyTimer);
      emptyTimer = null;
    }
    if (jsonTimer !== null) { clearTimeout(jsonTimer); jsonTimer = null; }
    if (jsonTick !== null) { clearTimeout(jsonTick); jsonTick = null; }
    if (stallTimer !== null) { clearTimeout(stallTimer); stallTimer = null; }
  };

  // keepalive-тик на уровне запроса — работает и ДО прихода заголовков upstream,
  // и во время retry-пауз (в этом всё лечение TTFB/retry-дыр).
  const tick = () => {
    sseTimer = null;
    if (aborted || res.writableEnded) return;
    // model-echo придерживает начало потока до границы события (`\n\n`). Если пауза
    // случилась ПОСРЕДИ первого события, придержанное обязано уйти клиенту раньше
    // keepalive-вставки: иначе `tail` не знает о недописанном `data:`, тик считает
    // поток стоящим на границе и вставляет полное `event: ping` внутрь чужого
    // события (test-hedge F). Ждать границу дольше паузы всё равно нельзя — ради
    // косметики имени модели рвать поток нельзя, поэтому здесь эхо сдаётся.
    const heldEcho = flushSseEcho();
    if (heldEcho) { res.write(heldEcho); noteBytes(heldEcho); }
    const t = tail.toString('utf8');
    if (t.length === 0 || t.endsWith('\n\n')) {
      res.write(PING);
      tail = Buffer.concat([tail, Buffer.from(PING)]).slice(-4);
      keepalives += 1;
      stats.keepalives += 1;
      log(`${req.method} ${reqPath} keepalive ping #${keepalives}`
        + `${openBlock ? ` · открыт блок ${openBlock}` : ''}`);
    } else if (t.endsWith('\n')) {
      res.write(KEEPALIVE_COMMENT);
      tail = Buffer.concat([tail, Buffer.from(KEEPALIVE_COMMENT)]).slice(-4);
      keepalives += 1;
      stats.keepalives += 1;
      log(`${req.method} ${reqPath} keepalive mid-event #${keepalives}`
        + `${openBlock ? ` · открыт блок ${openBlock}` : ''}`);
    }
    sseTimer = setTimeout(tick, IDLE_MS);
  };
  const armTimer = () => {
    if (sseTimer !== null) clearTimeout(sseTimer);
    sseTimer = setTimeout(tick, IDLE_MS);
  };
  const noteBytes = (chunk) => {
    tail = Buffer.concat([tail, chunk.length > 4 ? chunk.subarray(chunk.length - 4) : chunk]).slice(-4);
  };

  // Отложенный пре-коммит (v1tusha): если через cfg.preCommitMs тишины апстрим
  // так и не прислал заголовки, открываем клиенту SSE-ответ и держим keepalive,
  // пока ретраи добиваются upstream. Если апстрим ответил раньше — коммит не нужен.
  const commitSSE = () => {
    preTimer = null;
    if (aborted || res.writableEnded || res.headersSent) return;
    clientSSE = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
    });
    if (res.socket) res.socket.setNoDelay(true);
    res.flushHeaders();
    armTimer();
    // 🪤 С этой секунды клиент ждёт на пингах — с неё же обязан тикать страж пустого
    // потока. Замер 05.09: страж взводился только из forward(), то есть по заголовкам
    // шлюза, а на kktoken они приходят и через 143с. Пока их нет, границы не было вовсе:
    // 18 запросов за смену пинговались дольше 180с, и один клиент бросил сам на 275-й
    // секунде с `Stream idle timeout - no chunks received`. Строк стража в логе при этом
    // ноль — он просто не был взведён.
    armEmptyGuard(null);
    ev.note('precommit');
    log(`${req.method} ${reqPath} пре-коммит SSE (${cfg.preCommitMs}ms тишины)`);
  };

  // ── То же для НЕ-стримового запроса: капаем пробел вместо пинга ───────────────
  // Пинг — событие SSE, в JSON-ответ его не вставить. Но ведущие пробелы перед
  // значением JSON легальны (RFC 8259 § 2), поэтому клиенту можно капать ' ' сколько
  // угодно: его байтовый таймер сбрасывается, а `JSON.parse` пробелы съедает.
  // Отдаём `Transfer-Encoding: chunked` (просто не ставим content-length) — иначе длину
  // пришлось бы знать заранее, а мы её ещё не знаем.
  const armJsonTick = () => {
    if (jsonTick !== null) clearTimeout(jsonTick);
    jsonTick = setTimeout(() => {
      jsonTick = null;
      if (aborted || res.writableEnded || !clientJSON) return;
      res.write(' ');
      jsonDrips += 1;
      if (jsonDrips === 1 || jsonDrips % 12 === 0) {
        log(`${req.method} ${reqPath} держу JSON пробелами, капель ${jsonDrips}`);
      }
      armJsonTick();
    }, IDLE_MS);
  };
  const commitJson = () => {
    jsonTimer = null;
    if (aborted || res.writableEnded || res.headersSent) return;
    clientJSON = true;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
    });
    if (res.socket) res.socket.setNoDelay(true);
    res.flushHeaders();
    res.write(' ');
    jsonDrips = 1;
    armJsonTick();
    ev.note('jsonhold');
    log(`${req.method} ${reqPath} пре-коммит JSON (${cfg.jsonHoldMs}ms тишины) — дальше пробелы, пока шлюз считает`);
  };
  // Отказ, когда JSON-ответ уже открыт: статус сменить нельзя, а писать объект ошибки с
  // кодом 200 нельзя тем более — клиент разберёт его как сообщение модели. Единственный
  // честный выход — обрыв: его Claude Code читает как сетевую ошибку и повторяет сам.
  const jsonHoldFail = (why) => {
    stopTimer();
    log(`${req.method} ${reqPath} JSON уже открыт (${jsonDrips} капель), отдать код ошибки нельзя: ${why} — рву соединение`);
    if (!res.writableEnded && !res.destroyed) res.destroy();
  };

  // Ошибка, когда клиенту уже отправлены SSE-заголовки: отдаём in-band `event: error`.
  const inbandError = (status, buf) => {
    stopTimer();
    if (aborted || res.writableEnded) return;
    let obj;
    if (status === 504 || status === 524) {
      // The HTTP status is authoritative even when the edge sent HTML. Once
      // SSE headers are committed, preserve that identity without vendor prose.
      obj = { type: 'error', error: { type: 'api_error', code: 'upstream_timeout',
        status_code: status, message: 'Upstream request timed out.' } };
    } else try {
      obj = JSON.parse((buf || Buffer.alloc(0)).toString('utf8'));
      if (!obj || !obj.error) throw 0;
    } catch (e) {
      obj = { type: 'error', error: { type: 'proxy_error', message: `upstream ${status}` } };
    }
    if (!obj.type) obj.type = 'error';
    res.write(`event: error\ndata: ${JSON.stringify(obj)}\n\n`);
    // Only the authenticated exact route can attest the actual HTTP timeout.
    // Vendor envelopes/headers are not allowed to supply this local evidence.
    if (exactMode && (status === 504 || status === 524)) {
      res.addTrailers({ 'x-abuse-hub-upstream-status': String(status) });
    }
    res.end();
  };

  // Подмена имени модели в SSE-потоке. Имя приходит один раз, в message_start —
  // первом событии. Чтобы не напороться на разрыв события между TCP-чанками,
  // придерживаем начало потока до границы события (`\n\n`), патчим ТОЛЬКО этот
  // префикс, а хвост чанка отдаём сырыми байтами и дальше не вмешиваемся вообще.
  // Важно резать по границе, а не гонять весь буфер через toString/Buffer.from:
  // многобайтный UTF-8 (кириллица) может быть разорван на стыке чанков, и
  // round-trip через строку испортил бы символ.
  const ECHO_MAX_HOLD = 65536;   // страховка: не придерживать поток бесконечно
  let echoBuf = null;
  const patchSseChunk = (chunk) => {
    if (exactMode || !MODEL_ECHO || modelEchoDone || !echoName) return chunk;
    echoBuf = echoBuf ? Buffer.concat([echoBuf, chunk]) : chunk;
    const boundary = echoBuf.indexOf('\n\n');
    if (boundary < 0) {
      // границы события всё ещё нет — ждём, но не дольше ECHO_MAX_HOLD
      if (echoBuf.length < ECHO_MAX_HOLD) return null;
      modelEchoDone = true;
      const raw = echoBuf; echoBuf = null;
      log(`${req.method} ${reqPath} model-echo: границы события нет в ${ECHO_MAX_HOLD}Б — отдаю как есть`);
      return raw;
    }
    modelEchoDone = true;
    const head = echoBuf.subarray(0, boundary + 2);
    const tailRaw = echoBuf.subarray(boundary + 2);
    echoBuf = null;
    const patched = Buffer.from(rewriteModelJson(head.toString('utf8'), echoName), 'utf8');
    return tailRaw.length ? Buffer.concat([patched, tailRaw]) : patched;
  };
  // Поток кончился, границы события так и не было — отдаём придержанное как есть.
  const flushSseEcho = () => {
    if (!echoBuf) return null;
    modelEchoDone = true;
    const raw = echoBuf; echoBuf = null;
    return raw;
  };

  // Фильтр пустого text-блока odyssey (см. makeEmptyTextFilter). Один на запрос, применяем
  // ПОСЛЕ model-echo к исходящим SSE-байтам. Гейт EMPTY_TEXT_FIX — только odyssey.
  const emptyTextFilter = EMPTY_TEXT_FIX ? makeEmptyTextFilter() : null;

  const forward = (status, headers, stream, attemptReq) => {
    const isSSE = /text\/event-stream/i.test(String(headers['content-type'] || ''));
    stats.byStatus[status] = (stats.byStatus[status] || 0) + 1;
    try {
      const m = JSON.parse((reqBody || Buffer.alloc(0)).toString('utf8')).model;
      if (typeof m === 'string') stats.byModel[m] = (stats.byModel[m] || 0) + 1;
    } catch (e) {}
    ev.note(status >= 200 && status < 300 ? 'ok' : 'err');
    log(`${req.method} ${reqPath} -> ${status}${isSSE ? ' (SSE)' : ''} ${Date.now() - started}ms`);

    // Клиенту уже отправлены заголовки (пре-коммит) — writeHead больше нельзя.
    if (clientSSE) {
      // Апстрим сжал ответ (игнорируя accept-encoding: identity) — сырые gzip-байты
      // в SSE-канале = мусор. Отдаём честную in-band ошибку (v1tusha).
      const enc = String(headers['content-encoding'] || '').toLowerCase();
      const compressed = enc !== '' && enc !== 'identity';
      // 2xx, но НЕ event-stream (апстрим отдал JSON/пустое на stream:true) —
      // сырые байты в SSE-канале = "malformed response (HTTP 200)". Отдаём in-band.
      if (status >= 200 && status < 300 && isSSE && !compressed) {
        if (res.socket) res.socket.setNoDelay(true);
        armEmptyGuard(stream);
        stream.on('data', (chunk) => {
          const patched = patchSseChunk(chunk);
          if (patched === null) return;      // придержали до границы события (model-echo)
          const out = emptyTextFilter ? emptyTextFilter.feed(patched) : patched;
          if (!out.length) return;           // всё удержано фильтром пустого text-блока
          if (!contentSent) { contentSent = true; clearEmptyGuard(); }
          armStall(stream, attemptReq);
          sentBytes += out.length;
          res.write(out);
          noteStop(out);
          noteBytes(out);
          armTimer();
        });
        stream.on('end', () => {
          releaseAttemptLease(attemptReq);
          const rest = flushSseEcho();
          if (rest) {
            const o = emptyTextFilter ? emptyTextFilter.feed(rest) : rest;
            if (o.length) { res.write(o); noteStop(o); noteBytes(o); }
          }
          if (emptyTextFilter) {
            const f = emptyTextFilter.end();
            if (f.length) { res.write(f); noteStop(f); noteBytes(f); }
          }
          stopTimer();
          noteTruncated();
          if (exactMode && !sawStop) return;
          if (!res.writableEnded) res.end();
        });
        stream.on('error', (err) => {
          const retried = retryEmptyStream(`обрыв до первого байта содержимого (${err.message})`, stream);
          releaseAttemptLease(attemptReq);
          // Обрыв ДО первого байта содержимого — не поломка ответа, а неудавшаяся
          // попытка: клиент видел только пинги, значит запрос можно переиграть.
          if (retried) return;
          stopTimer();
          ev.note('abort');
      log(`${req.method} ${reqPath} upstream stream error: ${err.message}`);
          if (!res.writableEnded && !res.destroyed) res.destroy(err);
        });
      } else if (noStreamSynth && status >= 200 && status < 300 && !compressed) {
        // NOSTREAM: шлюз отдал готовый JSON вместо потока (justwoker, 06.10) - это НЕ ошибка,
        // а нормальный ответ шлюза со сломанной потоковой отдачей. Разворачиваем в SSE сами;
        // без этой ветки клиент получил бы in-band error на живом ответе.
        const nb = [];
        stream.on('data', (c) => nb.push(c));
        stream.on('end', () => {
          if (aborted || res.writableEnded) return;
          const raw = Buffer.concat(nb);
          const sse = jsonMessageToSse(raw.toString('utf8'), echoName);
          if (!sse) { inbandError(status, raw); return; }
          const sseBuf = Buffer.from(sse, 'utf8');
          log(`${req.method} ${reqPath} NOSTREAM: JSON ${status} развёрнут в SSE (${sseBuf.length}Б)`);
          contentSent = true;
          sentBytes += sseBuf.length;
          res.write(sseBuf);
          noteStop(sseBuf);
          noteBytes(sseBuf);
          stopTimer();
          if (!res.writableEnded) res.end();
        });
        stream.on('error', () => inbandError(status, Buffer.alloc(0)));
      } else {
        // не-2xx после исчерпания ретраев / сжатый поток → in-band SSE-ошибка
        const ec = [];
        stream.on('data', (c) => ec.push(c));
        stream.on('end', () => {
          if (compressed) {
            inbandError(status, Buffer.from(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `шлюз сжал поток (${enc}) вопреки accept-encoding: identity` } })));
          } else {
            inbandError(status, Buffer.concat(ec));
          }
        });
        stream.on('error', () => inbandError(status, Buffer.alloc(0)));
      }
      return;
    }

    // Обычный путь (ранний SSE не применялся): как в оригинале.
    // Апстрим отдаёт не-stream JSON как text/plain; CC v2 SDK требует
    // application/json для парсинга — переписываем content-type для /v1/messages.
    let hdrs = headers;
    if (!isSSE && /\/v1\/messages/.test(reqPath)) {
      const ct = String(headers['content-type'] || '');
      if (/^text\/plain/i.test(ct)) {
        hdrs = Object.assign({}, headers, { 'content-type': ct.replace(/^text\/plain/i, 'application/json') });
      }
    }

    // NOSTREAM (пре-коммита не было): клиент просил поток, а шлюз отдал готовый JSON.
    // Отдаём под text/event-stream нарисованный SSE - как JSON его разберёт только
    // не-стримовый клиент, а Claude Code стримит всегда.
    if (!isSSE && noStreamSynth) {
      const nb = [];
      stream.on('data', (c) => nb.push(c));
      stream.on('end', () => {
        if (aborted || res.writableEnded || res.destroyed) return;
        const raw = Buffer.concat(nb);
        const sse = (status >= 200 && status < 300) ? jsonMessageToSse(raw.toString('utf8'), echoName) : null;
        if (!sse) {                       // не сообщение или отказ - отдаём как есть, прежним поведением
          if (!res.headersSent) res.writeHead(status, hdrs);
          if (!res.writableEnded) res.end(raw);
          return;
        }
        if (!res.headersSent) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
          });
        }
        const sseBuf = Buffer.from(sse, 'utf8');
        log(`${req.method} ${reqPath} NOSTREAM: JSON ${status} развёрнут в SSE (${sseBuf.length}Б)`);
        contentSent = true;
        sentBytes += sseBuf.length;
        res.write(sseBuf);
        noteStop(sseBuf);
        noteBytes(sseBuf);
        stopTimer();
        if (!res.writableEnded) res.end();
      });
      stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
      return;
    }
    if (!isSSE) {
      // Не-stream ответ: тело целиком уже в буфере (forwardBuffered), можно
      // подменить имя модели и пересчитать content-length.
      const bufs = [];
      stream.on('data', (c) => bufs.push(c));
      stream.on('end', () => {
        if (res.writableEnded || res.destroyed) return;
        let body = Buffer.concat(bufs);
        // Сжатое тело (gzip/zstd/br) — только сквозняком: toString('utf8') по бинарю
        // подменяет невалидные байты на U+FFFD и клиент получает битый архив.
        if (!exactMode && MODEL_ECHO && echoName && !isCompressedBody(hdrs) && /json/i.test(String(hdrs['content-type'] || ''))) {
          const patched = Buffer.from(rewriteModelJson(body.toString('utf8'), echoName), 'utf8');
          if (patched.length !== body.length) hdrs = Object.assign({}, hdrs, { 'content-length': String(patched.length) });
          body = patched;
        }
        // 🪤 `content-length` и `transfer-encoding` вместе — невалидная пара (RFC 9112
        // §6.2), и HTTP-парсер Node роняет её как `HPE_INVALID_CONTENT_LENGTH`.
        // Как ловилось (12.09): `/model agentrouter/gpt-6-astra` отвечал 502
        // «front-door → agentrouter: HPE_INVALID_CONTENT_LENGTH», хотя прямой запрос к
        // :20133 давал 200. Разницу делает заголовок `x-route-prefixed` от front-door:
        // с ним gpt-модель уходит на конвертер :20132, а тот отдаёт ответ **chunked**
        // (длину он в момент заголовков не знает). Тело мы здесь буферизуем целиком и
        // дописываем `content-length` — так в одном ответе оказывались оба заголовка.
        // Длина у нас теперь точная, поэтому chunked снимаем: он взаимоисключающий.
        if (hdrs['content-length'] && (hdrs['transfer-encoding'] || hdrs['Transfer-Encoding'])) {
          hdrs = Object.assign({}, hdrs);
          delete hdrs['transfer-encoding'];
          delete hdrs['Transfer-Encoding'];
        }
        // JSON-ответ уже открыт пробелами — заголовки писать нельзя, дописываем тело.
        // Пробелы перед значением легальны, поэтому клиент разберёт это как обычный JSON.
        if (clientJSON) {
          if (status < 200 || status >= 300 || isCompressedBody(hdrs)) {
            // Падение конвертации (400 content-blocked, отказ схемы инструмента) приходит
            // МЕДЛЕННО: AgentRouter отвечает 400 через 16-58 с, а пре-коммит пробелов
            // срабатывает на 15-й. Статус к этому моменту уже отправлен клиенту.
            // 🪤 Дописать объект ошибки в открытый JSON нельзя: клиент читает тело ответа
            // 200 как СООБЩЕНИЕ модели. Живой случай 30.11.2026: «body is JSON but not a
            // Message», запрос не повторяется, а причина видна только в логе. Поэтому
            // причина пишется сюда, а клиенту отдаётся обрыв — Claude Code читает его как
            // сетевую ошибку и ретраит сам (контракт jsonHoldFail выше).
            let upstreamError = null;
            try {
              const parsed = JSON.parse(String(body || '').toString('utf8'));
              if (parsed && parsed.error) upstreamError = parsed;
            } catch { /* тело не JSON — в обрыв уходит только код статуса */ }
            const detail = upstreamError
              ? `: ${String(upstreamError.error.message || upstreamError.error.type || '').slice(0, 160)}`
              : '';
            return jsonHoldFail(`апстрим ответил ${status}${isCompressedBody(hdrs) ? ' сжатым телом' : ''}${detail}`);
          }
          stopTimer();
          log(`${req.method} ${reqPath} дописываю тело в открытый JSON (${jsonDrips} капель, ${body.length}Б)`);
          res.end(body);
          return;
        }
        res.writeHead(status, hdrs);
        res.end(body);
      });
      stream.on('error', (err) => {
        if (clientJSON) return jsonHoldFail(`обрыв тела: ${err.message}`);
        ev.note('abort');
      log(`${req.method} ${reqPath} upstream stream error: ${err.message}`);
        if (!res.writableEnded && !res.destroyed) res.destroy(err);
      });
      return;
    }

    // 🪤 Зеркальный случай: клиент просил JSON, мы уже открыли его пробелами, а шлюз
    // ответил `text/event-stream`. Дальше стоит writeHead — второй раз его звать нельзя,
    // это `ERR_HTTP_HEADERS_SENT`, а обработчика uncaughtException в файле нет, то есть
    // упал бы весь прокси. Отдаём обрыв: сырые SSE-байты в JSON-канале клиент всё равно
    // не разберёт.
    if (clientJSON) {
      return jsonHoldFail('шлюз ответил потоком на не-стримовый запрос');
    }
    res.writeHead(status, hdrs);
    if (res.socket) res.socket.setNoDelay(true);
    res.flushHeaders();
    armTimer();
    // Заголовки SSE ушли клиенту — с этого момента канал открыт ровно так же, как после
    // пре-коммита. Отмечаем это явно: иначе переигровка пустого потока попыталась бы
    // писать заголовки второй раз, а отказ ушёл бы обрывом сокета вместо in-band ошибки.
    clientSSE = true;
    armEmptyGuard(stream);

    stream.on('data', (chunk) => {
      const patched = patchSseChunk(chunk);
      if (patched === null) return;        // придержали до границы события (model-echo)
      const out = emptyTextFilter ? emptyTextFilter.feed(patched) : patched;
      if (!out.length) return;             // всё удержано фильтром пустого text-блока
      if (!contentSent) { contentSent = true; clearEmptyGuard(); }
      armStall(stream, attemptReq);
      sentBytes += out.length;
      res.write(out);
      noteStop(out);
      noteBytes(out);
      armTimer();
    });
    stream.on('end', () => {
      releaseAttemptLease(attemptReq);
      const rest = flushSseEcho();
      if (rest) {
        const o = emptyTextFilter ? emptyTextFilter.feed(rest) : rest;
        if (o.length) { res.write(o); noteStop(o); noteBytes(o); }
      }
      if (emptyTextFilter) {
        const f = emptyTextFilter.end();
        if (f.length) { res.write(f); noteStop(f); noteBytes(f); }
      }
      stopTimer();
      const truncated = noteTruncated();
      if (!truncated) res.end();
    });
    stream.on('error', (err) => {
      const retried = retryEmptyStream(`обрыв до первого байта содержимого (${err.message})`, stream);
      releaseAttemptLease(attemptReq);
      if (retried) return;
      stopTimer();
      ev.note('abort');
      log(`${req.method} ${reqPath} upstream stream error: ${err.message}`);
      if (!res.writableEnded && !res.destroyed) res.destroy(err);
    });
  };

  const settle = (r, releaseLease = true) => {
    if (releaseLease) releaseAttemptLease(r);
    winner = r;
    finished = true;
    for (const x of activeSet) {
      if (x !== r && !x.destroyed) {
        try { x.destroy(); } catch (e) {}
      }
    }
    // Победитель остаётся в activeSet: на обрыв клиента его тоже надо рвать.
    activeSet.clear();
    if (!r.destroyed) activeSet.add(r);
    // Пишем ИМЕННО кто победил: без этого мульти-запрос настраивается наугад. `первый` = дубли
    // не нужны, `мульти-запрос`/`ретрай` = спасли. Агрегат — в stats.winBy (GET /__state).
    const wKind = r.__kind || 'первый';
    stats.winBy[wKind] = (stats.winBy[wKind] || 0) + 1;
    const took = Date.now() - started;
    // В историю идёт только победитель: убитый дубль показал бы не скорость шлюза, а
    // цифру мульти-запроса, а сдохшая попытка — таймаут. Пишем здесь, а не в forward(), потому
    // что forward для буферизованных ответов вызывается уже после дренажа тела.
    noteLatency(took);
    log(`${req.method} ${reqPath} winner: ${wKind} (попытка #${r.__attempt || 1} из ${launched}) за ${took}ms`);
  };
  const giveUp = (why) => {
    for (const attemptReq of activeSet) releaseAttemptLease(attemptReq);
    finished = true;
    stats.errors += 1;
    for (const x of activeSet) {
      if (!x.destroyed) { try { x.destroy(); } catch (e) {} }
    }
    activeSet.clear();
    ev.note('err');
    log(`${req.method} ${reqPath} все попытки исчерпаны: ${why}`);
    if (clientJSON) {
      jsonHoldFail(why);
    } else if (clientSSE) {
      inbandError(502, Buffer.from(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: `upstream: ${why}` } })));
    } else if (!res.headersSent) {
      // Форма отказа важнее его текста. `502 proxy_error` Claude Code читает как
      // окончательную поломку и убивает подагента на месте; `529 overloaded_error` —
      // как «шлюз занят», повторяет сам с отступом и переживает простой длиннее нашего
      // окна удержания. Смысл тела не меняется: причина остаётся в message.
      // Денег это не стоит: сюда мы попадаем, только когда ни одна попытка не дала байт,
      // то есть повторять клиенту предлагается запрос, за который никто не платил.
      res.writeHead(529, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '5' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `upstream: ${why}` } }));
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };
  // ── Удержание запроса, пока лежит путь ───────────────────────────────────────
  // Работает ТОЛЬКО в зоне «клиенту не ушло ни байта содержимого». Отдельного флага для
  // этого не нужно: как только победитель выбран, стоит `finished`, а attemptDone
  // из-под `finished` не зовётся вообще — значит сюда попадают лишь запросы, у которых
  // наружу ушли максимум SSE-заголовки пре-коммита и пинги. Такой запрос можно переиграть
  // незаметно для клиента. Поток, в который уже уехали дельты, переиграть нельзя: пришлось
  // бы дописывать чужую генерацию, а при включённом thinking там ещё и подпись блока.
  const holdLeftMs = () => cfg.holdMs - (Date.now() - started);
  const canHold = () => cfg.holdMs > 0 && !finished && !aborted && !rotating
    && holdLaunches < HOLD_MAX_LAUNCHES && holdLeftMs() > 1000;
  const holdRetry = (why) => {
    const t = tgt || {
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
    };
    const wait = HOLD_BACKOFF_MS[Math.min(holdLaunches, HOLD_BACKOFF_MS.length - 1)];
    holdLaunches += 1;
    stats.holds += 1;
    holdProbing = true;
    log(`${req.method} ${reqPath} удержание #${holdLaunches}: ${why} — жду путь до ${t.hostname}, `
      + `в запасе ${Math.round(holdLeftMs() / 1000)}с`);
    const attempt = () => {
      if (finished || aborted) { holdProbing = false; return; }
      probePath(t.hostname, t.port, (alive) => {
        if (finished || aborted) { holdProbing = false; return; }
        if (!alive) {
          if (holdLeftMs() <= 1000) {
            holdProbing = false;
            giveUp(`${why} (путь до ${t.hostname} не ожил за ${cfg.holdMs}мс удержания)`);
            return;
          }
          setTimeout(attempt, 1500);
          return;
        }
        holdProbing = false;
        bonusAttempts += 1;
        ev.note('hold');
        log(`${req.method} ${reqPath} путь до ${t.hostname} жив — повторяю (удержание #${holdLaunches})`);
        makeUpstream('удержание');
      });
    };
    setTimeout(attempt, wait);
  };
  // ── Пустой поток: заголовки есть, содержимого нет ────────────────────────────
  // Отдельно от удержания, потому что и симптом другой: путь жив, шлюз ответил, но
  // ничего не генерирует. Пока наружу ушли только пинги, попытку можно переиграть —
  // для этого приходится «расстраховаться»: победитель, не давший ни байта, победителем
  // не является, и гонка продолжается с чистого листа.
  const clearEmptyGuard = () => {
    if (emptyTimer !== null) { clearTimeout(emptyTimer); emptyTimer = null; }
  };
  const retryEmptyStream = (why, stream) => {
    clearEmptyGuard();
    if (exactMode || rateBalance.enabled) return false;
    if (contentSent || aborted || cfg.emptyStreamMs <= 0) return false;
    if (emptyRetries >= EMPTY_MAX_RETRIES) return false;
    emptyRetries += 1;
    const replacedAttempts = [...activeSet];
    for (const attemptReq of replacedAttempts) releaseAttemptLease(attemptReq);
    try { if (stream && !stream.destroyed) stream.destroy(); } catch (e) { /* уже мёртв */ }
    for (const x of activeSet) { x.__retired = true; try { x.destroy(); } catch (e) { /* уже мёртв */ } }
    activeSet.clear();
    finished = false;          // победителя не было: то, что пришло, содержимого не несёт
    winner = null;
    bonusAttempts += 1;        // переигровка пустого потока не съедает бюджет ретраев
    stats.retries += 1;
    ev.note('empty');
    log(`${req.method} ${reqPath} пустой поток #${emptyRetries}: ${why} — переигрываю запрос`);
    makeUpstream('пустой поток');
    return true;
  };
  // Поток встал посреди ответа: переиграть нельзя, но висеть вечно — хуже, чем ошибка.
  // Взводится и перевзводится на КАЖДОМ байте содержимого, поэтому живой поток его не
  // видит вообще.
  const armStall = (stream, attemptReq) => {
    if (cfg.stallMs <= 0) return;
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (aborted || res.writableEnded) return;
      stopTimer();
      ev.note('stall');
      releaseAttemptLease(attemptReq);
      if (exactMode) {
        const error = new Error(`exact route upstream stream stalled ${cfg.stallMs}ms mid-response`);
        log(`${req.method} ${reqPath} exact route: поток встал на ${cfg.stallMs}мс, рву upstream/downstream без синтетического события`);
        try { if (stream && !stream.destroyed) stream.destroy(error); } catch (e) { /* сокет уже мёртв */ }
        if (!res.writableEnded && !res.destroyed) res.destroy(error);
        return;
      }
      log(`${req.method} ${reqPath} поток встал: ${cfg.stallMs}мс без байт после начала ответа — отдаю in-band overloaded_error вместо голого обрыва`);
      // 🎯 Голый обрыв подвешивал субагента навсегда: CC, уже получивший часть
      // содержимого, не ретраит ход по молчанию, агент стоит на 0 tok (29.10, три
      // flex-агента). `overloaded_error` — каноничный повторяемый класс: клиент
      // узнаёт об отказе сразу и переигрывает ход сам.
      const obj = { type: 'error', error: { type: 'overloaded_error', message: `upstream stream stalled ${Math.round(cfg.stallMs / 1000)}s mid-response` } };
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`event: error\ndata: ${JSON.stringify(obj)}\n\n`);
          res.end();
        }
      } catch (e) { /* сокет уже мёртв */ }
      try { if (stream && !stream.destroyed) stream.destroy(); } catch (e) { /* уже мёртв */ }
    }, cfg.stallMs);
  };
  const armEmptyGuard = (stream) => {
    if (cfg.emptyStreamMs <= 0) return;
    clearEmptyGuard();
    emptyTimer = setTimeout(() => {
      emptyTimer = null;
      if (contentSent || aborted) return;
      if (!retryEmptyStream(`${cfg.emptyStreamMs}мс без единого байта содержимого`, stream)) {
        log(`${req.method} ${reqPath} пустой поток: переигрывать больше нечем (лимит ${EMPTY_MAX_RETRIES}) — жду шлюз как есть`);
      }
    }, cfg.emptyStreamMs);
  };
  const attemptDone = (r, why, delayMs) => {
    releaseAttemptLease(r);
    activeSet.delete(r);
    if (finished || aborted) return;
    if (rateBalance.enabled) { giveUp(why); return; }
    // Бюджет ВРЕМЕНИ на повторы — см. DEFAULT_CFG.retryBudgetMs. Повтор после дорогого
    // отказа клиент уже не дождётся: `524` приходит через ~100 с, три попытки давали
    // 381 с при нуле содержимого.
    // 🪤 Удержание здесь НЕ отключаем: оно вытаскивает больше запросов, чем ретрай
    // (за сутки 352 против 91), и работает по другой причине — лежащему пути, а не
    // медленному origin. Гасим только повтор.
    const spentMs = Date.now() - started;
    const overBudget = cfg.retryBudgetMs > 0 && spentMs > cfg.retryBudgetMs;
    if (!overBudget && launched < cfg.maxAttempts + bonusAttempts) {
      stats.retries += 1;
      log(`${req.method} ${reqPath} -> повтор/копия #${launched + 1} через ${delayMs}ms (${why})`);
      setTimeout(() => { if (!aborted && !finished) makeUpstream('ретрай'); }, delayMs);
      return;
    }
    if (overBudget && launched < cfg.maxAttempts + bonusAttempts) {
      stats.budgetStops = (stats.budgetStops || 0) + 1;
      log(`${req.method} ${reqPath} бюджет повторов исчерпан: ${Math.round(spentMs / 1000)}с > `
        + `${Math.round(cfg.retryBudgetMs / 1000)}с — не переигрываю, отдаю отказ клиенту (${why})`);
      // 🔬 Разборный дамп (11.09): тело запроса, убившего бюджет ретраев, — на диск.
      // Синтетические пробы любой формы (110k токенов, все беты, cache_control) летают,
      // а реальные запросы новых окон стабильно умирают 60с→502; без тела не найти убийцу.
      dumpFailBody('budget', reqBody);
    }
    if (activeSet.size === 0) {
      // Удержание уже идёт (его начала другая попытка) — она же и доведёт запрос.
      if (holdProbing) return;
      // Бюджет попыток кончился — но, возможно, кончился он не потому, что шлюз отказал, а
      // потому что лежал путь. Держим клиента пингами и ждём сеть, вместо того чтобы
      // убивать сессию через пять секунд.
      if (canHold()) { holdRetry(why); return; }
      giveUp(why);
    }
  };

  // Подмена аккаунта и повтор запроса. Зовётся только из ветки ответа шлюза, когда
  // тот отказал по деньгам или ключу (rotateReason). Ключ, на котором прилетел
  // отказ, передаём дашборду: по нему он и дедупит параллельные просьбы от
  // нескольких сессий Orca, сидящих на одном аккаунте.
  // onFail — отдать клиенту исходную ошибку: подменять нечем, врать нельзя.
  const tryRotate = (r, reason, buf, status, key, onFail) => {
    activeSet.delete(r);
    rotating = true;
    const body = buf.toString('utf8');
    const need = neededUsd(body);
    const left = leftUsd(body);
    const mask = key ? '***' + key.slice(-6) : '?';
    stats.rotations += 1;
    log(`${req.method} ${reqPath} ${status} «${reason}» на ${mask}`
      + `${need != null ? `, шлюз просит $${need}` : ''}${left != null ? `, осталось $${left}` : ''}`
      + ` — прошу дашборд подменить аккаунт`);
    askRotate({ reason, fromKey: key || null, needUsd: need, leftUsd: left, model: clientModel || '' }).then((rot) => {
      rotating = false;
      if (finished || aborted) return;
      if (rot && rot.ok) {
        rotations += 1;
        ev.note('rotate');
        bonusAttempts += 1;   // ротация не должна съедать бюджет ретраев
        // 🪤 25.12.2026: keyOverride — это ключ пула, закреплённый за ЗАПРОСОМ
        // (group-route, 429-fallback). Ротация денег меняет активный ключ на диске,
        // но закреплённый ключ перекрывал activeKeyNow() и повтор уходил на тот же
        // отказавший аккаунт: пять «ротаций» на один и тот же F2FCpW с одной и той
        // же ошибкой $0.108. Сбрасываем — следующая попытка читает свежий активный
        // ключ (а если модели нет в его группе, 503-ветка сама возьмёт ключ пула).
        keyOverride = '';
        log(`${req.method} ${reqPath} ротация #${rotations}: → ${rot.email || rot.mask || '?'}`
          + `${rot.already ? ' (ключ уже сменил параллельный запрос)' : ''} — повторяю запрос`);
        makeUpstream('после ротации');
        return;
      }
      // 'disabled' — тумблер выключен, это осознанный выбор пользователя, а не сбой.
      // 'pool-dry' — в пуле нет живого аккаунта с деньгами; человек должен это узнать.
      const err = (rot && rot.error) || 'нет ответа дашборда';
      log(`${req.method} ${reqPath} ротация не состоялась (${err}) — отдаю ${status} клиенту`);
      onFail();
    }).catch((e) => {
      rotating = false;
      if (finished || aborted) return;
      log(`${req.method} ${reqPath} ротация упала: ${e.message} — отдаю ${status} клиенту`);
      onFail();
    });
  };

  // Мульти-запрос-дубль: если через cfg.hedgeMs апстрим всё ещё молчит (нет даже заголовков),
  // запускаем ПАРАЛЛЕЛЬНУЮ попытку. Победит тот, кто ответит первым — остальных рвём.
  // Дублей не больше cfg.maxHedges: своим счётчиком, а не бюджетом maxAttempts, иначе
  // мульти-запросы выедали попытки и на транзиентную 500 ретраить было уже нечем.
  const scheduleHedge = () => {
    if (rateBalance.enabled || exactMode) return;
    if (cfg.hedgeMs <= 0 || cfg.maxHedges <= 0 || finished || aborted || hedgeTimer !== null) return;
    if (launched >= cfg.maxAttempts) return;
    if (hedgesLaunched >= cfg.maxHedges) return;
    // Авто-отключение: при загрузке пула >75% дубли не летят — они только жгут сокеты.
    // Типичная ситуация: пачка параллельных агентов. Одинокую сессию не трогает.
    const ps = poolSnapshot();
    if (ps.active + ps.queued > ps.max * 0.75) {
      stats.hedgeSuppressed = (stats.hedgeSuppressed || 0) + 1;
      return;
    }
    hedgeTimer = setTimeout(() => {
      hedgeTimer = null;
      if (finished || aborted) return;
      log(`${req.method} ${reqPath} мульти-запрос: тишина ${Date.now() - started}ms, пускаю дубль #${launched + 1}`);
      stats.hedges += 1;
      hedgesLaunched += 1;
      makeUpstream('мульти-запрос');
      scheduleHedge();
    }, cfg.hedgeMs);
  };

  const makeUpstream = (kind) => {
    if (finished || aborted) return;
    if (launched >= cfg.maxAttempts + bonusAttempts) {
      // Тот же выбор, что в attemptDone: прежде чем сдаваться, проверить, не лежит ли
      // просто путь. Сюда попадаем, когда бюджет выели параллельные дубли.
      if (activeSet.size === 0 && !holdProbing) {
        if (canHold()) holdRetry('попытки исчерпаны');
        else giveUp('попытки исчерпаны');
      }
      return;
    }
    launched += 1;
    const attempt = launched;
    const kindLabel = kind || 'первый';
    const body = exactMode ? exactBody : reqBody;
    const t = exactMode
      ? exactTransport
      : (tgt || { requester: upRequester, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), base: upBase, host: upstream.host });
    if (exactMode) {
      try { assertExactAttemptModel(body, exactModel); }
      catch (error) { giveUp(error.message); return; }
    }
    const headers = Object.assign({}, req.headers, { host: t.host });
    localHopAuth.strip(headers);
    if (isLocalExactAdapterTransport(t)) {
      headers[localHopAuth.headerName] = trustedKeepaliveAdapterAuth();
    }
    if (exactMode && isLocalExactAdapterTransport(t)) {
      headers[LOCAL_EXACT_ADAPTER_HEADER] = '1';
    } else {
      delete headers[LOCAL_EXACT_ADAPTER_HEADER];
    }
    // WAF agentrouter пускает только запросы, похожие на Claude Code: смотрит на
    // user-agent (`claude-cli/…` → 200, `curl/8.0` → 401 "unauthorized client detected",
    // проверено 2026-08-16). Живой CC эти заголовки присылает сам, поэтому подставляем
    // ТОЛЬКО отсутствующие — свои значения клиента не перебиваем. Мирроринг CC_HEADERS
    // из agentrouter-proxy.js: там та же защита, но для gpt-конвертера.
    for (const [k, v] of Object.entries(CC_FALLBACK_HEADERS)) {
      if (!headers[k]) headers[k] = v;
    }
    // Активный ключ agentrouter из ar-active-key.txt (смена на лету): перекрываем
    // клиентский AUTH_TOKEN-заглушку реальным ключом из файла.
    // Он же — `fromKey` для авторотации: дашборду нужно знать, на КАКОМ аккаунте
    // прилетел отказ. Читается на каждую попытку, поэтому попытка после ротации
    // уезжает уже с новым ключом сама, без перезапуска прокси.
    // 🎯 Файла нет (шлюз не активирован) - ключ берётся из пула аккаунтов: без этого
    // уходил клиентский токен чужого шлюза и приходил `401 This API key is not valid`.
    let sentKey = '';
    let attemptLease = null;
    {
      const preferredKey = activeKeyNow();
      attemptLease = rateBalance.enabled ? rateBalance.acquire(triedRateBalanceGroups, preferredKey) : null;
      if (rateBalance.enabled && !attemptLease) {
        finished = true;
        stats.errors += 1;
        stopTimer();
        const retryMs = rateBalance.nearestRetryMs();
        const error = { type: 'rate_limit_error', code: 'rate_limit_exceeded',
          message: 'All provider accounts are temporarily cooling down.' };
        const responseHeaders = { 'content-type': 'application/json; charset=utf-8' };
        if (retryMs != null) {
          error.retry_after_ms = Math.max(0, Math.round(retryMs));
          responseHeaders['retry-after'] = String(Math.max(0, Math.ceil(retryMs / 1000)));
        }
        const responseBody = Buffer.from(JSON.stringify({ type: 'error', error }));
        responseHeaders['content-length'] = String(responseBody.length);
        if (!res.headersSent) {
          res.writeHead(429, responseHeaders);
          res.end(responseBody);
        } else if (clientSSE) {
          inbandError(429, responseBody);
        } else if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      const arKey = (attemptLease && attemptLease.key) || keyOverride || spreadKey(triedKeys) || preferredKey;
      if (arKey) {
        sentKey = arKey;
        triedKeys.add(arKey);
        headers.authorization = `Bearer ${arKey}`;
        headers['x-api-key'] = arKey;
        // Конвертер :20132 берёт ключ из ar-active-key.txt и заголовок игнорирует.
        // Значит разовый ключ пула (фолбэк Gemini на аккаунт другой группы) до вендора
        // не доехал бы. Передаём его отдельным заголовком, который конвертер читает
        // ПЕРВЫМ; наверх он не уходит — конвертер собирает заголовки с нуля.
        if (keyOverride && keyOverride === arKey) headers['x-ar-key'] = arKey;
      }
    }
    // Длину тела пересчитываем ВСЕГДА, а не только при ремапе. Тело меняет не один
    // ремап: срезка context_management/output_config укорачивает и passthrough-запросы
    // (голая glm-5.3 от CC — ремапа нет, tgt=null), а Node отправляет заголовок со
    // СТАРОЙ длиной — шлюз ждёт недостающие ~100 байт до своего 60с-таймаута nginx
    // и отвечает 502. 🪤 11.09, живой бой: так лежали все новые окна с прямым
    // glm-5.3[1m] после фикса срезки полей; контрольные пробы проходили, потому что
    // уходили с суффиксом [1m] → через ремап → с пересчётом. Воспроизведено
    // replay.js с завышенным CL_DELTA: 62с → 502 nginx, один-в-один симптом.
    // Мы всегда шлём upReq.end(body) с полным буфером — верная длина известна
    // в каждом пути. transfer-encoding с клиента снимаем: с явным content-length
    // фрейминг определяется длиной, двойное указание недопустимо.
    headers['content-length'] = Buffer.byteLength(body);
    delete headers['transfer-encoding'];
    // Просим апстрим НЕ кодировать ответ — и для стрима (gzip-мусор в SSE-канале
    // после раннего SSE/мульти-запроса ломает поток, v1tusha), и для обычных запросов: тело
    // нужно читать как текст (MODEL_ECHO, проверка на пустой 200, isTransientBody).
    // Клиентский `accept-encoding: zstd` не пробрасываем: если шлюз всё же сожмёт,
    // тело уйдёт клиенту байт-в-байт (isCompressedBody), но уже без эха модели.
    headers['accept-encoding'] = 'identity';
    // Заполняется traceConn сразу после создания запроса (событие `socket` Node отдаёт
    // через nextTick, поэтому успеваем подписаться). Нужен внутри колбэка ответа.
    let ctrace = null;
    // Начало попытки: по нему колбэк отличает мгновенный отказ канала от медленной
    // перегрузки (см. isFastFail5xx). Момент старта — здесь, а не в колбэке ответа:
    // в цену попытки входит и установка соединения.
    const attemptT0 = Date.now();
    // Простой больше порога - край уже закрыл keep-alive соединение. Гасим свободные
    // сокеты ДО запроса, иначе он возьмёт мёртвый из пула и провисит до таймаута.
    if (IDLE_FLUSH_MS > 0 && lastUpAt) {
      const idleMs = Date.now() - lastUpAt;
      if (idleMs > IDLE_FLUSH_MS) {
        const flushed = flushFreeSockets(t.requester);
        if (flushed) log(`${req.method} ${reqPath} простой ${Math.round(idleMs / 1000)}с — сброшено свободных сокетов: ${flushed} (attempt ${attempt})`);
      }
    }
    const upReq = t.requester({
      hostname: t.hostname,
      port: t.port,
      method: req.method,
      path: t.base + reqPath,
      headers: headers,
      agent: agentFor(t.requester),
      timeout: cfg.upstreamTimeoutMs,
    }, (upRes) => {
      const status = upRes.statusCode;
      // Отпечаток ключа, которым реально ушёл запрос: front-door кладёт его в журнал
      // (`ak`), и балансовый фолбэк Inferway считает расход ПО АККАУНТУ, а не по всему
      // пулу. Пишем хеш, а не кусок ключа: заголовок уезжает и клиенту.
      if (sentKey && !res.headersSent) {
        try { res.setHeader('x-actual-key', crypto.createHash('sha1').update(sentKey).digest('hex').slice(0, 8)); }
        catch (e) { /* заголовок - подсказка, не обязан работать */ }
      }
      if (CONN_TRACE && ctrace) log(`${req.method} ${reqPath} ${status} conn: ${fmtConn(ctrace)}`);
      const headers = upRes.headers;
      const isSSE = /text\/event-stream/i.test(String(headers['content-type'] || ''));
      const jsonLike = !isSSE && /application\/json|text\/plain/i.test(String(headers['content-type'] || ''));
      const hasEnc = RESP_COMPRESSED_RE.test(String(headers['content-encoding'] || ''));
      const chunks = [];
      let size = 0;
      const drain = (onEnd) => {
        upRes.on('data', (c) => { chunks.push(c); size += c.length; });
        upRes.on('end', onEnd);
        upRes.on('error', () => onEnd());
      };
      const forwardBuffered = (buf, hdrs) => {
        releaseAttemptLease(upReq);
        const pt = new PassThrough();
        pt.end(buf);
        settle(upReq);
        forward(status, hdrs, pt, upReq);
      };

      // 200 на не-stream /v1/messages: апстрим отдаёт JSON как text/plain, иногда
      // пустое тело (после долгого thinking). Драним всегда — тело маленькое, зато
      // пустоту/валидность ловим до проброса клиенту.
      if (status === 200 && jsonLike && !hasEnc) {
        drain(() => {
          if (finished || aborted) return;
          const buf = Buffer.concat(chunks, size);
          const text = buf.toString('utf8').trim();
          if (!text) {
            if (exactMode) {
              settle(upReq);
              stats.truncated = (stats.truncated || 0) + 1;
              ev.note('truncated');
              log(`${req.method} ${reqPath} exact route: пустой 200, рву без переигровки`);
              if (!res.headersSent) {
                const hdrs = Object.assign({}, headers);
                delete hdrs['content-length'];
                res.writeHead(status, hdrs);
                res.flushHeaders();
              }
              if (!res.writableEnded && !res.destroyed) res.destroy(new Error('exact route empty response'));
              return;
            }
            attemptDone(upReq, `пустой 200 (попытка ${attempt})`, RETRY_DELAY_MS * attempt);
            return;
          }
          forwardBuffered(buf, headers);
        });
        return;
      }

      if (shouldRetryStatus(status)) {
        drain(() => {
          if (finished || aborted) {
            releaseAttemptLease(upReq);
            return;
          }
          const buf = Buffer.concat(chunks, size);
          const rateInfo = rateBalanceErrorInfo(status, headers, buf);
          if (rateBalance.enabled && rateInfo.tokenRateLimit && upReq.__rateBalanceLease) {
            const failed = upReq.__rateBalanceLease;
            upReq.__rateBalanceLease = null;
            failed.release();
            triedRateBalanceGroups.add(failed.group);
            rateBalance.cooldown(failed, rateInfo.retryMs);
            activeSet.delete(upReq);
            if (rateBalance.scope !== 'shared' && keyFallbacks < RATE_BALANCE_MAX_FALLBACKS
                && Date.now() - started < RATE_BALANCE_BUDGET_MS) {
              const next = rateBalance.acquire(triedRateBalanceGroups, '');
              if (next) {
                next.release();
                keyFallbacks += 1;
                bonusAttempts += 1;
                stats.keyFallbacks += 1;
                log(`${req.method} ${reqPath} provider token rate limit: account cooldown, fallback #${keyFallbacks}`);
                makeUpstream('provider account fallback');
                return;
              }
            }
            const retryMs = rateBalance.nearestRetryMs();
            const out = (() => {
              try {
                const parsed = JSON.parse(buf.toString('utf8') || '{}');
                parsed.type = parsed.type || 'error';
                parsed.error = parsed.error || {};
                parsed.error.type = parsed.error.type || 'rate_limit_error';
                parsed.error.code = parsed.error.code || rateInfo.code || 'rate_limit_exceeded';
                if (retryMs != null) parsed.error.retry_after_ms = Math.max(0, Math.round(retryMs));
                return Buffer.from(JSON.stringify(parsed));
              } catch { return buf; }
            })();
            const outHeaders = { ...headers };
            delete outHeaders['content-length'];
            if (retryMs != null) outHeaders['retry-after'] = String(Math.max(0, Math.ceil(retryMs / 1000)));
            forwardBuffered(out, outHeaders);
            return;
          }
          // Отказ по деньгам или мёртвый ключ — это не ошибка запроса, а конец
          // аккаунта. Ретрай тем же ключом бессмыслен (проверено: три попытки в
          // пустой аккаунт и 502), отдать клиенту тоже нельзя, пока в пуле есть
          // живые деньги. Просим дашборд подменить активный ключ и повторяем ТОТ ЖЕ
          // запрос — Claude Code видит только успешный ответ.
          const reason = ROTATE_ON ? rotateReason(status, buf, headers) : null;
          // Субагентский запрос на 429: свободный ключ пула только для ЭТОГО запроса.
          // Активный файл не меняем - основной ключ владельца остаётся выбранным.
          if (status === 429 && ROTATE_ON && isTierModelName(clientModel) && keyFallbacks < MAX_KEY_FALLBACKS) {
            const alt = spareKeyFor(sentKey, triedKeys);
            if (alt) {
              keyFallbacks += 1;
              bonusAttempts += 1;
              keyOverride = alt;
              triedKeys.add(alt);
              stats.keyFallbacks += 1;
              activeSet.delete(upReq);
              log(`${req.method} ${reqPath} 429 у субагента - беру свободный ключ пула #${keyFallbacks} и повторяю (активный не меняю)`);
              setTimeout(() => { if (!finished && !aborted) makeUpstream('ключ пула'); }, RETRY_DELAY_MS);
              return;
            }
            log(`${req.method} ${reqPath} 429 у субагента, но свободных ключей пула нет - обычные повторы`);
          }
          // Любая модель AgentRouter (deepseek/gemini/astra/новые): если группа ключа ответила
          // `503 … 无可用渠道` — значит у этой группы канала под модель сейчас нет (набор моделей
          // по группам плавает). Исключаем отказавшую группу, запускаем фоновое обновление
          // каталогов групп и берём ключ из другой подходящей группы пула. Активный файл не меняем.
          if (status === 503 && keyFallbacks < MAX_KEY_FALLBACKS
              && (isAgentRouterInstance() || needsCoreGroup(clientModel))
              && /无可用渠道/.test(buf.toString('utf8'))) {
            const badGroup = poolGroupOf(sentKey);
            if (badGroup) failedChannelGroups.add(badGroup);
            ensureArGroupCatalogs(true);
            const baseOpts = spareKeyOptsFor(clientModel);
            const notGroups = new Set([...failedChannelGroups]);
            let alt = '';
            if (baseOpts.onlyGroups && baseOpts.onlyGroups.size) {
              const rest = [...baseOpts.onlyGroups].filter(g => !failedChannelGroups.has(g));
              if (rest.length) alt = spareKeyFor(sentKey, triedKeys, { onlyGroups: rest });
            }
            if (!alt && baseOpts.onlyGroup && !failedChannelGroups.has(baseOpts.onlyGroup)) {
              alt = spareKeyFor(sentKey, triedKeys, { onlyGroup: baseOpts.onlyGroup });
            }
            if (!alt) alt = spareKeyFor(sentKey, triedKeys, { notGroups });
            if (alt) {
              keyFallbacks += 1;
              bonusAttempts += 1;
              keyOverride = alt;
              triedKeys.add(alt);
              stats.keyFallbacks += 1;
              activeSet.delete(upReq);
              const altGroup = poolGroupOf(alt);
              log(`${req.method} ${reqPath} group-route: у группы ${badGroup || 'активного ключа'} нет канала под «${clientModel}» — беру ключ пула #${keyFallbacks}${altGroup ? ` (${altGroup})` : ''} и повторяю`);
              setTimeout(() => { if (!finished && !aborted) makeUpstream('ключ пула группы'); }, RETRY_DELAY_MS);
              return;
            }
            log(`${req.method} ${reqPath} group-route: канала под «${clientModel}» нет, свободного ключа другой группы в пуле не нашлось — отдаю 503`);
          }
          // Gemini у части аккаунтов живёт на Antigravity-канале, и Google периодически
          // отклоняет такие запросы («unsupported client for Antigravity channel»), хотя
          // соседний вызов проходит. Это транзиент канала, а не ошибка тела: повторяем
          // 1-2 раза, по возможности другим ключом пула (канал привязан к аккаунту).
          if (status === 400 && isGeminiModel(clientModel) && antigravityRetries < 2
              && ANTIGRAVITY_BLOCK_RE.test(buf.toString('utf8'))) {
            antigravityRetries += 1;
            const alt = spareKeyFor(sentKey, triedKeys, { notGroup: 'default' });
            if (alt) { keyOverride = alt; triedKeys.add(alt); }
            bonusAttempts += 1;
            activeSet.delete(upReq);
            log(`${req.method} ${reqPath} gemini: Antigravity-канал отклонил клиента — повтор #${antigravityRetries}${alt ? ' другим ключом пула' : ' тем же ключом'}`);
            setTimeout(() => { if (!finished && !aborted) makeUpstream('antigravity retry'); }, 700 * antigravityRetries);
            return;
          }
          if (reason) {
            // Ротация уже идёт (её начал параллельный мульти-дубль) — эта попытка
            // просто уходит: запрос доведёт та, что стартует после подмены.
            if (rotating) { activeSet.delete(upReq); return; }
            if (rotations < MAX_ROTATIONS) {
              tryRotate(upReq, reason, buf, status, sentKey, () => forwardBuffered(buf, headers));
              return;
            }
            log(`${req.method} ${reqPath} ${status} «${reason}»: лимит ротаций ${MAX_ROTATIONS} на запрос исчерпан — отдаю ошибку клиенту`);
          }
          // ── «Нет такой модели» — лечится подменой модели, а не повтором ──────────
          // Шлюз сказал, что модели из карты у него нет ни на одном канале. Повтор
          // канал не создаст, но и умирать рано: у шлюза почти наверняка есть другая
          // модель того же класса. Обновляем каталог принудительно (карта могла
          // устареть минуту назад — 03.09 justwoker снял claude-opus-4-8 на ходу),
          // пересобираем ремап и, если цель сменилась, повторяем запрос уже живой
          // моделью. Клиент видит только успешный ответ.
          if (!exactMode && ROUTE_MISS_RE.test(buf.toString('utf8')) && !routeFixTried) {
            routeFixTried = true;
            activeSet.delete(upReq);
            const wasModel = modelInBody(body);
            log(`${req.method} ${reqPath} ${status} «нет модели ${wasModel}» — обновляю каталог шлюза и ищу замену`);
            refreshCatalog(true, () => {
              if (finished || aborted) return;
              const again = remapHaiku(req.method, reqPath, rawBody, routePrefixed, undefined, routeFinalTrusted);
              const nextBody = again ? again.body : rawBody;
              const nextModel = modelInBody(nextBody);
              if (nextModel && nextModel !== wasModel) {
                reqBody = nextBody;
                tgt = again;
                bonusAttempts += 1;   // подмена модели не должна съедать бюджет ретраев
                ev.note('route');
                log(`${req.method} ${reqPath} подмена модели: ${wasModel} → ${nextModel}, повторяю`);
                makeUpstream('другая модель');
                return;
              }
              // Каталог говорит, что модель есть, а шлюз сказал «нет» — ложный отказ,
              // повторяем как транзиентную ошибку. Бюджет retryBudgetMs ограничит.
              if (catalogHas(wasModel) === true) {
                log(`${req.method} ${reqPath} ${wasModel} есть в каталоге, но шлюз отказал — ложный model_not_found, повтор`);
                attemptDone(upReq, `ложный model_not_found на ${wasModel}`, 1000);
                return;
              }
              log(`${req.method} ${reqPath} замены нет: у ${upstream.host} нет ни одной подходящей модели — отдаю ошибку клиенту`);
              forwardBuffered(buf, headers);
            });
            return;
          }
          // Быстрый 5xx без структурного вердикта — это «канала под модель нет», а не
          // перегрузка: повтор не поможет, только сожжёт время клиента (17.09: 6 повторов
          // и 55с на 0.49-секундный 502, клиент умер на «socket closed»). Уходит в ту же
          // ветку постоянных ошибок, что и тела с RETRY_NO.
          const fastFailMs = Date.now() - attemptT0;
          const fastFail = isFastFail5xx(status, buf, fastFailMs);
          if (fastFail) {
            log(`${req.method} ${reqPath} -> быстрый отказ ${status} за ${fastFailMs}мс: `
              + `похоже, канала под модель нет — повтор не поможет, отдаю ошибку клиенту `
              + `(${buf.toString('utf8').slice(0, 100)})`);
          }
          // 🔴 18.12.2026: троттлинг вендора `429` в exact-режиме (боевой путь front door).
          // Вендор отдаёт две формулировки: `RPS limit exceeded, limit=5 (base=5)` и
          // `request rate limit exceeded; please retry later` (последняя приходит на
          // одиночный запрос тоже — проба 18.12: 429, через 2.5с 200). Любой не-200
          // в exact-режиме раньше уходил клиенту без повтора, и OpenCode видел
          // «Upstream request failed.». Сначала берём другой живой ключ пула (для gemini —
          // вне группы default) и повторяем ТОТ ЖЕ запрос; свободного нет — ждём и
          // повторяем тем же ключом. Тело заморожено, не меняется.
          // 23.12.2026: Xingchi отвечает `Upstream rate limit exceeded, please retry later`
          // (429 привязан к КЛЮЧУ: три ключа из 15 в 429, остальные в ту же минуту отдают
          // 200). Формулировка не матчилась прежним регексом, и 429 уходил клиенту
          // «Upstream request failed.» без повтора другим ключом пула.
          // `Upstream rate limit exceeded` ловится здесь наравне с двумя прежними.
          if (exactMode && status === 429 && !reason && /RPS limit|request rate limit|rate limit exceeded/i.test(buf.toString('utf8'))) {
            if (exactRateLimitRetries < 4) {
              const alt = spareKeyFor(sentKey, triedKeys, spareKeyOptsFor(exactModel));
              if (alt) { keyOverride = alt; triedKeys.add(alt); stickyReassign(stickyFp, alt); }
              exactRateLimitRetries += 1;
              bonusAttempts += 1;
              activeSet.delete(upReq);
              // Окно RPS у вендора — секунда; `request rate limit exceeded` держится дольше
              // (проба: 429 → через 2.5с 200), поэтому ждём 1500мс с нарастанием.
              const wait = 1500 * exactRateLimitRetries;
              log(`${req.method} ${reqPath} exact route: 429 rate limit — повтор #${exactRateLimitRetries}${alt ? ' другим ключом пула' : ''} через ${wait}мс`);
              setTimeout(() => { if (!aborted && !finished) makeUpstream('rps retry'); }, wait);
              return;
            }
            exactRateLimitExhausted();
            return;
          }
          if (exactMode) {
            // Тело отказа вендора в exact-режиме больше нигде не сохраняется, а
            // OpenCode видит только обезличенное «Invalid request.». Логируем
            // текст и кладём тело запроса в faildump для разбора (19.12.2026).
            const errText = buf.toString('utf8');
            log(`${req.method} ${reqPath} exact route: отказ ${status} (${errText.length}Б): ${errText.slice(0, 500)}`);
            if (status >= 400) dumpFailBody('exact', reqBody);
            forwardBuffered(buf, headers);
            return;
          }
          if (!fastFail && isTransientBody(status, buf)) {
            attemptDone(upReq, `${status}: ${buf.toString('utf8').slice(0, 100)}`, RETRY_DELAY_MS * attempt);
          } else {
            // Отказ по подписи thinking-блока — лечится чисткой истории, а не
            // повтором: тело поедет тем же самым и получит тот же 400. Упреждающая
            // срезка уже сняла поддельные подписи, значит здесь остались настоящие,
            // но чужие (случай 19.09) — режем все блоки подряд и пробуем ещё раз.
            // 🪤 Гейт по цели обязателен и здесь: у сервера рассуждений отказ ровно
            // противоположный (`must be passed back`), и вычищенная история сделает
            // только хуже. На claude-цели чистка всех блоков проверена пробой - 200.
            const curModel = modelInBody(reqBody);
            if (!exactMode && !thinkStripTried && /^claude[-_]/i.test(curModel) && SIG_ERR_RE.test(buf.toString('utf8'))) {
              const healed = stripFakeThinking(reqBody, true);
              if (healed) {
                thinkStripTried = true;
                reqBody = healed.body;
                bonusAttempts += 1;   // лечение не ретрай — бюджет попыток не съедает
                ev.note('thinkstrip');
                log(`${req.method} ${reqPath} отказ по подписи thinking: срезаю ВСЕ блоки`
                  + ` (${healed.cut} шт.), повторяю`);
                makeUpstream('чистка thinking');
                return;
              }
            }
            // clientModel — модель из тела КЛИЕНТА (до ремапа); остальное — разбор
            // 11.09: 500 «Upstream rejected» ловился на ремапнутых запросах тоже,
            // и без списка полей тела/заголовков причина не локализовалась.
            let errMeta = clientModel || '—';
            try {
              const j2 = JSON.parse(reqBody.toString('utf8') || '{}');
              const small = {};
              for (const k of ['max_tokens', 'thinking', 'metadata', 'context_management', 'output_config', 'stream']) {
                if (k in j2) small[k] = j2[k];
              }
              errMeta += ` | отправлено: ${j2.model || '—'} | ${JSON.stringify(small)} | ${Object.keys(j2).join(',')} | ${reqBody.length}Б`;
            } catch (e) { errMeta += ` | тело не-JSON ${reqBody.length}Б`; }
            const ab = String(req.headers['anthropic-beta'] || '');
            if (ab) errMeta += ` | anthropic-beta: ${ab.slice(0, 120)}`;
            log(`${req.method} ${reqPath} -> постоянная ошибка ${status} (клиент: ${errMeta}): ${buf.toString('utf8').slice(0, 200)}`);
            // 🔬 11.09 (вечер): тело постоянной ошибки — на диск. Ночная сессия
            // падает на «Upstream rejected» стабильно, при этом синтетика любой
            // формы проходит — без реального тела причину не локализовать.
            dumpFailBody('perm', reqBody);
            forwardBuffered(buf, headers);
          }
        });
        return;
      }

      // ── Пул наливки пуст: 402 «Budget pool quota has been exhausted» (2026-09-15) ──
      // Стоим ЗДЕСЬ, а не в shouldRetryStatus: 402 туда не входит и входить не должен —
      // это не транзиентная ошибка, повтор той же моделью ничего не лечит. Без этой
      // ветки запрос уходил в settle()+forward() за 0.4-1с, и сессия Claude Code
      // умирала на `API Error: 402` (живой случай 15.09 04:52 МСК).
      // Тело читаем ЦЕЛИКОМ на каждом 402 — иначе китайская формулировка того же смысла
      // опять была бы невидимой: тела постоянных ошибок сейчас не логируются вовсе.
      // 🪤 Exact-режим НЕ отменяет подмену АККАУНТА: контракт «exact» держит неизменными
      // модель и тело запроса, а ключ в заголовке меняет наш же keepalive на каждой попытке
      // (`activeKeyNow()` читается заново). Подмена аккаунта поэтому exact-контракт не рвёт —
      // и без неё пул из пяти аккаунтов по $0.10 стоял нетронутым, а клиент получал 402
      // (живой случай 24.11: 21×402 на uncensoredlabs при четырёх живых аккаунтах в пуле).
      // Подмена МОДЕЛИ (pool fallback) остаётся запрещённой в exact — она меняет тело.
      if (status === 402) {
        drain(() => {
          if (finished || aborted) return;
          const buf = Buffer.concat(chunks, size);
          const text = buf.toString('utf8');
          log(`${req.method} ${reqPath} 402 (тело целиком): ${text.slice(0, 4000)}`);
          // ── Ротация аккаунта по 402 ─────────────────────────────────────────
          // 402 бывает ДВУХ разных смыслов, и путать их нельзя: у agentrouter это
          // «пул наливки пуст» (разбирается ниже, подменой модели на беспуловую), а
          // у Odyssey - «на ЭТОМ аккаунте кончились деньги»: площадка своя, пула
          // наливки у неё нет вовсе, зато есть пул аккаунтов с подарком $5.
          //
          // Поэтому текст разбирает ТОТ ЖЕ `rotateReason`, что и в ветке выше, а
          // зовём мы его ОТСЮДА, а не через `shouldRetryStatus`: 402 там нет и быть
          // не должно (канон 15.09 у POOL_QUOTA_RE - повтор той же моделью ничего не
          // лечит). До 17.09 эта ветка ротации не существовала, и требование владельца
          // «прокси должно отлавливать ошибку и переключать на следующий ключ, а
          // текущий должно переключить» выполнялось только для 401/403.
          const rotReason = ROTATE_ON ? rotateReason(status, buf, headers) : null;
          if (rotReason) {
            // Ротация уже идёт (её начал параллельный мульти-дубль) - эта попытка
            // просто уходит, как и в ветке выше: запрос доведёт та, что стартует
            // после подмены.
            if (rotating) { activeSet.delete(upReq); return; }
            if (rotations < MAX_ROTATIONS) {
              tryRotate(upReq, rotReason, buf, status, sentKey, () => forwardBuffered(buf, headers));
              return;
            }
            log(`${req.method} ${reqPath} 402 «${rotReason}»: лимит ротаций ${MAX_ROTATIONS} на запрос исчерпан — отдаю ошибку клиенту`);
          }
          // Пока пул пуст, каждый 402 из карты идёт в ошибку клиенту. Тело читается
          // глазами и по факту дописывается в POOL_QUOTA_RE, а не угадывается заранее.
          const wasModel = modelInBody(body);
          // Другая попытка (мульти-дубль) уже уводит запрос на фолбэк — эта просто
          // уходит, как ветка `rotating` при ротации аккаунта: запрос доведёт та.
          // Сюда попадаем двумя разными путями, и путать их нельзя.
          //   (а) параллельный мульти-дубль, пока другой повтор уже уводит запрос на
          //       фолбэк: эта попытка просто уходит, как ветка `rotating` при ротации —
          //       запрос доведёт та, что уже переиграна;
          //   (б) САМ повтор на фолбэке получил свой 402 (сух и он). В полёте больше
          //       никого нет, и молчаливый `return` означал бы, что клиенту не ответил
          //       никто: он видит обрыв сокета (`read ECONNRESET`) вместо честного кода
          //       ошибки. Условие `!holdProbing` — то же, по которому решает `giveUp`:
          //       во время удержания попытка ещё переиграется, отвечать рано.
          if (poolDropTried) {
            activeSet.delete(upReq);
            if (activeSet.size === 0 && !holdProbing && !finished && !aborted) {
              log(`${req.method} ${reqPath} 402 и на фолбэке «${cfg.poolFallbackModel}» — отдаю ошибку клиенту`);
              forwardBuffered(buf, headers);
            }
            return;
          }
          // Exact-маршрут обещает клиенту ровно ту модель, что он назвал: уход из пула
          // подменой модели — изменение тела, поэтому здесь он запрещён. Подмена АККАУНТА
          // выше уже отработала; если и она не помогла, честный ответ — ошибка клиенту.
          if (exactMode) {
            log(`${req.method} ${reqPath} 402 в exact-маршруте: подмены модели нет, отдаю ошибку клиенту`);
            forwardBuffered(buf, headers);
            return;
          }
          const fb = cfg.poolFallbackModel ? poolFallbackFor(wasModel, true) : null;
          const isQuota = POOL_QUOTA_RE.test(text);
          // Не пуловой отказ (нет баланса на аккаунте), фича выключена пустой строкой,
          // цель беспуловая или фолбэк не подставляется — поведение ровно прежнее.
          if (!fb || !isQuota) {
            if (isQuota && cfg.poolFallbackModel) {
              log(`${req.method} ${reqPath} пул пуст по ${wasModel}, но фолбэк не применим`
                + ` (${POOL_MODEL_RE.test(String(wasModel)) ? `«${cfg.poolFallbackModel}» не подставляется` : 'цель не из пула'}) — отдаю ошибку клиенту`);
            }
            forwardBuffered(buf, headers);
            return;
          }
          poolDropTried = true;
          activeSet.delete(upReq);
          markPoolDead(wasModel);        // память процесса: следующие запросы идут мимо
          askPoolDrop(wasModel, fb);     // дашборд: карта на диске + бэкап, best-effort
          const again = remapHaiku(req.method, reqPath, rawBody,
            routePrefixed, fb, routeFinalTrusted);
          if (!again) {
            // Тело не переиграть (не-JSON) — отдаём как есть, но память о мёртвой
            // модели уже стоит, и следующий запрос уедет по карте тиров.
            log(`${req.method} ${reqPath} фолбэк ${fb} не удалось подставить — отдаю 402 клиенту`);
            forwardBuffered(buf, headers);
            return;
          }
          reqBody = again.body;
          tgt = again;
          // Повтор не должен съедать бюджет попыток — он не ретрай, а уход из пула.
          bonusAttempts += 1;
          ev.note('pooldrop');
          // Громкая строка с ОБЕИМИ моделями: по ней владелец видит переключение в логе,
          // даже если дашборд лежал и карта на диске осталась прежней.
          log(`${req.method} ${reqPath} ⛔ пул ${upstream.host} пуст по ${wasModel}: тир → ${modelInBody(again.body)}, повторяю`);
          makeUpstream('квота пула');
        });
        return;
      }

      // 23.12.2026: Xingchi изредка отвечает на живой запрос 404 «Upstream request failed»
      // (одиночный блип площадки, не отсутствие модели: в каталоге модель есть, в соседних
      // окнах в ту же минуту 200). Front Door переводит любой 404 в `model_not_found`, и
      // Hermes пишет «Model '...' isn't available», не повторяя. 404 не входит в
      // shouldRetryStatus, поэтому ловим до прямого проброса и повторяем в exact-режиме
      // другим ключом пула (затем тем же), тот же замороженный запрос.
      if (exactMode && status === 404) {
        drain(() => {
          if (finished || aborted) { releaseAttemptLease(upReq); return; }
          const buf = Buffer.concat(chunks, size);
          if (/Upstream request failed/i.test(buf.toString('utf8')) && exactUpstream404Retries < 3) {
            exactUpstream404Retries += 1;
            const alt = spareKeyFor(sentKey, triedKeys, spareKeyOptsFor(exactModel));
            if (alt) { keyOverride = alt; triedKeys.add(alt); stickyReassign(stickyFp, alt); }
            bonusAttempts += 1;
            activeSet.delete(upReq);
            const wait = 600 * exactUpstream404Retries;
            log(`${req.method} ${reqPath} exact route: 404 «Upstream request failed» — повтор #${exactUpstream404Retries}${alt ? ' другим ключом пула' : ' тем же ключом'} через ${wait}мс`);
            setTimeout(() => { if (!aborted && !finished) makeUpstream('upstream 404 retry'); }, wait);
            return;
          }
          forwardBuffered(buf, headers);
        });
        return;
      }

      settle(upReq, !isSSE);
      forward(status, headers, upRes, upReq);
    });

    ctrace = traceConn(upReq, t.requester);
    activeSet.add(upReq);
    upReq.__rateBalanceLease = attemptLease;
    upReq.__attempt = attempt;
    upReq.__kind = kindLabel;
    upReq.on('timeout', () => {
      if (finished || aborted) return;
      // Трассировку печатаем и здесь: висящий запрос до колбэка ответа не доходит, а
      // именно он и есть симптом «после простоя не раздупляет».
      log(`${req.method} ${reqPath} upstream timeout ${cfg.upstreamTimeoutMs}ms (attempt ${attempt})`
        + (CONN_TRACE && ctrace ? ` · conn: ${fmtConn(ctrace)}` : ''));
      // Таймаут на сокете из пула - тот же отмерший keep-alive; повтор должен идти
      // новым соединением, а не следующим мёртвым.
      if (ctrace && ctrace.reused) flushFreeSockets(t.requester);
      upReq.destroy(new Error('upstream timeout'));
    });
    upReq.on('error', (err) => {
      releaseAttemptLease(upReq);
      if (upReq.__retired || finished || aborted || res.destroyed) { activeSet.delete(upReq); return; }
      // Обрыв на сокете ИЗ ПУЛА — подпись отмершего keep-alive соединения: апстрим закрыл
      // его молча, пока мы простаивали, и узнали мы об этом только записью в трубу.
      log(`${req.method} ${reqPath} upstream error (attempt ${attempt}): ${err.message}`
        + (CONN_TRACE && ctrace ? ` · conn: ${fmtConn(ctrace)}` : ''));
      // Сокет из пула + обрыв = отмершее keep-alive. Гасим остальные свободные,
      // иначе повтор возьмёт такой же мёртвый и сгорит ещё раз.
      if (ctrace && ctrace.reused) {
        const flushed = flushFreeSockets(t.requester);
        if (flushed) log(`${req.method} ${reqPath} ошибка на сокете из пула — сброшено свободных: ${flushed}`);
      }
      if (exactMode) {
        activeSet.delete(upReq);
        const preconnect = ctrace && ctrace.reused === false && ctrace.tcpMs === null && ctrace.tlsMs === null
          && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code);
        if (preconnect && !exactPreconnectRetried) {
          exactPreconnectRetried = true;
          bonusAttempts += 1;
          stats.retries += 1;
          log(`${req.method} ${reqPath} exact route: pre-connect ${err.code}, один безопасный повтор`);
          setTimeout(() => { if (!aborted && !finished) makeUpstream('pre-connect retry'); }, RETRY_DELAY_MS);
          return;
        }
        giveUp(err.message);
        return;
      }
      attemptDone(upReq, err.message, 0);
    });
    upReq.end(body);
  };

  const bodyChunks = [];
  let bodySize = 0;
  req.on('data', (c) => {
    bodyChunks.push(c);
    bodySize += c.length;
  });
  req.on('end', async () => {
    const rawBody0 = Buffer.concat(bodyChunks, bodySize);
    rawBody = rawBody0;
    // Exact mode binds the opaque bare model before any mapping and freezes this keepalive
    // instance's provider transport. Later retries and key rotations reuse both verbatim.
    if (exactMode) {
      exactModel = modelInBody(rawBody0);
      exactBody = rawBody0;
      exactTransport = selectExactTransport(exactModel);
      // Gemini: вендор на `stream:true` отдаёт `200` и один `data: [DONE]` без дельт
      // (замер 05.12.2026). В exact-режиме тело фиксируется здесь и дальше не правится,
      // поэтому перевод в не-стрим делаем тут же — SSE нарисуем сами в forward().
      if (isGeminiModel(exactModel) && GPT_PROXY_ENABLED) {
        try {
          const ej = JSON.parse(exactBody.toString('utf8') || '{}');
          if (ej.stream === true) {
            ej.stream = false;
            exactBody = Buffer.from(JSON.stringify(ej), 'utf8');
            noStreamSynth = true;
            log(`${req.method} ${reqPath} NOSTREAM: exact gemini -> без стрима, SSE рисуем сами`);
          }
        } catch (e) { /* не-JSON тело — переключать нечего */ }
      }
      try { assertExactAttemptModel(exactBody, exactModel); }
      catch (error) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: error.message } }));
        return;
      }
    }
    // Каталог моделей шлюза освежаем в фоне, НЕ дожидаясь: этот запрос уедет по той
    // карте, что есть. Точный момент, когда каталог нужен, — ответ model_not_found.
    if (!exactMode && catalogStale()) refreshCatalog(false);
    // Модель ДО ремапа — её ждёт клиент в ответе (см. rewriteModelJson).
    try { clientModel = String(JSON.parse(rawBody0.toString('utf8') || '{}').model || ''); } catch (e) { clientModel = ''; }
    // Какую из двух карт брать, говорит front-door заголовком: разницу «запрос пришёл
    // через префикс» видно только там (к нам префикс доезжает уже срезанным).
    // Заголовка нет — обычный путь, карта активного шлюза, как было до 12.09.
    const viaRoutes = routePrefixed;
    // x-route-final: модель уже конечная (виртуальный /model multi) — тир-карту не спрашиваем.
    const remapped = exactMode ? null : remapHaiku(req.method, reqPath, rawBody0, viaRoutes, undefined, routeFinalTrusted);
    reqBody = remapped ? remapped.body : rawBody;
    tgt = remapped;
    echoName = exactMode ? clientModel : echoModelFor(clientModel);
    if (echoName !== clientModel) {
      log(`${req.method} ${reqPath} model-echo: ${clientModel} → ${echoName} (окно клиента 1M)`);
    }
    if (remapped) stats.remaps += 1;
    // 🪤 11.09, живой бой: AgentRouter отвергает запросы к НЕ-claude моделям с новыми
    // полями Claude Code v2.1.220 — `context_management` и `output_config` — ответом
    // 400/500 «Upstream rejected the request as invalid», на каждом запросе нового
    // окна (бисект пробами: adaptive thinking проходит, эти два поля — нет). Для
    // claude-целей поля сохраняем (это их родной API), прочим моделям они всё равно
    // ничего не значат — срезаем до отправки. Применяется и к ремапнутым телам,
    // и к passthrough (модель может прийти уже конечной, например glm-5.3).
    // Картинки НЕ трогаем (см. комментарий у снятой срезки выше): канал их принимает,
    // текстовые модели честно отвечают «не вижу», vision-модели — видят.
    try {
      const outModel = String(JSON.parse(reqBody.toString('utf8') || '{}').model || '');
      if (!exactMode && outModel && !/^claude[-_]/i.test(outModel)) {
        const stripped = stripClaudeOnlyFields(reqBody);
        if (stripped) { reqBody = stripped; stats.remaps += 1; }
      }
    } catch (e) { /* не-JSON тело — срезать нечего */ }
    // mid-conversation system (12.12.2026): Claude Code 2.1.270 по beta
    // `mid-conversation-system-2026-04-07` кладёт инструкции внутрь `messages[]` с
    // `role:"system"`, а сторонние шлюзы это отвергают (`400 messages[N].role must be
    // user or assistant`, живой случай с Malibu).
    // 🪤 Гейт — по ХОСТУ апстрима, а НЕ по имени модели. Первая редакция проверяла
    // `/^claude[-_]/`, и это оказалось дырой: у Malibu В КАТАЛОГЕ есть свои `claude-opus-5.5`
    // и `claude-sonnet-5.5` (замер 12.12: тот же `400 messages[1].role must be user or
    // assistant`), то есть «модель зовётся claude» не значит «API принадлежит Anthropic».
    // Настоящий Anthropic такой элемент принимает нативно — ему конвертация не нужна.
    // 🪤 БЕЗ гейта `!exactMode`, и это ловилось живьём 12.12: front door на локальный
    // бэкенд ставит `x-route-final:1` + `x-route-exact:1` (см. `exactBackendHeaders`), из
    // них `exactMode=true` — и первая редакция с `!exactMode` молча пропускала ИМЕННО
    // боевой путь Claude Code. Мои же пробы шли без этих заголовков, поэтому «работало»
    // в тестах и не работало у владельца. `exactMode` — про РЕМАП МОДЕЛИ, а не про форму
    // `messages[]`: конвертация обязана работать на любом пути.
    if (!/(^|\.)anthropic\.com$/i.test(upstream.hostname)) {
      try {
        // В exact-режиме источник — замороженная `exactBody` (в ней уже стоят
        // stream:false для gemini и model-инвариант); `reqBody` там сырой rawBody
        // и правки поверх него до апстрима не доезжают/сбивают NOSTREAM.
        const hoisted = hoistMidConversationSystem(exactMode ? exactBody : reqBody);
        if (hoisted) {
          log(`${req.method} ${reqPath} mid-conversation system: вынул ${hoisted.lifted} блок(ов) `
            + `из messages[] в top-level system (${reqBody.length}Б → ${hoisted.body.length}Б)`);
          reqBody = hoisted.body;
          if (exactMode) exactBody = reqBody;
          stats.remaps += 1;
        }
      } catch (e) { /* не-JSON — вынимать нечего */ }
    }
    // Потолки вендора на нативном /v1/messages (~6 МБ и окно 1M токенов): длинная
    // сессия deepseek в exact-режиме уходит мимо конвертера (там обрезка только для
    // gemini), и вендор отвечает `500 Upstream rejected the request as invalid`.
    // Режем старые ходы по байтам И токенам, как trimGeminiHistory режет для gemini
    // (19.12.2026). В exact-режиме режем `exactBody` — там уже stream:false для gemini
    // и model-инвариант; `reqBody` сырой и сбил бы NOSTREAM (карбон ловил пустой поток).
    if (AGENTROUTER_UPSTREAM && req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(reqPath)) {
      try {
        const trimSrc = exactMode ? exactBody : reqBody;
        if (trimSrc) {
          const trimmed = trimNativeHistory(trimSrc);
          if (trimmed) {
            log(`${req.method} ${reqPath} история длиннее потолка вендора: выброшено старых сообщений ${trimmed.dropped} `
              + `(${trimSrc.length}Б → ${trimmed.body.length}Б)`);
            reqBody = trimmed.body;
            if (exactMode) exactBody = reqBody;
            stats.remaps += 1;
          }
        }
      } catch (e) { /* не-JSON — резать нечего */ }
    }
    // Блоки рассуждений с поддельной подписью — вон из истории, но ТОЛЬКО на claude-цель (21.09).
    // 🪤 Срезать всем целям нельзя, и это поймано пробой сразу после первой выкатки: сервер
    // рассуждений (deepseek-v4-flash, куда уходит подмена при пустом пуле) поддельные подписи
    // ПРИНИМАЕТ, но требует блоки обратно - на вычищенной истории отвечает `The content[].thinking
    // in the thinking mode must be passed back to the API`, и запрос умирает с 400. Класс отказа
    // ровно противоположен тому, который мы лечим, поэтому цель надо различать.
    // Настоящий Anthropic, наоборот, подпись проверяет и на вычищенную историю не жалуется
    // (проба 21.09: чистка всех блоков на opus-цели - 200).
    if (!exactMode && THINK_STRIP) {
      let outModel2 = '';
      try { outModel2 = String(JSON.parse(reqBody.toString('utf8') || '{}').model || ''); } catch (e) { /* не-JSON */ }
      if (/^claude[-_]/i.test(outModel2)) {
        const th = stripFakeThinking(reqBody, false);
        if (th) {
          log(`${req.method} ${reqPath} срезано thinking-блоков с поддельной подписью: ${th.cut}`
            + ` (${reqBody.length}Б → ${th.body.length}Б)`);
          reqBody = th.body;
          stats.remaps += 1;
        }
      }
    }
    // Premier: хвост истории обязан быть пользовательским текстом, иначе 400
    // «requires previous reasoning_content» на каждом агентском ходу. Замер и разбор - у
    // ensureTrailingUserText. Гейт по хосту: у соседних шлюзов тот же хвост проходит, и
    // дописывать им текст клиента нельзя.
    if (!exactMode && PREMIER_TAIL && req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(reqPath)) {
      const tail = ensureTrailingUserText(reqBody);
      if (tail) {
        log(`${req.method} ${reqPath} премьер: хвост без пользовательского текста — дописал «${PREMIER_TAIL_TEXT}»`);
        reqBody = tail.body;
        stats.remaps += 1;
      }
    }
    // Vision-мост: картинки → AgentRouter (deepseek) → текст. Только если включён тумблером
    // на вкладке шлюза (cfg.visionBridge). Текстовые запросы выходят из visionBridgeBody
    // сразу, ценой ноль. Порядок: ПОСЛЕ ремапа и срезок, ДО заголовков/форварда.
    if (!exactMode && cfg.visionBridge && req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(reqPath)) {
      try {
        const vb = await visionBridgeBody(reqBody);
        if (vb) { reqBody = vb; stats.remaps += 1; }
      } catch (e) { log(`vision-мост сорвался: ${e.message}`); }
    }
    // 🔬 11.09: снимок заголовков ПРЯМЫХ glm-запросов — на диск, рядом с дампами тел.
    // Разбор того дня упёрся в бисект хопов только потому, что снимка заголовков не
    // было: тело оказалось невиновно, а виноват content-length. Пишем и входящую
    // длину (она равна телу клиента), и исходящую (после ремапа/срезки) — расхождение
    // видно сразу. Ротация — 3 файла, только своё (fail-* не трогаем).
    if (/^glm-/.test(clientModel)) {
      try {
        const dumpDir = path.join(__dirname, 'runtime', 'faildump');
        fs.mkdirSync(dumpDir, { recursive: true });
        const olds = fs.readdirSync(dumpDir).filter((f) => f.startsWith('reqhdr-')).sort();
        for (const f of olds.slice(0, Math.max(0, olds.length - 2))) fs.unlinkSync(path.join(dumpDir, f));
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(dumpDir, `reqhdr-${stamp}.json`), JSON.stringify({
          url: req.url, clientModel, inBytes: rawBody0.length, outBytes: reqBody.length,
          inContentLength: req.headers['content-length'] || null, headers: req.headers,
        }, null, 2));
      } catch (e) { /* снимок — диагностика, не обязан работать */ }
    }
    // Реальная модель — заголовком, потому что в ТЕЛЕ ответа её уже не будет:
    // rewriteModelJson подменяет `model` обратно на клиентскую (MODEL_ECHO), и
    // счётчик токенов на front-door читает именно тело. Отсюда во вкладке «Здоровье»
    // висел `claude-opus-5` у justwoker, который на самом деле отдаёт `gpt-5.6-sol`.
    // Заголовок клиенту не мешает: он смотрит на тело, а подмена там сохранена.
    try {
      const sent = String(JSON.parse(reqBody.toString('utf8') || '{}').model || '');
      if (sent && !res.headersSent) res.setHeader('x-actual-model', sent);
    } catch (e) { /* не-JSON тело: реальную модель знать неоткуда, заголовка не будет */ }
    // ── Модель, которую вендор убрал: отвечаем сразу ───────────────────────────
    // Свежий каталог говорит, что модели нет → наверх не идём. Тело клиенту - только
    // ФАКТ, без списка доступных моделей: перечисление приглашает поставить вслепую
    // другую модель, а это подмена владельца, а не наша. 404 выбран потому, что
    // Claude Code и Hermes его не ретраят: ошибка видна сразу, без ожидания.
    if (!exactMode && req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(reqPath)
        && !isModelValidationProbe(req.method, reqPath, reqBody)) {
      let wire = '';
      try { wire = String(JSON.parse(reqBody.toString('utf8') || '{}').model || ''); } catch { /* не-JSON тело */ }
      wire = wire.replace(/\s*\[[^\]]*\]\s*$/, '');   // `[1m]` - метка окна клиента, не модель
      // На AgentRouter каталог зависит от группы аккаунта (`default`/`core`/`core1`/…):
      // отсутствие модели у активного ключа не значит, что вендор снял её со всех групп.
      // Если в пуле есть ключ другой группы (по кэшу каталогов групп) — не отвечаем 404.
      const geminiPoolAlt = (isAgentRouterInstance() || needsCoreGroup(wire)) && (GPT_PROXY_ENABLED || isAgentRouterInstance())
        && !!spareKeyFor(activeKeyNow(), null, spareKeyOptsFor(wire));
      if (catalogSaysMissing(wire) && geminiPoolAlt) {
        log(`${req.method} ${reqPath} gemini/astra «${wire}» нет в каталоге активного ключа — пробую ключ пула другой группы`);
      } else if (catalogSaysMissing(wire)) {
        stats.catalogMissing = (stats.catalogMissing || 0) + 1;
        log(`${req.method} ${reqPath} модели «${wire}» нет в каталоге ${upstream.host} - отвечаю 404 без запроса к шлюзу`);
        refreshCatalog(true);   // следующий заход увидит свежий список, если модель вернули
        // Для gemini/astra отсутствие в каталоге чаще значит «у группы аккаунта нет канала»,
        // а не «вендор снял модель» (замер 05.12.2026). Текст называет группу, чтобы
        // это не читалось как снятая модель; списка моделей в теле по-прежнему нет.
        const missGroup = needsCoreGroup(wire) ? poolGroupOf(activeKeyNow()) : '';
        const missMsg = needsCoreGroup(wire)
          ? `model ${wire} is not available on the current account${missGroup ? ` (group ${missGroup})` : ''} - switch to an account whose group has this model`
          : `model ${wire} is not available - the provider removed it from its catalog`;
        const errBody = JSON.stringify({ type: 'error', error: { type: 'not_found_error',
          message: missMsg } });
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(errBody) });
        res.end(errBody);
        return;
      }
      // Каталог протух — освежаем в фоне, но запрос не держим: старое поведение цело.
      if (catalogStale()) refreshCatalog(false);
    }
    streaming = wantsStream(req.method, reqPath, req.headers, reqBody);
    // Гейт NOSTREAM: клиент просит поток, а шлюз отдаёт по стриму пустоту. Просим у него
    // готовый JSON (не-стрим у justwoker работает), а SSE нарисуем сами в forward().
    // 🪤 Тело правим ПОСЛЕ wantsStream: иначе прокси решил бы, что клиент потока не просил,
    // и потерял бы и пре-коммит, и удержание, и защиту от пустого потока.
    //
    // Gemini (05.12.2026): вендор на `stream:true` отвечает `200`, ждёт 3-5 с и присылает
    // ОДИН `data: [DONE]` без дельт — у обоих новых id и при любом теле. Не-стрим тот же
    // запрос отдаёт нормально, поэтому для gemini включаем тот же NOSTREAM-синтез, не
    // дожидаясь пустого потока от апстрима. Быстрая проверка `includes('gemini')` по
    // буферу отсекает чужие запросы до JSON.parse.
    const geminiStreamGate = !exactMode && GPT_PROXY_ENABLED && streaming && req.method === 'POST'
      && /^\/v1\/messages(\?|$)/.test(reqPath) && reqBody.includes('gemini');
    if ((!exactMode && UPSTREAM_NOSTREAM && streaming && req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(reqPath))
        || geminiStreamGate) {
      try {
        const j = JSON.parse(reqBody.toString('utf8') || '{}');
        if (j.stream === true && (UPSTREAM_NOSTREAM || isGeminiModel(j.model))) {
          j.stream = false;
          reqBody = Buffer.from(JSON.stringify(j), 'utf8');
          noStreamSynth = true;
          log(`${req.method} ${reqPath} NOSTREAM: наверх без стрима, SSE рисуем сами${isGeminiModel(j.model) ? ' (gemini: пустой поток вендора)' : ''}`);
        }
      } catch (e) { /* не-JSON тело — переключать нечего */ }
    }
    // Пре-коммит (v1tusha): открываем SSE клиенту только после cfg.preCommitMs
    // тишины от upstream, не сразу. 0 = отложенный пре-коммит выключен.
    if (streaming && cfg.preCommitMs > 0 && preTimer === null) {
      preTimer = setTimeout(commitSSE, cfg.preCommitMs);
    }
    // Не-стримовый запрос за сообщением (`/compact` и всё, что просит готовый JSON):
    // пингов там быть не может, поэтому через jsonHoldMs начинаем капать пробел.
    // count_tokens сюда не попадает — на него прокси отвечает локально и мгновенно.
    // Exact API Gateway calls must keep the real HTTP status until completion.
    // A 200 whitespace precommit makes Bifrost parse a later error envelope as
    // an empty successful assistant message. Legacy Claude JSON hold is unchanged.
    if (!exactMode && !streaming && !isModelValidationProbe(req.method, reqPath, reqBody)
        && cfg.jsonHoldMs > 0 && jsonTimer === null
        && req.method === 'POST' && /^\/v1\/messages(\?|$)/.test(reqPath) && !isCountTokens(req.method, reqPath)) {
      jsonTimer = setTimeout(commitJson, cfg.jsonHoldMs);
    }
    // Авто-роутинг AgentRouter по группам пула (плавающий состав моделей по группам).
    // Для ЛЮБОЙ модели проверяем актуальный каталог каждой группы пула (кэш 5 мин):
    // 1) если включена групповая политика и модель доступна в `default` — берём `default`
    //    (экономим баланс core/core1, включая случай, если шлюз откроет astra/gemini на default);
    // 2) если у группы активного ключа этой модели нет (например, deepseek на core1 или
    //    gpt-6.3-astra на core/default) — сразу берём ключ из груп��ы, где модель есть.
    // Активный файл не трогаем.
    if (isAgentRouterInstance() && !keyOverride && clientModel) {
      ensureArGroupCatalogs(false);
      const activeNow = activeKeyNow();
      const activeGroup = poolGroupOf(activeNow);
      if (arGroupPolicy().enabled && arDefaultGroupHas(clientModel)) {
        if (activeGroup !== 'default') {
          const alt = spareKeyFor(activeNow, triedKeys, { onlyGroup: 'default' });
          if (alt) {
            keyOverride = alt;
            triedKeys.add(alt);
            stats.keyFallbacks += 1;
            log(`${req.method} ${reqPath} группа default (политика): активный ключ (${activeGroup || '?'}) не default — беру ключ пула default (***${String(activeNow).slice(-6)} → ***${String(alt).slice(-6)})`);
          } else {
            log(`${req.method} ${reqPath} группа default (политика): в пуле нет живого default-ключа — иду активным ключом`);
          }
        }
      }
      if (!keyOverride && arModelMissingInGroup(clientModel, activeGroup)) {
        const opts = spareKeyOptsFor(clientModel);
        const alt = spareKeyFor(activeNow, triedKeys, opts);
        if (alt) {
          keyOverride = alt;
          triedKeys.add(alt);
          stats.keyFallbacks += 1;
          const altGroup = poolGroupOf(alt);
          log(`${req.method} ${reqPath} group-route: у группы активного ключа (${activeGroup || '?'}) нет «${clientModel}» — сразу беру ключ пула${altGroup ? ` (${altGroup})` : ''} (ключи ***${String(activeNow).slice(-6)} → ***${String(alt).slice(-6)})`);
        }
      }
    } else if (needsCoreGroup(clientModel) && !keyOverride) {
      const activeNow = activeKeyNow();
      const activeGroup = poolGroupOf(activeNow);
      if (activeGroup === 'default') {
        const alt = spareKeyFor(activeNow, triedKeys, { notGroup: 'default' });
        if (alt) {
          keyOverride = alt;
          triedKeys.add(alt);
          stats.keyFallbacks += 1;
          log(`${req.method} ${reqPath} gemini/astra: активный ключ группы default — сразу беру ключ пула вне default (ключи ***${String(activeNow).slice(-6)} → ***${String(alt).slice(-6)})`);
        }
      }
    }
    // 🔒 Липкий спред: новый диалог закрепляется за ключом пула на всю сессию, чтобы
    // прогретый prompt_cache_key не размазывался (см. stickyKeyFor). Ставим ПОСЛЕ
    // групповых правил: явный keyOverride (gemini/default) важнее закрепления.
    if (KEY_STICKY_SPREAD && !keyOverride) {
      stickyFp = stickyFingerprint(req, rawBody0);
      const sticky = stickyKeyFor(stickyFp);
      if (sticky) { keyOverride = sticky; triedKeys.add(sticky); }
    }
    makeUpstream();
    scheduleHedge();
  });

  req.on('error', () => { aborted = true; for (const attemptReq of activeSet) releaseAttemptLease(attemptReq); stopTimer(); for (const x of activeSet) { try { x.destroy(); } catch (e) {} } activeSet.clear(); if (hedgeTimer !== null) { clearTimeout(hedgeTimer); hedgeTimer = null; } });
  res.on('error', () => { aborted = true; for (const attemptReq of activeSet) releaseAttemptLease(attemptReq); stopTimer(); for (const x of activeSet) { try { x.destroy(); } catch (e) {} } activeSet.clear(); if (hedgeTimer !== null) { clearTimeout(hedgeTimer); hedgeTimer = null; } });
  res.on('close', () => {
    if (!res.writableEnded) {
      aborted = true;
      for (const attemptReq of activeSet) releaseAttemptLease(attemptReq);
      ev.note('clientgone');
      // 🪤 Без этой строки уход клиента приходилось восстанавливать по front-door и
      // цепочкам пингов: 05.09 на разбор одного такого случая ушло десять минут, а ответ
      // оказался «клиент сдался сам через 12 минут, пока шлюз ещё отвечал». Теперь видно
      // сразу: сколько прожил запрос, шло ли содержимое и сколько его ушло.
      log(`${req.method} ${reqPath} клиент ушёл через ${Math.round((Date.now() - started) / 1000)}с`
        + ` (${contentSent ? `содержимое шло, отдано ${sentBytes}Б` : 'содержимого не было'}`
        + `${clientSSE ? ', канал был открыт' : ''}${keepalives ? `, пингов ${keepalives}` : ''})`);
      stopTimer();
      for (const x of activeSet) { try { x.destroy(); } catch (e) {} }
      activeSet.clear();
      if (hedgeTimer !== null) { clearTimeout(hedgeTimer); hedgeTimer = null; }
    }
  });
  req.on('close', () => {
    if (!req.complete) {
      aborted = true;
      for (const attemptReq of activeSet) releaseAttemptLease(attemptReq);
      stopTimer();
      for (const x of activeSet) { try { x.destroy(); } catch (e) {} }
      activeSet.clear();
      if (hedgeTimer !== null) { clearTimeout(hedgeTimer); hedgeTimer = null; }
    }
  });
});

// Самопроверка нетривиальной логики: `node keepalive-proxy.js selftest`.
// Адаптировано под наши сигнатуры (remapHaiku / wantsStream / isTransientBody).
// applyPatch пишет в CONFIG_FILE — запоминаем живой конфиг и возвращаем как было,
// иначе прогон затрёт настройку, выставленную через дашборд.
if (process.argv[2] === 'selftest') {
  const assert = require('assert');
  const parse = (b) => JSON.parse(b.toString('utf8'));

  // ── NOSTREAM: разворот готового JSON в SSE (jsonMessageToSse) ────────────────
  // justwoker (06.10): по стриму блоки приходят без текста, в не-стриме текст есть.
  // Проверяем, что разворот даёт валидный поток и что кривизна их индексов не проезжает.
  {
    const j = JSON.stringify({ id: 'msg_1', model: 'claude-opus-4-8', stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: 'размышление' }, { type: 'text', text: 'привет' }],
      usage: { input_tokens: 11, output_tokens: 22 } });
    const sse = jsonMessageToSse(j, 'claude-opus-4-8[1m]');
    assert.ok(sse && sse.includes('event: message_start'), 'NOSTREAM: поток начинается message_start');
    assert.ok(sse.includes('"model":"claude-opus-4-8[1m]"'), 'NOSTREAM: имя в ответе - эхо с [1m], не их model');
    assert.ok(sse.includes('"text":"привет"'), 'NOSTREAM: текст из не-стрима доехал до клиента');
    assert.ok(sse.includes('event: content_block_stop') && sse.includes('event: message_stop'),
      'NOSTREAM: блок закрыт и поток закрыт');
    assert.ok(!/"index":[1-9]/.test(sse), 'NOSTREAM: индексы только нулевые — их `index:1` не переносим');
    assert.ok(!/"type":"thinking"/.test(sse), 'NOSTREAM: блок размышлений в поток не идёт');
    assert.strictEqual(jsonMessageToSse('не json вовсе', 'x'), null, 'NOSTREAM: не-JSON → null');
    assert.strictEqual(jsonMessageToSse('{"error":{"code":"x"}}', 'x'), null, 'NOSTREAM: отказ шлюза → null');

    // 🪤 Регрессия 09.10: переносились только текстовые блоки, и вызов инструмента
    // пропадал - клиент отвечал «The model's tool call could not be parsed».
    const jt = JSON.stringify({ id: 'msg_2', model: 'claude-opus-4-8', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Сейчас прочитаю файл.' },
                { type: 'tool_use', id: 'toolu_abc', name: 'Read', input: { file_path: '/etc/hosts' } }] });
    const st = jsonMessageToSse(jt, 'claude-opus-4-8[1m]');
    assert.ok(st.includes('"type":"tool_use"'), 'NOSTREAM: блок tool_use доехал до клиента');
    assert.ok(st.includes('"id":"toolu_abc"') && st.includes('"name":"Read"'), 'NOSTREAM: id и имя инструмента на месте');
    assert.ok(st.includes('input_json_delta') && st.includes('/etc/hosts'), 'NOSTREAM: аргументы вызова доехали');
    assert.ok(st.includes('"stop_reason":"tool_use"'), 'NOSTREAM: stop_reason переключён на tool_use');
    assert.ok(st.indexOf('"index":0') < st.indexOf('"index":1'), 'NOSTREAM: блоки идут по порядку, индексы без дырок');
    assert.ok(!/"index":[2-9]/.test(st), 'NOSTREAM: лишних индексов нет');
  }

  // ── Фильтр пустого text-блока odyssey (makeEmptyTextFilter) ──────────────────
  // Точный поток odyssey: пустой text (idx0) без дельт, thinking (idx1) с дельтой,
  // tool_use (idx2), затем stop idx2 и stop idx0, message_delta/stop.
  const ODY = [
    'event: message_start\ndata: {"type":"message_start","message":{"model":"openai/gpt-6-astra[1m]","content":[]}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":""}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"hi"}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"call_x","name":"write_file","input":{}}}',
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{}"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].map((e) => e + '\n\n').join('');
  const runFilter = (buf) => {
    const f = makeEmptyTextFilter();
    return Buffer.concat([f.feed(buf), f.end()]).toString('utf8');
  };
  const dataObjs = (s) => s.split('\n\n').filter(Boolean)
    .map((ev) => { const m = ev.match(/data: (\{.*\})/s); return m ? JSON.parse(m[1]) : null; })
    .filter(Boolean);

  // Валидность потока: индексы стартов подряд с 0, каждый старт закрыт ровно одним stop.
  const assertWellFormed = (objs, label) => {
    let expect = 0;
    const open = new Set();
    for (const o of objs) {
      if (o.type === 'content_block_start') {
        assert.strictEqual(o.index, expect, `${label}: старт по порядку (${o.index}!=${expect})`);
        open.add(o.index); expect += 1;
      } else if (o.type === 'content_block_stop') {
        assert.ok(open.has(o.index), `${label}: stop без старта (idx ${o.index})`);
        open.delete(o.index);
      } else if (o.type === 'content_block_delta') {
        assert.ok(open.has(o.index), `${label}: дельта в незакрытый/несуществующий блок (idx ${o.index})`);
      }
    }
    assert.strictEqual(open.size, 0, `${label}: остались незакрытые блоки`);
  };

  const outWhole = runFilter(Buffer.from(ODY, 'utf8'));
  const objsWhole = dataObjs(outWhole);
  assertWellFormed(objsWhole, 'tool');
  // пустой text-блок исчез
  assert.ok(!objsWhole.some((o) => o.type === 'content_block_start' && o.content_block && o.content_block.type === 'text'),
    'empty-text: пустой text-блок выброшен');
  // thinking→0, tool_use→1
  const think = objsWhole.find((o) => o.type === 'content_block_start' && o.content_block && o.content_block.type === 'thinking');
  const tool = objsWhole.find((o) => o.type === 'content_block_start' && o.content_block && o.content_block.type === 'tool_use');
  assert.ok(think && think.index === 0, 'empty-text: thinking → 0');
  assert.ok(tool && tool.index === 1, 'empty-text: tool_use → 1');
  // thinking odyssey не закрывает — синтезируем; итого два stop (0 и 1)
  const stops = objsWhole.filter((o) => o.type === 'content_block_stop').map((o) => o.index).sort();
  assert.deepStrictEqual(stops, [0, 1], 'empty-text: оба блока закрыты (thinking-stop синтезирован)');
  assert.ok(objsWhole.some((o) => o.type === 'message_delta' && o.delta.stop_reason === 'tool_use'),
    'empty-text: message_delta на месте');
  assert.ok(objsWhole.some((o) => o.type === 'message_stop'), 'empty-text: message_stop на месте');

  // тот же результат при разрезе потока пополам (буферизация по границе события)
  const half = Math.floor(Buffer.byteLength(ODY, 'utf8') / 2);
  const b = Buffer.from(ODY, 'utf8');
  const f2 = makeEmptyTextFilter();
  const outSplit = Buffer.concat([f2.feed(b.subarray(0, half)), f2.feed(b.subarray(half)), f2.end()]).toString('utf8');
  assert.strictEqual(outSplit, outWhole, 'empty-text: разрез потока не меняет результат');

  // 🔴 Регресс той поломки, что съедала текст: обычный ответ, где text_delta приходит
  // ПОЗЖЕ блока thinking. Текст обязан выжить.
  const PLAIN = [
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":""}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"hmm"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello world"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].map((e) => e + '\n\n').join('');
  const objsPlain = dataObjs(runFilter(Buffer.from(PLAIN, 'utf8')));
  assertWellFormed(objsPlain, 'plain');
  assert.ok(objsPlain.some((o) => o.type === 'content_block_delta' && o.delta.type === 'text_delta' && o.delta.text === 'hello world'),
    'empty-text: настоящий текст (поздняя дельта) НЕ съеден');
  assert.ok(objsPlain.some((o) => o.type === 'content_block_start' && o.content_block.type === 'text'),
    'empty-text: живой text-блок присутствует');

  // ЖИВОЙ text-блок первым (без thinking) — «Say hi»
  const LIVE = [
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].map((e) => e + '\n\n').join('');
  const objsLive = dataObjs(runFilter(Buffer.from(LIVE, 'utf8')));
  assertWellFormed(objsLive, 'live');
  assert.ok(objsLive.some((o) => o.type === 'content_block_start' && o.content_block.type === 'text' && o.index === 0),
    'empty-text: живой text-блок сохранён');
  assert.ok(objsLive.some((o) => o.type === 'content_block_delta' && o.delta.type === 'text_delta'),
    'empty-text: text_delta живого блока сохранена');

  let savedCfg = null;
  try { savedCfg = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch (e) { /* файла нет */ }

  // ремап haiku: приоритет у ar-modelmap.json (правится на вкладке), env HAIKU_TO_MODEL —
  // только fallback для пустого тира. Ассерт читает живой файл, поэтому сверяемся с
  // ним, а не с env: иначе смена haiku-тира в дашборде «ломала» бы selftest.
  const mapHaiku = (readModelMap() || {}).haiku || '';
  // Ветку с конвертером проверяем при заведомо включённом гейте: у чужого шлюза
  // (tabi/gorouter) gpt-цель haiku намеренно не ремапится — это отдельный ассерт ниже.
  const haikuGate = GPT_PROXY_ENABLED;
  GPT_PROXY_ENABLED = true;
  const h = remapHaiku('POST', '/v1/messages', Buffer.from(JSON.stringify({ model: 'claude-haiku-4-5-20251001', messages: [] })));
  GPT_PROXY_ENABLED = haikuGate;
  assert.ok(h, 'haiku должен ремапиться');
  assert.strictEqual(parse(h.body).model, mapHaiku || HAIKU_TO_MODEL, 'haiku -> тир из маппинга (или env-fallback)');
  // и уходит туда, куда указывает тип цели: gpt-цель → конвертер, claude-цель → agentrouter
  assert.strictEqual(
    h.host,
    isGptLike(mapHaiku || HAIKU_TO_MODEL) ? gptProxy.host : upstream.host,
    'haiku-цель роутится по своему типу');
  // ремап: не-маппленная модель (не haiku, не gpt, без суффикса) — passthrough (null)
  const o = Buffer.from(JSON.stringify({ model: 'custom-model-x' }));
  assert.strictEqual(remapHaiku('POST', '/v1/messages', o), null, 'не-маппленная модель без изменений');
  // Gemini живёт у вендора только на OpenAI chat-пути (замер 05.12.2026), поэтому
  // обязан уйти на конвертер, а не на нативный /v1/messages.
  GPT_PROXY_ENABLED = true;
  const gem = remapHaiku('POST', '/v1/messages', Buffer.from(JSON.stringify({ model: 'gemini-4-carbon[1m]', messages: [] })));
  GPT_PROXY_ENABLED = haikuGate;
  assert.ok(gem, 'gemini должен уходить на конвертер');
  assert.strictEqual(gem.host, gptProxy.host, 'gemini -> конвертер, не agentrouter.org');
  assert.strictEqual(parse(gem.body).model, 'gemini-4-carbon', 'gemini уезжает без метки окна');
  assert.strictEqual(isGeminiModel('gemini-4-neon'), true, 'gemini-4-neon = gemini');
  assert.strictEqual(isGeminiModel('claude-opus-5'), false, 'claude - не gemini');
  assert.strictEqual(isGeminiModel('muse-gemini-x'), false, 'gemini не в начале имени - не переключаем');
  // ремап: не-JSON не трогаем (null)
  assert.strictEqual(remapHaiku('POST', '/v1/messages', Buffer.from('not json')), null, 'не-JSON без изменений');
  // ремап: не /v1/messages не трогаем
  assert.strictEqual(remapHaiku('POST', '/v1/count_tokens', o), null, 'не /v1/messages без изменений');
  // роутинг gpt: куда уходит — решает ЖИВАЯ карта mm.gpt. Пустая → конвертер :20132
  // с нетронутым телом; gpt-цель → конвертер с переписанной моделью; не-gpt цель
  // (11.09: glm-5.3) → свой upstream с переписанной моделью. Ассерт обязан читать
  // карту, а не предполагать её пустой — иначе любая настройка mm.gpt с вкладки
  // роняет selftest ложным красным (поймано 11.09 при mm.gpt=glm-5.3).
  // Обе ветки гейта проверяем явно, чтобы прогон не зависел от UPSTREAM инстанса.
  const gptWas = GPT_PROXY_ENABLED;
  GPT_PROXY_ENABLED = true;
  const g = remapHaiku('POST', '/v1/messages?beta=true', Buffer.from(JSON.stringify({ model: 'gpt-5.6-sol', messages: [] })));
  const mmg = String(readModelMap().gpt || '');
  if (mmg) {
    const want = upstreamModelFor(mmg, 'gpt-5.6-sol');
    assert.ok(g, 'gpt с заданным mm.gpt должен роутиться');
    assert.strictEqual(parse(g.body).model, want, 'модель gpt переписана на цель mm.gpt');
    assert.strictEqual(g.host, isGptLike(mmg) ? gptProxy.host : upstream.host,
      'маршрут gpt выбирается по типу цели mm.gpt (gpt → конвертер, прочая → свой шлюз)');
  } else {
    assert.ok(g, 'gpt должен уходить на конвертер');
    assert.strictEqual(g.host, gptProxy.host, 'gpt -> gpt-прокси');
    assert.strictEqual(parse(g.body).model, 'gpt-5.6-sol', 'модель gpt не переписывается');
  }
  // роутинг gpt не зависит от HAIKU_REMAP: флаг про маппинг тиров, а не про конвертер.
  // Само поведение при HAIKU_REMAP=0 в одном процессе не проверить (const), но
  // gpt-ветка стоит ДО этой проверки в remapHaiku — см. комментарий там.

  // ── чужой шлюз: конвертер :20132 агентроутеровский, туда нельзя уводить gpt
  // с инстанса tabi/gorouter (чужой ключ + чужой content-filter). GPT_PROXY_ENABLED=false
  // → gpt остаётся passthrough на своём upstream.
  GPT_PROXY_ENABLED = false;
  try {
    const gnc = remapHaiku('POST', '/v1/messages', Buffer.from(JSON.stringify({ model: 'gpt-5.6-sol', messages: [] })));
    if (mmg) {
      // Карта задана — она уважается и без конвертера: цель уходит на СВОЙ шлюз,
      // а не на чужой :20132 (живой инстанс тут агентроутеровский, чужих нет).
      assert.ok(gnc && gnc.host !== gptProxy.host,
        'без своего конвертера gpt не уводится на :20132 (цель mm.gpt идёт на свой шлюз)');
      assert.strictEqual(parse(gnc.body).model, upstreamModelFor(mmg, 'gpt-5.6-sol'),
        'модель переписана на цель mm.gpt и без конвертера');
    } else {
      assert.strictEqual(gnc, null, 'без своего конвертера gpt не уводится на :20132');
    }
    const hb = remapHaiku('POST', '/v1/messages', Buffer.from(JSON.stringify({ model: 'claude-haiku-4-5', messages: [] })));
    if (isGptLike(mapHaiku || '')) {
      // Маппинг тира на gpt-цель БЕЗ конвертера: цель уважаем (тело переписано), но
      // отдаём её своему же шлюзу — уводить на чужой :20132 нельзя. Ассерт правлен
      // 22.08: ждал null, хотя remapHaiku эту ветку обрабатывает явно (см. там
      // «Конвертера нет — маппинг уважаем, но модель отдаём своему же шлюзу»).
      // Из-за расхождения весь selftest падал ДО остальных проверок.
      assert.strictEqual(hb && hb.host, upstream.host, 'gpt-цель haiku без конвертера идёт на свой шлюз');
      assert.ok(hb && hb.body.toString('utf8').includes(`"model":"${mapHaiku}"`), 'тело переписано на gpt-цель');
    } else if (mapHaiku) {
      // haiku замаплен на claude-цель — маппинг работает и без конвертера
      assert.strictEqual(hb && hb.host, upstream.host, 'claude-цель haiku идёт на свой шлюз');
    }
  } finally {
    GPT_PROXY_ENABLED = gptWas;
  }

  // ── имя модели в ответе: возвращаем клиенту то, что он просил ──
  // Шлюз отдаёт внутреннее имя (anthropic/…-ps-aws-dst) → в статусбаре мусор.
  assert.strictEqual(
    rewriteModelJson('{"type":"message","model":"anthropic/claude-opus-5-ps-aws-dst","role":"assistant"}', 'claude-opus-5'),
    '{"type":"message","model":"claude-opus-5","role":"assistant"}',
    'имя модели в ответе подменяется на запрошенное');
  // message_start в SSE — там же, где CC читает модель для бара
  assert.ok(
    rewriteModelJson('event: message_start\ndata: {"type":"message_start","message":{"id":"x","model":"anthropic/claude-opus-5-ps-aws-dst"}}\n\n', 'claude-opus-5[1m]')
      .includes('"model":"claude-opus-5[1m]"'),
    'подмена работает в message_start');
  // Эхо-инъекция 1M: голое имя от оркестратора получает [1m], явное окно уважаем.
  assert.strictEqual(echoModelFor('claude-sonnet-5'), 'claude-sonnet-5[1m]',
    'голый sonnet от оркестратора получает 1M-окно');
  assert.strictEqual(echoModelFor('gpt-5.6-sol'), 'gpt-5.6-sol[1m]',
    'голая gpt-модель нового окна получает 1M-окно');
  assert.strictEqual(echoModelFor('claude-opus-5[1m]'), 'claude-opus-5[1m]',
    'готовый [1m] не дублируется');
  assert.strictEqual(echoModelFor('gpt-5.6-luna[200k]'), 'gpt-5.6-luna[200k]',
    'явный [200k] не переписывается за спиной пользователя');
  assert.strictEqual(echoModelFor(''), '', 'пустое имя не трогаем');
  // патчим ТОЛЬКО первое вхождение (имя модели), остальной JSON не трогаем
  assert.strictEqual(
    rewriteModelJson('{"model":"up","messages":[{"model":"nested"}]}', 'req'),
    '{"model":"req","messages":[{"model":"nested"}]}',
    'патчится только первое поле model');
  // пустой clientModel = не трогаем ничего
  assert.strictEqual(rewriteModelJson('{"model":"up"}', ''), '{"model":"up"}', 'без clientModel без изменений');
  // тело без поля model не ломается
  assert.strictEqual(rewriteModelJson('{"type":"ping"}', 'claude-opus-5'), '{"type":"ping"}', 'нет поля model — как есть');

  // классификатор: китайский «нет доступа» — постоянная ошибка, НЕ ретраить
  assert.strictEqual(
    isTransientBody(403, Buffer.from('{"error":{"message":"该令牌无权访问模型 claude-haiku-4-5"}}')),
    false, 'zh 无权访问 = постоянная');
  // классификатор: отклонение контента шлюзом детерминировано — НЕ ретраить
  assert.strictEqual(
    isTransientBody(500, Buffer.from('{"error":{"message":"sensitive words detected (request id: 2026)"}}')),
    false, 'sensitive words = постоянная, ретрай только жжёт запросы');
  assert.strictEqual(isTransientBody(400, Buffer.from('content-blocked')), false, 'content-blocked = постоянная');
  // классификатор: транзиентное всё ещё ретраим
  assert.strictEqual(isTransientBody(403, Buffer.from('unauthorized client detected')), true, 'транзиентное ретраим');
  assert.strictEqual(isTransientBody(429, Buffer.from('')), true, 'пустое тело ретраим');
  // классификатор: постоянные (в т.ч. новые из апдейта v1tusha)
  assert.strictEqual(isTransientBody(500, Buffer.from('missing required field')), false, 'missing required = постоянная');
  assert.strictEqual(isTransientBody(500, Buffer.from('model not supported')), false, 'not supported = постоянная');

  // ── 522 от Cloudflare: структурные поля решают, а не проза ───────────────────
  // Инцидент 23.08: тело содержало `owner_action_required`, слово `required` попадало
  // в RETRY_NO, ошибка считалась постоянной, ретрая не было — агенты легли.
  const cf522 = JSON.stringify({
    success: false, retryable: true, retry_after: 120,
    error_category: 'origin',
    errors: [{ code: 'owner_action_required', message: 'Web server is down (Error 522)' }],
  });
  assert.strictEqual(isTransientBody(522, Buffer.from(cf522)), true,
    '522 с retryable:true ретраим, несмотря на owner_action_required в теле');
  // Тот же текст БЕЗ структурных полей больше не ловится словарём: lookbehind
  // отсекает `*_required`, оставляя честное «field is required».
  assert.strictEqual(isTransientBody(522, Buffer.from('owner_action_required: Web server is down')), true,
    'owner_action_required без полей больше не считается постоянной');
  assert.strictEqual(isTransientBody(400, Buffer.from('field model is required')), false,
    '«field is required» по-прежнему постоянная');
  // retryable:false — уважаем, даже если проза выглядит транзиентной.
  assert.strictEqual(isTransientBody(503, Buffer.from('{"retryable":false,"error":{"message":"service unavailable"}}')), false,
    'retryable:false сильнее словаря RETRY_OK');
  // Поле внутри error, а не в корне.
  assert.strictEqual(isTransientBody(500, Buffer.from('{"error":{"retryable":true,"message":"bad request"}}')), true,
    'retryable внутри error читается и бьёт RETRY_NO');
  // Категории.
  assert.strictEqual(isTransientBody(502, Buffer.from('{"error_category":"origin"}')), true, 'категория origin = транзиентная');
  assert.strictEqual(isTransientBody(500, Buffer.from('{"error_category":"configuration"}')), false, 'категория configuration = постоянная');
  // Не-JSON и мусор не должны ронять классификатор.
  assert.strictEqual(structuredRetry('<html>502 Bad Gateway</html>'), null, 'не-JSON → решают словари');
  assert.strictEqual(structuredRetry('null'), null, 'JSON null → решают словари');
  assert.strictEqual(retryAfterSec(cf522), 120, 'retry_after читается');
  assert.strictEqual(retryAfterSec('не json'), null, 'retry_after из мусора — null');

  // ── быстрый 5xx: повтор не поможет (замер 17.09, Odyssey) ────────────────────
  // Тело живого случая: 502 с «error code: 502» ушло за 0.49с, а прокси честно
  // отработал 6 повторов и 55с. Такое тело транзиентно ПО СТАТУСУ, но не по смыслу.
  const FAST_502 = '{"type":"error","error":{"type":"api_error","message":"error code: 502"}}';
  assert.strictEqual(isFastFail5xx(502, Buffer.from(FAST_502), 490), true,
    'мгновенный 502 без структурных полей = постоянная ошибка');
  assert.strictEqual(isTransientBody(502, Buffer.from(FAST_502)), true,
    'при этом сам классификатор по телу её транзиентной и считает — потому решение и вынесено отдельно');
  assert.strictEqual(isFastFail5xx(502, Buffer.from(FAST_502), 2500), false,
    'тот же 502 через 2.5с — уже медленный, ретраим как раньше');
  assert.strictEqual(isFastFail5xx(502, Buffer.from(FAST_502), RETRY_FAST_FAIL_MS), false,
    'граница порога включительна в сторону ретрая: ровно 2000мс ещё ретраим');
  assert.strictEqual(isFastFail5xx(503, Buffer.from('{"retryable":true,"error":{"message":"overloaded"}}'), 300), false,
    'слово сервера сильнее времени: retryable:true ретраим даже на мгновенном ответе');
  assert.strictEqual(isFastFail5xx(522, Buffer.from('{"retry_after":120}'), 300), false,
    'retry_after — тоже структурный вердикт, его не перебиваем');
  assert.strictEqual(isFastFail5xx(500, Buffer.from('{"error_category":"origin"}'), 300), false,
    'error_category=origin транзиентна всегда — это нехватка стороны ЗА шлюзом');
  assert.strictEqual(isFastFail5xx(429, Buffer.from(''), 300), false,
    '429 ведёт себя как раньше: это троттлинг, а не отказ канала');
  assert.strictEqual(isFastFail5xx(401, Buffer.from('nope'), 300), false,
    '401 мимо нового правила — у него своя судьба (ротация ключа)');
  assert.strictEqual(isFastFail5xx(200, Buffer.from('{}'), 100), false,
    'успешный ответ правило не трогает вовсе');
  // Границы правила: два случая, где по времени судить нельзя, и они НЕ переходят
  // в постоянные — иначе сужение вышло бы за пределы замеренного случая.
  assert.strictEqual(isFastFail5xx(502, Buffer.from(''), 400), false,
    'пустое тело мгновенного 502 — сбой прослойки, а не отказ канала: ретраим как раньше');
  assert.strictEqual(isFastFail5xx(503, Buffer.from('service unavailable'), 400), false,
    'мгновенный 503 со словом из RETRY_OK — «канал занят», повтор осмыслен');

  // ── авторотация: отказ по деньгам ловится в ОБЕИХ формулировках ──────────────
  // Это те самые два текста, которые до ротации вели в разные тупики: китайский
  // улетал клиенту как 403, английский жёг три попытки и отдавал 502.
  const ZH_OOB = '{"error":{"message":"预扣费额度失败, 用户剩余额度: $0.309854, 需要预扣费额度: $0.800000 (request id: 2026)"}}';
  const EN_OOB = '{"error":{"type":"bad_response_status_code","message":"Insufficient account balance (request id: 2026)"}}';
  assert.strictEqual(rotateReason(403, Buffer.from(ZH_OOB)), 'out-of-balance', 'zh предоплата не прошла = нет баланса');
  assert.strictEqual(rotateReason(403, Buffer.from(EN_OOB)), 'out-of-balance', 'en Insufficient balance = нет баланса');
  assert.strictEqual(rotateReason(402, Buffer.from('余额不足')), 'out-of-balance', '402 + 余额不足 = нет баланса');
  // Odyssey (17.09): свой шлюз, своя формулировка, тот же смысл «на ЭТОМ аккаунте кончились
  // деньги». Снято живьём с боевого :20170 — до правки этот текст уезжал клиенту как есть.
  const OD_OOB = '{"type":"error","error":{"type":"billing_error","message":"Your credit balance is empty. Add credit or start an Odyssey subscription to keep making requests."}}';
  assert.strictEqual(rotateReason(402, Buffer.from(OD_OOB)), 'out-of-balance', 'odyssey: credit balance is empty = нет баланса');
  assert.strictEqual(neededUsd(OD_OOB), null, 'у odyssey цифр в тексте нет — планка кандидата берётся из moneyMinBal');
  // А тот же 402 у agentrouter значит СОВСЕМ другое — пул наливки пуст, аккаунт тут ни при
  // чём: ротации на нём нет, этим занимается ветка ухода из пула. Формулировку не смешивать.
  assert.strictEqual(rotateReason(402, Buffer.from('{"error":{"message":"Budget pool quota has been exhausted"}}')), null,
    'пул наливки ≠ нет денег на аккаунте: подменой ключа это не лечится');
  // Числа из китайского текста: по ним выбирается кандидат и уточняется кеш баланса.
  assert.strictEqual(neededUsd(ZH_OOB), 0.8, 'нужно $0.80 распарсилось');
  assert.strictEqual(leftUsd(ZH_OOB), 0.309854, 'осталось $0.31 распарсилось');
  assert.strictEqual(neededUsd(EN_OOB), null, 'у английского текста цифр нет — это не ошибка');
  // Третья формулировка — англоязычный перевод той же китайской предоплаты (`预扣费额度失败`
  // дословно и есть «pre-consume quota failed»). Поймана живьём 22.08 дважды: не совпадала
  // ни с одним списком, зато RETRY_NO матчил слово `quota` → «постоянная ошибка» → 403 в
  // лицо. Доллар в ней ПОЛНОШИРИННЫЙ (U+FF04), из-за чего суммы молча не читались, а это
  // хуже несовпадения: планка кандидата падала до MONEY_MIN_BAL и ротация шла в тот же тупик.
  const EN_PRE = '{"error":{"message":"pre-consume quota failed, user quota: ＄0.055238, need quota: ＄1.797580 (request id: 20260822132728743038807xq9qve9y9lsyJ)"}}';
  assert.strictEqual(rotateReason(403, Buffer.from(EN_PRE)), 'out-of-balance', 'en предоплата не прошла = нет баланса');
  assert.strictEqual(neededUsd(EN_PRE), 1.79758, 'нужно $1.80 прочитано из полноширинного ＄');
  assert.strictEqual(leftUsd(EN_PRE), 0.055238, 'осталось $0.055 — метка user quota не перехлестнулась с need quota');
  assert.strictEqual(rotateReason(200, Buffer.from(EN_PRE)), null, 'эхо английской формулировки в 200 — не отказ');
  // Четвёртая формулировка — тот же смысл словами в обратном порядке, снята живьём 17.09 с
  // боевого AgentRouter: `insufficient user quota` ловилось, а `user quota is not enough` —
  // нет. 403 уезжал клиенту, и Claude Code показывал владельцу «Please run /login» вместо
  // молчаливой подмены аккаунта. Второй вид — то же тело в конверте Anthropic.
  const AR_QUOTA = '{"error":{"message":"user quota is not enough (request id: 20260918005258839199178snqllZ9bDMT0Y)","type":"new_api_error"}}';
  const AR_QUOTA_ANTH = '{"type":"error","error":{"type":"invalid_request_error","message":"user quota is not enough (request id: 20260918005258839199178snqllZ9bDMT0Y)"}}';
  assert.strictEqual(rotateReason(403, Buffer.from(AR_QUOTA)), 'out-of-balance', 'ar: user quota is not enough = нет денег');
  assert.strictEqual(rotateReason(403, Buffer.from(AR_QUOTA_ANTH)), 'out-of-balance', 'тот же текст в конверте Anthropic');
  assert.strictEqual(leftUsd(AR_QUOTA), null, 'в этой формулировке цифр нет — планка кандидата из moneyMinBal');
  assert.strictEqual(rotateReason(200, Buffer.from(AR_QUOTA)), null, 'эхо той же фразы в 200 — не отказ');
  // 🔴 JarvisAI (17.12.2026): дневная квота astra при живом балансе.
  const JV_ASTRA = '{"error":{"code":"astra_daily_limit","message":"Astra 系列（gpt-6.3-astra / gpt-6-astra）今日份已用光（$100.52 / $100.00）。… Today\'s Astra allowance is used up."}}';
  assert.strictEqual(rotateReason(403, Buffer.from(JV_ASTRA)), 'out-of-balance', 'jarvis: дневная квота astra = повод сменить аккаунт');
  // Слово `quota` само по себе деньгами не является: у New-API так же звучат «нет прав на
  // модель» и лимит запросов. Ротация на них крутила бы пул зря, не вылечив запрос.
  assert.strictEqual(rotateReason(403, Buffer.from('{"error":{"message":"quota exceeded for this model"}}')), null, 'просто quota ≠ нет денег');
  // Мёртвый ключ — тоже причина уйти, но с другой пометкой (аккаунт → dead).
  assert.strictEqual(rotateReason(403, Buffer.from('{"error":{"message":"User has been banned"}}')), 'dead', 'бан = мёртвый ключ');
  // 🔴 Живой 429 Premier (13.12.2026): «Оставшегося дневного лимита не хватает для этой
  // модели (он общий с чатом). Выберите модель полегче…». Регулярка знала только
  // «дневной лимит исчерпан» и «daily limit reached», совпадения не было — ротация
  // молчала при пуле с 96% свободной квоты, и 429 уезжал клиенту.
  const PM_LOW_429 = '{"error":{"message":"API Error: Request rejected (429) · Оставшегося дневного лимита не хватает для этой модели (он общий с чатом). Выберите модель полегче или дождитесь обновления лимита — в 00:00 по Москве — через 13 ч 31 мин."}}';
  assert.strictEqual(rotateReason(429, Buffer.from(PM_LOW_429)), 'out-of-balance',
    'premier: «дневного лимита не хватает» на 429 = конец квоты');
  assert.strictEqual(rotateReason(429, Buffer.from('Not enough of the daily limit left for this model: pick a lighter model')), 'out-of-balance',
    'premier EN: not enough of the daily limit');
  assert.strictEqual(rotateReason(200, Buffer.from(PM_LOW_429)), null,
    'эхо того же текста в 200 — не отказ');
  assert.strictEqual(rotateReason(429, Buffer.from('Rate limit exceeded, retry later')), null,
    'рядовой rate limit по-прежнему не ротирует');
  assert.strictEqual(rotateReason(401, Buffer.from('无效的令牌')), 'dead', 'zh невалидный токен = мёртвый ключ');
  // НЕ ротируем на том, что деньгами не является: нет доступа к модели, фильтр
  // контента, транзиентная 500, WAF. Иначе подмена аккаунта ничего не лечит, а
  // пул прокручивается зря.
  assert.strictEqual(rotateReason(403, Buffer.from('该令牌无权访问模型 claude-haiku-4-5')), null, 'нет прав на модель ≠ нет денег');
  assert.strictEqual(rotateReason(403, Buffer.from('unauthorized client detected')), null, 'WAF ≠ нет денег');
  assert.strictEqual(rotateReason(500, Buffer.from(EN_OOB)), null, 'фраза при 500 не считается отказом по деньгам');
  assert.strictEqual(rotateReason(200, Buffer.from(ZH_OOB)), null, 'эхо текста в 200 не считается отказом');
  // Цель звонка выводится из апстрима, а не из env (спавнов прокси три, env разъезжался).
  assert.strictEqual(GW_BY_HOST['gorouter.app'], 'go', 'gorouter.app → пул go');
  assert.strictEqual(GW_BY_HOST['agentrouter.org'], 'ar', 'agentrouter.org → пул ar');
  assert.strictEqual(GW_BY_HOST['api.justwoker.icu'], 'jw', 'api.justwoker.icu (с поддоменом!) → пул jw');
  assert.strictEqual(GW_BY_HOST['seekai.cc'], 'sk', 'seekai.cc → пул sk');
  assert.strictEqual(GW_BY_HOST['api.malibu.tech'], 'mb', 'api.malibu.tech → пул mb (инференс-хост, не витрина)');
  assert.ok(FLAT_RATE_HOSTS.has('seekai.cc'), 'seekai.cc в плоских тарифах — мульти-запрос выключен (замер 24.08: ~3.2¢ за вызов)');
  assert.strictEqual(GW_BY_HOST['api.hcnsec.cn'], 'hn', 'api.hcnsec.cn (с поддоменом!) → пул hn');
  assert.ok(!FLAT_RATE_HOSTS.has('api.hcnsec.cn'), 'hcnsec тарифицируется по токенам, не за запрос — в плоских его быть не должно');
  assert.strictEqual(GW_BY_HOST['api.anthropic.com'], undefined, 'чужой хост → ротации нет');

  // publicState отдаёт апстрим и пре-коммит, без сюрпризов
  const pub = publicState();
  assert.strictEqual(pub.upstream, UPSTREAM, 'publicState отдаёт upstream');
  assert.strictEqual(typeof pub.uptime_ms, 'number', 'publicState отдаёт uptime_ms');
  assert.strictEqual(pub.rotate.provider, ROTATE_PROVIDER || null, 'publicState отдаёт пул ротации');

  // wantsStream: пре-коммит заголовков имеет смысл только для стримовых запросов
  assert.strictEqual(wantsStream('POST', '/v1/messages', {}, Buffer.from('{"model":"x","stream":true}')), true, 'stream:true = поток');
  assert.strictEqual(wantsStream('POST', '/v1/messages', {}, Buffer.from('{"model":"x"}')), false, 'без stream = не поток');
  assert.strictEqual(wantsStream('POST', '/v1/messages', { accept: 'text/event-stream' }, Buffer.alloc(0)), true, 'accept SSE = поток');
  assert.strictEqual(wantsStream('POST', '/v1/messages', {}, Buffer.from('not json')), false, 'не-JSON = не поток');
  assert.strictEqual(wantsStream('GET', '/v1/messages', {}, Buffer.alloc(0)), false, 'GET = не поток');

  // Ручки мульти-запроса/пре-коммита на лету: применяются, мусор игнорируется, дурь зажимается.
  applyPatch({ hedgeMs: 7000, maxAttempts: 4, preCommitMs: 12000 });
  assert.strictEqual(cfg.hedgeMs, 7000, 'hedgeMs применился');
  assert.strictEqual(cfg.maxAttempts, 4, 'maxAttempts применился');
  assert.strictEqual(cfg.preCommitMs, 12000, 'preCommitMs применился');
  applyPatch({ hedgeMs: 5, maxAttempts: 999, preCommitMs: 999999 }); // опечатка -> зажимаем
  assert.strictEqual(cfg.hedgeMs, 1000, 'hedgeMs зажат по нижней границе');
  assert.strictEqual(cfg.maxAttempts, 10, 'maxAttempts зажат по верхней границе');
  assert.strictEqual(cfg.preCommitMs, 120000, 'preCommitMs зажат по верхней границе');
  // Таймаут апстрима — такая же крутилка, и у неё свои границы. Нижняя (20с) важнее
  // верхней: порог ниже наблюдённого честного молчания 65.8с рвал бы живые запросы.
  applyPatch({ upstreamTimeoutMs: 1000 });
  assert.strictEqual(cfg.upstreamTimeoutMs, 20000, 'таймаут зажат по нижней границе');
  applyPatch({ upstreamTimeoutMs: 9999999 });
  assert.strictEqual(cfg.upstreamTimeoutMs, 600000, 'таймаут зажат по верхней границе');
  applyPatch({ upstreamTimeoutMs: 150000 });
  assert.strictEqual(cfg.upstreamTimeoutMs, 150000, 'валидный таймаут применяется');
  applyPatch({ upstreamTimeoutMs: 300000 });
  assert.strictEqual(cfg.upstreamTimeoutMs, 300000, 'поставочные 300с применяются');
  applyPatch({ upstreamTimeoutMs: 'нет' });
  assert.strictEqual(cfg.upstreamTimeoutMs, 300000, 'мусор в таймауте игнорируется');
  // 🪤 `0` таймаут НЕ выключает (в отличие от мульти-запроса и пре-коммита): `allowZero: false`,
  // и ноль зажимается в нижнюю границу. Так и надо — «ждать вечно» это то, от чего
  // мы уходим, и случайный ноль из UI не должен возвращать прежние 10 минут.
  applyPatch({ upstreamTimeoutMs: 0 });
  assert.strictEqual(cfg.upstreamTimeoutMs, 20000, '0 не выключает таймаут, а зажимается в минимум');
  assert.strictEqual(DEFAULT_CFG.upstreamTimeoutMs, 300000, 'поставочный таймаут 300с — по замерам хендоффа (n=529), не 150с');
  applyPatch({ hedgeMs: 'нет' });
  assert.strictEqual(cfg.hedgeMs, 1000, 'мусор в hedgeMs игнорируется');
  applyPatch({ hedgeMs: 0 });
  assert.strictEqual(cfg.hedgeMs, 0, '0 выключает мульти-запрос');
  applyPatch({ preCommitMs: 0 });
  assert.strictEqual(cfg.preCommitMs, 0, '0 выключает пре-коммит');

  // ── Промах маршрута и удержание (2026-09-03) ────────────────────────────────
  // Живое тело с justwoker за 03.09: 179 смертей из 220 пришлись ровно на него.
  const ROUTE_MISS_BODY = '{"error":{"code":"model_not_found","message":"No available channel for model claude-opus-4-8 under group g"}}';
  assert.strictEqual(isTransientBody(503, Buffer.from(ROUTE_MISS_BODY)), false,
    'model_not_found — промах маршрута, повтор канала не создаёт');
  assert.strictEqual(isTransientBody(503, Buffer.from('{"error":{"message":"当前分组下无可用渠道"}}')), false,
    'та же ошибка по-китайски (无可用渠道) тоже постоянная');
  // 🪤 Регресс на причину бага: раньше решал fallback `status >= 500`, потому что в теле
  // `No available channel`, а в словаре RETRY_OK — `unavailable`. Подстроки разные.
  assert.ok(!RETRY_OK.test(ROUTE_MISS_BODY) && !RETRY_NO.test(ROUTE_MISS_BODY),
    'ни один словарь эту формулировку не ловит — ловить её обязан отдельный класс');
  assert.strictEqual(isTransientBody(503, Buffer.from('{"retryable":true,"error":{"code":"model_not_found"}}')), true,
    'явный retryable:true шлюза сильнее нашей догадки про промах маршрута');

  // ── Переполнение контекста — окончательный отказ (2026-11-16) ────────────────
  // Живое тело из нашего же лога (routing/keepalive-20189.log):
  //   prompt is too long: The input (710799 tokens) is longer than the model's context window
  // Тот же body при повторе даёт тот же отказ: контекст не уменьшается от ретрая.
  // Опасен не 400 (его ловит RETRY_NO), а 5xx/413 на той же формулировке: fallback
  // `status >= 500` считал её транзиентной, и прокси держал клиента удержаниями и
  // повторами вместо мгновенной отдачи. Клиент из-за этого не уходил в компакт.
  const CTX_JSON = '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: The input (710799 tokens) is longer than the model\'s context window"}}';
  assert.strictEqual(isTransientBody(400, Buffer.from(CTX_JSON)), false,
    '400 prompt is too long уже постоянная (ловится RETRY_NO)');
  assert.strictEqual(isTransientBody(413, Buffer.from(CTX_JSON)), false,
    '413 переполнение контекста — окончательный отказ');
  assert.strictEqual(isTransientBody(500, Buffer.from(CTX_JSON)), false,
    '500 с переполнением контекста — окончательный отказ, а не транзиентный 5xx');
  assert.strictEqual(isTransientBody(503, Buffer.from('exceeds the context window')), false,
    'голая проза на 503 тоже окончательная');
  assert.strictEqual(isTransientBody(400, Buffer.from('{"error":{"message":"input is too long for this model"}}')), false,
    'input is too long — тоже переполнение');

  applyPatch({ holdMs: 90000 });
  assert.strictEqual(cfg.holdMs, 90000, 'holdMs применился');
  applyPatch({ holdMs: 10 });
  assert.strictEqual(cfg.holdMs, 5000, 'holdMs зажат по нижней границе (окно короче 5с — иллюзия защиты)');
  applyPatch({ holdMs: 9999999 });
  assert.strictEqual(cfg.holdMs, 600000, 'holdMs зажат по верхней границе');
  applyPatch({ holdMs: 'нет' });
  assert.strictEqual(cfg.holdMs, 600000, 'мусор в holdMs игнорируется');
  applyPatch({ holdMs: 0 });
  assert.strictEqual(cfg.holdMs, 0, '0 выключает удержание — откат без рестарта процесса');
  assert.strictEqual(DEFAULT_CFG.holdMs, 120000, 'поставочное окно удержания 120с');
  applyPatch({ emptyStreamMs: 90000 });
  assert.strictEqual(cfg.emptyStreamMs, 90000, 'emptyStreamMs применился');
  applyPatch({ emptyStreamMs: 1000 });
  assert.strictEqual(cfg.emptyStreamMs, 30000, 'emptyStreamMs зажат по нижней границе');
  applyPatch({ emptyStreamMs: 0 });
  assert.strictEqual(cfg.emptyStreamMs, 0, '0 выключает страховку от пустого потока');
  assert.strictEqual(DEFAULT_CFG.emptyStreamMs, 180000,
    'поставочные 180с — с запасом над честным максимумом ответа 159.6с из хендоффа');
  assert.ok(CFG_VERSION >= 4, 'версия конфига поднята под holdMs (иначе поле не доедет до тех, кто нажимал «Применить»)');

  // Инварианты удержания — проверяем по исходнику: сцену с живым обрывом гоняет
  // tools/check-hold-window.js, а здесь фиксируем то, что нельзя нарушить правкой.
  const holdSrc = fs.readFileSync(__filename, 'utf8');
  // Главный инвариант: переигрывать можно только пока клиенту не ушло содержимое.
  // Признак этого — `!finished`: после settle() стоит finished, и attemptDone не зовётся.
  assert.ok(/const canHold = \(\) => cfg\.holdMs > 0 && !finished/.test(holdSrc),
    'удержание разрешено только до выбора победителя (!finished = клиенту не ушло дельт)');
  assert.ok(/holdLaunches < HOLD_MAX_LAUNCHES/.test(holdSrc),
    'у удержания есть потолок повторов — на плоском тарифе каждая дошедшая попытка платная');
  assert.ok(/probePath\(t\.hostname, t\.port/.test(holdSrc),
    'перед повтором проверяем путь, а не стреляем в мёртвую сеть');
  assert.ok(/bonusAttempts \+= 1;[\s\S]{0,80}?log\(`\$\{req\.method\} \$\{reqPath\} путь до/.test(holdSrc),
    'подаренная удержанием попытка не съедает бюджет ретраев на транзиентную 500');
  // Форма отказа: 529 overloaded_error, а не 502 proxy_error — иначе подагент умирает
  // вместо того, чтобы повторить сам.
  assert.ok(/res\.writeHead\(529, \{ 'content-type': 'application\/json; charset=utf-8', 'retry-after': '5' \}\)/.test(holdSrc),
    'сдаёмся до пре-коммита с 529 и retry-after');
  assert.ok(/type: 'overloaded_error'/.test(holdSrc), 'тело отказа — overloaded_error (повторяемый класс)');

  // ── Умный маппинг: карта это пожелание, каталог шлюза — факт (2026-09-03) ────
  // Живой случай: justwoker снял `claude-opus-4-8`, на который смотрели тиры
  // sonnet/haiku, и отдавал по /v1/models только две модели.
  const JW_MAP = { opus: 'claude-opus-5', sonnet: 'claude-opus-4-8', haiku: 'claude-opus-4-8' };
  catalog.ids = null; catalog.at = 0;
  assert.strictEqual(catalogHas('что угодно'), null, 'без каталога не судим о моделях вообще');
  assert.strictEqual(availableTarget('sonnet', 'claude-opus-4-8', 'claude-sonnet-5[1m]', JW_MAP), null,
    'нет каталога — карту не трогаем (иначе подменяли бы наугад)');
  catalog.ids = new Set(['claude-opus-5', 'claude-opus-5-thinking']);
  catalog.at = Date.now();
  assert.strictEqual(availableTarget('sonnet', 'claude-opus-4-8', 'claude-sonnet-5[1m]', JW_MAP), 'claude-opus-5',
    'мёртвая цель тира заменяется на живую цель соседнего тира из той же карты');
  assert.strictEqual(availableTarget('opus', 'claude-opus-5', 'claude-opus-5[1m]', JW_MAP), null,
    'живую цель не подменяем');
  // Замена берётся из каталога и когда соседние тиры тоже мертвы.
  assert.strictEqual(availableTarget('haiku', 'claude-opus-4-8', 'claude-haiku-4-5', { opus: 'нет-такой', sonnet: '', haiku: 'claude-opus-4-8' }), 'claude-opus-5',
    'все цели карты мертвы — берём claude-модель из каталога шлюза');
  // Клиентская модель — тоже кандидат, если шлюз её знает.
  assert.strictEqual(availableTarget('sonnet', 'нет-такой', 'claude-opus-5[1m]', { opus: '', sonnet: 'нет-такой', haiku: '' }), 'claude-opus-5',
    'суффикс окна срезается, и модель клиента годится в кандидаты');
  // Каталог без единой claude-модели: подменять нечем, и выдумывать нельзя.
  // 🪤 Соблазн «взять что угодно из каталога» отвергнут намеренно: gpt-модель в ответ на
  // claude-тир поедет через конвертер и может сломать tool use, а карта тиров у владельца
  // осознанная. Честная ошибка лучше молчаливой подмены семейства.
  catalog.ids = new Set(['gpt-5.6-sol']);
  assert.strictEqual(availableTarget('sonnet', 'claude-opus-4-8', 'claude-sonnet-5', { opus: '', sonnet: 'claude-opus-4-8', haiku: '' }), null,
    'нечем заменить внутри семейства — не подменяем вовсе');
  // Свежий каталог объявляет модель отсутствующей; протухший, пустой и выключенный - нет.
  catalog.ids = new Set(['gpt-6.2-sol']);
  catalog.at = Date.now();
  assert.strictEqual(catalogSaysMissing('gpt-6.2-astra'), true,
    'свежий каталог без модели - основание ответить 404 сразу, не дожидаясь шлюза');
  assert.strictEqual(catalogSaysMissing('gpt-6.2-sol'), false, 'модель из каталога не блокируется');
  assert.strictEqual(catalogSaysMissing(''), false, 'пустое имя модели не повод отказывать');
  catalog.at = Date.now() - cfg.catalogTtlMs - 1;
  assert.strictEqual(catalogSaysMissing('gpt-6.2-astra'), false,
    'протухший каталог ничего не блокирует - он уже врал');
  catalog.ids = null; catalog.at = 0;
  assert.strictEqual(catalogSaysMissing('gpt-6.2-astra'), false, 'без каталога не судим о моделях');
  catalog.ids = null; catalog.at = 0;   // не оставляем каталог селфтеста живому процессу
  // Выключатель: `catalogTtlMs: 0` возвращает поведение «строго по карте», как до 04.09.
  catalog.ids = new Set(['claude-opus-5']);
  catalog.at = Date.now();
  applyPatch({ catalogTtlMs: 0 });
  assert.strictEqual(cfg.catalogTtlMs, 0, '0 выключает каталог');
  assert.strictEqual(catalogHas('claude-opus-4-8'), null, 'с выключенным каталогом о моделях не судим');
  assert.strictEqual(availableTarget('sonnet', 'claude-opus-4-8', 'claude-sonnet-5', JW_MAP), null,
    'с выключенным каталогом подмен нет вообще — откат без рестарта');
  assert.strictEqual(catalogStale(), false, 'выключенный каталог не пытается обновляться');
  applyPatch({ catalogTtlMs: 600000 });
  assert.strictEqual(cfg.catalogTtlMs, 600000, 'ручка возвращается');
  catalog.ids = null; catalog.at = 0;
  const routeSrc = holdSrc;
  assert.ok(/if \(!exactMode && ROUTE_MISS_RE\.test\(buf\.toString\('utf8'\)\) && !routeFixTried\)/.test(routeSrc),
    'на «нет такой модели» пробуем подмену, и ровно один раз за запрос');
  assert.ok(/refreshCatalog\(true, \(\) => \{/.test(routeSrc),
    'каталог перед подменой обновляется принудительно (модель могли снять минуту назад)');
  assert.ok(/if \(!exactMode && catalogStale\(\)\) refreshCatalog\(false\)/.test(routeSrc),
    'в обычном пути каталог освежается в фоне и запрос не блокирует');

  // Quota policy: AgentRouter refuses substitution; other providers keep legacy behavior.
  // Real subprocess HTTP acceptance lives in tools/check-ar-sol-keepalive.js.
  const QUOTA_BODY = '{"error":{"type":"bad_response_status_code","message":"Budget pool quota has been exhausted. Please ask an administrator to increase the limit or select another budget pool. (request id: 2026)"}}';
  assert.strictEqual(POOL_QUOTA_RE.test(QUOTA_BODY), true, 'каноническая формулировка пустого пула ловится');
  assert.strictEqual(POOL_QUOTA_RE.test(EN_OOB), false,
    'чужой 402 (нет баланса на аккаунте) пуловым фолбэком НЕ считается — это работа ротации');
  assert.strictEqual(POOL_QUOTA_RE.test(''), false, 'пустое тело — не «пул пуст»');
  // Пуловые модели — `claude-*` и `gpt-*`; `deepseek-*` и `glm-*` пулу не подчинены
  // вовсе. Отсюда же следует, что haiku→glm-5.3 (см. выше) в правке не участвует.
  assert.strictEqual(POOL_MODEL_RE.test('claude-opus-5'), true, 'claude-opus-5 — модель пула наливки');
  assert.strictEqual(POOL_MODEL_RE.test('gpt-5.6-sol'), true,
    'legacy family regex is unchanged; AgentRouter policy precedes it for every model');
  assert.strictEqual(POOL_MODEL_RE.test('claude-opus-5[1m]'), true, 'суффикс окна не мешает классификации');
  assert.strictEqual(POOL_MODEL_RE.test('deepseek-v4-flash'), false, 'deepseek-* пулу не подчинён');
  assert.strictEqual(POOL_MODEL_RE.test('glm-5.3'), false, 'glm-5.3 пулу не подчинён');
  assert.strictEqual(DEFAULT_CFG.poolFallbackModel, AGENTROUTER_QUOTA_RETIRED ? '' : 'deepseek-v4-flash',
    'AgentRouter quota fallback retired; other providers keep their existing recommendation');
  assert.strictEqual(DEFAULT_CFG.poolDeadMs, AGENTROUTER_QUOTA_RETIRED ? 0 : 900000,
    'AgentRouter dead-model tracking retired; other providers keep their existing TTL');

  const cfgFbSaved = cfg.poolFallbackModel;
  const cfgDeadSaved = cfg.poolDeadMs;
  const catIdsSaved = catalog.ids;
  let retiredPoolDropCheck = null;
  if (AGENTROUTER_QUOTA_RETIRED) {
    // Even direct stale in-memory values cannot bypass provider policy.
    cfg.poolFallbackModel = 'deepseek-v4-flash';
    cfg.poolDeadMs = 900000;
    poolDead.clear();
    for (const model of ['gpt-6.1-sol', 'gpt-5.6-sol', 'ar/gpt-6.1-sol[1m]', 'agentrouter/gpt-5.6-sol[200k]', 'claude-opus-5']) {
      markPoolDead(model);
      assert.strictEqual(poolDead.size, 0, 'AgentRouter must not record quota-dead models');
      assert.strictEqual(poolFallbackFor(model, true), null, 'reactive AgentRouter quota substitution always disabled');
      assert.strictEqual(poolFallbackFor(model), null, 'preemptive AgentRouter quota substitution always disabled');
    }
    poolDead.set('gpt-6.1-sol', Date.now());
    assert.strictEqual(poolDeadActive('gpt-6.1-sol'), false, 'even stale dead-memory entries cannot suppress AgentRouter requests');
    poolDead.clear();
    const unrelated = Object.fromEntries(Object.entries(cfg).filter(([key]) => !['poolFallbackModel', 'poolDeadMs'].includes(key)));
    applyPatch({ poolFallbackModel: 'glm-5.3', poolDeadMs: 3600000 });
    assert.strictEqual(cfg.poolFallbackModel, '', 'runtime AgentRouter fallback opt-in rejected');
    assert.strictEqual(cfg.poolDeadMs, 0, 'runtime AgentRouter dead-memory opt-in rejected');
    for (const [key, value] of Object.entries(unrelated)) assert.strictEqual(cfg[key], value, 'quota policy preserves ' + key);
    const persistedQuota = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    assert.strictEqual(persistedQuota.v, CFG_VERSION);
    assert.strictEqual(persistedQuota.poolFallbackModel, '');
    assert.strictEqual(persistedQuota.poolDeadMs, 0);
    retiredPoolDropCheck = askPoolDrop('gpt-6.1-sol', 'deepseek-v4-flash');
  } else {
  // Historical quota behavior is still supported for non-AgentRouter providers.
  cfg.poolFallbackModel = 'deepseek-v4-flash';
  cfg.poolDeadMs = 900000;
  catalog.ids = new Set(['claude-opus-5', 'deepseek-v4-flash', 'glm-5.3']);
  catalog.at = Date.now();
  poolDead.clear();
  assert.strictEqual(poolFallbackFor('claude-opus-5'), null, 'живая цель фолбэка не получает');
  markPoolDead('claude-opus-5');
  assert.strictEqual(poolDeadActive('claude-opus-5'), true, 'мёртвая модель помнится в процессе');
  assert.strictEqual(poolDeadActive('claude-sonnet-5'), false, 'чужая модель не считается мёртвой');
  assert.strictEqual(poolFallbackFor('claude-opus-5'), 'deepseek-v4-flash',
    'помеченная мёртвой пуловая цель уходит на фолбэк');
  // 🪤 Память ключуется БЕЗ суффикса окна: карта тиров хранит голое `claude-opus-5`,
  // а на провод уходит `claude-opus-5[1m]` — с разными ключами `tierTargetFor` промахнулся
  // бы, и следующий запрос снова пошёл бы в сухой пул.
  assert.strictEqual(poolFallbackFor('claude-opus-5[1m]'), 'deepseek-v4-flash',
    'вариант окна той же модели — тот же ключ памяти, фолбэк тоже достаётся');
  assert.strictEqual(poolDeadActive('claude-opus-5[200k]'), true, 'любой суффикс окна нормализуется');
  markPoolDead('glm-5.3');
  assert.strictEqual(poolFallbackFor('glm-5.3'), null,
    'беспуловая цель не трогается, даже помеченная мёртвой: пул ею не управляет');
  // 🪤 Каталог шлюза ВРЁТ при пустом пуле: 15.09 01:50 UTC `/v1/models` отдал все шесть
  // моделей, включая `claude-opus-5`, который тут же отвечал 402. Поэтому каталог
  // работает ТОЛЬКО отрицательным фильтром — «мёртвая» цель в нём подстановку не отменяет.
  assert.strictEqual(catalogHas('claude-opus-5'), true, 'каталог подтверждает мёртвую модель — так и врёт');
  assert.strictEqual(poolFallbackFor('claude-opus-5'), 'deepseek-v4-flash',
    'каталог врёт → подстановка идёт всё равно (каталог не положительный фильтр)');
  // А фолбэк, которого у шлюза ТОЧНО нет, не подставляем: это гарантированная 503.
  cfg.poolFallbackModel = 'нет-такой-модели';
  assert.strictEqual(poolFallbackFor('claude-opus-5'), null, 'фолбэка нет в каталоге — не подставляем');
  // `null` от catalogHas (каталог выключен или пуст) подстановку НЕ запрещает: иначе
  // фича молча не работала бы у всех, кто снял каталог ручкой catalogTtlMs=0.
  cfg.poolFallbackModel = 'deepseek-v4-flash';
  catalog.ids = null; catalog.at = 0;
  assert.strictEqual(catalogHas('deepseek-v4-flash'), null, 'без каталога о моделях не судим');
  assert.strictEqual(poolFallbackFor('claude-opus-5'), 'deepseek-v4-flash',
    'null от каталога подстановку не запрещает');
  catalog.ids = new Set(['claude-opus-5', 'deepseek-v4-flash', 'glm-5.3']);
  catalog.at = Date.now();
  // Выключенная фича: пустая строка не подставляет НИЧЕГО, даже мёртвую пуловую цель.
  cfg.poolFallbackModel = '';
  assert.strictEqual(poolFallbackFor('claude-opus-5'), null, 'пустой poolFallbackModel выключает фичу целиком');
  cfg.poolFallbackModel = 'deepseek-v4-flash';
  // `poolDeadMs: 0` — «не помнить вовсе»: откат памяти без рестарта процесса.
  cfg.poolDeadMs = 0;
  assert.strictEqual(poolDeadActive('claude-opus-5'), false, 'poolDeadMs 0 = мёртвых моделей не помним');
  assert.strictEqual(poolFallbackFor('claude-opus-5'), null, 'и фолбэка соответственно нет');
  cfg.poolDeadMs = 900000;
  // TTL памяти: отметка старше poolDeadMs перестаёт действовать, и просроченная запись
  // вычищается — иначе за долгую жизнь процесса карта мёртвых моделей росла бы молча.
  poolDead.clear();
  poolDead.set('claude-opus-5', Date.now() - 1000000);
  assert.strictEqual(poolDeadActive('claude-opus-5'), false, 'отметка старше poolDeadMs не действует');
  assert.strictEqual(poolDead.size, 0, 'просроченная отметка вычищается, а не копится');

  // ── tierTargetFor: фолбэк стоит ПЕРВОЙ строкой внутри найденного тира ────────
  // До availableTarget намеренно: подстановка внутри пулового семейства увели бы нас
  // в другой пул, который сух ровно так же. А главное — последующие запросы вообще не
  // ходят в мёртвую модель, то есть не жгут 0.4-1с на 402.
  // Карту подкладываем в КЕШ модуля, а НЕ на диск: `ar-modelmap.json` — боевое
  // состояние владельца, его трогать нельзя. mtime берём живой, иначе readModelMap
  // сочтёт кеш промахом, перечитает файл и сбросит память о мёртвых моделях.
  const mmFileForTest = AR_MODELMAP_FILE;
  const mmCacheSaved = modelMapCache.get(mmFileForTest);
  try {
    const mmSt = fs.statSync(mmFileForTest);
    modelMapCache.set(mmFileForTest, {
      data: { ...EMPTY_TIERS, opus: 'claude-opus-5', sonnet: 'claude-opus-5', haiku: 'glm-5.3' },
      mtime: mmSt.mtimeMs,
    });
    catalog.ids = new Set(['claude-opus-5', 'glm-5.3', 'deepseek-v4-flash']);
    catalog.at = Date.now();
    poolDead.clear();
    markPoolDead('claude-opus-5');
    markPoolDead('glm-5.3');
    const ttPool = tierTargetFor('claude-opus-5[1m]', false);
    assert.strictEqual(ttPool && ttPool.target, 'deepseek-v4-flash',
      'мёртвая пуловая цель тира уходит на фолбэк');
    assert.strictEqual(ttPool && ttPool.tier, 'opus', 'тир назван верно');
    assert.strictEqual(ttPool && ttPool.substituted, true, 'подстановка помечена — видна в логе ремапа');
    assert.strictEqual(ttPool && ttPool.from, 'claude-opus-5', 'видно, из какой модели ушли');
    // Беспуловая цель карты не трогается — даже помеченная мёртвой.
    const ttGlm = tierTargetFor('claude-haiku-4-5', false);
    assert.strictEqual(ttGlm && ttGlm.target, 'glm-5.3', 'беспуловая цель тира остаётся как у владельца');
    assert.strictEqual(ttGlm && ttGlm.substituted, undefined, 'и подстановки по пулу там нет');
    // Выключенная фича — карта работает ровно как до 15.09.
    cfg.poolFallbackModel = '';
    const ttOff = tierTargetFor('claude-opus-5[1m]', false);
    assert.strictEqual(ttOff && ttOff.target, 'claude-opus-5', 'пустой фолбэк = прежнее поведение');
    assert.strictEqual(ttOff && ttOff.substituted, undefined, 'и никакой подстановки');
    cfg.poolFallbackModel = 'deepseek-v4-flash';
    // ── override в remapHaiku: карта тиров не спрашивается ВООБЩЕ ──────────────
    // 🪤 Иначе фолбэк, начинающийся с `claude`, замапился бы обратно в мёртвую модель:
    // в подложенной карте haiku смотрит в glm-5.3, и без override именно туда бы и ушли.
    const ovFb = remapHaiku('POST', '/v1/messages',
      Buffer.from(JSON.stringify({ model: 'claude-haiku-4-5', messages: [] })), false, 'deepseek-v4-flash');
    assert.ok(ovFb, 'override собирает тело');
    assert.strictEqual(parse(ovFb.body).model, 'deepseek-v4-flash', 'override переписывает модель');
    assert.strictEqual(ovFb.host, upstream.host, 'беспуловая цель идёт на свой шлюз, а не на конвертер :20132');
    const ovClaude = remapHaiku('POST', '/v1/messages',
      Buffer.from(JSON.stringify({ model: 'claude-haiku-4-5', messages: [] })), false, 'claude-opus-5');
    assert.strictEqual(parse(ovClaude.body).model, 'claude-opus-5',
      'claude-фолбэк НЕ замапился обратно по карте (там haiku → glm-5.3) — цикла нет');
    // Существующие вызовы без override работают как раньше: haiku по карте уходит в glm-5.3.
    const ovNone = remapHaiku('POST', '/v1/messages',
      Buffer.from(JSON.stringify({ model: 'claude-haiku-4-5', messages: [] })), false);
    assert.strictEqual(parse(ovNone.body).model, 'glm-5.3', 'без override карта тиров работает как раньше');
  } finally {
    if (mmCacheSaved) modelMapCache.set(mmFileForTest, mmCacheSaved);
    else modelMapCache.delete(mmFileForTest);
  }

  // Ручки фичи — из панели и из env, как у соседей.
  applyPatch({ poolFallbackModel: 'glm-5.3' });
  assert.strictEqual(cfg.poolFallbackModel, 'glm-5.3', 'poolFallbackModel применяется на лету');
  applyPatch({ poolFallbackModel: '  deepseek-v4-flash  ' });
  assert.strictEqual(cfg.poolFallbackModel, 'deepseek-v4-flash', 'пробелы в id модели срезаются');
  applyPatch({ poolFallbackModel: '' });
  assert.strictEqual(cfg.poolFallbackModel, '',
    'пустая строка — легальное значение (выключатель), а не «оставить как было»');
  applyPatch({ poolFallbackModel: 42 });
  assert.strictEqual(cfg.poolFallbackModel, '', 'не-строка в фолбэке игнорируется');
  applyPatch({ poolFallbackModel: 'deepseek-v4-flash' });
  applyPatch({ poolDeadMs: 3600000 });
  assert.strictEqual(cfg.poolDeadMs, 3600000, 'poolDeadMs применяется');
  applyPatch({ poolDeadMs: 1 });
  assert.strictEqual(cfg.poolDeadMs, 60000, 'poolDeadMs зажат по нижней границе');
  applyPatch({ poolDeadMs: 0 });
  assert.strictEqual(cfg.poolDeadMs, 0, '0 = не помнить мёртвых моделей вовсе');
  applyPatch({ poolDeadMs: DEFAULT_CFG.poolDeadMs });
  assert.strictEqual(cfg.poolDeadMs, 900000, 'поставочная память вернулась');
  }

  // Shared 402 branch invariants (balance rotation and non-AR legacy fallback).
  // Real HTTP acceptance: tools/check-ar-sol-keepalive.js; historical AR fallback
  // assertions in tools/check-pool-fallback.js no longer describe AgentRouter policy.
  assert.ok(evStore.EVENTS.includes('pooldrop'),
    'событие зарегистрировано в закрытом списке event-store — иначе ev.note молча ничего не пишет');
  assert.ok(/if \(status === 402\) \{/.test(holdSrc),
    '402 перехватывается отдельной веткой (в shouldRetryStatus его нет и быть не должно)');
  // 🔴 18.12.2026: `429 RPS limit exceeded` и `429 request rate limit exceeded` от вендора.
  // В exact-режиме (боевой путь front door) любой не-200 раньше уходил клиенту без повтора,
  // и OpenCode видел «Upstream request failed.». Повтор того же замороженного тела.
  assert.ok(/if \(exactMode && status === 429 && !reason && \/RPS limit\|request rate limit\|rate limit exceeded\/i\.test\(buf\.toString\('utf8'\)\)\)/.test(holdSrc),
    'exact-режим снова отдаёт 429 rate limit клиенту без повтора');
  assert.ok(/exactRateLimitRetries < 4/.test(holdSrc),
    'у повтора 429 rate limit должен быть конечный бюджет');
  assert.ok(/exactRateLimitExhausted\(\)/.test(holdSrc),
    'после исчерпания повторов 429 уходит клиенту честным 429, а не 503/обрывом');
  assert.ok(/if \(exactMode && status === 404\) \{[\s\S]{0,800}?Upstream request failed[\s\S]{0,300}?exactUpstream404Retries < 3/.test(holdSrc),
    'exact-режим снова отдаёт transient 404 «Upstream request failed» как model_not_found без повтора');
  // 🔴 18.12.2026: групповая политика AgentRouter (DeepSeek → default-ключи, Gemini → core).
  // Включённая политика обязана выбирать ключ по группе; выключенная — вести себя как раньше.
  {
    const rows = [
      { api_key: 'sk-k1-core', group: 'core', status: 'live', balance: 100 },
      { api_key: 'sk-k2-default', group: 'default', status: 'live', balance: 50 },
      { api_key: 'sk-k3-core', group: 'core', status: 'live', balance: 80 },
      { api_key: 'sk-k4-default', group: 'default', status: 'live', balance: 70 },
    ];
    assert.strictEqual(spareKeyFromRows(rows, '', null, { onlyGroup: 'default' }), 'sk-k4-default',
      'onlyGroup=default выбирает default-ключ');
    assert.strictEqual(spareKeyFromRows(rows, '', null, { notGroup: 'default' }), 'sk-k1-core',
      'notGroup=default выбирает core-ключ');
    assert.strictEqual(spareKeyFromRows(rows, 'sk-k4-default', null, { onlyGroup: 'default' }), 'sk-k2-default',
      'занятый default-ключ пропускается, берётся следующий default');
    assert.strictEqual(spareKeyFromRows(rows, '', null, {}), 'sk-k1-core',
      'без ограничения — самый жирный ключ пула (как раньше)');
    assert.strictEqual(spareKeyFromRows(rows, '', null, { onlyGroup: 'definitely-absent' }), '',
      'нет ключа в запрошенной группе — пустая строка, а не падение');
    assert.ok(/spareKeyOptsFor\(exactModel\)/.test(holdSrc),
      'повтор 429 rate limit в exact-режиме должен уважать групповую политику');
    assert.ok(/arGroupPolicy\(\)\.enabled/.test(holdSrc),
      'групповая политика ни к чему не подключена');
    assert.ok(/AR_GROUP_POLICY_FILE/.test(holdSrc),
      'файл групповой политики не определён');
    // 🔴 24.12.2026: astra (gpt-6.3-astra) по /api/pricing живёт в тех же группах, что и
    // Gemini (core/core1/neon/svip/test), в default её нет (`503 无可用渠道`). Значит для
    // неё действуют те же групповые правила: ключ вне default, и только default-политика
    // её не забирает.
    assert.strictEqual(isAstraModel('gpt-6.3-astra'), true, 'gpt-6.3-astra распознаётся как astra');
    assert.strictEqual(isAstraModel('gpt-6-astra'), true, 'gpt-6-astra распознаётся как astra');
    assert.strictEqual(isAstraModel('gpt-6.1-sol'), false, 'sol - не astra');
    assert.strictEqual(isAstraModel('deepseek-v4.1-flash'), false, 'deepseek - не astra');
    assert.strictEqual(needsCoreGroup('gpt-6.3-astra'), true, 'astra -> группа вне default');
    assert.strictEqual(needsCoreGroup('gemini-4-neon'), true, 'gemini -> группа вне default');
    assert.strictEqual(needsCoreGroup('deepseek-v4.1-flash'), false, 'deepseek -> default допустим');
    assert.deepStrictEqual(spareKeyOptsFor('gpt-6.3-astra'), { notGroup: 'default' },
      'повтор astra берёт ключ вне default, как gemini');
    assert.deepStrictEqual(spareKeyOptsFor('gemini-4-carbon[1m]'), { notGroup: 'default' },
      'gemini с суффиксом окна - тоже вне default');
    assert.strictEqual(arDefaultGroupHas('gpt-6.3-astra'), false,
      'astra не считается моделью default-группы');
    // 🔴 25.12.2026: динамический выбор группы по каталогам групп (core1 vs core/default).
    // Если кэш знает, что gpt-6.3-astra есть только в core1 — берём ключ из core1;
    // если позже апстрим добавит её и в core — допускаются обе группы (берётся жирнее).
    const rowsGroups = [
      { api_key: 'sk-k1-core', group: 'core', status: 'live', balance: 200 },
      { api_key: 'sk-k2-default', group: 'default', status: 'live', balance: 500 },
      { api_key: 'sk-k3-core1', group: 'core1', status: 'live', balance: 100 },
    ];
    const gMapOnlyCore1 = new Map([
      ['default', { ids: new Set(['deepseek-v4.1-flash']), at: Date.now(), fetching: false }],
      ['core', { ids: new Set(['deepseek-v4.1-flash', 'gemini-4-carbon', 'gemini-4-neon']), at: Date.now(), fetching: false }],
      ['core1', { ids: new Set(['gemini-4-carbon', 'gemini-4-neon', 'gpt-6.3-astra']), at: Date.now(), fetching: false }],
    ]);
    const optsCore1 = spareKeyOptsFor('gpt-6.3-astra', { groupMap: gMapOnlyCore1 });
    assert.deepStrictEqual([...optsCore1.onlyGroups], ['core1'], 'когда astra только в core1 — onlyGroups=[core1]');
    assert.strictEqual(spareKeyFromRows(rowsGroups, 'sk-k1-core', null, optsCore1), 'sk-k3-core1',
      'при активном core-ключе выбирается core1-ключ');
    assert.strictEqual(arModelMissingInGroup('gpt-6.3-astra', 'core', gMapOnlyCore1), true,
      'core не видит gpt-6.3-astra -> нужна подмена ключа до запроса');
    assert.strictEqual(arModelMissingInGroup('gpt-6.3-astra', 'core1', gMapOnlyCore1), false,
      'core1 видит gpt-6.3-astra -> подмена не нужна');
    const gMapBoth = new Map([
      ['default', { ids: new Set(['deepseek-v4.1-flash']), at: Date.now(), fetching: false }],
      ['core', { ids: new Set(['deepseek-v4.1-flash', 'gemini-4-carbon', 'gpt-6.3-astra']), at: Date.now(), fetching: false }],
      ['core1', { ids: new Set(['gemini-4-carbon', 'gpt-6.3-astra']), at: Date.now(), fetching: false }],
    ]);
    const optsBoth = spareKeyOptsFor('gpt-6.3-astra', { groupMap: gMapBoth });
    assert.deepStrictEqual([...optsBoth.onlyGroups].sort(), ['core', 'core1'],
      'когда astra появится и в core — допускаются обе группы');
    assert.strictEqual(spareKeyFromRows(rowsGroups, '', null, optsBoth), 'sk-k1-core',
      'при доступе в обеих группах берётся самый жирный (core)');
    assert.strictEqual(arModelMissingInGroup('gpt-6.3-astra', 'core', gMapBoth), false,
      'когда astra есть в core — активный core-ключ используется напрямую');
    assert.strictEqual(spareKeyFromRows(rowsGroups, 'sk-k1-core', null, { notGroups: new Set(['default', 'core']) }), 'sk-k3-core1',
      'при 503 无可用渠道 с core исключение notGroups=[default,core] переходит на core1');
    // Если астру откроют и для default (или новая модель только в default/core):
    const gMapDefaultAstra = new Map([
      ['default', { ids: new Set(['deepseek-v4.1-flash', 'gpt-6.3-astra']), at: Date.now(), fetching: false }],
      ['core', { ids: new Set(['deepseek-v4.1-flash', 'gemini-4-neon']), at: Date.now(), fetching: false }],
      ['core1', { ids: new Set(['gemini-4-neon', 'gpt-6.3-astra']), at: Date.now(), fetching: false }],
    ]);
    assert.strictEqual(arDefaultGroupHas('gpt-6.3-astra', gMapDefaultAstra), true,
      'если шлюз открыл astra для default — arDefaultGroupHas динамически возвращает true');
    assert.deepStrictEqual(spareKeyOptsFor('gpt-6.3-astra', { groupMap: gMapDefaultAstra, policyEnabled: true }),
      { onlyGroup: 'default' }, 'при включённой политике astra из default уходит на default');
    const optsDefAstraNoPolicy = spareKeyOptsFor('gpt-6.3-astra', { groupMap: gMapDefaultAstra, policyEnabled: false });
    assert.deepStrictEqual([...optsDefAstraNoPolicy.onlyGroups].sort(), ['core1', 'default'],
      'без политики доступны обе группы где есть astra (default и core1)');
    assert.strictEqual(spareKeyFromRows(rowsGroups, 'sk-k1-core', null, optsDefAstraNoPolicy), 'sk-k2-default',
      'без политики берётся самый жирный ключ из подходящих групп (default=500 > core1=100)');
    // Не-astra модель (deepseek) при активном core1 должна уходить в default/core:
    const optsDs = spareKeyOptsFor('deepseek-v4.1-flash', { groupMap: gMapOnlyCore1, policyEnabled: false });
    assert.deepStrictEqual([...optsDs.onlyGroups].sort(), ['core', 'default'],
      'deepseek при активном core1 определяется динамически в [core, default]');
    assert.strictEqual(arModelMissingInGroup('deepseek-v4.1-flash', 'core1', gMapOnlyCore1), true,
      'core1 не видит deepseek -> нужна подмена до запроса');
  }
  // 🪤 Exact-маршрут держит неизменными модель и тело, но НЕ аккаунт: ключ в заголовке
  // меняет наш же keepalive. Пока ветка 402 была закрыта `!exactMode`, пул из пяти
  // аккаунтов по $0.10 стоял нетронутым, а клиент получал 402 (живой случай 24.11).
  // Подмена МОДЕЛИ в exact запрещена и проверяется отдельным утверждением ниже.
  assert.ok(/if \(status === 402\) \{[\s\S]{0,4000}?const rotReason = ROTATE_ON \? rotateReason\(status, buf(?:, headers)?\) : null;/.test(holdSrc),
    'ветка 402 достижима и в exact-маршруте: иначе авторотация аккаунта молча не работает');
  assert.ok(/if \(exactMode\) \{[\s\S]{0,300}?подмены модели нет, отдаю ошибку клиенту/.test(holdSrc),
    'уход из пула подменой модели в exact запрещён: он меняет тело запроса');
  assert.ok(/let poolDropTried = false;/.test(holdSrc),
    'уход из пула — ровно один раз за запрос: фолбэк, сам давший 402, отдаёт честную ошибку');
  assert.ok(/if \(poolDropTried\) \{[\s\S]{0,700}?forwardBuffered\(buf, headers\);[\s\S]{0,120}?return;/.test(holdSrc),
    '402 и на самом фолбэке — клиенту уходит честная ошибка, а не молчаливый обрыв сокета');
  assert.ok(/const fb = cfg\.poolFallbackModel \? poolFallbackFor\(wasModel, true\) : null;/.test(holdSrc),
    'решение о подстановке — через единую точку poolFallbackFor, реактивно (память ставит эта же ветка)');
  assert.ok(/markPoolDead\(wasModel\)/.test(holdSrc) && /askPoolDrop\(wasModel, fb\)/.test(holdSrc),
    'оба пути ухода из пула: память процесса и карта на диске');
  assert.ok(/bonusAttempts \+= 1;[\s\S]{0,500}?makeUpstream\('квота пула'\)/.test(holdSrc),
    'повтор после ухода из пула не съедает бюджет попыток — это не ретрай, а смена модели');
  assert.ok(/ev\.note\('pooldrop'\);/.test(holdSrc), 'событие уходит в историю — видно на шкале /__state');
  assert.ok(/402 \(тело целиком\)/.test(holdSrc),
    'тело 402 логируется целиком: иначе китайская формулировка опять была бы невидимой');
  // 🪤 Исходный дефект 17.09 был не в отсутствии логики, а в её НЕДОСТИЖИМОСТИ: ротация
  // «по деньгам» жила только в ветке `shouldRetryStatus`, куда 402 не входит по канону
  // 15.09. Фича выглядела написанной и не срабатывала ни разу - поэтому здесь проверяется
  // именно достижимость: 402-ветка обязана сама звать rotateReason и tryRotate.
  assert.ok(/const rotReason = ROTATE_ON \? rotateReason\(status, buf(?:, headers)?\) : null;/.test(holdSrc),
    'ветка 402 сама разбирает текст отказа — иначе ротация на Odyssey недостижима');
  assert.ok(/if \(rotReason\) \{[\s\S]{0,400}?tryRotate\(upReq, rotReason, buf, status, sentKey/.test(holdSrc),
    'ветка 402 сама зовёт подмену аккаунта, а не только логирует отказ');
  assert.ok(!/return status === 400 \|\| status === 401 \|\| status === 402/.test(holdSrc),
    '402 в shouldRetryStatus не добавлен: он не транзиентный, повтор той же моделью ничего не лечит');
  // Возвращаем всё, что трогали руками: дальше по прогону эти состояния ещё нужны.
  cfg.poolFallbackModel = cfgFbSaved;
  cfg.poolDeadMs = cfgDeadSaved;
  catalog.ids = catIdsSaved;
  catalog.at = 0;
  poolDead.clear();

  // ── Пустой поток: заголовки есть, содержимого нет (2026-09-03, 21:13 kktoken) ──
  // Инварианты переигровки: только пока содержимого не было, с потолком, и со снятием
  // «победителя» — иначе makeUpstream упрётся в finished и повтор не стартует.
  assert.ok(/if \(exactMode \|\| rateBalance\.enabled\) return false;\s*if \(contentSent \|\| aborted \|\| cfg\.emptyStreamMs <= 0\) return false;/.test(holdSrc),
    'переигрываем пустой поток только пока клиенту не ушло содержимое');
  assert.ok(/if \(emptyRetries >= EMPTY_MAX_RETRIES\) return false;/.test(holdSrc),
    'у переигровки пустого потока есть потолок');
  assert.ok(/finished = false;[^\n]*\s*winner = null;/.test(holdSrc),
    'пустой победитель снимается, иначе повтор не стартует');
  assert.ok(/if \(!contentSent\) \{ contentSent = true; clearEmptyGuard\(\); \}/.test(holdSrc),
    'первый байт содержимого закрывает страховку — дальше поток неприкосновенен');
  assert.strictEqual((holdSrc.match(/armEmptyGuard\(stream\);/g) || []).length, 2,
    'страховка ставится на обеих SSE-ветках: и после пре-коммита, и на прямом ответе');
  assert.ok(/armEmptyGuard\(null\);/.test(holdSrc),
    'страж взводится и на пре-коммите: до заголовков шлюза границы иначе нет вовсе');
  assert.ok(!/finished === false\) return;/.test(holdSrc),
    'условие «победитель выбран» снято — именно оно глушило стража до прихода заголовков');
  assert.ok(/clientSSE = true;\s*armEmptyGuard\(stream\);/.test(holdSrc),
    'на прямой SSE-ветке канал помечается открытым — иначе повтор полез бы писать заголовки заново');
  // ── Удержание не-стримового запроса пробелами (2026-09-04) ──────────────────
  applyPatch({ jsonHoldMs: 20000 });
  assert.strictEqual(cfg.jsonHoldMs, 20000, 'jsonHoldMs применился');
  applyPatch({ jsonHoldMs: 100 });
  assert.strictEqual(cfg.jsonHoldMs, 3000, 'jsonHoldMs зажат по нижней границе');
  applyPatch({ jsonHoldMs: 0 });
  assert.strictEqual(cfg.jsonHoldMs, 0, '0 выключает JSON-удержание (поведение как до 04.09)');
  assert.strictEqual(DEFAULT_CFG.jsonHoldMs, 15000,
    'поставочные 15с — по замеру 137 не-стримовых ответов: быстрее 15с только 24 из них, '
    + 'а путь giveUp успевает отдать честный 529 до коммита');
  assert.strictEqual(CFG_VERSION, 8, 'версия конфига включает текущую схему');
  // Бюджет времени на повторы: дешёвый отказ ретраим, дорогой отдаём клиенту.
  assert.strictEqual(DEFAULT_CFG.retryBudgetMs, 90000,
    '90с — под потолок Cloudflare: первый 524 приходит позже, значит повтора не будет, '
    + 'а обычный ECONNRESET (медиана 11с) ретраится как раньше');
  applyPatch({ retryBudgetMs: 120000 });
  assert.strictEqual(cfg.retryBudgetMs, 120000, 'retryBudgetMs применился');
  applyPatch({ retryBudgetMs: 5 });
  assert.strictEqual(cfg.retryBudgetMs, 10000, 'retryBudgetMs зажат по нижней границе');
  applyPatch({ retryBudgetMs: 0 });
  assert.strictEqual(cfg.retryBudgetMs, 0, '0 выключает бюджет (поведение как до 05.09)');
  applyPatch({ retryBudgetMs: DEFAULT_CFG.retryBudgetMs });
  // Ведущие пробелы перед значением — легальный JSON, на этом стоит весь приём.
  assert.deepStrictEqual(JSON.parse('   {"type":"message"}'), { type: 'message' },
    'JSON.parse съедает ведущие пробелы — иначе капать было бы нельзя');
  // Взвод только на POST /v1/messages без stream и не на count_tokens.
  // `!exactMode` — условие добавлено 16.11.2026: у authenticated exact-пути (Hermes,
  // OpenCode через API Gateway) заранее открытый HTTP 200 с пробелами превращал
  // поздний отказ в пустой успешный ответ. Legacy non-exact JSON hold не меняется.
  assert.ok(/if \(!exactMode && !streaming && !isModelValidationProbe\(req\.method, reqPath, reqBody\)\s*&& cfg\.jsonHoldMs > 0 && jsonTimer === null/.test(holdSrc),
    'JSON-удержание взводится только для не-стримового запроса и не для exact-пути');
  assert.ok(/!isCountTokens\(req\.method, reqPath\)\)[\s\S]{0,40}?jsonTimer = setTimeout\(commitJson/.test(holdSrc),
    'count_tokens под удержание не попадает — на него отвечаем локально и мгновенно');
  // Коммит НЕ ставит content-length: длину тела мы в этот момент не знаем.
  const commitJsonSrc = (holdSrc.match(/const commitJson = \(\) => \{[\s\S]*?\n  \};/) || [''])[0];
  assert.ok(/res\.writeHead\(200, \{[\s\S]*?\}\);/.test(commitJsonSrc), 'коммит JSON пишет заголовки');
  assert.ok(!/content-length/i.test(commitJsonSrc),
    'при коммите JSON content-length не выставляется (тело дописывается позже)');
  assert.ok(/res\.write\(' '\)/.test(commitJsonSrc), 'первая капля уходит сразу при коммите');
  // После коммита 200 объект ошибки с кодом 200 отдавать нельзя — только обрыв.
  assert.ok(/const jsonHoldFail = \(why\) => \{[\s\S]*?res\.destroy\(\);/.test(holdSrc),
    'отказ после коммита JSON — обрыв, а не 200 с телом ошибки');
  assert.ok(/if \(clientJSON\)[\s\S]{0,30}?jsonHoldFail\(why\);/.test(holdSrc),
    'giveUp знает про открытый JSON');

  // Вставший посреди ответа поток: переигрывать нельзя, но и висеть вечно нельзя.
  applyPatch({ stallMs: 240000 });
  assert.strictEqual(cfg.stallMs, 240000, 'stallMs применился');
  applyPatch({ stallMs: 1000 });
  assert.strictEqual(cfg.stallMs, 30000, 'stallMs зажат по нижней границе');
  applyPatch({ stallMs: 0 });
  assert.strictEqual(cfg.stallMs, 0, '0 выключает страховку от вставшего потока');
  assert.strictEqual(DEFAULT_CFG.stallMs, 180000, 'поставочные 180с');
  assert.strictEqual((holdSrc.match(/armStall\(stream, attemptReq\);/g) || []).length, 2,
    'страховка перевзводится на обеих SSE-ветках, то есть на каждом байте содержимого');
  assert.ok(/armStall = \(stream, attemptReq\) => \{[\s\S]*?event: error[\s\S]*?res\.end\(\);/.test(holdSrc),
    'вставший поток получает явный overloaded_error вместо бесконечного ожидания');

  // 🪤 Наш таймаут сокета в этой сцене бесполезен: после заголовков стоит finished, а
  // обработчик timeout под этим флагом выходит молча. Значит страховка обязана быть своя.
  assert.ok(/upReq\.on\('timeout', \(\) => \{\s*if \(finished \|\| aborted\) return;/.test(holdSrc),
    'upstreamTimeoutMs не спасает начатый поток — это и есть причина отдельной страховки');

  // `content-length` + `transfer-encoding` в одном ответе = HPE_INVALID_CONTENT_LENGTH
  // у клиента (RFC 9112 §6.2). Живой случай 12.09: gpt-модель через префикс уходит на
  // конвертер :20132, тот отвечает chunked, а echo-патч дописывает длину — front-door
  // отдавал 502. Сторожим сам код: chunked обязан сниматься там, где ставится длина.
  const clSrc = fs.readFileSync(__filename, 'utf8');
  assert.ok(/delete hdrs\['transfer-encoding'\]/.test(clSrc),
    'при выставлении content-length chunked не снимается — вернётся HPE_INVALID_CONTENT_LENGTH');

  // ── Поддельные подписи thinking-блоков (21.09) ────────────────────────────
  // Форма взята из боевых тел: подпись — UUID, блоки лежат вперемешку с text и
  // tool_use, последний ассистентский ход несёт thinking + tool_use.
  assert.ok(fakeSignature('8445635e-7434-4ebe-ba00-6f2113768f60'), 'UUID — поддельная подпись');
  assert.ok(fakeSignature(''), 'пустая подпись — поддельная');
  assert.ok(fakeSignature(undefined), 'подписи нет вовсе — поддельная');
  assert.ok(!fakeSignature('E'.repeat(200)), 'длинная base64-подпись — настоящая, не трогаем');
  assert.ok(fakeSignature('E'.repeat(63)), 'короче порога — поддельная');

  const sigBody = () => Buffer.from(JSON.stringify({
    model: 'claude-opus-5',
    messages: [
      { role: 'user', content: 'раз' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'ф', signature: '8445635e-7434-4ebe-ba00-6f2113768f60' },
        { type: 'text', text: 'два' },
      ] },
      { role: 'user', content: 'три' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'ф', signature: 'E'.repeat(200) },
        { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    ],
  }), 'utf8');

  const soft = stripFakeThinking(sigBody(), false);
  assert.ok(soft && soft.cut === 1, 'обычный путь режет ровно поддельный блок');
  const softMsgs = JSON.parse(soft.body.toString('utf8')).messages;
  assert.deepStrictEqual(softMsgs[1].content.map((b) => b.type), ['text'],
    'поддельный thinking срезан, text на месте');
  assert.deepStrictEqual(softMsgs[3].content.map((b) => b.type), ['thinking', 'tool_use'],
    'настоящая подпись не тронута — её апстрим принимает');
  assert.deepStrictEqual(softMsgs[4].content.map((b) => b.type), ['tool_result'],
    'tool_result не трогаем никогда — иначе модель переиграет выполненную команду');

  const hard = stripFakeThinking(sigBody(), true);
  assert.ok(hard && hard.cut === 2, 'лечение режет ВСЕ блоки, включая настоящую чужую подпись');
  const hardMsgs = JSON.parse(hard.body.toString('utf8')).messages;
  assert.deepStrictEqual(hardMsgs[3].content.map((b) => b.type), ['tool_use'],
    'у последнего хода остаётся tool_use — проба 21.09 показала, что шлюз это принимает (200)');

  // Ход, который после чистки остался бы ПУСТЫМ, не трогаем: пустой content
  // апстрим отвергает, а выкинуть сообщение нельзя — роли обязаны чередоваться.
  const onlyThink = Buffer.from(JSON.stringify({
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'ф', signature: 'x' }] }],
  }), 'utf8');
  assert.strictEqual(stripFakeThinking(onlyThink, true), null,
    'ход только из thinking остаётся как есть — пустой content хуже поддельной подписи');
  assert.strictEqual(stripFakeThinking(Buffer.from('не json', 'utf8'), false), null, 'не-JSON тело — null');
  assert.strictEqual(stripFakeThinking(Buffer.from(JSON.stringify({ messages: [] }), 'utf8'), false), null,
    'резать нечего — null, тело не пересобираем');

  assert.ok(SIG_ERR_RE.test('***.***.content.0: Invalid `signature` in `thinking` block [trace_id=d042]'),
    'боевой текст отказа ловится регуляркой лечения');
  assert.ok(!SIG_ERR_RE.test('Antilopay callback: invalid signature'),
    'чужое «invalid signature» (колбэк кассы) за наш класс не принимаем');

  // Сторож на проводку: обе точки должны стоять в коде, иначе функции живут зря.
  const thSrc = fs.readFileSync(__filename, 'utf8');
  assert.ok(/if \(!exactMode && THINK_STRIP\) \{[\s\S]{0,400}?if \(\/\^claude\[-_\]\/i\.test\(outModel2\)\) \{\s*\n\s*const th = stripFakeThinking\(reqBody, false\);/.test(thSrc),
    'упреждающая срезка не подключена к пути запроса либо потеряла гейт по цели/exact');
  assert.ok(/if \(!exactMode && !thinkStripTried && \/\^claude\[-_\]\/i\.test\(curModel\) && SIG_ERR_RE\.test\(buf\.toString\('utf8'\)\)\)/.test(thSrc),
    'лечение на 400 не подключено к ветке постоянных ошибок либо потеряло гейт по цели/exact');
  // 🪤 Гейт по цели — не украшение. Проба сразу после первой выкатки (21.09, до правки)
  // показала: на сервере рассуждений та же чистка даёт ОТКАЗ ровно противоположного
  // смысла - `The content[].thinking in the thinking mode must be passed back to the API`.
  // Он обязан быть рядом с обоими вызовами; вырезан — тест краснеет.
  // Считаем по коду ДО блока selftest: иначе в счёт попадают строки самих проверок.
  const liveCode = thSrc.split("if (process.argv[2] === 'selftest')")[0];
  const callSites = liveCode.split('stripFakeThinking(reqBody').length - 1;
  assert.strictEqual(callSites, 2, 'вызовов stripFakeThinking на пути запроса должно быть ровно два');

  // ── Потолки нативного /v1/messages: ~6 МБ тела И окно 1M токенов ────────────
  // 19.12.2026: живой дамп exact-запроса deepseek (17.3 МБ, 2822 сообщения) отвергнут
  // вендором `500 Upstream rejected the request as invalid`; бисект — порог ~5 994 5xx Б,
  // а при теле < 6 МБ отказывает с 1.2М токенов (tiktoken-оценка), значит лимитов два.
  {
    const mk = (n, bodySize) => {
      const msgs = [{ role: 'user', content: [{ type: 'text', text: 'старт' }] }];
      for (let i = 0; i < n; i += 1) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `c${i}`, name: 'read', input: { p: 'f.js' } }] });
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: 'x'.repeat(bodySize) }] });
      }
      msgs.push({ role: 'assistant', content: [{ type: 'text', text: 'готово' }] });
      msgs.push({ role: 'user', content: [{ type: 'text', text: 'Reply with one word: ok' }] });
      return Buffer.from(JSON.stringify({ model: 'deepseek-v4.1-flash', system: 's', tools: [{ name: 'read' }], messages: msgs }), 'utf8');
    };
    const small = mk(10, 10);
    assert.strictEqual(trimNativeHistory(small), null, 'тело под потолками не трогаем');
    const big = mk(60, 200_000);
    const r = trimNativeHistory(big);
    assert.ok(r && r.body.length <= NATIVE_BODY_MAX_BYTES, 'тело над потолком ужато до бюджета байт');
    const j = JSON.parse(r.body.toString('utf8'));
    assert.strictEqual(j.system, 's', 'system не потерян');
    assert.strictEqual(j.tools.length, 1, 'tools не потеряны');
    assert.strictEqual(j.messages[0].role, 'user', 'хвост начинается с пользователя');
    assert.ok(j.messages.some(m => m.role === 'user' && Array.isArray(m.content)
      && m.content.some(b => b.type === 'text' && b.text === 'Reply with one word: ok')),
      'последний пользовательский ход не потерян');
    // Сироты tool_result выкинуты: у каждого tool_result есть свой tool_use.
    const ids = new Set();
    for (const m of j.messages) if (m.role === 'assistant') for (const b of m.content || []) if (b.type === 'tool_use') ids.add(b.id);
    const orphans = [];
    for (const m of j.messages) {
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      for (const b of m.content) if (b.type === 'tool_result' && !ids.has(b.tool_use_id)) orphans.push(b.tool_use_id);
    }
    assert.strictEqual(orphans.length, 0, 'сирот tool_result в обрезанном хвосте нет');
    // Токенный бюджет: тело мелкое по байтам (английская проза), но > 1M токенов —
    // должно резаться по токенам. ~15000 слов × 30 ≈ 4.5М символов ≈ 1.2M токенов.
    const wordMsgs = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
    for (let i = 0; i < 30; i += 1) {
      wordMsgs.push({ role: 'assistant', content: [{ type: 'text', text: 'a' }] });
      wordMsgs.push({ role: 'user', content: [{ type: 'text', text: Array.from({ length: 15000 }, (_, k) => `word${k}`).join(' ') }] });
    }
    const tokBody = Buffer.from(JSON.stringify({ model: 'deepseek-v4.1-flash', system: 's', messages: wordMsgs }), 'utf8');
    assert.ok(tokBody.length < NATIVE_BODY_MAX_BYTES, 'токенная фикстура должна быть меньше байтового потолка');
    const rt = trimNativeHistory(tokBody);
    assert.ok(rt, 'тело над токенным потолком при малых байтах обязано резаться');
    let keptTokens = 0;
    for (const m of JSON.parse(rt.body.toString('utf8')).messages) keptTokens += nativeMessageCost(m).tokens;
    assert.ok(keptTokens <= NATIVE_TOKEN_MAX, `после обрезки токенов ${keptTokens} <= ${NATIVE_TOKEN_MAX}`);
    // Картинки считаются константой, а не base64-объёмом.
    const imgMsg = { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(1_000_000) } }] };
    assert.ok(nativeMessageCost(imgMsg).tokens < IMAGE_TOKENS + 100, 'base64 картинки не раздувает оценку токенов');
    // не-JSON — null, без падения
    assert.strictEqual(trimNativeHistory(Buffer.from('not json')), null, 'не-JSON → null');
  }
  // Сторож на проводку: обрезка стоит в пути запроса до отправки и режет exact-копию
  // (в ней уже stream:false для gemini), а не сырой reqBody.
  assert.ok(/if \(AGENTROUTER_UPSTREAM && req\.method === 'POST' && \/\^\\\/v1\\\/messages\(\\\?\|\$\)\/\.test\(reqPath\)\)/.test(thSrc),
    'обрезка длинной истории не подключена к пути запроса');
  assert.ok(/const trimSrc = exactMode \? exactBody : reqBody;/.test(thSrc),
    'обрезка в exact-режиме обязана идти от exactBody: reqBody там сырой и сбивает NOSTREAM gemini');
  assert.ok(/reqBody = trimmed\.body;[\s\S]{0,80}?if \(exactMode\) exactBody = reqBody;/.test(thSrc),
    'exact-режим не получает обрезанное тело (отправилась бы замороженная копия)');

  // ВОССТАНОВЛЕНИЕ — строго последним: любой applyPatch выше пишет в CONFIG_FILE,
  // и если восстановить раньше, прогон затрёт живую настройку дашборда.
  if (savedCfg === null) {
    try { fs.unlinkSync(CONFIG_FILE); } catch (e) { /* selftest создал config — уберём */ }
  } else {
    fs.writeFileSync(CONFIG_FILE, savedCfg); // вернули то, что было до прогона
  }

  const finishSelftest = () => {
    try { fs.rmSync(LOCAL_HOP_SELFTEST_FILE, { force: true }); } catch (e) { /* absent */ }
    console.log('selftest OK');
    process.exit(0);
  };
  if (retiredPoolDropCheck) {
    retiredPoolDropCheck.then(result => {
      assert.deepStrictEqual(result, { ok: false, error: 'AgentRouter quota fallback retired' },
        'direct AgentRouter pool-drop must return locally without contacting the dashboard');
      finishSelftest();
    }).catch(error => { console.error(error); process.exit(1); });
  } else finishSelftest();
} else {
// Keep asynchronous selftest checks isolated from the normal listening/catalog path.
loadConfig();
// Retire only effective quota fields; do not migrate or rewrite an owner's saved config.
clampRetiredAgentRouterQuota();
if (clampSingleKey()) saveConfig();
// Гвоздь после чтения конфига: даже если в json лежит maxHedges от прошлых
// экспериментов (или его вписали руками), на плоскотарифном шлюзе дубли не поедут.
if (clampPaidHedge('старт')) saveConfig();

server.keepAliveTimeout = 0;   // не убивать долгие SSE-соединения (v1tusha)
server.headersTimeout = 0;
server.setTimeout(0);
server.on('clientError', (err, socket) => {
  if (err.code === 'ECONNRESET' || !socket.writable) { if (!socket.destroyed) socket.destroy(); return; }
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(PORT, '127.0.0.1', () => {
  log(`дашборд: ${DASH_URL} · ротация ${ROTATE_ON ? 'вкл (' + ROTATE_PROVIDER + ')' : 'выкл'}`);
  log(`listening on http://127.0.0.1:${PORT} -> ${UPSTREAM} (idle ${IDLE_MS}ms, попыток ${cfg.maxAttempts} x ${RETRY_DELAY_MS}ms, мульти-запрос ${hedgeOff(cfg) ? 'выкл' : cfg.hedgeMs + 'ms (дублей ≤' + cfg.maxHedges + ')'}, пре-коммит ${cfg.preCommitMs ? cfg.preCommitMs + 'ms' : 'off'}, upstream_timeout ${cfg.upstreamTimeoutMs}ms, удержание ${cfg.holdMs ? cfg.holdMs + 'ms (≤' + HOLD_MAX_LAUNCHES + ' повторов)' : 'выкл'}, пустой поток ${cfg.emptyStreamMs ? cfg.emptyStreamMs + 'ms (≤' + EMPTY_MAX_RETRIES + ')' : 'выкл'}, каталог моделей ${cfg.catalogTtlMs ? cfg.catalogTtlMs + 'ms' : 'выкл (строго по карте)'}, JSON-удержание ${cfg.jsonHoldMs ? cfg.jsonHoldMs + 'ms' : 'выкл'}, вставший поток ${cfg.stallMs ? cfg.stallMs + 'ms' : 'выкл'}, фолбэк пула ${cfg.poolFallbackModel ? cfg.poolFallbackModel : 'выкл'})`);

  ev.note('boot');
  log(`gpt-конвертер: ${GPT_PROXY_ENABLED ? HAIKU_GPT_PROXY : 'off (чужой шлюз — gpt остаётся на ' + upstream.host + ')'}`);
  // Каталог моделей шлюза греем на старте: тогда первый же запрос с мёртвой целью тира
  // уедет уже подменённым, без круга через 503.
  refreshCatalog(true);
  if (AGENTROUTER_UPSTREAM) ensureArGroupCatalogs(true);
});
}
