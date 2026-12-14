'use strict';
// deepseek/open-session.js
//
// Открывает кабинет DeepSeek в видимом Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ аккаунта —
// кнопка 🌐 на вкладке. Контракт вызова задан хендлером `handleDsSessionOpen` в
// `routing/transparent-proxy.js`:
//
//   node deepseek/open-session.js <label> [register|console|auto]
//     label = acct_<id записи в пуле>; профиль → deepseek/profiles/<label>/
//     register — аккаунта ещё нет: открываем страницу входа платформы;
//     console  — ключ уже есть: открываем список ключей;
//     auto     — register при чистом профиле, иначе console.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН kktoken/open-session.js. Канон ([[ADDING-A-GATEWAY]] § 3.10)
// оставляет этот файл руками: он сайт-специфичен. Что снято замером 14.12.2026:
//
//   • Панель — `platform.deepseek.com` (отдельный хост от API `api.deepseek.com`),
//     SPA за Cloudflare. `curl` без браузерных заголовков отдаёт 403, с браузерным
//     UA — 202 с пустым телом: страницу рендерит только настоящий браузер. Поэтому
//     здесь нет ни разбора формы, ни проверки полей: мы просто открываем окно.
//   • РЕФ-ПРОГРАММЫ И GITHUB-ВХОДА НЕТ. Регистрация — email/телефон на самой
//     платформе, ключ выдаётся в кабинете (`/api_keys`). Значит `ref: false`,
//     `github: false` в `tools/gateways.config.json`, и режим register открывает
//     `/sign_in` — человек либо войдёт, либо зарегистрируется оттуда сам.
//   • Ключи — `sk-` + 32 hex; ключ создаётся в кабинете и вставляется в дашборд
//     кнопкой 🔑 (или сразу при добавлении аккаунта).
//   • Баланс ключом читается штатно: `GET /v1/user/balance` (см. `dsBalance`),
//     поэтому кабинет нужен только за новым ключом и за историей платежей.
//
// Чего здесь НЕТ намеренно: обхода капчи/Cloudflare. Капча на входе — остановка с
// названной причиной, а не повод придумывать обход.
//
// Сценарий:
//   1. В дашборде добавляешь аккаунт (email можно любым ярлыком, ключ — сразу или пусто).
//   2. Открывается Chromium с профилем deepseek/profiles/<label>/ (на аккаунт).
//   3. Ключа нет → страница входа платформы. Войди руками (профиль сохранится).
//   4. В кабинете создай ключ и вставь его в аккаунт кнопкой 🔑 на дашборде.
//   5. При следующих открытиях вход уже есть — окно откроется сразу на ключах.
//
// Код возврата 0 = профиль открыт, 1 = ошибка.

const { chromium } = require('playwright');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const fs = require('fs');
const path = require('path');

// Панель отделена от API: ключ и деньги живут на `platform.deepseek.com`,
// инференс — на `api.deepseek.com`. Одна константа на панель, чтобы не путать.
const PANEL_ORIGIN = 'https://platform.deepseek.com';
const SIGNIN_URL = `${PANEL_ORIGIN}/sign_in`;
// Ключ уже вписан → сразу список ключей, а не логин.
const CONSOLE_URL = `${PANEL_ORIGIN}/api_keys`;
const PROFILES_DIR = path.join(__dirname, 'profiles');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto'); // register | console | auto
const profileDir = path.join(PROFILES_DIR, label);

function log(...a) { console.log('[deepseek/open-session]', ...a); }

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
            // 🔴 Без этого флага Cloudflare/Turnstile не отдаёт челлендж вообще: виджет
            // рисуется пустой рамкой, токена нет, и вход отвечает ошибкой проверки — при
            // ручном клике тоже, потому что кликать не по чему. Замер 22.11.2026 на живой
            // форме (Xingchi, тот же Cloudflare Turnstile): комплектный Chromium без флага →
            // webdriver=true, token 0 Б; с флагом → webdriver=false, token 794 Б.
            // Строка стоит во всех остальных `*/open-session.js` — держим одинаково.
            '--disable-blink-features=AutomationControlled',
        ],
    });

    const page = ctx.pages()[0] || await ctx.newPage();

    const url = (mode === 'register') ? SIGNIN_URL : CONSOLE_URL;
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(e => log('goto:', e.message));
    // bringToFront поднимает вкладку; окно ОС наверх выносит WinAPI-хелпер.
    // Хелпер СИНХРОННЫЙ и на не-win32 возвращает undefined — не обещание.
    await page.bringToFront().catch(() => {});
    try { raiseBrowserWindow(); } catch { /* окно останется в общем порядке */ }

    // 🪤 Признак «я вошёл» здесь НЕ по localStorage: имя токена панели не снято живым
    // входом (за Cloudflare без браузера страница не рендерится), а придуманное имя
    // дало бы ложный «вошёл» либо ложный «вошёл не туда». Проверяем по адресу: SPA
    // уводит гостя с `/api_keys` на `/sign_in`, поэтому «остались на ключах» = внутри.
    await page.waitForTimeout(3500);
    const onKeys = /\/api_keys/.test(String(page.url() || ''));

    if (mode === 'register') {
        log('окно входа открыто — войди или зарегистрируйся руками, профиль сохранится сам');
    } else {
        log(onKeys ? '✅ внутри кабинета (страница ключей)'
                   : '⚠️ похоже на форму входа — войди вручную, профиль сохранится');
    }

    log(`окно открыто: ${url} (профиль ${label}, режим ${mode})`);
    await new Promise(resolve => ctx.on('close', resolve));
    process.exit(0);
}

main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
