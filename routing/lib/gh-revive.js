'use strict';
// routing/lib/gh-revive.js
//
// Оживление GitHub-сессии аккаунта, когда снимок оказался мёртвым.
//
// Почему появился. 14.12.2026 владелец заселил backmountai на inferway: хаб отчитался
// «сессия из кеш, кук 13», а окно открылось анонимным. Кука была целая по сроку
// (`expires` до 17.12), но GitHub её уже погасил — отпечаток браузера сменился
// (регистрация в Camoufox, заселение в Chromium). Срок и живость — разные факты,
// а `cacheLive()` смотрел только на срок.
//
// Что делает этот модуль:
//   1. ПРОВЕРЯЕТ живость настоящим браузером: открывает профиль и смотрит, пускает ли
//      GitHub на /settings/profile. Дешевле — использовать профиль-источник; дороже —
//      временный контекст с куками из снимка.
//   2. Если сессия мертва и в записи есть пароль — ЛОГИНИТСЯ САМ через `gh-login.js`
//      (логин + пароль + TOTP). Ровно то, что человек делает руками.
//   3. Снимает свежий снимок и перезаписывает общий банк, сняв отзыв.
//
// 🔴 Правила, без которых это вредит:
//   • Живость проверяем НАСТОЯЩИМ визитом, а не по строке в файле: иначе лечим симптом.
//   • Один и тот же аккаунт не оживляем дважды за раз: GitHub считает частые входы
//     подозрительными, а параллельные прогоны ещё и побили бы профиль.
//   • Не вышло — возвращаем причину словами. Молчаливое «сессия заселена» при мёртвой
//     сессии и был исходный дефект.

const fs = require('fs');
const os = require('os');
const path = require('path');

const gs = require('./github-session');

// Кто уже в работе. Ключ — ghId: два заселения одного аккаунта одновременно сломали бы
// и профиль, и снимок.
const inFlight = new Map();

// Проверка живости в конкретном профиле. Возвращает { live, login, why }.
//
// Профиль ЗАНИМАТЬ НЕЛЬЗЯ, если его окно открыто: Chromium второй раз тот же
// user-data-dir не отдаст. Это не ошибка сессии — это занятость, и лечится закрытием окна.
async function checkProfile(profileDir, { chromium } = {}) {
    const lib = chromium || require('playwright').chromium;
    let ctx = null;
    try {
        ctx = await lib.launchPersistentContext(profileDir, { headless: true });
    } catch (e) {
        const msg = String(e.message || '');
        if (/lock|in use|already open|profile/i.test(msg)) {
            return { live: null, why: 'профиль занят открытым окном — закрой его и повтори' };
        }
        return { live: null, why: `браузер не поднялся: ${msg.slice(0, 120)}` };
    }
    try {
        const page = ctx.pages()[0] || await ctx.newPage();
        // /settings/profile: анонима GitHub уводит на /login, залогиненного пускает.
        // Корень github.com для этого не годится — он отдаёт 200 всем подряд.
        await page.goto('https://github.com/settings/profile', {
            waitUntil: 'domcontentloaded', timeout: 45000,
        }).catch(() => {});
        const login = await page.evaluate(() => {
            const m = document.querySelector('meta[name="user-login"]');
            return m && m.content && m.content.trim() ? m.content.trim() : null;
        }).catch(() => null);
        const url = page.url();
        if (login && !/\/login/.test(url)) return { live: true, login };
        return { live: false, why: `GitHub увёл на ${/\/login/.test(url) ? '/login' : url}` };
    } catch (e) {
        return { live: null, why: `проверка не удалась: ${String(e.message).slice(0, 120)}` };
    } finally {
        if (ctx) await ctx.close().catch(() => {});
    }
}

// Снять свежий снимок из профиля через штатный github/harvest-session.js.
// Нужен профиль, в котором сессия ЖИВАЯ: только что залогиненный либо чужой рабочий.
function harvest(profileDir, outFile, { timeoutMs = 180000 } = {}) {
    const { spawnSync } = require('child_process');
    const r = spawnSync(process.execPath, [gs.HARVEST_SCRIPT, profileDir, outFile], {
        encoding: 'utf8', timeout: timeoutMs, cwd: path.join(__dirname, '..', '..'),
    });
    const code = r.status;
    return {
        ok: code === 0 || code === 4,   // 4 = снимок снят, живость не подтверждена
        code, out: String(r.stdout || '').slice(-400),
    };
}

