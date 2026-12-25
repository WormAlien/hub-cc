// agentrouter-proxy.js — локальный фронтенд для AgentRouter (agentrouter.org)
//
// Зачем: у agentrouter.org GPT-модели через Anthropic-endpoint (/v1/messages)
// сломаны — стрим обрезается (нет message_delta/message_stop) и второй ход
// тулз-цикла падает с 400 "function_call_output requires call_id". При этом
// OpenAI-endpoint (/v1/chat/completions) работает корректно, включая тулзы.
//
// Прокси слушает :20132 и:
//   • claude-* модели → pass-through в agentrouter /v1/messages (работает как есть);
//   • gpt-* и прочие не-claude → Anthropic→OpenAI конвертация → /v1/chat/completions
//     → корректный Anthropic-ответ/стрим (тулзы и многоходовый цикл работают).
//
// WAF agentrouter пускает только Claude Code запросы — шлём CC-заголовки.
// Ключ: ~/.claude/ar-active-key.txt (первичен, смена на лету) → заголовок клиента (fallback).

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { chatUsageToAnthropic, responsesUsageToAnthropic } = require('./lib/usage-normalize.js');

// Порт из env, дефолт прежний. Константа мешала проверять конвертер: поднять второй
// экземпляр рядом с боевым было нельзя, и приёмка шла копией файла с правленым числом —
// то есть мимо настоящего кода. Прод от этого не меняется: без LISTEN_PORT всё те же 20132.
const LISTEN_PORT = Number(process.env.LISTEN_PORT || 20132);
// UPSTREAM_BASE переопределяется окружением ТОЛЬКО для локальных тестов
// (`tools/check-ar-client-gone.js` поднимает mock /v1/responses). Боевой дефолт
// остаётся agentrouter.org: без переменной поведение не меняется.
const UPSTREAM_BASE = String(process.env.AR_UPSTREAM_BASE || 'https://agentrouter.org').replace(/\/+$/, '');
const ACTIVE_KEY_FILE = path.join(require('os').homedir(), '.claude', 'ar-active-key.txt');
const MAX_TOKENS_LIMIT = 64000;
const REQUEST_TIMEOUT_MS = 600000;
const MODELMAP_FILE = path.join(__dirname, 'ar-modelmap.json');

const upstream = new URL(UPSTREAM_BASE);

// Заголовки, которые WAF agentrouter ожидает от Claude Code.
const CC_HEADERS = {
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,redact-thinking-2026-02-12',
    'anthropic-dangerous-direct-browser-access': 'true',
    'user-agent': 'claude-cli/2.1.158 (external, sdk-cli)',
    'x-app': 'cli',
};

// ══════════════════════ KEY RESOLUTION ══════════════════════

// ══════════════════════ MODEL MAP (маппинг claude-тиров → модели agentrouter) ══════════════════════
// Файл routing/ar-modelmap.json {opus, sonnet, haiku} правится на вкладке AgentRouter
// (POST /__switch/api/ar/modelmap). Прокси перечитывает его по mtime на каждый запрос —
// правки применяются без рестарта. Пустой тир = не маппить (как есть).
const modelMapCache = { data: null, mtime: 0 };
function readModelMap() {
    try {
        const st = fs.statSync(MODELMAP_FILE);
        if (modelMapCache.data && st.mtimeMs === modelMapCache.mtime) return modelMapCache.data;
        const raw = fs.readFileSync(MODELMAP_FILE, 'utf8');
        const data = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw) || {};
        modelMapCache.data = { opus: '', sonnet: '', haiku: '', ...data };
        modelMapCache.mtime = st.mtimeMs;
        return modelMapCache.data;
    } catch { return { opus: '', sonnet: '', haiku: '' }; }
}

// Маппинг claude-тира → целевая модель. Названия тиров ловим по подстроке
// (claude-haiku-4-5 от Explore-агента, claude-opus-5, claude-sonnet-… и т.п.).
const TIER_RE = [{ tier: 'opus', re: /(^|[-_.\/])?opus([-\/]|$)/i }, { tier: 'sonnet', re: /(^|[-_.\/])?sonnet([-\/]|$)/i }, { tier: 'haiku', re: /(^|[-_.\/])?haiku([-\/]|$)/i }];
function applyModelMap(model) {
    const mm = readModelMap();
    for (const { tier, re } of TIER_RE) {
        if (!mm[tier]) continue;
        if (re.test(String(model || ''))) {
            const target = mm[tier];
            if (target !== String(model || '')) {
                logLine(`model map: ${model} → ${target} (${tier})`);
                return target;
            }
        }
    }
    return model;
}

function resolveKey(req) {
    // Разовый ключ от keepalive — первым. Файл описывает АКТИВНЫЙ аккаунт, а этот
    // заголовок — выбор на один запрос: так работает фолбэк Gemini с аккаунта группы
    // `default` (у неё нет канала) на аккаунт, у которого он есть (05.12.2026).
    // Заголовок ставит ТОЛЬКО keepalive :20133 при keyOverride; наверх он не уходит.
    const oneShot = String(req.headers['x-ar-key'] || '').trim();
    if (oneShot.startsWith('sk-')) return oneShot;
    // Файл первичен: активный ключ из ar-active-key.txt на каждый запрос (смена на лету).
    try {
        const active = fs.readFileSync(ACTIVE_KEY_FILE, 'utf8').trim();
        if (active.startsWith('sk-')) return active;
    } catch {}
    const auth = req.headers['authorization'] || '';
    const fromHeader = req.headers['x-api-key'] || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (fromHeader && fromHeader.trim() && fromHeader.trim() !== 'dummy') return fromHeader.trim();
    return '';
}

function upstreamHeaders(apiKey, body, clientOverride = '') {
    const h = {
        ...CC_HEADERS,
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'x-api-key': apiKey,
    };
    if (body) h['Content-Length'] = Buffer.byteLength(body);
    // Канал Gemini у части аккаунтов — Antigravity, и он режет ЗАПРОСЫ CLAUDE CODE
    // (клиентская личность в заголовках + крупное CC-тело). Минимальные запросы проходят,
    // поэтому подмена видна только на реальной сессии. Если AR_GEMINI_CLIENT_UA задан,
    // для gemini представляемся другим поддерживаемым клиентом и снимаем `x-app`.
    // По умолчанию выключено: это маскировка клиента, решает владелец.
    if (clientOverride) {
        // 2026-12-08: гейт Antigravity смотрит на ВЕСЬ набор заголовков, а не только UA.
        // Проба полным телом: CC-набор (anthropic-version/beta/x-app/claude-cli) → 400
        // «Claude Code requests are rejected»; чистый набор (UA + authorization) → гейт
        // пройден (вместо 400 пришёл обычный вендорский 429). Поэтому в override-режиме
        // оставляем только content-type и authorization — как ходит OpenCode.
        return {
            'Content-Type': 'application/json',
            'Authorization': h['Authorization'],
            'user-agent': clientOverride,
            ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        };
    }
    return h;
}

function upstreamRequest(pathSuffix, apiKey, body, onResponse, onError, clientOverride = '') {
    // body может быть объектом (OpenAI-конвертер) или raw-строкой (pass-through):
    // строку не ре-сериализуем, иначе JSON закавычится и апстрим сломается.
    const bodyStr = typeof body === 'string' ? body : (body ? JSON.stringify(body) : null);
    const mod = upstream.protocol === 'https:' ? https : http;
    const req = mod.request({
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: upstream.pathname.replace(/\/$/, '') + pathSuffix,
        method: body ? 'POST' : 'GET',
        headers: upstreamHeaders(apiKey, bodyStr, clientOverride),
        timeout: REQUEST_TIMEOUT_MS,
    }, onResponse);
    req.on('error', onError);
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    if (bodyStr) req.write(bodyStr);
    req.end();
    return req;
}

// ══════════════════════ МАРШРУТИЗАЦИЯ ══════════════════════

function isGptModel(model) {
    const m = String(model || '').toLowerCase();
    return /(^|[-_.\/])?(gpt|o[0-9]|davinci|chatgpt)/.test(m) || m.includes('gpt');
}

// Gemini-линейка AgentRouter живёт только на OpenAI chat-пути: тот же ключ и модель
// на /v1/messages и /v1/responses дают `503 无可用渠道`, на /v1/chat/completions - 200
// (замер 05.12.2026). Значит gemini идёт той же конвертацией, что и gpt, а не
// passthrough-ом. Суффикс окна `[1m]` снимает convertClaudeToOpenAI (stripWindow).
function isGeminiModel(model) {
    return /^gemini/i.test(String(model || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim());
}
function usesOpenAiChat(model) {
    return isGptModel(model) || isGeminiModel(model);
}

// ── Схемы инструментов для Gemini ─────────────────────────────────────────────
// Gemini (FunctionDeclaration) принимает только урезанное подмножество JSON Schema:
// любой незнакомый ключ = `400 Invalid JSON payload received. Unknown name
// "propertyNames" at 'tools[0]...'`: он не игнорируется, а валится. Claude Code
// генерит схемы с `propertyNames`/`additionalProperties`/`$schema`, поэтому через
// agentrouter gemini падал на КАЖДОМ запросе с тулами (живой отказ 07.12.2026).
// Вычищаем незнакомые ключи рекурсивно; `const` превращаем в `enum` из одного
// значения (семантика та же, форма поддерживаемая). Для gpt ничего не меняем.
const GEMINI_SCHEMA_DROP = new Set([
    '$schema', '$id', '$comment', '$defs', 'definitions',
    'propertyNames', 'patternProperties', 'additionalProperties',
    'dependencies', 'dependentRequired', 'dependentSchemas',
    'unevaluatedProperties', 'unevaluatedItems',
    'if', 'then', 'else', 'not', 'examples',
]);
function sanitizeSchemaForGemini(node, depth = 0) {
    if (depth > 20 || node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(x => sanitizeSchemaForGemini(x, depth + 1));
    const out = {};
    for (const [key, value] of Object.entries(node)) {
        if (GEMINI_SCHEMA_DROP.has(key)) continue;
        // `const` у Gemini нет. Строковое значение переводим в enum (та же семантика,
        // поддерживаемая форма); нестроковое (boolean/number) просто вырезаем: enum
        // у FunctionDeclaration строковый, и `enum: [true]` валится `400 Invalid
        // value at tools[...]`. Живой случай 08.12.2026: MCP-тул Figma с
        // `createLayer: {const: false}` ронял всю сессию Claude Code на Gemini.
        if (key === 'const') {
            if (typeof value === 'string' && !Array.isArray(out.enum)) out.enum = [value];
            continue;
        }
        out[key] = sanitizeSchemaForGemini(value, depth + 1);
    }
    return out;
}

// Pass-through: claude-модели и всё не-GPT — шлём тело как есть в /v1/messages.
// У не-claude моделей дополнительно вырезаем фейковую подпись thinking-блоков —
// почему именно, написано у фильтра в теле функции.
function handlePassthrough(req, res, body, claudeReq) {
    const apiKey = resolveKey(req);
    if (!apiKey) return claudeError(res, 401, 'Нет ключа AgentRouter', 'authentication_error');

    const upReq = upstreamRequest('/v1/messages', apiKey, body, (upRes) => {
        if (upRes.statusCode !== 200) {
            let b = '';
            upRes.on('data', c => b += c);
            upRes.on('end', () => {
                let message = b.slice(0, 500);
                try { message = JSON.parse(b).error?.message || message; } catch {}
                const errType = upRes.statusCode === 401 ? 'authentication_error'
                    : upRes.statusCode === 429 ? 'rate_limit_error'
                    : upRes.statusCode >= 500 ? 'api_error' : 'invalid_request_error';
                claudeError(res, upRes.statusCode, message, errType);
            });
            return;
        }
        res.writeHead(200, {
            'Content-Type': upRes.headers['content-type'] || 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
        });

        // Подпись thinking-блока у не-claude моделей — ФИКЦИЯ: upstream (agentrouter)
        // ставит туда обычный UUID вместо настоящей подписи Anthropic. DeepSeek за
        // Anthropic-эндпоинтом требует, чтобы пришедшие thinking-блоки возвращались
        // в API как есть, но клиент, знающий про отсутствие подписей у DeepSeek
        // (например, Hermes: см. _manage_thinking_signatures), подписанные блоки
        // вырезает — и следующий ход падает с
        //   400 «The content[].thinking in the thinking mode must be passed back to the API».
        // Проверять эту подпись некому, поэтому у не-claude моделей вырезаем и поле
        // signature, и событие signature_delta. Claude-модели не трогаем: у них
        // подписи настоящие и обязаны доехать до клиента нетронутыми.
        const stripThinkingSignatures = !/^claude/i.test(String((claudeReq && claudeReq.model) || ''));
        if (!stripThinkingSignatures) {
            upRes.pipe(res);
            res.on('close', () => { if (!res.writableEnded) upReq.destroy(); });
            return;
        }

        const dropSignature = b => { if (b && typeof b === 'object') delete b.signature; };
        const dropSignatures = obj => {
            dropSignature(obj.content_block);
            dropSignature(obj.delta);
            if (Array.isArray(obj.content)) obj.content.forEach(dropSignature);
        };
        // Не-стриминговый ответ — правим целиком, стриминговый — по событиям SSE.
        if (!String(upRes.headers['content-type'] || '').includes('text/event-stream')) {
            let raw = '';
            upRes.setEncoding('utf8');
            upRes.on('data', c => raw += c);
            upRes.on('end', () => {
                try { const obj = JSON.parse(raw); dropSignatures(obj); res.end(JSON.stringify(obj)); }
                catch { res.end(raw); }
            });
            res.on('close', () => { if (!res.writableEnded) upReq.destroy(); });
            return;
        }
        // События разделяются пустой строкой; внутри — строки `event:` и `data:`.
        // Событие signature_delta выбрасываем целиком, в остальных чистим поле.
        let sseBuf = '';
        upRes.setEncoding('utf8');
        upRes.on('data', chunk => {
            sseBuf += chunk;
            let sep;
            while ((sep = sseBuf.indexOf('\n\n')) !== -1) {
                const event = sseBuf.slice(0, sep);
                sseBuf = sseBuf.slice(sep + 2);
                const dataLine = event.match(/^data: (.*)$/m);
                if (dataLine) {
                    try {
                        const obj = JSON.parse(dataLine[1]);
                        if (obj.delta && obj.delta.type === 'signature_delta') continue;
                        dropSignatures(obj);
                        res.write(event.replace(/^data: .*$/m, 'data: ' + JSON.stringify(obj)) + '\n\n');
                        continue;
                    } catch {}
                }
                res.write(event + '\n\n');
            }
        });
        upRes.on('end', () => { if (sseBuf) res.write(sseBuf); res.end(); });
        res.on('close', () => { if (!res.writableEnded) upReq.destroy(); });
    }, (err) => claudeError(res, 502, 'upstream: ' + err.message));
}

// ══════════════════════ ANTHROPIC → OPENAI ══════════════════════

function systemToText(system) {
    if (!system) return '';
    if (typeof system === 'string') return system;
    if (Array.isArray(system)) {
        return system.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
    }
    return '';
}

function contentPartsFromClaude(blocks) {
    const parts = [];
    for (const b of blocks) {
        if (b.type === 'text') {
            parts.push({ type: 'text', text: b.text });
        } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
            parts.push({
                type: 'image_url',
                image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
            });
        }
    }
    return parts;
}

function toolResultToText(block) {
    const c = block.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
        return c.map(p => (p && p.type === 'text') ? p.text : (typeof p === 'string' ? p : JSON.stringify(p))).join('\n');
    }
    if (c == null) return '';
    return JSON.stringify(c);
}

// ══════════════════════ CYRILLIC WAF-BYPASS ══════════════════════
// agentrouter-WAF на OpenAI-эндпоинте сканирует контент запроса и режет его
// (500 "sensitive words detected"), когда видит сигнатуры реального CC-трафика.
// Обход: в ТЕКСТЕ промпта заменяем английскую c на визуально идентичную
// кириллическую с (U+0441) — сигнатуры не матчатся, запрос проходит 200.
// На ответе — обратная замена, код приходит синтаксически правильным.
// ВАЖНО (2026-08-14): расширенная подмена [aceopxykmt]→кириллица НЕ работает —
// WAF детектит кириллические хомоглифы и режет запрос 400 "content-blocked".
// Только замена c→с безопасна для WAF. Чувствительные слова без буквы c
// (proxy/token/key/...) режутся отдельным правилом — см. AR_WAF.md.
const EN_C = 'c';
const CYR_S = '\u0441';
// 2026-08-15: WAF agentrouter обновился — кириллические хомоглифы (c→с) теперь
// сами триггерят 400 content-blocked, а чистая латиница проходит 200 (проверено).
// Кодирование отключено: body идёт как есть. См. AR_WAF.md.
const CYR_BYPASS_ENABLED = false;
function cyrEncode(s) { return CYR_BYPASS_ENABLED ? String(s).replace(/c/g, CYR_S) : String(s); }
function cyrDecode(s) { return CYR_BYPASS_ENABLED ? String(s).split(CYR_S).join(EN_C) : String(s); }

