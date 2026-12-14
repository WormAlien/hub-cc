#!/usr/bin/env node
// tools/check-onboarding-live-capture.js
//
// Регресс на «свежий вход в GitHub в открытом окне не доезжает до снимка».
//
// Живой случай 14.12.2026. Владелец: заселил backmountai на inferway — «заселился без
// логина в github». Разбор: сессия в профиле была, но МЁРТВАЯ (GitHub редиректит на
// /login), а заселение брало её из кеша. Человек пошёл оживлять сессию свежим входом —
// и хаб этот вход не сохранил: `gh-live-capture.holdOpen` (таймер + наблюдатель навигации)
// БЫЛ НАПИСАН, но нигде не вызывался, а `captureOnce` зовётся один раз в конце онбординга.
//
// Проверяем не текст, а поведение: поднимаем настоящий Chromium на временном профиле,
// открываем страницу, «логинимся» (подкладываем user_session) и смотрим, обновился ли
// снимок БЕЗ явного captureOnce.
//
// Запуск: node tools/check-onboarding-live-capture.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let passed = 0, failed = 0;
const ok = n => { passed++; console.log(`  ✓ ${n}`); };
const bad = (n, e) => { failed++; console.log(`  ✗ ${n}: ${e && e.message}`); };

const ROOT = path.join(__dirname, '..');
const gs = require(path.join(ROOT, 'routing', 'lib', 'github-session.js'));

// Временный «шлюз»: профиль + пул, как у настоящего провайдера.
function scaffold() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obcap-'));
    const moduleDir = path.join(root, 'gateway');
    const label = 'acct_test_1';
    fs.mkdirSync(path.join(moduleDir, 'profiles', label), { recursive: true });
    fs.mkdirSync(path.join(root, 'routing'), { recursive: true });
    fs.mkdirSync(path.join(root, 'github', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(root, 'routing', 'github-accounts.json'), JSON.stringify([
        { id: 'gh_test_1', login: 'tester', nickname: 'tester', status: 'live' },
    ]), 'utf8');
    const poolFile = path.join(moduleDir, 'sessions.json');
    fs.writeFileSync(poolFile, JSON.stringify([{ id: 'test_1', ghId: 'gh_test_1' }]), 'utf8');
    return { root, moduleDir, label, poolFile, shared: path.join(root, 'github', 'sessions', 'gh_test_1.json') };
}

const githubCookies = value => ([
    { name: 'user_session', value, domain: 'github.com', path: '/', expires: 1797508331, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'dotcom_user', value: 'tester', domain: '.github.com', path: '/', expires: 1826464854, secure: true, sameSite: 'Lax' },
]);

(async () => {
    let chromium;
    try { ({ chromium } = require('playwright')); }
    catch { console.log('check-onboarding-live-capture: playwright не установлен'); process.exit(1); }

    const s = scaffold();
    const { makeCapture } = require(path.join(ROOT, 'routing', 'lib', 'gh-live-capture.js'));
    const cap = makeCapture({ label: s.label, moduleDir: s.moduleDir, poolFile: s.poolFile });
    const profileDir = path.join(s.moduleDir, 'profiles', s.label);

    let ctx = null;
    try {
        ctx = await chromium.launchPersistentContext(profileDir, { headless: true });

        // holdOpen не резолвится никогда — запускаем и держим.
        cap.holdOpen(ctx);

        // Человек «входит в GitHub» уже после старта окна: куки появляются позже.
        await new Promise(r => setTimeout(r, 700));
        await ctx.addCookies(githubCookies('LIVE-SESSION-AFTER-LOGIN'));

        // Навигация — тот самый второй путь, по которому ловится OAuth-колбэк.
        const page = ctx.pages()[0] || await ctx.newPage();
        await page.goto('about:blank').catch(() => {});

        // Ждём не «сколько-то», а событие: тик 5 с по POLL_MS плюс запас.
        const deadline = Date.now() + 12000;
        let snap = null;
        while (Date.now() < deadline) {
            try {
                const j = JSON.parse(fs.readFileSync(s.shared, 'utf8'));
                const us = (j.cookies || []).find(c => c.name === 'user_session');
                if (us && us.value === 'LIVE-SESSION-AFTER-LOGIN') { snap = us; break; }
            } catch { /* файла ещё нет */ }
            await new Promise(r => setTimeout(r, 400));
        }

        try {
            assert.ok(snap, 'снимок не обновился: вход в открытом окне не сохранился');
            ok('вход в открытом окне обновил общий снимок без явного captureOnce');
        } catch (e) { bad('вход в открытом окне обновил общий снимок', e); }

        try {
            const backup = path.join(s.moduleDir, 'gh-sessions', s.label + '.json');
            assert.ok(fs.existsSync(backup), 'копия профиля не создана');
            const j = JSON.parse(fs.readFileSync(backup, 'utf8'));
            assert.ok((j.cookies || []).some(c => c.name === 'user_session'),
                'в копии профиля нет user_session');
            ok('копия профиля тоже поймала свежую сессию');
        } catch (e) { bad('копия профиля поймала свежую сессию', e); }

    // ── Онбординг обязан держать окно под наблюдением ────────────────────────
    // Здесь проверяем уже не браузер, а связку: `runProvider` должен поднять
    // holdOpen ДО того, как человек залогинится, иначе вход теряется так же,
    // как терялся у владельца 14.12.
    try {
        const src = fs.readFileSync(path.join(ROOT, 'routing', 'lib', 'newapi-onboarding.js'), 'utf8');
        assert.ok(/capture\.holdOpen\(context\)/.test(src),
            'runProvider не вызывает holdOpen — вход в открытом окне снова будет теряться');
        ok('онбординг держит окно под наблюдением (holdOpen подключён)');
    } catch (e) { bad('онбординг держит окно под наблюдением', e); }
    } finally {
        if (ctx) await ctx.close().catch(() => {});
        fs.rmSync(s.root, { recursive: true, force: true });
    }

    console.log(`check-onboarding-live-capture: ${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
