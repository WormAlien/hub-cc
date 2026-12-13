'use strict';
// malibu/open-session.js
//
// Открывает кабинет Malibu в видимом Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ аккаунта.
// Контракт вызова задан хендлером `handleMbSessionOpen` в `routing/transparent-proxy.js`:
//
//   node malibu/open-session.js <label> [register|console|auto|provision]
//     label = acct_<id записи в пуле>; профиль → malibu/profiles/<label>/
//     register  — аккаунта у Malibu ещё нет: открываем `/console/` и ждём вход;
//     console   — ключ уже есть: открываем консоль/страницу ключей;
//     auto      — register при чистом профиле, иначе console;
//     provision — авторег: сами входим GitHub (пароль+TOTP из менеджера), получаем
//                 ключ `mp_…` через handoff и пишем его в запись пула. Браузер
//                 закрывается после успеха, если `MALIBU_KEEP_OPEN=1` не выставлен.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН kktoken/newapi-onboarding. Malibu — своя панель (Vercel-витрина
// `malibu.tech` + API `api.malibu.tech`), у неё НЕТ ни New-API-шных ручек, ни `sk-`-ключей:
//
//   • вход — GitHub OAuth. Начало: `GET https://api.malibu.tech/auth/github/start`
//     с query `return_to=<origin>/console/auth/callback.html?signin=<uuid>&action=mint`.
//     Ответ — 302 на `github.com/login/oauth/authorize?client_id=Ov23liD8Ou69YjDQwmC0…&scope=read:user`.
//     Возврат — на `api.malibu.tech/auth/github/callback`, который редиректит на
//     `malibu.tech/console/auth/callback.html?handoff=<one-time>&signin=<uuid>`.
//   • завершение — страница коллбэка сравнивает `signin` из sessionStorage (её ставит
//     кнопка входа в консоли) и только потом шлёт
//     `POST https://malibu.tech/api/mp/v1/auth/handoff/exchange {handoff, ref?, first_click_at?}`,
//     получает `{api_key}` и кладёт его в `localStorage['malibu.mp.key']`.
//   • ключ `mp_…` (base64url), а НЕ `sk-`.
//   • реф-код приклеивается ИМЕННО на этом exchange (полем `ref` из localStorage
//     `malibu.referral.attribution`/cookie `malibu_ref`). Значит порядок обязателен:
//     сначала заход по рефке (`/?ref=…`), потом кнопка GitHub — иначе кредит теряется.
//
// Поэтому автоматика идёт по ЭТОМУ тракту: ставим `signin` в sessionStorage тем же
// значением, что кладёт кнопка, жмём вход, обслуживаем GitHub общим `gh-login.js`,
// перехватываем ответ exchange (или читаем `malibu.mp.key` из localStorage после
// возврата) и отдаём ключ хендлеру через `MALIBU_PROVISION_RESULT`.
//
// Чего здесь НЕТ намеренно: обхода капчи/device-gate. Отсутствие пароля/2FA в записи,
// чужой GitHub, капча — это остановка с названной причиной, а не повод придумывать обход.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');

const PANEL_ORIGIN = 'https://malibu.tech';
const API_ORIGIN = 'https://api.malibu.tech';
const CONSOLE_URL = `${PANEL_ORIGIN}/console/`;
const KEYS_URL = `${PANEL_ORIGIN}/console/?view=keys`;
const PROFILES_DIR = path.join(__dirname, 'profiles');
const POOL_FILE = path.join(__dirname, '..', 'routing', 'malibu-sessions.json');
const GH_ACCOUNTS = path.join(__dirname, '..', 'routing', 'github-accounts.json');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto'); // register | console | auto | provision
const profileDir = path.join(PROFILES_DIR, label);
const KEY_LS = 'malibu.mp.key';                     // ключ кабинета в localStorage
const REF_LS = 'malibu.referral.attribution';       // рефка (код + firstClickAt)

function log(...a) { console.log('[malibu/open-session]', ...a); }

