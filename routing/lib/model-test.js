'use strict';
// ── Универсальный тест модели для вкладок хаба ─────────────────────────────────
// Раньше «▶ Тест» был только у Xingchi и JarvisAI (движок routing/lib/xingchi-model-test.js,
// жёстко протокол /v1/responses). Канон: кнопка «▶ Тест» у КАЖДОЙ модели на КАЖДОЙ
// вкладке провайдера; один запрос по кнопке, кеш 10 минут, без автотестов.
//
// Движок тот же (форма контракта `createXingchiModelTest`), но протокол выбирается по
// площадке: у New-API и большинства шлюзов есть /v1/messages; у FreeGG / KVOTUM / Odyssey /
// UncensoredLabs только OpenAI-путь (/v1/chat/completions через конвертер или нативно);
// у Xingchi / JarvisAI только /v1/responses. Пробуем заданный протокол, при 404/400/405
// (эндпоинта нет или не тот диалект) — следующий из списка fallback (только если он
// явно разрешён провайдеру).
const fs = require('node:fs');
const crypto = require('node:crypto');

const PROTOCOLS = {
    responses: (model, stream) => ({
        path: '/responses',
        body: { model, input: 'Reply only OK.', max_output_tokens: 64, stream, },
    }),
    messages: (model, stream) => ({
        path: '/messages',
        body: { model, max_tokens: 64, messages: [{ role: 'user', content: 'Reply only OK.' }], ...(stream ? { stream: true } : {}) },
    }),
    chat: (model, stream) => ({
        path: '/chat/completions',
        body: { model, max_tokens: 64, messages: [{ role: 'user', content: 'Reply only OK.' }], ...(stream ? { stream: true } : {}) },
    }),
};

function extractText(proto, body) {
    if (!body || typeof body !== 'object') return '';
    if (proto === 'responses') {
        if (body.output_text && typeof body.output_text === 'string') return body.output_text.trim();
        if (!Array.isArray(body.output)) return '';
        return body.output.filter(o => o && o.type === 'message')
            .flatMap(o => o.content || [])
            .filter(c => c && c.type === 'output_text')
            .map(c => c.text || '').join('').trim();
    }
    if (proto === 'messages') {
        if (!Array.isArray(body.content)) return '';
        return body.content.filter(b => b && b.type === 'text').map(b => b.text || '').join('').trim();
    }
    const ch = Array.isArray(body.choices) ? body.choices[0] : null;
    const c = ch && ch.message ? ch.message.content : '';
    if (typeof c === 'string') return c.trim();
    if (Array.isArray(c)) return c.map(x => (x && typeof x.text === 'string' ? x.text : '')).join('').trim();
    return '';
}

// Разбор ответа: SSE (stream) или обычный JSON.
function parseUpstreamBody(proto, raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { body: null, text: '' };
    // SSE?
    let sseBody = null;
    if (/^(data:|event:)/m.test(trimmed)) {
        for (const line of trimmed.split('\n')) {
            const m = /^data:\s?(.*)$/.exec(line);
            if (!m || !m[1].trim() || m[1].trim() === '[DONE]') continue;
            let ev; try { ev = JSON.parse(m[1]); } catch { continue; }
            if (ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') {
                sseBody = ev.response || ev;
            }
            // Anthropic messages SSE
            else if (proto === 'messages' && ev.type === 'message_start') { sseBody = sseBody || { content: [] }; }
            else if (proto === 'messages' && ev.type === 'content_block_delta' && ev.delta && typeof ev.delta.text === 'string') {
                sseBody = sseBody || { content: [] };
                const idx = Number(ev.index) || 0;
                sseBody.content[idx] = sseBody.content[idx] || { type: 'text', text: '' };
                sseBody.content[idx].text += ev.delta.text;
            }
            // OpenAI chat SSE
            else if (proto === 'chat' && ev.choices && ev.choices[0]) {
                const d = ev.choices[0].delta || ev.choices[0].message || {};
                sseBody = sseBody || { choices: [{ message: { content: '' } }] };
                if (typeof d.content === 'string') sseBody.choices[0].message.content += d.content;
            }
        }
    }
    let body = sseBody;
    if (!body) { try { body = JSON.parse(trimmed); } catch { body = null; } }
    return { body, text: extractText(proto, body) };
}

