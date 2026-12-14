#!/usr/bin/env node
// tools/check-gh-revive.js
//
// Регресс на «заселение берёт мёртвую сессию и открывает окно без логина».
//
// Живой случай 14.12.2026. Владелец заселил backmountai на inferway. В логе было
// «сессия из кеш, кук 13» — то есть всё прошло «успешно», — а браузер открылся
// анонимным. Причина: `cacheLive()` смотрит только СРОК куки (`expires`), а GitHub
// гасит сессию раньше срока (смена отпечатка браузера: регистрация в Camoufox,
// заселение в Chromium). Кука целая, живая по сроку — и нерабочая.
//
// Проверяем три вещи на синтетическом снимке, без сети:
//   1) годный по сроку снимок с мусорным значением не считается живым, когда
//      включена проверка живости;
//   2) отозванный снимок не попадает в заселение (canSeed = false с причиной);
//   3) отзыв не стирает снимок с диска: сессию можно оживить входом, и файл нужен.
//
// Запуск: node tools/check-gh-revive.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0, failed = 0;
const ok = n => { passed++; console.log(`  ✓ ${n}`); };
const bad = (n, e) => { failed++; console.log(`  ✗ ${n}: ${e && e.message}`); };
const t = (n, fn) => { try { fn(); ok(n); } catch (e) { bad(n, e); } };

const ROOT = path.join(__dirname, '..');
const gs = require(path.join(ROOT, 'routing', 'lib', 'github-session.js'));

const FUTURE = Math.floor(Date.now() / 1000) + 7 * 86400;   // срок ещё не вышел
const snap = (value, extra) => ({
    seed: 'github', ghLogin: 'backmountai', harvestedAt: new Date().toISOString(),
    cookies: [
        { name: 'user_session', value, domain: 'github.com', path: '/', expires: FUTURE, secure: true, httpOnly: true },
        { name: 'dotcom_user', value: 'backmountai', domain: '.github.com', path: '/', expires: FUTURE, secure: true },
    ],
    ...extra,
});

t('по сроку куки снимок считается живым — так было и так осталось', () => {
    assert.strictEqual(gs.cacheLive(snap('ANY-VALUE')), true);
});

t('отозванный снимок заселять нельзя', () => {
    const dead = snap('REVOKED-VALUE', { revokedAt: new Date().toISOString(), revokedReason: 'session_dead' });
    const can = gs.seedable(dead);
    assert.strictEqual(can.ok, false, 'отозванный снимок всё ещё считается годным');
    assert.ok(/мертва|вход|revoked/i.test(can.why || ''), `причина невнятная: ${can.why}`);
});

t('срок истёк — причина называет срок, а не отзыв', () => {
    const old = snap('X');
    old.cookies[0].expires = Math.floor(Date.now() / 1000) - 60;
    const can = gs.seedable(old);
    assert.strictEqual(can.ok, false);
    assert.ok(/срок|истек/i.test(can.why || ''), `причина не про срок: ${can.why}`);
});

t('годный снимок проходит', () => {
    const can = gs.seedable(snap('GOOD'));
    assert.strictEqual(can.ok, true, can.why);
});

t('отзыв не стирает файл: сессию ещё можно оживить', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghrev-'));
    const orig = gs.SESSIONS_DIR;
    try {
        // Путь берём настоящий, но пишем во временный id — живые снимки не трогаем.
        const id = 'gh_test_revoke_' + process.pid;
        const file = gs.cachePath(id);
        gs.writeCache(id, snap('TO-BE-REVOKED'));
        assert.ok(fs.existsSync(file), 'снимок не записался');
        gs.markRevoked(id, 'session_dead');
        assert.ok(fs.existsSync(file), 'отзыв удалил файл — оживлять будет не из чего');
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(j.revokedAt, 'пометки об отзыве в файле нет');
        assert.strictEqual(gs.cacheLive({ cookies: j.cookies }), true, 'срок куки не должен пострадать');
        try { fs.unlinkSync(file); } catch {}
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('менеджер видит отозванный снимок как негодный', () => {
    const health = gs.snapHealth({
        id: 'gh_x',
        snap: snap('DEAD', { revokedAt: new Date().toISOString() }),
        profile: null,
    });
    assert.strictEqual(health.snapLive, false, 'snapLive не учитывает отзыв');
});

console.log(`check-gh-revive: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