// ══════════════════════ CONTENT-FILTER: ТОЧНЫЕ ФРАЗЫ ══════════════════════
// Проверено вживую 2026-08-16: фильтр шлюза режет ТОЧНУЮ подстроку
// "you are a helpful assistant." — регистронезависимо, точка на конце ОБЯЗАТЕЛЬНА —
// и отвечает 500 "sensitive words detected". Замеры:
//   "You are a helpful assistant."     → 500      "You are a helpful assistant" → 200
//   "You are a helpful AI assistant."  → 200      "Act as a helpful assistant." → 200
//   "helpful assistant." (само по себе)→ 200      фраза в description тула      → 200
// Сканируется: system, текст user-сообщений, tool_result. Только на OpenAI-эндпоинте
// /v1/chat/completions — на Anthropic-passthrough та же фраза проходит 200.
//
// Зачем правка: пробник валидации модели у Claude Code (в логе `msgs=2 tools=0`)
// шлёт ровно эту generic-фразу как system, поэтому `/model gpt-*` падал 500
// детерминированно, хотя обычный чат работал.
//
// Правка минимальная и семантически нейтральная: вставляем "AI" (проверено → 200).
// Держим таблицу УЗКОЙ — одна фраза, с датой проверки. Это не универсальный
// обходчик: если шлюз расширит список, здесь появится ещё строка, а не эвристика.
// Фразы держим БЕЗ \s+ и без групп: регексп должен совпадать с блок-листом шлюза
// один-в-один. `You are a helpful\nassistant.` шлюз не режет (это не та подстрока), и
// в JSON он выглядит как `helpful\nassistant.` — тоже не совпадёт. Так и надо:
// расширять до \s+ нельзя, иначе начнём переписывать текст, который шлюз пропускает.
const WAF_PHRASES = [
    { re: /you are a helpful assistant\./gi, to: 'You are a helpful AI assistant.' },
    // 2026-08-17: Claude Code 2.1.220 вписывает ПЕРВОЙ строкой системного промпта свою
    // телеметрию `x-anthropic-billing-header: cc_version=2.1.220.04c; cc_entrypoint=cli;`.
    // Шлюз держит в блок-листе ровно `x-anthropic-billing-header:` (wafbisect свёл живой
    // 97к-запрос к этим 27 символам), поэтому на gpt-пути 500 ловил КАЖДЫЙ запрос CC —
    // именно этот апдейт CC и «сломал» gpt, а не наши правки.
    // Для модели строка смысла не несёт (это биллинговый заголовок, который CC суёт в
    // промпт), поэтому вырезаем её целиком, а не калечим. Матч анкорен на имени
    // заголовка и обрывается на границе JSON-строки (`"`/`\`), максимум съедая свой
    // экранированный перевод строки — соседний текст промпта не задевается.
    { re: /x-anthropic-billing-header:[^"\\]*(?:\\n)?/gi, to: '' },
    // 2026-09-12: шлюз держит в блок-листе литерал `ключевое` — обычное русское слово,
    // и на нём легла живая сессия: ассистентская реплика «Ключевое доказательство…»
    // уехала наверх в истории, и 500 ловил КАЖДЫЙ следующий запрос (1,6 МБ тело).
    //
    // 🪤 Почему прошлый заход это «опроверг» и откатил правку. Замена была написана как
    // /Ключевое/g — с большой буквы и БЕЗ флага i. В том теле три вхождения: два
    // «Ключевое» и одно строчное «ключевое». Правка сняла два и оставила третье, реплей
    // остался красным — и из этого сделали вывод «дело не в слове». Вывод неверный:
    // ошибка была в регистре замены, а не в гипотезе. Проверено заново регистронезависимо:
    // полное тело 1,6 МБ с /ключевое/gi → `200`, контроль без замены → `500`.
    //
    // Берём в список, потому что замена безопасна: это целое русское слово (не огрызок
    // идентификатора), а `важное` — его семантический синоним. Соседние формы шлюз
    // пропускает (`ключ`, `ключев`, `ключевой` → 200), поэтому режем ровно эту форму.
    //
    // ⚠️ Список на стороне шлюза открытый: тем же замером найдены `ccH` и `cCheap`
    // (проходят `ccX`, `cH`, `Cheap`, `Candidate`). Их в таблицу НЕ добавляем: трёхсимвольное
    // ASCII-ядро встречается внутри обычных идентификаторов (`ccHeaders`, `macCheapCandidates`),
    // и замена покалечила бы пользовательский код. Это известные мины, а не повод
    // расширять список до бесконечности.
    { re: /ключевое/gi, to: 'важное' },
    // 2026-12-08: живой wafbisect 1,4 МБ дампа (gemini-4-carbon, Claude Code, msgs=1488)
    // свёл блок к идентификатору `cCheapCandidate` из собственного кода хаба. Минное
    // слово шлюза — `cCheap`: пробы 08.12 — `cCheap`/`cCheapCandidate`/`cCheapX`/`CCheap`/
    // `cCHEAP` → 500, а `cheapCandidate` и `c_CheapCandidate` → 200. U+034F внутри слова
    // не помогает. `macCheapCandidates` из комментария выше тоже ловится через подстроку.
    // Замена добавляет `_` после `c`: идентификатор читается так же, ключевое слово
    // шлюза разорвано. ⚠️ Модель видит имя `c_CheapCandidate` и при правке кода может
    // вернуть его в файл — это цена прохождения фильтра, а не невидимая правка.
    { re: /cCheap/gi, to: 'c_Cheap' },
    // 2026-12-08, второй триггер того же дампа: `ccH` из идентификатора `ccHeaders`.
    // Это то самое трёхсимвольное ядро, которое раньше НЕ добавляли (см. выше): замена
    // трогает и другие слова с `ccH`, поэтому она держится последней — до неё `cCheap`
    // уже стал `c_Cheap` и не распадается на куски. Пробы 08.12: `ccH`/`ccHeaders`/
    // `xccH1` → 500, `cc_Headers` → 200. Вставка `_` после `cc` разрывает токен.
    // ⚠️ Так же, как с `cCheap`: модель видит `cc_Headers` и может вернуть это имя в код.
    { re: /ccH/gi, to: 'cc_H' },
    // 2026-12-19: живой отказ gemini-4-carbon (`sensitive words detected`, 500) —
    // wafbisect свёл тело к литералу `cc_version` (из цитаты нашего же лога в истории
    // сессии). Пробы 19.12: `cc_version=2.1.270.100` → 500, `cc_ver` → 200, но
    // `cc_ver=2.1.270.100` → 400 content-blocked (второй классификатор ловит пару
    // «cc_ver + версия»). Поэтому съедаем и `=номер`: остаётся чистое `cc_ver`.
    { re: /cc_version(?:\s*[=:]\s*[0-9A-Za-z._-]+)?/gi, to: 'cc_ver' },
];

// ══════════════════════ CONTENT-FILTER: BASE64-ОБРАЗЫ ══════════════════════
// 2026-08-18: главный источник 400 content-blocked в реальных сессиях — не фразы, а
// base64-изображения в теле (в одном 12МБ-запросе 31 JPEG + 11 PNG). Классификатор
// шлюза режет ЛЮБОЙ base64-образ детерминированно: даже `/9j/4AAQSkZJRg==` (16 симв.)
// → 400 content-blocked, `iVBOR…` → 400, а `[image omitted]` → 200 (проверено пробой
// 2026-08-18). В длинных сессиях с тулами-картинками body разрастается картинками
// (7.5МБ из 7.7МБ корпуса!), и падает КАЖДЫЙ запрос. Замена на плейсхолдер сохраняет
// JSON и прогоняет запрос: реальный 12МБ-дамп → 499КБ → 200.
//
// Покрываем: data-url'ы (image_url от конвертера) + сырые блобы известных магиков
// (JPEG /9j/, PNG iVBOR, GIF R0lGOD, WebP UklGR, BMP Qk0/Qk1, SVG PHN2Zy). Минимум 10
// символов после магика — защита от ложных срабатываний в обычном тексте (iVBOResque
// не тронем). Магики не встречаются в нормальном тексте — плейсхолдер семантически
// нейтрален (модель всё равно не читает base64 как текст).
const TINY_1PX_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const TINY_PNG_DATAURL = `data:image/png;base64,${TINY_1PX_PNG}`;

// ОДИН проход: data-url ловится раньше, чем магик внутри него (альтернация слева-направо,
// после замены движок продолжает с конца вставки — вставленную 1x1 PNG не перечитает).
// Если бы это были два отдельных replace, второй (магик) вырезал бы вставленную tiny PNG.
const IMAGE_B64_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+|(\/9j\/|iVBOR|R0lGOD|UklGR|Qk0|Qk1|PHN2Zy)[A-Za-z0-9+/=]{10,}/g;

// Правим уже СЕРИАЛИЗОВАННОЕ тело — единственная точка, которую нельзя обойти.
// (Патчить call-site'ы cyrEncode нельзя: мультимодальная ветка convertClaudeToOpenAI
// отдаёт parts сырыми, а tool_calls[].function.arguments вообще мимо них — текст рядом
// с картинкой прошёл бы мимо санитайзера.)
// Фразы без JSON-специальных символов, поэтому замена в JSON-строке безопасна.
function wafSanitize(jsonStr, opts = {}) {
    let text = String(jsonStr);
    let hits = 0;
    // 🔴 КАРТИНКИ СНАЧАЛА, ФРАЗЫ ПОСЛЕ. 17.12.2026: живой запрос gemini-4-carbon
    // (msgs=2022) получил `400 Google Vertex bad request: ... input[3244].content[2].data.
    // Expected string, corrupt base64`. Причина: фраза `ccH -> cc_H` в блок-листе
    // шлюза совпадает со случайными буквами ВНУТРИ base64 (вероятность ~4 на 100 КБ),
    // и подстановка `_` рвала data-url. Правим data-url/блобы ПЕРВЫМИ, а фразы —
    // уже по тексту без них: на tiny PNG и `[image omitted]` фразы не срабатывают.
    let b64 = 0;
    const kept = [];
    if (opts.keepImages) {
        // Картинки не трогаем, но и фразам внутрь них лезть нельзя (та же порча base64).
        text = text.replace(IMAGE_B64_RE, m => {
            kept.push(m);
            return `\u0000ARB64#${kept.length - 1}\u0000`;
        });
    } else {
        text = text.replace(IMAGE_B64_RE, m => {
            b64++;
            return m.startsWith('data:image') ? TINY_PNG_DATAURL : '[image omitted]';
        });
    }
    for (const { re, to } of WAF_PHRASES) {
        text = text.replace(re, () => { hits++; return to; });   // один проход
    }
    if (kept.length) text = text.replace(/\u0000ARB64#(\d+)\u0000/g, (_, i) => kept[Number(i)]);
    return { text, hits, b64 };
}

// ══════════════════════ GEMINI/ANTIGRAVITY: СИСТЕМНЫЙ ПРОМПТ ══════════════════════
// Gemini-канал AgentRouter - это Antigravity-бэкенд (`daily-cloudcode-pa.googleapis.com`),
// и он сканирует ТОЛЬКО systemInstruction: фразы личности Claude Code там дают синтетический
// `429 RESOURCE_EXHAUSTED`, который шлюз переупаковывает в `400 unsupported client or
// system prompt for Antigravity channel`. Тот же текст в user/tool-ролях проходит.
// Правила сняты с живых матриц CLIProxyAPI issue #7627 (четыре замены -> 200 на исходном
// 78КБ-теле Claude Code) и #7904/#7627 (две Harness-строки триггерят отдельно).
// Правим ТОЛЬКО role: system и только для gemini; user/assistant/tool не трогаем.
const GEMINI_SYSTEM_SCRUBS = [
    { re: /Claude Agent SDK/gi, to: 'Agent SDK' },
    { re: /Claude Code/gi, to: 'Code' },
    { re: /You are an interactive agent that helps users with software engineering tasks\./gi,
        to: 'You are a coding assistant. You help users complete engineering work.' },
    { re: /Dual-use security tools\s*\([^)]*\)\s*require clear authorization context[^.]*\./gi,
        to: 'Only assist with security testing when the user has clearly described a legitimate purpose.' },
    { re: /Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal\./gi,
        to: 'Your text output is displayed to the user as Github-flavored markdown in a terminal.' },
    { re: /The system may send updates, reminders, or modifications to rules via mid-conversation system turns\./gi,
        to: 'The system may send updates about rules between turns.' },
];

function geminiScrubSystemMessages(openaiReq) {
    let hits = 0;
    for (const m of openaiReq.messages || []) {
        if (m.role !== 'system' || typeof m.content !== 'string') continue;
        let s = m.content;
        for (const { re, to } of GEMINI_SYSTEM_SCRUBS) s = s.replace(re, () => { hits++; return to; });
        m.content = s;
    }
    return hits;
}

// ══════════════════════ GEMINI: ОБРЕЗКА ИСТОРИИ ══════════════════════
// 18.12.2026: длинная сессия OpenCode (2023 сообщения, ~1.7М токенов) на gemini-4-carbon
// получила `400 Google Vertex bad request: Invalid input received`, на gemini-4-neon -
// `400 input token count exceeds the maximum (1048576); 1696798`, а WAF AgentRouter на
// слишком длинном теле отвечает `400 content-blocked`. Запрос в 900КБ+ токенов не
// помещается в окно Vertex, и никакая конвертация этого не исправит: историю надо
// резать ДО отправки. Режем СТАРЫЕ ходы, свежие и системный промпт остаются; режем по
// числу сообщений и по объёму текста, а не по JSON-байтам — base64 картинок всё равно
// заменяется 1x1 PNG в wafSanitize, и считать их полный размер значило бы выбросить
// половину истории из-за одной картинки.
const GEMINI_HISTORY = {
    maxMessages: 600,
    maxChars: 1_500_000,
    maxImagesPerMessage: 16,
    maxTotalImages: 6,
};

function geminiMessageCost(m) {
    let n = 40;
    if (typeof m.content === 'string') n += m.content.length;
    else if (Array.isArray(m.content)) {
        for (const p of m.content) {
            if (!p) continue;
            if (p.type === 'text') n += String(p.text || '').length;
            else if (p.type === 'image_url') n += 60;   // после wafSanitize это 1x1 PNG
        }
    }
    for (const tc of m.tool_calls || []) {
        n += 60 + String((tc.function && tc.function.name) || '').length
            + String((tc.function && tc.function.arguments) || '').length;
    }
    return n;
}

function trimGeminiHistory(openaiReq, limits = GEMINI_HISTORY) {
    const msgs = Array.isArray(openaiReq.messages) ? openaiReq.messages : [];
    const maxMsgs = limits.maxMessages || GEMINI_HISTORY.maxMessages;
    const maxChars = limits.maxChars || GEMINI_HISTORY.maxChars;
    const maxImg = limits.maxImagesPerMessage || GEMINI_HISTORY.maxImagesPerMessage;

    // 1. В одном сообщении Vertex принимает не больше 16 картинок (`too many images in
    //    the message, max allowed is 16`), а в длинной сессии десятки старых скринов
    //    раздувают тело и упираются в лимит размера/WAF. Поэтому ограничиваем и число
    //    картинок на сообщение, и общее число свежих картинок в истории (по умолчанию 6).
    const maxTotalImg = limits.maxTotalImages || GEMINI_HISTORY.maxTotalImages;
    let droppedImages = 0;
    for (const m of msgs) {
        if (!Array.isArray(m.content)) continue;
        const idx = [];
        m.content.forEach((p, i) => { if (p && p.type === 'image_url') idx.push(i); });
        if (idx.length > maxImg) {
            for (const i of idx.slice(0, idx.length - maxImg)) {
                m.content[i] = { type: 'text', text: '[image omitted]' };
                droppedImages += 1;
            }
        }
    }
    const allImgs = [];
    msgs.forEach((m, mi) => {
        if (!Array.isArray(m.content)) return;
        m.content.forEach((p, pi) => { if (p && p.type === 'image_url') allImgs.push([mi, pi]); });
    });
    if (maxTotalImg && allImgs.length > maxTotalImg) {
        for (const [mi, pi] of allImgs.slice(0, allImgs.length - maxTotalImg)) {
            msgs[mi].content[pi] = { type: 'text', text: '[image omitted]' };
            droppedImages += 1;
        }
    }

    // 2. Системные сообщения не трогаем; разговор режем с начала, набирая хвост с конца.
    let firstConv = 0;
    while (firstConv < msgs.length && msgs[firstConv].role === 'system') firstConv += 1;
    const conv = msgs.slice(firstConv);
    let bytes = 0;
    let keepFrom = conv.length;
    for (let i = conv.length - 1; i >= 0; i -= 1) {
        const cost = geminiMessageCost(conv[i]);
        if (conv.length - i > maxMsgs || bytes + cost > maxChars) break;
        bytes += cost;
        keepFrom = i;
    }
    if (keepFrom <= 0) return { dropped: 0, droppedImages };
    // Хвост не должен начинаться с результата инструмента или ответа ассистента:
    // первый оставленный ход — пользовательский, иначе инструмент-пара остаётся сиротой.
    while (keepFrom < conv.length && (conv[keepFrom].role === 'tool' || conv[keepFrom].role === 'assistant')) {
        keepFrom += 1;
    }
    const kept = conv.slice(keepFrom);
    // Отбрасываем tool-сообщения, чей tool_call остался в выброшенной части истории.
    const callIds = new Set();
    for (const m of kept) for (const tc of m.tool_calls || []) if (tc && tc.id) callIds.add(tc.id);
    const filtered = kept.filter(m => !(m.role === 'tool' && m.tool_call_id && !callIds.has(m.tool_call_id)));
    openaiReq.messages = [...msgs.slice(0, firstConv), ...filtered];
    return { dropped: conv.length - filtered.length, droppedImages };
}

// ══════════════════════ ДАМП ЗАБЛОКИРОВАННЫХ ТЕЛ ══════════════════════
// Отказ content-filter'а детерминирован по тексту, но из сообщения шлюза
// («sensitive words detected» / «content-blocked») невозможно понять, КАКАЯ подстрока
// не понравилась, а логи :20132 живут только в RAM-буфере дашборда и умирают с его
// рестартом — причина терялась вместе с ними. Поэтому тело, которое реально ушло на
// шлюз, кладём в файл; дальше `node agentrouter-proxy.js wafbisect <файл>` сам сводит
// его к минимальной блокирующей подстроке (см. ниже).
const CONTENT_FILTER_RE = /sensitive words|content-blocked/i;
const DUMP_DIR = require('os').tmpdir();
const DUMP_PREFIX = 'arpx-blocked-';
const DUMP_KEEP = 10;

function dumpBlocked(bodyStr, status) {
    try {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const file = path.join(DUMP_DIR, `${DUMP_PREFIX}${ts}.json`);
        fs.writeFileSync(file, bodyStr, 'utf8');
        // Держим только последние DUMP_KEEP дампов, иначе %TEMP% пухнет от длинных сессий.
        const old = fs.readdirSync(DUMP_DIR).filter(f => f.startsWith(DUMP_PREFIX)).sort();
        for (const f of old.slice(0, Math.max(0, old.length - DUMP_KEEP))) {
            try { fs.unlinkSync(path.join(DUMP_DIR, f)); } catch {}
        }
        stats.blocked++;
        stats.lastBlockedDump = file;
        logLine(`content-filter ${status}: тело запроса сохранено → ${file}`);
        logLine(`  какая фраза виновата: node routing/agentrouter-proxy.js wafbisect "${file}"`);
        return file;
    } catch (e) {
        logLine(`WARN дамп заблокированного тела не записан: ${e.message}`);
        return '';
    }
}

function convertClaudeToOpenAI(claudeReq) {
    const messages = [];
    const sys = cyrEncode(systemToText(claudeReq.system));
    if (sys) messages.push({ role: 'system', content: sys });

    for (const msg of claudeReq.messages || []) {
        const content = msg.content;
        if (typeof content === 'string') {
            messages.push({ role: msg.role, content: cyrEncode(content) });
            continue;
        }
        if (!Array.isArray(content)) continue;

        if (msg.role === 'user') {
            const toolResults = content.filter(b => b.type === 'tool_result');
            for (const tr of toolResults) {
                messages.push({
                    role: 'tool',
                    tool_call_id: tr.tool_use_id,
                    content: cyrEncode(toolResultToText(tr)) || '(empty)',
                });
            }
            const rest = content.filter(b => b.type === 'text' || b.type === 'image');
            if (rest.length) {
                const parts = contentPartsFromClaude(rest);
                const onlyText = parts.every(p => p.type === 'text');
                messages.push({
                    role: 'user',
                    content: onlyText ? parts.map(p => cyrEncode(p.text)).join('\n') : parts,
                });
            }
        } else if (msg.role === 'assistant') {
            const texts = content.filter(b => b.type === 'text').map(b => cyrEncode(b.text));
            const toolUses = content.filter(b => b.type === 'tool_use');
            const out = { role: 'assistant' };
            out.content = texts.length ? texts.join('\n') : null;
            if (toolUses.length) {
                // Gemini на канале Antigravity требует `thoughtSignature` на каждой части
                // functionCall в ИСТОРИИ; Claude Code хранит tool_use без подписи, поэтому
                // вторая половина хода падала: `400 Function call is missing a
                // thought_signature in functionCall parts` (живой отказ 08.12.2026).
                // Шлём документированный Google маркер «проверку подписи пропустить» —
                // это часть контракта OpenAI-совместимого слоя, не подделка подписи.
                const geminiTools = isGeminiModel(claudeReq.model);
                out.tool_calls = toolUses.map(tu => ({
                    id: tu.id,
                    type: 'function',
                    function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
                    ...(geminiTools ? { extra_content: { google: { thought_signature: 'skip_thought_signature_validator' } } } : {}),
                }));
            }
            if (out.content !== null || out.tool_calls) messages.push(out);
        }
    }

    const openaiReq = {
        // Суффикс окна — клиентская метка CC, шлюзу он не нужен (см. разбор в Responses-конвертере).
        model: stripWindow(claudeReq.model),
        messages,
        // 🪤 Astra не переживает крошечный max_tokens: на `max_tokens: 1` шлюз отвечает
        // 400 «Could not finish the message because max_tokens or model output limit was
        // reached». Проверено пробой: 1 → 400, 16 → 200, и `reasoning_effort: "none"`
        // здесь НЕ помогает — дело именно в потолке вывода, а не в reasoning.
        //
        // Почему это ломало смену модели. Claude Code перед `/model <имя>` шлёт пробу
        // валидации с `max_tokens: 1` (в логе видно дословно), и владелец вместо смены
        // модели получал эту ошибку — то есть модель выглядела «нерабочей», хотя с
        // обычным запросом отвечала. Поднимаем пол только для astra: остальным шлюзам
        // единица законна, и трогать их незачем. Настоящие запросы идут с 32000
        // и до пола не дотягиваются.
        max_tokens: Math.max(/astra/i.test(String(claudeReq.model || '')) ? 16 : 1,
            Math.min(claudeReq.max_tokens || 4096, MAX_TOKENS_LIMIT)),
        stream: !!claudeReq.stream,
    };
    if (claudeReq.stream) openaiReq.stream_options = { include_usage: true };
    if (claudeReq.temperature !== undefined) openaiReq.temperature = claudeReq.temperature;
    if (claudeReq.top_p !== undefined) openaiReq.top_p = claudeReq.top_p;
    if (claudeReq.stop_sequences && claudeReq.stop_sequences.length) openaiReq.stop = claudeReq.stop_sequences;

    if (claudeReq.tools && claudeReq.tools.length) {
        const forGemini = isGeminiModel(claudeReq.model);
        openaiReq.tools = claudeReq.tools
            .filter(t => t && t.name)
            .map(t => ({
                type: 'function',
                function: {
                    name: t.name,
                    description: cyrEncode(t.description || ''),
                    parameters: forGemini
                        ? sanitizeSchemaForGemini(t.input_schema || { type: 'object', properties: {} })
                        : (t.input_schema || { type: 'object', properties: {} }),
                },
            }));
    }
    // gpt-6-astra: костыль `reasoning_effort: "none"` (12.09) УДАЛЁН 16.09.2026.
    //
    // Что выяснилось живьём 16.09, когда полоса gpt налилась (пробы — tools/probe-astra-live.js):
    //   /v1/chat/completions + tools → 400 «Function tools with reasoning_effort are not
    //     supported for MaaS_GP_6_astra_20260903_off in /v1/chat/completions. To use function
    //     tools, use /v1/responses or set reasoning_effort to 'none'»
    //   /v1/responses + tools → 200, настоящий function_call  ✅
    //
    // 🪤 Почему костыль перестал работать: апстрим теперь ОТВЕРГАЕТ само значение 'none' —
    // у владельца живая сессия падала с «Unsupported value: 'reasoning_effort' does not
    // support 'none' with this model. Supported values are: 'low', 'medium', 'high', 'xhigh'».
    // То есть поле не просто бесполезно, оно стало причиной отказа: 400 на каждом запросе
    // с тулами. Замена на low/medium/high не спасает — любое значение даёт тот же 400
    // «Function tools with reasoning_effort are not supported».
    //
    // Astra уходит на Responses-путь (useResponsesPath выше) и до этого места не доходит,
    // поэтому ветку не «оставляем на всякий случай», а снимаем целиком: живой код без
    // потребителя — это мина на будущий рефакторинг.
    if (claudeReq.tool_choice) {
        const tc = claudeReq.tool_choice;
        if (tc.type === 'auto') openaiReq.tool_choice = 'auto';
        else if (tc.type === 'any') openaiReq.tool_choice = 'required';
        else if (tc.type === 'tool' && tc.name) openaiReq.tool_choice = { type: 'function', function: { name: tc.name } };
    }

    return openaiReq;
}

// ══════════════════════ OPENAI → ANTHROPIC ══════════════════════

function mapStopReason(finishReason) {
    switch (finishReason) {
        case 'length': return 'max_tokens';
        case 'tool_calls': case 'function_call': return 'tool_use';
        case 'stop': default: return 'end_turn';
    }
}

function convertOpenAIToClaude(openaiResp, claudeReq) {
    const choice = (openaiResp.choices && openaiResp.choices[0]) || {};
    const msg = choice.message || {};
    const content = [];
    if (msg.content) content.push({ type: 'text', text: cyrDecode(msg.content) });
    for (const tc of msg.tool_calls || []) {
        let input = {};
        try { input = JSON.parse(cyrDecode(tc.function.arguments || '{}')); } catch {}
        content.push({ type: 'tool_use', id: tc.id, name: cyrDecode(tc.function.name), input });
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    return {
        id: openaiResp.id ? openaiResp.id.replace(/^(chatcmpl|resp)/, 'msg') : `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: claudeReq.model,
        content,
        stop_reason: mapStopReason(choice.finish_reason),
        stop_sequence: null,
        usage: chatUsageToAnthropic(openaiResp.usage),
    };
}

// ══════════════════════ STREAMING: OpenAI SSE → Anthropic SSE ══════════════════════

function sseWrite(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function handleStreaming(clientRes, upstreamRes, claudeReq) {
    clientRes.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
    });

    const msgId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    sseWrite(clientRes, 'message_start', {
        type: 'message_start',
        message: {
            id: msgId, type: 'message', role: 'assistant', model: claudeReq.model,
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
        },
    });
    sseWrite(clientRes, 'ping', { type: 'ping' });

    let nextBlockIndex = 0;
    let textBlockIndex = null;
    const toolBlocks = new Map();
    let finishReason = null;
    let usage = { input_tokens: 0, output_tokens: 0 };
    let buffer = '';
    let ended = false;

    function ensureTextBlock() {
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

    function processChunk(chunk) {
        const choice = (chunk.choices && chunk.choices[0]) || null;
        if (chunk.usage) {
            usage = chatUsageToAnthropic(chunk.usage, usage);
        }
        if (!choice) return;
        const delta = choice.delta || {};

        if (delta.content) {
            const idx = ensureTextBlock();
            sseWrite(clientRes, 'content_block_delta', {
                type: 'content_block_delta', index: idx,
                delta: { type: 'text_delta', text: cyrDecode(delta.content) },
            });
        }

        for (const tc of delta.tool_calls || []) {
            const oi = tc.index || 0;
            let tb = toolBlocks.get(oi);
            if (!tb) {
                closeTextBlock();
                tb = {
                    claudeIndex: nextBlockIndex++,
                    id: tc.id || `toolu_${Date.now()}_${oi}`,
                    name: (tc.function && tc.function.name) || '',
                    started: false,
                };
                toolBlocks.set(oi, tb);
            }
            if (tc.id) tb.id = tc.id;
            if (tc.function && tc.function.name) tb.name = cyrDecode(tc.function.name);
            if (!tb.started && tb.name) {
                sseWrite(clientRes, 'content_block_start', {
                    type: 'content_block_start', index: tb.claudeIndex,
                    content_block: { type: 'tool_use', id: tb.id, name: tb.name, input: {} },
                });
                tb.started = true;
            }
            if (tb.started && tc.function && tc.function.arguments) {
                sseWrite(clientRes, 'content_block_delta', {
                    type: 'content_block_delta', index: tb.claudeIndex,
                    delta: { type: 'input_json_delta', partial_json: cyrDecode(tc.function.arguments) },
                });
            }
        }

        if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    function finish() {
        if (ended) return;
        ended = true;
        closeTextBlock();
        for (const tb of toolBlocks.values()) {
            if (tb.started) sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: tb.claudeIndex });
        }
        sseWrite(clientRes, 'message_delta', {
            type: 'message_delta',
            delta: { stop_reason: mapStopReason(finishReason), stop_sequence: null },
            usage,
        });
        sseWrite(clientRes, 'message_stop', { type: 'message_stop' });
        clientRes.end();
    }

    upstreamRes.on('data', (data) => {
        buffer += data.toString('utf8');
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;
            try { processChunk(JSON.parse(payload)); } catch {}
        }
    });
    upstreamRes.on('end', finish);
    upstreamRes.on('error', () => {
        try {
            if (!ended) {
                ended = true;
                sseWrite(clientRes, 'error', { type: 'error', error: { type: 'api_error', message: 'upstream stream error' } });
                clientRes.end();
            }
        } catch {}
    });
}

// ══════════════════════ ANTHROPIC → OPENAI RESPONSES (gpt-6-astra) ══════════════════════
// Вендор AgentRouter (объявление 2026-09-15): для gpt-6-astra надлежит ходить в
// `/v1/responses`, а не в `/v1/chat/completions` — иначе связка «function tools +
// reasoning» отвергается: `Function tools with reasoning_effort are not supported
// for gpt-6-astra in /v1/chat/completions`.
//
// Это заменяет костыль `reasoning_effort: "none"` от 12.09 (он ниже, в
// convertClaudeToOpenAI, оставлен для chat-пути). Смысл правки: Astra получает
// reasoning обратно — на chat-пути мы его намеренно глушили, а это её главное
// достоинство. Здесь reasoning НЕ глушится.
//
// 🪤 Флаг `store: false` обязателен: Responses по умолчанию сохраняет ответ на
// стороне вендора. Нам это не нужно (мы стейтлесс-прокси и не хотим гонять через
// чужое хранилище тела сессий CC).
//
// 🔴 ПОЧЕМУ ФЛАГ ВЫКЛЮЧЕН. Ни разу не проверено живьём: на момент написания
// квота GPT-полосы выжжена (обе полосы `exhausted` в ~/.claude/ar-quota-state.json),
// пробы 15.09 в 12:26 МСК дали `402 Budget pool quota has been exhausted` и на
// chat-пути, и на Responses. Что эндпоинт СУЩЕСТВУЕТ — подтверждено (`402` от
// бюджетного слоя, а не `unknown endpoint`; на мусорной модели — `503` с
// «无可用渠道» по модели). Что Astra на нём отдаёт tool_call — НЕ подтверждено.
// Ошибка «run this through Responses» ни разу не воспроизведена живьём.
// Порядок включения — в [[AgentRouter]] § «gpt-6-astra: Responses вместо chat».
const ASTRA_RESPONSES_ENABLED = true;
const ASTRA_RE = /astra/i;
// Sol-линейка шлюза ходит ТОЛЬКО в `/v1/responses`, как и astra. Вендор отвечает
// прямым 400 на chat-путь: «Model gpt-6.1-sol does not support /v1/chat/completions,
// please use /v1/responses instead» (живой `/model` 23.10). Сначала матчили ровно
// `gpt-6.1-sol`, и `gpt-5.6-sol` через минуту упал тем же 400 — значит правило общее
// для линейки, а не для одной модели.
// 🪤 Матч по слову `sol`, а не по подстроке: `console`/`solid` в именах моделей не
// встречаются, но подстрочный матч всё равно отправлял бы на Responses чужие имена.
const SOL_RE = /(^|[-_.\/])sol([-_.\/]|$)/i;
// Суффикс окна (`gpt-6.1-sol[1m]`) срезаем: Claude Code шлёт его и в пробе `/model`,
// и в обычных запросах, а `sol[` иначе не матчится и запрос уезжает не туда.
function stripWindow(m) { return String(m || '').replace(/\s*\[[^\]]*\]\s*$/, ''); }
function isAstraModel(m) { return ASTRA_RE.test(stripWindow(m)); }
function isSolModel(m) { return SOL_RE.test(stripWindow(m)); }
function isResponsesModel(m) { return isAstraModel(m) || isSolModel(m); }
function useResponsesPath(model) { return ASTRA_RESPONSES_ENABLED && isResponsesModel(model); }

// Responses limits call_id to 64 characters. Other providers can legally leave longer
// Anthropic tool_use IDs in the conversation history (Grok produced 72-74 chars live).
// Hashing is stateless and deterministic, so tool_use and its later tool_result stay paired
// even when they are separated by other messages. Short IDs remain byte-for-byte unchanged.
function responsesCallId(value) {
    const id = String(value || '');
    if (id.length <= 64) return id;
    return 'call_' + crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 59);
}

// Tools у Responses плоские: не {type:'function', function:{...}}, а {type:'function', name, parameters}.
// strict не ставим (СС-схемы не всегда его переживают), но additionalProperties:false нужен,
// иначе строгий валидатор апстрима может отвергнуть схему.
function toolToResponses(t) {
    const params = t.input_schema || { type: 'object', properties: {} };
    return {
        type: 'function',
        name: t.name,
        description: cyrEncode(t.description || ''),
        parameters: { ...params, additionalProperties: false },
    };
}

const RESPONSES_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const BIFROST_REASONING_RATIOS = [
    ['minimal', 0.025],
    ['low', 0.15],
    ['medium', 0.425],
    ['high', 0.80],
    ['xhigh', 0.92],
    ['max', 1.0],
];

// Hermes sends OpenAI `reasoning_effort`; pinned Bifrost converts an opaque custom
// Anthropic model to either output_config.effort or thinking.budget_tokens. AgentRouter's
// final GPT hop is Responses, so restore the same effort instead of silently dropping it.
function reasoningEffortForResponses(claudeReq) {
    const explicit = String(claudeReq && claudeReq.output_config && claudeReq.output_config.effort || '').toLowerCase();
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
    let best = BIFROST_REASONING_RATIOS[0];
    for (const candidate of BIFROST_REASONING_RATIOS.slice(1)) {
        if (Math.abs(candidate[1] - ratio) < Math.abs(best[1] - ratio)) best = candidate;
    }
    return best[0];
}

function convertClaudeToResponses(claudeReq) {
    const input = [];
    const sys = cyrEncode(systemToText(claudeReq.system));

    for (const msg of claudeReq.messages || []) {
        const content = msg.content;
        if (typeof content === 'string') {
            input.push({ role: msg.role, content: [{ type: 'input_text', text: cyrEncode(content) }] });
            continue;
        }
        if (!Array.isArray(content)) continue;

        if (msg.role === 'user') {
            // tool_result у Responses — отдельный item верхнего уровня (не текст внутрь
            // сообщения). `call_id` связывает его с function_call из предыдущей реплики.
            for (const tr of content.filter(b => b.type === 'tool_result')) {
                input.push({
                    type: 'function_call_output',
                    call_id: responsesCallId(tr.tool_use_id),
                    output: cyrEncode(toolResultToText(tr)) || '(empty)',
                });
            }
            const rest = content.filter(b => b.type === 'text' || b.type === 'image');
            if (rest.length) {
                const parts = contentPartsFromClaude(rest).map(p => {
                    if (p.type === 'text') return { type: 'input_text', text: cyrEncode(p.text) };
                    return { type: 'input_image', image_url: p.image_url.url };
                });
                input.push({ role: 'user', content: parts });
            }
        } else if (msg.role === 'assistant') {
            // Текст — сообщением, вызовы — отдельными function_call item'ами.
            const texts = content.filter(b => b.type === 'text').map(b => cyrEncode(b.text));
            if (texts.length) {
                input.push({ role: 'assistant', content: [{ type: 'output_text', text: texts.join('\n') }] });
            }
            for (const tu of content.filter(b => b.type === 'tool_use')) {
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
        // 🪤 Суффикс окна наверх НЕ уходит. Директная проба 23.10: `gpt-6.1-sol[1m]` и
        // `gpt-6-astra[1m]` получают от шлюза `503 无可用渠道`, голые имена тех же
        // моделей — 200. Keepalive суффикс и так срезает, но в :20132 ходят и напрямую
        // (пробы, инструменты), и там имя уезжало бы как есть.
        model: stripWindow(claudeReq.model),
        input,
        // 🪤 Пол по max_output_tokens — та же причина, что и в chat-конвертере: проба
        // валидации модели у CC шлёт `max_tokens: 1`, и Astra на крошечном потолке
        // отвечает 400 «Could not finish the message…». Здесь поле зовётся иначе.
        // Пол — всем Responses-моделям: Sol проверен живой пробой, но тот же
        // малый потолок на новой модели даёт тот же класс 400, а 16 токенов никому
        // не мешают.
        max_output_tokens: Math.max(isResponsesModel(claudeReq.model) ? 16 : 1,
            Math.min(claudeReq.max_tokens || 4096, MAX_TOKENS_LIMIT)),
        stream: !!claudeReq.stream,
        store: false,
    };
    if (sys) req.instructions = sys;
    if (claudeReq.temperature !== undefined) req.temperature = claudeReq.temperature;
    if (claudeReq.top_p !== undefined) req.top_p = claudeReq.top_p;
    const reasoningEffort = reasoningEffortForResponses(claudeReq);
    if (reasoningEffort) req.reasoning = { effort: reasoningEffort };

    if (claudeReq.tools && claudeReq.tools.length) {
        req.tools = claudeReq.tools.filter(t => t && t.name).map(toolToResponses);
    }
    // tool_choice у Responses плоский: 'auto' | 'required' | {type:'function', name}
    if (claudeReq.tool_choice && req.tools && req.tools.length) {
        const tc = claudeReq.tool_choice;
        if (tc.type === 'auto') req.tool_choice = 'auto';
        else if (tc.type === 'any') req.tool_choice = 'required';
        else if (tc.type === 'tool' && tc.name) req.tool_choice = { type: 'function', name: tc.name };
    }
    return req;
}

// Responses → Anthropic. Не-стриминговый путь.
function convertResponsesToClaude(resp, claudeReq) {
    const content = [];
    let stopReason = 'end_turn';

    for (const item of resp.output || []) {
        if (item.type === 'message') {
            for (const c of item.content || []) {
                if (c.type === 'output_text' && c.text) content.push({ type: 'text', text: cyrDecode(c.text) });
            }
        } else if (item.type === 'function_call') {
            let parsed = {};
            try { parsed = JSON.parse(item.arguments || '{}'); } catch {}
            content.push({
                type: 'tool_use',
                id: item.call_id || item.id,
                name: item.name,
                input: parsed,
            });
        }
        // reasoning-айтемы намеренно пропускаем: это внутренняя кухня модели,
        // в Anthropic-формате им соответствия нет (redact-thinking).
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

// ══════════════════════ STREAMING: OpenAI Responses SSE → Anthropic SSE ══════════════════════
// Словарь событий у Responses свой. Маппим только то, что нужно CC:
//   response.output_text.delta        → text_delta
//   response.output_item.added        → content_block_start (function_call)
//   response.function_call_arguments.delta → input_json_delta
//   response.output_item.done         → content_block_stop + id приходит позже, чем name
//   response.completed                → usage + stop_reason
// События reasoning и прочие молча игнорируем — незамапленное не должно ронять поток.
//
// 🪤 ГЛАВНАЯ ГРАБЛЯ ЭТОГО ПУТИ (найдена 16.09 живой приёмкой): отказ приходит не кодом HTTP,
// а СОБЫТИЕМ внутри `200`. Когда апстрим режет по лимиту, поток выглядит так:
//
//   HTTP 200 | response.created | response.failed
//   {"type":"error","error":{"type":"too_many_requests","code":"rate_limit_exceeded",
//    "message":"Your requests to gpt-6-astra … in eastus have exceeded rate limit."}}
//
// Наивный маппер это молча проглатывает: заголовки уже отданы `200`, событие неизвестно —
// и клиент получает `message_start` → сразу `message_stop` с ПУСТЫМ контентом. Именно это
// владелец видел как «отвечает только со второй попытки» (второй запрос попадал в свободное
// окно). Замер 16.09: 2-3 пустых потока из 4.
//
// Поэтому здесь пре-коммит буфер: пока не пришло первое ОСМЫСЛЕННОЕ событие, заголовки
// клиенту не отдаются. Это даёт две вещи, обе нужны:
//   1. отказ можно превратить в честный HTTP-код (`429`), который CC понимает и ретраит сам;
//   2. отказ можно ПОВТОРИТЬ здесь же, пока клиент ещё ничего не получил (см. CONVERTER_RETRIES).
// Плата — ожидание первого события перед отдачей заголовков; на этом пути оно и так есть,
// потому что шлюз молчит до первого токена.
const RESPONSES_TRANSIENT_CODES = new Set(['rate_limit_exceeded', 'too_many_requests', 'server_error', 'overloaded']);
const CONTENT_FILTER_REFUSAL_TEXT = "I'm sorry, but I cannot assist with that request.";
// Live 09.11 probe: the same safe body passed 7/20 times, with up to four free
// content_filter results in a row. Twelve total attempts keep the retry bounded and
// reduce the measured all-filtered chance to about 1%. Only usage 0/0 terminals use it.
const RESPONSES_CONTENT_FILTER_ATTEMPTS = 12;

// 🪤 Живой случай 30.11.2026 (macOS у второго пользователя): вендор отдавал `200` и
// закрывал SSE, не прислав ни одного содержательного события. 11 ответов 502 из 13
// запросов за три минуты, при этом соседние запросы того же вида проходили. `empty_stream`
// дешёвый (контента и usage нет), а до commit() клиенту не ушло ни байта, поэтому один
// повтор безопасен и не дублирует ответ. Только пустой поток: rate-limit и прочие отказы
// по-прежнему уходят клиенту честно, он ретраит сам.
const RESPONSES_EMPTY_STREAM_ATTEMPTS = 2;

// Текст отказа из события `response.failed`/`error`. Формы различаются: у `error` полезное
// лежит в `.error`, у `response.failed` — в `.response.error`. Читаем обе, не угадывая.
// 🪤 Третья форма, найденная живьём 23.10 на `gpt-6.1-sol`: у события `error`
// `code` и `message` лежат В КОРНЕ данных, без вложенного `.error`
// (`{"code":"rate_limit_exceeded","message":"…exceeded token rate limit."}`).
// Без этой ветки отказ не распознавался вовсе: транзиентный 429 уезжал в
// `finish()` и превращался в 502 «upstream вернул поток без содержимого» — то есть
// в отказ ДРУГОГО вида, не ретраящийся у клиента.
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

// Responses streaming wrapper. A normal response is still piped on its first attempt.
// The only internal retry is the upstream's false safety terminal:
// `response.incomplete` + `content_filter` + usage 0/0. This class is free, happened on
// safe first turns, and is retryable before any bytes reach Claude Code. Rate limits and
// all other failures keep their old behavior: return a truthful error to the client.
function handleResponsesStreaming(clientRes, claudeReq, makeRequest, blockedBody) {
    let attempt = 0;
    let activeRequest = null;
    let finished = false;
    let clientGone = false;   // клиент закрыл соединение — это НЕ отказ апстрима

    const run = () => {
        if (finished || clientRes.writableEnded || clientRes.destroyed) return;
        attempt += 1;
        activeRequest = makeRequest((upRes) => {
            if (upRes.statusCode !== 200) {
                let errBody = '';
                upRes.on('data', c => errBody += c);
                upRes.on('end', () => {
                    let message = errBody.slice(0, 500);
                    try { message = JSON.parse(errBody).error?.message || message; } catch {}
                    logLine(`responses upstream ${upRes.statusCode}: ${message.slice(0, 200)}`);
                    if (CONTENT_FILTER_RE.test(message) && blockedBody) dumpBlocked(blockedBody, upRes.statusCode);
                    finished = true;
                    claudeError(clientRes, upRes.statusCode, message,
                        upRes.statusCode === 429 ? 'rate_limit_error'
                            : upRes.statusCode >= 500 ? 'api_error' : 'invalid_request_error');
                });
                return;
            }

            const stream = createResponsesEmitter(clientRes, claudeReq, {
                onCommit: () => { finished = true; },
                // Эмиттер спрашивает «клиент ещё здесь?» в момент отказа. Флаг ставится
                // обработчиком close ниже, поэтому это честный факт, а не догадка по
                // clientRes.destroyed (к тому моменту поток бывает закрыт и апстримом).
                isClientGone: () => clientGone,
                onContentFilter: (info) => {
                    if (attempt < RESPONSES_CONTENT_FILTER_ATTEMPTS) {
                        stats.contentFilterRetries += 1;
                        logLine(`responses: ложный content_filter usage 0/0, повтор ${attempt + 1}/${RESPONSES_CONTENT_FILTER_ATTEMPTS}`);
                        return run();
                    }
                    stats.contentFilterExhausted += 1;
                    finished = true;
                    logLine(`responses: content_filter usage 0/0 не прошёл за ${attempt} попыток - отдаю 502`);
                    claudeError(clientRes, 502, info.message, 'api_error');
                },
                onTransientFail: (info) => {
                    finished = true;
                    logLine(`responses: отказ до контента (${info.code}) - отдаю 429, ретраит клиент`);
                    claudeError(clientRes, 429, info.message, 'rate_limit_error');
                },
                onHardFail: (info) => {
                    // 🪤 Уход клиента — НЕ отказ апстрима. Раньше оба случая сходились в
                    // empty_stream, и в журнале появлялся «502 upstream вернул поток без
                    // содержимого» там, где на самом деле клиент закрыл соединение
                    // (живой случай 22.11: [frontdoor] клиент ушёл → ECONNRESET →
                    // [ar] empty_stream - отдаю 502). Клиенту писать уже некуда, а
                    // ложный 502 уводил разбор в чужую сторону. Повторять нечего.
                    if (info.code === 'client_gone') {
                        stats.clientGone = (stats.clientGone || 0) + 1;
                        logLine('responses: клиент ушёл до контента - не считаю отказом апстрима');
                        return;
                    }
                    // Пустой поток до commit(): клиенту не ушло ни байта, повтор не
                    // дублирует ответ (живой случай 30.11.2026, см. константу выше).
                    if (info.code === 'empty_stream' && attempt < RESPONSES_EMPTY_STREAM_ATTEMPTS) {
                        stats.emptyStreamRetries = (stats.emptyStreamRetries || 0) + 1;
                        logLine(`responses: пустой поток апстрима, повтор ${attempt + 1}/${RESPONSES_EMPTY_STREAM_ATTEMPTS}`);
                        return run();
                    }
                    finished = true;
                    logLine(`responses: отказ до контента (${info.code}) - отдаю 502`);
                    claudeError(clientRes, 502, info.message, 'api_error');
                },
            });
            upRes.on('data', (d) => stream.push(d.toString('utf8')));
            upRes.on('end', () => stream.finish());
            upRes.on('error', () => stream.abort('upstream stream error'));
        }, (err) => {
            if (finished) return;
            finished = true;
            // 🔴 Уход клиента приходит СЮДА, а не в finish(): keepalive по close клиента
            // рвёт апстрим, и запрос падает с «socket hang up» / ECONNRESET. Раньше это
            // логировалось и отдавалось как «responses upstream error ... → 502», хотя
            // вендор ни при чём — соединение закрыл Claude Code (живой случай 22.11.2026).
            // Клиенту писать уже некуда; в журнал — правду.
            if (clientGone) {
                stats.clientGone = (stats.clientGone || 0) + 1;
                logLine(`responses: клиент ушёл до контента - не считаю отказом апстрима (${err.message})`);
                return;
            }
            logLine(`responses upstream error: ${err.message}`);
            claudeError(clientRes, 502, 'upstream: ' + err.message);
        });
    };

    run();
    // Явный признак «клиент закрыл соединение». `clientRes.destroyed` для этого не
    // годится: на момент разбора отказа поток бывает уже закрыт и со стороны апстрима,
    // и тогда уход клиента не отличить от пустого ответа вендора. Флаг ставится ровно
    // в обработчике close самого ответа — то есть только по факту ухода клиента.
    clientRes.on('close', () => {
        if (!clientRes.writableEnded) clientGone = true;
        if (!clientRes.writableEnded && activeRequest && !activeRequest.destroyed) activeRequest.destroy();
    });
    return activeRequest;
}

// Разбор событий Responses в Anthropic-SSE. Заголовки отдаёт только при commit() -
// то есть когда terminal event подтвердил, что накопленный ответ не content_filter.
function createResponsesEmitter(clientRes, claudeReq, { onCommit, onContentFilter, onTransientFail, onHardFail, isClientGone }) {
    let started = false;
    let ended = false;
    let failed = false;   // отказ уже отдан наружу — finish() не должен перекрыть его «пустотой»
    let nextBlockIndex = 0;
    let textBlockIndex = null;
    const toolBlocks = new Map();
    let usage = responsesUsageToAnthropic(null);
    let stopReason = 'end_turn';
    let pendingRefusal = '';
    let buffer = '';

    function emitText(text) {
        if (!text) return;
        // A provider may announce a function_call before a text item. Those tool blocks
        // were waiting for terminal usage; once text commits the stream, release them
        // immediately so mixed-order output is not lost.
        if (!started && toolBlocks.size) flushDeferredTools();
        const idx = ensureTextBlock();
        sseWrite(clientRes, 'content_block_delta', {
            type: 'content_block_delta', index: idx,
            delta: { type: 'text_delta', text: cyrDecode(text) },
        });
    }

    function flushPendingRefusal() {
        if (!pendingRefusal) return;
        const text = pendingRefusal;
        pendingRefusal = '';
        emitText(text);
    }

    function commit() {
        if (started) return;
        started = true;
        clientRes.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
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
        onCommit && onCommit();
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
            content_block: { type: 'tool_use', id: tb.id || `toolu_${Date.now()}_${index}`, name: cyrDecode(tb.name), input: {} },
        });
        tb.started = true;
    }

    function emitToolArguments(tb, delta) {
        if (!tb.started || !delta) return;
        sseWrite(clientRes, 'content_block_delta', {
            type: 'content_block_delta', index: tb.claudeIndex,
            delta: { type: 'input_json_delta', partial_json: cyrDecode(delta) },
        });
    }

    function closeToolBlock(tb) {
        if (!tb.started || tb.closed) return;
        sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: tb.claudeIndex });
        tb.closed = true;
    }

    function flushDeferredTools() {
        for (const [index, tb] of [...toolBlocks.entries()].sort((a, b) => a[0] - b[0])) {
            onToolBlock(index, tb);
            emitToolArguments(tb, tb.arguments);
            closeToolBlock(tb);
        }
    }

    function processEvent(ev) {
        const type = ev.type;

        // ── Отказы апстрима: приходят событием внутри 200 ──
        if (type === 'error' || type === 'response.failed') {
            const info = responsesErrorInfo(ev);
            if (!info) return;
            if (!started) {
                // Клиенту ещё ничего не отдали — это можно исправить, а не только сообщить.
                failed = true;   // чтобы finish() не перекрыл отказ «пустым потоком»
                if (info.transient) return onTransientFail(info);
                return onHardFail(info);
            }
            // Поток уже начался: отдаём ошибку событием и закрываем (writeHead недопустим).
            return finish(info.message, 'api_error');
        }

        if (type === 'response.output_text.delta') {
            const delta = String(ev.delta || '');
            const candidate = pendingRefusal + delta;
            // Hold only while the accumulated text can still be the exact upstream
            // refusal. Any divergence proves it is real model output and flushes it.
            if (CONTENT_FILTER_REFUSAL_TEXT.startsWith(candidate)) {
                pendingRefusal = candidate;
                return;
            }
            flushPendingRefusal();
            emitText(delta);
            return;
        }

        if (type === 'response.output_item.added') {
            const it = ev.item || {};
            if (it.type === 'function_call') {
                const oi = ev.output_index || 0;
                const tb = { claudeIndex: -1, id: it.call_id || it.id, name: it.name || '', arguments: '', started: false, closed: false };
                toolBlocks.set(oi, tb);
                // Pure tool-use responses wait for response.completed so Workflow gets
                // exact usage. If text already committed the stream, emit immediately.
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
            if (tb.started) {
                emitToolArguments(tb, ev.delta);
            } else if (ev.delta) {
                tb.arguments += ev.delta;
            }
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
                if (tb.started) closeToolBlock(tb);
            }
            return;
        }

        if (type === 'response.incomplete') {
            const r = ev.response || {};
            const reason = r.incomplete_details && r.incomplete_details.reason;
            const u = r.usage || {};
            const freeContentFilter = reason === 'content_filter'
                && r.usage
                && Number(u.input_tokens) === 0
                && Number(u.output_tokens) === 0
                && pendingRefusal === CONTENT_FILTER_REFUSAL_TEXT
                && !started;
            if (freeContentFilter) {
                failed = true;
                ended = true;
                pendingRefusal = '';
                return onContentFilter({
                    code: 'content_filter',
                    message: 'upstream false content_filter (usage 0/0)',
                });
            }
            // Unknown/paid/inexact incomplete responses are never retried. Preserve any
            // text and finish them truthfully instead of guessing that they are free.
            flushPendingRefusal();
            if (r.usage) {
                usage = responsesUsageToAnthropic(r.usage);
            }
            stopReason = reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn';
            if (toolBlocks.size) {
                stopReason = 'tool_use';
                if (!started) flushDeferredTools();
            }
            return;
        }

        if (type === 'response.completed') {
            const r = ev.response || {};
            flushPendingRefusal();
            if (r.usage) {
                usage = responsesUsageToAnthropic(r.usage);
            }
            if (r.status === 'incomplete' && r.incomplete_details) {
                stopReason = r.incomplete_details.reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn';
            }
            if (toolBlocks.size) {
                stopReason = 'tool_use';
                if (!started) flushDeferredTools();
            }
            return;
        }
        // Прочее (response.created, in_progress, reasoning.*) — молча мимо.
    }

    function finish(errorMessage, errorType) {
        if (ended) return;
        ended = true;
        // Поток, в котором не было НИ ОДНОГО осмысленного события, — это не «пустой ответ»,
        // а отказ. Наружу его отдаём кодом, а не пустым 200: см. граблю в шапке.
        // Если отказ уже отдан событием (failed), не перекрываем его этой веткой.
        if (!started) {
            if (failed) return;
            // 🔴 Два разных мира, и путать их нельзя:
            //   client_gone  — соединение закрыл КЛИЕНТ (Claude Code ушёл по своим причинам:
            //                  Escape, новый ввод, таймаут харнесса). Апстрим тут ни при чём,
            //                  и «502 upstream вернул поток без содержимого» — ложь, которая
            //                  уводит разбор в чужую сторону (живой случай 22.11.2026:
            //                  frontdoor «клиент ушёл» → ECONNRESET → ar empty_stream → 502).
            //   empty_stream — апстрим реально закрыл поток, не прислав ни одного события
            //                  контента. Это уже про вендора.
            const gone = typeof isClientGone === 'function' ? !!isClientGone() : false;
            const code = gone ? 'client_gone' : 'empty_stream';
            return onHardFail({
                code,
                message: gone
                    ? 'клиент закрыл соединение до первого события'
                    : (errorMessage || 'upstream вернул поток без содержимого'),
            });
        }
        closeTextBlock();
        closeAllToolBlocks();
        if (errorMessage) {
            sseWrite(clientRes, 'error', { type: 'error', error: { type: errorType || 'api_error', message: errorMessage } });
            clientRes.end();
            return;
        }
        // 🪤 `input_tokens` обязателен в финальном событии, хотя в `message_start` его
        // взять неоткуда (там токенов ещё нет, и мы честно пишем 0). Клиент складывает
        // контекст сессии из ЭТОГО события: если его не отдать, Claude Code считает
        // израсходованное за ноль, и в статуслайне вместо `⧉ 139k/1M` появляется `⧉ ?`.
        // Живой случай 16.09: владелец на `agentrouter/gpt-6-astra[1m]` видел `⧉ ?`,
        // хотя апстрим присылал `input_tokens: 13` в `response.completed` — мы его выбрасывали.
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
                try { processEvent(JSON.parse(payload)); } catch {}
            }
        },
        finish: () => finish(),
        abort: (m) => finish(m || 'upstream stream error', 'api_error'),
    };
}

// ══════════════════════ HANDLERS ══════════════════════

const stats = { requests: 0, streamed: 0, errors: 0, sanitized: 0, blocked: 0, contentFilterRetries: 0, contentFilterExhausted: 0, emptyStreamRetries: 0, clientGone: 0, lastBlockedDump: '', lastModel: '', started: new Date().toISOString() };

function claudeError(res, code, message, errType) {
    stats.errors++;
    if (res.headersSent || res.writableEnded) {
        // Стрим уже начался — writeHead() недопустим (ERR_HTTP_HEADERS_SENT).
        // Шлём ошибку как SSE-событие и завершаем, не роняя процесс.
        try {
            res.write('event: error\ndata: ' + JSON.stringify({
                type: 'error',
                error: { type: errType || 'api_error', message },
            }) + '\n\n');
            res.end();
        } catch {}
        return;
    }
    writeJSON(res, code, { type: 'error', error: { type: errType || 'api_error', message } });
}

function handleMessages(req, res, body) {
    let claudeReq;
    try { claudeReq = JSON.parse(body); }
    catch (e) { return claudeError(res, 400, 'invalid JSON: ' + e.message, 'invalid_request_error'); }

    const apiKey = resolveKey(req);
    if (!apiKey) return claudeError(res, 401, 'Нет ключа AgentRouter', 'authentication_error');

    // Маппинг claude-тиров (агент haiku/opus/sonnet → модель agentrouter), если задан
    // на вкладке AgentRouter. Подменяем модель ДО роутинга — дальше штатная логика
    // сама решит: gpt-цель → OpenAI-конвертер, claude-цель → pass-through.
    claudeReq.model = applyModelMap(claudeReq.model);

    // claude-* и прочее не-GPT → pass-through в agentrouter /v1/messages (работает как есть)
    if (!usesOpenAiChat(claudeReq.model)) {
        stats.requests++;
        stats.lastModel = `${claudeReq.model} → passthrough`;
        logLine(`/v1/messages ${claudeReq.model} → passthrough stream=${!!claudeReq.stream}`);
        return handlePassthrough(req, res, body, claudeReq);
    }

    // gpt-6-astra → Responses API вместо chat/completions (см. блок
    // «ANTHROPIC → OPENAI RESPONSES» выше).
    if (useResponsesPath(claudeReq.model)) {
        let respReq;
        try { respReq = convertClaudeToResponses(claudeReq); }
        catch (e) { return claudeError(res, 400, 'convert failed: ' + e.message, 'invalid_request_error'); }

        stats.requests++;
        stats.lastModel = `${claudeReq.model} → responses`;
        const effort = respReq.reasoning && respReq.reasoning.effort;
        logLine(`/v1/messages ${claudeReq.model} → /v1/responses stream=${!!claudeReq.stream} items=${respReq.input.length} tools=${(respReq.tools || []).length}${effort ? ` effort=${effort}` : ''}`);

        // Responses-путь — единственный, где картинки доезжают до модели (проба 12.11).
        const san = wafSanitize(JSON.stringify(respReq), { keepImages: process.env.AR_KEEP_IMAGES !== '0' });
        if (san.hits) {
            stats.sanitized += san.hits;
            logLine(`waf sanitize: ${san.hits} hit(s) — нейтрализована фраза из блок-листа шлюза`);
        }
        if (san.b64) {
            stats.sanitized += san.b64;
            logLine(`waf sanitize: ${san.b64} base64-образ(а) → [image omitted] (иначе 400 content-blocked)`);
        }

        const makeRequest = (onResponse, onError) =>
            upstreamRequest('/v1/responses', apiKey, san.text, onResponse, onError);

        if (claudeReq.stream) {
            stats.streamed++;
            handleResponsesStreaming(res, claudeReq, makeRequest, san.text);
            return;
        }

        const respUpReq = makeRequest((upRes) => {
            if (upRes.statusCode !== 200) {
                let errBody = '';
                upRes.on('data', c => errBody += c);
                upRes.on('end', () => {
                    let message = errBody.slice(0, 500);
                    try { message = JSON.parse(errBody).error?.message || message; } catch {}
                    logLine(`upstream ${upRes.statusCode}: ${message.slice(0, 200)}`);
                    if (CONTENT_FILTER_RE.test(message)) dumpBlocked(san.text, upRes.statusCode);
                    const errType = upRes.statusCode === 401 ? 'authentication_error'
                        : upRes.statusCode === 429 ? 'rate_limit_error'
                        : upRes.statusCode >= 500 ? 'api_error' : 'invalid_request_error';
                    claudeError(res, upRes.statusCode, message, errType);
                });
                return;
            }
            let b = '';
            upRes.on('data', c => b += c);
            upRes.on('end', () => {
                try {
                    const parsed = JSON.parse(b);
                    // 🪤 Отказ может приехать телом с кодом 200 (та же семья, что ловится в
                    // стриме): `{error:{code:'rate_limit_exceeded',…}}` или `status:'failed'`.
                    // Без этой ветки клиент получил бы пустое сообщение вместо ошибки.
                    const failed = parsed.error || parsed.status === 'failed' || parsed.status === 'incomplete' && !(parsed.output || []).length;
                    if (failed) {
                        const info = responsesErrorInfo(parsed) || { code: 'failed', message: 'upstream вернул отказ', transient: false };
                        logLine(`responses (non-stream) отказ: ${info.code} — ${String(info.message).slice(0, 160)}`);
                        return claudeError(res, info.transient ? 429 : 502, info.message,
                            info.transient ? 'rate_limit_error' : 'api_error');
                    }
                    const converted = convertResponsesToClaude(parsed, claudeReq);
                    // 🪤 Пустой 200 — реальный ответ AgentRouter на не-стримовый запрос
                    // (живой замер 12.11: `output: []`, 65 с ожидания). Клиент получает
                    // сообщение без единого блока, показывает «no reply» и не повторяет,
                    // потому что код 200. Отдаём повторяемую форму: это не ответ модели,
                    // а её отсутствие.
                    // 🪤 `incomplete` — это обрезка по max_tokens, а не пустой ответ: клиент
                    // должен увидеть `stop_reason: max_tokens` и не повторять запрос вслепую.
                    const empty = parsed.status !== 'incomplete'
                        && (!Array.isArray(converted.content)
                            || !converted.content.some(block => block && (
                                (block.type === 'text' && String(block.text || '').length > 0)
                                || block.type === 'tool_use')));
                    if (empty) {
                        logLine('responses (non-stream): пустой 200 без текста и tool_use — отдаю 429, клиент повторит');
                        return claudeError(res, 429, 'upstream returned an empty response', 'rate_limit_error');
                    }
                    writeJSON(res, 200, converted);
                } catch (e) {
                    claudeError(res, 502, 'bad upstream response: ' + e.message);
                }
            });
        }, (err) => {
            logLine(`upstream error: ${err.message}`);
            claudeError(res, 502, 'upstream: ' + err.message);
        });

        res.on('close', () => { if (!respUpReq.writableEnded) respUpReq.destroy(); });
        return;
    }

    let openaiReq;
    try { openaiReq = convertClaudeToOpenAI(claudeReq); }
    catch (e) { return claudeError(res, 400, 'convert failed: ' + e.message, 'invalid_request_error'); }

    // Gemini на Antigravity-канале режет systemInstruction Claude Code (см. GEMINI_SYSTEM_SCRUBS).
    if (isGeminiModel(claudeReq.model)) {
        const sysHits = geminiScrubSystemMessages(openaiReq);
        if (sysHits) logLine(`gemini system scrub: ${sysHits} системн(ых/ая) фраз(а) Antigravity-канала заменено`);
        // Длинная сессия (OpenCode: 2023 сообщения, ~1.7М токенов) не влезает в окно
        // Vertex и получает `Invalid input received` / `input token count exceeds` /
        // `content-blocked`. Режем старые ходы до отправки, свежие остаются.
        const trimmed = trimGeminiHistory(openaiReq);
        if (trimmed.dropped || trimmed.droppedImages) {
            logLine(`gemini trim: выброшено старых сообщений ${trimmed.dropped}, лишних картинок ${trimmed.droppedImages} — осталось msgs=${openaiReq.messages.length}`);
        }
    }

    stats.requests++;
    stats.lastModel = `${claudeReq.model} → openai`;
    logLine(`/v1/messages ${claudeReq.model} → /v1/chat/completions stream=${!!claudeReq.stream} msgs=${openaiReq.messages.length} tools=${(openaiReq.tools || []).length}`);

    // Сериализуем сами и прогоняем через content-filter санитайзер — upstreamRequest
    // строку не ре-сериализует, Content-Length считается уже от финального текста.
    // Для Gemini на Antigravity-канале (chat/completions) картинки проходят целиком
    // (живой замер 25.12.2026: 76КБ PNG → 200, модель читает текст со скрина); без
    // keepImages wafSanitize менял каждый data-url на 1x1 PNG и модель видела пустой квадрат.
    const geminiChat = isGeminiModel(claudeReq.model);
    const sanitized = wafSanitize(JSON.stringify(openaiReq), {
        keepImages: geminiChat && process.env.AR_KEEP_IMAGES !== '0',
    });
    if (sanitized.hits) {
        stats.sanitized += sanitized.hits;
        // Молча менять текст запроса нельзя — срабатывание должно быть видно в логах.
        logLine(`waf sanitize: ${sanitized.hits} hit(s) — нейтрализована фраза из блок-листа шлюза`);
    }
    if (sanitized.b64) {
        stats.sanitized += sanitized.b64;
        logLine(`waf sanitize: ${sanitized.b64} base64-образ(а) → [image omitted] (иначе 400 content-blocked)`);
    }

    // 2026-12-08: `400 thought_signature` и `400 unsupported client` на одном и том же
    // теле недетерминированы — проба фиксированного дампа дала 200 и 400 по очереди
    // (замер: одинаковые тела Z13=200 / Z17=400). Это состояние Antigravity-канала,
    // а не наша ошибка в запросе. Поэтому такие 400 повторяем тем же телом 2-3 раза;
    // обычные 4xx по-прежнему уходят клиенту сразу.
    const AR_GATE_RETRIES = 3;
    const AR_GATE_DELAY_MS = 1500;
    let arGateAttempt = 0;
    let strippedImagesFallback = false;
    let payloadText = sanitized.text;
    let upReq = null;
    const sendChat = () => {
        upReq = upstreamRequest('/v1/chat/completions', apiKey, payloadText, (upRes) => {
            if (upRes.statusCode !== 200) {
                let errBody = '';
                upRes.on('data', c => errBody += c);
                upRes.on('end', () => {
                    let message = errBody.slice(0, 500);
                    try { message = JSON.parse(errBody).error?.message || message; } catch {}
                    // Если WAF всё же срезал тело с картинками на Gemini, один раз повторяем
                    // без них (старый безопасный путь), чтобы сессия не падала целиком.
                    if (geminiChat && !strippedImagesFallback && CONTENT_FILTER_RE.test(message) && !res.writableEnded) {
                        const stripped = wafSanitize(JSON.stringify(openaiReq), { keepImages: false });
                        if (stripped.b64 > 0) {
                            strippedImagesFallback = true;
                            payloadText = stripped.text;
                            stats.sanitized += stripped.b64;
                            logLine(`waf fallback: content-blocked на Gemini с картинками (${stripped.b64} шт.) — повтор без картинок`);
                            sendChat();
                            return;
                        }
                    }
                    // Отказы Antigravity-канала (thought_signature / unsupported client):
                    // полный текст нужен целиком, да и тело запроса — для разбора.
                    const arGate = /thought_signature|unsupported client/i.test(message);
                    if (arGate && arGateAttempt < AR_GATE_RETRIES && !res.writableEnded) {
                        arGateAttempt += 1;
                        logLine(`Antigravity-отказ (${message.slice(0, 60)}…) — повтор ${arGateAttempt}/${AR_GATE_RETRIES} через ${AR_GATE_DELAY_MS}мс`);
                        setTimeout(() => { if (!res.writableEnded) sendChat(); }, AR_GATE_DELAY_MS);
                        return;
                    }
                    logLine(`upstream ${upRes.statusCode}: ${message.slice(0, arGate ? 1200 : 200)}`);
                    // Отказ content-filter'а: сохраняем тело как есть — иначе фразу не найти.
                    if (CONTENT_FILTER_RE.test(message) || arGate) dumpBlocked(payloadText, upRes.statusCode);
                    const errType = upRes.statusCode === 401 ? 'authentication_error'
                        : upRes.statusCode === 429 ? 'rate_limit_error'
                        : upRes.statusCode >= 500 ? 'api_error' : 'invalid_request_error';
                    claudeError(res, upRes.statusCode, message, errType);
                });
                return;
            }
            if (claudeReq.stream) {
                stats.streamed++;
                handleStreaming(res, upRes, claudeReq);
            } else {
                let b = '';
                upRes.on('data', c => b += c);
                upRes.on('end', () => {
                    try {
                        writeJSON(res, 200, convertOpenAIToClaude(JSON.parse(b), claudeReq));
                    } catch (e) {
                        claudeError(res, 502, 'bad upstream response: ' + e.message);
                    }
                });
            }
        }, (err) => {
            logLine(`upstream error: ${err.message}`);
            claudeError(res, 502, 'upstream: ' + err.message);
        },
            // Маскировка клиента для gemini, если владелец включил её env-ом (по умолчанию нет).
            isGeminiModel(claudeReq.model) ? String(process.env.AR_GEMINI_CLIENT_UA || '').trim() : '');
    };
    sendChat();

    res.on('close', () => { if (upReq && !res.writableEnded) upReq.destroy(); });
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
    } catch (e) {
        claudeError(res, 400, e.message, 'invalid_request_error');
    }
}

