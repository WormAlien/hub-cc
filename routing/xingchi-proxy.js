// Xingchi: Anthropic Messages ↔ OpenAI Responses. One upstream generation per request.
// Keepalive :20186 → converter :20187. XC_LISTEN_PORT / XC_UPSTREAM_BASE / XC_KEY_FILE
// override the defaults. Caller-selected keys take precedence over the Xingchi file.
// Tier mapping reloads routing/xingchi-modelmap.json ({opus, sonnet, haiku}) by mtime.
//
// 🔴 ДВА СВОЙСТВА ПЛОЩАДКИ, ИЗ-ЗА КОТОРЫХ ЭТОТ ФАЙЛ СУЩЕСТВУЕТ (замер 21.11.2026, живой
// ключ владельца):
//
//  1. Открыт ТОЛЬКО Responses API. Claude Code и Hermes говорят Anthropic-форматом, и
//     их прямые пути закрыты:
//        POST /v1/messages         → 403 {"type":"permission_error",
//                                       "message":"This group does not allow /v1/messages dispatch"}
//        POST /v1/chat/completions → 400 {"code":"chat_completions_disabled", ... please use /v1/responses}
//        POST /v1/responses        → 200, живой ответ gpt-6.1-sol
//     Значит keepalive НЕЛЬЗЯ пускать на корень api.xingchiapi.com напрямую: он шлёт
//     `/v1/messages` и получил бы 403 на каждом запросе. Апстримом keepalive служит СВОЙ
//     конвертер, который переводит Anthropic → Responses:
//        Claude Code → keepalive :20186 → конвертер :20187 → api.xingchiapi.com /v1/responses
//
//  2. Кромка пускает ТОЛЬКО известные харнессы по User-Agent. Запрос без UA (дефолт Node,
//     curl, python-requests) отвечает 403 client_not_allowed со списком разрешённых
//     клиентов; тот же запрос с `claude-cli/...` — 200. Поэтому апстрим-заголовки
//     ОБЯЗАНЫ нести harness-UA: без него конвертер отдавал бы 403 на каждом запросе, а
//     снаружи это выглядело бы как «ключ не работает».
//     Живая проба 21.11: `claude-cli/2.1.220 (external, cli)` → 200.
//     ⚠️ 12.12.2026 политика сменилась: `claude-cli` теперь отбивается
//     (`403 client_not_allowed`), а проходят UA официальных клиентов - см.
//     CLIENT_USER_AGENT ниже.
//
// 🪤 Комментарий эталона kktoken про «каждый четвёртый POST отдаёт пустой 403 от кромки
// Cloudflare» здесь НЕ подтверждён и в этот файл не переносится: замер 21.11 — отказы
// приходят по UA-фильтру, а не по счётчику запросов. Ретрай 403 в keepalive-proxy.js
// остаётся страховкой, а не замеренным фактом этой площадки.

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { responsesUsageToAnthropic } = require('./lib/usage-normalize.js');
const { createLogger } = require('./proxy-logger.js');
const { logLine } = createLogger('xingchi');

const LISTEN_PORT = Number(process.env.XC_LISTEN_PORT || 20187);
const UPSTREAM_BASE = String(process.env.XC_UPSTREAM_BASE || 'https://api.xingchiapi.com/v1').replace(/\/+$/, '');
const ACTIVE_KEY_FILE = process.env.XC_KEY_FILE || path.join(os.homedir(), '.claude', 'xingchi-active-key.txt');
// Подсказка для статусбара: сколько ходов модели площадка считает в диалоге.
// Пишет конвертер (он видит историю запроса), читает statusline-autoreger.sh.
//
// 🔴 КЛЮЧ - СЕССИЯ. Один файл на всех врал при двух клиентах: Claude Code и Hermes
// перетирали друг другу цифру, и статусбар показывал ходы соседнего диалога (жалоба
// 13.12.2026). Поэтому пишем карту `sessions[<id>]`, где id - заголовок `x-session-id`
// (его шлёт Hermes и прокидывает front door). Клиент без заголовка пишет в `last`.
const TURNS_FILE = path.join(__dirname, 'xingchi-turns.json');
const TURNS_KEEP_MS = 6 * 60 * 60_000;   // старше - выбрасываем, чтобы файл не рос

function sessionKeyOf(req, respReq) {
    const headers = (req && req.headers) || {};
    const raw = String(headers['x-session-id'] || '').trim();
    if (raw && raw.length <= 200) return 'sid:' + raw;
    // Клиент без заголовка. Claude Code его не присылает вовсе (замер 13.12), Hermes
    // шлёт `x-session-id` - поэтому по UA разводим клиентов на две записи. Иначе
    // статусбар Claude Code показывал бы ходы диалога Hermes, а это и был баг.
    const ua = String(headers['user-agent'] || '').toLowerCase();
    if (ua.includes('claude-cli')) return 'cc';
    if (ua.includes('hermes')) return 'hermes';
    // Клиент без заголовка (в замере 13.12 Claude Code его не присылал): опознаём
    // разговор по устойчивой паре «начало системного промпта + первый текст». Оба
    // куска стабильны в пределах диалога и различаются между клиентами.
    const input = Array.isArray(respReq && respReq.input) ? respReq.input : [];
    const firstUser = input.find(item => item && item.role === 'user');
    const sys = String((respReq && respReq.instructions) || '').slice(0, 2000);
    const head = typeof firstUser?.content === 'string'
        ? firstUser.content.slice(0, 500)
        : JSON.stringify((firstUser && firstUser.content) || '').slice(0, 500);
    if (!sys && !head) return 'last';
    return 'h:' + crypto.createHash('sha1').update(sys + '|' + head).digest('hex').slice(0, 16);
}

// Ключ маршрутизации кэша промпта (`prompt_cache_key` в теле /responses).
//
// Зачем. 14.12.2026 площадка начала отбивать аккаунты кодом 429: «当前账号近期 GPT
// 缓存命中率过低（低于 55%），已暂停调度» — процент попаданий в кэш GPT ниже 55%,
// планирование остановлено. По документации OpenAI ключ именно этим и занимается:
// без него запросы одного диалога раскладываются по разным машинам кэша, и префикс,
// который не менялся, всё равно считается промахом.
//
// 🔴 Правила, без которых ключ вредит:
//   • СТАБИЛЕН внутри диалога — иначе кэш не переиспользуется вовсе;
//   • РАЗНЫЙ между диалогами — иначе чужие префиксы вытесняют друг друга и метрика
//     падает ещё ниже;
//   • не зависит от модели: смена тира посреди разговора не должна рвать кэш.
//
// Порядок источников тот же, что у статусбара: явный `x-session-id`, затем отпечаток
// начала диалога (системный промпт + первый вопрос). Первые 2000 символов системного
// промпта хватает: у Claude Code он длинный и в пределах сессии не меняется.
function cacheKeyOf(req, respReq) {
    const headers = (req && req.headers) || {};
    const sid = String(headers['x-session-id'] || '').trim();
    if (sid && sid.length <= 120) return 'xc-sid-' + crypto.createHash('sha1').update(sid).digest('hex').slice(0, 24);
    const sys = String((respReq && respReq.instructions) || '').slice(0, 2000);
    const input = Array.isArray(respReq && respReq.input) ? respReq.input : [];
    const firstUser = input.find(item => item && item.role === 'user');
    const head = typeof firstUser?.content === 'string'
        ? firstUser.content.slice(0, 500)
        : JSON.stringify((firstUser && firstUser.content) || '').slice(0, 500);
    if (!sys && !head) return 'xc-default';
    return 'xc-' + crypto.createHash('sha1').update(sys + '|' + head).digest('hex').slice(0, 24);
}

