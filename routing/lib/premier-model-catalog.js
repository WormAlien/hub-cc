'use strict';

const DEFAULT_TTL_MS = 300_000;
const RETRY_MS = 45_000;

function parseModels(data) {
    if (!Array.isArray(data?.data) || data.error || data.ok === false || data.has_more === true || data.next || data.next_cursor
        || (data.total !== undefined && data.total !== data.data.length)) return null;
    const models = new Map();
    for (const row of data.data) {
        const id = row?.id;
        if (typeof id !== 'string' || !id || /[\s\x00-\x1f\x7f]/u.test(id)) return null;
        if (!models.has(id)) models.set(id, {
            id,
            supported_endpoint_types: Array.isArray(row.supported_endpoint_types)
                ? row.supported_endpoint_types.filter(value => typeof value === 'string') : [],
        });
    }
    return [...models.values()];
}

// Per-key reads remain usable by Routes discovery, but only a check of the
// current Premier route scope may publish absence. No evidence is persisted.
function createPremierModelCatalog({ getKeys, getPublishedModels, fetchModels, onChange = () => {}, discoverAllKeys = false,
    now = Date.now, ttlMs = DEFAULT_TTL_MS } = {}) {
    const cache = new Map();
    const keyRequests = new Map();
    let scope = null;
    let scopeRequest = null;
    let scopeForced = false;
    let expiration;

    function keys() {
        try { return [...new Set(getKeys().filter(key => typeof key === 'string' && key))]; }
        catch { return []; }
    }

    function readKey(key, force = false, deadline) {
        if (keyRequests.has(key)) return keyRequests.get(key);
        const entry = cache.get(key);
        if (!force && entry?.expiresAt > now()) return Promise.resolve(entry);
        const request = (async () => {
            let models = null;
            let issue = 'invalid_catalog';
            const timeout = AbortSignal.timeout(4_500);
            const signal = deadline ? AbortSignal.any([timeout, deadline]) : timeout;
            try {
                const response = await fetchModels(key, signal);
                if (response.ok && !signal.aborted) {
                    const data = await response.json();
                    if (!signal.aborted) models = parseModels(data);
                } else if (Number.isInteger(response.status)) issue = `HTTP ${response.status}`;
            } catch (error) { issue = error instanceof SyntaxError ? 'invalid_catalog' : 'network_error'; }
            const checkedAt = now();
            const result = { ok: models !== null, models: models || [], expiresAt: checkedAt + (models ? ttlMs : RETRY_MS),
                issue: models ? null : signal.aborted ? 'timeout' : issue };
            cache.delete(key);
            cache.set(key, result);
            if (cache.size > 128) cache.delete(cache.keys().next().value);
            return result;
        })();
        keyRequests.set(key, request);
        request.then(() => keyRequests.delete(key), () => keyRequests.delete(key));
        return request;
    }

    function snapshot() {
        if (!scope) return { models: [], complete: false, freshForMs: 0, check: null };
        const currentKeys = keys();
        const time = now();
        const models = new Map();
        const issues = new Set(currentKeys.length ? [] : ['no_keys']);
        let verified = 0;
        let expiresAt = Infinity;
        for (const key of currentKeys) {
            const result = scope.checked.get(key);
            if (!result) continue;
            if (result.expiresAt <= time) { issues.add('expired'); continue; }
            if (!result.ok) { issues.add(result.issue); continue; }
            verified++;
            expiresAt = Math.min(expiresAt, result.expiresAt);
            for (const model of result.models) if (!models.has(model.id)) models.set(model.id, model);
        }
        return {
            models: [...models.values()],
            complete: currentKeys.length > 0 && verified === currentKeys.length,
            freshForMs: Number.isFinite(expiresAt) ? expiresAt - time : 0,
            check: { checkedAt: scope.checkedAt, verified, total: currentKeys.length, issues: [...issues] },
        };
    }

    function availability() {
        const { models, complete } = snapshot();
        const ids = new Set(models.map(model => model.id));
        return id => ids.has(id) ? 'listed' : complete ? 'missing' : 'unknown';
    }

    function signalChange() {
        clearTimeout(expiration);
        const { freshForMs } = snapshot();
        if (freshForMs > 0) {
            expiration = setTimeout(() => { Promise.resolve(signalChange()).catch(() => {}); }, freshForMs);
            expiration.unref();
        }
        return onChange();
    }

    function refresh(force = false) {
        if (scopeRequest) return force && !scopeForced ? scopeRequest.then(() => refresh(true)) : scopeRequest;
        const currentKeys = keys();
        if (!force && scope?.nextRefreshAt > now() && currentKeys.length === scope.keys.length
            && currentKeys.every((key, index) => key === scope.keys[index])) return Promise.resolve(snapshot());
        scopeForced = force;
        scopeRequest = (async () => {
            const published = getPublishedModels();
            const checked = new Map();
            const found = new Set();
            const deadline = AbortSignal.timeout(11_000);
            // Usually the active key already provides all published IDs.
            // Visit siblings in small batches only if a published ID is absent.
            for (let offset = 0; offset < currentKeys.length && !deadline.aborted;) {
                const batch = currentKeys.slice(offset, offset + (offset ? 3 : 1));
                const results = await Promise.all(batch.map(key => readKey(key, force, deadline)));
                for (const [index, result] of results.entries()) {
                    checked.set(batch[index], result);
                    for (const model of result.models) found.add(model.id);
                }
                offset += batch.length;
                if (!discoverAllKeys && found.size && published.every(id => found.has(id))) break;
                // A failing first batch can be a bad active key. Try the next
                // accounts, but don't fan out across an unresponsive provider.
                if (offset > 1 && results.every(result => !result.ok)) break;
            }
            const time = now();
            const expirations = [...checked.values()].map(result => result.expiresAt);
            if (checked.size < currentKeys.length && (discoverAllKeys || !published.every(id => found.has(id)))) expirations.push(time + RETRY_MS);
            scope = { keys: currentKeys, checked, checkedAt: time, nextRefreshAt: Math.min(time + ttlMs, ...expirations) };
            const sync = await signalChange();
            return { ...snapshot(), ...(sync?.ok === false ? { pickerSyncFailed: true } : {}) };
        })().finally(() => { scopeRequest = null; });
        return scopeRequest;
    }

    return Object.freeze({ readKey, refresh, snapshot, availability, close: () => clearTimeout(expiration) });
}

function createPremierModelsHandler({ catalog, canRefresh, json }) {
    return async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const { searchParams } = new URL(req.url, 'http://127.0.0.1');
            const local = canRefresh(req);
            const force = local && searchParams.get('force') === '1';
            if (searchParams.has('api_key')) {
                const key = searchParams.get('api_key');
                if (!key) return json(res, 400, { ok: false, error: 'api_key required' });
                const { ok, models } = await catalog.readKey(key, force);
                return json(res, 200, { ok, models });
            }
            const result = local ? await catalog.refresh(force) : catalog.snapshot();
            return json(res, 200, { ok: true, canRefresh: local, ...result });
        } catch {
            return json(res, 503, { ok: false, models: [], complete: false, freshForMs: 0 });
        }
    };
}

module.exports = { createPremierModelCatalog, createPremierModelsHandler };