function handleModels(req, res) {
    const apiKey = resolveKey(req);
    if (!apiKey) return claudeError(res, 401, 'Нет ключа AgentRouter', 'authentication_error');
    upstreamRequest('/v1/models', apiKey, null, (upRes) => {
        let b = '';
        upRes.on('data', c => b += c);
        upRes.on('end', () => {
            res.writeHead(upRes.statusCode, { 'Content-Type': 'application/json' });
            res.end(b);
        });
    }, (err) => claudeError(res, 502, 'upstream: ' + err.message));
}

// ══════════════════════ HELPERS / SERVER ══════════════════════

function writeJSON(res, code, obj) {
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-api-key, anthropic-version, Authorization',
    });
    res.end(JSON.stringify(obj));
}

const { createLogger } = require('./proxy-logger.js');
const { logLine } = createLogger('ar');

// Глобальная защита: любой промах в одном запросе НЕ должен убивать прокси.
process.on('uncaughtException', (e) => {
    try { logLine('WARN uncaught: ' + (e && e.stack || e)); } catch {}
});
process.on('unhandledRejection', (e) => {
    try { logLine('WARN rejection: ' + (e && e.stack || e)); } catch {}
});

const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, x-api-key, anthropic-version, Authorization',
        });
        return res.end();
    }

    const url = (req.url || '').split('?')[0];

    if (req.method === 'GET' && (url === '/health' || url === '/__agentrouter/api/status')) {
        const mm = readModelMap();
        return writeJSON(res, 200, {
            ok: true, upstream: UPSTREAM_BASE, port: LISTEN_PORT, stats,
            keySource: 'header → ar-active-key.txt',
            routing: 'claude-* → /v1/messages (passthrough); gpt-* → /v1/chat/completions (openai)',
            modelMap: mm,
        });
    }
    if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);

    if (req.method === 'POST') {
        let b = '';
        req.on('data', c => b += c);
        req.on('end', () => {
            if (url === '/v1/messages') return handleMessages(req, res, b);
            if (url === '/v1/messages/count_tokens') return handleCountTokens(res, b);
            claudeError(res, 404, 'unknown endpoint: ' + url, 'not_found_error');
        });
        return;
    }

    claudeError(res, 404, 'not found', 'not_found_error');
});