function readJsonSafe(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function poolRow() {
    const id = label.replace(/^acct_/, '');
    const rows = readJsonSafe(POOL_FILE, []);
    return (Array.isArray(rows) ? rows : (rows.sessions || [])).find(r => String(r.id) === id) || null;
}

// GitHub-запись менеджера: пароль/TOTP текут только в gh-login, в лог не попадают.
function githubAccount() {
    const row = poolRow();
    const ghId = row && row.ghId;
    if (!ghId) return null;
    const all = readJsonSafe(GH_ACCOUNTS, []);
    return (Array.isArray(all) ? all : (all.accounts || [])).find(a => a.id === ghId) || null;
}

// Реф-ссылка: код владельца лежит дефолтом в `routing/ref-codes.default.json`
// (`mb1e63bc9f` → `https://malibu.tech/?ref=mb1e63bc9f`), свой — через 💩 в «Настройках».
// 🪤 Но у Malibu реф-код привязан к АККАУНТУ (`/api/mp/v1/affiliate/me` → `code`), а не к
// домену, как у premier: значит запись пула может нести СВОЙ код (`row.ref`), и регистрация
// нового аккаунта должна идти по коду ПЕРВОГО (владельческого) аккаунта. Поэтому порядок
// как у premier: собственный `ref` записи > дефолт владельца.
function refUrl() {
    const row = poolRow();
    const own = row && /^[a-z0-9][a-z0-9_-]{2,31}$/i.test(String(row.ref || '')) ? String(row.ref) : null;
    if (own) return `${PANEL_ORIGIN}/?ref=${encodeURIComponent(own)}`;
    try { return require('../routing/lib/ref-codes.js').url('malibu'); } catch { return null; }
}

function isFreshProfile() {
    return !fs.existsSync(path.join(profileDir, 'Default', 'Preferences'));
}

// Снимок входа (share-код друга или seed GitHub) — storageState в sessions/<label>.json.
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

// Признак «в кабинете»: в localStorage лежит ключ `malibu.mp.key` (mp_…) или валидный JWT
// кабинета. Куку не читаем — у Malibu сессия живёт в localStorage (Vercel-витрина).
async function readPanelKey(page) {
    return page.evaluate((keyName) => {
        try { return localStorage.getItem(keyName) || ''; } catch { return ''; }
    }, KEY_LS).catch(() => '');
}

async function isSignedIn(page) {
    const key = await readPanelKey(page);
    if (/^mp_[A-Za-z0-9_-]{20,}$/.test(key)) return true;
    // После handoff-обмена ключ кладут чуть позже, чем уходит navigation: даём странице
    // один короткий шанс дочитать состояние, если оно уже загружено.
    return page.url().startsWith(`${PANEL_ORIGIN}/console`) && !(await page.$('input[type=password]').catch(() => null))
        && !!(await page.evaluate(() => { try { return !!localStorage.getItem('malibu.mp.key'); } catch { return false; } }).catch(() => false));
}

// Нормализация рефки: сайт держит код в localStorage `malibu.referral.attribution`
// ({code, firstClickAt, landingPath, attributed}) либо в cookie `malibu_ref` (`code|iso`).
async function readRefAttribution(page) {
    return page.evaluate((refKey) => {
        try {
            const raw = localStorage.getItem(refKey);
            if (raw) {
                const j = JSON.parse(raw);
                if (j && j.code) return { code: String(j.code), firstClickAt: String(j.firstClickAt || '') };
            }
        } catch {}
        try {
            const m = document.cookie.match(/(?:^|;\s*)malibu_ref=([^;]+)/);
            if (m) {
                const v = decodeURIComponent(m[1]);
                const [code, firstClickAt] = v.split('|');
                if (code) return { code, firstClickAt: firstClickAt || '' };
            }
        } catch {}
        return null;
    }, REF_LS).catch(() => null);
}

async function waitForRefAttribution(page, wantCode, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    let seen = null;
    while (Date.now() < deadline) {
        seen = await readRefAttribution(page);
        if (seen && (!wantCode || seen.code === wantCode)) return seen;
        await page.waitForTimeout(400);
    }
    return seen;
}

// Открываем настоящую рефку и ждём, пока код осядет в хранилище ПЕРЕД входом:
// exchange приписывает реф только из локального состояния страницы.
async function openRegisterViaRef(page) {
    const link = refUrl();
    if (!link) { log('⚠ реф-ссылка Malibu не задана — регистрация без реферальной привязки'); return null; }
    const wantCode = (() => { try { return new URL(link).searchParams.get('ref') || ''; } catch { return ''; } })();
    await page.goto(link, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1200);
    const ref = await waitForRefAttribution(page, wantCode);
    if (ref && (!wantCode || ref.code === wantCode)) {
        log(`🤝 реф-код сохранён в профиль: ${ref.code}${ref.firstClickAt ? ` (first click ${ref.firstClickAt})` : ''}`);
        return ref;
    }
    // Некоторые SPA пишут cookie только после повторного визита по той же ссылке.
    await page.goto(link, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1200);
    const again = await waitForRefAttribution(page, wantCode);
    if (again && (!wantCode || again.code === wantCode)) { log(`🤝 реф-код сохранён (2-я попытка): ${again.code}`); return again; }
    log('⚠ реф-код не осел — регистрация может пойти без привязки (проверь cookie malibu_ref)');
    return again || null;
}

// Кнопка входа GitHub в консоли. ⚠️ Живой замер 11.12.2026: состояние входа ставит САМА
// кнопка `button[data-github-signin]` — она пишет `malibu.signin.state` (uuid) в
// sessionStorage и уходит на `api.malibu.tech/auth/github/start?return_to=…?signin=<uuid>`.
// Поэтому руками ничего в sessionStorage не кладём: поддельный `signin` коллбэк отвергает
// («This sign-in was not started in this tab»). Открывающая кнопка — «Sign in (GitHub or
// Wallet)», она раскрывает панель, где и лежит `data-github-signin`.
async function clickGithubSignIn(page) {
    // 1) Раскрыть панель входа, если она ещё закрыта (кнопка-открывашка видна всегда).
    const opener = page.locator('button', { hasText: /Sign in \(GitHub or Wallet\)|Sign in to mint key/i }).first();
    if (await opener.isVisible().catch(() => false)) {
        await opener.click({ timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(500);
    }
    // 2) Настоящая кнопка GitHub-входа.
    const gh = page.locator('button[data-github-signin]').first();
    if (await gh.isVisible().catch(() => false)) {
        await gh.click({ timeout: 8000, noWaitAfter: true }).catch(() => {});
        return true;
    }
    // 3) Фолбэк: текстовый вариант на другой раскладке консоли.
    const alt = page.locator('button', { hasText: /Sign in with GitHub/i }).first();
    if (await alt.isVisible().catch(() => false)) {
        await alt.click({ timeout: 8000, noWaitAfter: true }).catch(() => {});
        return true;
    }
    return false;
}

// Обслуживаем GitHub-скрин логином/паролем/2FA общим gh-login.js, пока не уйдём
// обратно на Malibu. Возвращает {ok, code} где code — причина остановки, если есть.
async function serviceGithubLogin(context, account, completionUrl) {
    const ghLogin = require('../routing/lib/gh-login.js');
    const totpState = { usedCodes: new Set(), submissions: 0, maxSubmissions: 3 };
    let passwordAttempted = false, totpAttempts = 0, consentAttempted = false;
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
        const ghPage = context.pages().find(p => {
            if (p.isClosed()) return false;
            try { return new URL(p.url()).origin === 'https://github.com'; } catch { return false; }
        });
        if (!ghPage) {
            // Ушли с GitHub: считаем вход завершённым (докажет возврат на Malibu + ключ).
            if (context.pages().some(p => !p.isClosed() && completionUrl(p.url()))) return { ok: true };
            await new Promise(r => setTimeout(r, 800));
            continue;
        }
        const url = new URL(ghPage.url());
        if (url.pathname === '/login/oauth/authorize') {
            const consent = ghPage.locator('button[name="authorize"][value="1"]');
            if (!consentAttempted && await consent.isVisible().catch(() => false)) {
                await ghLogin.guardedGithubClick(consent, ghPage).catch(() => {});
                consentAttempted = true;
            }
        } else {
            const kind = ghLogin.githubChallengePending(ghPage.url())
                ? (account.totpSecret ? 'totp' : 'totp_missing')
                : (account.password ? 'password' : null);
            if (kind === 'totp_missing') return { ok: false, code: 'github_totp_missing' };
            if (kind === 'password' || kind === 'totp') {
                if (kind === 'password') passwordAttempted = true; else totpAttempts++;
                const result = await ghLogin.fillGithubLogin(ghPage, account, {
                    log,
                    totpState,
                    allowTotpOnly: !!account.totpSecret,
                    completionUrl,
                    sessionProbe: async () => !!completionUrl(ghPage.url()),
                }).catch(e => ({ ok: false, wall: 'error', why: e.message }));
                if (result.wall === 'totp_exhausted') return { ok: false, code: 'github_totp_exhausted' };
                if (!result.ok) return { ok: false, code: `github_${result.wall || 'login_required'}`, why: result.why };
            } else if (!passwordAttempted && !totpAttempts) {
                passwordAttempted = true;
                log('GitHub: сохранённой сессии нет — пароль/2FA в записи отсутствуют, войди руками в окне');
                return { ok: false, code: 'github_login_requires_user' };
            }
        }
        await new Promise(r => setTimeout(r, 1000));
    }
    return { ok: false, code: 'github_timeout' };
}

// Перехват ответа exchange: там приходит `{api_key}` — самый короткий путь к ключу.
// Ставим до всякой навигации, чтобы не пропустить ответ.
// 🪤 Путь — `/api/mp/auth/handoff/exchange` (БЕЗ `v1`), проверено 11.12.2026:
// `/api/mp/v1/auth/handoff/exchange` → 404 not_found, а путь без `v1` на богус-токен
// отвечает `400 invalid_handoff` — то есть ручка живая именно там.
async function watchHandoffExchange(context) {
    const captured = { apiKey: '', refCode: null, error: null };
    await context.route('**/api/mp/auth/handoff/exchange', async (route) => {
        try {
            const response = await route.fetch({ maxRetries: 0 });
            const body = await response.text();
            try {
                const json = JSON.parse(body);
                if (json && typeof json.api_key === 'string' && /^mp_/.test(json.api_key)) captured.apiKey = json.api_key;
                if (json && json.error) captured.error = String(json.error.message || json.error.code || 'exchange error');
            } catch {}
            await route.fulfill({ response, body });
        } catch (e) {
            captured.error = e.message;
            await route.abort().catch(() => {});
        }
    });
    return captured;
}

// Второй путь к ключу: после закрытия handoff страница кладёт `malibu.mp.key` в
// localStorage. Даже если ответ перехватить не успели — ключ уже на диске профиля.
async function waitForGrantedKey(page, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const key = await readPanelKey(page);
        if (/^mp_[A-Za-z0-9_-]{20,}$/.test(key)) return key;
        if (page.isClosed()) break;
        await page.waitForTimeout(500);
    }
    return '';
}

// Пишем ключ в точную запись пула через сам хаб: тот же путь, что кнопка 🔑 (mbSetKey).
// Прямая запись файла могла бы гоняться с работающим тулбаром — ходим через API.
async function saveKeyToPool(key, hubOrigin = process.env.NEWAPI_HUB_ORIGIN || 'http://127.0.0.1:8200') {
    const id = label.replace(/^acct_/, '');
    try {
        const res = await fetch(`${hubOrigin}/__switch/api/mb/key`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: hubOrigin },
            body: JSON.stringify({ id, api_key: key }),
        });
        if (!res.ok) return { ok: false, error: `hub HTTP ${res.status}` };
        // Готового чтения нет — читаем пул с диска и сверяем значение.
        const row = poolRow();
        return row && row.api_key === key ? { ok: true, id } : { ok: false, error: 'readback mismatch' };
    } catch (e) { return { ok: false, error: e.message }; }
}

