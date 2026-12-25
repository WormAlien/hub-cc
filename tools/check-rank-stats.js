'use strict';

const assert = require('node:assert/strict');
const { aggregate } = require('../routing/lib/rank-stats');

const now = Date.UTC(2026, 11, 25, 12, 0, 0);
function rowsFor(members, at, outcome = 'success', extra = {}) {
  return members.map(member => ({
    provider: 'alpha', model: 'model-public-1', member, at,
    success: outcome === 'success' ? 1 : 0,
    failure: outcome === 'failure' ? 1 : 0,
    limit: outcome === 'limit' ? 1 : 0,
    ttft: 100 + member.charCodeAt(0), tps: 20,
    ...extra
  }));
}

// Public data is fully hidden below three distinct installations, even when counts are large.
assert.equal(aggregate(rowsFor(['a','b','c'],now,'success',{tps:583000}),'30m',now)[0].tps,null);
assert.equal(aggregate(rowsFor(['a','b','c'],now,'success',{tps:500}),'30m',now)[0].tps,500);
assert.deepEqual(aggregate([...rowsFor(['a', 'b'], now - 1000), ...rowsFor(['a', 'b'], now - 500)], '30m', now), []);
const localPair = aggregate(rowsFor(['a'], now - 1000), '30m', now, true)[0];
assert.equal(localPair.status, 'sparse');
assert.equal(localPair.members, 1);

// The metrics window is separate from the always-fresh status window.
const staleHealthy = aggregate(rowsFor(['a', 'b', 'c'], now - 31 * 60 * 1000), '24h', now)[0];
assert.equal(staleHealthy.success, 3);
assert.equal(staleHealthy.status, 'unknown');
assert.equal(staleHealthy.history.length, 24);
assert.equal(staleHealthy.history[22], 'stable');
assert.equal(staleHealthy.history[23], 'unknown');

const step = 300000;
const trio = ['a', 'b', 'c'];
const small = rowsFor(trio, now - step);
assert.equal(aggregate(small, '30m', now)[0].status, 'sparse');
const enough = rowsFor(trio, now - step, 'success', { success: 7 });
enough[0].success = 6;
const stable = aggregate(enough, '30m', now)[0];
assert.equal(stable.status, 'stable');
assert.equal(stable.rate, 100);
assert.equal(stable.lastSuccess, now - step);
assert.equal(stable.history[22], 'stable');
assert.equal(stable.history[23], 'unknown');

const down = aggregate(rowsFor(trio, now - step, 'failure', {failure: 7}), '7d', now)[0];
assert.equal(down.status, 'down');
assert.equal(down.history[22], 'down');

const limitedRows = rowsFor(['a', 'b', 'c'], now - 1000, 'limit');
const limited = aggregate(limitedRows, '30m', now)[0];
assert.equal(limited.limit, 3);
assert.equal(limited.rate, null);
assert.equal(limited.status, 'limited');

// A per-installation cap prevents one busy installation dominating the window.
const cappedRows = [
  ...Array.from({ length: 100 }, (_, index) => ({
    provider: 'alpha', model: 'model-public-1', member: 'a', at: now - index * 1000,
    success: 0, failure: 1, limit: 0, ttft: 500, tps: 10
  })),
  ...rowsFor(['b', 'c'], now - 1000, 'success')
];
const capped = aggregate(cappedRows, '24h', now)[0];
assert.equal(capped.failure, 100);
assert.equal(capped.success, 2);
assert.equal(capped.members, 3);
assert.equal(capped.rate, 2 / 22 * 100);

