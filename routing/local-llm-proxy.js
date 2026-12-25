#!/usr/bin/env node
'use strict';
/*
 * local-llm-proxy.js - локальный шлюз хаба (:20332) перед движком Strata (:20333).
 *
 * Задачи:
 *   1. Принять Anthropic-запросы от Front Door (:20100) для префикса `local/<model>`
 *      (и Claude Code, и OpenCode/Hermes через Bifrost -> Front Door callback).
 *   2. Если включена жёсткая пауза (`paused: true` в `routing/local-llm.json`), мгновенно
 *      ответить `503` с кодом `local_llm_paused` («Локальная LLM на паузе»), не будя Strata.
 *   3. Если эндпоинт настроен на `protocol: 'messages'` (Strata поддерживает Anthropic API
 *      из коробки), проксировать `/v1/messages` напрямую с подстановкой модели/ключа.
 *   4. Если эндпоинт настроен на `protocol: 'chat'` (внешний OpenAI-only сервер), перевести
 *      Anthropic `/v1/messages` -> OpenAI `/v1/chat/completions` (stream и non-stream, tools).
 *   5. Отвечать на `/__keepalive/api/status`, `/health` и `/__drain` для совместимости с
 *      `keepaliveBring`, `Health` и `lifecycle.js`.
 */

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { chatUsageToAnthropic } = require('./lib/usage-normalize.js');
const {
    DEFAULT_PROXY_PORT,
    DEFAULT_STATE_FILE,
    PAUSED_ERROR_CODE,
    PAUSED_ERROR_MESSAGE,
    readState,
} = require('./lib/local-llm-engine.js');

const PORT = Number(process.env.PORT || process.env.LOCAL_LLM_PROXY_PORT || DEFAULT_PROXY_PORT);
const STATE_FILE = process.env.LOCAL_LLM_STATE_FILE || DEFAULT_STATE_FILE;
const REQUEST_TIMEOUT_MS = Number(process.env.LOCAL_LLM_TIMEOUT_MS || 600000);
const STARTED_AT = Date.now();
const LF = String.fromCharCode(10);

let inflight = 0;
let draining = false;

function jsonRes(res, status, obj) {
    if (res.headersSent || res.destroyed) return;
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(buf.length),
        'cache-control': 'no-store',
    });
    res.end(buf);
}

function anthropicError(res, status, code, message) {
    return jsonRes(res, status, {
        type: 'error',
        error: {
            type: 'api_error',
            code,
            message,
        },
    });
}

function resolveEndpointForModel(state, requestedModel) {
    const clean = String(requestedModel || '').trim().replace(/\s*\[[^\]]*\]\s*$/, '');
    const bare = clean.toLowerCase().startsWith('local/') ? clean.slice(6) : clean;
    const endpoints = state.endpoints || [];
    const exact = endpoints.find(e => e.modelId === bare);
    if (exact) return { endpoint: exact, requestedBare: bare };
    const active = endpoints.find(e => e.id === state.activeId) || endpoints[0];
    return { endpoint: active, requestedBare: bare };
}

function targetWireModel(ep, requestedBare) {
    if (ep.wireModel) return ep.wireModel;
    if (!requestedBare || /^(?:claude[-_]|default$)/i.test(requestedBare)) return ep.modelId;
    return requestedBare;
}

// ── Anthropic <-> OpenAI Chat Completions (для OpenAI-only локальных движков) ──
function systemToText(system) {
    if (!system) return '';
    if (typeof system === 'string') return system;
    if (Array.isArray(system)) return system.filter(b => b && b.type === 'text').map(b => b.text).join(LF);
    return '';
}

