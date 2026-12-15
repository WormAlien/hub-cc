#!/usr/bin/env node
// tools/check-camoufox-venv.js
//
// Регресс на «ModuleNotFoundError: No module named 'camoufox'» на маке.
//
// Что было (14.12.2026, второй пользователь, macOS). `routing/transparent-proxy.js`
// делает `require('../tools/camoufox-python.js')` и в catch откатывается на системный
// `python`. ФАЙЛА В РЕПОЗИТОРИИ НЕ БЫЛО, поэтому откат срабатывал всегда: ферма GAZAI
// запускалась системным питоном, где нет ни camoufox, ни playwright.
// Плюс установщик пытался ставить пакет в системный python: свежий pip требует
// `--break-system-packages` (PEP 668), а старый такого флага не знает — `no such option`.
//
// Проверяем три вещи, каждая из которых уже один раз ломалась:
//   1) резолвер существует и отдаёт непустой путь даже без venv (иначе catch и
//      молчаливый откат — снова);
//   2) env CAMOUFOX_PYTHON перебивает всё остальное;
//   3) установщик на маке ставит в venv, а не флагом, которого может не быть.
//
// Запуск: node tools/check-camoufox-venv.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message}`); }
};

const ROOT = path.join(__dirname, '..');
const RESOLVER = path.join(ROOT, 'tools', 'camoufox-python.js');

t('резолвер есть в репозитории (иначе хаб молча откатывается на системный python)', () => {
  assert.ok(fs.existsSync(RESOLVER), 'tools/camoufox-python.js отсутствует — это и была поломка');
});

const resolver = require(RESOLVER);

t('резолвер отдаёт непустой путь даже без venv', () => {
  const p = resolver();
  assert.strictEqual(typeof p, 'string');
  assert.ok(p.trim().length > 0, 'пустой путь = ферма не запустится');
});

t('env CAMOUFOX_PYTHON перебивает любой venv', () => {
  const before = process.env.CAMOUFOX_PYTHON;
  process.env.CAMOUFOX_PYTHON = '/tmp/override/python3';
  try {
    delete require.cache[require.resolve(RESOLVER)];
    const fresh = require(RESOLVER);
    assert.strictEqual(fresh(), '/tmp/override/python3');
  } finally {
    if (before === undefined) delete process.env.CAMOUFOX_PYTHON;
    else process.env.CAMOUFOX_PYTHON = before;
    delete require.cache[require.resolve(RESOLVER)];
  }
});

t('кандидаты покрывают оба layout venv (Windows и unix)', () => {
  const c = resolver.candidates || [];
  assert.ok(c.some(p => /Scripts[/\\]python\.exe$/.test(p)), 'нет виндового пути');
  assert.ok(c.some(p => /bin[/\\]python3?$/.test(p)), 'нет юниксового пути');
});

t('установщик mac ставит в venv, а не флагом pip', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'install-mac.sh'), 'utf8');
  assert.ok(/tools\/camoufox-venv/.test(sh), 'установщик не создаёт venv');
  assert.ok(/python3 -m venv/.test(sh), 'нет создания venv');
  // 🔴 Флаг, которого нет в старом pip, и был причиной «no such option».
  // Смотрим на КОМАНДЫ, а не на комментарии: объяснение, почему флаг не годится,
  // обязано остаться в коде, а вот вызов с ним — нет.
  const commands = sh.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.ok(!/--break-system-packages/.test(commands),
    'установщик снова полагается на --break-system-packages, а старый pip такого флага не знает');
});

t('venv не попадает в git', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(/tools\/camoufox-venv/.test(gi), 'venv не в .gitignore — уедет в коммит');
});

console.log(`check-camoufox-venv: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
