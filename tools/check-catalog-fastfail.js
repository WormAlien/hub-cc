#!/usr/bin/env node
'use strict';
// check-catalog-fastfail.js — модель, которую вендор убрал, обязана получить ответ
// СРАЗУ, а не после ожидания шлюза.
//
// Живой случай 01.12.2026: agentrouter.org снял `gpt-6.2-astra` из каталога, тир-карты
// остались на мёртвых id, и каждый запрос ждал отказ (2 с на 503 без канала, до 30 с
// через конвертер). Каталог у шлюза есть, значит ответ был известен заранее.
//
// Проверяем живой процесс keepalive: свежий каталог без модели → 404 сразу и НИ ОДНОГО
// запроса генерации наверх. Протухший/пустой каталог ничего не блокирует — это тоже
// проверяется, иначе каталог, который врал (пустой 200, 401), однажды закроет живую модель.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PROXY = path.join(ROOT, 'routing', 'keepalive-proxy.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startUpstream({ catalog = ['gpt-6.2-sol'], catalogStatus = 200 } = {}) {
    const state = { posts: [], catalogCalls: 0 };
    const server = http.createServer((req, res) => {
        const url = (req.url || '').split('?')[0];
        if (url === '/v1/models') {
            state.catalogCalls += 1;
            if (catalogStatus !== 200) { res.writeHead(catalogStatus, { 'content-type': 'text/plain' }); return res.end('nope'); }
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ data: catalog.map(id => ({ id })) }));
        }
        if (url !== '/v1/messages') { res.writeHead(404); return res.end('no'); }
        req.resume();
        req.on('end', () => {
            state.posts.push(url);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }],
                stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
}

function startProxy(upPort) {
    const port = 31000 + Math.floor(Math.random() * 5000);
    const child = spawn(process.execPath, [PROXY], {
        env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`,
            ROTATE_ON: '0', CATALOG_TTL_MS: '600000', HOLD_MS: '0', PRE_COMMIT_MS: '0', JSON_HOLD_MS: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
            const req = http.request({ host: '127.0.0.1', port, path: '/__state', method: 'GET' }, res => {
                res.resume();
                if (res.statusCode === 200) return resolve({ child, port, log: () => out });
                retry();
            });
            req.on('error', retry);
            req.end();
        };
        const retry = () => {
            if (Date.now() - t0 > 8000) return reject(new Error('keepalive не поднялся:\n' + out));
            setTimeout(tick, 200);
        };
        tick();
    });
}

function post(port, model) {
    const body = JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
    const t0 = Date.now();
    return new Promise(resolve => {
        const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', c => text += c);
            res.on('end', () => resolve({ status: res.statusCode, text, ms: Date.now() - t0 }));
            res.on('error', e => resolve({ status: 0, text: String(e && e.message), ms: Date.now() - t0 }));
        });
        req.on('error', e => resolve({ status: 0, text: e.message, ms: Date.now() - t0 }));
        req.setTimeout(6000, () => req.destroy(new Error('client timeout')));
        req.end(body);
    });
}

async function ready(px) {
    // Первый запрос прогревает каталог: до свежего списка судить о моделях нельзя.
    await post(px.port, 'gpt-6.2-sol');
    for (let i = 0; i < 60 && !/каталог /.test(px.log()); i++) await sleep(50);
    assert.match(px.log(), /каталог /, 'каталог обязан загрузиться на первом запросе');
}

test('модель убрана из свежего каталога: 404 сразу и ни одного запроса генерации', async () => {
    const up = await startUpstream({ catalog: ['gpt-6.2-sol'] });
    const px = await startProxy(up.port);
    try {
        await ready(px);
        const postsBefore = up.state.posts.length;
        const r = await post(px.port, 'gpt-6.2-astra');
        assert.equal(r.status, 404, `ждали 404, получили ${r.status}: ${r.text.slice(0, 120)}`);
        assert.ok(r.ms < 1500, `ответ обязан быть мгновенным, занял ${r.ms}мс`);
        assert.match(r.text, /not available/, 'клиент видит факт, а не список доступных моделей');
        assert.doesNotMatch(r.text, /gpt-6\.2-sol/, 'в теле нет перечня альтернатив');
        assert.equal(up.state.posts.length, postsBefore, 'запрос генерации наверх уходить не должен');
        assert.match(px.log(), /нет в каталоге/, 'причина обязана быть в логе');
    } finally { px.child.kill(); up.server.close(); }
});

test('модель из каталога проходит наверх', async () => {
    const up = await startUpstream({ catalog: ['gpt-6.2-sol'] });
    const px = await startProxy(up.port);
    try {
        await ready(px);
        const r = await post(px.port, 'gpt-6.2-sol');
        assert.equal(r.status, 200, `ждали 200, получили ${r.status}: ${r.text.slice(0, 120)}`);
    } finally { px.child.kill(); up.server.close(); }
});

test('каталог не отдался (401/мусор) — запрос не блокируется', async () => {
    const up = await startUpstream({ catalogStatus: 401 });
    const px = await startProxy(up.port);
    try {
        const r = await post(px.port, 'gpt-6.2-astra');
        assert.equal(r.status, 200, `без каталога судить нечем: ждали 200, получили ${r.status}`);
        assert.equal(up.state.posts.length, 1, 'запрос обязан дойти до шлюза');
    } finally { px.child.kill(); up.server.close(); }
});