// History has its own three-member threshold for every hourly bin.
const older = rowsFor(trio, now - 18 * step, 'success', {success: 100});
const sparseHistory = aggregate([...enough, ...older.slice(0, 2)], '24h', now)[0];
assert.equal(sparseHistory.history[21], 'unknown');
assert.equal(aggregate([...older, ...small], '7d', now)[0].status, 'sparse');
assert.equal(aggregate([...older, ...limitedRows], '7d', now)[0].status, 'limited');
assert.equal(aggregate([...older, ...limitedRows.slice(0, 2)], '7d', now)[0].status, 'sparse');
assert.equal(aggregate(rowsFor(trio, now - 8 * step, 'limit'), '7d', now)[0].status, 'unknown');

const mixed = rowsFor(['a'], now - step, 'success', {success: 100, failure: 100, limit: 250});
const single = aggregate(mixed, '30m', now, true)[0];
assert.deepEqual([single.success, single.failure, single.limit, single.rate], [100, 100, 250, 50]);
const split = [{...mixed[0], failure: 0}, {...mixed[0], at: now - 2 * step, success: 0, limit: 0}];
const peers = rowsFor(['b', 'c'], now - step, 'success', {success: 10});
for (const buckets of [mixed, split, split.slice().reverse()]) {
  const pair = aggregate([...buckets, ...peers], '30m', now)[0];
  assert.equal(pair.rate, 75);
  assert.deepEqual([pair.success, pair.failure, pair.limit], [120, 100, 250]);
}
const busy = [...rowsFor(['a'], now - step, 'success', {success: 1000}), ...rowsFor(['b', 'c'], now - step, 'failure')];
const weighted = aggregate(busy, '30m', now)[0];
assert.equal(weighted.rate, 20 / 22 * 100);
assert.equal(weighted.status, 'unstable');
assert.equal(weighted.history[22], 'unstable');

const empty = {...small[2], at: now, success: 0};
assert.deepEqual(aggregate([...small.slice(0, 2), empty], '30m', now), []);
assert.deepEqual(aggregate([...small, {...empty, member: 'd'}], '30m', now), aggregate(small, '30m', now));
const samples = [1, 2, 3].map((ttft, i) => ({...small[0], at: now - (i + 1) * step, ttft, tps: ttft}));
samples.push({...small[1], ttft: 40, tps: 30}, {...small[2], ttft: 90, tps: null});
const metrics = aggregate(samples, '30m', now)[0];
assert.deepEqual([metrics.ttft, metrics.tps], [40, null]);
const alternate = aggregate([...samples.slice(0, -1), {...small[2], ttft: null, tps: 50}], '30m', now)[0];
assert.deepEqual([alternate.ttft, alternate.tps], [null, 30]);
assert.equal(aggregate(samples.slice(0, 3), '30m', now, true)[0].ttft, 2);

// Just before the next upload, the last two completed intervals still count.
const delayed = now + step - 1;
const previous = enough.map(r => ({...r, at: now - 2 * step}));
assert.equal(aggregate(previous, '30m', delayed)[0].status, 'stable');
assert.equal(aggregate(previous, '30m', delayed + 1)[0].status, 'unknown');
const edge = enough.map(r => ({...r, at: now - 6 * step}));
assert.equal(aggregate(edge, '30m', delayed)[0].success, 20);
assert.deepEqual(aggregate(edge, '30m', delayed + 1), []);

// Invalid, future, and malformed rows do not affect any published field.
const valid = rowsFor(['a', 'b', 'c'], now - 1000);
const polluted = aggregate([...valid, { ...valid[0], member: 'private-alias' }, { ...valid[1], at: now + 1 }, { ...valid[2], failure: -4 }], '30m', now)[0];
assert.equal(polluted.members, 4);
assert.equal(polluted.success, 4);
assert.deepEqual(Object.keys(polluted).sort(), [
  'failure', 'history', 'lastSeen', 'lastSuccess', 'limit', 'members', 'model', 'provider', 'rate', 'status', 'success', 'tps', 'ttft'
].sort());

assert.deepEqual(aggregate(valid, 'invalid', now), []);
assert.deepEqual(aggregate(valid, '30m', NaN), []);
console.log('check-rank-stats: PASS');
