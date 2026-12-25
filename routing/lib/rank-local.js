'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'rank-data');
const BUCKET_MS = 300000;
const HOUR = 3600000;
const RETENTION_MS = 168 * HOUR;
const outcomes = ['success', 'failure', 'limit'];
const providerId = s => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s);
const modelId = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+:/@-]{0,255}$/.test(s)
    && !s.includes('//') && !/(^|\/)sk-|@|^https?:/i.test(s);
const metric = n => Number.isFinite(n) && n >= 0;
// Use ACTIVE's ceiling for buffered responses, including older on-disk samples.
const validRate = n => metric(n) && n > 0 && n <= 500;
const hourOf = at => Math.floor(at / HOUR) * HOUR;
const shard = (dir, hour) => path.join(dir, `local-${hour}.json`);

function load(dir, hour) {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(shard(dir, hour), 'utf8')); }
    catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
        throw error;
    }
    if (!Array.isArray(rows)) return [];
    return rows.filter(r => r && providerId(r.provider) && modelId(r.model)
        && Number.isSafeInteger(r.at) && hourOf(r.at) === hour && r.at % BUCKET_MS === 0
        && outcomes.every(k => Number.isSafeInteger(r[k]) && r[k] >= 0)
        && [r.ttft, r.tps].every(a => Array.isArray(a) && a.length <= 101 && a.every(metric)))
        .map(({ provider, model, at, success, failure, limit, ttft, tps }) =>
            ({ provider, model, at, success, failure, limit, ttft, tps }));
}

// Frontdoor is the sole writer. Readers in the dashboard see complete hourly files.
let lastSweep;
function record(event, { dir = DATA_DIR, now = Date.now() } = {}) {
    try {
        const { provider, model, at, outcome, ttft, tps } = event;
        if (!providerId(provider) || !modelId(model) || !outcomes.includes(outcome)
            || !Number.isSafeInteger(at) || at < 0 || at > now
            || [ttft, tps].some(n => n != null && !metric(n))) return false;
        const start = Math.floor(at / BUCKET_MS) * BUCKET_MS;
        if (start < now - RETENTION_MS) return false;
        const hour = hourOf(at);
        fs.mkdirSync(dir, { recursive: true });
        const sweep = `${dir}:${hourOf(now)}`;
        if (lastSweep !== sweep) {
            for (const name of fs.readdirSync(dir)) {
                const match = /^local-(\d+)\.json$/.exec(name);
                if (match && Number(match[1]) + HOUR <= now - RETENTION_MS) {
                    try { fs.unlinkSync(path.join(dir, name)); } catch { /* retry next sweep */ }
                }
            }
            lastSweep = sweep;
        }
        const rows = load(dir, hour);
        let row = rows.find(r => r.at === start && r.provider === provider && r.model === model);
        if (!row) {
            row = { provider, model, at: start, success: 0, failure: 0, limit: 0, ttft: [], tps: [] };
            rows.push(row);
        }
        if (!Number.isSafeInteger(++row[outcome])) return false;
        // Bounded numeric samples survive restarts; no request metadata or bodies.
        for (const [samples, value] of [[row.ttft, ttft], [row.tps, tps]]) {
            if (value == null || (samples === row.tps && !validRate(value))) continue;
            samples.push(value);
            if (samples.length > 101) samples.shift();
        }
        const file = shard(dir, hour);
        const tmp = `${file}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
            fs.renameSync(tmp, file);
        } catch (error) {
            try { fs.unlinkSync(tmp); } catch {}
            throw error;
        }
        return true;
    } catch { return false; }
}

function median(values) {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    const i = values.length >> 1;
    return values.length % 2 ? values[i] : values[i - 1] / 2 + values[i] / 2;
}

function readBuckets(since = 0, { dir = DATA_DIR, now = Date.now() } = {}) {
    const cutoff = Math.max(now - RETENTION_MS, since);
    const result = [];
    if (!Number.isSafeInteger(now) || !Number.isFinite(cutoff) || cutoff > now) return result;
    let files;
    try { files = new Set(fs.readdirSync(dir)); } catch { return []; }
    for (let hour = hourOf(cutoff); hour <= now; hour += HOUR) {
        if (!files.has(`local-${hour}.json`)) continue;
        try {
            for (const row of load(dir, hour)) {
                if (row.at >= cutoff && row.at <= now) {
                    result.push({ ...row, ttft: median(row.ttft), tps: median(row.tps.filter(validRate)) });
                }
            }
        } catch { /* isolate unreadable hours */ }
    }
    return result.sort((a, b) => a.at - b.at);
}

function accessOf(provider, meta, recent, options) {
    if (meta?.file || meta?.kind === 'a6api') {
        const routingDir = options.routingDir || ROOT;
        const secretDir = options.secretDir || path.join(require('node:os').homedir(),'.secrets');
        const balance = (options.resolveBalance || require('./active-feed').resolveBalance)(provider,{routingDir,secretDir});
        if (balance.accounts && balance.pool) {
            const value = Number(balance.pool.replace(/[^\d.]/g,''));
            if (/\d/.test(balance.pool) && value === 0) return 'empty';
            if (value > 0 || balance.pool === '∞') return 'ready';
        }
        if (!recent && meta.file && ![secretDir,routingDir,path.join(routingDir,'..',provider)]
            .some(root => fs.existsSync(path.join(root,meta.file)))) return 'none';
    }
    return recent ? 'ready' : 'unknown';
}

function inventory(options = {}) {
    try {
        const registry = options.registry || require('./active-feed').PROVIDERS;
        const gateways = options.gateways || require('../../tools/gateways.config.json');
        const catalog = require('./routes-catalog');
        const snapshot = catalog.readSnapshot(options.catalogFile);
        const hosts = options.hosts || require('./ref-codes').PROVIDERS;
        const now = options.now ?? Date.now();
        const ready = new Set(options.publicOnly ? [] : readBuckets(now - 1800000, options).filter(r => r.success).map(r => r.provider));
        const result = [];
        for (const provider of new Set([...Object.keys(registry), ...Object.keys(gateways)])) {
            if (!providerId(provider) || ['local','custom','official','freemodel_rotator','fm_openai','vyce_openai','apihelper','omniroute','fluxnat'].includes(provider)) continue;
            const gateway = gateways[provider];
            const host = gateway?.HOST || catalog.EXTRA_HOSTS[provider] || hosts[provider]?.host;
            let models = host ? snapshot[String(host).toLowerCase()]?.models : [];
            try {
                const live = options.pickerSnapshot?.(provider);
                if (Array.isArray(live?.models)) {
                    const ids = live.models.map(m => typeof m === 'string' ? m : m?.id).filter(modelId);
                    models = live.complete ? ids : [...new Set([...(models || []), ...ids])];
                }
            } catch { /* no usable live evidence: retain the last public snapshot */ }
            const label = registry[provider]?.label || gateway?.NAME || provider;
            result.push({ provider, label, models: (models || []).filter(modelId).sort(),
                access: options.publicOnly ? 'unknown' : accessOf(provider,registry[provider],ready.has(provider),options) });
        }
        return result;
    } catch { return []; }
}

module.exports = { record, readBuckets, inventory, BUCKET_MS, RETENTION_MS, DATA_DIR };
