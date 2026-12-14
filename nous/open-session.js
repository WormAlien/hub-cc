'use strict';
// nous/open-session.js
//
// Открывает кабинет Nous в видимом Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ аккаунта.
// Контракт вызова задан хендлером `handleNsSessionOpen` в `routing/transparent-proxy.js`:
//
//   node nous/open-session.js <label> [register|console|auto]
//     label = acct_<id записи в пуле>; профиль → nous/profiles/<label>/
//     register — аккаунта ещё нет: заход по рефке и экран входа;
//     console  — ключ уже есть: сразу /console;
//     auto     — register при чистом профиле, иначе console.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН kktoken/open-session.js. Nous — своя панель (Next.js
// App Router на `nousai.site`), а вход свой OAuth с PKCE, не New API и не NextAuth.
// Снято живой разведкой 12.12.2026:
//
//   • `GET /api/auth/github` → 307 на github.com/login/oauth/authorize с
//     `code_challenge_method=S256`, `redirect_uri=/api/auth/github/callback`,
//     `scope=read:user user:email`. Google — `/api/auth/google`, тот же PKCE.
//   • Ошибки колбэка → `/login?error=expired` (протух state-cookie `nous_oauth`)
//     или `/login?error=failed` (обмен кода не удался).
//   • `/console` и все подстраницы без сессии → 307 на `/login`.
//   • Ключ — `nous-sk-<base64>`, выдаётся в `/console/keys`.
//   • Квота — ДОЛЛАРОВАЯ и в заголовках ответов: `x-nous-weekly-remaining-usd`
//     (у Free это `$1.99…` из `$2`), плюс `x-nous-credit-usd`. Часового окна
//     (`$0 / $0.50`, Rolling 60 минут) в заголовках нет — оно выводится на вкладке
//     из ряда недельного остатка. Вход в кабинет нужен только за ключом и за часами.
//
// Чего здесь НЕТ намеренно: обхода капчи/device-gate. Отсутствие пароля/2FA в записи,
// чужой GitHub, капча — это остановка с названной причиной, а не повод придумывать обход.
//
// Код возврата 0 = профиль открыт, 1 = ошибка.

const { chromium } = require('playwright');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const fs = require('fs');
const path = require('path');

const PANEL_ORIGIN = 'https://nousai.site';
const CONSOLE_URL = `${PANEL_ORIGIN}/console`;
const KEYS_URL = `${PANEL_ORIGIN}/console/keys`;
const LOGIN_URL = `${PANEL_ORIGIN}/login`;
const PROFILES_DIR = path.join(__dirname, 'profiles');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto');
const profileDir = path.join(PROFILES_DIR, label);

// Ручной вход в GitHub внутри открытого окна тоже должен сохраниться.
const ghCapture = require('../routing/lib/gh-live-capture.js').makeCapture({
    label,
    moduleDir: __dirname,
    poolFile: path.join(__dirname, '..', 'routing', 'nous-sessions.json'),
});

function log(...a) { console.log('[nous/open-session]', ...a); }

function isFreshProfile() {
    return !fs.existsSync(path.join(profileDir, 'Default', 'Preferences'));
}

// 🔴 Заселение GitHub-сессии — обязательный шаг. `newapiAddGithub` кладёт снимок кук в
// `nous/sessions/<label>.json` (`seed:'github'`, включая `user_session`); без применения
// профиль стартует гостем и площадка просит логин заново (13.12.2026). Прецедент —
// malibu/kvotum: там `applyImportedSession` вызывается до навигации.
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

// Рефка владельца: из routing/lib/ref-codes.js, форма СВОЯ - `/r/<код>`.
// Живая ссылка проверена: nousai.site/r/hnhaapbe → 200 («You're invited · Nous»).
function refUrl() {
    try { return require('../routing/lib/ref-codes.js').url('nous'); } catch { return null; }
}

// «В кабинете» = мы на /console и нас не выкинуло на /login. Форму пароля не ищем:
// у площадки на /login только OAuth-кнопки (GitHub/Google), поля пароля нет вовсе.
async function isSignedIn(page) {
    const url = page.url();
    if (/\/login/.test(url)) return false;
    return /\/console/.test(url);
}

