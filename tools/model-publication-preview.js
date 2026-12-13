#!/usr/bin/env node
'use strict';
// Explicit local preview fixture: real dashboard + real publication transaction,
// disposable Claude/OpenCode files. Never start the production hub or providers.
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ROUTING = path.join(ROOT, 'routing');
const scratch = process.env.HERMES_TEST_SCRATCH || (process.platform === 'win32'
    ? path.join(os.homedir(), 'AppData/Local/hermes/cache/scratch')
    : path.join(os.homedir(), '.cache/hermes/scratch'));
fs.mkdirSync(scratch, { recursive: true });
for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = scratch;
const run = fs.mkdtempSync(path.join(scratch, 'model-publication-preview-'));
const home = path.join(run, 'home');
const hub = path.join(run, 'hub');
const paths = {
    manifestPath: path.join(hub, 'routing/api-gateway.json'),
    defaultManifestPath: path.join(hub, 'routing/api-gateway.default.json'),
    backendsPath: path.join(home, '.claude/backends.json'),
    settingsPath: path.join(home, '.claude/settings.json'),
};
const targets = ['User config', 'Wiki config', 'Hub config'].map((label, index) => ({
    label, path: path.join(run, ['user', 'wiki', 'hub'][index], 'opencode.json'),
}));
const guards = [];
const prefix = path.resolve(run).toLowerCase() + path.sep;
const inside = file => {
    const resolved = path.resolve(String(file)).toLowerCase();
    return resolved === prefix.slice(0, -1) || resolved.startsWith(prefix);
};
const handles = new Set();
const open = fs.openSync;
fs.openSync = function (file, flags, ...args) {
    if (!inside(file) && (typeof flags !== 'string' || /[wa+]/.test(flags))) {
        guards.push('outside fixture open');
        throw new Error('preview writable handle must stay inside disposable fixture');
    }
    const fd = open.call(this, file, flags, ...args);
    if (inside(file)) handles.add(fd);
    return fd;
};
const close = fs.closeSync;
fs.closeSync = function (fd) { handles.delete(fd); return close.call(this, fd); };
for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'copyFileSync', 'linkSync', 'chmodSync']) {
    const original = fs[name];
    fs[name] = function (file, ...args) {
        if (!(typeof file === 'number' ? handles.has(file) : inside(file))
            || ['renameSync', 'copyFileSync', 'linkSync'].includes(name) && !inside(args[0])) {
            guards.push('outside fixture write: ' + name);
            throw new Error('preview write must stay inside disposable fixture');
        }
        return original.call(this, file, ...args);
    };
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    guards.push('outbound socket blocked');
    throw new Error('preview has no outbound sockets');
};
Object.assign(process.env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(run, 'xdg'),
    API_GATEWAY_WIKI_ROOT: path.join(run, 'wiki'),
    ABUSE_HUB_LOCAL_HOP_KEY_FILE: path.join(run, 'local-hop.key'),
});
const gateway = require('../routing/lib/api-gateway.js');
const pickerVisibility = require('../routing/lib/picker-visibility.js');
const { createProductionApiGateway } = require('../routing/lib/api-gateway-integration.js');
const { createPremierModelCatalog, createPremierModelsHandler } = require('../routing/lib/premier-model-catalog.js');
const { canWrite: canRefreshPremier } = require('../routing/lib/a6api-routes.js');
const premierPreview = process.env.PUBLICATION_PREVIEW_PREMIER === '1';
const premierModelIds = ['glm-5.3-flash', 'vendor/deepseek-fixture'];
let premierMode = 'full';
let talosMode = 'full';
let agentMode = 'full';
const talosSelected = 'claude-fixture', talosOthers = Array.from({ length: 160 }, (_, i) => 'gpt-fixture-' + i);
const premierIds = () => premierMode === 'expanded' ? [...premierModelIds, 'vendor/new-chat', 'vendor/image-generation']
    : premierMode === 'full' ? premierModelIds : premierMode === 'missing' ? premierModelIds.slice(0, 1) : [];
