#!/usr/bin/env node
// tools/check-gh-capture-session-only.js
//
// Регресс на «свежий вход в GitHub не попадает в менеджер, если кука сессионная».
//
// Что было (найдено 14.12 на маке). `gh-live-capture.writeBackup` отбирал куки
// условием `expires > 0`, и сессионная `user_session` (у неё `expires = -1`) в копию
// не попадала. Дальше `if (!n) return false` обрывал замер ДО `writeShared`, поэтому
// общий снимок тоже не писался. На Windows GitHub отдаёт ту же куку СО СРОКОМ, фильтр
// её пропускал — поэтому там всё работало, а на маке только что выполненный вход
// не видел никто: ни менеджер, ни заселение следующего провайдера.
//
// Проверяем настоящий путь `captureOnce` с поддельным контекстом: он берёт куки и
// storageState, файловую систему трогает по-настоящему. Ничего живого не касается —
// профиль и хранилище строятся во временном каталоге.
//
// Запуск: node tools/check-gh-capture-session-only.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0, failed = 0;
const ok = n => { passed++; console.log(`  ✓ ${n}`); };
const bad = (n, e) => { failed++; console.log(`  ✗ ${n}: ${e && e.message}`); };
const t = async (n, fn) => { try { await fn(); ok(n); } catch (e) { bad(n, e); } };

const { makeCapture } = require('../routing/lib/gh-live-capture');

// Временная раскладка, как у настоящего хаба:
//   <tmp>/routing/github-accounts.json   ← хранилище менеджера
//   <tmp>/github/sessions/               ← общий банк снимков
//   <tmp>/freegg/profiles/<label>/       ← профиль шлюза
function scaffold() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghcap-'));
  fs.mkdirSync(path.join(root, 'routing'), { recursive: true });
  fs.mkdirSync(path.join(root, 'github', 'sessions'), { recursive: true });
  const label = 'acct_fg_1_0';
  const moduleDir = path.join(root, 'freegg');
  fs.mkdirSync(path.join(moduleDir, 'profiles', label), { recursive: true });
  fs.writeFileSync(path.join(root, 'routing', 'github-accounts.json'), JSON.stringify([
    { id: 'gh_1', login: 'freshlogin', nickname: 'freshlogin', status: 'live' },
  ]), 'utf8');
  const poolFile = path.join(moduleDir, 'sessions.json');
  fs.writeFileSync(poolFile, JSON.stringify([
    { id: 'acct_fg_1_0', ghId: 'gh_1' },
  ]), 'utf8');
  return { root, label, moduleDir, poolFile };
}

// Контекст, как его отдаёт Playwright на macOS: user_session без срока.
function fakeContext({ sessionExpires = -1 } = {}) {
  const cookies = [
    { domain: 'github.com', name: 'user_session', value: 'FRESH-SESSION', expires: sessionExpires,
      path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
    { domain: 'github.com', name: 'dotcom_user', value: 'freshlogin', expires: -1,
      path: '/', httpOnly: false, secure: true, sameSite: 'Lax' },
    { domain: 'github.com', name: 'logged_in', value: 'yes', expires: 1797732741,
      path: '/', httpOnly: false, secure: true, sameSite: 'Lax' },
  ];
  return {
    async cookies() { return cookies; },
    async storageState() { return { cookies, origins: [] }; },
  };
}

(async () => {
  const s = scaffold();

  await t('сессионная user_session доезжает до общего снимка', async () => {
    const cap = makeCapture({ label: s.label, moduleDir: s.moduleDir, poolFile: s.poolFile });
    const changed = await cap.captureOnce(fakeContext({ sessionExpires: -1 }), { quiet: true });
    assert.strictEqual(changed, true, 'captureOnce не отчитался об обновлении копии');

    const shared = path.join(s.root, 'github', 'sessions', 'gh_1.json');
    assert.ok(fs.existsSync(shared), 'общий снимок не создан — именно так вход терялся на маке');
    const snap = JSON.parse(fs.readFileSync(shared, 'utf8'));
    const us = (snap.cookies || []).find(c => c.name === 'user_session');
    assert.ok(us && us.value === 'FRESH-SESSION', 'в снимке нет свежей user_session');
    assert.strictEqual(snap.ghLogin, 'freshlogin', 'логин в снимке не тот');
  });

  await t('копия профиля (gh-sessions) тоже несёт user_session', async () => {
    const backup = path.join(s.moduleDir, 'gh-sessions', s.label + '.json');
    assert.ok(fs.existsSync(backup), 'копия для чек-ина не создана');
    const j = JSON.parse(fs.readFileSync(backup, 'utf8'));
    assert.ok((j.cookies || []).some(c => c.name === 'user_session'),
      'в копии нет user_session — чек-ин не сможет вернуть сессию');
  });

  await t('постоянная кука (как на Windows) работает по-прежнему', async () => {
    const s2 = scaffold();
    const cap = makeCapture({ label: s2.label, moduleDir: s2.moduleDir, poolFile: s2.poolFile });
    await cap.captureOnce(fakeContext({ sessionExpires: 1797732741 }), { quiet: true });
    const snap = JSON.parse(fs.readFileSync(path.join(s2.root, 'github', 'sessions', 'gh_1.json'), 'utf8'));
    assert.ok((snap.cookies || []).some(c => c.name === 'user_session'), 'срок у куки сломал путь');
    fs.rmSync(s2.root, { recursive: true, force: true });
  });

  await t('мусорная сессионная кука не тянет за собой чужой домен', async () => {
    const s3 = scaffold();
    const cap = makeCapture({ label: s3.label, moduleDir: s3.moduleDir, poolFile: s3.poolFile });
    const ctx = fakeContext({ sessionExpires: -1 });
    const orig = ctx.storageState.bind(ctx);
    ctx.storageState = async () => {
      const st = await orig();
      st.cookies.push({ domain: 'freegg.app', name: 'session', value: 'FOREIGN', expires: -1, path: '/' });
      return st;
    };
    await cap.captureOnce(ctx, { quiet: true });
    const snap = JSON.parse(fs.readFileSync(path.join(s3.root, 'github', 'sessions', 'gh_1.json'), 'utf8'));
    assert.ok(!(snap.cookies || []).some(c => c.name === 'session'),
      'в снимок GitHub попала кука провайдера');
    fs.rmSync(s3.root, { recursive: true, force: true });
  });

  fs.rmSync(s.root, { recursive: true, force: true });
  console.log(`check-gh-capture-session-only: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