// ── Кэш квот, пока окно открыто ───────────────────────────────────────────────
// 🔴 Пока профиль держит живой Chromium, файл `Network/Cookies` не читается вообще
// (Permission denied даже на сырое чтение), поэтому копия профиля остаётся без сессии,
// и отдельная читалка `nous/read-usage.js` по такому аккаунту уходит на /login. Зато
// САМО окно сессией владеет: пока оно открыто, тянем `/console/usage` из страницы и
// кладём разобранные окна в `<module>/usage-cache/<label>.json`. Бэкенд берёт оттуда,
// если снимок свежий (замер 13.12.2026: «да как нет, такие же лимиты» - в кабинете час
// есть всегда, просто по занятому профилю его нечем было снять).
const USAGE_CACHE_DIR = path.join(__dirname, 'usage-cache');
const USAGE_POLL_MS = 2 * 60 * 1000;

function startUsageCache(page) {
    let busy = false;
    const tick = async () => {
        if (busy) return;
        busy = true;
        try {
            const { planToResult } = require('./parse-usage');
            const text = await page.evaluate(async () => {
                const r = await fetch('/console/usage', { credentials: 'include' });
                return r.ok ? await r.text() : '';
            }).catch(() => '');
            if (!text) return;
            // HTML: числа лежат в тексте `$0.50 <span>/ $2</span>`, а не в innerText -
            // разбираем регуляркой по разметке (aria-valuenow в микродолларах, точность та же).
            const plain = String(text)
                .replace(/<!--[\s\S]*?-->/g, '')
                .replace(/<[^>]+>/g, '\n')
                .replace(/&nbsp;| /g, ' ')
                .replace(/\n{2,}/g, '\n');
            const res = planToResult(plain, new Date().toISOString());
            if (!res.ok) return;
            fs.mkdirSync(USAGE_CACHE_DIR, { recursive: true });
            fs.writeFileSync(path.join(USAGE_CACHE_DIR, label + '.json'), JSON.stringify(res, null, 1), 'utf8');
            log(`📊 квоты кабинета обновлены: неделя $${res.week.spent}/$${res.week.limit} · час $${res.hour.spent}/$${res.hour.limit}`);
        } catch { /* тихо: следующий тик повторит */ }
        finally { busy = false; }
    };
    setTimeout(tick, 2000);
    const timer = setInterval(tick, USAGE_POLL_MS);
    if (timer.unref) timer.unref();
    return () => clearInterval(timer);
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

    // Заселение ДО навигации: куки должны быть в контексте, иначе площадка видит гостя.
    const imported = loadImportedSession();
    if (imported) {
        const seeded = await applyImportedSession(ctx, imported);
        if (seeded) log(`🐙 GitHub-сессия заселена${imported.ghLogin ? ` (${imported.ghLogin})` : ''}, кук ${imported.cookies.length}`);
    }

    // Порядок важен: рефка первой, вход вторым — код приписывается при регистрации.
    // 🪤 На `/r/<код>` у Nous ВСТРОЕНЫ обе кнопки (GitHub/Google) с hidden-полем `ref`:
    // форма отправляет код вместе со стартом OAuth. Поэтому уходить с неё на `/login`
    // нельзя — там того же ref уже нет, и приглашение теряется (13.12.2026).
    if (mode === 'register') {
        const ref = refUrl();
        const target = ref || LOGIN_URL;
        await page.goto(target, { waitUntil: 'domcontentloaded' }).catch(e => log('goto:', e.message));
        log('открыто:', target, '· фактический адрес:', page.url());
    } else {
        await page.goto(KEYS_URL, { waitUntil: 'domcontentloaded' }).catch(e => log('goto keys:', e.message));
    }

    await page.bringToFront().catch(() => {});
    try { raiseBrowserWindow(); } catch { /* окно останется в общем порядке */ }

    await page.waitForTimeout(3500);
    const signed = await isSignedIn(page);

    if (mode === 'register') {
        log('окно входа открыто — жми «Continue with GitHub» (или Google), учётка создаётся сама');
        log('после входа: /console/keys → создай ключ `nous-sk-…` и вставь его кнопкой 🔑 на вкладке');
        log('панель также показывает «This week $0/$2» и «This hour $0/$0.50» — часового окна в API нет');
    } else {
        log(signed ? '✅ внутри кабинета' : '⚠️ нас выкинуло на /login — войди руками, профиль сохранится');
        if (!signed) log('адрес:', page.url());
    }

    log(`окно открыто: ${page.url()} (профиль ${label}, режим ${mode})`);
    // Пока окно открыто и мы внутри кабинета - держим кэш квот свежим (см. startUsageCache).
    if (signed) { try { startUsageCache(page); } catch { /* не критично для входа */ } }
    await ghCapture.holdOpen(ctx);
    process.exit(0);
}

main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
