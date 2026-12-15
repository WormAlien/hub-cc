#!/usr/bin/env node
// tools/check-boot-converter-pair.js
//
// Регресс на «после обновления конвертер дожил на старом коде».
//
// Живой случай 15.12.2026, третий пользователь (macOS). После `git pull` и рестарта
// хаба площадка Xingchi отвечала `403 client_not_allowed` — «нужен свежий клиент».
// Разбор: конвертер `:20187` стартовал 14.12 в 20:36, дашборд — 15.12 в 08:11, то есть
// конвертер ПЕРЕЖИЛ рестарт. Причина в коде, а не в человеке:
//   • `xcConverterSpawn()` при занятом порте отвечает `already` и процесс не трогает;
//   • `bootSweepStaleChildren()` его специально сохраняет (`keep.add(XC_CONVERTER_PORT)`),
//     потому что он нужен активной вкладке;
//   • пару «keepalive + конвертер» никто не пересоздавал целиком.
// Итог: любая смена констант в конвертере (User-Agent, лимиты, формат) доезжает до
// человека только ручным убийством порта.
//
// Проверяем таблицу пар и её применение в boot — на исходнике, потому что поднимать
// настоящий стек в тесте нельзя (порты заняты живым хабом).
//
// Запуск: node tools/check-boot-converter-pair.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message}`); }
};

const SRC = fs.readFileSync(path.join(__dirname, '..', 'routing', 'transparent-proxy.js'), 'utf8');

t('таблица пар объявлена', () => {
  assert.ok(/const CONVERTER_PAIRS = \[/.test(SRC), 'нет CONVERTER_PAIRS');
});

t('в парах все три шлюза, у которых конвертер обязателен', () => {
  const block = SRC.slice(SRC.indexOf('const CONVERTER_PAIRS'), SRC.indexOf('];', SRC.indexOf('const CONVERTER_PAIRS')));
  for (const label of ['a6api', 'Xingchi', 'FreeGG']) {
    assert.ok(new RegExp(`label: '${label}'`).test(block), `нет пары ${label}`);
  }
});

t('снимается только конвертер, но не keepalive', () => {
  const start = SRC.indexOf('function converterOfKeepalive(');
  assert.ok(start >= 0, 'нет converterOfKeepalive');
  const body = SRC.slice(start, SRC.indexOf('\n}', start));
  assert.ok(/p\.keepalive\(\) === port/.test(body), 'не ищет по keepalive-порту');
  // 🔴 Обратного поиска быть не должно: снять keepalive по порту конвертера и не
  // поднять его обратно — значит оставить шлюз без точки входа, через которую в
  // него ходит Claude Code.
  assert.ok(!/p\.converter\(\) === port/.test(body),
    'снова снимает keepalive по порту конвертера — шлюз останется без точки входа');
});

t('boot снимает вторую половину пары до пересоздания своей', () => {
  const start = SRC.indexOf('async function bootSpawnActiveBackend()');
  assert.ok(start >= 0, 'нет bootSpawnActiveBackend');
  const body = SRC.slice(start, SRC.indexOf('\nasync function bootSweepStaleChildren', start));
  assert.ok(/converterOfKeepalive\(port\)/.test(body), 'boot не смотрит пару');
  assert.ok(/stopPortSoftly\(twin\.port\)/.test(body), 'boot не снимает вторую половину');
  // Порядок важен: снять обязан ДО keepaliveBring, иначе новый процесс увидит занятый порт.
  const killAt = body.indexOf('stopPortSoftly(twin.port)');
  const bringAt = body.indexOf('keepaliveBring(');
  assert.ok(killAt >= 0 && bringAt > killAt, 'снятие стоит ПОСЛЕ пересоздания — не сработает');
});

t('снятие пары пишется в журнал (иначе «дожил на старом коде» снова искать руками)', () => {
  const start = SRC.indexOf('async function bootSpawnActiveBackend()');
  const body = SRC.slice(start, SRC.indexOf('\nasync function bootSweepStaleChildren', start));
  assert.ok(/снял \$\{twin\.label\}/.test(body), 'нет строки журнала о снятии пары');
});

console.log(`check-boot-converter-pair: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
