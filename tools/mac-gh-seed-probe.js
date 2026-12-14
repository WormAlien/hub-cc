#!/usr/bin/env node
// tools/mac-gh-seed-probe.js
//
// Почему на маке не заселяется GitHub-сессия. Отвечает на один вопрос: есть ли
// в профиле ЖИВАЯ кука `user_session`, и поднимает ли её браузер.
//
// Зачем отдельно от check-gh-*. На Windows сессионные куки Chromium восстанавливает
// сам, и разница не видна. На macOS `user_session` приходит без срока, новый контекст
// Playwright её не поднимает — харвест отвечал «нет живой user_session» (код 3) при
// куке, лежащей в БД профиля. 14.12 это выяснялось перепиской с чужим агентом;
// теперь одна команда печатает всё сама.
//
// Запуск:  node tools/mac-gh-seed-probe.js [--harvest]
//   --harvest — дополнительно поднять github/harvest-session.js на лучшем профиле
//               (открывает headless-браузер, ~30 с, профиль занимает на время прогона).
// Ничего не меняет: профили только читаются, снимки не пишутся.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const harv = process.argv.includes('--harvest');

const gsl = require(path.join(ROOT, 'routing/lib/github-session'));
const nac = require(path.join(ROOT, 'routing/lib/newapi-account'));

const days = ms => Math.round(ms / 86400000);
const ua = n => (n == null ? '?' : n);

console.log(`платформа: ${process.platform} ${os.release()} · node ${process.version}`);
const backend = nac.cookieBackendReady();
console.log(`чтение кук из профилей: ${backend.ok ? 'ok' : 'НЕТ — ' + backend.error}`);
if (!backend.ok) {
    console.log('\nвердикт: без better-sqlite3 профили не читаются вообще.');
    console.log('Лечится: `npm rebuild better-sqlite3` (нужны Xcode Command Line Tools).');
    process.exit(0);
}

// ── профили с GitHub-логином ───────────────────────────────────────────────
let profiles = [];
try {
    profiles = gsl.scanProfiles();
} catch (e) {
    console.log(`\nскан профилей упал: ${e.message}`);
}

const rows = profiles.map(p => {
    const cookies = nac.readProfileCookies(p.dir, { attrs: true })
        .filter(c => c.host === 'github.com' || c.host.endsWith('.github.com'));
    const us = cookies.find(c => c.name === 'user_session' && c.value);
    return {
        tag: p.tag, label: p.label, login: p.login, dir: p.dir,
        session: !!us,
        expires: us ? us.expires : null,
        ageDays: p.sessionAgeDays,
        stale: !!p.stale,
        githubCookies: cookies.length,
        dt: us ? us.value : null,
    };
});

console.log(`\nпрофилей с GitHub-логином: ${rows.length}`);
console.log('  источник                          логин               сессия  возраст  кук');
for (const r of rows) {
    const exp = r.session
        ? (Number(r.expires) > 0 ? `до ${new Date(Number(r.expires)).toLocaleDateString('ru-RU')}` : 'сессионная')
        : 'нет';
    console.log(`  ${(r.tag + '/' + r.label).slice(0, 32).padEnd(33)}`
        + `${String(r.login).slice(0, 18).padEnd(19)}`
        + `${exp.padEnd(8)}${String(ua(r.ageDays)).padStart(3)} дн  ${r.githubCookies}`);
}

const withSession = rows.filter(r => r.session);
const fresh = withSession.filter(r => !r.stale);

// ── профили провайдеров: есть ли их собственные куки ───────────────────────
console.log('\nкуки провайдеров (по ним видно, сохраняется ли вход после провижининга):');
for (const root of gsl.PROFILE_ROOTS) {
    let labels = [];
    try { labels = fs.readdirSync(root.dir); } catch { continue; }
    for (const label of labels) {
        const dir = path.join(root.dir, label);
        try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
        const host = root.host;
        // Одно чтение на профиль: расшифровка банки кук — самая дорогая часть пробы.
        const all = nac.readProfileCookies(dir);
        const own = host
            ? all.filter(c => c.host === host || c.host.endsWith('.' + host)).length : 0;
        const ghub = all.filter(c => c.host === 'github.com').length;
        if (!own && !ghub) continue;
        console.log(`  ${(root.tag + '/' + label).slice(0, 32).padEnd(33)}`
            + `куки ${host || '—'}: ${String(own).padStart(2)} · github.com: ${ghub}`);
    }
}

// ── по желанию: поднять харвест ────────────────────────────────────────────
let harvestResult = null;
if (harv) {
    const best = fresh[0] || withSession[0];
    if (!best) {
        console.log('\nхарвест: не на чем — ни в одном профиле нет user_session');
    } else {
        const out = path.join(os.tmpdir(), `mac-gh-seed-probe-${process.pid}.json`);
        console.log(`\nхарвест на ${best.tag}/${best.label} (${best.login})…`);
        try {
            execFileSync(process.execPath, [path.join(ROOT, 'github/harvest-session.js'), best.dir, out],
                { stdio: 'inherit', cwd: ROOT, timeout: 180000 });
            harvestResult = 0;
        } catch (e) {
            harvestResult = e.status == null ? 'timeout' : e.status;
        }
        try { fs.unlinkSync(out); } catch {}
    }
}

// ── вердикт ────────────────────────────────────────────────────────────────
console.log('\nвердикт:');
if (!rows.length) {
    console.log('  в профилях нет ни одного GitHub-логина — входить нечем, вход делается во вкладке GitHub');
} else if (!withSession.length) {
    console.log('  куки user_session нет ни в одном профиле — заселять нечем, нужен настоящий вход в GitHub');
} else if (!fresh.length) {
    console.log(`  сессии есть, но все старше ${gsl.SESSION_TTL_DAYS} сут — GitHub их уже погасил.`);
    console.log('  Действие: один раз войти в GitHub в окне регистрации («Continue with GitHub»),');
    console.log('  дальше gh-live-capture обновит снимок и заселение пойдёт само.');
} else {
    console.log(`  живых сессий: ${fresh.length} (например ${fresh[0].tag}/${fresh[0].label} — ${fresh[0].login})`);
    if (harvestResult === 3) {
        console.log('  НО харвест вернул 3: браузер не отдал user_session, хотя она есть в БД.');
        console.log('  Это и есть macOS-баг; лечится фолбэком на БД в github/harvest-session.js.');
    } else if (harvestResult === 0) {
        console.log('  харвест вернул 0 — снимок снят, заселение должно работать.');
    } else if (harvestResult != null) {
        console.log(`  харвест вернул ${harvestResult} — см. вывод выше.`);
    }
}