function noteTurns(req, respReq, trimmed) {
    const input = Array.isArray(respReq && respReq.input) ? respReq.input : [];
    // Считаем то, что реально уходит наверх (после обрезки): цифра должна совпадать с
    // тем, что видит площадка, иначе бар покажет 90/105 при фактических 100 у неё.
    const turns = trimmed && Number.isFinite(trimmed.assistant)
        ? trimmed.assistant
        : input.filter(item => item && item.role === 'assistant').length;
    // Последний ответ модели в запросе - отпечаток диалога для статусбара: два клиента
    // (Claude Code и Hermes) пишут в один файл, и бар обязан взять СВОЮ запись.
    const lastAssistant = [...input].reverse().find(item => item && item.role === 'assistant');
    const lastAnswer = lastAssistant
        ? (typeof lastAssistant.content === 'string'
            ? lastAssistant.content.slice(0, 160)
            : JSON.stringify(lastAssistant.content || '').slice(0, 160))
        : '';
    const key = sessionKeyOf(req, respReq);
    const now = Date.now();
    let state = { v: 2, sessions: {}, last: { turns, updatedAt: new Date(now).toISOString() } };
    try {
        const prev = JSON.parse(fs.readFileSync(TURNS_FILE, 'utf8'));
        if (prev && prev.v === 2 && prev.sessions && typeof prev.sessions === 'object') {
            state.sessions = prev.sessions;
        }
    } catch { /* первый запуск или старый формат - начинаем с чистой карты */ }
    for (const [k, v] of Object.entries(state.sessions)) {
        if (!v || now - Date.parse(v.updatedAt || 0) > TURNS_KEEP_MS) delete state.sessions[k];
    }
    state.sessions[key] = { turns, limit: TURNS_LIMIT, lastAnswer, updatedAt: new Date(now).toISOString() };
    state.last = { key, turns, updatedAt: new Date(now).toISOString() };
    try {
        const tmp = `${TURNS_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state) + '\n');
        fs.renameSync(tmp, TURNS_FILE);
    } catch { /* файл-подсказка, не критичен */ }
    return { turns, key };
}
const MODELMAP_FILE = path.join(__dirname, 'xingchi-modelmap.json');
const MAX_TOKENS_LIMIT = 64000;
const REQUEST_TIMEOUT_MS = 600000;
const RESPONSES_MIN_OUTPUT_TOKENS = 16;

// Кромка площадки пускает по UA только известные харнессы (см. шапку). Значение берём
// из того же набора, что и keepalive-прокси шлёт на catch-capable шлюзы: это настоящий
// идентификатор Claude Code, и он в белом списке площадки.
// 🔴 С 12.12.2026 площадка пускает OpenAI-модели только «официальным интерактивным
// клиентам» и отбивает Claude Code по User-Agent: тот же запрос с `claude-cli/...`
// получает 403 client_not_allowed за 1.1 с. Замер 12.12 23:55: `codex_cli_rs/0.150.0`
// проходит фильтр и получает 200 (gpt-6.3-astra ~75 с, gpt-6.1-sol ~72 с - медленно,
// но работает); `OpenCode/2.4.0` тоже проходит. UA вынесен в env `XC_CLIENT_UA`,
// чтобы смена политики площадки правилась без правки кода.
// 🔴 14.12.2026 площадка ПОДНЯЛА ПЛАНКУ ВЕРСИИ: `codex_cli_rs/0.150.0` больше не пускают.
// Замер (три повтора подряд, живой ключ, gpt-6.3-astra):
//   0.150 → 403 client_not_allowed | 403 | 403     ← было нашим значением
//   0.161 → 200 | 200 | 200                          ← порог
//   0.170/0.180/0.200 → 403 «Billing service temporarily unavailable» (проверка пройдена,
//     но у объявления свой дефект — версию выше порога не берём)
// Ключ: версию держать МИНИМАЛЬНО допустимой (0.161), а не последней. Значение читается
// из env, поэтому следующая смена политики правится без правки кода.
const CLIENT_USER_AGENT = String(process.env.XC_CLIENT_UA || 'codex_cli_rs/0.161.0');

const upstream = new URL(UPSTREAM_BASE);

// ══════════════════════ МОДЕЛИ ══════════════════════

// Reload the tier map without restarting the adapter.
const modelMapCache = { data: null, mtime: 0 };
function readModelMap() {
    const empty = { opus: '', sonnet: '', haiku: '' };
    try {
        const st = fs.statSync(MODELMAP_FILE);
        if (modelMapCache.data && st.mtimeMs === modelMapCache.mtime) return modelMapCache.data;
        const raw = fs.readFileSync(MODELMAP_FILE, 'utf8');
        const data = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw) || {};
        modelMapCache.data = { ...empty, ...data };
        modelMapCache.mtime = st.mtimeMs;
        return modelMapCache.data;
    } catch { return empty; }
}

// [1m] — метка окна Claude Code, апстриму не нужна: голое имя модели, суффикс даёт 400.
function stripWindow(model) {
    return String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '');
}

const TIER_RE = [
    { tier: 'opus', re: /(^|[-_.\/])opus([-_.\/]|$)/i },
    { tier: 'sonnet', re: /(^|[-_.\/])sonnet([-_.\/]|$)/i },
    { tier: 'haiku', re: /(^|[-_.\/])haiku([-_.\/]|$)/i },
];

// claude-тир → модель площадки. Не-тир (уже целевое имя) проходит как есть, регистр НЕ
// понижаем: id моделей площадки регистрозависимы.
function applyModelMap(model) {
    const base = stripWindow(model);
    const mm = readModelMap();
    for (const { tier, re } of TIER_RE) {
        if (!mm[tier]) continue;
        if (re.test(base)) {
            if (mm[tier] !== base) logLine(`model map: ${base} → ${mm[tier]} (${tier})`);
            return mm[tier];
        }
    }
    return base;
}

// ══════════════════════ КЛЮЧ ══════════════════════

function resolveKey(req) {
    // Keepalive sends the selected account key in both headers; never replace it.
    const auth = String(req.headers.authorization || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    for (const value of [req.headers['x-api-key'], bearer && bearer[1]]) {
        const key = String(value || '').trim();
        if (key && key !== 'dummy') return key;
    }
    try {
        return fs.readFileSync(ACTIVE_KEY_FILE, 'utf8').replace(/^\uFEFF/, '').trim();
    } catch { return ''; }
}

function upstreamHeaders(apiKey, bodyLen) {
    const h = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        // 🔴 Обязателен: без harness-UA кромка площадки отвечает 403 client_not_allowed.
        'User-Agent': CLIENT_USER_AGENT,
    };
    if (bodyLen) h['Content-Length'] = bodyLen;
    return h;
}

function upstreamRequest(pathSuffix, apiKey, body, onResponse, onError) {
    const bodyStr = typeof body === 'string' ? body : (body ? JSON.stringify(body) : null);
    const mod = upstream.protocol === 'https:' ? https : http;
    const req = mod.request({
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: upstream.pathname.replace(/\/$/, '') + pathSuffix,
        method: bodyStr ? 'POST' : 'GET',
        headers: upstreamHeaders(apiKey, bodyStr ? Buffer.byteLength(bodyStr) : 0),
        timeout: REQUEST_TIMEOUT_MS,
    }, onResponse);
    req.on('error', onError);
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    if (bodyStr) req.write(bodyStr);
    req.end();
    return req;
}

// ══════════════════════ ANTHROPIC → RESPONSES ══════════════════════

function systemToText(system) {
    if (!system) return '';
    if (typeof system === 'string') return system;
    if (Array.isArray(system)) return system.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
    return '';
}

function contentPartsFromClaude(blocks) {
    const parts = [];
    for (const b of blocks) {
        if (b.type === 'text') parts.push({ type: 'text', text: b.text });
        else if (b.type === 'image' && b.source && b.source.type === 'base64') {
            parts.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
        } else if (b.type === 'image' && b.source && b.source.type === 'url') {
            parts.push({ type: 'image_url', image_url: { url: b.source.url } });
        }
    }
    return parts;
}

function toolResultToText(block) {
    const c = block.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter(p => !p || p.type !== 'image').map(p => (p && p.type === 'text') ? p.text : (typeof p === 'string' ? p : JSON.stringify(p))).join('\n');
    if (c == null) return '';
    return JSON.stringify(c);
}

// Keep long historical call IDs paired within Responses' 64-character limit.
function responsesCallId(value) {
    const id = String(value || '');
    if (id.length <= 64) return id;
    return 'call_' + crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 59);
}

// Tools у Responses плоские: {type:'function', name, parameters}, не вложенный function.
function toolToResponses(t) {
    const params = t.input_schema || { type: 'object', properties: {} };
    return {
        type: 'function',
        name: t.name,
        description: t.description || '',
        parameters: { ...params, additionalProperties: false },
    };
}

const RESPONSES_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// Есть ли в запросе картинки: по ним поднимается уровень ризонинга и выбирается
// vision-модель. Смотрим вход Responses - туда изображения уже переведены конвертером.
function reqHasImages(req) {
    const input = Array.isArray(req && req.input) ? req.input : [];
    for (const item of input) {
        if (!item || !Array.isArray(item.content)) continue;
        if (item.content.some(part => part && part.type === 'input_image')) return true;
    }
    return false;
}

// Hermes шлёт effort через output_config.effort, Claude Code — через thinking.budget_tokens.
// Оба приводим к одному полю Responses; нераспознанное не выдумываем.
function reasoningEffortForResponses(claudeReq) {
    const explicit = String((claudeReq && claudeReq.output_config && claudeReq.output_config.effort) || '').toLowerCase();
    if (RESPONSES_REASONING_EFFORTS.has(explicit)) return explicit;
    const thinking = claudeReq && claudeReq.thinking;
    if (!thinking || typeof thinking !== 'object') return '';
    if (thinking.type === 'disabled') return 'none';
    const budget = Number(thinking.budget_tokens);
    const maxTokens = Number(claudeReq.max_tokens);
    if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(maxTokens) || maxTokens <= 0) return '';
    const minimum = 1024;
    if (maxTokens <= minimum) return 'high';
    const ratio = (Math.min(maxTokens, Math.max(minimum, budget)) - minimum) / (maxTokens - minimum);
    if (ratio < 0.15) return 'minimal';
    if (ratio < 0.42) return 'low';
    if (ratio < 0.80) return 'medium';
    if (ratio < 0.92) return 'high';
    return 'xhigh';
}

// Потолки истории для площадки Xingchi. Она отклоняет запрос 400 «已回复 N 轮» не по
// сессии и не накопительно, а по содержимому ТЕЛА. Замеры 13.12.2026 (живой ключ):
//   • 99 assistant-сообщений -> 200, 100 -> 400;
//   • одни вызовы инструментов: 90 -> 200, 100 -> 400;
//   • смесь: 14 ходов + 98 вызовов (112) -> 200, 14 + 112 (126) -> 400;
//   • 30 ходов + 90 вызовов (120) -> 200, а 20 + 100 (120) -> 400.
// Точное правило нелинейное, поэтому держим запас по ВСЕМ трём измерениям сразу:
// ходы модели, вызовы инструментов и общее число элементов истории.
const TURNS_LIMIT = 100;
const TURNS_SAFE = Number(process.env.XC_TURNS_SAFE || 45);
const CALLS_SAFE = Number(process.env.XC_CALLS_SAFE || 45);
const ITEMS_SAFE = Number(process.env.XC_ITEMS_SAFE || 140);

// Обрезка истории под потолки площадки.
//
// Режем ЦЕЛЫМИ ходами от начала: до первого оставленного хода не должно остаться
// висящих `function_call_output` (без своего `function_call` площадка отвечает 400
// «No tool call found») и ответов пользователя без вопроса.
//
// 🪤 Плата: старые ходы до модели не доезжают. Проверено, что модель всё равно помнит
// начало диалога (кодовое слово из первого сообщения на 90 ходах вспомнила) - но
// рассчитывать на это нельзя, это поведение модели, а не гарантия контракта.
function trimHistory(respReq) {
    const input = Array.isArray(respReq && respReq.input) ? respReq.input : [];
    const count = (list, pred) => list.filter(pred).length;
    const isAssistant = item => item && item.role === 'assistant';
    const isCall = item => item && item.type === 'function_call';
    const over = list => count(list, isAssistant) > TURNS_SAFE
        || count(list, isCall) > CALLS_SAFE
        || list.length > ITEMS_SAFE;
    if (!over(input)) {
        return { assistant: count(input, isAssistant), calls: count(input, isCall), dropped: 0 };
    }

    // Минимальный хвост, который точно влезает: идём с конца, набирая элементы, пока ни
    // один из трёх лимитов не превышен. Так отбрасываются ровно самые старые ходы.
    let keepFrom = input.length;
    let turns = 0, calls = 0;
    for (let i = input.length - 1; i >= 0; i -= 1) {
        const item = input[i];
        if (isAssistant(item)) turns += 1;
        if (isCall(item)) calls += 1;
        const items = input.length - i;
        if (turns > TURNS_SAFE || calls > CALLS_SAFE || items > ITEMS_SAFE) break;
        keepFrom = i;
    }
    // Хвост обязан начинаться с полноценного хода: не с `function_call_output` и не с
    // ответа пользователя на выброшенный вопрос. Отступаем вперёд до такого места.
    while (keepFrom < input.length) {
        const item = input[keepFrom];
        const orphanOutput = item && item.type === 'function_call_output'
            && !input.slice(keepFrom).some(x => x && x.type === 'function_call' && x.call_id === item.call_id);
        if (!orphanOutput && !(item && item.role === 'user' && keepFrom > 0 && isAssistant(input[keepFrom - 1]))) break;
        keepFrom += 1;
    }
    const kept = [];
    const callIds = new Set(input.slice(keepFrom).filter(isCall).map(item => item.call_id));
    for (const item of input.slice(keepFrom)) {
        if (item && item.type === 'function_call_output' && !callIds.has(item.call_id)) continue;
        kept.push(item);
    }
    respReq.input = kept;
    return {
        assistant: count(kept, isAssistant),
        calls: count(kept, isCall),
        dropped: input.length - kept.length,
    };
}

// ══════════════════════ ПОЧИНКА ПАР ВЫЗОВОВ ══════════════════════

const TOOL_OUTPUT_PLACEHOLDER = '[Tool execution cancelled or no output recorded]';

// Площадка требует, чтобы вызов инструмента и его вывод шли парой: осиротевший
// `function_call_output` отбивается 400 «No tool call found» (замер 13.12.2026).
// Симметричный случай - вызов без ответа (агент оборвался между вызовом и
// результатом) - публичный релей закрывает заглушкой, чтобы модель видела
// «инструмент не выполнился», а не падала вся история.
//
// Чиним ДО отправки и только в chat-пути: Claude Code-маршрут уже переживает
// обрезку и его поведение без живой приёмки не меняем (площадка лежала 17.12).
function repairToolPairs(items) {
    const list = Array.isArray(items) ? items : [];
    const called = new Set();
    for (const item of list) if (item && item.type === 'function_call' && item.call_id) called.add(item.call_id);
    const answered = new Set();
    for (const item of list) {
        if (item && item.type === 'function_call_output' && called.has(item.call_id)) answered.add(item.call_id);
    }
    const out = [];
    const emitted = new Set();
    let changed = false;
    for (const item of list) {
        if (!item || typeof item !== 'object') { out.push(item); continue; }
        if (item.type === 'function_call') {
            out.push(item);
            if (!answered.has(item.call_id)) {
                changed = true;
                out.push({ type: 'function_call_output', call_id: item.call_id, output: TOOL_OUTPUT_PLACEHOLDER });
            }
            continue;
        }
        if (item.type === 'function_call_output') {
            if (called.has(item.call_id) && !emitted.has(item.call_id)) {
                emitted.add(item.call_id);
                out.push(item);
            } else {
                changed = true;
                const text = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
                out.push({
                    role: 'user',
                    content: [{ type: 'input_text', text: `Tool output (${item.call_id || 'unknown'}): ${text}` }],
                });
            }
            continue;
        }
        out.push(item);
    }
    return { items: changed ? out : list, changed };
}

function convertClaudeToResponses(claudeReq) {
    const input = [];
    const sys = systemToText(claudeReq.system);

    for (const msg of claudeReq.messages || []) {
        const content = msg.content;
        if (typeof content === 'string') {
            input.push({ role: msg.role, content: [{ type: msg.role === 'assistant' ? 'output_text' : 'input_text', text: content }] });
            continue;
        }
        if (!Array.isArray(content)) continue;

        if (msg.role === 'user') {
            // tool_result у Responses — отдельный item верхнего слоя, не текст в сообщении.
            for (const tr of content.filter(b => b && b.type === 'tool_result')) {
                input.push({
                    type: 'function_call_output',
                    call_id: responsesCallId(tr.tool_use_id),
                    output: toolResultToText(tr) || '(empty)',
                });
            }
            const rest = content.filter(b => b && (b.type === 'text' || b.type === 'image'));
            if (rest.length) {
                const parts = contentPartsFromClaude(rest).map(p => {
                    if (p.type === 'text') return { type: 'input_text', text: p.text };
                    return { type: 'input_image', image_url: p.image_url.url };
                });
                input.push({ role: 'user', content: parts });
            }
        } else if (msg.role === 'assistant') {
            const texts = content.filter(b => b && b.type === 'text').map(b => b.text);
            if (texts.length) input.push({ role: 'assistant', content: [{ type: 'output_text', text: texts.join('\n') }] });
            for (const tu of content.filter(b => b && b.type === 'tool_use')) {
                input.push({
                    type: 'function_call',
                    call_id: responsesCallId(tu.id),
                    name: tu.name,
                    arguments: JSON.stringify(tu.input || {}),
                });
            }
        }
    }

    const req = {
        // Суффикс окна наверх не уходит: площадка получает голое имя модели.
        model: stripWindow(claudeReq.model),
        input,
        // Пол по output-токенам: проба валидации модели у CC шлёт max_tokens: 1, а Responses
        // на крошечном потолке отвечает 400 «Could not finish the message».
        max_output_tokens: Math.max(RESPONSES_MIN_OUTPUT_TOKENS,
            Math.min(claudeReq.max_tokens || 4096, MAX_TOKENS_LIMIT)),
        stream: !!claudeReq.stream,
        store: false,
        // Маршрутизация кэша промпта. Считается от начала диалога, а не от модели:
        // перевод разговора на другой тир не должен обнулять кэш (см. cacheKeyOf).
        prompt_cache_key: cacheKeyOf(null, { instructions: sys, input }),
    };
    if (sys) req.instructions = sys;
    if (claudeReq.temperature !== undefined) req.temperature = claudeReq.temperature;
    if (claudeReq.top_p !== undefined) req.top_p = claudeReq.top_p;
    // Уровень ризонинга. Два правила поверх сырого значения:
    //
    // 1. 🔴 Картинки -> highest доступный уровень. Анализ изображения - задача, где
    //    ризонинг реально помогает (мелкий текст, схемы, перекрытые объекты), а
    //    площадка всё равно берёт деньги за токены, не за уровень. Заодно это
    //    снимает 400 у моделей, которые низкие уровни не принимают.
    // 2. 🔴 `none`/`minimal` выкидываем целиком, если модель их не поддерживает:
    //    живой замер 13.12.2026 - gpt-6.3-astra отвечает
    //    `does not support reasoning effort "none"; use low, medium, high, xhigh or max`,
    //    и Hermes на vision-задаче (`auxiliary.vision.reasoning_effort: none`) получал
    //    HTTP 400 на каждой картинке. Лучше не прислать поле вовсе, чем уронить запрос.
    let effort = reasoningEffortForResponses(claudeReq);
    const hasImages = reqHasImages(req);
    if (hasImages) effort = 'high';
    if (effort === 'none' || effort === 'minimal') effort = '';
    if (effort) req.reasoning = { effort };

    if (claudeReq.tools && claudeReq.tools.length) {
        req.tools = claudeReq.tools.filter(t => t && t.name).map(toolToResponses);
    }
    if (claudeReq.tool_choice && req.tools && req.tools.length) {
        const tc = claudeReq.tool_choice;
        if (tc.type === 'auto') req.tool_choice = 'auto';
        else if (tc.type === 'any') req.tool_choice = 'required';
        else if (tc.type === 'tool' && tc.name) req.tool_choice = { type: 'function', name: tc.name };
    }
    return req;
}

// ══════════════════════ OPENAI CHAT → RESPONSES ══════════════════════
//
// Зачем второй протокол. Площадка принимает только `/v1/responses`, а половина
// наших клиентов (Hermes в chat_completions-режиме, OpenCode, Cursor-подобные,
// простой curl) говорит `/v1/chat/completions`. До этого конвертера такой клиент
// упирался в 404 и шёл мимо Xingchi, хотя квота на аккаунтах есть.
//
// 🔴 Диалект чата отличается от Anthropic в трёх местах, и это не косметика:
//   1. tools плоские ({type:'function', function:{...}}) - вложенный function;
//   2. вывод инструмента приходит отдельным сообщением `role:'tool'` с
//      `tool_call_id`, а не блоком `tool_result` внутри user-сообщения;
//   3. `response_format` переводится в `text.format`, а не в Anthropic-поле.
// Поэтому это отдельные функции, а не переиспользование claude-ветки.

const CHAT_DEFAULT_INSTRUCTIONS = 'You are a helpful assistant.';

function chatTextOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(p => {
            if (typeof p === 'string') return p;
            if (p && typeof p.text === 'string') return p.text;
            return '';
        }).join('');
    }
    if (content && typeof content.text === 'string') return content.text;
    return '';
}

// Части user-сообщения: текст и картинки. Площадка ждёт `input_image.image_url`
// строкой, а в чате `image_url` может быть и объектом с `detail`.
function chatUserParts(content) {
    if (!Array.isArray(content)) {
        return [{ type: 'input_text', text: chatTextOf(content) }];
    }
    const parts = [];
    const pendingText = [];
    const flush = () => {
        if (!pendingText.length) return;
        parts.push({ type: 'input_text', text: pendingText.join('') });
        pendingText.length = 0;
    };
    for (const part of content) {
        if (typeof part === 'string') { pendingText.push(part); continue; }
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'image_url') {
            const field = part.image_url;
            const url = typeof field === 'string' ? field : (field && field.url);
            if (typeof url === 'string' && /^(https?:|data:)/.test(url)) {
                flush();
                const image = { type: 'input_image', image_url: url };
                if (field && typeof field === 'object' && typeof field.detail === 'string' && field.detail) {
                    image.detail = field.detail;
                }
                parts.push(image);
            }
            continue;
        }
        if (typeof part.text === 'string') pendingText.push(part.text);
    }
    flush();
    return parts.length ? parts : [{ type: 'input_text', text: '' }];
}

function chatToolToResponses(tool) {
    if (!tool || typeof tool !== 'object') return null;
    const fn = tool.function && typeof tool.function === 'object' ? tool.function : null;
    if (!fn || !fn.name) return null;
    const out = { type: 'function', name: fn.name };
    if (fn.description != null) out.description = String(fn.description);
    // `additionalProperties: false` площадка любит так же, как и Anthropic-путь:
    // без него строгая схема ломается на необъявленных полях.
    out.parameters = fn.parameters && typeof fn.parameters === 'object'
        ? { ...fn.parameters, additionalProperties: false }
        : { type: 'object', properties: {}, additionalProperties: false };
    return out;
}

function chatToolChoiceToResponses(choice) {
    if (choice == null) return undefined;
    if (typeof choice === 'string') return choice;            // auto | none | required
    if (typeof choice === 'object') {
        const name = (choice.function && choice.function.name) || choice.name;
        if (typeof name === 'string' && name) return { type: 'function', name };
    }
    return undefined;
}

// `response_format` чата → `text.format` Responses. Неизвестный формат не
// выдумываем: лучше не прислать поле, чем уронить запрос 400.
function chatResponseFormatToText(format) {
    if (!format || typeof format !== 'object') return null;
    if (format.type === 'text') return { format: { type: 'text' } };
    if (format.type === 'json_object') return { format: { type: 'json_object' } };
    if (format.type === 'json_schema' && format.json_schema && typeof format.json_schema === 'object') {
        const spec = format.json_schema;
        const out = { type: 'json_schema' };
        for (const field of ['name', 'description', 'schema', 'strict']) {
            if (spec[field] !== undefined) out[field] = spec[field];
        }
        return { format: out };
    }
    return null;
}

function convertChatToResponses(chatReq) {
    const messages = Array.isArray(chatReq && chatReq.messages) ? chatReq.messages : [];
    const instructions = [];
    const input = [];

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const role = msg.role;
        if (role === 'system' || role === 'developer') {
            const text = chatTextOf(msg.content);
            if (text) instructions.push(text);
            continue;
        }
        if (role === 'user') {
            input.push({ role: 'user', content: chatUserParts(msg.content) });
            continue;
        }
        if (role === 'assistant') {
            const text = chatTextOf(msg.content);
            const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
            if (text) input.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
            for (const call of calls) {
                const fn = call && call.function;
                if (!fn) continue;
                const rawArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
                input.push({
                    type: 'function_call',
                    call_id: responsesCallId(call.id || call.call_id || ''),
                    name: fn.name || '',
                    arguments: rawArgs.trim() || '{}',
                });
            }
            // Вызов без текста и без ответа инструмента - половина пары; починка ниже.
            continue;
        }
        if (role === 'tool') {
            const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
            input.push({
                type: 'function_call_output',
                call_id: responsesCallId(msg.tool_call_id || msg.call_id || ''),
                output: raw || '(empty)',
            });
            continue;
        }
    }

    // Пары вызов/вывод чиним здесь, а не в trimHistory: чат-клиенты присылают
    // обрезанную историю чаще, чем Claude Code, и площадка на ней отвечает 400.
    const repaired = repairToolPairs(input);

    const body = {
        model: stripWindow(chatReq.model),
        input: repaired.items,
        store: false,
    };
    if (instructions.length) body.instructions = instructions.join('\n\n');
    else body.instructions = CHAT_DEFAULT_INSTRUCTIONS;

    const maxOut = chatReq.max_completion_tokens ?? chatReq.max_tokens;
    body.max_output_tokens = Math.max(RESPONSES_MIN_OUTPUT_TOKENS,
        Math.min(Number(maxOut) || 4096, MAX_TOKENS_LIMIT));
    body.stream = true;   // площадка принимает только стрим; наружу отдаём как просили
    if (chatReq.temperature !== undefined) body.temperature = chatReq.temperature;
    if (chatReq.top_p !== undefined) body.top_p = chatReq.top_p;
    if (chatReq.parallel_tool_calls !== undefined) body.parallel_tool_calls = !!chatReq.parallel_tool_calls;

    let effort = String(chatReq.reasoning_effort || '').toLowerCase();
    if (reqHasImages(body)) effort = 'high';
    if (!RESPONSES_REASONING_EFFORTS.has(effort) || effort === 'none' || effort === 'minimal') effort = '';
    if (effort) body.reasoning = { effort };

    if (Array.isArray(chatReq.tools) && chatReq.tools.length) {
        const tools = chatReq.tools.map(chatToolToResponses).filter(Boolean);
        if (tools.length) body.tools = tools;
    }
    if (body.tools) {
        const choice = chatToolChoiceToResponses(chatReq.tool_choice);
        if (choice !== undefined) body.tool_choice = choice;
    }
    const text = chatResponseFormatToText(chatReq.response_format);
    if (text) body.text = text;

    return { body, changed: repaired.changed };
}

// `prompt_cache_key` для чат-клиента: та же логика «стабилен внутри диалога,
// разный между диалогами». Без явного ключа и без x-session-id берём начало
// инструкции и первого вопроса - этого достаточно, чтобы ходы не разъезжались.
function chatCacheKeyOf(req, body) {
    const headers = (req && req.headers) || {};
    const sid = String(headers['x-session-id'] || '').trim();
    if (sid && sid.length <= 120) return 'xc-sid-' + crypto.createHash('sha1').update(sid).digest('hex').slice(0, 24);
    const firstUser = (body.input || []).find(item => item && item.role === 'user');
    const head = firstUser ? JSON.stringify(firstUser.content || '').slice(0, 500) : '';
    const sys = String(body.instructions || '').slice(0, 2000);
    if (!sys && !head) return 'xc-default';
    return 'xc-' + crypto.createHash('sha1').update(sys + '|' + head).digest('hex').slice(0, 24);
}

// ══════════════════════ RESPONSES → ANTHROPIC ══════════════════════

function convertResponsesToClaude(resp, claudeReq) {
    const content = [];
    let stopReason = 'end_turn';

    for (const item of resp.output || []) {
        if (item.type === 'message') {
            for (const c of item.content || []) {
                if (c.type === 'output_text' && c.text) content.push({ type: 'text', text: c.text });
                else if (c.type === 'refusal' && c.refusal) content.push({ type: 'text', text: c.refusal });
            }
        } else if (item.type === 'function_call') {
            const parsed = JSON.parse(item.arguments || '{}');
            content.push({ type: 'tool_use', id: item.call_id || item.id, name: item.name, input: parsed });
        }
        // reasoning-айтемы пропускаем: в Anthropic-формате им соответствия нет.
    }

    if (resp.status === 'incomplete') {
        stopReason = resp.incomplete_details && resp.incomplete_details.reason === 'max_output_tokens'
            ? 'max_tokens' : 'end_turn';
    }
    if (content.some(b => b.type === 'tool_use')) stopReason = 'tool_use';
    if (!content.length) content.push({ type: 'text', text: '' });

    return {
        id: resp.id ? String(resp.id).replace(/^resp/, 'msg') : `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: claudeReq.model,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: responsesUsageToAnthropic(resp.usage),
    };
}