// Залогиниться в профиль сами (логин + пароль + TOTP) и снять оттуда снимок.
async function reloginProfile(profileDir, account, { chromium, log = () => {} } = {}) {
    const lib = chromium || require('playwright').chromium;
    const ghLogin = require('./gh-login');
    let ctx = null;
    try {
        ctx = await lib.launchPersistentContext(profileDir, {
            headless: true, viewport: { width: 1280, height: 800 },
        });
    } catch (e) {
        return { ok: false, why: `браузер не поднялся: ${String(e.message).slice(0, 120)}` };
    }
    try {
        const page = ctx.pages()[0] || await ctx.newPage();
        await page.goto('https://github.com/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
        log(`вход ${account.login}: страница логина открыта`);
        const res = await ghLogin.fillGithubLogin(page, {
            login: account.login || account.nickname,
            password: account.password,
            totpSecret: account.totpSecret,
        }, {
            log,
            budgetMs: 90000,
            sessionProbe: async () => {
                const login = await page.evaluate(() => {
                    const m = document.querySelector('meta[name="user-login"]');
                    return m && m.content && m.content.trim() ? m.content.trim() : null;
                }).catch(() => null);
                return !!login;
            },
        });
        if (!res || !res.ok) {
            return { ok: false, why: `вход не прошёл: ${(res && (res.why || res.wall)) || 'причина неизвестна'}` };
        }
        // Дать Chromium записать банку кук и только потом уходить.
        await page.waitForTimeout(1500);
        return { ok: true };
    } catch (e) {
        return { ok: false, why: `исключение при входе: ${String(e.message).slice(0, 140)}` };
    } finally {
        if (ctx) await ctx.close().catch(() => {});
    }
}

// Полная цепочка: проверить живость снимка → при необходимости оживить → снять снимок.
//
// profileDir — профиль-источник (тот, где сессия должна быть). account — запись
// хранилища GitHub (нужны login/password/totpSecret для автологина).
// Ничего не бросает: возвращает { ok, live, revived, why }.
async function revive({ ghId, account, profileDir, chromium, log = () => {} } = {}) {
    if (!ghId) return { ok: false, why: 'нет ghId' };
    if (inFlight.has(ghId)) return inFlight.get(ghId);
    const run = (async () => {
        // 1. Может, снимок и так живой — тогда оживлять нечего.
        const cached = gs.readCache(ghId);
        if (cached) {
            const can = gs.seedable(cached);
            if (can.ok && cached.verifiedAt) {
                return { ok: true, live: true, revived: false, why: null };
            }
        }
        if (!profileDir) return { ok: false, why: 'нет профиля-источника' };
        if (!fs.existsSync(profileDir)) return { ok: false, why: 'профиля нет на диске' };

        // 2. Жива ли сессия в профиле прямо сейчас.
        const now = await checkProfile(profileDir, { chromium });
        if (now.live === null) return { ok: false, why: now.why };

        if (!now.live) {
            // 3. Мертва — логинимся сами, если есть чем.
            if (!account || !account.password) {
                gs.markRevoked(ghId, 'session_dead');
                return { ok: false, why: 'сессия мертва, а пароля в записи нет — нужен ручной вход' };
            }
            log(`сессия ${account.login || account.nickname} мертва — захожу по логину и паролю`);
            const rel = await reloginProfile(profileDir, account, { chromium, log });
            if (!rel.ok) {
                gs.markRevoked(ghId, 'session_dead');
                return { ok: false, why: rel.why };
            }
            const again = await checkProfile(profileDir, { chromium });
            if (again.live !== true) {
                gs.markRevoked(ghId, 'session_dead');
                return { ok: false, why: again.why || 'вход прошёл, но GitHub сессию не подтвердил' };
            }
        }

        // 4. Снять снимок и перезаписать общий банк. Новый файл уже без отзыва:
        // writeCache кладёт объект целиком, старые поля не переживают перезапись.
        const out = path.join(os.tmpdir(), `gh-revive-${process.pid}-${Date.now()}.json`);
        try {
            const h = harvest(profileDir, out);
            if (!h.ok) return { ok: false, why: `снимок не снялся (код ${h.code})` };
            let snap;
            try { snap = JSON.parse(fs.readFileSync(out, 'utf8')); }
            catch { return { ok: false, why: 'снимок снялся, но не читается' }; }
            delete snap.revokedAt;
            delete snap.revokedReason;
            snap.verifiedAt = new Date().toISOString();
            gs.writeCache(ghId, snap);
            log(`сессия ${account.login || account.nickname} оживлена — снимок обновлён, кук ${(snap.cookies || []).length}`);
            return { ok: true, live: true, revived: true, why: null };
        } finally {
            try { fs.unlinkSync(out); } catch {}
        }
    })();
    inFlight.set(ghId, run);
    try { return await run; } finally { inFlight.delete(ghId); }
}

module.exports = { revive, checkProfile, reloginProfile, harvest };