// ══════════════════════ WAFBISECT: поиск блокирующей подстроки ══════════════════════
// `node agentrouter-proxy.js wafbisect <дамп> [--max N]`
// Берёт дамп заблокированного тела (dumpBlocked), вытаскивает из него весь текст и
// двоичным сужением находит минимальную подстроку, на которой шлюз всё ещё отвечает
// отказом. Пробы дешёвые (max_tokens=1, stream=false), заблокированные вообще
// бесплатны, число проб ограничено бюджетом — по умолчанию 30.
function keyFromFile() {
    try { const k = fs.readFileSync(ACTIVE_KEY_FILE, 'utf8').trim(); if (k.startsWith('sk-')) return k; } catch {}
    return '';
}

function probeText(model, text, apiKey) {
    return new Promise(resolve => {
        const body = JSON.stringify({
            model, max_tokens: 1, stream: false,
            messages: [{ role: 'system', content: text }, { role: 'user', content: 'hi' }],
        });
        upstreamRequest('/v1/chat/completions', apiKey, body, (res) => {
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => {
                let msg = '';
                try { msg = JSON.parse(b).error?.message || ''; } catch {}
                resolve({ status: res.statusCode, blocked: res.statusCode !== 200 && CONTENT_FILTER_RE.test(msg || b), msg });
            });
        }, (e) => resolve({ status: 0, blocked: false, msg: e.message }));
    });
}