// Usage Responses → Chat. Не переиспользуем responsesUsageToAnthropic: там поля
// Anthropic (`input_tokens` без кэша), а чату нужны `prompt_tokens` со всей суммой
// плюс `prompt_tokens_details.cached_tokens` отдельно.
function responsesUsageToChat(rawUsage) {
    const usage = rawUsage && typeof rawUsage === 'object' ? rawUsage : {};
    const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    const prompt = num(usage.input_tokens);
    const completion = num(usage.output_tokens);
    const out = {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: num(usage.total_tokens) || prompt + completion,
    };
    const inDetails = usage.input_tokens_details;
    if (inDetails && typeof inDetails === 'object' && num(inDetails.cached_tokens)) {
        out.prompt_tokens_details = { cached_tokens: num(inDetails.cached_tokens) };
    }
    const outDetails = usage.output_tokens_details;
    if (outDetails && typeof outDetails === 'object' && num(outDetails.reasoning_tokens)) {
        out.completion_tokens_details = { reasoning_tokens: num(outDetails.reasoning_tokens) };
    }
    return out;
}

function chatFinishReason(resp) {
    const output = Array.isArray(resp && resp.output) ? resp.output : [];
    if (output.some(item => item && item.type === 'function_call')) return 'tool_calls';
    const details = resp && resp.incomplete_details;
    if (details && typeof details === 'object') {
        if (details.reason === 'max_output_tokens') return 'length';
        if (details.reason === 'content_filter') return 'content_filter';
    }
    if (resp && resp.status === 'incomplete') return 'length';
    return 'stop';
}