function createModelTest({
    accounts, cacheFile, baseUrl,
    headers = {},
    protocols = ['messages', 'chat'],
    stream = false,
    fetchImpl = fetch, now = Date.now, timeoutMs = 60000,
    accountKey = a => a && a.api_key,
    scopeOf = row => String(row && row.id || row && row.api_key || ''),
}) {
    const pending = new Map();
    const ttlMs = 600000;
    const account = id => {
        const row = accounts().find(a => String(a.id) === String(id)) || accounts().find(a => String(a.api_key) === String(id));
        if (!row) throw new Error('account with API key required');
        if (typeof accountKey(row) !== 'string' || !accountKey(row)) throw new Error('account with API key required');
        return row;
    };
    const identity = row => crypto.createHash('sha256').update(JSON.stringify([scopeOf(row), accountKey(row)])).digest('hex');
    function load() {
        try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); }
        catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
    }
    function read(id) {
        const row = account(id), data = load()[identity(row)] || {};
        return { accountId: id, ttlMs, results: Object.fromEntries(Object.entries(data).map(([model, result]) =>
            [model, { ...result, stale: now() - result.checkedAt >= ttlMs }])) };
    }
    async function test(id, model) {
        if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,150}$/.test(model)) throw new Error('invalid model');
        if (/^gpt-image-|^dall-e|^imagen-|^flux|^midjourney/i.test(model)) throw new Error('text models only');
        const row = { ...account(id) }, apiKey = accountKey(row), scope = identity(row), token = JSON.stringify([scope, model]);
        if (pending.has(token)) return pending.get(token);
        const run = (async () => {
            const start = now();
            let status = 'error', httpStatus = null, error = '';
            const tried = [];
            const headerSet = typeof headers === 'function' ? headers(row) : headers;
            const chain = typeof protocols === 'function' ? protocols(model) : protocols;
            const list = Array.isArray(chain) && chain.length ? chain : ['messages'];
            for (const proto of list) {
                const spec = PROTOCOLS[proto](model, stream);
                if (!spec) { tried.push(proto + ':skip'); continue; }
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                let retryNext = false;
                try {
                    const response = await fetchImpl(`${baseUrl}${spec.path}`, {
                        method: 'POST', signal: controller.signal,
                        headers: { ...headerSet, 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey },
                        body: JSON.stringify(spec.body),
                    });
                    httpStatus = response.status;
                    const raw = await response.text();
                    const parsed = parseUpstreamBody(proto, raw);
                    const body = parsed.body;
                    const text = parsed.text;
                    const explicitError = body && body.error ? String((body.error && body.error.message) || JSON.stringify(body.error)) : '';
                    const okStatus = response.ok && body && text && !explicitError && (!body.status || body.status === 'completed');
                    if (okStatus) { status = 'ok'; error = ''; tried.push(proto + ':ok'); break; }
                    // Тот же смысл, что у prоба: эндпоинт отсутствует/не тот диалект — пробуем
                    // следующий протокол; иначе фиксируем ошибку и выходим.
                    const wrongEndpoint = [404, 405].includes(response.status)
                        || (response.status === 400 && /please use|\/v1\/responses|unsupported_endpoint|not support|not configured for any group|use \/v1/i.test(explicitError || raw.slice(0, 400)));
                    error = explicitError || (!response.ok ? `HTTP ${response.status}` : 'no completed text response');
                    if (wrongEndpoint && list.length > 1) { retryNext = true; tried.push(proto + ':' + response.status); }
                    else { tried.push(proto + ':' + httpStatus); break; }
                } catch (e) {
                    error = controller.signal.aborted ? 'timeout' : String(e.message);
                    tried.push(proto + ':err');
                    break;
                } finally { clearTimeout(timer); }
                if (!retryNext) break;
            }
            if (status !== 'ok') error = error || 'no completed text response';
            // Do not persist upstream credentials.
            error = String(error).split(apiKey).join('[redacted]').replace(/sk-[\w-]+/g, '[redacted]').slice(0, 240);
            const result = { status, httpStatus, error, checkedAt: now(), latencyMs: Math.max(0, now() - start), protocol: tried.length ? tried[tried.length - 1].split(':')[0] : null };
            const data = load();
            data[scope] = { ...(data[scope] || {}), [model]: result };
            const temp = `${cacheFile}.${process.pid}.tmp`;
            fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
            fs.renameSync(temp, cacheFile);
            return { ...result, stale: false };
        })();
        pending.set(token, run);
        try { return await run; } finally { pending.delete(token); }
    }
    return { read, test };
}

module.exports = { createModelTest, PROTOCOLS };
