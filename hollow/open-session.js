'use strict';
// hollow/open-session.js
//
// Открывает кабинет Hollow (New API, `https://hollow.kz.ci`) в видимом Chromium с
// персональным профилем аккаунта — кнопка 🌐 на вкладке. Контракт вызова задан
// хендлером `handleHlSessionOpen` в `routing/transparent-proxy.js`:
//
//   node hollow/open-session.js <label> [register|console|auto]
//     label = acct_<id записи в пуле>; профиль → hollow/profiles/<label>/
//     register — регистрация/вход: страница /sign-up (New API SPA);
//     console  — ключ уже есть: страница /keys (Console → API Keys);
//     auto     — register при чистом профиле, иначе console.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН kktoken/open-session.js. У Hollow (замер 22.12.2026):
//   • GitHub-входа нет (`github_oauth: false`), есть только почта+пароль
//     (`password_login_enabled: true`, `password_register_enabled: true`);
//   • реф-программа есть (`Console → Wallet`, `/sign-up?aff=CODE`), но реф-код не
//     подставляется: владелец его не давал, а форма регистрации в SPA новая
//     (`/sign-up`, старый `/register` редиректится);
//   • Turnstile выключен (`turnstile_check: false`), вход без капчи;
//   • ключ — `sk-…`, создаётся в Console → API Keys; баланс ключом читается сам
//     (`GET /api/usage/token/`), кабинет нужен только за новым ключом и настройками.
//
// Сценарий:
//   1. В дашборде добавляешь аккаунт (email, ключ можно оставить пустым), жмёшь 🌐.
//   2. Открывается Chromium с профилем hollow/profiles/<label>/ (на аккаунт).
//   3. Ключа нет → страница /sign-up. Войди/зарегистрируйся руками (профиль сохранится).
//   4. В Console → API Keys создай ключ и вставь его в аккаунт кнопкой 🔑.
//   5. При следующих открытиях вход уже есть — окно откроется на /keys.
//
// Код возврата 0 = профиль открыт, 1 = ошибка.

const { chromium } = require('playwright');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const fs = require('fs');
const path = require('path');

const ORIGIN = 'https://hollow.kz.ci';
const SIGNUP_URL = `${ORIGIN}/sign-up`;
const CONSOLE_URL = `${ORIGIN}/keys`;
const PROFILES_DIR = path.join(__dirname, 'profiles');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto'); // register | console | auto
const profileDir = path.join(PROFILES_DIR, label);

function log(...a) { console.log('[hollow/open-session]', ...a); }
function isFreshProfile() {
    return !fs.existsSync(path.join(profileDir, 'Default', 'Preferences'));
}

async function main() {
    if (!label.startsWith('acct_')) {
        log('❌ label должен быть вида acct_<id>, получено:', label);
        process.exit(1);
    }
    fs.mkdirSync(profileDir, { recursive: true });

    let mode = modeArg;
    if (mode !== 'register' && mode !== 'console') mode = isFreshProfile() ? 'register' : 'console';

    const ctx = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        viewport: null,
        args: [
            '--window-size=600,1000', '--window-position=60,40',
            '--disable-blink-features=AutomationControlled',
        ],
    });

    const page = ctx.pages()[0] || await ctx.newPage();
    const url = (mode === 'register') ? SIGNUP_URL : CONSOLE_URL;
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(e => log('goto:', e.message));
    await page.bringToFront().catch(() => {});
    try { raiseBrowserWindow(); } catch { /* окно останется в общем порядке */ }
    await page.waitForTimeout(3500);
    const atKeys = /\/keys/.test(String(page.url() || ''));
    const atAuth = /\/(sign-in|sign-up|login|register)/.test(String(page.url() || ''));

    if (mode === 'register') {
        log('окно регистрации/входа открыто — войди руками (почта+пароль), профиль сохранится сам');
    } else if (atKeys) {
        log('✅ внутри кабинета (страница ключей)');
    } else if (atAuth) {
        log('⚠️ похоже на форму входа — войди вручную, профиль сохранится');
    } else {
        log('окно открыто: ' + url + ' (проверь, что вошёл)');
    }

    log(`окно открыто: ${url} (профиль ${label}, режим ${mode})`);
    await new Promise(resolve => ctx.on('close', resolve));
    process.exit(0);
}

main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