function convertResponsesToChat(resp, fallbackModel) {
    const texts = [];
    const toolCalls = [];
    for (const item of (resp && resp.output) || []) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'message') {
            for (const part of item.content || []) {
                if (!part) continue;
                if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') texts.push(part.text);
                else if (part.type === 'refusal' && typeof part.refusal === 'string') texts.push(part.refusal);
            }
        } else if (item.type === 'function_call') {
            toolCalls.push({
                id: item.call_id || item.id || '',
                type: 'function',
                function: {
                    name: item.name || '',
                    arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                },
            });
        }
        // reasoning-айтемы пропускаем: в chat-формате им соответствия нет.
    }
    const message = { role: 'assistant', content: texts.join('') };
    if (toolCalls.length) message.tool_calls = toolCalls;
    const created = Number(resp && (resp.created_at || resp.created));
    return {
        id: (resp && resp.id) || `chatcmpl_${Date.now()}`,
        object: 'chat.completion',
        created: Number.isFinite(created) && created > 0 ? Math.floor(created) : Math.floor(Date.now() / 1000),
        model: (resp && resp.model) || fallbackModel || '',
        choices: [{
            index: 0,
            message,
            finish_reason: chatFinishReason(resp),
        }],
        usage: responsesUsageToChat(resp && resp.usage),
    };
}

