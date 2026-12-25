#!/usr/bin/env node
'use strict';
/*
 * check-local-llm.js - сквозной регресс вкладки «Локальные LLM» (Strata :20333 / шлюз :20332):
 *   1. Контроллер и маршруты `/__switch/api/local-llm/*` (state, сохранение без утечки ключа,
 *      защита от стороннего Origin/LAN, старт управляемого mock-Strata на динамическом порту).
 *   2. Жёсткая пауза (`POST /pause` -> `POST /unload` у Strata + `503 local_llm_paused` на шлюзе
 *      без пробуждения Strata) и снятие паузы (`POST /resume` -> `POST /load` + рабочий ответ).
 *   3. Оба протокола шлюза (`messages` passthrough и `chat` -> Anthropic конвертация stream/non-stream).
 *   4. Публикация `local/<modelId>` в манифест API Gateway (`/openai/v1/models` и Claude picker).
 *   5. Инвариант `lifecycle.killPlan`: при `restart` движок Strata НЕ попадает в план убийства,
 *      при `stop` (`HUB.bat`) — попадает и гасится вместе со шлюзом.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const engineLib = require(path.join(ROOT, 'routing/lib/local-llm-engine.js'));
const { createLocalLlmController } = require(path.join(ROOT, 'routing/lib/local-llm-routes.js'));
const apiGateway = require(path.join(ROOT, 'routing/lib/api-gateway.js'));
const lifecycle = require(path.join(ROOT, 'routing/lifecycle.js'));

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const p = srv.address().port;
            srv.close(err => (err ? reject(err) : resolve(p)));
        });
    });
}

function httpCall(origin, pathname, { method = 'GET', body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(pathname, origin);
        const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
        const reqHeaders = { host: u.host, ...headers };
        if (payload !== null) {
            reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
            reqHeaders['content-length'] = String(payload.length);
        }
        const req = http.request({
            hostname: '127.0.0.1',
            port: u.port,
            method,
            path: u.pathname + u.search,
            headers: reqHeaders,
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = raw ? JSON.parse(raw) : null; } catch { /* SSE or plain */ }
                resolve({ status: res.statusCode, headers: res.headers, raw, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.end(payload);
        else req.end();
    });
}

test('Strata telemetry parser and RAM/VRAM budget verdicts work accurately', () => {
    const metrics = {
        requests: [
            { prompt_tokens: 4000, reused: 2000, prompt_ms: 1000, completion_tokens: 112, decode_ms: 1000, hit_rate: 0.742, pcie_share: 0.18 },
        ],
        totals: { requests: 9 },
    };
    const slots = [{ id: 0, state: 'processing', n_prompt_tokens: 16384 }];
    const parsed = engineLib.parseStrataMetrics(metrics, slots);
    assert.equal(parsed.outputTokPerSec, 112);
    assert.equal(parsed.promptTokPerSec, 2000);
    assert.equal(parsed.vramHitRatePct, 74.2);
    assert.equal(parsed.pcieSharePct, 18);
    assert.equal(parsed.busySlots, 1);
    assert.equal(parsed.activeContextTokens, 16384);
    assert.equal(parsed.requestsTotal, 9);

    const lowRam = engineLib.readHardwareMemory({
        endpoint: { ramBudgetGb: 18, vramBudgetGb: 7, vramReserveMib: 1024 },
        engineLoaded: false,
        osModule: { totalmem: () => 32 * 1024 ** 3, freemem: () => 8 * 1024 ** 3 },
        gpuReader: () => ({ available: true, name: 'RTX 2080 Ti', totalMib: 11264, usedMib: 3000, freeMib: 8264, totalGb: 11, usedGb: 2.9, freeGb: 8.1, usedPct: 27 }),
    });
    assert.equal(lowRam.budget.verdict, 'bad');
    assert.equal(lowRam.budget.ramDeficitGb, 10);

    const plentyRam = engineLib.readHardwareMemory({
        endpoint: { ramBudgetGb: 18, vramBudgetGb: 7, vramReserveMib: 1024 },
        engineLoaded: false,
        osModule: { totalmem: () => 32 * 1024 ** 3, freemem: () => 21 * 1024 ** 3 },
        gpuReader: () => ({ available: true, name: 'RTX 2080 Ti', totalMib: 11264, usedMib: 2500, freeMib: 8764, totalGb: 11, usedGb: 2.4, freeGb: 8.6, usedPct: 22 }),
    });
    assert.equal(plentyRam.budget.verdict, 'ok');
    assert.equal(plentyRam.budget.vramLowGuard, false);
});