const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};
const seed = { version: 1, revision: 7, enabled: true, models: {
    'agentrouter/gpt-5.6-sol': { displayName: 'AgentRouter / GPT 5.6 Sol',
        claudeBehavesAs: 'claude-sonnet-5', contextTokens: 200000, outputTokens: 24000,
        publishedAt: '2026-11-20T00:00:00.000Z' },
} };
if (premierPreview) {
    for (const id of premierModelIds) seed.models['premier/' + id] = {
        displayName: 'Premier / ' + id,
        claudeBehavesAs: 'claude-opus-5', contextTokens: 1000000, outputTokens: 32000,
        publishedAt: '2026-11-20T00:00:00.000Z',
    };
    seed.models['talos/' + talosSelected] = { ...seed.models['premier/' + premierModelIds[0]], displayName: 'Talos / Claude fixture' };
}
write(paths.manifestPath, seed);
write(paths.defaultManifestPath, seed);
write(paths.backendsPath, { providers: { agentrouter: {}, gorouter: {}, gemini: {}, a6api: {}, ...(premierPreview ? { premier: {}, talos: {} } : {}) }, activeProvider: 'agentrouter' });
write(paths.settingsPath, { model: 'agentrouter/gpt-5.6-sol[1m]', permissions: { defaultMode: 'ask' },
    modelPicker: gateway.buildModelPicker(seed), previewSentinel: 'unchanged' });
write(targets[0].path, { model: 'abuse-hub/agentrouter/gpt-5.6-sol', providers: { other: { name: 'Unchanged fixture' } }, previewSentinel: 'unchanged' });
write(targets[1].path, { model: 'other/unchanged', provider: { other: { name: 'Unchanged fixture' } }, previewSentinel: 'unchanged' });
const premierCatalog = createPremierModelCatalog({
    discoverAllKeys: true,
    getKeys: () => ['fixture-active', 'fixture-pool'],
    getPublishedModels: () => Object.keys(gateway.readManifest(paths).models).filter(id => id.startsWith('premier/')).map(id => id.slice(8)),
    fetchModels: async () => new Response(JSON.stringify({ data: premierIds().map(id => ({ id })) }), {
        status: premierMode === 'rate-limited' ? 429 : 200,
    }),
    onChange: () => product.refreshPickerVisibility('premier'),
});
const product = createProductionApiGateway({
    repoRoot: hub, home, wikiRoot: path.join(run, 'wiki'), paths, opencodeTargets: targets,
    opencodeJournalPath: path.join(run, 'opencode.txn'),
    ...(premierPreview ? { pickerCatalogProviders: () => Object.keys(scopedCatalogs),
        getPickerCatalog: provider => scopedCatalogs[provider]?.snapshot(),
        onAutoAddEnabled: provider => scopedCatalogs[provider]?.refresh(true),
        getModelAvailability: () => {
            const views = Object.fromEntries(Object.entries(scopedCatalogs).map(([p, c]) => [p, c.availability()]));
            return id => { const slash = id.indexOf('/'); return views[id.slice(0, slash)]?.(id.slice(slash + 1)); };
        } } : {}),
    resolveModelCandidates: async () => ['gpt-5.6-sol', 'gpt-6.1-sol'].map(model => ({ provider: 'agentrouter', model, source: 'preview-fixture' })),
    readPassive: async () => ({}), readProbes: async () => ({}),
    sidecarStatus: async () => ({ status: 'unavailable', installed: false, verified: false }),
    hermesFactory: () => ({ status: () => ({ installed: false, status: 'preview-fixture' }), sync: () => { throw new Error('preview never configures Hermes'); } }),
});
const talosCatalog = createPremierModelCatalog({
    getKeys: () => ['fixture-talos'], getPublishedModels: () => [talosSelected],
    fetchModels: async () => new Response(JSON.stringify({ data: (talosMode === 'full' ? [talosSelected, ...talosOthers] : talosOthers).map(id => ({ id })) }),
        { status: talosMode === 'error' ? 429 : 200 }),
    onChange: () => product.refreshPickerVisibility('talos'),
});
const agentCatalog = createPremierModelCatalog({
    getKeys: () => ['isolated-agent'], getPublishedModels: () => [],
    fetchModels: async () => new Response(JSON.stringify({ data: ['gpt-5.6-sol', ...(agentMode !== 'missing' ? ['vendor/new-chat'] : []),
        ...(agentMode === 'expanded' ? ['not-selected-yet'] : [])].map(id => ({ id })) }), { status: agentMode === 'rate-limited' ? 429 : 200 }),
    onChange: () => product.refreshPickerVisibility('agentrouter'),
});
const scopedCatalogs = { premier: premierCatalog, talos: talosCatalog, agentrouter: agentCatalog };
if (premierPreview) product.autoAddPolicy.set({ provider: 'premier', enabled: true, expectedRevision: 0 }, Object.keys(scopedCatalogs));
product.openCodeService.sync(seed);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
let origin = '', requests = [];
function json(res, status, value) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
}
const handlePmModels = createPremierModelsHandler({ catalog: premierCatalog, canRefresh: canRefreshPremier, json });
const handleTalos = createPremierModelsHandler({ catalog: talosCatalog, canRefresh: canRefreshPremier, json });
const session = { id: 'preview-only', name: 'Изолированный preview', email: 'preview@example.test',
    api_key: 'fixture-not-a-live-key', active: true, status: 'live', balance: 25, grant: 25 };
