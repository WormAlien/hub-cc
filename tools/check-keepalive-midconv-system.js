#!/usr/bin/env node
'use strict';
// check-keepalive-midconv-system.js — регресс на вынимание mid-conversation system.
//
// Живой случай 12.12.2026: владелец переключил Claude Code на Malibu и получил на каждом
// ходу `400 messages[1].role must be user or assistant`. Причина не в хабе: Claude Code
// 2.1.270 по beta `mid-conversation-system-2026-04-07` кладёт инструкции ВНУТРЬ
// `messages[]` элементами `{role:"system"}`. Настоящий Anthropic это принимает, сторонние
// шлюзы — нет. Keepalive теперь вынимает такие элементы и приклеивает их текст в конец
// top-level `system`, но ТОЛЬКО когда апстрим не Anthropic.
//
// Что проверяем на подставном апстриме (сеть не нужна, живой провайдер не зовётся):
//   1. mid-conv system уезжает из messages[] в system — до апстрима доходит чистое тело;
//   2. порядок ролей и чередование остаются валидными (никаких двух user подряд);
//   3. tools/max_tokens/stream не страдают;
//   4. claude-модель НЕ спасает от конвертации, если апстрим не Anthropic (дыра первой
//      редакции гейта: у Malibu в каталоге свои claude-opus-5.5 / claude-sonnet-5.5);
//   5. тело без mid-conv system уходит байт в байт (лишних правок нет).
//
// Запуск: node tools/check-keepalive-midconv-system.js

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PROXY = path.join(ROOT, 'routing/keepalive-proxy.js');
const SCRATCH = process.env.KEEPALIVE_TEST_SCRATCH
    || (process.platform === 'win32'
        ? path.join(os.homedir(), 'AppData/Local/hermes/cache/scratch')
        : path.join(os.homedir(), '.cache/hermes/scratch'));
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = SCRATCH;
fs.mkdirSync(SCRATCH, { recursive: true });
const TMP = fs.mkdtempSync(path.join(SCRATCH, 'keepalive-midconv-'));

// Локальный hop-ключ: без него keepalive не доверяет `x-route-final`, и exactMode не
// включится — а именно на нём живёт боевой путь Claude Code.
const LOCAL_HOP_SECRET = path.join(TMP, 'abuse-hub-local-hop.key');
const localHopAuth = require(path.join(ROOT, 'routing', 'lib', 'local-hop-auth.js'))
    .createLocalHopAuth({ secretFile: LOCAL_HOP_SECRET });
const localHop = { headerName: localHopAuth.headerName, value: localHopAuth.token('frontdoor-to-keepalive') };

let pass = 0;
const fails = [];
function ok(name) { pass += 1; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
function bad(name, why) { fails.push(`${name}: ${why}`); console.log(`  \x1b[31m✗\x1b[0m ${name}\n      ${why}`); }
function t(name, fn) {
    try { const r = fn(); if (r === true || r === undefined) ok(name); else bad(name, String(r)); }
    catch (e) { bad(name, e.message); }
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

async function freePort() {
    const server = http.createServer();
    const port = await listen(server);
    await new Promise(r => server.close(r));
    return port;
}

async function waitForProxy(port, child, stderr) {
    for (let i = 0; i < 120; i += 1) {
        if (child.exitCode !== null) throw new Error(`keepalive exited early: ${stderr()}`);
        try {
            const r = await fetch(`http://127.0.0.1:${port}/__keepalive/api/status`, { signal: AbortSignal.timeout(250) });
            if (r.ok) return;
        } catch { /* not ready */ }
        await wait(40);
    }
    throw new Error(`keepalive did not start: ${stderr()}`);
}

function sse(model) {
    return [
        'event: message_start',
        `data: ${JSON.stringify({ type: 'message_start', message: { model, content: [] } })}`,
        '', 'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}', '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}', '',
        'event: content_block_stop', 'data: {"type":"content_block_stop","index":0}', '',
        'event: message_delta', 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}', '',
        'event: message_stop', 'data: {"type":"message_stop"}', '', '',
    ].join('\n');
}

// Один запрос к keepalive; апстрим записанно всё, что до него доехало.
// `exact` — БОЕВОЙ путь Claude Code: front door на локальный бэкенд ставит
// `x-route-final:1` + `x-route-exact:1` (exactBackendHeaders), и только с ними keepalive
// включает exactMode. Первая редакция теста их не ставила — и не поймала, что фикс молчит
// именно на этом пути (живой `400` у владельца при зелёном тесте).
function send(port, body, { exact = false } = {}) {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { 'content-type': 'application/json', 'content-length': String(payload.length), 'x-api-key': 'dummy' };
    if (exact) {
        headers['x-route-final'] = '1';
        headers['x-route-exact'] = '1';
        headers[localHop.headerName] = localHop.value;
    }
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
            timeout: 12000, headers,
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('timeout', () => req.destroy(new Error('fixture request timed out')));
        req.on('error', reject);
        req.end(payload);
    });
}

