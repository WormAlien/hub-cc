'use strict';
// Проверка модуля суточного сброса Hollow без сети и без живого пула: подставной
// keyStatus, пул на диске (каждый accounts() читает заново, как hlLoad).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHollowCheckin, utcToday, utcWindowStart } = require('../routing/lib/hollow-checkin');

const scratch = process.env.HERMES_TEST_SCRATCH
  || fs.mkdtempSync(path.join(os.tmpdir(), 'hollow-checkin-module-'));
fs.mkdirSync(scratch, { recursive: true });
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.error(`FAIL ${name}: ${error.stack || error}`); process.exitCode = 1; }
}

const NOW = new Date('2026-12-21T16:30:00.000Z'); // 16:30 UTC
const baseAccount = () => ({
  id: 'hl-a', name: 'default', email: 'default', api_key: 'sk-fixture-a', status: 'live',
});

function harness(handlers = {}) {
  let disk = [baseAccount()];
  const calls = [];
  const saved = [];
  const checkin = createHollowCheckin({
    accounts: () => JSON.parse(JSON.stringify(disk)),
    saveAccounts: all => { disk = JSON.parse(JSON.stringify(all)); saved.push(JSON.parse(JSON.stringify(all))); },
    keyStatus: async account => {
      calls.push({ id: account.id });
      if (handlers.keyStatus) return handlers.keyStatus(account);
      return { balance: 525, spent: 0.03 };
    },
    stateFile: path.join(scratch, `state-${Math.random().toString(36).slice(2)}.json`),
    now: () => NOW,
  });
  return { checkin, calls, saved, get disk() { return disk; } };
}

(async () => {
  await test('utcToday is the UTC calendar date', () => {
    assert.equal(utcToday(new Date('2026-12-21T23:59:59.999Z')), '20261221');
    assert.equal(utcToday(new Date('2026-12-22T00:00:00.000Z')), '20261222');
  });

  await test('utcWindowStart: 00:00 UTC boundary falls back a day before midnight', () => {
    const before = Date.parse('2026-12-21T23:59:59.000Z');
    const after = Date.parse('2026-12-22T00:00:01.000Z');
    assert.equal(utcWindowStart('00:00', before), Date.parse('2026-12-21T00:00:00.000Z'));
    assert.equal(utcWindowStart('00:00', after), Date.parse('2026-12-22T00:00:00.000Z'));
    assert.equal(utcWindowStart('06:30', after), Date.parse('2026-12-21T06:30:00.000Z'));
  });

  await test('getStatus stores status and balance from keyStatus', async () => {
    const h = harness({ keyStatus: async () => ({ balance: 524.99, spent: 0.03 }) });
    const status = await h.checkin.getStatus('hl-a');
    assert.equal(status.balance, 524.99);
    assert.equal(status.today, '20261221');
    assert.equal(h.disk[0].balance, 524.99);
    assert.equal(h.disk[0].balanceSource, 'key');
    assert.equal(h.disk[0].checkinStatus.done, false);
  });

  await test('claim marks UTC window; second claim in same window -> CHECKIN_ALREADY_CLAIMED', async () => {
    const h = harness({ keyStatus: async () => ({ balance: 500, spent: 0.01 }) });
    const result = await h.checkin.claim('hl-a');
    assert.equal(result.balance, 500);
    assert.equal(result.amount, 500);
    assert.equal(h.disk[0].checkinFrom, 'api');
    assert.equal(h.disk[0].checkinAmount, 500);
    await assert.rejects(() => h.checkin.claim('hl-a'), err =>
      err.reason === 'CHECKIN_ALREADY_CLAIMED' && err.statusCode === 409);
  });

  await test('manual mark on, then claim says already; manual off -> claim possible again', async () => {
    const h = harness();
    const on = h.checkin.mark('hl-a', true);
    assert.equal(on.checkinFrom, 'manual');
    await assert.rejects(() => h.checkin.claim('hl-a'), err => err.reason === 'CHECKIN_ALREADY_CLAIMED');
    h.checkin.mark('hl-a', false);
    assert.equal(h.disk[0].checkinAt, undefined);
    assert.equal(h.disk[0].checkinStatus, undefined);
    const res = await h.checkin.claim('hl-a');
    assert.equal(res.balance, 525);
  });

  await test('dead / no_key accounts are refused with 409', async () => {
    const h = harness();
    for (const status of ['dead', 'no_key']) {
      const direct = createHollowCheckin({
        accounts: () => [{ id: 'x', api_key: status === 'dead' ? 'sk-1' : 'stub', status }],
        keyStatus: async () => ({ balance: 1, spent: 0 }),
        stateFile: path.join(scratch, `state-dead-${status}.json`),
        now: () => NOW,
      });
      await assert.rejects(() => direct.getStatus('x'), err => err.statusCode === 409);
    }
  });

  await test('configure validates timezone and reset hhmm', () => {
    const h = harness();
    assert.throws(() => h.checkin.configure({ enabled: true, time: '25:00', timezone: 'UTC' }), err => err.statusCode === 400);
    assert.throws(() => h.checkin.configure({ enabled: true, time: '09:00', timezone: 'Asia/Shanghai' }), err => err.statusCode === 400);
    const cfg = h.checkin.configure({ enabled: true, time: '09:00', timezone: 'UTC', resetHhmmUtc: '6:30' });
    assert.equal(cfg.resetHhmmUtc, '06:30');
    assert.equal(cfg.enabled, true);
  });

  if (process.exitCode) console.error(`FAILED (${passed} passed)`);
  else console.log(`PASS hollow-checkin module: ${passed} cases`);
})();
