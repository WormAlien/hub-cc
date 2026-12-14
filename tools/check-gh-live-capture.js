// tools/check-gh-live-capture.js
//
// Регресс на routing/lib/gh-live-capture.js: ручной вход в GitHub, случившийся ПОСЛЕ
// открытия окна, обязан попасть в копию сессии. До 2026-08-22 копия снималась один раз
// (при открытии) — и профиль жил на заселённой сессии, хотя человек логинился позже.
//
// Сети здесь нет: куки кладём в контекст руками, ротацию user_session изображаем сами.
// Запуск: node tools/check-gh-live-capture.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const { makeCapture, ghIdByLogin, POLL_MS } = require('../routing/lib/gh-live-capture.js');

const FUTURE = Math.floor(Date.now() / 1000) + 14 * 24 * 3600;
let failed = 0;

function ok(cond, msg) {
    console.log(`${cond ? '✅' : '❌'} ${msg}`);
    if (!cond) failed++;
}

function ghCookies(userSession) {
    return [
        { name: 'user_session', value: userSession, domain: 'github.com', path: '/', expires: FUTURE, httpOnly: true, secure: true, sameSite: 'Lax' },
        { name: 'dotcom_user', value: 'WormAlien', domain: '.github.com', path: '/', expires: FUTURE, secure: true, sameSite: 'Lax' },
        // Сессионная кука (expires ≤ 0). До 14.12 такие ВЫБРАСЫВАЛИСЬ из копии, и на
        // macOS это ломало весь ручной вход: `user_session` там приходит именно
        // сессионной, фильтр `expires > 0` её не пропускал, копия не писалась, чек-ин
        // не мог вернуть сессию. Теперь кладём как есть — `-1` штатное значение Playwright.
        { name: '_gh_sess', value: 'ephemeral', domain: 'github.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ];
}

function savedSession(file) {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const c = j.cookies.find(x => x.name === 'user_session');
    return { value: c ? c.value : null, names: j.cookies.map(x => x.name).sort() };
}

async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghcap-'));
    const moduleDir = path.join(root, 'provider');
    const label = 'acct_test_1';
    fs.mkdirSync(path.join(moduleDir, 'profiles', label), { recursive: true });

    // Пул провайдера с привязкой gh_… — проверяем и обновление общего снимка.
    const poolFile = path.join(root, 'pool.json');
    fs.writeFileSync(poolFile, JSON.stringify([{ id: 'test_1', ghId: 'gh_probe_1' }]), 'utf8');

    const cap = makeCapture({ label, moduleDir, poolFile });
    const shared = path.join(moduleDir, '..', 'github', 'sessions', 'gh_probe_1.json');

    const context = await chromium.launchPersistentContext(path.join(moduleDir, 'profiles', label), { headless: true });
    try {
        ok(await cap.captureOnce(context, { quiet: true }) === false, 'пустой профиль: копию не пишем (нечего сохранять)');
        ok(!fs.existsSync(cap.backupFile), 'файла копии нет, пока нет user_session');

        await context.addCookies(ghCookies('SESSION-A'));
        ok(await cap.captureOnce(context, { quiet: true }) === true, 'первая сессия сохранена');
        const a = savedSession(cap.backupFile);
        ok(a.value === 'SESSION-A', 'в копии лежит именно живой user_session');
        ok(a.names.includes('_gh_sess'), 'сессионная кука в копии осталась (на macOS иначе теряется вход)');
        ok(fs.existsSync(shared), 'общий снимок gh_probe_1 создан (заселение новых профилей)');
        const sh = JSON.parse(fs.readFileSync(shared, 'utf8'));
        ok(sh.seed === 'github' && sh.ghLogin === 'WormAlien', 'снимок в формате seed:github, логин распознан');

        ok(await cap.captureOnce(context, { quiet: true }) === false, 'повторный замер без входа копию не трогает');

        // Ручной вход: GitHub выдал новую куку поверх старой.
        await context.addCookies(ghCookies('SESSION-B'));
        ok(await cap.captureOnce(context, { quiet: true }) === true, 'ротация user_session замечена');
        ok(savedSession(cap.backupFile).value === 'SESSION-B', 'копия перезаписана свежей сессией');

        // holdOpen: тот же захват, но по таймеру, пока окно открыто.
        await context.addCookies(ghCookies('SESSION-C'));
        cap.holdOpen(context).catch(() => {});
        await new Promise(r => setTimeout(r, POLL_MS + 2500));
        ok(savedSession(cap.backupFile).value === 'SESSION-C', `holdOpen подхватил вход сам за ${(POLL_MS / 1000) | 0}+ с`);

        // 🎯 Досылка общего снимка. Копия профиля свежая - и этого мало: снимок
        // `github/sessions/<ghId>.json` мог не записаться (запись привязалась к GitHub
        // позже, файл снесли, логин разошёлся), и тогда ДРУГИЕ шлюзы этой сессии не увидят
        // никогда - ровно слова владельца 21.09 «нет сохранения гитхаба для других
        // провайдеров». Замер всё ещё не пишет копию профиля: перезаписи быть не должно.
        fs.rmSync(shared, { force: true });
        ok(await cap.captureOnce(context, { quiet: true }) === false, 'копия профиля не менялась - перезаписи нет');
        ok(fs.existsSync(shared), 'общий снимок дослан, хотя копия профиля не менялась');
        const resent = fs.existsSync(shared) ? JSON.parse(fs.readFileSync(shared, 'utf8')) : { cookies: [] };
        ok(resent.cookies.some(c => c.name === 'user_session' && c.value === 'SESSION-C'),
            'в досланном снимке именно живая сессия, а не старьё');

        // 🎯 Вход ловится НА НАВИГАЦИИ, а не только тиком раз в 5 с. Вход через GitHub
        // заканчивается редиректом OAuth-колбэка, а окно закрывают через секунды после
        // «Вход выполнен» (замер 21.09: логин 21:47:27, выход 21:47:29). Свой ярлык -
        // чтобы таймерный holdOpen выше в этот файл не писал и замер был честным.
        const capNav = makeCapture({ label: 'acct_nav_1', moduleDir, poolFile });
        capNav.holdOpen(context).catch(() => {});
        await context.addCookies(ghCookies('SESSION-NAV'));
        const navPage = context.pages()[0] || await context.newPage();
        await navPage.goto('about:blank').catch(() => {});
        await new Promise(r => setTimeout(r, 1500));
        ok(fs.existsSync(capNav.backupFile) && savedSession(capNav.backupFile).value === 'SESSION-NAV',
            `вход пойман навигацией быстрее тика ${(POLL_MS / 1000) | 0} с`);

        // Личный аккаунт владельца: в пуле маркер `personal`, своя запись в хранилище есть.
        // Снимок обязан лечь под её id, а маркер в пуле — остаться нетронутым.
        const accountsFile = path.join(root, 'routing', 'github-accounts.json');
        fs.mkdirSync(path.dirname(accountsFile), { recursive: true });
        fs.writeFileSync(accountsFile, JSON.stringify([
            { id: 'gh_owner_1', login: 'WormAlien', note: 'личный аккаунт владельца' },
            { id: 'gh_other_1', login: 'someoneelse' },
        ]), 'utf8');
        fs.writeFileSync(poolFile, JSON.stringify([{ id: 'personal_1', ghId: 'personal' }]), 'utf8');

        const capPersonal = makeCapture({ label: 'acct_personal_1', moduleDir, poolFile });
        await context.addCookies(ghCookies('SESSION-OWNER'));
        ok(await capPersonal.captureOnce(context, { quiet: true }) === true, 'личная запись: копия профиля сохранена');
        const ownerSnap = path.join(moduleDir, '..', 'github', 'sessions', 'gh_owner_1.json');
        ok(fs.existsSync(ownerSnap), 'маркер personal → снимок лёг под id хранилища (по логину из кук)');
        ok(JSON.parse(fs.readFileSync(poolFile, 'utf8'))[0].ghId === 'personal', 'маркер personal в пуле не переписан');

        ok(ghIdByLogin(accountsFile, 'WormAlien') === 'gh_owner_1', 'логин ищется без учёта регистра и через nickname/email');
        ok(ghIdByLogin(accountsFile, 'нетакого') === null, 'незнакомый логин → снимок не пишем');
        fs.writeFileSync(accountsFile, JSON.stringify([
            { id: 'gh_dup_a', login: 'WormAlien' }, { id: 'gh_dup_b', login: 'wormalien' },
        ]), 'utf8');
        ok(ghIdByLogin(accountsFile, 'WormAlien') === null, 'двусмысленность (два аккаунта под логином) → молчим, а не берём первый');
    } finally {
        await context.close().catch(() => {});
        fs.rmSync(root, { recursive: true, force: true });
    }

    console.log(failed ? `\n❌ провалено проверок: ${failed}` : '\n✅ всё сошлось');
    process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error('❌ Ошибка теста:', e.message); process.exit(1); });