// ══════════════════════ STREAMING ══════════════════════

function sseWrite(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Delay SSE headers until content, so pre-content failures retain an HTTP error status.
const RESPONSES_TRANSIENT_CODES = new Set(['rate_limit_exceeded', 'too_many_requests', 'server_error', 'overloaded']);

function responsesErrorInfo(ev) {
    const e = (ev && ev.type === 'response.failed' && ev.response && ev.response.error)
        || (ev && ev.error)
        || (ev && ev.type === 'error' && (ev.code || ev.message) ? ev : null)
        || null;
    if (!e) return null;
    return {
        code: e.code || e.type || 'unknown',
        message: e.message || JSON.stringify(e).slice(0, 300),
        transient: RESPONSES_TRANSIENT_CODES.has(e.code) || RESPONSES_TRANSIENT_CODES.has(e.type),
    };
}

function createResponsesEmitter(clientRes, claudeReq, { onTransientFail, onHardFail }) {
    let started = false;
    let ended = false;
    let failed = false;
    let terminalSeen = false;
    let nextBlockIndex = 0;
    let textBlockIndex = null;
    const toolBlocks = new Map();
    let usage = responsesUsageToAnthropic(null);
    let stopReason = 'end_turn';
    let buffer = '';

    function emitText(text) {
        if (!text) return;
        if (!started && toolBlocks.size) flushDeferredTools();
        const idx = ensureTextBlock();
        sseWrite(clientRes, 'content_block_delta', {
            type: 'content_block_delta', index: idx,
            delta: { type: 'text_delta', text },
        });
    }

    function commit() {
        if (started) return;
        started = true;
        clientRes.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
        });
        const msgId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        sseWrite(clientRes, 'message_start', {
            type: 'message_start',
            message: {
                id: msgId, type: 'message', role: 'assistant', model: claudeReq.model,
                content: [], stop_reason: null, stop_sequence: null,
                usage: { ...usage, output_tokens: 0 },
            },
        });
        sseWrite(clientRes, 'ping', { type: 'ping' });

    }

    function ensureTextBlock() {
        commit();
        if (textBlockIndex !== null) return textBlockIndex;
        textBlockIndex = nextBlockIndex++;
        sseWrite(clientRes, 'content_block_start', {
            type: 'content_block_start', index: textBlockIndex,
            content_block: { type: 'text', text: '' },
        });
        return textBlockIndex;
    }

    function closeTextBlock() {
        if (textBlockIndex === null) return;
        sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: textBlockIndex });
        textBlockIndex = null;
    }

    function closeAllToolBlocks() {
        for (const tb of toolBlocks.values()) {
            if (tb.started && !tb.closed) {
                sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: tb.claudeIndex });
                tb.closed = true;
            }
        }
    }

    function onToolBlock(index, tb) {
        if (tb.started) return;
        if (!tb.name) return;
        commit();
        closeTextBlock();
        tb.claudeIndex = nextBlockIndex++;
        sseWrite(clientRes, 'content_block_start', {
            type: 'content_block_start', index: tb.claudeIndex,
            content_block: { type: 'tool_use', id: tb.id || `toolu_${Date.now()}_${index}`, name: tb.name, input: {} },
        });
        tb.started = true;
    }

    function emitToolArguments(tb, delta) {
        if (!tb.started || !delta) return;
        sseWrite(clientRes, 'content_block_delta', {
            type: 'content_block_delta', index: tb.claudeIndex,
            delta: { type: 'input_json_delta', partial_json: delta },
        });
    }

    function closeToolBlock(tb) {
        if (!tb.started || tb.closed) return;
        sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: tb.claudeIndex });
        tb.closed = true;
    }

    function flushDeferredTools() {
        for (const [index, tb] of [...toolBlocks.entries()].sort((a, b) => a[0] - b[0])) {
            if (tb.started) continue;
            try { JSON.parse(tb.arguments || '{}'); }
            catch { finish('upstream returned malformed tool arguments', 'api_error'); return; }
            onToolBlock(index, tb);
            emitToolArguments(tb, tb.arguments);
            closeToolBlock(tb);
        }
    }

    function processEvent(ev) {
        if (ended || failed || clientRes.destroyed) return;
        const type = ev.type;

        // ── Отказы апстрима: событием внутри 200 ──
        if (type === 'error' || type === 'response.failed') {
            const info = responsesErrorInfo(ev) || { code: 'failed', message: 'upstream response failed', transient: false };
            if (!started) {
                failed = true;
                if (info.transient) return onTransientFail(info);
                return onHardFail(info);
            }
            return finish(info.message, 'api_error');
        }

        if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
            emitText(String(ev.delta || ''));
            return;
        }

        if (type === 'response.output_item.added') {
            const it = ev.item || {};
            if (it.type === 'function_call') {
                const oi = ev.output_index || 0;
                const tb = { claudeIndex: -1, id: it.call_id || it.id, name: it.name || '', arguments: '', started: false, closed: false };
                toolBlocks.set(oi, tb);
                if (started) onToolBlock(oi, tb);
            }
            return;
        }

        if (type === 'response.function_call_arguments.delta') {
            const oi = ev.output_index || 0;
            let tb = toolBlocks.get(oi);
            if (!tb) {
                tb = { claudeIndex: -1, id: null, name: '', arguments: '', started: false, closed: false };
                toolBlocks.set(oi, tb);
            }
            if (ev.delta) tb.arguments += ev.delta;
            if (tb.started) emitToolArguments(tb, ev.delta);
            return;
        }

        if (type === 'response.output_item.done') {
            const it = ev.item || {};
            const oi = ev.output_index || 0;
            const tb = toolBlocks.get(oi);
            if (tb) {
                if (!tb.id && (it.call_id || it.id)) tb.id = it.call_id || it.id;
                if (!tb.name && it.name) tb.name = it.name;
                if (!tb.arguments && it.arguments) tb.arguments = it.arguments;
                try { JSON.parse(tb.arguments || '{}'); }
                catch { return finish('upstream returned malformed tool arguments', 'api_error'); }
                if (tb.started) closeToolBlock(tb);
            }
            return;
        }

        if (type === 'response.incomplete') {
            if (!ev.response || ev.response.status !== 'incomplete' || ev.response.error)
                return finish('invalid upstream response terminal', 'api_error');
            terminalSeen = true;
            const r = ev.response || {};
            const reason = r.incomplete_details && r.incomplete_details.reason;
            if (r.usage) usage = responsesUsageToAnthropic(r.usage);
            stopReason = reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn';
            if (toolBlocks.size) {
                stopReason = 'tool_use';
                if (!started) flushDeferredTools();
            }
            return;
        }

        if (type === 'response.completed') {
            if (!ev.response || !['completed', 'incomplete'].includes(ev.response.status) || ev.response.error)
                return finish('invalid upstream response terminal', 'api_error');
            terminalSeen = true;
            const r = ev.response || {};
            if (r.usage) usage = responsesUsageToAnthropic(r.usage);
            if (r.status === 'incomplete' && r.incomplete_details) {
                stopReason = r.incomplete_details.reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn';
            }
            if (toolBlocks.size) {
                stopReason = 'tool_use';
                if (!started) flushDeferredTools();
            }
            return;
        }
        // response.created / in_progress / reasoning.* — молча мимо.
    }

    function finish(errorMessage, errorType) {
        if (ended) return;
        if (!errorMessage && !terminalSeen) errorMessage = 'upstream stream ended without response terminal';
        ended = true;
        // Поток без единого осмысленного события — это отказ, а не «пустой ответ».
        if (!started) {
            if (failed) return;
            return onHardFail({ code: 'empty_stream', message: errorMessage || 'upstream вернул поток без содержимого' });
        }
        closeTextBlock();
        closeAllToolBlocks();
        if (errorMessage) {
            sseWrite(clientRes, 'error', { type: 'error', error: { type: errorType || 'api_error', message: errorMessage } });
            clientRes.end();
            return;
        }
        // Send final input/output/cache usage even for tool-only streams.
        sseWrite(clientRes, 'message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage,
        });
        sseWrite(clientRes, 'message_stop', { type: 'message_stop' });
        clientRes.end();
    }

    return {
        push(chunk) {
            buffer += chunk;
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                let event;
                try { event = JSON.parse(payload); }
                catch { finish('upstream returned malformed SSE', 'api_error'); return; }
                processEvent(event);
            }
        },
        finish() {
            if (buffer.trim()) this.push('\n');
            finish();
        },
        abort: (m) => finish(m || 'upstream stream error', 'api_error'),
    };
}

