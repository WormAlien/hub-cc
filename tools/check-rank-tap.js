'use strict';
const assert = require('node:assert/strict');
const { createRankTap } = require('../routing/lib/rank-tap');
const options = { provider: 'vendor', model: 'a/b', models: { 'vendor/a/b': {} } };
function run(statusCode, values, close = false, broken = false) {
    const events = [], handlers = {};
    const res = { statusCode, once(name, fn) { handlers[name] = fn; } };
    const tap = createRankTap(res, { ...options, start: 100, record: e => events.push(e) });
    const original = Date.now;
    let now = 100;
    try {
        Date.now = () => now;
        for (const v of values) { now += 50; tap.observe(v); }
        now = 1200;
        if (broken) tap.upstreamError();
        if (!close) handlers.finish();
        handlers.close();
    } finally { Date.now = original; }
    assert.equal(events.length, 1);
    return events[0];
}
assert.deepEqual(run(200, [{ type: 'ping' }, { delta: { text: 'private' } }, { usage: { output_tokens: 11 } }]),
    { provider: 'vendor', model: 'a/b', at: 1200, outcome: 'success', ttft: 100, tps: 10 });
assert.equal(run(200, [{ choices: [{ message: { tool_calls: [{ function: { name: 'fn' } }] } }] }]).outcome, 'success');
assert.equal(run(200, [{ content: [{ text: ' ' }] }]).outcome, 'failure');
assert.equal(run(200, [], true).outcome, 'excluded');
assert.equal(run(200, [], true, true).outcome, 'failure');
assert.equal(run(429, []).outcome, 'limit');
assert.equal(run(403, []).outcome, 'excluded');
assert.equal(run(503, []).outcome, 'failure');
assert.equal(createRankTap({}, { ...options, model: 'private-alias' }), null);
assert.equal(createRankTap({}, { ...options, provider: 'local' }), null);
console.log('rank-tap OK');
