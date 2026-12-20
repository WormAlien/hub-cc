'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createJarvisCheckinRunner, BATCH_LIMIT_DEFAULT, BATCH_FUSE, RATE_RETRY_MAX,
  jarvisCheckinWindowStartMs, jarvisBeijingToday,
} = require('../routing/lib/jarvis-checkin-runner');
const scratch = process.env.HERMES_TEST_SCRATCH
  || fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-checkin-runner-'));
fs.mkdirSync(scratch, { recursive: true });
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.error(`FAIL ${name}: ${error.stack || error}`); process.exitCode = 1; }
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const liveAccounts = ids => ids.map(id => ({ id, name: id, api_key: 'sk-fixture-' + id, status: 'live' }));
const BEIJING_TODAY = jarvisBeijingToday();
const BEIJING_YESTERDAY = jarvisBeijingToday(Date.now() - 86_400_000);

(async () => {
  await test('Asia/Shanghai window boundary is UTC+8, not MSK', async () => {
    assert.equal(jarvisBeijingToday(Date.parse('2026-12-20T15:59:59.999Z')), '20261220');
    assert.equal(jarvisBeijingToday(Date.parse('2026-12-20T16:00:00.000Z')), '20261221');
    const midnight = Date.parse('2026-12-20T16:00:00.000Z'); // 2026-12-21 00:00 Asia/Shanghai
    assert.equal(jarvisCheckinWindowStartMs('00:00', midnight + 3600_000), midnight);
    assert.equal(jarvisCheckinWindowStartMs('00:00', midnight - 1), midnight - 86_400_000);
    // 05:30 по Шанхаю = 21:30 UTC предыдущего дня.
    assert.equal(jarvisCheckinWindowStartMs('05:30', midnight + 6 * 3600_000), midnight + 5.5 * 3600_000);
  });

  await test('batch is serialized and reports each account result without stopping on account errors', async () => {
    const active = [], peak = { value: 0 }, done = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => {
        active.push(id); peak.value = Math.max(peak.value, active.length); await wait(8); active.pop();
        if (id === 'b') throw new Error('fixture provider failure');
        done.push(id); return { amount: 320 };
      } },
      accounts: () => liveAccounts(['a', 'b', 'c']), gapMs: 0,
      stateFile: path.join(scratch, 'runner-batch.json'), now: () => new Date('2026-12-20T16:30:00.000Z'),
    });
    const batch = runner.enqueue(['a', 'b', 'c']);
    assert.equal(batch.queued, 3);
    assert.equal(batch.resumed, false);
    await runner.waitForIdle();
    assert.equal(peak.value, 1);
    assert.deepEqual(done, ['a', 'c']);
    const state = runner.snapshot();
    assert.equal(state.runs.length, 3);
    assert.equal(state.runs.filter(run => run.state === 'error').length, 1);
    assert.equal(state.runs.find(run => run.id === 'b').message, 'fixture provider failure');
    assert.equal(state.batch.reason, null);
    assert.equal(state.batch.active, false);
    assert.equal(state.limit, BATCH_LIMIT_DEFAULT);
    assert.equal(state.gapSec, 0);
  });

  await test('cancel removes only waiting claims while preserving a running claim', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const called = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => { called.push(id); if (id === 'a') await gate; return { amount: 300 }; } },
      accounts: () => liveAccounts(['a', 'b', 'c']), gapMs: 0, stateFile: path.join(scratch, 'runner-cancel.json'),
    });
    runner.enqueue(['a', 'b', 'c']);
    await wait(5);
    const canceled = runner.cancel();
    assert.equal(canceled.cancelled, 2);
    assert.equal(canceled.killed, 0);
    release(); await runner.waitForIdle();
    assert.deepEqual(called, ['a']);
    const state = runner.snapshot();
    assert.equal(state.runs.filter(run => run.state === 'cancelled').length, 2);
    assert.equal(state.batch.cancelled, 2);
    assert.equal(state.batch.active, false);
    assert.equal(state.batch.collectAll, false);
  });

  await test('Asia/Shanghai daily schedule is opt-in and enqueues only once per local date', async () => {
    const jobs = [];
    let now = new Date('2026-12-20T01:59:00.000Z');
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => ({ id }) },
      accounts: () => [{ id: 'scheduled', api_key: 'sk-fixture', status: 'live' }], gapMs: 0,
      stateFile: path.join(scratch, 'runner-schedule.json'),
      getConfig: () => ({ enabled: true, time: '10:00', timezone: 'Asia/Shanghai' }), now: () => now,
      onEnqueue: batch => jobs.push(batch.source),
    });
    assert.equal(runner.scheduleTick().scheduled, false);
    now = new Date('2026-12-20T02:00:00.000Z');
    const configured = runner.configure({ enabled: true, time: '10:00', timezone: 'Asia/Shanghai' });
    assert.equal(configured.enabled, true);
    assert.equal(configured.resetHhmmMsk, '00:00');
    assert.equal(runner.scheduleTick().scheduled, true);
    await runner.waitForIdle();
    assert.deepEqual(jobs, ['schedule']);
    assert.equal(runner.scheduleTick().scheduled, false);
    now = new Date('2026-12-21T02:00:00.000Z');
    assert.equal(runner.scheduleTick().scheduled, true);
    await runner.waitForIdle();
    assert.deepEqual(jobs, ['schedule', 'schedule']);
  });

  await test('configure accepts resetHhmmMsk and rejects a malformed one', async () => {
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => ({ id }) }, accounts: () => [], gapMs: 0,
      stateFile: path.join(scratch, 'runner-config.json'),
    });
    const cfg = runner.configure({ enabled: true, time: '10:00', timezone: 'Asia/Shanghai', resetHhmmMsk: '5:30' });
    assert.equal(cfg.resetHhmmMsk, '05:30');
    assert.equal(runner.snapshot().config.resetHhmmMsk, '05:30');
    assert.throws(() => runner.configure({ enabled: true, time: '10:00', timezone: 'Asia/Shanghai', resetHhmmMsk: 'nope' }), /ЧЧ:ММ/);
    assert.throws(() => runner.configure({ enabled: true, time: '10:00', timezone: 'Europe/Moscow' }), /Asia\/Shanghai/);
  });

  await test('fuse trips after 2 consecutive provider failures with a reason and cancels the rest', async () => {
    assert.equal(BATCH_FUSE, 2);
    const called = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => { called.push(id); throw new Error('gateway down'); } },
      accounts: () => liveAccounts(['a', 'b', 'c', 'd']), gapMs: 0, stateFile: path.join(scratch, 'runner-fuse.json'),
    });
    runner.enqueue(['a', 'b', 'c', 'd']);
    await runner.waitForIdle();
    const state = runner.snapshot();
    assert.deepEqual(called, ['a', 'b']);
    assert.equal(state.batch.failed, 2);
    assert.equal(state.batch.reason, 'остановлена: 2 отказа шлюза подряд');
    assert.equal(state.batch.active, false);
    assert.equal(state.batch.cancelled, 2);
    assert.equal(state.runs.filter(run => run.state === 'cancelled').length, 2);
  });

  await test('collectAll takes a second batch automatically up to the ready accounts', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const called = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => { called.push(id); return { amount: 300 }; } },
      accounts: () => liveAccounts(ids), gapMs: 0, stateFile: path.join(scratch, 'runner-collect.json'),
    });
    const result = runner.enqueue(ids, 'manual-all', { collectAll: true });
    assert.equal(result.queued, 6);
    assert.equal(result.resumed, false);
    assert.equal(runner.snapshot().batch.collectAll, true);
    await runner.waitForIdle();
    const state = runner.snapshot();
    assert.deepEqual(called.sort(), ids.slice().sort());
    assert.equal(state.batch.batches, 1);
    assert.equal(state.batch.total, 8);
    assert.equal(state.batch.ok, 8);
    assert.equal(state.batch.active, false);
    assert.equal(state.batch.collectAll, false);
  });

  await test('placeholder non-sk key is skipped by collectAll and manual enqueue', async () => {
    const called = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => { called.push(id); return { amount: 300 }; } },
      accounts: () => [
        { id: 'real', name: 'real', api_key: 'sk-real-key', status: 'live' },
        { id: 'placeholder', name: 'placeholder', api_key: 'no-key-123', status: 'live' },
      ],
      gapMs: 0, stateFile: path.join(scratch, 'runner-placeholder.json'),
    });
    const result = runner.enqueue(['real', 'placeholder'], 'manual-all', { collectAll: true });
    assert.equal(result.queued, 1);
    assert.ok(result.skipped.some(x => x.id === 'placeholder'));
    await runner.waitForIdle();
    assert.deepEqual(called, ['real']);
  });

  await test('fresh done:true skips; stale yesterday done:true does not hide today gift', async () => {
    const accounts = () => [
      { id: 'fresh', name: 'fresh', api_key: 'sk-fresh', status: 'live',
        checkinStatus: { done: true, today: BEIJING_TODAY, amount: 300 } },
      { id: 'stale', name: 'stale', api_key: 'sk-stale', status: 'live',
        checkinStatus: { done: true, today: BEIJING_YESTERDAY, amount: 280 } },
    ];
    const called = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => { called.push(id); return { amount: 320 }; } },
      accounts, gapMs: 0, stateFile: path.join(scratch, 'runner-stale-status.json'),
    });
    const result = runner.enqueue(['fresh', 'stale'], 'manual-all', { collectAll: true });
    assert.equal(result.queued, 1);
    await runner.waitForIdle();
    assert.deepEqual(called, ['stale']);
  });

  await test('manual mark inside window suppresses claim even with fresh done:false', async () => {
    const accounts = () => [{
      id: 'manual', name: 'manual', api_key: 'sk-manual', status: 'live',
      checkinAt: new Date().toISOString(), checkinFrom: 'manual',
      checkinStatus: { done: false, today: BEIJING_TODAY, amount: 300 },
    }];
    const called = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => { called.push(id); return { amount: 300 }; } },
      accounts, gapMs: 0, stateFile: path.join(scratch, 'runner-manual.json'),
    });
    const result = runner.enqueue(['manual'], 'manual-all', { collectAll: true });
    assert.equal(result.queued, 0);
    await runner.waitForIdle();
    assert.equal(called.length, 0);
  });

  await test('restore() stages the snapshot without pumping and reports restored jobs', async () => {
    const stateFile = path.join(scratch, 'runner-restore.json');
    const savedAt = new Date().toISOString();
    fs.writeFileSync(stateFile, JSON.stringify({
      at: savedAt,
      config: { enabled: false, time: '09:00', timezone: 'Asia/Shanghai', resetHhmmMsk: '00:00' },
      events: [], runs: [], savedAt,
      batch: { total: 4, done: 1, ok: 1, failed: 0, cancelled: 0, at: savedAt },
      queue: [{ id: 'a', source: 'manual-all' }, { id: 'b', source: 'manual-all' }, { id: 'gone', source: 'manual-all' }],
    }, null, 2));
    let called = 0;
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async () => { called++; return { amount: 300 }; } },
      accounts: () => liveAccounts(['a', 'b']), gapMs: 0, stateFile,
    });
    const restored = runner.restore();
    assert.equal(restored.jobs, 2);
    assert.equal(restored.wasDone, 1);
    assert.equal(restored.settled, 1);
    let state = runner.snapshot();
    assert.equal(state.batch.restored.jobs, 2);
    assert.equal(state.batch.active, true);
    await wait(20);
    assert.equal(called, 0);
    assert.equal(state.runs.filter(run => run.state === 'queued').length, 2);
    const resumed = runner.enqueue([], 'manual', { collectAll: false });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.queued, 2);
    await runner.waitForIdle();
    assert.equal(called, 2);
    state = runner.snapshot();
    assert.equal(state.batch.restored, null);
    assert.equal(state.batch.ok, 2);
  });

  await test('already-claimed maps to done with checkedIn false and does not trip the fuse', async () => {
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async () => {
        throw Object.assign(new Error('подарок уже получен сегодня'), { statusCode: 409, reason: 'CHECKIN_ALREADY_CLAIMED' });
      } },
      accounts: () => liveAccounts(['a', 'b', 'c']), gapMs: 0, stateFile: path.join(scratch, 'runner-already.json'),
    });
    runner.enqueue(['a', 'b', 'c']);
    await runner.waitForIdle();
    const state = runner.snapshot();
    const run = state.runs.find(item => item.id === 'a');
    assert.equal(run.state, 'done');
    assert.equal(run.checkedIn, false);
    assert.equal(run.message, 'уже получен сегодня');
    assert.equal(state.batch.ok, 3);
    assert.equal(state.batch.failed, 0);
    assert.equal(state.batch.reason, null);
  });

  await test('429 retries the same account with rate_limit failureKind and retryAt', async () => {
    assert.equal(RATE_RETRY_MAX, 3);
    const attempts = [];
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async id => {
        attempts.push(id);
        if (attempts.length < 3) throw Object.assign(new Error('HTTP 429'), { status: 429 });
        return { amount: 300 };
      } },
      accounts: () => liveAccounts(['a']), gapMs: 0, rateRetryCooldownMs: 5,
      stateFile: path.join(scratch, 'runner-rate.json'),
    });
    runner.enqueue(['a']);
    await runner.waitForIdle();
    assert.equal(attempts.length, 3);
    const state = runner.snapshot();
    assert.equal(state.batch.ok, 1);
    assert.equal(state.runs.find(run => run.id === 'a').state, 'done');
  });

  await test('snapshot exposes the hard API contract shape', async () => {
    const runner = createJarvisCheckinRunner({
      checkin: { claim: async () => ({ amount: 300 }) },
      accounts: () => liveAccounts(['a']), gapMs: 2500, stateFile: path.join(scratch, 'runner-contract.json'),
    });
    runner.enqueue(['a']); await runner.waitForIdle();
    const state = runner.snapshot();
    assert.deepEqual(Object.keys(state).sort(), ['batch', 'config', 'events', 'gapSec', 'limit', 'runs', 'scheduleLastRun'].sort());
    assert.deepEqual(Object.keys(state.batch).sort(),
      ['active', 'batches', 'cancelled', 'collectAll', 'done', 'failed', 'ok', 'reason', 'restored', 'total'].sort());
    assert.deepEqual(Object.keys(state.config).sort(), ['enabled', 'resetHhmmMsk', 'time', 'timezone'].sort());
    const keys = ['id', 'label', 'name', 'state', 'message', 'amount', 'status', 'source', 'queuedAt', 'startedAt', 'finishedAt', 'retryAt', 'failureKind', 'checkedIn'];
    assert.deepEqual(Object.keys(state.runs[0]).sort(), keys.slice().sort());
    assert.equal(state.gapSec, 3);
  });

  if (!process.exitCode) console.log(`PASS Jarvis check-in runner: ${passed} cases`);
})();