const CASES = {
    // ровно та форма, на которой умер живой запрос
    middle: {
        model: 'glm-5.3-flash-uncensored', max_tokens: 32000, stream: true,
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: {} } }],
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'first question' }] },
            { role: 'system', content: [{ type: 'text', text: 'MIDDLE INSTRUCTION: be terse' }] },
            { role: 'user', content: [{ type: 'text', text: 'say hi' }] },
        ],
    },
    // claude-имя модели при НЕ-Anthropic апстриме — дыра первой редакции гейта
    claudeNamed: {
        model: 'claude-opus-5.5', max_tokens: 16,
        messages: [
            { role: 'user', content: 'hi' },
            { role: 'system', content: 'be terse' },
            { role: 'user', content: 'q' },
        ],
    },
    // контроля ради: mid-conv system нет — тело обязано уехать как есть
    clean: {
        model: 'glm-5.3-flash-uncensored', max_tokens: 16, system: 'base',
        messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q' }],
    },
};

async function run() {
    const seen = [];
    const upstream = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try { json = JSON.parse(raw); } catch { /* не JSON — фиксируем как есть */ }
            seen.push({ raw, json });
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(sse((json && json.model) || 'x'));
        });
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await freePort();
    const keyFile = path.join(TMP, 'key.txt');
    fs.writeFileSync(keyFile, 'sk-' + 'a'.repeat(48) + '\n', 'utf8');

    let child = null;
    let stderrText = '';
    try {
        child = spawn(process.execPath, [PROXY], {
            cwd: path.join(ROOT, 'routing'),
            env: {
                ...process.env,
                HOME: TMP, USERPROFILE: TMP,
                PORT: String(proxyPort),
                UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
                KEY_FILE: keyFile,
                ABUSE_HUB_LOCAL_HOP_KEY_FILE: LOCAL_HOP_SECRET,
                KEEPALIVE_LOG_FILE: path.join(TMP, 'keepalive.log'),
                CONFIG_FILE: path.join(TMP, 'keepalive-config.json'),
                MODELMAP_FILE: path.join(TMP, 'modelmap.json'),
                MAX_ATTEMPTS: '1', MAX_HEDGES: '0',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        child.stderr.on('data', d => { stderrText += String(d); });
        await waitForProxy(proxyPort, child, () => stderrText);

        // 1-3. Основной случай: mid-conv system в середине истории.
        const r1 = await send(proxyPort, CASES.middle);
        const up1 = seen[seen.length - 1];
        t('mid-conv system вынимается из messages[]', () => {
            if (r1.status !== 200) return `клиент получил ${r1.status}: ${r1.body.slice(0, 160)}`;
            if (!up1 || !up1.json) return 'апстрим не получил JSON';
            const roles = (up1.json.messages || []).map(m => m.role);
            if (roles.includes('system')) return `system остался в messages: ${JSON.stringify(roles)}`;
            return true;
        });
        t('текст инструкции доезжает до top-level system', () => {
            const sys = up1.json && up1.json.system;
            const text = typeof sys === 'string' ? sys : Array.isArray(sys) ? sys.map(b => b.text || '').join('\n') : '';
            if (!/MIDDLE INSTRUCTION/.test(text)) return `в system нет инструкции: ${JSON.stringify(sys)}`;
            if (!/Claude Code/.test(text)) return 'исходный system потерян — инструкция не приклеена, а заменила';
            return true;
        });
        t('чередование ролей осталось валидным', () => {
            const msgs = up1.json.messages || [];
            if (!msgs.length) return 'messages пуст';
            for (let i = 0; i < msgs.length; i += 1) {
                if (!['user', 'assistant'].includes(msgs[i].role)) return `роль ${msgs[i].role} на ${i}`;
                if (i && msgs[i].role === msgs[i - 1].role) return `два ${msgs[i].role} подряд на ${i}`;
            }
            return true;
        });
        t('tools, max_tokens и stream не пострадали', () => {
            if (!Array.isArray(up1.json.tools) || up1.json.tools.length !== 1) return 'tools потеряны';
            if (up1.json.max_tokens !== 32000) return `max_tokens=${up1.json.max_tokens}`;
            if (up1.json.stream !== true) return 'stream потерян';
            return true;
        });

        // 4. Ключевая защита от регресса: claude-имя модели не отменяет конвертацию.
        const r2 = await send(proxyPort, CASES.claudeNamed);
        const up2 = seen[seen.length - 1];
        t('claude-имя модели при не-Anthropic апстриме тоже конвертируется', () => {
            if (r2.status !== 200) return `клиент получил ${r2.status}`;
            const roles = (up2.json.messages || []).map(m => m.role);
            if (roles.includes('system')) return `system остался в messages (${JSON.stringify(roles)}) — гейт снова смотрит на имя модели`;
            return true;
        });

        // 5. Чистое тело не трогаем.
        const r3 = await send(proxyPort, CASES.clean);
        const up3 = seen[seen.length - 1];
        t('тело без mid-conv system уходит без правок', () => {
            if (r3.status !== 200) return `клиент получил ${r3.status}`;
            const before = JSON.stringify(CASES.clean.messages);
            const after = JSON.stringify(up3.json.messages);
            if (before !== after) return `messages изменились:\n  было  ${before}\n  стало ${after}`;
            if (up3.json.system !== 'base') return `system изменился: ${JSON.stringify(up3.json.system)}`;
            return true;
        });

        // 6. 🔴 БОЕВОЙ ПУТЬ. Front door на локальный бэкенд ставит x-route-final+x-route-exact,
        // и на них exactMode=true. Первая редакция фикса проверяла `!exactMode` — то есть
        // молчала ровно там, где ходит Claude Code. Живой дефект: зелёный тест, `400` у владельца.
        const r4 = await send(proxyPort, CASES.middle, { exact: true });
        const up4 = seen[seen.length - 1];
        t('exactMode (путь front door) тоже конвертирует', () => {
            if (r4.status !== 200) return `клиент получил ${r4.status}: ${r4.body.slice(0, 160)}`;
            const roles = (up4.json.messages || []).map(m => m.role);
            if (roles.includes('system')) return `system остался в messages на боевом пути (${JSON.stringify(roles)})`;
            const sys = up4.json.system;
            const text = typeof sys === 'string' ? sys : Array.isArray(sys) ? sys.map(b => b.text || '').join('\n') : '';
            if (!/MIDDLE INSTRUCTION/.test(text)) return 'инструкция не доехала до system на боевом пути';
            return true;
        });
    } finally {
        if (child && child.exitCode === null) { child.kill(); await wait(300); }
        await new Promise(r => upstream.close(r));
    }
}

run().then(() => {
    console.log(`\ncheck-keepalive-midconv-system: ${pass} passed, ${fails.length} failed`);
    console.log(`evidence: ${TMP}`);
    if (fails.length) process.exitCode = 1;
}).catch(e => {
    console.error(`check-keepalive-midconv-system: FAILED TO RUN — ${e.message}`);
    process.exitCode = 1;
});
