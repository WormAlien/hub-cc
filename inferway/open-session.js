'use strict';
// inferway/open-session.js
//
// Открывает кабинет Inferway в видимом Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ аккаунта.
// Контракт вызова задан хендлером `handleIwSessionOpen` в `routing/transparent-proxy.js`:
//
//   node inferway/open-session.js <label> [register|console|auto]
//     label = acct_<id записи в пуле>; профиль → inferway/profiles/<label>/
//     register — аккаунта ещё нет: заход по рефке и экран входа;
//     console  — ключ уже есть: сразу /console;
//     auto     — register при чистом профиле, иначе console.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН kktoken/open-session.js. Inferway — своя панель
// (Next.js на `inferway.ai`, API на `api.inferway.ai`), а вход держит **Clerk**.
// Снято живой разведкой 12.12.2026:
//
//   • Соцкнопки Clerk-виджета: GitHub, Google, X (`cl-socialButtonsIconButton__github`),
//     плюс email+пароль и телефон. Прямого New-API-шного `/api/oauth/github` НЕТ.
//   • `/console` без сессии отдаёт 307 на `/sign-in?redirect_url=…`; серверный фетч
//     `/console` без Clerk-куки отдаёт 404 (внешняя форма страницы). Поэтому «вошёл
//     или нет» проверяем по адресу и по наличию Clerk-сессии, а не по странице.
//   • Ключ API — `inferway_live_<base64url>`; выдаётся консолью один раз.
//   • Квота (`600 000`/`2 000 000` token-equivalents в сутки, сброс 00:00 UTC) видна
//     ТОЛЬКО здесь, в кабинете: `/v1/usage` ключом → 401. Это и есть причина, по
//     которой кнопка 🌐 у вкладки остаётся нужной после активации.
//
// Чего здесь НЕТ намеренно: обхода капчи/device-gate. Отсутствие пароля/2FA в записи,
// чужой GitHub, капча — это остановка с названной причиной, а не повод придумывать обход.
//
// Код возврата 0 = профиль открыт, 1 = ошибка.

const { chromium } = require('playwright');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const fs = require('fs');
const path = require('path');

const PANEL_ORIGIN = 'https://inferway.ai';
const CONSOLE_URL = `${PANEL_ORIGIN}/console`;
const SIGNIN_URL = `${PANEL_ORIGIN}/sign-in`;
const PROFILES_DIR = path.join(__dirname, 'profiles');

// Ручной вход в GitHub внутри открытого окна тоже должен сохраниться (как у
// kvotum/malibu/nova): копия сессии пишется в inferway/gh-sessions и в общий снимок.
const ghCapture = require('../routing/lib/gh-live-capture.js').makeCapture({
    label: (process.argv[2] || '').replace(/[^\w-]/g, '_'),
    moduleDir: __dirname,
    poolFile: path.join(__dirname, '..', 'routing', 'inferway-sessions.json'),
});

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto');
const profileDir = path.join(PROFILES_DIR, label);

function log(...a) { console.log('[inferway/open-session]', ...a); }

function isFreshProfile() {
    return !fs.existsSync(path.join(profileDir, 'Default', 'Preferences'));
}

// 🔴 Заселение GitHub-сессии — ОБЯЗАТЕЛЬНЫЙ шаг, а не оптимизация.
// `newapiAddGithub` кладёт снимок кук в `inferway/sessions/<label>.json`
// (`seed: 'github'`, ~15 кук включая `user_session`). Если этот файл не применить к
// контексту, профиль стартует пустым, и площадка просит логин заново — ровно то, что
// владелец увидел 13.12.2026: «зашёл в inferway добавить её же, а она не подтягивается».
// Прецедент — malibu/kvotum: там `applyImportedSession` вызывается до навигации.
function loadImportedSession() {
    try {
        const p = path.join(__dirname, 'sessions', label + '.json');
        if (!fs.existsSync(p)) return null;
        const ss = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!ss || typeof ss !== 'object') return null;
        return {
            seed: ss.seed === 'github' ? 'github' : null,
            ghLogin: typeof ss.ghLogin === 'string' ? ss.ghLogin : null,
            cookies: Array.isArray(ss.cookies) ? ss.cookies : [],
            origins: Array.isArray(ss.origins) ? ss.origins : [],
        };
    } catch { return null; }
}

