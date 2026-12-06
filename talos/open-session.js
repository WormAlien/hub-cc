'use strict';
// talos/open-session.js
//
// Открывает кабинет TalosAPI в видимом Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ аккаунта —
// кнопка 🌐 на вкладке. Контракт вызова задан хендлером `handleTqSessionOpen` в
// `routing/transparent-proxy.js`:
//
//   node talos/open-session.js <label> [register|console|auto]
//     label = acct_<id записи в пуле>; профиль → talos/profiles/<label>/
//     register — аккаунта ещё нет: открываем /register;
//     console  — ключ уже есть: открываем /keys;
//     auto     — register при чистом профиле, иначе console.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН kktoken/open-session.js. Канон ([[ADDING-A-GATEWAY]] § 3.10)
// оставляет этот файл руками: он сайт-специфичен. Что снято живой разведкой 03.12.2026
// на TalosAPI (ключ владельца, `GET /api/v1/settings/public`, бандл панели):
//
//   • Движок — **sub2api** (Go + Vue), НЕ New API. Отсюда всё остальное:
//     конверт `{code,message,data}`, шлюз `https://talosapi.com/v1`, панель
//     `/api/v1/*`, вход держится в localStorage, а не в куке.
//   • `github_oauth_enabled: true` и `google_oauth_enabled: true`. Кнопка GitHub —
//     не прямая ссылка, а редирект: `GET /api/v1/auth/oauth/github/start` → 302 на
//     `github.com/login/oauth/authorize`, возврат на
//     `/api/v1/auth/oauth/github/callback` → панель `/auth/oauth/callback`.
//     Аккаунт создаётся **автоматически при первом входе**.
//   • `force_email_on_third_party_signup: false` — почту после GitHub не спрашивают.
//   • `affiliate_enabled: false` — РЕФ-ПРОГРАММЫ НЕТ ВООБЩЕ. Поэтому параметра
//     «регистрация по рефке» здесь не существует, и в режиме register мы просто
//     открываем `/register`: реф-код у площадки отключён на сервере.
//   • `email_verify_enabled: true` + `turnstile_site_key`. Регистрация по email
//     требует Turnstile и подтверждение письма — автоматического прохода нет by
//     design, человек проходит капчу сам. Рабочий путь для нас — GitHub.
//   • Сессия — localStorage: `auth_token`, `refresh_token`, `token_expires_at`,
//     `auth_user` (имена сняты с бандла панели). На проводе заголовок зовётся
//     `access_token`, в хранилище — `auth_token`; проверять вход надо по localStorage
//     И отсутствию формы пароля, а не по куке.
//
// Сценарий:
//   1. В дашборде добавляешь аккаунт, жмёшь 🌐 «Открыть сессию».
//   2. Открывается Chromium с профилем talos/profiles/<label>/ (на аккаунт).
//   3. Ключа нет → /register (или сразу /login с кнопкой GitHub), вход руками.
//   4. На `/keys` создаёшь ключ и вставляешь его в аккаунт кнопкой 🔑 на дашборде.
//   5. Профиль сохраняется автоматически — при следующих открытиях вход уже есть.
//
// Код возврата 0 = профиль открыт, 1 = ошибка.

const { chromium } = require('playwright');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const fs = require('fs');
const path = require('path');

// Панель и API у TalosAPI на ОДНОМ хосте (в отличие от Xingchi: там панель
// `xingchiapi.com`, а API `api.xingchiapi.com`). Поэтому одна константа.
const PANEL_ORIGIN = 'https://talosapi.com';
const REGISTER_URL = `${PANEL_ORIGIN}/register`;
// Ключ уже вписан → сразу страница ключей, а не логин.
const CONSOLE_URL = `${PANEL_ORIGIN}/keys`;
const PROFILES_DIR = path.join(__dirname, 'profiles');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto'); // register | console | auto
const profileDir = path.join(PROFILES_DIR, label);

function log(...a) { console.log('[talos/open-session]', ...a); }

// Первый ли запуск профиля: нет файла Default/Preferences → чистый профиль.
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
        viewport: null,                          // иначе страница заперта в 1280x800
        args: [
            '--window-size=600,1000', '--window-position=60,40',
            // 🔴 Без этого флага Turnstile не отдаёт челлендж ВООБЩЕ: виджет рисуется
            // пустой рамкой, iframe `challenges.cloudflare.com` не создаётся, токена нет,
            // и регистрация отвечает ошибкой проверки — при ручном клике тоже, потому что
            // кликать не по чему. Замер 22.11.2026 на живой форме (Xingchi, тот же движок
            // sub2api и тот же Cloudflare Turnstile): комплектный Chromium без флага →
            // webdriver=true, token 0 Б; с флагом → webdriver=false, token 794 Б.
            // У TalosAPI `turnstile_site_key` в `/api/v1/settings/public` выставлен,
            // значит та же ловушка; строка есть во всех остальных `*/open-session.js`.
            '--disable-blink-features=AutomationControlled',
        ],
    });

    const page = ctx.pages()[0] || await ctx.newPage();

    const url = (mode === 'register') ? REGISTER_URL : CONSOLE_URL;
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(e => log('goto:', e.message));
    // bringToFront поднимает вкладку; окно ОС наверх выносит WinAPI-хелпер.
    // Хелпер СИНХРОННЫЙ и на не-win32 возвращает undefined — не обещание.
    await page.bringToFront().catch(() => {});
    try { raiseBrowserWindow(); } catch { /* окно останется в общем порядке */ }

    // Вход держится в localStorage (`auth_token`/`auth_user` у sub2api), а не в куке:
    // признак «я вошёл» — токен в хранилище + отсутствие формы пароля.
    await page.waitForTimeout(3500);
    const loggedIn = await page.evaluate(() => {
        const hasPw = !!document.querySelector('input[type=password]');
        let tok = null;
        try {
            tok = localStorage.getItem('auth_token')
                || localStorage.getItem('access_token')
                || localStorage.getItem('auth_user');
        } catch {}
        return !hasPw && !!tok;
    }).catch(() => false);

    if (mode === 'register') {
        log('окно регистрации открыто — жми «Continue with GitHub», дальше Turnstile и вход руками; профиль сохранится сам');
    } else {
        log(loggedIn ? '✅ внутри кабинета' : '⚠️ похоже на форму входа — войди вручную, профиль сохранится');
    }

    log(`окно открыто: ${url} (профиль ${label}, режим ${mode})`);
    await new Promise(resolve => ctx.on('close', resolve));
    process.exit(0);
}

main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