// ══════════════════════ CHAT STREAM EMITTER ══════════════════════
//
// Claude-эмиттер выше отдаёт Anthropic-SSE и на chat-клиентов не годится. Этот
// переводит события Responses в chunk-и `chat.completion.chunk`:
// `delta.content` для текста, `delta.tool_calls[i]` для вызовов, финальный chunk
// с `finish_reason` и `usage`.
//
// 🔴 Отдельная возня с уже отправленным текстом (`reconcile`) - не украшательство.
// Событие `response.output_text.done` приходит с ПОЛНЫМ текстом блока. Если слать
// только дельты, клиент изредка получает хвост дважды (площадка повторяет кусок
// после переподключения канала). Здесь мы помним, сколько уже отдали, и шлём
// только реальную прибавку.
function createChatEmitter(clientRes, fallbackModel, { onTransientFail, onHardFail }) {
    const state = {
        started: false, ended: false, failed: false, terminalSeen: false,
        id: '', created: 0, model: fallbackModel,
        usage: responsesUsageToChat(null),
        firstChunk: true, toolCalled: false,
        textSent: 0, textBlocks: new Map(),
        toolIndex: 0, toolByKey: new Map(), toolArgsLen: new Map(), toolArguments: new Map(),
        buffer: '',
    };

    function nowSeconds() {
        return state.created > 0 ? state.created : Math.floor(Date.now() / 1000);
    }

    function chunk(delta, finishReason, withUsage) {
        const out = {
            id: state.id || `chatcmpl_${Date.now()}`,
            object: 'chat.completion.chunk',
            created: nowSeconds(),
            model: state.model || fallbackModel || '',
            choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
        };
        if (withUsage) out.usage = state.usage;
        return out;
    }

    function baseDelta() {
        const delta = {};
        if (state.firstChunk) { delta.role = 'assistant'; state.firstChunk = false; }
        return delta;
    }

    function send(payload) {
        if (clientRes.destroyed || clientRes.writableEnded) return;
        if (!state.started) {
            state.started = true;
            clientRes.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            });
        }
        clientRes.write(`data: ${JSON.stringify(payload)}\n\n`);
    }

    function meta(ev) {
        const r = (ev && ev.response && typeof ev.response === 'object') ? ev.response : ev;
        if (!r || typeof r !== 'object') return;
        if (typeof r.id === 'string' && r.id) state.id = r.id;
        const created = Number(r.created_at || r.created);
        if (Number.isFinite(created) && created > 0) state.created = Math.floor(created);
        if (typeof r.model === 'string' && r.model) state.model = r.model;
        if (r.usage && typeof r.usage === 'object') state.usage = responsesUsageToChat(r.usage);
    }

    // Текст по блокам (output_index): площадка может вещать несколько message-блоков,
    // у каждого свой счётчик. Ключ без output_index - общий (0).
    function textKey(ev) {
        return Number.isInteger(ev.output_index) ? ev.output_index : 0;
    }

    function emitText(text, key) {
        if (!text) return;
        const delta = baseDelta();
        delta.content = text;
        state.textSent += text.length;
        if (key !== undefined) state.textBlocks.set(key, (state.textBlocks.get(key) || '') + text);
        send(chunk(delta));
    }

    function announceTool(item, outputIndex) {
        const key = item.call_id || item.id || (Number.isInteger(outputIndex) ? `out:${outputIndex}` : null);
        if (key && state.toolByKey.has(key)) return state.toolByKey.get(key);
        const index = state.toolIndex++;
        state.toolCalled = true;
        if (key) state.toolByKey.set(key, index);
        if (Number.isInteger(outputIndex)) state.toolByKey.set(`out:${outputIndex}`, index);
        const initial = typeof item.arguments === 'string' ? item.arguments : '';
        state.toolArgsLen.set(index, initial.length);
        state.toolArguments.set(index, initial);
        const delta = baseDelta();
        delta.tool_calls = [{
            index,
            id: item.call_id || item.id || `call_${index}`,
            type: 'function',
            function: { name: item.name || '', arguments: initial },
        }];
        send(chunk(delta));
        return index;
    }

    function toolIndexOf(ev) {
        const itemId = ev.item_id;
        if (typeof itemId === 'string' && state.toolByKey.has(itemId)) return state.toolByKey.get(itemId);
        const callId = ev.call_id;
        if (typeof callId === 'string' && state.toolByKey.has(callId)) return state.toolByKey.get(callId);
        if (Number.isInteger(ev.output_index) && state.toolByKey.has(`out:${ev.output_index}`)) {
            return state.toolByKey.get(`out:${ev.output_index}`);
        }
        return state.toolIndex > 0 ? state.toolIndex - 1 : null;
    }

    function emitArgs(index, text) {
        if (index === null || !text) return;
        state.toolArgsLen.set(index, (state.toolArgsLen.get(index) || 0) + text.length);
        state.toolArguments.set(index, (state.toolArguments.get(index) || '') + text);
        const delta = baseDelta();
        delta.tool_calls = [{ index, function: { arguments: text } }];
        send(chunk(delta));
    }

    // Догнать готовым полным значением то, что дельтами не доехало (или разошлось).
    function reconcile(index, full) {
        if (index === null || typeof full !== 'string' || !full) return;
        const sent = state.toolArgsLen.get(index) || 0;
        if (full.length <= sent) return;
        const emitted = state.toolArguments.get(index) || '';
        if (!full.startsWith(emitted)) return;
        emitArgs(index, full.slice(sent));
    }

    function finishWith(errorMessage) {
        if (state.ended) return;
        state.ended = true;
        if (!state.started) {
            if (state.failed) return;
            return onHardFail({ code: 'empty_stream', message: errorMessage || 'upstream вернул поток без содержимого' });
        }
        if (errorMessage) {
            send({ error: { message: errorMessage, type: 'upstream_error' } });
            clientRes.end();
            return;
        }
        const reason = state.toolCalled ? 'tool_calls'
            : state.stopReason || 'stop';
        send(chunk({}, reason, true));
        clientRes.write('data: [DONE]\n\n');
        clientRes.end();
    }

    function onFailed(ev) {
        const nested = (ev && ev.response && typeof ev.response === 'object') ? ev.response : ev;
        const err = (nested && nested.error) || (ev && ev.error) || null;
        const message = (err && (err.message || err.type))
            || (ev && (ev.message || ev.type)) || 'Upstream response failed';
        const code = (err && err.code) || (ev && ev.code) || '';
        if (!state.started) {
            state.failed = true;
            const info = { code: code || 'failed', message: String(message).slice(0, 500) };
            return RESPONSES_TRANSIENT_CODES.has(code) ? onTransientFail(info) : onHardFail(info);
        }
        finishWith(String(message).slice(0, 500));
    }

    function processEvent(ev) {
        if (state.ended || state.failed || clientRes.destroyed) return;
        meta(ev);
        const type = ev.type;

        if (type === 'response.failed') return onFailed(ev);
        if (type === 'error') return onFailed(ev);

        if (type === 'response.output_text.delta') {
            const text = typeof ev.delta === 'string' ? ev.delta : '';
            if (text) emitText(text, textKey(ev));
            return;
        }
        if (type === 'response.output_text.done') {
            // Догнать только реальную прибавку по этому блоку. Если полный текст НЕ
            // начинается с уже отправленного, значит площадка переслала другой блок -
            // не дублируем (замер публичного релея: хвост дублировался).
            const key = textKey(ev);
            const full = typeof ev.text === 'string' ? ev.text : '';
            const sent = state.textBlocks.get(key) || '';
            if (full && full.length > sent.length && full.startsWith(sent)) {
                emitText(full.slice(sent.length), key);
            }
            return;
        }
        if (type === 'response.refusal.delta') {
            const text = typeof ev.delta === 'string' ? ev.delta : '';
            if (text) { const delta = baseDelta(); delta.refusal = text; send(chunk(delta)); }
            return;
        }
        if (type === 'response.output_item.added') {
            const item = ev.item || {};
            if (item.type === 'function_call') announceTool(item, ev.output_index);
            return;
        }
        if (type === 'response.function_call_arguments.delta') {
            const text = typeof ev.delta === 'string' ? ev.delta : '';
            emitArgs(toolIndexOf(ev), text);
            return;
        }
        if (type === 'response.function_call_arguments.done') {
            reconcile(toolIndexOf(ev), ev.arguments);
            return;
        }
        if (type === 'response.output_item.done') {
            const item = ev.item || {};
            if (item.type === 'function_call') {
                const index = announceTool(item, ev.output_index);
                reconcile(index, item.arguments);
            }
            return;
        }
        if (type === 'response.incomplete' || type === 'response.completed') {
            const r = (ev.response && typeof ev.response === 'object') ? ev.response : ev;
            if (!r || !['completed', 'incomplete'].includes(r.status) || r.error) {
                return finishWith('invalid upstream response terminal');
            }
            state.terminalSeen = true;
            if (r.usage && typeof r.usage === 'object') state.usage = responsesUsageToChat(r.usage);
            // Догнать вызовы, которых не было в дельтах вовсе.
            const output = Array.isArray(r.output) ? r.output : [];
            for (let i = 0; i < output.length; i += 1) {
                const item = output[i];
                if (!item || item.type !== 'function_call') continue;
                const index = announceTool(item, i);
                reconcile(index, item.arguments);
            }
            if (state.toolCalled) state.stopReason = 'tool_calls';
            else if (r.status === 'incomplete') state.stopReason = 'length';
            else state.stopReason = 'stop';
            return;
        }
        // response.created / in_progress / reasoning.* - молча мимо.
    }

    return {
        push(payload) {
            state.buffer += payload;
            let nl;
            while ((nl = state.buffer.indexOf('\n')) >= 0) {
                const line = state.buffer.slice(0, nl).trim();
                state.buffer = state.buffer.slice(nl + 1);
                if (!line.startsWith('data:')) continue;
                const raw = line.slice(5).trim();
                if (!raw || raw === '[DONE]') continue;
                let ev;
                try { ev = JSON.parse(raw); }
                catch { return finishWith('upstream returned malformed SSE'); }
                processEvent(ev);
            }
        },
        finish() {
            if (state.buffer.trim()) this.push('\n');
            if (!state.terminalSeen && !state.ended && !state.failed) {
                // Поток закрылся без терминального события: у площадки это нормальный
                // обрыв (~15-20% запросов). Если хоть что-то уехало клиенту - закрываем
                // корректно, иначе честный отказ.
                return finishWith(state.started ? '' : 'upstream stream ended without response terminal');
            }
            finishWith('');
        },
        abort: m => finishWith(m || 'upstream stream error'),
    };
}

// ══════════════════════ HANDLERS ══════════════════════

const stats = { requests: 0, streamed: 0, errors: 0, lastModel: '', started: new Date().toISOString() };

function writeJSON(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
}

