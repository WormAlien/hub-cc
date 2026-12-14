#!/usr/bin/env node
// tools/check-rotate-dead-account.js
//
// Регресс на «мёртвый аккаунт ротирует пул».
//
// Живой случай 14.12.2026. Аккаунт Xingchi `WormAlien` площадка пометила неактивным
// и отвечала `401 {"error":{"message":"User account is not active"}}`. Keepalive
// видел 401, звал rotateReason() — и получал null: такой формулировки в DEAD_KEY_RE
// не было. Итог: пул из двух аккаунтов стоял нетронутым, клиент (Hermes) получал
// 503 на каждой попытке, а в пуле лежал рабочий второй аккаунт.
//
// Проверяем поведение боевой функции на настоящем тексте ошибки и на соседних,
// чтобы расширение не начало ротировать пул на рядовой rate-limit.
//
// Запуск: node tools/check-rotate-dead-account.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message}`); }
};

const SRC = fs.readFileSync(path.join(__dirname, '..', 'routing', 'keepalive-proxy.js'), 'utf8');

// Берём боевые регулярки и функцию из исходника: тест обязан видеть настоящие шаблоны.
function grab(name) {
  const m = new RegExp(`^const ${name} = (.*)$`, 'm').exec(SRC);
  assert.ok(m, `нет ${name}`);
  return m[0];
}
function cutFn(head) {
  const start = SRC.indexOf(head);
  assert.ok(start >= 0, `не найдено ${head}`);
  let depth = 0, i = SRC.indexOf('{', start);
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (!depth) break; }
  }
  return SRC.slice(start, i + 1);
}
const src = [grab('OUT_OF_BALANCE_RE'), grab('DEAD_KEY_RE'), cutFn('function rotateReason(')].join('\n');
const rotateReason = new Function(`${src}; return rotateReason;`)();

const body = s => Buffer.from(s, 'utf8');
const msg = m => JSON.stringify({ error: { message: m } });

t('аккаунт помер: 401 «User account is not active» ротирует', () => {
  assert.strictEqual(rotateReason(401, body(msg('User account is not active'))), 'dead');
});

t('тот же текст без обёртки JSON тоже ротирует', () => {
  assert.strictEqual(rotateReason(401, body('User account is not active')), 'dead');
});

t('забанен по-прежнему ловится (старое поведение живо)', () => {
  assert.strictEqual(rotateReason(403, body(msg('This account has been banned'))), 'dead');
});

t('кончились деньги — это out-of-balance, а не dead', () => {
  assert.strictEqual(rotateReason(402, body(msg('insufficient balance'))), 'out-of-balance');
});

t('рядовой rate-limit НЕ ротирует пул', () => {
  assert.strictEqual(rotateReason(429, body(msg('Too many requests'))), null);
});

t('500 не ротирует', () => {
  assert.strictEqual(rotateReason(500, body(msg('User account is not active'))), null);
});

console.log(`check-rotate-dead-account: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
