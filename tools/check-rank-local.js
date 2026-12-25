'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rank = require('../routing/lib/rank-local');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rank-local-'));
try {
    const now = 1800000000000;
    const opts = { now, dir };
    const pair = { provider: 'vendor', model: 'public/model' };
    const add = patch => rank.record({ ...pair, at: now, outcome: 'success', ttft: 120, tps: 40,
        body: 'private-message', ...patch }, opts);
    assert(add());
    assert(add({ outcome: 'failure', ttft: 280 }));
    assert(add({ outcome: 'limit', ttft: null, tps: null }));
    for (const patch of [{ outcome: 'excluded' }, { at: now + 1 }, { model: 'wrong model' },
        { at: now - rank.RETENTION_MS - 1 }, { tps: Infinity }, { provider: 'Bad' }]) assert(!add(patch));
    assert.deepEqual(rank.readBuckets(0, opts), [{ ...pair, at: now, success: 1, failure: 1,
        limit: 1, ttft: 200, tps: 40 }]);
    assert(add({ ttft: 120 }));
    assert.equal(rank.readBuckets(now, opts)[0].ttft, 120);
    assert(add({tps:583000}));
    assert.equal(rank.readBuckets(now, opts)[0].tps,40);
    assert.equal(rank.readBuckets(now, opts)[0].success,3);
    assert(add({ at: now - 1, ttft: null, tps: null }));
    assert.equal(rank.readBuckets(0, opts)[0].at, now - rank.BUCKET_MS);
    assert.equal(rank.readBuckets(now, opts).length, 1);
    for (const name of fs.readdirSync(dir)) assert(!fs.readFileSync(path.join(dir, name), 'utf8').includes('private-message'));
    const catalogFile = path.join(dir, 'catalog.json');
    fs.writeFileSync(catalogFile, JSON.stringify({ 'https://vendor.example/v1': {
        data: ['public/model', 'gpt-image-2', 'public/model'], ts: now } }));
    const config = { ...opts, catalogFile, registry: { vendor: { label: 'Vendor' }, other: {} },
        gateways: { vendor: { HOST: 'vendor.example' } } };
    assert.deepEqual(rank.inventory(config), [
        { provider: 'vendor', label: 'Vendor', models: ['public/model'], access: 'ready' },
        { provider: 'other', label: 'other', models: [], access: 'unknown' }]);
    assert.equal(rank.inventory({ ...config, now: now + 3600000 })[0].access, 'unknown');
    assert.deepEqual(rank.inventory({...config,pickerSnapshot:()=>({complete:true,models:[{id:'listed'},{id:'private@example.org'}]})})[0].models,['listed']);
    const access = pool => rank.inventory({...config, registry:{other:{file:'other-sessions.json'}}, routingDir:dir,secretDir:dir,
        resolveBalance:()=>({accounts:pool?1:0,pool})})[0].access;
    assert.equal(access('$4.00'),'ready'); assert.equal(access('$0.00'),'empty'); assert.equal(access(null),'none');
    fs.writeFileSync(path.join(dir, `local-${now}.json`), '{');
    assert.equal(rank.readBuckets(0, opts).length, 1);
    assert.deepEqual(rank.readBuckets(0, { dir, now: now + rank.RETENTION_MS + 1 }), []);
    console.log('rank-local: PASS');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