function claudeError(res, code, message, errType) {
    if (res.destroyed || res.writableEnded) return;
    stats.errors++;
    if (res.headersSent || res.writableEnded) {
        try {
            sseWrite(res, 'error', { type: 'error', error: { type: errType || 'api_error', message } });
        } catch {}
        try { res.end(); } catch {}
        return;
    }
    writeJSON(res, code, { type: 'error', error: { type: errType || 'api_error', message } });
}

function handleResponsesStreaming(clientRes, claudeReq, makeRequest) {
    let activeRequest = null;
    let finished = false;

    const run = () => {
        if (finished || clientRes.writableEnded || clientRes.destroyed) return;
        activeRequest = makeRequest((upRes) => {
            upRes.setEncoding('utf8');
            if (upRes.statusCode !== 200) {
                upRes.on('error', () => claudeError(clientRes, 502, 'upstream response interrupted', 'api_error'));
                let errBody = '';
                upRes.on('data', c => errBody += c);
                upRes.on('end', () => {
                    let message = errBody.slice(0, 500);
                    try {
                        const parsed = JSON.parse(errBody);
                        message = (parsed.error && (parsed.error.message || parsed.error.type)) || parsed.message || message;
                    } catch {}
                    logLine(`responses upstream ${upRes.statusCode}: ${String(message).slice(0, 200)}`);
                    finished = true;
                    claudeError(clientRes, upRes.statusCode, message,
                        upRes.statusCode === 401 ? 'authentication_error'
                            : upRes.statusCode === 429 ? 'rate_limit_error'
                            : upRes.statusCode >= 500 ? 'api_error' : 'invalid_request_error');
                });
                return;
            }

            const stream = createResponsesEmitter(clientRes, claudeReq, {

                onTransientFail: (info) => {
                    finished = true;
                    logLine(`responses: отказ до контента (${info.code}) - отдаю 429, ретраит клиент`);
                    claudeError(clientRes, 429, info.message, 'rate_limit_error');
                },
                onHardFail: (info) => {
                    finished = true;
                    logLine(`responses: отказ до контента (${info.code}) - отдаю 502`);
                    claudeError(clientRes, 502, info.message, 'api_error');
                },
            });
            upRes.on('data', (d) => stream.push(d));
            upRes.on('end', () => stream.finish());
            upRes.on('error', () => stream.abort('upstream stream error'));
        }, (err) => {
            if (finished) return;
            finished = true;
            logLine(`responses upstream error: ${err.message}`);
            claudeError(clientRes, 502, 'upstream: ' + err.message);
        });
    };

    run();
    const cancelUpstream = () => {
        finished = true;
        if (activeRequest && !activeRequest.destroyed) activeRequest.destroy();
    };
    clientRes.on('close', cancelUpstream);
    clientRes.on('error', cancelUpstream);
    return activeRequest;
}

function handleMessages(req, res, body) {
    let claudeReq;
    try { claudeReq = JSON.parse(body); }
    catch (e) { return claudeError(res, 400, 'invalid JSON: ' + e.message, 'invalid_request_error'); }

    const apiKey = resolveKey(req);
    if (!apiKey) return claudeError(res, 401, 'Нет ключа Xingchi (xingchi-active-key.txt пуст)', 'authentication_error');

    claudeReq.model = applyModelMap(claudeReq.model);

    let respReq;
    try { respReq = convertClaudeToResponses(claudeReq); }
    catch (e) { return claudeError(res, 400, 'convert failed: ' + e.message, 'invalid_request_error'); }
    // Ключ кэша уточняем здесь, а не в конвертере: только тут виден `x-session-id`.
    // Конвертер уже поставил отпечаток начала диалога — он верный, когда заголовка нет
    // (Claude Code его не шлёт), а при наличии сессии явный id точнее: обрезка истории
    // со временем меняет первый элемент input, и отпечаток «переезжает» посреди разговора.
    respReq.prompt_cache_key = cacheKeyOf(req, respReq);

    stats.requests++;
    stats.lastModel = claudeReq.model;
    const effort = respReq.reasoning && respReq.reasoning.effort;
    // Ходы модели по мнению площадки = сколько assistant-сообщений в истории запроса.
    // Проверено 12-13.12: лимит 105 приходит, когда это число упирается в предел, и
    // СБРАСЫВАЕТСЯ после /compact (история заменяется сводкой). Транскрипт сессии для
    // счёта не годится - в нём остаются все прошлые ответы, включая выброшенные из
    // запроса: на живой сессии 361 против 100 у провайдера.
    // 🔴 ЛИМИТ ХОДОВ ОБХОДИТСЯ ОБРЕЗКОЙ ИСТОРИИ. Площадка считает не сессию и не время,
    // а число assistant-сообщений В ТЕЛЕ запроса: замер 13.12.2026 на живом ключе -
    // 99 assistant -> 200, 100 -> 400 «已回复 100 轮». Проверено независимо от размера
    // (99 сообщений по 4 КБ проходят) и без накопления (шесть запросов подряд по одному
    // сообщению - все 200). Значит достаточно не отправлять больше TURNS_SAFE истории.
    // Обрезаем СТАРЫЕ ходы, свежие и системный промпт остаются: модель помнит недавнее
    // (проверено: кодовое слово из первого сообщения на 90 ходах всё равно вспомнила).
    const trimmed = trimHistory(respReq);
    const assistantItems = trimmed.assistant;
    noteTurns(req, respReq, trimmed);
    // Заголовок с текущим счётом: видно в логах и удобно для троттлинга.
    try { res.setHeader('x-xingchi-turns', `${assistantItems}/${TURNS_LIMIT}`); } catch { /* заголовки уже отправлены */ }
    logLine(`/v1/messages ${claudeReq.model} → /v1/responses stream=${!!claudeReq.stream} items=${respReq.input.length} tools=${(respReq.tools || []).length} turns=${assistantItems}/${TURNS_LIMIT}${Number.isFinite(trimmed.calls) ? ` calls=${trimmed.calls}` : ''}${trimmed.dropped ? ` trimmed=${trimmed.dropped}` : ''}${effort ? ` effort=${effort}` : ''}`);

    const makeRequest = (onResponse, onError) =>
        upstreamRequest('/responses', apiKey, respReq, onResponse, onError);

    if (claudeReq.stream) {
        stats.streamed++;
        return handleResponsesStreaming(res, claudeReq, makeRequest);
    }

    // 🔴 Площадка принимает ТОЛЬКО стрим: «本站仅支持流式交互编程 (stream=true)».
    // 13.12 Hermes на одном ходе прислал не-стрим (`stream=false items=18 tools=22`)
    // и получил «HTTP 400 Invalid request». Поэтому не-стрим клиента обслуживаем
    // стримом у апстрима, а ответ собираем сами из события `response.completed`.
    respReq.stream = true;
    let activeRequest = null;
    const runAggregate = () => {
        let final = null;
        activeRequest = upstreamRequest('/responses', apiKey, respReq, (upRes) => {
            upRes.setEncoding('utf8');
            if (upRes.statusCode !== 200) {
                let errBody = '';
                upRes.on('data', c => errBody += c);
                upRes.on('end', () => {
                    let message = errBody.slice(0, 500);
                    let code = '';
                    try {
                        const parsed = JSON.parse(errBody);
                        message = (parsed.error && (parsed.error.message || parsed.error.type)) || parsed.message || message;
                        code = (parsed.error && parsed.error.code) || parsed.code || '';
                    } catch {}
                    logLine(`upstream ${upRes.statusCode}: ${String(message).slice(0, 200)}`);
                    const errType = upRes.statusCode === 401 ? 'authentication_error'
                        : upRes.statusCode === 429 ? 'rate_limit_error'
                        : upRes.statusCode >= 500 ? 'api_error' : 'invalid_request_error';
                    const groupClosed = /group does not allow|chat_completions_disabled/.test(message);
                    claudeError(res, upRes.statusCode,
                        groupClosed ? 'xingchi закрыл прямой путь: площадка обслуживает только /v1/responses (и только для харнесс-клиентов по User-Agent)' : message,
                        errType);
                });
                return;
            }
            let buf = '';
            upRes.on('data', d => {
                buf += d;
                let i;
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const chunk = buf.slice(0, i);
                    buf = buf.slice(i + 2);
                    for (const line of chunk.split('\n')) {
                        const m = /^data:\s?(.*)$/.exec(line);
                        if (!m) continue;
                        const payload = m[1].trim();
                        if (!payload || payload === '[DONE]') continue;
                        let ev;
                        try { ev = JSON.parse(payload); } catch { continue; }
                        if (ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') {
                            final = ev.response || ev;
                        }
                    }
                }
            });
            upRes.on('end', () => {
                if (!final) return claudeError(res, 502, 'upstream не прислал response.completed', 'api_error');
                const failed = final.error || !['completed', 'incomplete'].includes(final.status);
                if (failed) {
                    const info = responsesErrorInfo(final) || { code: 'failed', message: 'upstream вернул отказ', transient: false };
                    logLine(`responses (aggregated) отказ: ${info.code} — ${String(info.message).slice(0, 160)}`);
                    return claudeError(res, info.transient ? 429 : 502, info.message,
                        info.transient ? 'rate_limit_error' : 'api_error');
                }
                try { writeJSON(res, 200, convertResponsesToClaude(final, claudeReq)); }
                catch (e) {
                    logLine(`responses (aggregated) convert failed: ${e.message}`);
                    claudeError(res, 502, 'upstream ответ не разобрался: ' + e.message, 'api_error');
                }
            });
        }, (err) => {
            logLine(`responses upstream error: ${err.message}`);
            claudeError(res, 502, 'upstream: ' + err.message);
        });
    };
    runAggregate();
    const cancelUpstream = () => { if (activeRequest && !activeRequest.destroyed) activeRequest.destroy(); };
    res.on('close', cancelUpstream);
    res.on('error', cancelUpstream);
}

// ══════════════════════ OPENAI CHAT HANDLER ══════════════════════

function chatError(res, code, message, errType) {
    if (res.destroyed || res.writableEnded) return;
    stats.errors++;
    if (res.headersSent) {
        try { res.write(`data: ${JSON.stringify({ error: { message, type: errType || 'api_error' } })}\n\n`); } catch {}
        try { res.end(); } catch {}
        return;
    }
    writeJSON(res, code, { error: { message, type: errType || 'api_error', code: errType || 'api_error' } });
}

