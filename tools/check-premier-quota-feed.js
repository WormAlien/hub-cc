'use strict';
// Проверка формы ответа на реальном пуле Premier: квота в процентах берётся из
// ~/.secrets/premier-sessions.json (вход по кукам, api_key у аккаунта нет).
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { resolveBalance } = require('../routing/lib/active-feed');

const secretDir = path.join(os.homedir(), '.secrets');
const bal = resolveBalance('premier', { routingDir: path.join(__dirname, '..', 'routing'), secretDir });
console.log('premier:', JSON.stringify(bal));

// Пустой пул — допустимый ответ «—», а не падение.
if (bal.balance === '—' || bal.balance === 'н/д') {
  console.log('SKIP: пул Premier пуст на этой машине');
  process.exit(0);
}

assert.match(bal.balance, /^\d+%$/, 'пул Premier обязан быть процентом, а не числом аккаунтов');
assert.match(bal.account, /^\d+%$/, 'текущий аккаунт — тоже процент');
assert.match(bal.unit, /^квота/, 'единица измерения — квота');
assert(Number.isFinite(bal.accounts) && bal.accounts >= 0, 'число аккаунтов числом');
// Пул — среднее по живым: он не может быть меньше нуля или больше 100.
const poolPct = Number(bal.balance.replace('%', ''));
assert(poolPct >= 0 && poolPct <= 100, 'процент пула в диапазоне 0..100, получено ' + poolPct);

console.log(`OK: Premier = ${bal.balance} по пулу (${bal.accounts} акк), текущий аккаунт ${bal.account}`);
