'use strict';

// Owner preference, not a model allowlist. Reading a fresh installation must not
// create files or opt any provider in. Never derive this setting from publications.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { acquireManifestLock, releaseManifestLock } = require('./api-gateway');
const durable = require('./durable-write');

const validProvider = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name)
    && !['constructor', 'prototype', '__proto__'].includes(name);
const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }); };

function createAutoAddPolicy(manifestPath) {
    const file = path.join(path.dirname(manifestPath), 'runtime', path.basename(manifestPath) + '.auto-add.json');
    function read() {
        let doc;
        try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (error) {
            if (error.code === 'ENOENT') return { revision: 0, enabled: [] };
            fail('api_gateway_auto_add_unavailable', 503);
        }
        if (!doc || Object.keys(doc).sort().join(',') !== 'enabled,revision,version' || doc.version !== 1
            || !Number.isSafeInteger(doc.revision) || doc.revision < 1 || !Array.isArray(doc.enabled)
            || !doc.enabled.every((name, i) => validProvider(name) && (!i || doc.enabled[i-1] < name))) {
            fail('api_gateway_auto_add_unavailable', 503);
        }
        return { revision: doc.revision, enabled: doc.enabled };
    }
    function set(input, supported) {
        if (!input || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'enabled,expectedRevision,provider'
            || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
            || !validProvider(input.provider) || typeof input.enabled !== 'boolean') fail('api_gateway_dashboard_invalid_input', 400);
        if (!supported.includes(input.provider)) fail('api_gateway_unknown_provider', 404);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const lock = file + '.lock', fd = acquireManifestLock(lock);
        try {
            const current = read();
            if (current.revision !== input.expectedRevision) fail('api_gateway_revision_conflict', 409);
            const next = new Set(current.enabled);
            if (next.has(input.provider) === input.enabled) return current;
            if (input.enabled) next.add(input.provider); else next.delete(input.provider);
            const result = { revision: current.revision + 1, enabled: [...next].sort() };
            durable.writeAtomic(file, JSON.stringify({ version: 1, ...result }, null, 2) + '\n');
            const observed = read();
            if (!isDeepStrictEqual(result, observed)) fail('api_gateway_auto_add_readback_failed', 409);
            return observed;
        } finally { releaseManifestLock(lock, fd); }
    }
    return Object.freeze({ read, set });
}
module.exports = { createAutoAddPolicy };