async function main() {
    if (!label.startsWith('acct_')) { log('❌ label должен быть вида acct_<id>, получено:', label); process.exit(1); }
    fs.mkdirSync(profileDir, { recursive: true });

    let mode = modeArg;
    if (mode !== 'register' && mode !== 'console' && mode !== 'provision') {
        mode = isFreshProfile() ? 'register' : 'console';
    }
    const account = githubAccount();

    const context = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        channel: 'chrome',
        viewport: null,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
            '--window-size=600,1000', '--window-position=60,40',
            // Turnstile/Cloudflare: без флага виджет рисуется пустой рамкой (замер 22.11
            // на xingchi, тот же Vercel+Cloudflare контур). У Malibu свой логин GitHub,
            // но консоль тоже за CF — флаг безвреден и нужен для ручного прохода.
            '--disable-blink-features=AutomationControlled',
        ],
    });

    const page = context.pages()[0] || await context.newPage();
    // Перехват exchange — ДО первой навигации: ответ может прийти раньше, чем мы найдём
    // вкладку коллбэка.
    const captured = await watchHandoffExchange(context);

    try {
        const imported = loadImportedSession();
        const existingKey = await (async () => {
            // Профиль уже может быть залогинен раз: не сбрасываем вход ради рефки.
            await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(1200);
            return readPanelKey(page);
        })();
        if (imported && !existingKey) {
            const applied = await applyImportedSession(context, imported);
            if (applied) log('Выбранная сессия заселена в профиль (GitHub/кабинет).');
        }

        if (mode === 'provision') {
            // Авторег: рефка → вход → ключ → запись пула.
            if (/^mp_/.test(existingKey)) {
                // У аккаунта уже есть ключ в профиле — ключ не выдаём второй раз, но
                // и не теряем: пишем его в запись, если поле пустое.
                const row = poolRow();
                if (row && !/^mp_/.test(String(row.api_key || ''))) {
                    const saved = await saveKeyToPool(existingKey);
                    log(saved.ok ? `Ключ из профиля записан в пул: ***${existingKey.slice(-6)}` : `⚠ ключ не записан: ${saved.error}`);
                }
            } else {
                const ref = await openRegisterViaRef(page);
                const signed = await clickGithubSignIn(page);
                if (!signed) log('⚠ кнопку GitHub-входа в консоли не нашёл — открой вкладку «Sign in to mint key» сам');
                else if (account) {
                    const res = await serviceGithubLogin(context, account,
                        u => u.startsWith(API_ORIGIN) || u.startsWith(PANEL_ORIGIN));
                    if (!res.ok) log(`GitHub-вход остановлен: ${res.code}${res.why ? ` — ${res.why}` : ''}`);
                } else {
                    log('⚠ у записи нет GitHub-привязки (ghId) — вход руками в окне');
                }
                const key = captured.apiKey || await waitForGrantedKey(page);
                if (key) {
                    const saved = await saveKeyToPool(key);
                    log(saved.ok
                        ? `✅ ключ ${key.slice(0, 6)}… записан в запись пула${ref ? ` (реф ${ref.code})` : ''}`
                        : `⚠ ключ получен, но не записан: ${saved.error}`);
                    try {
                        const s = require('../routing/lib/durable-write');
                        s.writeJsonSync(path.join(__dirname, 'sessions', label + '.json'), await context.storageState());
                    } catch {}
                } else {
                    log('⚠ ключ не получен — проверь exchange (ref кредит мог не приписаться)');
                }
            }
            // В provision-режиме браузер закрываем, если владелец не попросил оставить.
            if (process.env.MALIBU_KEEP_OPEN !== '1') { await context.close().catch(() => {}); return; }
        }

        // Обычный (не provision) режим: открыть кабинет и держать окно.
        const url = (mode === 'register' && !/^mp_/.test(existingKey))
            ? (refUrl() || CONSOLE_URL)
            : KEYS_URL;
        await page.goto(url, { waitUntil: 'domcontentloaded' }).catch((e) => log('goto:', e.message));
        await page.bringToFront().catch(() => {});
        try { raiseBrowserWindow(); } catch {}
        await page.waitForTimeout(2500);

        if (mode === 'register' && !/^mp_/.test(existingKey)) {
            const signed = await clickGithubSignIn(page);
            log(signed
                ? 'окно консоли открыто, вход GitHub запущен — если 2FA спрашивают вручную, дожми в окне'
                : 'окно консоли открыто — нажми «Sign in with GitHub» вручную; профиль сохранится сам');
        } else {
            log(/^mp_/.test(existingKey) ? '✅ профиль уже с ключом — открыл консоль' : '⚠ похоже на форму входа — войди вручную, профиль сохранится');
        }
        log(`окно открыто: ${url} (профиль ${label}, режим ${mode})`);
        await new Promise(resolve => context.once('close', resolve));
        process.exit(0);
    } catch (e) {
        log('❌', (e && e.stack) || e);
        await context.close().catch(() => {});
        process.exitCode = 1;
    }
}

module.exports = { readPanelKey, readRefAttribution, saveKeyToPool };

if (require.main === module) main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
