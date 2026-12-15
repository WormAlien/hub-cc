'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createXingchiCheckin } = require('../routing/lib/xingchi-checkin');

const SCRATCH = process.env.HERMES_TEST_SCRATCH;
if (!SCRATCH) throw new Error('Set HERMES_TEST_SCRATCH to an isolated scratch directory');
fs.mkdirSync(SCRATCH, { recursive: true });
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.error(`FAIL ${name}: ${error.stack || error}`); process.exitCode = 1; }
}

const jwt = 'eyJ' + 'fixture'.repeat(5) + '.eyJ' + 'signature'.repeat(3) + '.fixturedata';
const status = { enabled: true, claimed_today: false, amount: 1.25, total_count: 4, total_amount: 5 };
const accounts = [{ id: 'xc_fixture_1', api_key: 'fixture-api-key', status: 'live' }];

(async () => {
  await test('GET status uses the Xingchi panel JWT and returns provider status', async () => {
    const calls = [];
    const service = createXingchiCheckin({
      accounts: () => accounts,
      getToken: async account => account.id === accounts[0].id ? jwt : null,
      request: async request => { calls.push(request); return { status: 200, data: { data: status } }; },
      stateFile: path.join(SCRATCH, 'xc-status.json'),
    });
    const result = await service.getStatus(accounts[0].id);
    assert.deepEqual(result, status);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'https://xingchiapi.com/api/v1/user/checkin');
    assert.equal(calls[0].headers.Authorization, `Bearer ${jwt}`);
    assert.equal(JSON.stringify(result).includes(jwt), false);
  });

  await test('Claim is the exact Xingchi POST and preserves provider amount', async () => {
    const calls = [];
    const claimed = { status: { enabled: true, claimed_today: true, amount: 1.25, total_count: 5, total_amount: 6.25 }, amount: 1.25 };
    const service = createXingchiCheckin({
      accounts: () => accounts,
      getToken: async () => jwt,
      request: async request => {
        calls.push(request);
        return calls.length === 1
          ? { status: 200, data: { data: status } }
          : { status: 200, data: { data: claimed } };
      },
      stateFile: path.join(SCRATCH, 'xc-claim.json'),
    });
    const result = await service.claim(accounts[0].id);
    assert.deepEqual(result, claimed);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].url, 'https://xingchiapi.com/api/v1/user/checkin');
    assert.equal(calls[1].body, undefined);
  });

  await test('missing panel token fails closed without issuing a Claim', async () => {
    let calls = 0;
    const service = createXingchiCheckin({
      accounts: () => accounts,
      getToken: async () => null,
      request: async () => { calls++; return { status: 200, data: status }; },
      stateFile: path.join(SCRATCH, 'xc-no-token.json'),
    });
    await assert.rejects(service.claim(accounts[0].id), error => error.reason === 'XINGCHI_LOGIN_REQUIRED');
    assert.equal(calls, 0);
  });


  // 🔴 Подарок забран - баланс перечитывается СРАЗУ. Замер 15.12: у пачки аккаунтов
  // `checkinTotalCount: 2` и «Claim принят (+300)» в журнале, а `balance` остался 300 -
  // владелец видел «сбор был, балансы не обновились». Хук обязан сработать после
  // успешного POST и его данные - лечь в запись до сохранения.
  await test('Claim refreshes balance and saves it with the gift mark', async () => {
    const rows = [{ id: 'xc_bal', api_key: 'k', status: 'live', balance: 300 }];
    const claimed = { status: { enabled: true, claimed_today: true, amount: 300, total_count: 2 }, amount: 300 };
    const calls = [];
    const service = createXingchiCheckin({
      accounts: () => rows,
      getToken: async () => jwt,
      request: async request => {
        calls.push(request);
        return calls.length === 1
          ? { status: 200, data: { data: { enabled: true, claimed_today: false, amount: 300 } } }
          : { status: 200, data: { data: claimed } };
      },
      refreshBalance: async () => ({ balance: 600, balanceSource: 'key' }),
      saveAccounts: next => { rows.splice(0, rows.length, ...next); },
      stateFile: path.join(SCRATCH, 'xc-balance.json'),
    });
    await service.claim('xc_bal');
    assert.equal(rows[0].balance, 600, 'баланс обязан обновиться сразу после Claim');
    assert.equal(rows[0].checkinTotalCount, 2, 'отметка о подарке сохраняется вместе с балансом');
  });

  // Падение чека баланса не должно ронять уже принятый Claim: подарок важнее цифры.
  await test('failed balance refresh keeps the gift mark', async () => {
    const rows = [{ id: 'xc_bal2', api_key: 'k', status: 'live', balance: 300 }];
    const claimed = { status: { enabled: true, claimed_today: true, amount: 300, total_count: 2 }, amount: 300 };
    const calls = [];
    const service = createXingchiCheckin({
      accounts: () => rows,
      getToken: async () => jwt,
      request: async () => {
        calls.push(1);
        return calls.length === 1
          ? { status: 200, data: { data: { enabled: true, claimed_today: false, amount: 300 } } }
          : { status: 200, data: { data: claimed } };
      },
      refreshBalance: async () => { throw new Error('сеть легла'); },
      saveAccounts: next => { rows.splice(0, rows.length, ...next); },
      stateFile: path.join(SCRATCH, 'xc-balance2.json'),
    });
    await service.claim('xc_bal2');
    assert.equal(rows[0].checkinTotalCount, 2, 'отметка о подарке не теряется из-за чека');
    assert.equal(rows[0].balance, 300, 'старый баланс остаётся как есть');
  });

  if (!process.exitCode) console.log(`PASS Xingchi check-in backend: ${passed} cases`);
})();
