#!/usr/bin/env node
'use strict';
// Xingchi: 429 `Upstream rate limit exceeded` ретраится другим ключом пула,
// липкий спред держит диалог на одном ключе и переселяет его после 429.
// Изолированный keepalive + loopback-апстрим, живых площадок не трогаем.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PROXY = path.join(ROOT, 'routing', 'keepalive-proxy.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-xc-spread-'));
const SECRET = path.join(TMP, 'local-hop.key');
const localHopAuth = require(path.join(ROOT, 'routing', 'lib', 'local-hop-auth.js'))
    .createLocalHopAuth({ secretFile: SECRET });
const ROUTE_AUTH = localHopAuth.token('frontdoor-to-keepalive');
const KEY_A = 'sk-fixture-key-a';
const KEY_B = 'sk-fixture-key-b';
const KEY_FILE = path.join(TMP, 'active-key.txt');
const SESSIONS = path.join(TMP, 'xc-sessions.json');

fs.writeFileSync(KEY_FILE, KEY_A + '\n', 'utf8');
fs.writeFileSync(SESSIONS, JSON.stringify({
    0: { id: 'xc_0', api_key: KEY_A, status: 'live', balance: 100, active: true },
    1: { id: 'xc_1', api_key: KEY_B, status: 'live', balance: 90, active: false },
}, null, 2));

function successSse(model) {
    return [
        'event: message_start',
        `data: ${JSON.stringify({ type: 'message_start', message: { model, content: [] } })}`,
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        '',
        'event: content_block_stop',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
    ].join('\n');
}

const seen = [];          // { session, key, body }
let rateLimitedKey = '';
let notFoundKey = '';
const upstream = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }] }));
        return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const body = JSON.parse(raw.toString('utf8'));
        const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        seen.push({ session: String(req.headers['x-session-id'] || ''), key, raw: raw.toString('utf8') });
        if (rateLimitedKey && key === rateLimitedKey) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end('{"error":{"message":"Upstream rate limit exceeded, please retry later","type":"rate_limit_error"}}');
            return;
        }
        if (notFoundKey && key === notFoundKey) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end('{"error":{"message":"Upstream request failed","type":"api_error"}}');
            return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(successSse(body.model));
    });
});

function ask(port, sessionId) {
    const payload = Buffer.from(JSON.stringify({
        model: 'gpt-6.3-astra', stream: true, max_tokens: 32,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply only OK.' }] }],
    }), 'utf8');
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port, method: 'POST', path: '/v1/messages', timeout: 10000,
            headers: {
                'content-type': 'application/json',
                'content-length': String(payload.length),
                'x-route-final': '1',
                'x-route-exact': '1',
                'x-session-id': sessionId,
                [localHopAuth.headerName]: ROUTE_AUTH,
            },
        }, res => {
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => resolve({ status: res.statusCode, body: b }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end(payload);
    });
}