function claudeToOpenAiBody(claudeReq, wireModel) {
    const messages = [];
    const sys = systemToText(claudeReq.system);
    if (sys) messages.push({ role: 'system', content: sys });

    for (const msg of (claudeReq.messages || [])) {
        if (!msg || !msg.role) continue;
        if (typeof msg.content === 'string') {
            messages.push({ role: msg.role, content: msg.content });
            continue;
        }
        if (!Array.isArray(msg.content)) continue;
        if (msg.role === 'assistant') {
            const textParts = [];
            const toolCalls = [];
            for (const b of msg.content) {
                if (!b) continue;
                if (b.type === 'text' && b.text) textParts.push(b.text);
                else if (b.type === 'tool_use' && b.name) {
                    toolCalls.push({
                        id: b.id || `call_${toolCalls.length + 1}`,
                        type: 'function',
                        function: {
                            name: b.name,
                            arguments: typeof b.input === 'string' ? b.input : JSON.stringify(b.input || {}),
                        },
                    });
                }
            }
            const outMsg = { role: 'assistant', content: textParts.length ? textParts.join(LF) : null };
            if (toolCalls.length) outMsg.tool_calls = toolCalls;
            messages.push(outMsg);
            continue;
        }
        // user messages (including tool_result)
        const userParts = [];
        for (const b of msg.content) {
            if (!b) continue;
            if (b.type === 'tool_result') {
                const text = typeof b.content === 'string'
                    ? b.content
                    : Array.isArray(b.content)
                        ? b.content.map(p => (p && p.type === 'text' ? p.text : JSON.stringify(p))).join(LF)
                        : String(b.content ?? '');
                messages.push({
                    role: 'tool',
                    tool_call_id: b.tool_use_id || 'call_1',
                    content: text,
                });
            } else if (b.type === 'text') {
                userParts.push({ type: 'text', text: b.text || '' });
            } else if (b.type === 'image' && b.source) {
                const url = b.source.type === 'base64'
                    ? `data:${b.source.media_type || 'image/png'};base64,${b.source.data}`
                    : b.source.url;
                if (url) userParts.push({ type: 'image_url', image_url: { url } });
            }
        }
        if (userParts.length === 1 && userParts[0].type === 'text') {
            messages.push({ role: 'user', content: userParts[0].text });
        } else if (userParts.length > 0) {
            messages.push({ role: 'user', content: userParts });
        }
    }

    const out = {
        model: wireModel,
        messages,
        stream: Boolean(claudeReq.stream),
        max_tokens: Number(claudeReq.max_tokens) || 4096,
    };
    if (typeof claudeReq.temperature === 'number') out.temperature = claudeReq.temperature;
    if (typeof claudeReq.top_p === 'number') out.top_p = claudeReq.top_p;
    if (Array.isArray(claudeReq.stop_sequences) && claudeReq.stop_sequences.length) out.stop = claudeReq.stop_sequences;
    if (out.stream) out.stream_options = { include_usage: true };

    if (Array.isArray(claudeReq.tools) && claudeReq.tools.length) {
        out.tools = claudeReq.tools.filter(t => t && t.name).map(t => ({
            type: 'function',
            function: {
                name: t.name,
                description: t.description || '',
                parameters: t.input_schema || { type: 'object', properties: {} },
            },
        }));
    }
    if (claudeReq.tool_choice) {
        const tc = claudeReq.tool_choice;
        if (tc.type === 'auto') out.tool_choice = 'auto';
        else if (tc.type === 'any') out.tool_choice = 'required';
        else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
    return out;
}

function mapStopReason(reason) {
    if (reason === 'length') return 'max_tokens';
    if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
    return 'end_turn';
}

function openAiToClaudeResponse(openaiResp, requestedModel) {
    const choice = (openaiResp.choices && openaiResp.choices[0]) || {};
    const msg = choice.message || {};
    const content = [];
    const reasoning = msg.reasoning_content || msg.reasoning || '';
    if (reasoning) content.push({ type: 'thinking', thinking: reasoning });
    if (msg.content) content.push({ type: 'text', text: String(msg.content) });
    for (const tc of (msg.tool_calls || [])) {
        let input = {};
        try { input = JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch { /* ignore */ }
        content.push({
            type: 'tool_use',
            id: tc.id || `toolu_${Date.now()}`,
            name: (tc.function && tc.function.name) || 'tool',
            input,
        });
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    return {
        id: openaiResp.id ? String(openaiResp.id).replace(/^chatcmpl/, 'msg') : `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: requestedModel,
        content,
        stop_reason: mapStopReason(choice.finish_reason),
        stop_sequence: null,
        usage: chatUsageToAnthropic(openaiResp.usage, { input_tokens: 1, output_tokens: 1 }, { zeroUsesFallback: true }),
    };
}

function sseWrite(res, event, data) {
    if (res.destroyed || res.writableEnded) return;
    res.write(`event: ${event}${LF}data: ${JSON.stringify(data)}${LF}${LF}`);
}

function pipeOpenAiStreamToClaude(upRes, clientRes, requestedModel) {
    clientRes.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
    });

    const msgId = `msg_${Date.now()}`;
    let started = false;
    let nextIdx = 0;
    let thinkIdx = null;
    let textIdx = null;
    const toolBlocks = new Map();
    let stopReason = 'end_turn';
    let usage = { input_tokens: 0, output_tokens: 0 };

    function ensureStart() {
        if (started) return;
        started = true;
        sseWrite(clientRes, 'message_start', {
            type: 'message_start',
            message: {
                id: msgId,
                type: 'message',
                role: 'assistant',
                model: requestedModel,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 },
            },
        });
    }
    function closeThink() {
        if (thinkIdx === null) return;
        sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: thinkIdx });
        thinkIdx = null;
    }
    function closeText() {
        if (textIdx === null) return;
        sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: textIdx });
        textIdx = null;
    }

    const decoder = new StringDecoder('utf8');
    let buffer = '';

    function handlePayload(payload) {
        if (!payload || payload === '[DONE]') return;
        let chunk;
        try { chunk = JSON.parse(payload); } catch { return; }
        if (chunk.usage) {
            usage = chatUsageToAnthropic(chunk.usage, usage, { zeroUsesFallback: true });
        }
        const choice = chunk.choices && chunk.choices[0];
        if (!choice) return;
        ensureStart();
        const delta = choice.delta || {};
        const reasoning = delta.reasoning_content || delta.reasoning || '';
        if (reasoning) {
            if (thinkIdx === null) {
                closeText();
                thinkIdx = nextIdx++;
                sseWrite(clientRes, 'content_block_start', {
                    type: 'content_block_start',
                    index: thinkIdx,
                    content_block: { type: 'thinking', thinking: '' },
                });
            }
            sseWrite(clientRes, 'content_block_delta', {
                type: 'content_block_delta',
                index: thinkIdx,
                delta: { type: 'thinking_delta', thinking: reasoning },
            });
        }
        if (delta.content) {
            closeThink();
            if (textIdx === null) {
                textIdx = nextIdx++;
                sseWrite(clientRes, 'content_block_start', {
                    type: 'content_block_start',
                    index: textIdx,
                    content_block: { type: 'text', text: '' },
                });
            }
            sseWrite(clientRes, 'content_block_delta', {
                type: 'content_block_delta',
                index: textIdx,
                delta: { type: 'text_delta', text: delta.content },
            });
        }
        for (const tc of (delta.tool_calls || [])) {
            closeThink();
            closeText();
            const key = Number.isInteger(tc.index) ? tc.index : 0;
            let entry = toolBlocks.get(key);
            if (!entry) {
                entry = { index: nextIdx++ };
                toolBlocks.set(key, entry);
                sseWrite(clientRes, 'content_block_start', {
                    type: 'content_block_start',
                    index: entry.index,
                    content_block: {
                        type: 'tool_use',
                        id: tc.id || `toolu_${Date.now()}_${key}`,
                        name: (tc.function && tc.function.name) || 'tool',
                        input: {},
                    },
                });
            }
            if (tc.function && tc.function.arguments) {
                sseWrite(clientRes, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: entry.index,
                    delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
                });
            }
        }
        if (choice.finish_reason) stopReason = mapStopReason(choice.finish_reason);
    }

    upRes.on('data', chunk => {
        buffer += decoder.write(chunk);
        let nl;
        while ((nl = buffer.indexOf(LF)) >= 0) {
            let line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (line.endsWith(String.fromCharCode(13))) line = line.slice(0, -1);
            if (line.startsWith('data:')) handlePayload(line.slice(5).trim());
        }
    });
    upRes.on('end', () => {
        buffer += decoder.end();
        if (buffer.trim().startsWith('data:')) handlePayload(buffer.trim().slice(5).trim());
        ensureStart();
        closeThink();
        closeText();
        for (const entry of toolBlocks.values()) {
            sseWrite(clientRes, 'content_block_stop', { type: 'content_block_stop', index: entry.index });
        }
        sseWrite(clientRes, 'message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: usage.output_tokens || 1 },
        });
        sseWrite(clientRes, 'message_stop', { type: 'message_stop' });
        if (!clientRes.writableEnded) clientRes.end();
    });
    upRes.on('error', () => {
        if (!clientRes.destroyed) clientRes.destroy();
    });
}

function buildUpstreamUrl(baseUrl, suffix) {
    let cleanBase = String(baseUrl || '');
    while (cleanBase.endsWith('/')) cleanBase = cleanBase.slice(0, -1);
    if (cleanBase.endsWith('/v1') && suffix.startsWith('/v1/')) {
        return new URL(cleanBase + suffix.slice(3));
    }
    if (cleanBase.endsWith('/v1') && suffix === '/v1') {
        return new URL(cleanBase);
    }
    return new URL(cleanBase + suffix);
}

function forwardMessagesNative(req, res, ep, parsedBody, wireModel) {
    const targetUrl = buildUpstreamUrl(ep.baseUrl, req.url.startsWith('/v1/') ? req.url : `/v1${req.url}`);
    const payload = Buffer.from(JSON.stringify({ ...parsedBody, model: wireModel }), 'utf8');
    const client = targetUrl.protocol === 'https:' ? https : http;
    const headers = {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        accept: req.headers.accept || 'application/json',
        'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
    };
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
    if (ep.apiKey) {
        headers.authorization = `Bearer ${ep.apiKey}`;
        headers['x-api-key'] = ep.apiKey;
    } else {
        headers['x-api-key'] = 'local';
    }

    const upReq = client.request({
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname === 'localhost' ? '127.0.0.1' : targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        method: 'POST',
        path: targetUrl.pathname + targetUrl.search,
        headers,
        timeout: REQUEST_TIMEOUT_MS,
    }, upRes => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
        upRes.on('error', () => { if (!res.destroyed) res.destroy(); });
    });

    upReq.on('timeout', () => upReq.destroy(new Error('timeout')));
    upReq.on('error', err => {
        const down = ['ECONNREFUSED', 'ECONNRESET', 'EACCES', 'ETIMEDOUT'].includes(err.code);
        const msg = down
            ? `Локальный LLM-сервер (${ep.displayName} · ${ep.baseUrl}) не запущен. Нажмите «Запустить» на вкладке «Локальные LLM» (:8200).`
            : `Ошибка локального LLM-сервера: ${err.message}`;
        anthropicError(res, 503, down ? 'local_llm_stopped' : 'upstream_unavailable', msg);
    });
    res.on('close', () => {
        if (!res.writableEnded) upReq.destroy();
    });
    upReq.end(payload);
}

function forwardMessagesViaOpenAiChat(req, res, ep, parsedBody, wireModel) {
    const targetUrl = buildUpstreamUrl(ep.baseUrl, '/v1/chat/completions');
    const openAiBody = claudeToOpenAiBody(parsedBody, wireModel);
    const payload = Buffer.from(JSON.stringify(openAiBody), 'utf8');
    const client = targetUrl.protocol === 'https:' ? https : http;
    const headers = {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        accept: openAiBody.stream ? 'text/event-stream' : 'application/json',
    };
    if (ep.apiKey) headers.authorization = `Bearer ${ep.apiKey}`;

    const upReq = client.request({
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname === 'localhost' ? '127.0.0.1' : targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        method: 'POST',
        path: targetUrl.pathname + targetUrl.search,
        headers,
        timeout: REQUEST_TIMEOUT_MS,
    }, upRes => {
        const status = upRes.statusCode || 502;
        if (status < 200 || status >= 300) {
            const chunks = [];
            upRes.on('data', c => chunks.push(c));
            upRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let msg = `HTTP ${status}`;
                try {
                    const j = JSON.parse(raw);
                    msg = (j && j.error && (j.error.message || j.error)) || msg;
                } catch { if (raw) msg = raw.slice(0, 240); }
                anthropicError(res, status >= 400 && status < 600 ? status : 502, 'upstream_error', String(msg));
            });
            return;
        }
        if (openAiBody.stream) {
            pipeOpenAiStreamToClaude(upRes, res, parsedBody.model || wireModel);
            return;
        }
        const chunks = [];
        upRes.on('data', c => chunks.push(c));
        upRes.on('end', () => {
            try {
                const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                jsonRes(res, 200, openAiToClaudeResponse(j, parsedBody.model || wireModel));
            } catch (e) {
                anthropicError(res, 502, 'invalid_upstream_json', `Некорректный JSON от локального сервера: ${e.message}`);
            }
        });
    });

    upReq.on('timeout', () => upReq.destroy(new Error('timeout')));
    upReq.on('error', err => {
        const down = ['ECONNREFUSED', 'ECONNRESET', 'EACCES', 'ETIMEDOUT'].includes(err.code);
        const msg = down
            ? `Локальный LLM-сервер (${ep.displayName} · ${ep.baseUrl}) не запущен. Нажмите «Запустить» на вкладке «Локальные LLM» (:8200).`
            : `Ошибка локального LLM-сервера: ${err.message}`;
        anthropicError(res, 503, down ? 'local_llm_stopped' : 'upstream_unavailable', msg);
    });
    res.on('close', () => {
        if (!res.writableEnded) upReq.destroy();
    });
    upReq.end(payload);
}

function maybeExitAfterDrain() {
    if (draining && inflight <= 0) {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 300).unref();
    }
}

const server = http.createServer((req, res) => {
    const pathname = String(req.url || '/').split('?')[0];

    if (req.method === 'POST' && pathname === '/__drain') {
        draining = true;
        jsonRes(res, 200, { ok: true, inflight });
        setImmediate(maybeExitAfterDrain);
        return;
    }

    if (req.method === 'GET' && (pathname === '/__keepalive/api/status' || pathname === '/health')) {
        const st = readState(STATE_FILE);
        const active = st.endpoints.find(e => e.id === st.activeId) || st.endpoints[0];
        return jsonRes(res, 200, {
            ok: true,
            status: 'ok',
            role: 'local-llm-proxy',
            pid: process.pid,
            port: PORT,
            uptime_ms: Date.now() - STARTED_AT,
            paused: st.paused,
            activeEndpoint: active ? { id: active.id, engine: active.engine, baseUrl: active.baseUrl, modelId: active.modelId } : null,
        });
    }

    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
        const st = readState(STATE_FILE);
        return jsonRes(res, 200, {
            object: 'list',
            data: (st.endpoints || []).map(ep => ({
                id: ep.modelId,
                object: 'model',
                created: Math.floor(STARTED_AT / 1000),
                owned_by: ep.engine || 'local',
            })),
        });
    }

    if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            return jsonRes(res, 200, { input_tokens: Math.max(1, Math.ceil(raw.length / 4)) });
        });
        return;
    }

    if (req.method === 'POST' && (pathname === '/v1/messages' || pathname === '/v1/chat/completions')) {
        inflight += 1;
        res.on('close', () => {
            inflight = Math.max(0, inflight - 1);
            maybeExitAfterDrain();
        });

        const chunks = [];
        let bytes = 0;
        req.on('data', c => {
            bytes += c.length;
            if (bytes <= 64 * 1024 * 1024) chunks.push(c);
        });
        req.on('end', () => {
            if (bytes > 64 * 1024 * 1024) {
                return anthropicError(res, 413, 'payload_too_large', 'Тело запроса слишком велико.');
            }
            const st = readState(STATE_FILE);
            if (st.paused) {
                return anthropicError(res, 503, PAUSED_ERROR_CODE, PAUSED_ERROR_MESSAGE);
            }
            let parsed;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
            catch { return anthropicError(res, 400, 'invalid_request', 'Ожидался JSON.'); }

            const { endpoint, requestedBare } = resolveEndpointForModel(st, parsed.model);
            if (!endpoint) {
                return anthropicError(res, 503, 'local_llm_unconfigured', 'Локальный эндпоинт не настроен.');
            }
            const wireModel = targetWireModel(endpoint, requestedBare);
            if (pathname === '/v1/chat/completions') {
                return forwardMessagesNative(req, res, endpoint, parsed, wireModel);
            }
            if (endpoint.protocol === 'chat') {
                return forwardMessagesViaOpenAiChat(req, res, endpoint, parsed, wireModel);
            }
            return forwardMessagesNative(req, res, endpoint, parsed, wireModel);
        });
        return;
    }

    jsonRes(res, 404, { ok: false, error: `Неизвестный маршрут local-llm-proxy: ${req.method} ${pathname}` });
});

if (require.main === module) {
    server.listen(PORT, '127.0.0.1', () => {
        console.log(`[local-llm-proxy] listening on http://127.0.0.1:${PORT}`);
    });
}

module.exports = { server, claudeToOpenAiBody, openAiToClaudeResponse, buildUpstreamUrl };