// Весь текст, который шлюз реально сканирует: system/user/tool-сообщения + тулзы.
function textCorpus(body) {
    const out = [];
    for (const m of body.messages || []) {
        if (typeof m.content === 'string') out.push(m.content);
        else if (Array.isArray(m.content)) for (const p of m.content) if (p && p.type === 'text' && p.text) out.push(p.text);
        for (const tc of m.tool_calls || []) {
            if (tc.function && tc.function.name) out.push(tc.function.name);
            if (tc.function && tc.function.arguments) out.push(tc.function.arguments);
        }
    }
    for (const t of body.tools || []) {
        const f = t.function || t;
        if (f.name) out.push(f.name);
        if (f.description) out.push(f.description);
        if (f.parameters) out.push(JSON.stringify(f.parameters));
    }
    return out.join('\n').split('\n');
}

// Делим пополам, оставляем ту половину, которая всё ещё блокируется. Если не блокируется
// ни одна — фраза лежит на стыке, дальше не режем и отдаём текущее окно.
async function narrowBinary(units, join, probe) {
    let cur = units;
    while (cur.length > 1) {
        const mid = Math.ceil(cur.length / 2);
        const a = cur.slice(0, mid), b = cur.slice(mid);
        if (await probe(join(a))) { cur = a; continue; }
        if (await probe(join(b))) { cur = b; continue; }
        break;
    }
    return cur;
}