const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    const port = await new Promise(resolve => upstream.listen(0, '127.0.0.1', () => resolve(upstream.address().port)));
    const proxyPort = await new Promise(resolve => {
        const s = http.createServer();
        s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    const child = spawn(process.execPath, [PROXY], {
        cwd: path.join(ROOT, 'routing'),
        env: {
            ...process.env,
            ABUSE_HUB_LOCAL_HOP_KEY_FILE: SECRET,
            HOME: TMP, USERPROFILE: TMP,
            PORT: String(proxyPort),
            UPSTREAM: `http://127.0.0.1:${port}`,
            KEY_FILE,
            SESSIONS_FILE: SESSIONS,
            CUSTOM_PROVIDER_ID: 'xingchi',
            LOCAL_EXACT_ADAPTER: '0',
            CONFIG_FILE: path.join(TMP, 'cfg.json'),
            LATENCY_FILE: path.join(TMP, 'lat.json'),
            EVENTS_FILE: path.join(TMP, 'ev.json'),
            KEEPALIVE_LOG_FILE: path.join(TMP, 'ka.log'),
            FAILDUMP_DIR: path.join(TMP, 'faildump'),
            MODELMAP_FILE: path.join(TMP, 'none-modelmap.json'),
            HAIKU_REMAP: '0', HEDGE_MS: '0', PRE_COMMIT_MS: '0',
            MAX_ATTEMPTS: '1', HOLD_MS: '0', RETRY_DELAY_MS: '50',
            PAID_SINGLE_KEY: '0', CATALOG_TTL_MS: '0', JSON_HOLD_MS: '0',
            EMPTY_STREAM_MS: '0', STALL_MS: '0',
        },
        stdio: 'ignore',
    });
    try {
        for (let i = 0; i < 100; i++) {
            try {
                const r = await fetch(`http://127.0.0.1:${proxyPort}/__keepalive/api/status`);
                await r.text();
                if (r.ok) break;
            } catch { /* not up yet */ }
            await wait(50);
        }

        // 1. Два диалога расходятся по разным ключам и залипают на них.
        let r1 = await ask(proxyPort, 'session-one');
        assert.equal(r1.status, 200, r1.body.slice(0, 200));
        let r2 = await ask(proxyPort, 'session-two');
        assert.equal(r2.status, 200, r2.body.slice(0, 200));
        const one = seen.filter(x => x.session === 'session-one').map(x => x.key);
        const two = seen.filter(x => x.session === 'session-two').map(x => x.key);
        assert.deepEqual(one, [KEY_A], 'первый диалог на ключе A');
        assert.deepEqual(two, [KEY_B], 'второй диалог ушёл на свободный ключ B, а не на тот же A');

        seen.length = 0;
        for (let i = 0; i < 3; i++) {
            const r = await ask(proxyPort, 'session-one');
            assert.equal(r.status, 200, r.body.slice(0, 200));
        }
        assert.deepEqual(seen.map(x => x.key), [KEY_A, KEY_A, KEY_A], 'диалог липнет к своему ключу');

        // 2. 429 «Upstream rate limit exceeded» с закреплённого ключа: повтор другим ключом,
        //    то же тело, а следующий запрос этой сессии уже стартует с нового ключа.
        rateLimitedKey = KEY_A;
        seen.length = 0;
        const rr = await ask(proxyPort, 'session-one');
        assert.equal(rr.status, 200, `после 429 должен быть 200, а не «Upstream request failed»: ${rr.body.slice(0, 200)}`);
        assert.match(rr.body, /"type":"message_stop"/, 'полный SSE-ответ после повтора');
        assert.deepEqual(seen.map(x => x.key), [KEY_A, KEY_B], 'пишем: 429 с A, повтор на B');
        assert.equal(seen[0].raw, seen[1].raw, 'тело повтора не изменилось');

        seen.length = 0;
        const after = await ask(proxyPort, 'session-one');
        assert.equal(after.status, 200, after.body.slice(0, 200));
        assert.deepEqual(seen.map(x => x.key), [KEY_B], 'диалог переселился на ключ B и липнет к нему');

        // 3. Transient 404 «Upstream request failed»: повтор другим ключом, а не
        //    model_not_found клиенту (23.12 Hermes получил HTTP 404 и сдался).
        rateLimitedKey = '';
        notFoundKey = KEY_B;
        seen.length = 0;
        const r404 = await ask(proxyPort, 'session-one');
        assert.equal(r404.status, 200, `после 404 должен быть 200: ${r404.body.slice(0, 200)}`);
        assert.match(r404.body, /"type":"message_stop"/, 'полный SSE-ответ после повтора 404');
        assert.deepEqual(seen.map(x => x.key), [KEY_B, KEY_A], 'пишем: 404 с B, повтор на A');
        assert.equal(seen[0].raw, seen[1].raw, 'тело повтора 404 не изменилось');

        notFoundKey = '';
        seen.length = 0;
        const after404 = await ask(proxyPort, 'session-one');
        assert.equal(after404.status, 200, after404.body.slice(0, 200));
        assert.deepEqual(seen.map(x => x.key), [KEY_A], 'после 404 диалог закрепился на ключе A');

        console.log('check-keepalive-xc-spread: PASS');
    } finally {
        child.kill();
        upstream.close();
        fs.rmSync(TMP, { recursive: true, force: true });
    }
})().catch(e => { console.error('check-keepalive-xc-spread: FAIL', e.stack || e.message); process.exitCode = 1; });
