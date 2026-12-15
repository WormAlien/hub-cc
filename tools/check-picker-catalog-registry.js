#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
const modulePath = path.join(root, 'routing/lib/picker-catalog-registry.js');
const source = fs.readFileSync(path.join(root, 'routing/transparent-proxy.js'), 'utf8').replace(/\r\n/g, '\n');
function registry(options) {
    assert.ok(fs.existsSync(modulePath), 'verified picker catalog feed is missing');
    return require(modulePath).createPickerCatalogRegistry(options);
}
async function fixture(t, handler) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return server.address().port;
}
function fn(name, dependencies) {
    const match = source.match(new RegExp('^(?:async )?function ' + name + '\\([^\\n]*?\\) \\{.*?^}', 'ms'));
    assert.ok(match, 'missing production ' + name);
    return new Function(...Object.keys(dependencies), match[0] + '; return ' + name)(...Object.values(dependencies));
}
// Literal Set from the real source, so the test follows the shipped free list
// instead of hard-coding it here.
function mbFreeModels() {
    const match = source.match(/^const MB_FREE_MODELS = new Set\(\[([\s\S]*?)\]\);/m);
    assert.ok(match, 'missing production MB_FREE_MODELS');
    return new Set([...match[1].matchAll(/'([^']*)'/g)].map(m => m[1]));
}

test('AgentRouter uses only the already-authenticated local GET, with exact complete, partial, failed and returning listings', async t => {
    let clock = 1000, status = 200, body = { data: [{ id: 'Vendor/Current[1m]' }] };
    const requests = [], changed = [];
    const port = await fixture(t, (req, res) => {
        requests.push([req.method, req.url, req.headers.authorization, req.headers['x-api-key'], req.headers['x-ar-key']]);
        res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
    });
    const feed = registry({ agentRouterPort: port, now: () => clock, ttlMs: 100, onChange: p => changed.push(p) });
    const check = () => feed.refreshAgentRouter();
    const availability = model => feed.availability()('agentrouter/' + model);
    assert.equal(availability('old'), 'unknown');
    await Promise.all([check(), check()]);
    assert.deepEqual(requests, [['GET', '/v1/models', undefined, undefined, undefined]], 'no copied credentials, other endpoint or parallel scans');
    assert.equal(availability('Vendor/Current[1m]'), 'listed');
    assert.equal(availability('vendor/current[1m]'), 'missing', 'no aliases or rewriting');
    assert.equal(feed.snapshot('agentrouter').complete, true);
    await check(); assert.equal(requests.length, 1, 'ticks respect freshness');
    clock += 101; assert.equal(availability('old'), 'unknown');
    body = { data: [], has_more: true }; await check();
    assert.equal(availability('Vendor/Current[1m]'), 'unknown');
    clock += 100_000; status = 429; body = { data: [] }; await check();
    assert.equal(availability('Vendor/Current[1m]'), 'unknown', 'HTTP errors cannot hide existing publications');
    clock += 100_000; status = 200; await check();
    assert.equal(availability('Vendor/Current[1m]'), 'missing', 'a verified empty list is conclusive for this route');
    clock += 101; body = { data: [{ id: 'Vendor/Current[1m]' }] }; await check();
    assert.equal(availability('Vendor/Current[1m]'), 'listed');
    assert.equal(feed.availability()('other/Vendor/Current[1m]'), undefined);
    assert.ok(changed.length >= 3 && changed.every(p => p === 'agentrouter'));
    for (const partial of [{ complete: false }, { partial: true }, { hasMore: true }, { next_page: 2 }, { total: 1 }]) {
        clock += 100_000; body = { data: [], ...partial }; await check();
        assert.equal(availability('Vendor/Current[1m]'), 'unknown', JSON.stringify(partial));
    }
});

test('the real common tab handler observes only a fresh local upstream success, not a fallback or whole-pool absence', async t => {
    let clock = 1000, status = 200, data = { data: [{ id: 'Exact/Case' }] };
    const port = await fixture(t, (_req, res) => { res.writeHead(status); res.end(JSON.stringify(data)); });
    const feed = registry({ providers: ['freegg'], now: () => clock, ttlMs: 100 });
    const a6Routes = require('../routing/lib/a6api-routes');
    const observePickerTab = fn('observePickerTab', { a6Routes, pickerCatalogs: feed });
    const handler = fn('handleFgModels', { FG_MODELS_CACHE: { TTL: 300000 }, FG_CC_HEADERS: {},
        FG_BASE_URL: `http://127.0.0.1:${port}/v1`, jsonRes: (res, code, value) => { res.code = code; res.value = value; }, observePickerTab });
    const request = async (force, override = {}) => {
        const res = {};
        await handler({ method: 'GET', url: '/__switch/api/fg/models?api_key=fixture' + (force ? '&force=1' : ''),
            socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1' }, ...override }, res);
        assert.equal(res.code, 200); return res.value;
    };
    await request(true, { headers: { host: '127.0.0.1', origin: 'https://foreign.invalid' } });
    assert.equal(feed.snapshot('freegg'), undefined);
    const discovery = fn('routesCatalogJson', { http, LISTEN_PORT: await fixture(t, (req, res) => {
        const capture = {}; handler(req, capture).then(() => { res.writeHead(capture.code); res.end(JSON.stringify(capture.value)); });
    }) });
    assert.equal((await discovery('/__switch/api/fg/models?api_key=fixture&force=1')).models[0].id, 'Exact/Case');
    assert.equal(feed.snapshot('freegg'), undefined, 'Routes/Gateway candidate discovery cannot masquerade as an owner tab in a loopback hop');
    await request(true);
    assert.equal(feed.availability()('freegg/Exact/Case'), 'listed');
    assert.equal(feed.availability()('freegg/not-in-this-account'), 'unknown');
    assert.equal(feed.snapshot('freegg').complete, false);
    clock += 101;
    assert.equal((await request(false)).cached, true);
    assert.equal(feed.snapshot('freegg'), undefined, 'dashboard cache hit must not renew evidence');
    status = 429; await request(true);
    assert.equal(feed.snapshot('freegg'), undefined, 'HTTP 200 + note is not catalog evidence');
    status = 200; data = { data: [{ id: 'false-success' }], success: false }; await request(true);
    assert.equal(feed.snapshot('freegg'), undefined);
    data = { data: [{ id: 'valid/one' }, { id: ' invalid ' }], next_cursor: 'more' }; await request(true);
    assert.deepEqual(feed.snapshot('freegg').models.map(m => m.id), ['valid/one']);
    assert.equal(feed.snapshot('freegg').complete, false);
    assert.equal(feed.availability()('custom/valid/one'), undefined);
});

test('an arbitrary per-key AgentRouter tab GET cannot replace the active route’s verified catalog', async t => {
    const port = await fixture(t, (_req, res) => { res.writeHead(200); res.end(JSON.stringify({ data: [{ id: 'active-only' }] })); });
    const other = await fixture(t, (_req, res) => { res.writeHead(200); res.end(JSON.stringify({ data: [{ id: 'foreign-only' }] })); });
    const feed = registry({ agentRouterPort: port }); await feed.refreshAgentRouter();
    // С 14.12 каталог кешируется ПО КЛЮЧУ (AR_MODELS_CACHE = Map + arModelsCacheGet/Set):
    // каталог зависит от группы аккаунта. Старый объект { TTL } прод больше не читает.
    const store = new Map();
    const handler = fn('handleArModels', { AR_MODELS_CACHE: store, AR_MODELS_TTL: 300000, AR_BASE_URL: `http://127.0.0.1:${other}`, AR_CC_HEADERS: {},
        arModelsCacheGet: key => {
            const hit = store.get(key);
            return hit && Date.now() - hit.ts < 300000 ? hit.data : null;
        },
        arModelsCacheSet: (key, data) => { store.set(key, { ts: Date.now(), data }); },
        jsonRes: (r, code, doc) => { r.code = code; r.doc = doc; },
        observePickerTab: fn('observePickerTab', { a6Routes: require('../routing/lib/a6api-routes'), pickerCatalogs: feed }) });
    const res = {}; await handler({ method: 'GET', url: '/__switch/api/ar/models?api_key=other-fixture',
        headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, res);
    assert.equal(res.code, 200); assert.equal(res.doc.models[0].id, 'foreign-only', 'legacy response is not filtered');
    feed.observe('agentrouter', { data: [{ id: 'foreign-only' }] }); // even the generic feed can't replace this special scope
    assert.equal(feed.availability()('agentrouter/foreign-only'), 'missing');
    assert.equal(feed.availability()('agentrouter/active-only'), 'listed');
});

test('changed AgentRouter route generation invalidates both cached and in-flight catalog results without reading a key', async t => {
    let scope = 'first-file-generation', started, release;
    const port = await fixture(t, async (_req, res) => {
        const id = scope;
        if (started) { started(); await new Promise(r => { release = r; }); }
        res.writeHead(200); res.end(JSON.stringify({ data: [{ id }] }));
    });
    const feed = registry({ agentRouterPort: port, agentRouterScope: () => scope });
    await feed.refreshAgentRouter(); assert.equal(feed.availability()('agentrouter/first-file-generation'), 'listed');
    scope = 'next'; assert.equal(feed.availability()('agentrouter/first-file-generation'), 'unknown');
    const waiting = new Promise(r => { started = r; });
    const pending = feed.refreshAgentRouter(); await waiting; scope = 'last'; release(); await pending;
    assert.equal(feed.snapshot('agentrouter'), undefined, 'discard a reply for a replaced selection');
    started = null; await feed.refreshAgentRouter(); assert.equal(feed.availability()('agentrouter/last'), 'listed');
    scope = null; assert.equal(feed.availability()('agentrouter/last'), 'unknown');
});

test('each ordinary canonical tab supplies only its own real model response to the shared feed', async t => {
    const endpoints = new Function(source.match(/const ROUTE_EP = (\{[^}]+\})/)[0] + '; return ROUTE_EP')();
    const extra = { ourtoken: 'ot', cun: 'cun', svrtr: 'svrtr', helpcoder: 'helpcoder', conduit: 'conduit', vyce_openai: 'vyceai' };
    const cases = Object.entries({ ...endpoints, ...extra }).filter(([p]) => !['premier', 'talos', 'agentrouter', 'a6api', 'fxqidian'].includes(p));
    const feed = registry({ providers: cases.map(([p]) => p) });
    const a6Routes = require('../routing/lib/a6api-routes');
    const observePickerTab = fn('observePickerTab', { a6Routes, pickerCatalogs: feed });
    const requests = [];
    const port = await fixture(t, (req, res) => {
        requests.push(req.url); res.writeHead(200); res.end(JSON.stringify({ data: [{ id: 'Vendor/Nested/Verbatim[1m]' }] }));
    });
    const localFetch = async (url, options) => {
        const parsed = new URL(url);
        assert.ok(parsed.pathname.endsWith('/models'));
        return fetch(`http://127.0.0.1:${port}${parsed.pathname}`, options);
    };
    for (const [provider, ep] of cases) {
        const prefix = ({ svrtr: 'SR', helpcoder: 'HC', conduit: 'CDT' })[ep] || ep.toUpperCase();
        const deps = { observePickerTab, [`${prefix}_MODELS_CACHE`]: { TTL: 300000 }, [`${prefix}_CC_HEADERS`]: {},
            // Malibu reads its catalog from the panel host, not the inference host.
            MB_PANEL_URL: 'https://fixture.invalid/v1',
            // Module-level constants the extracted handler closes over. Without
            // them the handler throws, returns an empty list and the row stays
            // 'unknown' even though the fixture answered.
            MB_FREE_MODELS: mbFreeModels(),
            [`${prefix}_BASE_URL`]: 'https://fixture.invalid/v1', CUN_API_URL: 'https://fixture.invalid/v1',
            readVyceaiActiveKey: () => 'fixture', TS_SYSTEM_HONORED: new Set(), logLine() {}, fetch: localFetch,
            jsonRes: (res, code, doc) => { res.code = code; res.doc = doc; },
            require: name => {
                assert.equal(name, '../helpcoder/lib/helpcoder-api');
                return { getModels: async () => ({ ok: true, status: 200, json: await (await localFetch('https://fixture.invalid/v1/models')).json() }) };
            } };
        const handler = fn('handle' + ep[0].toUpperCase() + ep.slice(1) + 'Models', deps);
        const res = {};
        await handler({ method: 'GET', url: `/__switch/api/${ep}/models?api_key=fixture`,
            headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, res);
        assert.equal(res.code, 200, provider);
        assert.equal(feed.availability()(provider + '/Vendor/Nested/Verbatim[1m]'), 'listed', provider);
        assert.equal(feed.snapshot(provider).complete, false, 'one key must not hide another key’s model: ' + provider);
    }
    assert.equal(requests.length, cases.length, 'no additional catalog/health/quota requests');
});

test('FreeModel independently observes the exact Claude and OpenAI upstreams and never promotes their combined cache', async t => {
    let clock = 1, openaiStatus = 200;
    const seen = [];
    const port = await fixture(t, (req, res) => {
        const claude = req.url === '/cc'; seen.push(req.url); res.writeHead(claude ? 200 : openaiStatus);
        res.end(JSON.stringify({ data: [{ id: claude ? 'Vendor/Claude' : 'Vendor/GPT' }] }));
    });
    const feed = registry({ providers: ['freemodel', 'fm_openai'], now: () => clock, ttlMs: 100 });
    const a6Routes = require('../routing/lib/a6api-routes');
    const fetchFmModelsFrom = fn('fetchFmModelsFrom', { fetch: (url, opts) => {
        const route = { 'https://cc.freemodel.dev/v1/models': '/cc', 'https://api.freemodel.dev/v1/models': '/oa' }[url];
        assert.ok(route); return fetch(`http://127.0.0.1:${port}${route}`, opts);
    } });
    const handler = fn('handleFreemodelModels', { fetchFmModelsFrom, FM_MODELS_CACHE: { TTL: 300000 },
        FM_ACTIVE_KEY_FILE: 'fixture', fs: { readFileSync: p => { assert.equal(p, 'fixture'); return 'fixture'; } },
        observePickerTab: fn('observePickerTab', { a6Routes, pickerCatalogs: feed }), jsonRes: (r, _code, doc) => { r.doc = doc; } });
    const run = async force => {
        const res = {}; await handler({ method: 'GET', url: '/__switch/api/freemodel/models' + (force ? '?force=1' : ''),
            headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, res); return res.doc;
    };
    assert.equal((await run(false)).models.length, 2);
    assert.deepEqual(feed.snapshot('freemodel')?.models.map(m => m.id), ['Vendor/Claude']);
    assert.deepEqual(feed.snapshot('fm_openai')?.models.map(m => m.id), ['Vendor/GPT']);
    clock += 101; assert.equal((await run(false)).cached, true);
    assert.equal(feed.snapshot('freemodel'), undefined); assert.equal(feed.snapshot('fm_openai'), undefined);
    openaiStatus = 429; await run(true);
    assert.equal(feed.availability()('freemodel/Vendor/Claude'), 'listed');
    assert.equal(feed.availability()('fm_openai/Vendor/GPT'), 'unknown');
    assert.deepEqual(seen.sort(), ['/cc', '/cc', '/oa', '/oa']);
});

test('a6api observes only the permitted catalog of the prepared usable selection, not a token preview or a replaced selection', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'picker-a6-state-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const key = 'fixture-local';
    fs.writeFileSync(path.join(home, 'a6api-active-key.txt'), key);
    fs.writeFileSync(path.join(home, 'a6api-gateway.json'), JSON.stringify({ tokenId: 1, keyHash: crypto.createHash('sha256').update(key).digest('hex') }));
    let status = 1, pause, started, clock = Date.now();
    const expires = Math.ceil(clock / 1000) + 86400;
    const api = { async state() {
        started?.(); if (pause) await pause;
        return { account: {}, fetchedAt: Date.now(), tokens: [{ id: 1, status, expires, unlimited: true, restricted: true, models: ['allowed/exact'] }],
            models: ['marketplace-only', 'allowed/exact', 'gpt-image-2'] };
    }, async ownToken(id) { assert.equal(id, 2); return { status: 1, unlimited_quota: true }; }, async models() { return ['other-preview-only']; } };
    const gateway = require('../routing/lib/a6api-gateway').createGateway({ api, routingDir: home, secretDir: home });
    const a6Routes = require('../routing/lib/a6api-routes');
    const feed = registry({ providers: ['a6api'] });
    const onState = fn('observeA6PickerState', { a6Gateway: gateway, pickerCatalogs: feed, Date: { now: () => clock } });
    // The delegated route still owns the DTO and the same-origin/loopback guard.
    const moduleAt = source.indexOf('const a6Routes = require(');
    const wiring = source.slice(moduleAt, source.indexOf('\n\n', moduleAt));
    const routes = new Function('require', 'a6Gateway', 'observeA6PickerState', wiring + '; return a6Routes;')(
        name => { assert.equal(name, './lib/a6api-routes'); return a6Routes; }, gateway, onState);
    const port = await fixture(t, (req, res) => routes.handle(req, res));
    const get = async headers => (await fetch(`http://127.0.0.1:${port}/__switch/api/a6api/state`, { headers })).json();
    await get({ origin: 'https://foreign.invalid' }); assert.equal(feed.snapshot('a6api'), undefined);
    const dto = await get(); assert.equal(dto.prepared, true); assert.deepEqual(dto.models, ['allowed/exact']);
    assert.deepEqual(feed.snapshot('a6api')?.models.map(m => m.id), ['allowed/exact']);
    const preview = await (await fetch(`http://127.0.0.1:${port}/__switch/api/a6api/models?tokenId=2`)).json();
    assert.deepEqual(preview.models, ['other-preview-only']);
    assert.deepEqual(feed.snapshot('a6api')?.models.map(m => m.id), ['allowed/exact'], 'previewing another token is not a change of scope');
    clock = expires * 1000; assert.equal(feed.snapshot('a6api'), undefined, 'replaying a catalog cannot outlast the selected token');
    clock = Date.now();
    status = 0; await get(); assert.equal(feed.snapshot('a6api'), undefined, 'disabled selected key has no verified evidence');
    status = 1;
    let release, onStart;
    const inFlight = new Promise(r => { onStart = r; }); started = onStart;
    pause = new Promise(r => { release = r; });
    const pending = get(); await inFlight;
    const selectedFile = path.join(home, 'a6api-gateway.json');
    fs.writeFileSync(selectedFile, JSON.stringify({ tokenId: 2, keyHash: crypto.createHash('sha256').update(key).digest('hex') }));
    release(); await pending;
    assert.equal(feed.snapshot('a6api'), undefined, 'an in-flight read for the previous selection is not publication evidence');
});

test('Gemini shares the existing local tab GET without treating an empty/error reply from one account as a fleet negative', async t => {
    let status = 200, rows = [{ id: 'gemini/fresh' }]; const calls = [];
    const engine = await fixture(t, (req, res) => { calls.push([req.method, req.url]); res.writeHead(status); res.end(JSON.stringify({ data: rows })); });
    const file = require.resolve('../routing/lib/gemini-routes');
    const oldPort = process.env.GEMINI_PORT;
    process.env.GEMINI_PORT = String(engine);
    let routes;
    try { delete require.cache[file]; routes = require(file); }
    finally { if (oldPort === undefined) delete process.env.GEMINI_PORT; else process.env.GEMINI_PORT = oldPort; }
    const feed = registry({ providers: ['gemini'] });
    const observePickerTab = fn('observePickerTab', { a6Routes: require('../routing/lib/a6api-routes'), pickerCatalogs: feed });
    routes.setHub({ hooks: { observeModels: (req, body) => observePickerTab(req, 'gemini', body) } });
    const port = await fixture(t, (req, res) => routes.handle(req, res));
    const get = headers => fetch(`http://127.0.0.1:${port}/__switch/api/gemini/models`, { headers });
    await (await get({ origin: 'https://foreign.invalid' })).text(); assert.equal(feed.snapshot('gemini'), undefined);
    await (await get()).text(); assert.equal(feed.availability()('gemini/gemini/fresh'), 'listed');
    rows = []; await (await get()).text(); assert.equal(feed.availability()('gemini/gemini/fresh'), 'unknown');
    status = 429; assert.equal((await get()).status, 502);
    assert.equal(calls.length, 4); assert.ok(calls.every(([method, url]) => method === 'GET' && url === '/v1/models'));
});

test('the production Gateway SPI advertises exactly the hooked tabs, reuses scopes and only schedules the toggled provider', async () => {
    const endpoints = new Function(source.match(/const ROUTE_EP = (\{[^}]+\})/)[0] + '; return ROUTE_EP')();
    const expected = [...Object.keys(endpoints), 'ourtoken', 'cun', 'svrtr', 'helpcoder', 'conduit', 'vyce_openai', 'freemodel', 'fm_openai', 'gemini'];
    const factory = source.match(/const pickerCatalogs = createPickerCatalogRegistry\(\{.*?\}\);/s)[0];
    const feed = new Function('createPickerCatalogRegistry', 'ROUTE_EP', 'AR_PROXY_PORT', 'refreshHubPickerVisibility',
        'arUnionCatalogForPicker',
        factory + '; return pickerCatalogs')(registry, endpoints, undefined, () => {}, () => null);
    const scopedReads = [];
    const scoped = p => ({ snapshot: () => ({ models: [{ id: p }], complete: true, freshForMs: 300 }),
        availability() { scopedReads.push(p); return id => id === p ? 'listed' : 'missing'; } });
    const refs = { createProductionApiGateway: x => x, path, __dirname: path.join(root, 'routing'), os,
        a6Routes: require('../routing/lib/a6api-routes'), PM_MODEL_CATALOG: scoped('premier'), TQ_MODEL_CATALOG: scoped('talos'),
        pickerCatalogs: feed, resolveApiGatewayCandidates() {}, routesCandidateLiveModels() {}, routesCandidateAccountModels() {},
        routesCandidatePricingModels() {}, routesCandidateSnapshotModels() {}, routesCandidateConfiguredModels() {},
        schedulePickerCatalogRefresh: provider => calls.push(provider) };
    const calls = [];
    const code = source.match(/const apiGatewayProduction = createProductionApiGateway\(\{.*?^\}\);/ms)[0];
    const gateway = new Function(...Object.keys(refs), code + '; return apiGatewayProduction')(...Object.values(refs));
    assert.equal(typeof gateway.pickerCatalogProviders, 'function', 'production is missing the verified source list');
    assert.deepEqual([...gateway.pickerCatalogProviders()].sort(), expected.sort());
    gateway.getModelAvailability()('freegg/unrelated');
    assert.deepEqual(scopedReads, [], 'reading an unrelated provider does not inspect Premier/Talos key scopes');
    for (const p of ['premier', 'talos']) {
        assert.equal(gateway.getPickerCatalog(p).models[0].id, p);
        assert.equal(gateway.getModelAvailability()(p + '/absent'), 'missing');
    }
    feed.observe('freegg', { data: [{ id: 'Vendor/Exact/Model' }] });
    assert.equal(gateway.getPickerCatalog('freegg').models[0].id, 'Vendor/Exact/Model');
    assert.equal(gateway.getModelAvailability()('freegg/Vendor/Exact/Model'), 'listed');
    assert.equal(gateway.getModelAvailability()('custom/unknown'), undefined);
    gateway.onAutoAddEnabled('agentrouter'); assert.deepEqual(calls, ['agentrouter']);
});

test('Fxqidian observes only already successful rows from its explicitly requested tab refresh; no new probes', async t => {
    const historical = [{ id: 'still-present' }, { id: 'retired-but-listed' }];
    const calls = [];
    const port = await fixture(t, async (req, res) => {
        calls.push(req.method + ' ' + req.url);
        if (req.url === '/v1/models') { res.writeHead(200); return res.end(JSON.stringify({ data: historical })); }
        assert.equal(req.url, '/v1/messages'); const chunks = []; for await (const c of req) chunks.push(c);
        res.writeHead(JSON.parse(Buffer.concat(chunks)).model === 'still-present' ? 200 : 410); res.end('{}');
    });
    let clock = 1;
    const feed = registry({ providers: ['fxqidian'], now: () => clock, ttlMs: 100 });
    const observePickerTab = fn('observePickerTab', { a6Routes: require('../routing/lib/a6api-routes'), pickerCatalogs: feed });
    const deps = { FX_BASE_URL: `http://127.0.0.1:${port}/v1`, FX_CC_HEADERS: {}, FX_MODELS_CACHE: { TTL: 300000 },
        FX_MODELS_DEAD: new Map(), FX_MODELS_PROBE: { data: new Map(), TTL: 600000, WORKERS: 2 }, observePickerTab,
        jsonRes: (r, _code, d) => { r.body = d; } };
    deps.probeFxModelAlive = fn('probeFxModelAlive', deps); deps.probeFxModels = fn('probeFxModels', deps);
    const handler = fn('handleFxModels', deps);
    const run = async force => {
        const res = {}; await handler({ method: 'GET', url: '/__switch/api/fx/models?api_key=fixture' + (force ? '&force=1' : ''),
            headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, res); return res.body;
    };
    assert.deepEqual((await run(false)).models.map(m => m.id), historical.map(m => m.id));
    assert.deepEqual(calls, ['GET /v1/models']); assert.equal(feed.snapshot('fxqidian'), undefined, 'historical listing alone is not usable');
    await run(true);
    assert.deepEqual(feed.snapshot('fxqidian')?.models.map(m => m.id), ['still-present']);
    assert.equal(feed.availability()('fxqidian/retired-but-listed'), 'unknown');
    clock += 101; await run(true);
    assert.equal(feed.snapshot('fxqidian'), undefined, 'a fresh historical list plus a previous check must not renew picker evidence');
    assert.deepEqual(calls, ['GET /v1/models', 'GET /v1/models', 'POST /v1/messages', 'POST /v1/messages', 'GET /v1/models']);
});

test('a partial tab read cannot downgrade fresh complete provider-wide evidence', async t => {
    let clock = 1000;
    const feed = registry({ providers: ['freegg'], now: () => clock, ttlMs: 500 });
    feed.observe('freegg', { data: [{ id: 'present' }] }, { scopeComplete: true });
    assert.equal(feed.availability()('freegg/present'), 'listed');
    assert.equal(feed.availability()('freegg/gone'), 'missing');
    feed.observe('freegg', { data: [{ id: 'present' }] });
    assert.equal(feed.availability()('freegg/gone'), 'missing', 'one account tab read is not provider-wide evidence');
    feed.observe('freegg', { data: [], success: false });
    assert.equal(feed.availability()('freegg/gone'), 'missing', 'a failed read is not disappearance or recovery');
    clock += 501;
    assert.equal(feed.availability()('freegg/gone'), 'unknown', 'expired evidence stops hiding');
});

test('the background provider catalog unions all keys, requires them all and publishes complete evidence', async t => {
    const { createPremierModelCatalog } = require('../routing/lib/premier-model-catalog');
    const observed = [], calls = [];
    const catalogs = new Map();
    const make = response => fn('genericPickerCatalog', {
        genericPickerCatalogs: catalogs,
        ROUTE_EP: { freegg: 'fg' },
        GENERIC_PICKER_SKIP: new Set(['premier', 'talos', 'agentrouter', 'a6api', 'fxqidian']),
        pickerProviderRow: () => ({ tag: 'freegg' }),
        createPremierModelCatalog,
        pickerCatalogKeys: () => ['active', 'pool'],
        publishedCatalogIds: () => ['gone', 'present'],
        pickerCatalogResponse: async (ep, key) => {
            calls.push(ep + ':' + key);
            return response(key);
        },
        pickerCatalogs: { observe: (provider, body, options) => observed.push({ provider, ids: body.data.map(row => row.id), complete: options.scopeComplete }) },
        refreshHubPickerVisibility: async () => ({}),
    });
    const ok = ids => new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 });
    const failing = () => new Response('{}', { status: 502 });

    const catalog = make(key => key === 'active' ? ok(['present']) : ok([]))('freegg');
    t.after(() => catalog.close());
    const snapshot = await catalog.refresh();
    assert.equal(snapshot.complete, true);
    assert.deepEqual(calls, ['fg:active', 'fg:pool']);
    assert.deepEqual(observed.at(-1), { provider: 'freegg', ids: ['present'], complete: true });
    assert.equal(catalog.availability()('gone'), 'missing');

    calls.length = 0; observed.length = 0; catalogs.clear();
    const stopped = make(key => ok(['present', 'gone']))('freegg');
    t.after(() => stopped.close());
    assert.equal((await stopped.refresh()).complete, false, 'one key does not prove provider-wide absence');
    assert.deepEqual(calls, ['fg:active'], 'all published IDs found on the first key stop the scan');
    assert.deepEqual(observed.at(-1), { provider: 'freegg', ids: ['present', 'gone'], complete: false });

    calls.length = 0; observed.length = 0; catalogs.clear();
    const partial = make(key => key === 'active' ? ok(['present']) : failing())('freegg');
    t.after(() => partial.close());
    const result = await partial.refresh();
    assert.equal(result.complete, false);
    assert.equal(partial.availability()('gone'), 'unknown', 'a failed key is not disappearance');
    assert.equal(observed.at(-1).complete, false);
});

test('AgentRouter background tick hides/restores managed client entries, keeps manual OFF and never changes the selected model', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'picker-ar-projection-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const prevHop = process.env.ABUSE_HUB_LOCAL_HOP_KEY_FILE;
    process.env.ABUSE_HUB_LOCAL_HOP_KEY_FILE = path.join(dir, 'fixture-hop.key');
    t.after(() => { if (prevHop === undefined) delete process.env.ABUSE_HUB_LOCAL_HOP_KEY_FILE; else process.env.ABUSE_HUB_LOCAL_HOP_KEY_FILE = prevHop; });
    const api = require('../routing/lib/api-gateway');
    const visibility = require('../routing/lib/picker-visibility');
    const paths = { defaultManifestPath: path.join(dir, 'defaults'), manifestPath: path.join(dir, 'manifest'),
        settingsPath: path.join(dir, 'claude-settings'), backendsPath: path.join(dir, 'backends') };
    const manual = 'agentrouter/owner/Exact', newer = 'agentrouter/New/Case', off = 'agentrouter/stays-off';
    const meta = { displayName: 'Owner label', contextTokens: 123456, outputTokens: 23000,
        claudeBehavesAs: 'claude-opus-5', publishedAt: '2026-05-01T00:00:00.000Z' };
    const initial = { version: 1, revision: 7, enabled: true, models: { [manual]: meta }, autoPublishOff: [off] };
    const put = (file, doc) => fs.writeFileSync(file, JSON.stringify(doc));
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    put(paths.manifestPath, initial); put(paths.defaultManifestPath, initial); put(paths.backendsPath, { providers: { agentrouter: {} } });
    put(paths.settingsPath, { model: manual, modelPicker: api.buildModelPicker(initial) });
    const targets = ['User', 'Wiki', 'Hub'].map(label => ({ label, path: path.join(dir, `${label}.json`) }));
    let clock = 1000, status = 200, stall = false, requestCount = 0, ids = ['New/Case', 'stays-off'];
    const port = await fixture(t, (req, res) => {
        assert.equal(req.url, '/v1/models'); requestCount++;
        if (stall) return;
        res.writeHead(status); res.end(JSON.stringify({ object: 'list', data: ids.map(id => ({ id })) }));
    });
    const feed = registry({ agentRouterPort: port, now: () => clock, ttlMs: 100, onChange: p => product.refreshPickerVisibility(p) });
    const product = require('../routing/lib/api-gateway-integration').createProductionApiGateway({ repoRoot: dir, home: dir, wikiRoot: dir,
        paths, opencodeTargets: targets, opencodeJournalPath: path.join(dir, 'opencode.txn'),
        hermesFactory: () => ({ status: () => ({ status: 'absent' }) }),
        pickerCatalogProviders: feed.providers, getPickerCatalog: feed.snapshot, getModelAvailability: feed.availability });
    assert.equal(product.openCodeService.sync(initial).ok, true);
    const tick = fn('refreshPublishedCatalogs', { readPublishedApiGatewayManifest: api.readPublishedManifest, apiGatewayProduction: product,
        scheduledPickerCatalogs: new Map([['agentrouter', { refresh: feed.refreshAgentRouter }]]) });
    function assertViews(expected) {
        const canonical = read(paths.manifestPath), settings = read(paths.settingsPath);
        assert.deepEqual(canonical.models[manual], meta); assert.deepEqual(canonical.autoPublishOff, [off]);
        assert.equal(settings.model, manual); assert.equal(Object.hasOwn(canonical.models, off), false);
        const view = { ...canonical, models: Object.fromEntries(expected.map(id => [id, canonical.models[id]])) };
        assert.deepEqual(settings.modelPicker, api.buildModelPicker(view));
        for (const target of targets) assert.deepEqual(Object.keys(read(target.path).provider['abuse-hub'].models).sort(), [...expected].sort());
        assert.deepEqual(api.toOpenAiModels(visibility.current(canonical, paths.manifestPath)).map(m => m.id), [...expected].sort());
    }
    await tick(); assertViews([]); assert.deepEqual(read(paths.manifestPath), initial, 'policy OFF retains manual metadata without importing a new ID');
    clock += 101; status = 429; await tick(); assertViews([]);
    clock += 101; status = 200; ids.push('owner/Exact'); await tick(); assertViews([manual]);
    await product.service.setAutoAdd({ provider: 'agentrouter', enabled: true, expectedRevision: 0 });
    await new Promise(resolve => setImmediate(resolve)); await product.refreshPickerVisibility('agentrouter');
    assertViews([manual, newer]); assert.equal(read(paths.manifestPath).revision, 8);
    clock += 101; stall = true; await tick(); assertViews([manual, newer]);
    assert.equal(feed.availability()(manual), 'unknown', 'a real request timeout is inconclusive');
    assert.equal(requestCount, 4);
});