test('Controller + Proxy E2E: save settings, start/pause/resume Strata, hard 503 block, messages & chat protocols', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-e2e-'));
    const stateFile = path.join(tmp, 'local-llm.json');
    const logDir = path.join(tmp, 'logs');
    const claudeDir = path.join(tmp, 'claude');
    const proxyPort = await freePort();
    const strataPort = await freePort();

    // Mock Strata server supporting /health, /metrics, /slots, /unload, /load, /v1/messages, /v1/chat/completions
    let strataLoaded = true;
    let unloadCalls = 0;
    let loadCalls = 0;
    let inferenceCalls = 0;

    const mockStrata = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        if (req.method === 'GET' && u === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ status: strataLoaded ? 'loaded' : 'unloaded', loaded: strataLoaded }));
        }
        if (req.method === 'GET' && u === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({
                object: 'list',
                data: [{ id: 'qwen4-35b-sc117-iq3-xxs', status: strataLoaded ? 'loaded' : 'unloaded' }],
            }));
        }
        if (req.method === 'GET' && u === '/metrics') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({
                requests: [{ prompt_tokens: 1024, reused: 0, prompt_ms: 800, completion_tokens: 96, decode_ms: 1000, hit_rate: 0.78 }],
                totals: { requests: inferenceCalls },
            }));
        }
        if (req.method === 'GET' && u === '/slots') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify([{ id: 0, state: 'idle', n_prompt_tokens: 0 }]));
        }
        if (req.method === 'POST' && u === '/unload') {
            unloadCalls += 1;
            strataLoaded = false;
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, loaded: false }));
        }
        if (req.method === 'POST' && u === '/load') {
            loadCalls += 1;
            strataLoaded = true;
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, loaded: true }));
        }
        if (req.method === 'POST' && u === '/v1/messages') {
            inferenceCalls += 1;
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'msg_strata_1',
                    type: 'message',
                    role: 'assistant',
                    model: body.model,
                    content: [{ type: 'text', text: `STRATA_NATIVE_OK:${body.model}` }],
                    stop_reason: 'end_turn',
                    usage: { input_tokens: 12, output_tokens: 6 },
                }));
            });
            return;
        }
        if (req.method === 'POST' && u === '/v1/chat/completions') {
            inferenceCalls += 1;
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (body.stream) {
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ id: 'chatcmpl_1', choices: [{ delta: { reasoning_content: 'think ' } }] })}