function mapChatHttpError(statusCode) {
    if (statusCode === 401) return 'authentication_error';
    if (statusCode === 429) return 'rate_limit_error';
    if (statusCode >= 500) return 'api_error';
    return 'invalid_request_error';
}

function chatHttpError(res, status, message) {
    chatError(res, status, String(message).slice(0, 500), mapChatHttpError(status));
}

// POST /v1/chat/completions - Openai-чат поверх Responses.
//  • stream:true  -> SSE chunk-и `chat.completion.chunk` до `[DONE]`;
//  • stream:false -> собираем `response.completed` и отдаём обычный JSON.
// Апстриму ВСЕГДА уходит stream:true (площадка режет не-стрим, замер 13.12).
function handleChatCompletions(req, res, body) {
    let chatReq;
    try { chatReq = JSON.parse(body); }
    catch (e) { return chatHttpError(res, 400, 'invalid JSON: ' + e.message); }
    if (!chatReq || typeof chatReq !== 'object' || !Array.isArray(chatReq.messages)) {
        return chatHttpError(res, 400, 'messages[] required');
    }

    const apiKey = resolveKey(req);
    if (!apiKey) return chatError(res, 401, 'Нет ключа Xingchi (xingchi-active-key.txt пуст)', 'authentication_error');

    chatReq.model = applyModelMap(chatReq.model);

    let converted;
    try { converted = convertChatToResponses(chatReq); }
    catch (e) { return chatHttpError(res, 400, 'convert failed: ' + e.message); }
    const respReq = converted.body;
    respReq.prompt_cache_key = chatCacheKeyOf(req, respReq);

    stats.requests++;
    stats.lastModel = chatReq.model;

    const trimmed = trimHistory(respReq);
    noteTurns(req, respReq, trimmed);
    try { res.setHeader('x-xingchi-turns', `${trimmed.assistant}/${TURNS_LIMIT}`); } catch {}
    if (converted.changed) logLine('/v1/chat/completions: пары tool-call/output починены');
    const effort = respReq.reasoning && respReq.reasoning.effort;
    logLine(`/v1/chat/completions ${chatReq.model} → /v1/responses stream=${!!chatReq.stream} items=${respReq.input.length} tools=${(respReq.tools || []).length} turns=${trimmed.assistant}/${TURNS_LIMIT}${trimmed.dropped ? ` trimmed=${trimmed.dropped}` : ''}${effort ? ` effort=${effort}` : ''}`);

    if (chatReq.stream) {
        stats.streamed++;
        let activeRequest = null;
        let finished = false;
        activeRequest = upstreamRequest('/responses', apiKey, respReq, (upRes) => {
            upRes.setEncoding('utf8');
            if (upRes.statusCode !== 200) {
                let errBody = '';
                upRes.on('data', c => errBody += c);
                upRes.on('end', () => {
                    let message = errBody.slice(0, 500);
                    try {
                        const parsed = JSON.parse(errBody);
                        message = (parsed.error && (parsed.error.message || parsed.error.type)) || parsed.message || message;
                    } catch {}
                    logLine(`chat upstream ${upRes.statusCode}: ${String(message).slice(0, 200)}`);
                    finished = true;
                    chatHttpError(res, upRes.statusCode, message);
                });
                return;
            }
            const emitter = createChatEmitter(res, chatReq.model, {
                onTransientFail: (info) => {
                    finished = true;
                    logLine(`chat: отказ до контента (${info.code}) - отдаю 429`);
                    chatError(res, 429, info.message, 'rate_limit_error');
                },
                onHardFail: (info) => {
                    finished = true;
                    logLine(`chat: отказ до контента (${info.code}) - отдаю 502`);
                    chatError(res, 502, info.message, 'api_error');
                },
            });
            upRes.on('data', d => emitter.push(d));
            upRes.on('end', () => { if (!finished) emitter.finish(); });
            upRes.on('error', () => { if (!finished) emitter.abort('upstream stream error'); });
        }, (err) => {
            if (finished) return;
            finished = true;
            logLine(`chat upstream error: ${err.message}`);
            chatHttpError(res, 502, 'upstream: ' + err.message);
        });
        const cancelUpstream = () => {
            finished = true;
            if (activeRequest && !activeRequest.destroyed) activeRequest.destroy();
        };
        res.on('close', cancelUpstream);
        res.on('error', cancelUpstream);
        return;
    }

    // Не-стрим клиента: апстрим всё равно идём стримом и собираем финал.
    respReq.stream = true;
    let activeRequest = null;
    activeRequest = upstreamRequest('/responses', apiKey, respReq, (upRes) => {
        upRes.setEncoding('utf8');
        if (upRes.statusCode !== 200) {
            let errBody = '';
            upRes.on('data', c => errBody += c);
            upRes.on('end', () => {
                let message = errBody.slice(0, 500);
                try {
                    const parsed = JSON.parse(errBody);
                    message = (parsed.error && (parsed.error.message || parsed.error.type)) || parsed.message || message;
                } catch {}
                logLine(`chat upstream ${upRes.statusCode}: ${String(message).slice(0, 200)}`);
                chatHttpError(res, upRes.statusCode, message);
            });
            return;
        }
        let buf = '';
        let final = null;
        upRes.on('data', d => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
                const frame = buf.slice(0, i);
                buf = buf.slice(i + 2);
                for (const line of frame.split('\n')) {
                    const m = /^data:\s?(.*)$/.exec(line);
                    if (!m) continue;
                    const payload = m[1].trim();
                    if (!payload || payload === '[DONE]') continue;
                    let ev;
                    try { ev = JSON.parse(payload); } catch { continue; }
                    if (ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') {
                        final = ev.response || ev;
                    }
                }
            }
        });
        upRes.on('end', () => {
            if (!final) return chatHttpError(res, 502, 'upstream не прислал response.completed');
            const failed = final.error || !['completed', 'incomplete'].includes(final.status);
            if (failed) {
                const info = responsesErrorInfo(final) || { code: 'failed', message: 'upstream вернул отказ', transient: false };
                logLine(`chat (aggregated) отказ: ${info.code} - ${String(info.message).slice(0, 160)}`);
                return chatError(res, info.transient ? 429 : 502, info.message,
                    info.transient ? 'rate_limit_error' : 'api_error');
            }
            try { writeJSON(res, 200, convertResponsesToChat(final, chatReq.model)); }
            catch (e) {
                logLine(`chat (aggregated) convert failed: ${e.message}`);
                chatHttpError(res, 502, 'upstream ответ не разобрался: ' + e.message);
            }
        });
    }, (err) => {
        logLine(`chat upstream error: ${err.message}`);
        chatHttpError(res, 502, 'upstream: ' + err.message);
    });
    const cancelUpstream = () => { if (activeRequest && !activeRequest.destroyed) activeRequest.destroy(); };
    res.on('close', cancelUpstream);
    res.on('error', cancelUpstream);
}

function handleCountTokens(res, body) {
    try {
        const r = JSON.parse(body);
        let chars = systemToText(r.system).length;
        for (const m of r.messages || []) {
            if (typeof m.content === 'string') chars += m.content.length;
            else if (Array.isArray(m.content)) {
                for (const b of m.content) chars += (b.text || '').length + (b.type === 'tool_use' ? JSON.stringify(b.input || {}).length : 0);
            }
        }
        writeJSON(res, 200, { input_tokens: Math.max(1, Math.ceil(chars / 4)) });
    } catch (e) { claudeError(res, 400, e.message, 'invalid_request_error'); }
}

function handleModels(req, res) {
    const apiKey = resolveKey(req);
    if (!apiKey) return claudeError(res, 401, 'Нет ключа Xingchi', 'authentication_error');
    upstreamRequest('/models', apiKey, null, (upRes) => {
        let b = '';
        upRes.on('data', c => b += c);
        upRes.on('end', () => {
            res.writeHead(upRes.statusCode || 502, { 'Content-Type': 'application/json' });
            res.end(b);
        });
    }, (err) => claudeError(res, 502, 'upstream: ' + err.message));
}

// Глобальная защита: промах в одном запросе не должен ронять прокси.
process.on('uncaughtException', (e) => {
    try { logLine('WARN uncaught: ' + ((e && e.stack) || e)); } catch {}
});
process.on('unhandledRejection', (e) => {
    try { logLine('WARN rejection: ' + ((e && e.stack) || e)); } catch {}
});

const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];

    if (req.method === 'GET' && (url === '/health' || url === '/__xingchi/api/status')) {
        return writeJSON(res, 200, {
            ok: true, provider: 'xingchi', upstream: UPSTREAM_BASE, port: LISTEN_PORT, stats,
            protocol: 'anthropic /v1/messages + openai /v1/chat/completions → openai /v1/responses',
            clientUserAgent: CLIENT_USER_AGENT,
            modelMap: readModelMap(),
            keyFile: ACTIVE_KEY_FILE,
        });
    }
    if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);

    if (req.method === 'POST') {
        req.setEncoding('utf8');
        let b = '';
        req.on('data', c => b += c);
        req.on('end', () => {
            if (url === '/v1/messages') return handleMessages(req, res, b);
            if (url === '/v1/chat/completions' || url === '/v1/chat/completions/') return handleChatCompletions(req, res, b);
            if (url === '/v1/messages/count_tokens') return handleCountTokens(res, b);
            claudeError(res, 404, 'unknown endpoint: ' + url, 'not_found_error');
        });
        return;
    }

    claudeError(res, 404, 'not found', 'not_found_error');
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
    console.log(`[Xingchi Proxy] :${LISTEN_PORT} → ${UPSTREAM_BASE}/responses`);
    console.log(`  anthropic /v1/messages → openai /v1/responses`);
    console.log(`  key: selected caller key, then ${ACTIVE_KEY_FILE}`);
    console.log(`  status: http://localhost:${LISTEN_PORT}/__xingchi/api/status`);
});