async function applyImportedSession(context, session) {
    if (!session) return false;
    let applied = false;
    if (session.cookies && session.cookies.length) {
        try { await context.addCookies(session.cookies); applied = true; } catch (e) { log('cookies:', e.message); }
    }
    for (const item of (session.origins || [])) {
        if (!item || !item.localStorage || !item.localStorage.length) continue;
        try {
            await context.addInitScript((entries) => {
                for (const { name, value } of entries) { try { localStorage.setItem(name, value); } catch {} }
            }, item.localStorage.map(({ name, value }) => ({ name, value })));
            applied = true;
        } catch { /* origin невалиден — пропускаем */ }
    }
    return applied;
}

// Рефка владельца: из routing/lib/ref-codes.js, форма СВОЯ - `/r/<код>`, а не
// `/sign-up?aff=` эталона. Живая ссылка проверена: inferway.ai/r/0GZ13N00 → 200.
function refUrl() {
    try { return require('../routing/lib/ref-codes.js').url('inferway'); } catch { return null; }
}

// «В кабинете» = мы ушли с /sign-in и форма пароля не на экране. Clerk держит сессию
// в localStorage/cookie под своим ключом, и точное имя там меняется между версиями
// Clerk - поэтому опираемся на адрес, а не на имя ключа (замер 12.12.2026).
async function isSignedIn(page) {
    const url = page.url();
    if (/\/sign-in/.test(url)) return false;
    if (/\/console/.test(url)) {
        const hasPw = await page.$('input[type=password]').catch(() => null);
        return !hasPw;
    }
    return false;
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
        viewport: null,                           // иначе страница заперта в 1280x800
        args: [
            '--window-size=600,1000', '--window-position=60,40',
            // Тот же флаг, что у остальных вкладок: без него Clerk/Cloudflare видят
            // webdriver и могут поднять челлендж на ровном месте (замер 22.11 на Xingchi).
            '--disable-blink-features=AutomationControlled',
        ],
    });

    const page = ctx.pages()[0] || await ctx.newPage();

    // Заселение ДО навигации: куки должны лежать в контексте, иначе первый же запрос
    // уйдёт гостем и Clerk покажет форму входа.
    const imported = loadImportedSession();
    let seeded = false;
    if (imported) {
        seeded = await applyImportedSession(ctx, imported);
        if (seeded) log(`🐙 GitHub-сессия заселена${imported.ghLogin ? ` (${imported.ghLogin})` : ''}, кук ${imported.cookies.length}`);
    }

    // Порядок важен: сначала рефка, потом вход. Код приписывается к аккаунту при
    // регистрации, а не при последующем заходе.
    // 🪤 Рефка у Inferway — редирект-цепочка: `inferway.ai/r/<код>` → 307 →
    // `api.inferway.ai/r/<код>` → 303 → `inferway.ai/sign-up?ref=<код>`. Значит «открыть
    // рефку» = оказаться на `/sign-up?ref=`; отдельный переход на `/sign-in` после неё
    // code теряет. Поэтому в режиме register идём ТОЛЬКО на рефку и остаёмся там.
    if (mode === 'register') {
        const ref = refUrl();
        const target = ref || SIGNIN_URL;
        await page.goto(target, { waitUntil: 'domcontentloaded' }).catch(e => log('goto:', e.message));
        log('открыто:', target, '· фактический адрес:', page.url());
    } else {
        await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' }).catch(e => log('goto console:', e.message));
    }

    await page.bringToFront().catch(() => {});
    try { raiseBrowserWindow(); } catch { /* окно останется в общем порядке */ }

    await page.waitForTimeout(3500);
    const signed = await isSignedIn(page);

    if (mode === 'register') {
        log('окно регистрации открыто — жми иконку GitHub (или Google/X), вход и учётка создаются сами');
        log('после входа: Console → API Keys → создай ключ `inferway_live_…` и вставь его кнопкой 🔑 на вкладке');
        log('там же, на Console → Usage, видно дневную квоту (600k / 2M) — ключом она не читается');
    } else {
        log(signed ? '✅ внутри кабинета' : '⚠️ похоже на экран входа — войди руками, профиль сохранится');
    }

    log(`окно открыто: ${page.url()} (профиль ${label}, режим ${mode})`);
    // Держит процесс до закрытия окна и по дороге забирает ручной GitHub-вход
    // (как у kvotum/malibu). Закрытие окна завершает процесс само.
    await ghCapture.holdOpen(ctx);
    process.exit(0);
}

main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
