'use strict';

// A negative cache for picker projections, never a second publication list.
// It can suppress only an existing publication of the same generation. A failed
// catalog check is not evidence of either disappearance or recovery.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const durable = require('./durable-write');

// Explicit OFF is owner intent (in the canonical manifest), not catalog evidence.
function optOutFields(current, models, explicitlyHidden) {
    const off = new Set(current.autoPublishOff || []);
    for (const id of [...Object.keys(current.models), ...(explicitlyHidden ? [explicitlyHidden] : [])]) {
        if (!Object.hasOwn(models, id)) off.add(id);
    }
    for (const id of off) if (Object.hasOwn(models, id)) off.delete(id);
    return off.size ? { autoPublishOff: [...off].sort() } : {};
}

const fileFor = manifestPath => path.join(path.dirname(manifestPath), 'runtime', path.basename(manifestPath) + '.picker-visibility.json');
const validMask = mask => mask && typeof mask === 'object' && !Array.isArray(mask)
    && Object.entries(mask).every(([id, stamp]) => id.includes('/') && typeof stamp === 'string');

function read(manifestPath) {
    try {
        const state = JSON.parse(fs.readFileSync(fileFor(manifestPath), 'utf8'));
        if (state.version !== 1 || !validMask(state.hidden) || !validMask(state.previous)
            || (Object.hasOwn(state, 'pending') && !validMask(state.pending))) throw new Error('invalid picker visibility cache');
        return state;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { version: 1, hidden: {}, previous: {} };
    }
}

function project(manifest, hidden) {
    return { ...manifest, models: Object.fromEntries(Object.entries(manifest.models).filter(([id, meta]) =>
        !Object.hasOwn(hidden, id) || hidden[id] !== meta.publishedAt)) };
}

function current(manifest, manifestPath) { return project(manifest, read(manifestPath).hidden); }

// Save just the generations being introduced, before the canonical write. After a
// crash or a failed client sync this reconstructs its last exact managed projection.
function rememberDiscovery(manifestPath, before, next, durableImpl) {
    const state = read(manifestPath);
    const pending = { ...state.pending };
    for (const [id, meta] of Object.entries(next.models)) if (!Object.hasOwn(before.models, id)) pending[id] = meta.publishedAt;
    if (!isDeepStrictEqual(pending, state.pending || {})) durableImpl.writeAtomic(fileFor(manifestPath), JSON.stringify({ ...state, pending }) + '\n');
}

// Caller holds the canonical manifest lock. Remember the preceding mask so an
// interrupted client write can be repaired without adopting a custom picker.
function reconcile(manifest, manifestPath, availability, durableImpl = durable) {
    const old = read(manifestPath);
    const hidden = {};
    for (const [id, meta] of Object.entries(manifest.models)) {
        const status = availability(id);
        if (status === 'missing' || status !== 'listed' && old.hidden[id] === meta.publishedAt) hidden[id] = meta.publishedAt;
    }
    const changed = !isDeepStrictEqual(old.hidden, hidden);
    const state = changed ? { ...old, hidden, previous: old.hidden } : old;
    if (changed) durableImpl.writeAtomic(fileFor(manifestPath), JSON.stringify(state) + '\n');
    const accepted = [project(manifest, old.hidden), project(manifest, old.previous), manifest];
    if (old.pending) accepted.push(...accepted.map(view => project(view, old.pending)));
    return { next: project(manifest, hidden), accepted,
        reconcileClients: changed || !!old.pending || !!Object.keys(hidden).length || !!Object.keys(old.previous).length,
        finish() {
            if (!state.pending) return;
            const { pending, ...complete } = state;
            durableImpl.writeAtomic(fileFor(manifestPath), JSON.stringify(complete) + '\n');
        } };
}

module.exports = { current, reconcile, optOutFields, rememberDiscovery };
