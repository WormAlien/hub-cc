#!/usr/bin/env node
'use strict';
// Выбор интерпретатора Python: на Linux/macOS его зовут `python3`, на Windows — `python`.
// Раньше шим GAZAI и валидатор прокси поднимались как `process.env.PYTHON || 'python'`,
// и на чистой Ubuntu оба падали ENOENT при живом python3.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ROOT = path.resolve(__dirname, '..');
const { pickPython } = require(path.join(ROOT, 'routing', 'lib', 'python-cmd.js'));

const has = (...names) => name => names.includes(name);

test('PYTHON из окружения главнее платформы', () => {
    assert.equal(pickPython({ platform: 'linux', env: { PYTHON: '/opt/venv/bin/python' }, has: has('python3') }), '/opt/venv/bin/python');
    assert.equal(pickPython({ platform: 'win32', env: { PYTHON: 'C:/py/python.exe' }, has: has('python') }), 'C:/py/python.exe');
});

test('POSIX берёт python3, если он есть', () => {
    for (const platform of ['linux', 'darwin']) {
        assert.equal(pickPython({ platform, env: {}, has: has('python3', 'python') }), 'python3', platform);
        // pyenv/asdf: python есть, python3 нет — берём то, что ответило.
        assert.equal(pickPython({ platform, env: {}, has: has('python') }), 'python', platform);
    }
});

test('Windows не зовёт python3', () => {
    assert.equal(pickPython({ platform: 'win32', env: {}, has: has('python3', 'python') }), 'python');
});

test('ничего не нашлось — называем первого кандидата, чтобы ошибка вела к делу', () => {
    assert.equal(pickPython({ platform: 'linux', env: {}, has: () => false }), 'python3');
    assert.equal(pickPython({ platform: 'win32', env: {}, has: () => false }), 'python');
});

test('живой резолвер на этой машине отвечает именем, которое запускается', () => {
    const { pythonCmd, resetCache } = require(path.join(ROOT, 'routing', 'lib', 'python-cmd.js'));
    resetCache();
    const cmd = pythonCmd();
    assert.equal(typeof cmd, 'string');
    assert.ok(cmd.length > 0);
    const { spawnSync } = require('node:child_process');
    const r = spawnSync(cmd, ['-c', 'print(1)'], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${cmd}: ${r.error ? r.error.message : r.stderr}`);
    assert.equal(String(r.stdout).trim(), '1');
});

// Статическая проверка сайтов запуска: шим и валидатор обязаны идти через резолвер.
test('gazai-routes не запускает голый `python`', () => {
    const source = fs.readFileSync(path.join(ROOT, 'routing', 'lib', 'gazai-routes.js'), 'utf8');
    // Именно вызов: `process.env.PYTHON || 'python'` на Linux не находит бинарник.
    assert.equal(/process\.env\.PYTHON \|\| 'python'/.test(source), false,
        "в gazai-routes.js остался `process.env.PYTHON || 'python'` — на Linux это ENOENT");
    assert.equal((source.match(/spawn\(pythonCmd\(\)/g) || []).length, 2,
        'шим и валидатор прокси обязаны звать pythonCmd()');
    assert.match(source, /const fallback = pythonCmd\(\)/, 'farmPython обязан падать в резолвер, а не в литерал');
});