const keepaliveCfg = { hedgeMs: 20000, maxHedges: 0, maxAttempts: 3, preCommitMs: 10000, poolFallbackModel: '' };
const catalog = ['gpt-5.6-sol', 'gpt-6.1-sol'].map(id => ({ id, supported_endpoint_types: ['openai'] }));
const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    requests.push({ method: req.method, pathname });
    if (product.routes.handle(req, res)) return;
    if (pathname === '/__publication-preview/ready') return json(res, 200, {
        ok: true, scope: 'isolated-model-publication', revision: gateway.readPublishedManifest(paths).revision,
    });
    if (pathname === '/__publication-preview/state') return json(res, 200, {
        manifest: gateway.readPublishedManifest(paths),
        claude: { current: read(paths.settingsPath).model, picker: read(paths.settingsPath).modelPicker },
        opencode: targets.map(target => {
            const config = read(target.path), provider = config.providers?.['abuse-hub'] || config.provider?.['abuse-hub'];
            return { label: target.label, current: config.model || null, models: Object.keys(provider.models) };
        }), guards, requests,
    });
    if (premierPreview && ['/__publication-preview/premier-catalog', '/__publication-preview/talos-catalog', '/__publication-preview/agentrouter-catalog'].includes(pathname) && req.method === 'POST') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => { const { mode } = JSON.parse(raw); if (pathname.endsWith('talos-catalog')) talosMode = mode;
            else if (pathname.endsWith('agentrouter-catalog')) agentMode = mode; else premierMode = mode;
            json(res, 200, { ok: true }); });
        return;
    }
    if (premierPreview && pathname === '/__switch/api/pm/models' && req.method === 'GET') return handlePmModels(req, res);
    if (premierPreview && pathname === '/__switch/api/tq/models' && req.method === 'GET') return handleTalos(req, res);
    if (premierPreview && pathname === '/__switch/api/tq/sessions') return json(res, 200, { sessions: [session] });
    if (premierPreview && pathname === '/__switch/api/tq/active-model') return json(res, 200, { ok: true, model: talosSelected });
    if (premierPreview && pathname === '/__switch/api/tq/keepalive/state') return json(res, 200, { ok: true, cfg: keepaliveCfg, defaults: keepaliveCfg, stats: {}, latency: {}, port: 0 });
    if (premierPreview && pathname.startsWith('/__switch/api/tq/') && req.method === 'GET') return json(res, 200, { ok: true, modelMap: {} });
    if (premierPreview && pathname === '/__switch/api/pm/sessions') return json(res, 200, { sessions: [session] });
    if (premierPreview && pathname === '/__switch/api/pm/active-model') return json(res, 200, { ok: true, model: premierModelIds[0] });
    if (premierPreview && pathname === '/__switch/api/pm/modelmap') return json(res, 200, { ok: true, modelMap: { opus: premierModelIds[0] } });
    if (premierPreview && pathname === '/__switch/api/pm/keepalive/state') return json(res, 200, {
        ok: true, cfg: keepaliveCfg, defaults: keepaliveCfg, stats: {}, latency: {}, port: 0,
    });
    if (premierPreview && pathname.startsWith('/__switch/api/pm/') && req.method === 'GET') return json(res, 200, { ok: true, running: false });
    if (pathname === '/__switch/api/grok/sessions') return json(res, 200, { sessions: [] });
    if (pathname === '/openai/v1/models') return json(res, 200, { object: 'list', data: gateway.toOpenAiModels(pickerVisibility.current(gateway.readPublishedManifest(paths), paths.manifestPath)) });
    if (pathname === '/__switch/api/status') return json(res, 200, {
        current: 'agentRouter', presets: { agentRouter: { model: 'gpt-5.6-sol', base_url: origin } },
        backends: { agentrouter: { label: 'AgentRouter', base_url: origin }, gorouter: { label: 'GoRouter', base_url: origin } }, oauth: {},
    });
    if (pathname === '/__switch/api/ar/sessions') return json(res, 200, { ok: true, sessions: [session] });
    if (pathname === '/__switch/api/ar/models') {
        if (!premierPreview) return json(res, 200, { ok: true, models: catalog });
        agentCatalog.refresh(new URL(req.url, 'http://localhost').searchParams.get('force') === '1')
            .then(data => json(res, 200, { ok: data.freshForMs > 0, ...data })).catch(() => json(res, 503, { ok: false }));
        return;
    }
    if (pathname === '/__switch/api/ar/active-model') return json(res, 200, { ok: true, model: 'gpt-5.6-sol' });
    if (pathname === '/__switch/api/ar/modelmap') return json(res, 200, { ok: true, modelMap: { opus: 'gpt-5.6-sol' } });
    if (pathname === '/__switch/api/ar/keepalive/state') {
        // Visual fixture only; the actual keepalive path is exercised separately
        // by check-keepalive-defaults with a real isolated child and HTTP readback.
        return json(res, 200, { ok: true, cfg: keepaliveCfg, defaults: keepaliveCfg, stats: {}, latency: {}, port: 0 });
    }
    if (pathname === '/__switch/api/go/sessions') return json(res, 200, { ok: true, sessions: [] });
    if (pathname === '/__switch/api/go/active-model') return json(res, 200, { ok: true, model: 'fixture-model' });
    if (pathname.startsWith('/__switch/api/ar/')) return json(res, 200, { ok: true, entries: [], runs: [], shared: [] });
    if (pathname === '/') {
        const banner = '<div style="position:fixed;top:0;left:0;right:0;z-index:10000;padding:3px 12px;background:#153724;color:#bbf7d0;font:11px system-ui;pointer-events:none">Изолированный preview · аккаунт и данные демонстрационные · рабочие настройки не меняются</div>';
        const html = fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'), 'utf8').replace(/(<body\b[^>]*>)/i, '$1' + banner);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
    }
    if (pathname.startsWith('/vendor/')) {
        const filename = pathname.slice('/vendor/'.length);
        if (filename && filename === path.basename(filename) && /^[a-zA-Z0-9_.-]+$/.test(filename)) {
            const file = path.join(ROUTING, 'vendor', filename);
            if (fs.existsSync(file) && fs.statSync(file).isFile()) {
                const type = { '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[path.extname(file)];
                if (type) { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); return res.end(fs.readFileSync(file)); }
            }
        }
    }
    json(res, 404, { ok: false, code: 'preview_fixture_path_unimplemented' });
});
const port = Number(process.env.PUBLICATION_PREVIEW_PORT || 0);
server.on('error', error => { console.error(error.code || error.message); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => {
    origin = 'http://127.0.0.1:' + server.address().port;
    const receipt = { url: origin, pid: process.pid, run, paths, targets, scope: 'isolated fixture; production services untouched' };
    write(path.join(run, 'preview.json'), receipt);

    console.log('PUBLICATION_PREVIEW ' + JSON.stringify(receipt));
});
function shutdown() {
    premierCatalog.close();
    talosCatalog.close();
    agentCatalog.close();
    net.Socket.prototype.connect = connect;
    write(path.join(run, 'final.json'), {
        manifest: gateway.readPublishedManifest(paths), requests, guards, closing: true,
    });
    server.closeAllConnections();
    server.close(() => {});
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
module.exports = { server, run, paths, targets };
