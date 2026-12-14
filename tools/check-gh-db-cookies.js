#!/usr/bin/env node
// tools/check-gh-db-cookies.js
//
// Регресс на путь «снимок GitHub-сессии собран из БД профиля, а не из живого браузера».
//
// Зачем появился. На macOS Chromium не восстанавливает СЕССИОННУЮ `user_session`
// (без срока), поэтому харвест видел пустой контекст и выходил кодом 3, хотя кука
// лежала в профиле. 14.12 добавлен фолбэк: харвест дочитывает куки из sqlite и
// подкладывает их в контекст. Атрибуты при этом обязаны быть НАСТОЯЩИМИ — `__Host-`
// кука с неверным path/secure отбрасывается браузером молча, и ошибка выглядела бы
// как «сессии нет» при живой сессии.
//
// Проверяем на синтетическом профиле (открытые значения, как пишет
// chrome-headless-shell), что:
//   1) старый вызов возвращает прежние четыре поля и не тащит атрибуты;
//   2) attrs:true добавляет path/secure/httpOnly/expires/sameSite;
//   3) сессионная кука (expires_utc = 0) приходит как expires = -1, а не как эпоха;
//   4) постоянная кука отдаёт срок в МИЛЛИСЕКУНДАХ (Playwright ждёт секунды —
//      перевод делает harverst, и путать эти два места нельзя).
//
// Запуск: node tools/check-gh-db-cookies.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0, failed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };
const bad = (name, e) => { failed++; console.log(`  ✗ ${name}: ${e && e.message}`); };
const t = (name, fn) => { try { fn(); ok(name); } catch (e) { bad(name, e); } };

const nac = require('../routing/lib/newapi-account');

const db = nac.cookieBackendReady();
if (!db.ok) {
  console.log('check-gh-db-cookies: better-sqlite3 не собран — проверять нечем');
  console.log('  ' + db.error);
  process.exit(1);
}

const CHROME_EPOCH_MS = 11644473600000;
const toChrome = ms => (Number(ms) + CHROME_EPOCH_MS) * 1000;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghdbc-'));
const netDir = path.join(dir, 'Default', 'Network');
fs.mkdirSync(netDir, { recursive: true });

const Database = require('better-sqlite3');
const sqlite = new Database(path.join(netDir, 'Cookies'));
sqlite.exec(`CREATE TABLE cookies (
  host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
  last_update_utc INTEGER, expires_utc INTEGER, path TEXT,
  is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)`);
const ins = sqlite.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)');
const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
const futureMs = nowMs + 7 * 86400000;

// 1. Постоянная user_session: срок есть, httpOnly, secure, Path=/
ins.run('github.com', 'user_session', 'PLAIN-USER-SESSION', null, toChrome(nowMs), toChrome(futureMs),
  '/', 1, 1, 2);
// 2. `__Host-` кука: host-only, Path=/, Secure, без Domain
ins.run('.github.com', '__Host-user_session_same_site', 'PLAIN-HOST', null, toChrome(nowMs), toChrome(futureMs),
  '/', 1, 1, 2);
// 3. Сессионная кука (expires_utc = 0): так GitHub отдаёт вход без «запомнить меня»
ins.run('github.com', 'dotcom_user', 'somebody', null, toChrome(nowMs), 0,
  '/', 1, 0, 1);
// 4. Чужая кука — обязана остаться, но не мешать фильтру по хосту
ins.run('.freegg.app', 'session', 'FREE-GG-SESSION', null, toChrome(nowMs), toChrome(futureMs),
  '/', 1, 1, 1);
sqlite.close();

const rows = nac.readProfileCookies(dir);
const attrs = nac.readProfileCookies(dir, { attrs: true });
const by = (list, name) => list.find(c => c.name === name);

t('старый вызов: ровно 4 поля и ни одного атрибута', () => {
  assert.strictEqual(rows.length, 4, 'прочитаны не все куки');
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['host', 'lastUpdate', 'name', 'value'],
    'в запись просочились атрибуты — это меняет форму для всех прежних вызовов');
});

t('attrs:true: атрибуты на месте', () => {
  const c = by(attrs, 'user_session');
  assert.strictEqual(c.path, '/');
  assert.strictEqual(c.secure, true);
  assert.strictEqual(c.httpOnly, true);
  assert.strictEqual(c.expires, futureMs, 'срок должен быть в миллисекундах');
});

t('сессионная кука приходит как expires = -1', () => {
  const c = by(attrs, 'dotcom_user');
  assert.strictEqual(c.expires, -1, 'ноль в БД — это сессионная кука, а не 1970 год');
});

t('sameSite переводится из числа', () => {
  assert.strictEqual(by(attrs, 'user_session').sameSite, 'strict');   // samesite=2
  assert.strictEqual(by(attrs, 'dotcom_user').sameSite, 'lax');      // samesite=1
});

t('__Host- кука: host-only и Path=/', () => {
  const c = by(attrs, '__Host-user_session_same_site');
  assert.strictEqual(c.host, 'github.com', 'ведущая точка должна сниматься');
  assert.strictEqual(c.path, '/');
  assert.strictEqual(c.secure, true);
});

t('кука провайдера не потерялась', () => {
  assert.ok(by(attrs, 'session'), 'чужая кука должна читаться так же');
});

fs.rmSync(dir, { recursive: true, force: true });

console.log(`check-gh-db-cookies: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