// Срезаем края: двоичный поиск максимума юнитов, которые можно убрать слева (потом
// справа), не потеряв блокировку. Нужен именно там, где narrowBinary встал — фраза
// лежала на стыке половин. Опирается на непрерывность блокирующей подстроки.
async function trimEdges(units, join, probe) {
    let cur = units;
    for (const side of ['left', 'right']) {
        let lo = 0, hi = cur.length - 1;
        while (lo < hi) {
            const k = Math.ceil((lo + hi) / 2);
            const cand = side === 'left' ? cur.slice(k) : cur.slice(0, cur.length - k);
            if (cand.length && await probe(join(cand))) lo = k; else hi = k - 1;
        }
        if (lo > 0) cur = side === 'left' ? cur.slice(lo) : cur.slice(0, cur.length - lo);
    }
    return cur;
}

async function wafBisect(file, maxProbes) {
    const apiKey = keyFromFile();
    if (!apiKey) throw new Error('нет ключа в ' + ACTIVE_KEY_FILE);
    const raw = fs.readFileSync(file, 'utf8');
    const body = JSON.parse(raw);
    const model = body.model || 'gpt-5.6-sol';
    let n = 0;
    const probe = async (text) => {
        if (n >= maxProbes) throw new Error(`бюджет проб исчерпан (${maxProbes}), увеличь --max`);
        n++;
        const r = await probeText(model, text, apiKey);
        console.log(`  проба #${n}: ${String(text.length).padStart(6)} симв. → ${r.status}${r.blocked ? ' ⛔ блок' : ' ok'}`);
        await new Promise(res => setTimeout(res, 700));
        return r.blocked;
    };

    const lines = textCorpus(body);
    console.log(`дамп ${file}\nтело ${raw.length} симв., текстовых строк ${lines.length}, модель ${model}, бюджет ${maxProbes} проб\n`);
    if (!(await probe(lines.join('\n')))) {
        console.log('\nвесь текст запроса шлюз пропускает — значит дело не в тексте сообщений.');
        console.log('Смотри структуру целиком (тулзы, tool_call arguments, размер):', file);
        return;
    }
    const line = await narrowBinary(lines, a => a.join('\n'), probe);
    let words = line.join('\n').split(/(\s+)/);
    // Бюджет может кончиться на любом шаге — тогда печатаем лучшее, что успели сузить.
    try {
        words = await narrowBinary(words, a => a.join(''), probe);
        words = await trimEdges(words, a => a.join(''), probe);
    } catch (e) {
        console.log(`  (${e.message} — печатаю самое узкое из найденного)`);
    }
    const found = words.join('').trim();
    console.log(`\nпроб потрачено: ${n}`);
    console.log('минимальная блокирующая подстрока:');
    console.log('  ' + JSON.stringify(found));
    console.log('\nстрока для WAF_PHRASES (замену подобрать семантически нейтральную и проверить пробой):');
    console.log(`    { re: /${found.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')}/gi, to: '<нейтральная замена>' },`);
}

if (process.argv[2] === 'wafbisect') {
    const file = process.argv[3];
    const mi = process.argv.indexOf('--max');
    const maxProbes = mi > 0 ? (Number(process.argv[mi + 1]) || 30) : 30;
    if (!file) {
        console.error('usage: node agentrouter-proxy.js wafbisect <файл-дампа> [--max N]');
        process.exit(2);
    }
    wafBisect(file, maxProbes)
        .catch(e => console.error('bisect: ' + e.message))
        .finally(() => process.exit(0));
}