`);
                    res.write(`data: ${JSON.stringify({ id: 'chatcmpl_1', choices: [{ delta: { content: 'STREAM_CHAT_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}

`);
                    res.end(`data: [DONE]

`);
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'chatcmpl_1',
                    choices: [{ message: { role: 'assistant', content: `CHAT_OK:${body.model}` }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 9, completion_tokens: 5 },
                }));
            });
            return;
        }
        res.writeHead(404);
        res.end('{}');
    });

    await new Promise(r => mockStrata.listen(strataPort, '127.0.0.1', r));

    const ctrl = createLocalLlmController({
        stateFile,
        logDir,
        claudeDir,
        routingDir: tmp,
        proxyPort,
        detectInstall: () => ({ installed: false, executable: '' }),
        gpuReader: () => ({ available: true, name: 'RTX 2080 Ti', totalMib: 11264, usedMib: 3400, freeMib: 7864, totalGb: 11, usedGb: 3.3, freeGb: 7.7, usedPct: 30 }),
    });

    const dashServer = http.createServer((req, res) => {
        if (!ctrl.handle(req, res)) {
            res.writeHead(404);
            res.end('miss');
        }
    });
    await new Promise(r => dashServer.listen(0, '127.0.0.1', r));
    const dashOrigin = `http://127.0.0.1:${dashServer.address().port}`;
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

    try {
        // Foreign origin blocked
        const foreign = await httpCall(dashOrigin, '/__switch/api/local-llm/endpoint', {
            method: 'POST',
            headers: { origin: 'http://evil.example' },
            body: { port: strataPort },
        });
        assert.equal(foreign.status, 403);

        // Save endpoint pointing to mockStrata with an API key (verify key is never echoed back)
        const saved = await httpCall(dashOrigin, '/__switch/api/local-llm/endpoint', {
            method: 'POST',
            body: {
                port: strataPort,
                displayName: 'Qwen4 35B SC117',
                modelId: 'qwen4-35b-sc117-iq3-xxs',
                contextTokens: 65536,
                apiKey: 'sk-local-secret-9999',
                protocol: 'messages',
            },
        });
        assert.equal(saved.status, 200);
        assert.equal(saved.json.status, 'running');
        assert.equal(saved.json.endpoints[0].hasApiKey, true);
        assert.equal(saved.json.endpoints[0].apiKey, undefined);
        assert.ok(!saved.raw.includes('sk-local-secret-9999'), 'API key must not leak in state DTO');

        // Start proxy & run native Anthropic request through :proxyPort
        await ctrl.spawnProxy();
        const nativeRes = await httpCall(proxyOrigin, '/v1/messages', {
            method: 'POST',
            body: { model: 'qwen4-35b-sc117-iq3-xxs', max_tokens: 32, messages: [{ role: 'user', content: 'ping' }] },
        });
        assert.equal(nativeRes.status, 200);
        assert.equal(nativeRes.json.content[0].text, 'STRATA_NATIVE_OK:qwen4-35b-sc117-iq3-xxs');

        // Hard Pause (for Dota): unloads VRAM/RAM and blocks proxy with 503 local_llm_paused without hitting Strata
        const beforeCalls = inferenceCalls;
        const paused = await httpCall(dashOrigin, '/__switch/api/local-llm/pause', { method: 'POST', body: {} });
        assert.equal(paused.status, 200);
        assert.equal(paused.json.status, 'paused');
        assert.equal(unloadCalls, 1);
        assert.equal(strataLoaded, false);

        const blockedRes = await httpCall(proxyOrigin, '/v1/messages', {
            method: 'POST',
            body: { model: 'qwen4-35b-sc117-iq3-xxs', max_tokens: 32, messages: [{ role: 'user', content: 'wake?' }] },
        });
        assert.equal(blockedRes.status, 503);
        assert.equal(blockedRes.json.error.code, 'local_llm_paused');
        assert.match(blockedRes.json.error.message, /Локальная LLM на паузе/);
        assert.equal(inferenceCalls, beforeCalls, 'paused proxy must never forward to Strata');

        // Front Door public error helper recognizes local_llm_paused for both native and OpenAI clients
        const pubNative = apiGateway.makeA6apiPublicError('local_llm_paused', 'local/qwen4-35b-sc117-iq3-xxs', { native: true });
        assert.equal(pubNative.status, 503);
        assert.match(pubNative.body.error.message, /Локальная LLM на паузе/);

        // Resume: reloads model into Strata and serves requests again
        const resumed = await httpCall(dashOrigin, '/__switch/api/local-llm/resume', { method: 'POST', body: {} });
        assert.equal(resumed.status, 200);
        assert.equal(resumed.json.status, 'running');
        assert.equal(loadCalls, 1);
        assert.equal(strataLoaded, true);

        // Switch endpoint to OpenAI Chat protocol and verify both non-stream and SSE stream conversion
        await httpCall(dashOrigin, '/__switch/api/local-llm/endpoint', {
            method: 'POST',
            body: { id: saved.json.endpoints[0].id, protocol: 'chat', port: strataPort },
        });
        const chatNonStream = await httpCall(proxyOrigin, '/v1/messages', {
            method: 'POST',
            body: { model: 'qwen4-35b-sc117-iq3-xxs', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(chatNonStream.status, 200);
        assert.equal(chatNonStream.json.content[0].text, 'CHAT_OK:qwen4-35b-sc117-iq3-xxs');

        const chatStream = await httpCall(proxyOrigin, '/v1/messages', {
            method: 'POST',
            body: { model: 'qwen4-35b-sc117-iq3-xxs', stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'stream' }] },
        });
        assert.equal(chatStream.status, 200);
        assert.match(chatStream.raw, /thinking_delta/);
        assert.match(chatStream.raw, /STREAM_CHAT_OK/);
        assert.match(chatStream.raw, /event: message_stop/);
    } finally {
        await engineLib.httpJson(proxyOrigin, '/__drain', { method: 'POST', timeoutMs: 1000 });
        for (let i = 0; i < 15; i += 1) {
            const probe = await engineLib.httpJson(proxyOrigin, '/health', { timeoutMs: 250 });
            if (!probe.ok) break;
            await new Promise(r => setTimeout(r, 100));
        }
        dashServer.close();
        mockStrata.close();
        try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows log handle */ }
    }
});

test('Lifecycle restart spares Strata engine while HUB.bat stop terminates both proxy and engine', () => {
    const strataItem = {
        port: 20333,
        name: 'Локальные LLM движок',
        respawn: false,
        executable: 'C:/Strata/strata.exe',
        imageName: 'strata.exe',
        args: [],
    };
    const kids = [...lifecycle.children(), strataItem];
    const restartPorts = lifecycle.killPlan('restart', lifecycle.SERVICES, kids).map(x => x.port);
    const stopPlan = lifecycle.killPlan('stop', lifecycle.SERVICES, kids);
    const stopPorts = stopPlan.map(x => x.port);

    assert.equal(restartPorts.includes(20333), false, 'hub restart must NEVER kill loaded Strata model');
    assert.equal(restartPorts.includes(20332), false, 'hub restart leaves local-llm-proxy untouched');
    assert.equal(stopPorts.includes(20333), true, 'HUB.bat stop must include Strata engine');
    assert.equal(stopPorts.includes(20332), true, 'HUB.bat stop must include local-llm-proxy');
    const stopStrata = stopPlan.find(x => x.port === 20333);
    assert.ok(stopStrata && stopStrata.service && stopStrata.service.executable, 'executable descriptor preserved for ownership check on stop');
});

test('API Gateway accepts and publishes local/<modelId> into /models and Claude picker', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-gw-'));
    try {
        const backendsPath = path.join(tmp, 'backends.json');
        const manifestPath = path.join(tmp, 'api-gateway.json');
        const settingsPath = path.join(tmp, 'settings.json');
        fs.writeFileSync(backendsPath, JSON.stringify({
            version: 1,
            providers: {
                local: { upstream: 'http://127.0.0.1:20332', keyFile: null, modelmap: null, label: 'Локальные LLM' },
            },
            aliases: {},
        }));
        fs.writeFileSync(settingsPath, JSON.stringify({ env: {} }));

        const defaultManifestPath = path.join(tmp, 'api-gateway.default.json');
        fs.writeFileSync(defaultManifestPath, JSON.stringify({ version: 1, revision: 1, enabled: true, models: {} }));
        apiGateway.ensureLocalManifest({ defaultManifestPath, manifestPath, backendsPath });

        apiGateway.saveManifestAndPicker({
            manifestPath,
            backendsPath,
            settingsPath,
            expectedRevision: 1,
            draft: {
                enabled: true,
                models: {
                    'local/qwen4-35b-sc117-iq3-xxs': {
                        displayName: 'Qwen4 35B Local (SC117)',
                        claudeBehavesAs: 'claude-sonnet-4-6',
                        contextTokens: 65536,
                        outputTokens: 32000,
                        publishedAt: '2026-12-25T00:00:00.000Z',
                    },
                },
            },
        });

        const manifest = apiGateway.readPublishedManifest({ defaultManifestPath, manifestPath, backendsPath, settingsPath });
        const openAiList = apiGateway.toOpenAiModels(manifest);
        assert.equal(openAiList.some(m => m.id === 'local/qwen4-35b-sc117-iq3-xxs'), true);

        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.ok(settings.modelPicker && Array.isArray(settings.modelPicker.options));
        assert.equal(settings.modelPicker.options.some(opt => opt.model.startsWith('local/qwen4-35b-sc117-iq3-xxs')), true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
