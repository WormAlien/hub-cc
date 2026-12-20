'use strict';
// Проверка модуля ежедневного подарка JarvisAI без сети и без живого пула:
// подставной perksCall, пул на диске (каждый accounts() читает заново, как jvLoad).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createJarvisCheckin, beijingToday } = require('../routing/lib/jarvis-checkin');

const scratch = process.env.HERMES_TEST_SCRATCH
  || fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-checkin-module-'));
fs.mkdirSync(scratch, { recursive: true });
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.error(`FAIL ${name}: ${error.stack || error}`); process.exitCode = 1; }
}

const TODAY = '20261221';
const NOW = new Date('2026-12-20T16:30:00.000Z'); // 00:30 Asia/Shanghai, 21 декабря
const baseAccount = () => ({
  id: 'jv-a', name: 'demo@example.test', email: 'demo@example.test',
  api_key: 'sk-fixture-a', status: 'live', panel: { access: 'old-panel' },
});

function harness(handlers = {}) {
  let disk = [baseAccount()];
  const calls = [];
  const saved = [];
  const checkin = createJarvisCheckin({
    accounts: () => JSON.parse(JSON.stringify(disk)),
    saveAccounts: all => { disk = JSON.parse(JSON.stringify(all)); saved.push(JSON.parse(JSON.stringify(all))); },
    perksCall: async (account, apiPath, method) => {
      calls.push({ id: account.id, path: apiPath, method });
      if (handlers.call) return handlers.call(account, apiPath, method);
      if (apiPath === '/status') return { checkin: { done: false, today: TODAY, amount: 300, streak: 3 } };
      if (apiPath === '/checkin') return { ok: true, amount: 300, streak: 3 };
      throw new Error('unexpected path ' + apiPath);
    },
    refreshBalance: handlers.refreshBalance,
    stateFile: path.join(scratch, `state-${Math.random().toString(36).slice(2)}.json`),
    now: () => NOW,
  });
  return { checkin, calls, saved, get disk() { return disk; } };
}

(async () => {
  await test('beijingToday uses UTC+8 YYYYMMDD at midnight boundary', async () => {
    assert.equal(beijingToday(new Date('2026-12-20T15:59:59.999Z')), '20261220');
    assert.equal(beijingToday(new Date('2026-12-20T16:00:00.000Z')), '20261221');
  });

  await test('getStatus stores fresh status; stale yesterday done:true is not today', async () => {
    const h = harness({ call: async () => ({ checkin: { done: true, today: '20261220', amount: 280, streak: 5 } }) });
    await h.checkin.getStatus('jv-a');
    assert.equal(h.disk[0].checkinStatus.done, true);
    assert.equal(h.disk[0].checkinStatus.today, '20261220');
    assert.equal(h.disk[0].checkinAt, undefined, 'stale done:true must not mark today');
    assert.equal(h.disk[0].checkinAmount, undefined);

    const fresh = harness({ call: async () => ({ checkin: { done: true, today: TODAY, amount: 320, streak: 4 } }) });
    await fresh.checkin.getStatus('jv-a');
    assert.equal(fresh.disk[0].checkinAt, NOW.toISOString());
    assert.equal(fresh.disk[0].checkinFrom, 'status');
    assert.equal(fresh.disk[0].checkinAmount, 320);
    assert.equal(fresh.disk[0].checkinStreak, 4);
  });

  await test('claim posts once, persists relogin panel, after-status and refreshed balance', async () => {
    let balanceRefreshed = false;
    let statusCalls = 0;
    const h = harness({
      call: async (account, apiPath) => {
        if (apiPath === '/status') {
          statusCalls++;
          return { checkin: statusCalls === 1
            ? { done: false, today: TODAY, amount: 320, streak: 4 }
            : { done: true, today: TODAY, amount: 320, streak: 4 } };
        }
        // jvPerksCall обновляет panel при перелогине внутри claim.
        account.panel = { access: 'fresh-panel' };
        return { ok: true, amount: 320, streak: 4 };
      },
      refreshBalance: async account => {
        balanceRefreshed = true;
        assert.equal(account.panel.access, 'fresh-panel');
        return { balance: 620, balanceSource: 'panel' };
      },
    });
    const result = await h.checkin.claim('jv-a');
    assert.equal(result.amount, 320);
    assert.equal(result.streak, 4);
    assert.equal(balanceRefreshed, true);
    assert.deepEqual(h.calls.map(c => c.method + ' ' + c.path), ['GET /status', 'POST /checkin', 'GET /status']);
    assert.equal(h.disk[0].panel.access, 'fresh-panel', 'relogin panel survived single-snapshot save');
    assert.equal(h.disk[0].checkinAt, NOW.toISOString());
    assert.equal(h.disk[0].checkinFrom, 'api');
    assert.equal(h.disk[0].checkinAmount, 320);
    assert.equal(h.disk[0].balance, 620);
    assert.equal(h.disk[0].checkinStatus.done, true);
  });

  await test('claim with fresh done:true throws CHECKIN_ALREADY_CLAIMED without POST', async () => {
    const h = harness({ call: async () => ({ checkin: { done: true, today: TODAY, amount: 300, streak: 3 } }) });
    await assert.rejects(() => h.checkin.claim('jv-a'), error => error.reason === 'CHECKIN_ALREADY_CLAIMED' && error.statusCode === 409);
    assert.deepEqual(h.calls.map(c => c.method + ' ' + c.path), ['GET /status']);
    assert.equal(h.disk[0].checkinStatus.done, true);
  });

  await test('POST «今日份已领» maps to CHECKIN_ALREADY_CLAIMED and refreshes status', async () => {
    const h = harness({
      call: async (account, apiPath) => {
        if (apiPath === '/status') return { checkin: { done: false, today: TODAY, amount: 300, streak: 3 } };
        throw new Error('今日份已领');
      },
    });
    await assert.rejects(() => h.checkin.claim('jv-a'), error => error.reason === 'CHECKIN_ALREADY_CLAIMED');
    assert.equal(h.disk[0].checkinStatus.today, TODAY);
  });

  await test('mark toggles manual mark and unmark clears cached platform status', async () => {
    const h = harness();
    const on = h.checkin.mark('jv-a', true);
    assert.equal(on.checkinFrom, 'manual');
    assert.equal(on.checkinAt, NOW.toISOString());
    assert.equal(h.disk[0].checkinFrom, 'manual');

    // Сначала положим свежий done:true, затем снимем отметку.
    h.disk[0].checkinStatus = { done: true, today: TODAY, amount: 300 };
    const off = h.checkin.mark('jv-a', false);
    assert.equal(off.checkinAt, null);
    assert.equal(h.disk[0].checkinAt, undefined);
    assert.equal(h.disk[0].checkinStatus, undefined);
    assert.equal(h.disk[0].checkinAmount, undefined);
  });

  await test('dead / placeholder account is rejected before any network call', async () => {
    const h = harness({
      call: async (account) => {
        if (account.id === 'jv-a') return { checkin: { done: true } };
        return {};
      },
    });
    h.disk[0].api_key = 'placeholder';
    await assert.rejects(() => h.checkin.claim('jv-a'), error => error.statusCode === 409);
    assert.equal(h.calls.length, 0);
  });

  if (!process.exitCode) console.log(`PASS Jarvis check-in module: ${passed} cases`);
})();