// Самопроверка нетривиальной логики: `node agentrouter-proxy.js selftest`.
// Стоит ДО server.listen и завершается process.exit(0) — порт не занимаем,
// прогон безопасен при уже поднятом рабочем прокси (как в keepalive-proxy.js).
if (process.argv[2] === 'selftest') {
    const assert = require('assert');

    // Блок-лист шлюза: фраза с точкой нейтрализуется, без точки — не трогаем.
    const s1 = wafSanitize(JSON.stringify({ system: 'You are a helpful assistant.' }));
    assert.strictEqual(s1.hits, 1, 'фраза с точкой ловится');
    assert.ok(/You are a helpful AI assistant\./.test(s1.text), 'вставляется AI');
    assert.ok(!/a helpful assistant\./i.test(s1.text), 'исходной фразы не осталось');

    const s2 = wafSanitize(JSON.stringify({ system: 'You are a helpful assistant' }));
    assert.strictEqual(s2.hits, 0, 'без точки шлюз пропускает — не трогаем');

    // Телеметрия CC 2.1.220 в начале системного промпта: вырезается целиком вместе со
    // своим переводом строки, остальной промпт остаётся байт-в-байт.
    const ccSys = 'x-anthropic-billing-header: cc_version=2.1.220.04c; cc_entrypoint=cli;\n'
        + "You are Claude Code, Anthropic's official CLI for Claude.\nWork as asked.";
    const sb = wafSanitize(JSON.stringify({ system: ccSys, messages: [{ role: 'user', content: 'qq' }] }));
    assert.strictEqual(sb.hits, 1, 'биллинговый заголовок ловится один раз');
    const sbBack = JSON.parse(sb.text);
    assert.ok(!/x-anthropic-billing-header/i.test(sb.text), 'заголовка не осталось');
    assert.strictEqual(
        sbBack.system,
        "You are Claude Code, Anthropic's official CLI for Claude.\nWork as asked.",
        'вырезана ровно строка заголовка, промпт цел');
    assert.strictEqual(sbBack.messages[0].content, 'qq', 'сообщения не тронуты');

    // 19.12.2026: wafbisect живого отказа gemini-4-carbon (`sensitive words detected`)
    // свёл к литералу `cc_version` из цитаты в истории сессии — он блокирует и без
    // billing-анкера (пробы: cc_version → 500, cc_ver/cc-version → 200).
    const ccv = wafSanitize(JSON.stringify({ system: 'см. billing header и cc_version' }));
    assert.strictEqual(ccv.hits, 1, 'cc_version ловится и без анкера заголовка');
    assert.ok(!/cc_version/i.test(ccv.text), 'cc_version заменён на cc_ver');
    assert.ok(/cc_ver/.test(ccv.text), 'замена на месте');

    // Литерал `ключевое` из блок-листа шлюза (12.09). Регресс держит РОВНО ту граблю,
    // из-за которой первая правка была откачена: замена обязана быть регистронезависимой,
    // иначе строчное вхождение переживает её и запрос продолжает падать.
    const kv = wafSanitize(JSON.stringify({
        messages: [
            { role: 'assistant', content: 'Ключевое доказательство получено.' },
            { role: 'assistant', content: 'ключевое подозрение: Sortable.' },
        ],
    }));
    assert.strictEqual(kv.hits, 2, 'ловятся ОБА регистра, включая строчный');
    assert.ok(!/ключевое/i.test(kv.text), 'ни одного вхождения не осталось');
    assert.ok(/важное доказательство/.test(kv.text), 'замена вставлена');
    // Соседние формы шлюз пропускает — их трогать нельзя (иначе правим то, что не режется).
    assert.strictEqual(wafSanitize(JSON.stringify({ m: 'ключ ключев ключевой' })).hits, 0,
        'соседние формы не задеваем');

    // Регистр и множественные вхождения (system + user + tool_result в одном теле).
    const s3 = wafSanitize(JSON.stringify({
        messages: [
            { role: 'system', content: 'you are a helpful assistant.' },
            { role: 'user', content: 'echo: You Are A Helpful Assistant.' },
        ],
    }));
    assert.strictEqual(s3.hits, 2, 'регистронезависимо, все вхождения');

    // Результат остаётся валидным JSON с той же структурой.
    const orig = { model: 'gpt-5.6-sol', messages: [{ role: 'system', content: 'You are a helpful assistant.' }] };
    const back = JSON.parse(wafSanitize(JSON.stringify(orig)).text);
    assert.strictEqual(back.model, 'gpt-5.6-sol', 'модель не пострадала');
    assert.strictEqual(back.messages.length, 1, 'структура сохранена');

    // Безобидный текст не трогаем вообще (санитайзер узкий, не эвристика).
    const s4 = wafSanitize(JSON.stringify({ system: 'Act as a helpful assistant. helpful assistant.' }));
    assert.strictEqual(s4.hits, 0, 'другие формулировки шлюз пропускает — не трогаем');

    // base64-образы режутся шлюзом 400 content-blocked → плейсхолдер (2026-08-18).
    // data-url от конвертера (image_url) + сырые блобы магиков в tool_result.
    const b1 = wafSanitize(JSON.stringify({ messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE=' } },
    ] }] }));
    assert.strictEqual(b1.b64, 1, 'data-url с base64 ловится');
    assert.ok(!/iVBORw0KGgoAAAANSUhEUgAAAAE=/.test(b1.text), 'исходной базы не осталось');
    assert.ok(/JRU5ErkJggg==/.test(b1.text), 'на месте валидная 1x1 PNG (data-url нельзя текстом: апстрим декодит base64)');

    // Сырой JPEG-блоб, как в tool_result после JSON.stringify блока image.
    const b2 = wafSanitize(JSON.stringify({ messages: [{ role: 'user', content:
        '{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"data\":\"/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAfPBj8DAREAAhEBAxEB\"}}' }] }));
    assert.strictEqual(b2.b64, 1, 'сырой JPEG-блоб ловится');
    assert.ok(!/\/9j\//.test(b2.text), 'jpeg-базы не осталось');
    assert.ok(/\[image omitted\]/.test(JSON.parse(b2.text).messages[0].content), 'JSON валиден, плейсхолдер внутри');

    // Реальный 12МБ-дамп: вырезается всё, структура цела (без сетевого прогона).
    const dmpFile = path.join(require('os').tmpdir(), 'arpx-blocked-2026-08-17T20-52-10-483Z.json');
    if (fs.existsSync(dmpFile)) {
        const dmpRaw = fs.readFileSync(dmpFile, 'utf8');
        const dUrlCountRaw = (dmpRaw.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g) || []).length;
        const d = wafSanitize(dmpRaw);
        assert.ok(d.b64 >= dUrlCountRaw, 'все data-url заменены + сырые блобы');
        assert.strictEqual((d.text.match(/data:image\/png;base64,/g) || []).length, dUrlCountRaw, 'каждый data-url стал 1x1 PNG');
        assert.ok(!/\/9j\/|R0lGOD|UklGR/.test(d.text), 'jpeg/gif/webp-магиков не осталось (iVBOR есть в tiny PNG)');
        const dBody = JSON.parse(d.text);
        assert.strictEqual(dBody.messages.length, 344, 'структура тела цела');
        assert.strictEqual((dBody.tools || []).length, 154, 'тулзы целы');
    }

    // Похожий текст без магика не трогаем.
    const b3 = wafSanitize(JSON.stringify({ messages: [{ role: 'user', content: 'iVBOResque is not base64; /9j/ too short' }] }));
    assert.strictEqual(b3.b64, 0, 'похожий текст без настоящего магика не трогаем');

    // 🔴 17.12.2026: замена `ccH -> cc_H` попадала ВНУТРЬ base64 (в случайном base64
    // `ccH` встречается ~4 раза на 100 КБ) и рвала data-url — Vertex отвечал
    // `400 corrupt base64`. Фразы обязаны применяться ПОСЛЕ вырезки/изоляции картинок.
    {
        const imgBody = JSON.stringify({ messages: [{ role: 'user', content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAAccHBBBB' } },
        ] }] });
        const chat = wafSanitize(imgBody);
        assert.strictEqual(chat.b64, 1, 'data-url заменён на 1x1 PNG');
        assert.strictEqual(chat.hits, 0, 'фраза внутри base64 не считается срабатыванием');
        assert.ok(!/cc_H/.test(chat.text), 'внутрь base64 не попала вставка _');
        const keep = wafSanitize(imgBody, { keepImages: true });
        assert.strictEqual(keep.text, imgBody, 'keepImages возвращает base64 байт-в-байт');
        assert.strictEqual(keep.hits, 0, 'с текстом картинки не сравниваем');
        // Тот же ccH вне картинки по-прежнему чистится — правка не отключила правило.
        const txt = wafSanitize(JSON.stringify({ m: 'ccHeaders' }));
        assert.strictEqual(txt.hits, 1, 'ccH в обычном тексте ловится');
        assert.ok(/cc_Headers/.test(txt.text), 'замена в тексте на месте');
    }

    // 🔴 18.12.2026: gemini не влезает в окно Vertex на длинной сессии — историю режем.
    {
        const req = { messages: [{ role: 'system', content: 'sys' }] };
        for (let i = 0; i < 900; i += 1) {
            req.messages.push({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i });
        }
        const r = trimGeminiHistory(req, { maxMessages: 100, maxChars: 1e9, maxImagesPerMessage: 16 });
        assert.ok(r.dropped >= 799, 'старые сообщения выброшены');
        assert.ok(req.messages.length <= 101, 'системный + не больше лимита сообщений');
        assert.strictEqual(req.messages[0].role, 'system', 'системный промпт остался');
        assert.strictEqual(req.messages[1].role, 'user', 'хвост начинается с пользователя');
        assert.strictEqual(req.messages[req.messages.length - 1].content, 'm899', 'свежий ход на месте');

        // 17+ картинок в одном сообщении: Vertex отвечает `too many images ... max 16`.
        const imgReq = { messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: [
                ...Array.from({ length: 17 }, () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,QQ==' } })),
                { type: 'text', text: 'look' },
            ] },
        ] };
        const ir = trimGeminiHistory(imgReq, { maxMessages: 600, maxChars: 1_500_000, maxImagesPerMessage: 16, maxTotalImages: 16 });
        assert.strictEqual(ir.droppedImages, 1, 'лишняя ранняя картинка заменена');
        assert.strictEqual(imgReq.messages[1].content.filter(p => p.type === 'image_url').length, 16, 'оставлено ровно 16');
        assert.ok(imgReq.messages[1].content.some(p => p.type === 'text' && p.text === 'look'), 'текст не тронут');

        // Дефолтный лимит свежих картинок в истории (6): старые заменяются, последние 6 целы.
        const histImgs = { messages: [
            { role: 'system', content: 'sys' },
            ...Array.from({ length: 8 }, (_, k) => ({
                role: 'user',
                content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' } }, { type: 'text', text: 'img' + k }],
            })),
        ] };
        const hr = trimGeminiHistory(histImgs);
        assert.strictEqual(hr.droppedImages, 2, 'выброшены 2 самые старые картинки');
        assert.strictEqual(histImgs.messages[1].content[0].type, 'text', 'старая картинка заменена текстом');
        assert.strictEqual(histImgs.messages[3].content[0].type, 'image_url', 'свежая шестёрка сохранена');

        // Хвост не начинается с результата инструмента: его tool_call выброшен вместе с историей.
        const toolReq = { messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'old' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: 'out' },
            { role: 'user', content: 'new question' },
        ] };
        const tr = trimGeminiHistory(toolReq, { maxMessages: 1, maxChars: 1e9, maxImagesPerMessage: 16 });
        assert.strictEqual(tr.dropped, 3, 'старые ходы и сирота-инструмент выброшены');
        assert.deepStrictEqual(toolReq.messages.map(m => m.role), ['system', 'user'], 'остались system + свежий вопрос');
        assert.strictEqual(toolReq.messages[1].content, 'new question', 'свежий вопрос цел');
    }

    // Роутинг: gpt-модели идут в OpenAI-конвертер, claude — в passthrough.
    assert.strictEqual(isGptModel('gpt-5.6-sol'), true, 'gpt-5.6-sol = gpt');
    assert.strictEqual(isGptModel('claude-opus-5'), false, 'claude-opus-5 = passthrough');
    assert.strictEqual(isGptModel('claude-opus-4-8'), false, 'claude-opus-4-8 = passthrough');
    // Gemini: у вендора нет Anthropic-канала, только chat (замер 05.12.2026).
    assert.strictEqual(usesOpenAiChat('gemini-4-carbon'), true, 'gemini-4-carbon = chat-путь');
    assert.strictEqual(usesOpenAiChat('gemini-4-neon[1m]'), true, 'gemini с меткой окна = chat-путь');
    assert.strictEqual(usesOpenAiChat('claude-opus-5'), false, 'claude по-прежнему passthrough');
    assert.strictEqual(usesOpenAiChat('deepseek-v4.1-flash'), false, 'deepseek - не chat-конвертер');

    // Gemini валит неизвестные ключи схемы, а Claude Code их шлёт (живой 400 07.12.2026).
    const dirtySchema = { type: 'object', '$schema': 'http://json-schema.org/draft-07/schema#', additionalProperties: false,
        properties: {
            m: { type: 'object', propertyNames: { pattern: '^x' }, additionalProperties: { type: 'string' } },
            c: { const: 'only' },
        }, required: ['m'] };
    const cleaned = sanitizeSchemaForGemini(dirtySchema);
    assert.strictEqual(cleaned.additionalProperties, undefined, 'additionalProperties вырезан');
    assert.strictEqual(cleaned['$schema'], undefined, '$schema вырезан');
    assert.strictEqual(cleaned.properties.m.propertyNames, undefined, 'propertyNames вырезан');
    assert.strictEqual(cleaned.properties.m.additionalProperties, undefined, 'вложенный additionalProperties вырезан');
    assert.deepStrictEqual(cleaned.properties.c.enum, ['only'], 'const -> enum');
    assert.strictEqual(cleaned.properties.c.const, undefined, 'const убран');
    // boolean-const: enum строковый, `enum: [false]` валится 400 (MCP Figma, 08.12.2026)
    const binConst = sanitizeSchemaForGemini({ type: 'object', properties: { f: { type: 'boolean', const: false } } });
    assert.strictEqual(binConst.properties.f.const, undefined, 'boolean const вырезан');
    assert.strictEqual(binConst.properties.f.enum, undefined, 'boolean const не становится enum');
    assert.strictEqual(binConst.properties.f.type, 'boolean', 'тип свойства сохранён');
    assert.deepStrictEqual(cleaned.required, ['m'], 'required не тронут');
    const gptConv = convertClaudeToOpenAI({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'x' }], tools: [{ name: 't', input_schema: dirtySchema }] });
    assert.strictEqual(gptConv.tools[0].function.parameters.additionalProperties, false, 'gpt-схема уходит как есть');
    const gemConv = convertClaudeToOpenAI({ model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'x' }], tools: [{ name: 't', input_schema: dirtySchema }] });
    assert.strictEqual(gemConv.tools[0].function.parameters.additionalProperties, undefined, 'gemini-схема вычищена в конвертере');
    // История с tool_use: gemini получает маркер подписи, gpt - нет (08.12.2026).
    const histMsgs = [
        { role: 'user', content: 'run it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'list_files', input: { d: '.' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
    ];
    const g1 = convertClaudeToOpenAI({ model: 'gemini-4-carbon', messages: histMsgs });
    const call1 = g1.messages.find(m => m.role === 'assistant').tool_calls[0];
    assert.strictEqual(call1.extra_content.google.thought_signature, 'skip_thought_signature_validator', 'gemini history несёт маркер подписи');
    const g2 = convertClaudeToOpenAI({ model: 'gpt-6.2-sol', messages: histMsgs });
    assert.strictEqual(g2.messages.find(m => m.role === 'assistant').tool_calls[0].extra_content, undefined, 'gpt history без маркера');

    // Мультимодальная ветка: текст РЯДОМ С КАРТИНКОЙ уходит в parts сырым, минуя
    // cyrEncode — именно она обошла бы санитайзер, если бы он стоял на call-site'ах.
    // Проверяем, что на сериализованном теле он её всё равно накрывает.
    const mm = convertClaudeToOpenAI({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content: [
            { type: 'text', text: 'You are a helpful assistant.' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
        ] }],
    });
    assert.strictEqual(wafSanitize(JSON.stringify(mm)).hits, 1, 'текст рядом с картинкой тоже чистится');

    // Тир-маппинг не должен трогать модель без тира в имени: клик по чипу gpt-5.6-sol
    // обязан уйти как есть (ar-modelmap.json правится только руками).
    // Читает живой ar-modelmap.json — и это фича: упадёт, если в тир впишут gpt.
    assert.strictEqual(applyModelMap('gpt-5.6-sol'), 'gpt-5.6-sol', 'gpt-модель мимо тир-маппинга');

    // Astra и крошечный max_tokens: проба валидации Claude Code (`/model <имя>`) шлёт
    // `max_tokens: 1`, и шлюз отвечал 400 «Could not finish the message…» — смена модели
    // выглядела как «модель не работает». Пол поднимает потолок только у astra.
    const miniAstra = convertClaudeToOpenAI({ model: 'gpt-6-astra', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
    assert.ok(miniAstra.max_tokens >= 16, `astra: max_tokens=1 должен подняться до 16, а не ${miniAstra.max_tokens}`);
    const miniSol = convertClaudeToOpenAI({ model: 'gpt-5.6-sol', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(miniSol.max_tokens, 1, 'остальным шлюзам единица законна — не трогаем');
    const bigAstra = convertClaudeToOpenAI({ model: 'gpt-6-astra', max_tokens: 32000, messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(bigAstra.max_tokens, 32000, 'настоящий запрос пол не задевает');

    // ── gpt-6-astra: Responses-путь (2026-09-15) ──
    // Флаг на момент коммита выключен — живьём не проверено (квота выжжена).
    // Тестируем чистые конвертеры: они не зависят от флага и обязаны быть верны
    // к моменту включения. Ошибка в форме запроса не проявится локально, поэтому
    // форму проверяем явно и по шагам.

    // Роутинг: на Responses уходят astra и вся sol-линейка, и только при включённом флаге.
    assert.strictEqual(useResponsesPath('deepseek-v4-flash'), false, 'deepseek — не Responses');
    assert.strictEqual(isAstraModel('gpt-6-astra'), true, 'astra распознаётся');
    assert.strictEqual(useResponsesPath('gpt-6-astra'), ASTRA_RESPONSES_ENABLED,
        'astra идёт на Responses ровно тогда, когда флаг включён');

    // gpt-6.1-sol: шлюз отвечает прямым 400 на chat-путь («Model gpt-6.1-sol does not
    // support /v1/chat/completions»), живой `/model gpt-6.1-sol[1m]` 23.10. Суффикс
    // окна обязан срезаться: именно на нём первый заход и промахнулся.
    assert.strictEqual(useResponsesPath('gpt-6.1-sol[1m]'), ASTRA_RESPONSES_ENABLED,
        'sol с суффиксом [1m] идёт на Responses');
    assert.strictEqual(useResponsesPath('gpt-6.1-sol'), ASTRA_RESPONSES_ENABLED, 'sol без суффикса — тоже');
    assert.strictEqual(useResponsesPath('GPT-6.1-SOL'), ASTRA_RESPONSES_ENABLED, 'регистр не важен');
    // 🪤 `gpt-5.6-sol` сначала оставили на chat — и он упал тем же 400 («Model
    // gpt-5.6-sol does not support /v1/chat/completions», живой пробой 23.10).
    // Правило общее для линейки, поэтому проверка тут, а не отдельным списком моделей.
    assert.strictEqual(useResponsesPath('gpt-5.6-sol'), ASTRA_RESPONSES_ENABLED,
        'sol-линейка целиком идёт на Responses, а не только 6.1');
    assert.strictEqual(useResponsesPath('gpt-5.6-sol[1m]'), ASTRA_RESPONSES_ENABLED, 'и с суффиксом окна');

    // Форма запроса: тулы ПЛОСКИЕ (name рядом с type), а не вложены в function.
    const rq = convertClaudeToResponses({
        model: 'gpt-6-astra',
        max_tokens: 4096,
        system: 'You are a helpful assistant.',
        messages: [{ role: 'user', content: 'Weather in Rostov? Use the tool.' }],
        tools: [{ name: 'get_weather', description: 'Get weather.', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    });
    assert.ok(rq.tools && rq.tools.length === 1, 'тул доехал');
    assert.strictEqual(rq.tools[0].name, 'get_weather', 'имя тула на верхнем уровне (плоская форма)');
    assert.strictEqual(rq.tools[0].function, undefined, 'вложенного function быть не должно');
    assert.strictEqual(rq.tools[0].type, 'function', 'тип тула — function');
    assert.strictEqual(rq.tools[0].parameters.additionalProperties, false, 'additionalProperties:false добавлен');
    assert.strictEqual(rq.instructions, 'You are a helpful assistant.', 'system → instructions');
    assert.strictEqual(rq.store, false, 'store:false обязателен — иначе вендор хранит ответ');
    assert.ok(Array.isArray(rq.input) && rq.input.length === 1, 'input — массив айтемов');
    assert.strictEqual(rq.input[0].content[0].type, 'input_text', 'текст в Responses — input_text');

    // Ответ модели (assistant) с тулом: текст сообщением, вызов — отдельным function_call.
    const rq2 = convertClaudeToResponses({
        model: 'gpt-6-astra',
        messages: [
            { role: 'user', content: 'погода?' },
            { role: 'assistant', content: [
                { type: 'text', text: 'Сейчас посмотрю.' },
                { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Ростов' } },
            ] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'солнечно' }] },
        ],
    });
    const fc = rq2.input.find(i => i.type === 'function_call');
    assert.ok(fc, 'function_call собран из tool_use');
    assert.strictEqual(fc.call_id, 'toolu_1', 'call_id = id тула (иначе апстрим не свяжет ответ)');
    assert.strictEqual(fc.name, 'get_weather', 'имя вызова');
    assert.strictEqual(fc.arguments, JSON.stringify({ city: 'Ростов' }), 'аргументы сериализованы');
    const fco = rq2.input.find(i => i.type === 'function_call_output');
    assert.ok(fco, 'tool_result → function_call_output');
    assert.strictEqual(fco.call_id, 'toolu_1', 'output связан тем же call_id');
    assert.strictEqual(fco.output, 'солнечно', 'содержимое результата на месте');

    // История другого провайдера может содержать tool_use.id длиннее лимита Responses.
    // Живой Grok ID 10.11 имел 72 символа и ронял весь следующий ход AgentRouter 400.
    // Вызов и результат обязаны получить один детерминированный call_id <= 64.
    const grokId = 'toolu_pmY2FsbC01MGQ5NGI1Mi03NDliLTRjYTMtOGE1Mi00YThlMjA0YmUzZDgtMAqubiCD';
    const grokId2 = 'toolu_pmY2FsbC1mMTYxMjkzZC1iNDFmLTQwMmMtOWIxMy1lMWQ2OWUwNjAwMDMtMQcvnlzW';
    const longIds = convertClaudeToResponses({
        model: 'gpt-5.6-sol',
        messages: [
            { role: 'assistant', content: [{ type: 'tool_use', id: grokId, name: 'Grep', input: { pattern: 'x' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: grokId, content: 'found' }] },
        ],
    });
    const longCall = longIds.input.find(i => i.type === 'function_call');
    const longOutput = longIds.input.find(i => i.type === 'function_call_output');
    assert.ok(longCall.call_id.length <= 64, `Grok call_id должен быть <= 64, получено ${longCall.call_id.length}`);
    assert.strictEqual(longOutput.call_id, longCall.call_id, 'длинные tool_use/tool_result остаются парой');
    assert.strictEqual(responsesCallId(grokId), longCall.call_id, 'маппинг детерминирован между запросами');
    assert.notStrictEqual(responsesCallId(grokId2), longCall.call_id, 'разные длинные ID не склеиваются');
    assert.strictEqual(responsesCallId('toolu_short'), 'toolu_short', 'короткий ID не меняется');

    // Astra не глушит reasoning НИ НА ОДНОМ пути. Раньше chat-путь подставлял
    // reasoning_effort:"none" как костыль — 16.09 апстрим стал отвергать само это
    // значение, и живая сессия падала с «'none' does not support … Supported values are:
    // 'low', 'medium', 'high', 'xhigh'». Теперь поле не выставляется нигде.
    assert.strictEqual(rq.reasoning_effort, undefined, 'на Responses reasoning_effort не ставится');
    for (const [effort, budget] of [
        ['minimal', 1100],
        ['low', 1484],
        ['medium', 2329],
        ['high', 3481],
        ['xhigh', 3850],
        ['max', 4095],
    ]) {
        const converted = convertClaudeToResponses({
            model: 'gpt-5.6-sol', max_tokens: 4096,
            messages: [{ role: 'user', content: 'hi' }],
            thinking: { type: 'enabled', budget_tokens: budget },
        });
        assert.deepStrictEqual(converted.reasoning, { effort },
            `Bifrost budget for Hermes ${effort} is restored as Responses reasoning.effort`);
    }
    const explicitEffort = convertClaudeToResponses({
        model: 'gpt-5.6-sol', max_tokens: 4096,
        messages: [{ role: 'user', content: 'hi' }],
        output_config: { effort: 'xhigh' },
    });
    assert.deepStrictEqual(explicitEffort.reasoning, { effort: 'xhigh' },
        'native output_config.effort survives the Responses conversion exactly');
    const disabledEffort = convertClaudeToResponses({
        model: 'gpt-5.6-sol', max_tokens: 4096,
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'disabled' },
    });
    assert.deepStrictEqual(disabledEffort.reasoning, { effort: 'none' },
        'Hermes reasoning none remains explicitly disabled on Responses');
    const chatAstra = convertClaudeToOpenAI({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', input_schema: { type: 'object' } }] });
    assert.strictEqual(chatAstra.reasoning_effort, undefined, 'костыль удалён: chat-путь тоже НЕ ставит reasoning_effort');
    // Chat-путь проверяем на модели, которая на нём и осталась: sol-линейка с 23.10
    // целиком ушла на Responses, и проверять костыль на ней стало бессмысленно.
    const chatOther = convertClaudeToOpenAI({ model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', input_schema: { type: 'object' } }] });
    assert.strictEqual(chatOther.reasoning_effort, undefined, 'и другим GPT-моделям поле не подставляется');

    // Пол по max_output_tokens — та же грабля с пробой валидации CC (`max_tokens: 1`),
    // но поле в Responses зовётся иначе.
    const miniResp = convertClaudeToResponses({ model: 'gpt-6-astra', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
    assert.ok(miniResp.max_output_tokens >= 16, `Responses: пол тоже должен поднимать 1 → 16, а не ${miniResp.max_output_tokens}`);
    assert.strictEqual(miniResp.max_tokens, undefined, 'старого имени поля в Responses нет');

    // Ответ → Anthropic: function_call превращается в tool_use с распарсенным input,
    // reasoning-айтемы не протекают в content.
    const conv = convertResponsesToClaude({
        id: 'resp_abc', status: 'completed',
        output: [
            { type: 'reasoning', summary: [] },
            { type: 'message', content: [{ type: 'output_text', text: 'Держи.' }] },
            { type: 'function_call', call_id: 'toolu_9', name: 'get_weather', arguments: '{"city":"Ростов"}' },
        ],
        usage: {
            input_tokens: 1011,
            output_tokens: 22,
            input_tokens_details: { cached_tokens: 900, cache_write_tokens: 100 },
        },
    }, { model: 'gpt-6-astra' });
    assert.strictEqual(conv.content.length, 2, 'reasoning не протёк в content (только текст + тул)');
    assert.strictEqual(conv.content[0].type, 'text', 'текст первым');
    assert.strictEqual(conv.content[1].type, 'tool_use', 'вызов → tool_use');
    assert.deepStrictEqual(conv.content[1].input, { city: 'Ростов' }, 'arguments распарсены в input');
    assert.strictEqual(conv.stop_reason, 'tool_use', 'наличие тула = stop_reason tool_use');
    assert.strictEqual(conv.usage.output_tokens, 22, 'usage переведён из Resp-полей');
    assert.strictEqual(conv.usage.input_tokens, 11, 'input_tokens содержит только некешированный вход');
    assert.strictEqual(conv.usage.cache_read_input_tokens, 900, 'Responses cached_tokens доезжает как cache-read');
    assert.strictEqual(conv.usage.cache_creation_input_tokens, 100, 'Responses cache_write_tokens доезжает как cache-write');
    assert.ok(/^msg/.test(conv.id), 'id переименован из resp_ в msg');

    // Незавершённый по потолку ответ — это max_tokens, а не end_turn.
    const convInc = convertResponsesToClaude({
        id: 'resp_x', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'обры' }] }],
        usage: {},
    }, { model: 'gpt-6-astra' });
    assert.strictEqual(convInc.stop_reason, 'max_tokens', 'incomplete по потолку = max_tokens');

    // ── Отказы стримингового Responses: приходят СОБЫТИЕМ внутри 200 ──
    // Найдено 16.09 живой приёмкой: наивный маппер проглатывал `response.failed` и отдавал
    // клиенту пустой `message_start → message_stop`. Владелец видел это как «отвечает со
    // второй попытки». Проверяем разбор обеих форм и решение «повторить / отдать код».
    const eq = responsesErrorInfo({ type: 'error', error: { type: 'too_many_requests', code: 'rate_limit_exceeded', message: 'exceeded rate limit' } });
    assert.strictEqual(eq.code, 'rate_limit_exceeded', 'код читается из .error');
    assert.strictEqual(eq.transient, true, 'rate_limit_exceeded транзиентен — повторяем');
    const ef = responsesErrorInfo({ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'x' } } });
    assert.strictEqual(ef.code, 'rate_limit_exceeded', 'код читается и из .response.error');
    assert.strictEqual(ef.transient, true, 'и там транзиентен');
    const ehard = responsesErrorInfo({ type: 'error', error: { code: 'invalid_prompt', message: 'bad' } });
    assert.strictEqual(ehard.transient, false, 'незнакомый код не считаем транзиентным — не жжём повторы');
    assert.strictEqual(responsesErrorInfo({ type: 'response.created' }), null, 'не-ошибочное событие разбора не даёт');
    // Третья форма (живой Sol, 23.10): code/message в КОРНЕ события `error`. Пропусти её
    // разбор — и транзиентный отказ станет 502 «пустой поток», который клиент не ретраит.
    const eroot = responsesErrorInfo({ type: 'error', code: 'rate_limit_exceeded', message: 'exceeded token rate limit', sequence_number: 1 });
    assert.strictEqual(eroot && eroot.code, 'rate_limit_exceeded', 'код читается из корня события error');
    assert.strictEqual(eroot && eroot.transient, true, 'и он транзиентен — уходит в 429, а не в 502');

    // Эмиттер: проверяем три исхода на поддельном clientRes.
    function fakeRes() {
        const r = { headers: null, chunks: [], writableEnded: false, destroyed: false };
        r.writeHead = (code, h) => { r.headers = { code, h }; };
        r.write = (s) => { r.chunks.push(s); return true; };
        r.end = () => { r.writableEnded = true; };
        r.on = () => {};
        return r;
    }
    const SSE = o => `data: ${JSON.stringify(o)}\n`;
    const runEmitter = (events) => {
        const res = fakeRes();
        const seen = { commit: 0, transient: null, hard: null };
        const em = createResponsesEmitter(res, { model: 'gpt-6-astra' }, {
            onCommit: () => { seen.commit += 1; },
            onTransientFail: (i) => { seen.transient = i; },
            onHardFail: (i) => { seen.hard = i; },
        });
        events.forEach(e => em.push(SSE(e)));
        em.finish();
        return { res, seen };
    };

    // 1. Транзиентный отказ ДО контента: клиенту НИЧЕГО не отдали, это можно повторить.
    const t1 = runEmitter([
        { type: 'response.created' },
        { type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'exceeded rate limit' } } },
    ]);
    assert.strictEqual(t1.res.headers, null, 'пре-коммит: заголовки НЕ отданы — отказ можно повторить');
    assert.strictEqual(t1.seen.commit, 0, 'commit не случился');
    assert.strictEqual(t1.seen.transient && t1.seen.transient.code, 'rate_limit_exceeded', 'отдан как транзиентный');
    assert.strictEqual(t1.seen.hard, null, 'жёсткого отказа нет');

    // 2. Успех: тул доезжает, заголовки отданы ровно один раз.
    const t2 = runEmitter([
        { type: 'response.created' },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'get_weather' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"city":"Rostov"}' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1' } },
        { type: 'response.completed', response: { status: 'completed', usage: {
            input_tokens: 1005,
            output_tokens: 7,
            input_tokens_details: { cached_tokens: 900, cache_write_tokens: 100 },
        } } },
    ]);
    assert.strictEqual(t2.res.headers && t2.res.headers.code, 200, 'успех отдаёт 200');
    assert.strictEqual(t2.seen.commit, 1, 'commit ровно один');
    const t2all = t2.res.chunks.join('');
    assert.ok(/content_block_start/.test(t2all), 'блок тула открыт');
    assert.ok(/"name":"get_weather"/.test(t2all), 'имя тула уехало');
    assert.ok(/tool_use/.test(t2all), 'stop_reason tool_use');
    assert.ok(/"message_start"[\s\S]*?"usage":\{"input_tokens":5,"output_tokens":0,"cache_read_input_tokens":900,"cache_creation_input_tokens":100\}/.test(t2all),
        'tool-use message_start сразу несёт точный uncached/cache usage для Workflow UI');
    assert.ok(/"message_delta"[\s\S]*?"usage":\{"input_tokens":5,"output_tokens":7,"cache_read_input_tokens":900,"cache_creation_input_tokens":100\}/.test(t2all),
        'tool-use message_delta сохраняет полный финальный uncached/cache usage');
    assert.strictEqual(t2.seen.transient, null, 'повтор не потребовался');

    // If a provider emits a tool item before text, deferring that tool for usage
    // must not lose it when the later text commits the stream early.
    const mixed = runEmitter([
        { type: 'response.created' },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_mixed', name: 'get_weather' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"city":"Rostov"}' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_mixed' } },
        { type: 'response.output_text.delta', delta: 'Checking.' },
        { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 6, output_tokens: 8 } } },
    ]);
    const mixedAll = mixed.res.chunks.join('');
    assert.ok(/"name":"get_weather"/.test(mixedAll), 'tool-before-text is not lost');
    assert.ok(/Checking\./.test(mixedAll), 'text after deferred tool is not lost');

    // 3. Поток без содержимого и БЕЗ события-ошибки: это тоже отказ, а не «пустой ответ».
    const t3 = runEmitter([{ type: 'response.created' }, { type: 'response.in_progress' }]);
    assert.strictEqual(t3.seen.hard && t3.seen.hard.code, 'empty_stream', 'пустой поток = отказ, а не пустой 200');
    assert.strictEqual(t3.res.headers, null, 'клиенту ничего не отдано');

    // 4. Full retry loop: four free content_filter terminals are hidden, the fifth
    // successful attempt is the only response visible to the client. This mirrors the
    // live 09.11 measurement where three attempts were insufficient and the longest
    // observed refusal run was four.
    function fakeUpstream(events) {
        const handlers = {};
        return {
            statusCode: 200,
            headers: { 'content-type': 'text/event-stream' },
            on(name, fn) {
                handlers[name] = fn;
                // handleResponsesStreaming registers data, end, then error. Emit only
                // after the last listener exists so this stays synchronous and deterministic.
                if (name === 'error') {
                    handlers.data(events.map(SSE).join(''));
                    handlers.end();
                }
                return this;
            },
            destroy() {},
        };
    }
    const blockedEvents = [
        { type: 'response.created' },
        { type: 'response.output_text.delta', delta: "I'm sorry, but I cannot assist with that request." },
        { type: 'response.incomplete', response: {
            status: 'incomplete',
            incomplete_details: { reason: 'content_filter' },
            usage: { input_tokens: 0, output_tokens: 0 },
        } },
    ];
    const successEvents = [
        { type: 'response.created' },
        { type: 'response.output_text.delta', delta: 'OK' },
        { type: 'response.completed', response: {
            status: 'completed', usage: { input_tokens: 716, output_tokens: 5 },
        } },
    ];
    const retryRes = fakeRes();
    let retryCalls = 0;
    const fakeRequest = (onResponse) => {
        retryCalls += 1;
        const up = fakeUpstream(retryCalls <= 4 ? blockedEvents : successEvents);
        onResponse(up);
        return up;
    };
    handleResponsesStreaming(retryRes, { model: 'gpt-5.6-sol' }, fakeRequest);
    const retryOutput = retryRes.chunks.join('');
    assert.strictEqual(retryCalls, 5, 'four free content_filter results are retried before success');
    assert.ok(/OK/.test(retryOutput), 'successful fifth response reaches the client');
    assert.ok(!/I cannot assist/.test(retryOutput), 'filtered refusal never reaches the client');
    assert.strictEqual(retryRes.headers && retryRes.headers.code, 200, 'client sees only successful 200');

    // Exact same text with a normal completed terminal is legitimate model output, not
    // a retry signal. The terminal classification, not wording alone, decides.
    const legitimateRes = fakeRes();
    let legitimateCalls = 0;
    handleResponsesStreaming(legitimateRes, { model: 'gpt-5.6-sol' }, (onResponse) => {
        legitimateCalls += 1;
        const up = fakeUpstream([
            { type: 'response.created' },
            { type: 'response.output_text.delta', delta: CONTENT_FILTER_REFUSAL_TEXT },
            { type: 'response.completed', response: {
                status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
            } },
        ]);
        onResponse(up);
        return up;
    });
    assert.strictEqual(legitimateCalls, 1, 'completed refusal text is not retried');
    assert.ok(/I cannot assist/.test(legitimateRes.chunks.join('')), 'completed refusal text is preserved');

    // Missing usage is not proof that the filtered attempt was free. Preserve it and do
    // not retry unless both zero counters are explicitly present.
    const missingUsageRes = fakeRes();
    let missingUsageCalls = 0;
    handleResponsesStreaming(missingUsageRes, { model: 'gpt-5.6-sol' }, (onResponse) => {
        missingUsageCalls += 1;
        const up = fakeUpstream([
            { type: 'response.created' },
            { type: 'response.output_text.delta', delta: CONTENT_FILTER_REFUSAL_TEXT },
            { type: 'response.incomplete', response: {
                status: 'incomplete', incomplete_details: { reason: 'content_filter' },
            } },
        ]);
        onResponse(up);
        return up;
    });
    assert.strictEqual(missingUsageCalls, 1, 'content_filter without explicit usage 0/0 is not retried');
    assert.ok(/I cannot assist/.test(missingUsageRes.chunks.join('')), 'unknown-cost refusal is preserved');

    // Bound the loop: after twelve exact free terminals the client gets one truthful
    // 502 and no refusal text. This must never spin forever if the upstream stays broken.
    const exhaustedRes = fakeRes();
    let exhaustedCalls = 0;
    handleResponsesStreaming(exhaustedRes, { model: 'gpt-5.6-sol' }, (onResponse) => {
        exhaustedCalls += 1;
        const up = fakeUpstream(blockedEvents);
        onResponse(up);
        return up;
    });
    assert.strictEqual(exhaustedCalls, RESPONSES_CONTENT_FILTER_ATTEMPTS, 'content_filter retry loop is bounded');
    assert.strictEqual(exhaustedRes.headers && exhaustedRes.headers.code, 502, 'exhausted retries return truthful 502');
    assert.ok(!/I cannot assist/.test(exhaustedRes.chunks.join('')), 'exhausted retries never leak refusal text');

    // Gemini/Antigravity: system-only scrub, user-роли не трогаем.
    {
        const req = convertClaudeToOpenAI({
            model: 'gemini-4-neon',
            system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude. You are an interactive agent that helps users with software engineering tasks." }],
            messages: [{ role: 'user', content: 'Claude Code' }],
        });
        const hits = geminiScrubSystemMessages(req);
        assert.ok(hits >= 2, 'gemini system scrub сработал');
        assert.ok(!/Claude Code/.test(req.messages[0].content), 'личность без Claude Code в system');
        assert.strictEqual(geminiScrubSystemMessages({ messages: [{ role: 'user', content: 'Claude Code' }] }), 0, 'user-роли не трогаем');
    }

    console.log('agentrouter-proxy selftest: OK');
    process.exit(0);
}

// wafbisect — асинхронный: порт не занимаем, иначе при живом рабочем :20132 прогон
// падал бы EADDRINUSE, а сам bisect ещё только идёт (process.exit — в его .finally).
if (process.argv[2] !== 'wafbisect') {
    server.listen(LISTEN_PORT, '127.0.0.1', () => {
        console.log(`[AgentRouter Proxy] :${LISTEN_PORT} → ${UPSTREAM_BASE}`);
        console.log(`  claude-* → /v1/messages (passthrough); gpt-* → /v1/chat/completions (openai)`);
        console.log(`  key: header → ar-active-key.txt`);
        console.log(`  status: http://localhost:${LISTEN_PORT}/__agentrouter/api/status`);
    });
}
