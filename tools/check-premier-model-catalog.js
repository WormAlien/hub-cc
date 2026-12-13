'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPremierModelCatalog } = require('../routing/lib/premier-model-catalog');

function fixture(t, keys = ['active', 'pool']) {
    let now = 1_000;
    const replies = new Map(), calls = [], changes = [];
    const catalog = createPremierModelCatalog({
        getKeys: () => keys,
        getPublishedModels: () => ['vendor/exact-model', 'other'],
        fetchModels: async key => {
            calls.push(key);
            const reply = replies.get(key);
            if (reply instanceof Error) throw reply;
            return reply;
        },
        now: () => now,
        ttlMs: 200,
        onChange: () => changes.push(catalog.availability()('vendor/exact-model')),
    });
    t.after(() => catalog.close());
    const answer = (key, ids) => replies.set(key, { ok: true, json: async () => ({ data: ids.map(id => ({ id })) }) });
    return { catalog, calls, changes, reply: (key, value) => replies.set(key, value), answer, advance: value => { now += value; } };
}

test('a missing ID requires complete fresh evidence; a successful empty catalog is evidence', async t => {
    const f = fixture(t);
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'unknown');
    f.answer('active', ['other']);
    f.answer('pool', ['vendor/exact-model']);
    await f.catalog.refresh();
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'listed');
    assert.deepEqual(f.catalog.snapshot().models.map(model => model.id), ['other', 'vendor/exact-model']);
    f.answer('pool', []);
    await f.catalog.refresh(true);
    assert.equal(f.catalog.snapshot().complete, true);
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'missing');
    f.answer('active', []);
    await f.catalog.refresh(true);
    assert.equal(f.catalog.snapshot().complete, true);
    assert.deepEqual(f.catalog.snapshot().models, []);
    assert.equal(f.catalog.availability()('other'), 'missing');
    f.answer('active', ['vendor/exact-model', 'other']);
    f.calls.length = 0;
    await f.catalog.refresh(true);
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'listed');
    assert.deepEqual(f.calls, ['active'], 'do not check the pool when the first catalog already confirms all publications');
    assert.deepEqual(f.changes, ['listed', 'missing', 'missing', 'listed']);
});

test('HTTP 429, timeout and invalid or paginated successes never mean missing', async t => {
    const f = fixture(t);
    f.answer('active', ['other']);
    f.answer('pool', []);
    await f.catalog.refresh();
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'missing');
    for (const reply of [
        { ok: false, status: 429 }, new Error('timeout'),
        { ok: true, json: async () => ({}) },
        { ok: true, json: async () => ({ data: [], error: { code: 'rate_limit' } }) },
        { ok: true, json: async () => ({ data: [], has_more: true }) },
        { ok: true, json: async () => ({ data: [{ id: 'invalid id' }] }) },
    ]) {
        f.reply('pool', reply);
        await f.catalog.refresh(true);
        assert.equal(f.catalog.snapshot().complete, false);
        assert.equal(f.catalog.availability()('vendor/exact-model'), 'unknown');
        assert.equal(f.catalog.availability()('other'), 'listed');
    }
});

test('expired evidence and changed route keys cannot label a model missing', async t => {
    const keys = ['active'];
    const f = fixture(t, keys);
    f.answer('active', []);
    await f.catalog.refresh();
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'missing');
    f.advance(201);
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'unknown');
    await f.catalog.refresh();
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'missing');
    keys.push('new');
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'unknown');
    keys.length = 0;
    await f.catalog.refresh(true);
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'unknown');
    assert.equal(f.catalog.snapshot().complete, false);
});

test('per-key reads do not confuse one key catalog with another or with pool evidence', async t => {
    const f = fixture(t);
    f.answer('active', ['other']);
    f.answer('pool', ['vendor/exact-model']);
    assert.deepEqual((await f.catalog.readKey('active')).models.map(model => model.id), ['other']);
    assert.deepEqual((await f.catalog.readKey('pool')).models.map(model => model.id), ['vendor/exact-model']);
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'unknown');
    await f.catalog.refresh();
    assert.deepEqual(f.calls, ['active', 'pool'], 'the scope reuses fresh per-key evidence');
    assert.equal(f.catalog.availability()('vendor/exact-model'), 'listed');
});

test('a failed refresh explains what was checked without returning keys or upstream bodies', async t => {
    const keys = ['active', 'pool'];
    const f = fixture(t, keys);
    f.reply('active', { ok: false, status: 429 });
    f.reply('pool', { ok: true, json: async () => ({ data: [], has_more: true, next: 'private-cursor' }) });
    const result = await f.catalog.refresh(true);
    assert.equal(result.complete, false);
    assert.deepEqual(result.check, { checkedAt: 1000, verified: 0, total: 2, issues: ['HTTP 429', 'invalid_catalog'] });
    assert.deepEqual(f.catalog.snapshot().check, result.check);
    f.answer('active', []); f.answer('pool', []);
    assert.deepEqual((await f.catalog.refresh(true)).check, { checkedAt: 1000, verified: 2, total: 2, issues: [] });
    keys.length = 0;
    assert.deepEqual((await f.catalog.refresh(true)).check, { checkedAt: 1000, verified: 0, total: 0, issues: ['no_keys'] });
});

test('manual refresh during a background check performs one fresh follow-up for all waiting clicks', async t => {
    let release, calls = 0;
    const first = new Promise(resolve => { release = resolve; });
    const catalog = createPremierModelCatalog({ getKeys: () => ['fixture'], getPublishedModels: () => ['returning'],
        fetchModels: async () => {
            const data = ++calls === 1 ? await first : [{ id: 'returning' }];
            return { ok: true, json: async () => ({ data }) };
        } });
    t.after(() => catalog.close());
    const automatic = catalog.refresh();
    const clicks = [catalog.refresh(true), catalog.refresh(true)];
    release([]);
    assert.deepEqual((await automatic).models, []);
    for (const result of await Promise.all(clicks)) assert.deepEqual(result.models.map(row => row.id), ['returning']);
    assert.equal(calls, 2);
});

test('automatic Premier discovery also finds a new model outside the first key with no publications yet', async t => {
    const catalog = createPremierModelCatalog({ discoverAllKeys: true, getKeys: () => ['a', 'b'], getPublishedModels: () => [],
        fetchModels: async key => ({ ok: true, json: async () => ({ data: [{ id: key === 'a' ? 'first-chat' : 'vendor/new-chat' }] }) }) });
    t.after(() => catalog.close());
    const snapshot = await catalog.refresh();
    assert.deepEqual(snapshot.models.map(model => model.id), ['first-chat', 'vendor/new-chat']);
    assert.equal(snapshot.complete, true);
});
