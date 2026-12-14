'use strict';
// openmo/open-session.js
//
// Открывает кабинет OpenMo (openmo.dev) в видимом Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ
// аккаунта. Контракт вызова задан хендлером `handleOpmSessionOpen` в
// `routing/transparent-proxy.js`:
//
//   node openmo/open-session.js <label> [register|console|auto|provision]
//     label = acct_<id записи в пуле>; профиль → openmo/profiles/<label>/
//     register  — аккаунта ещё нет: открываем /register и ждём вход;
//     console   — ключ уже есть: открываем /keys;
//     auto      — register при чистом профиле, иначе console;
//     provision — автовход: GitHub (пароль+TOTP из менеджера) → создание ключа
//                 через панель → запись ключа в пул. Браузер закрывается после
//                 успеха, если OPENMO_KEEP_OPEN=1 не выставлен.
//
// 🔴 ПОЧЕМУ ЭТО НЕ КЛОН newapi-onboarding. OpenMo — движок **sub2api** (Go + Vue),
// не New API: конверт `{code,message,data}`, панель `/api/v1/*`, сессия в localStorage.
// Замеры 14.12.2026 (`GET /api/v1/settings/public`, бандл панели, ключ владельца):
//
//   • `oauth_only_registration: true` — регистрация ТОЛЬКО через OAuth, формы пароля нет.
//   • `github_oauth_enabled: true`: `GET /api/v1/auth/oauth/github/start` → 302 на
//     `github.com/login/oauth/authorize` (client_id `Ov23lilU6avZHdHuORBI`,
//     scope `read:user user:email`), возврат на
//     `/api/v1/auth/oauth/github/callback` → панель `/auth/oauth/callback`.
//   • `force_email_on_third_party_signup: false` — почту после GitHub не спрашивают,
//     аккаунт создаётся сразу. `trial_credit_signup_amount: 2`, триал в группах
//     DeepSeek.
//   • КАПЧИ НЕТ: `turnstile_enabled/tencent_captcha_enabled/aliyun_captcha_enabled`
//     все `false`. Поэтому здесь нет ни Turnstile-ожидания, ни флага
//     `--disable-blink-features=AutomationControlled` ради челленджа.
//   • Сессия — localStorage `auth_token`/`refresh_token`/`token_expires_at`/`auth_user`.
//     На проводе заголовок `Authorization: Bearer <auth_token>`.
//   • Ключ создаётся ПАНЕЛЬЮ, а не New-API-шной ручкой: `POST /api/v1/keys {name}`
//     → ответ содержит ПОЛНЫЙ `key` (`sk-…`). Список — `GET /api/v1/keys`.
//   • Группа ключа важна: без неё инференс может ответить «модель недоступна»
//     (класс Xingchi 14.12). Берём группу из `GET /api/v1/groups/available`,
//     предпочитая ту, что называет DeepSeek.
//
// Чего здесь НЕТ намеренно: обхода капчи/device-gate. Отсутствие пароля/2FA в записи,
// чужой GitHub — это остановка с названной причиной, а не повод придумывать обход.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');

const PANEL_ORIGIN = 'https://openmo.dev';
const API_ORIGIN = 'https://openmo.dev';          // панель и API на ОДНОМ хосте
const CONSOLE_URL = `${PANEL_ORIGIN}/keys`;
const PROFILES_DIR = path.join(__dirname, 'profiles');
const POOL_FILE = path.join(__dirname, '..', 'routing', 'openmo-sessions.json');
const GH_ACCOUNTS = path.join(__dirname, '..', 'routing', 'github-accounts.json');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto'); // register | console | auto | provision
const profileDir = path.join(PROFILES_DIR, label);
const TOKEN_LS = 'auth_token';                     // ключ сессии панели в localStorage
const KEY_NAME = process.env.OPENMO_KEY_NAME || '1'; // как у владельца: простые числовые имена

function log(...a) { console.log('[openmo/open-session]', ...a); }

function readJsonSafe(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return fallback; }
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

// Реф-ссылка. Формат площадки — `/register?aff=КОД` (замер: `aff_code` садится
// печенькой `email_oauth_affiliate`). Свой код записи главнее дефолта владельца.
function refUrl() {
    const row = poolRow();
    const own = row && /^[a-z0-9][a-z0-9_-]{2,31}$/i.test(String(row.ref || '')) ? String(row.ref) : null;
    if (own) return `${PANEL_ORIGIN}/register?aff=${encodeURIComponent(own)}`;
    try {
        const codes = require('../routing/lib/ref-codes.js');
        const url = codes.url('openmo');
        return url || null;
    } catch { return null; }
}

function isFreshProfile() {
    return !fs.existsSync(path.join(profileDir, 'Default', 'Preferences'));
}

// Снимок входа (seed GitHub) — storageState в sessions/<label>.json.
function loadImportedSession() {
    try {
        const p = path.join(__dirname, 'sessions', label + '.json');
        if (!fs.existsSync(p)) return null;
        const ss = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!ss || typeof ss !== 'object') return null;
        return {
            seed: ss.seed === 'github' ? 'github' : null,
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

// Признак входа: `auth_token` в localStorage (sub2api). Именно токен, а не кука:
// refresh Cookie у площадки нет, 401 она отдаёт на запрос без заголовка.
async function readPanelToken(page) {
    return page.evaluate((keyName) => {
        try { return localStorage.getItem(keyName) || ''; } catch { return ''; }
    }, TOKEN_LS).catch(() => '');
}

async function isSignedIn(page) {
    const token = await readPanelToken(page);
    if (/^[A-Za-z0-9._-]{20,}$/.test(token)) return true;
    return page.url().startsWith(`${PANEL_ORIGIN}/dashboard`)
        || page.url().startsWith(`${PANEL_ORIGIN}/keys`)
        || page.url().startsWith(`${PANEL_ORIGIN}/console`);
}

// Кнопка GitHub на странице входа. На витрине это `button` с текстом «GitHub»;
// точный селектор не гарантирован между версиями панели, поэтому идём по тексту и
// по признаку «кнопка входа по провайдеру».
async function clickGithubSignIn(page) {
    const candidates = [
        page.locator('button', { hasText: /Continue with GitHub|Sign in with GitHub|GitHub/i }).first(),
        page.locator('a', { hasText: /GitHub/i }).first(),
        page.locator('[data-provider="github"]').first(),
    ];
    for (const c of candidates) {
        if (await c.isVisible().catch(() => false)) {
            await c.click({ timeout: 8000, noWaitAfter: true }).catch(() => {});
            return true;
        }
    }
    return false;
}

// Обслуживаем GitHub-скрин логином/паролем/2FA общим gh-login.js, пока не уйдём
// обратно на OpenMo. Возвращает {ok, code} где code — причина остановки, если есть.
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

// Вызовы панели sub2api ИЗ КОНТЕКСТА СТРАНИЦЫ: там уже лежит `auth_token`, и запрос
// уходит с нужным origin/куками. Конверт `{code,message,data}`, `code !== 0` — ошибка.
async function panelCall(page, method, apiPath, body) {
    return page.evaluate(async ({ method, apiPath, body }) => {
        let token = '';
        try { token = localStorage.getItem('auth_token') || ''; } catch {}
        if (!token) return { ok: false, error: 'no auth_token in localStorage' };
        const res = await fetch(apiPath, {
            method,
            headers: {
                'Authorization': 'Bearer ' + token,
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                'Accept': 'application/json',
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        let data = null;
        try { data = await res.json(); } catch {}
        return { ok: res.ok, status: res.status, data };
    }, { method, apiPath, body });
}

// Группа для ключа. Без неё инференс может отказать «модель недоступна» (класс
// Xingchi 14.12.2026). Предпочитаем группу, в имени которой есть DeepSeek.
async function pickGroupId(page) {
    const r = await panelCall(page, 'GET', '/api/v1/groups/available');
    if (!r.ok || !r.data) return { groupId: null, names: [] };
    const list = r.data.data || r.data.items || r.data || [];
    const arr = Array.isArray(list) ? list : [];
    const names = arr.map(g => `${g.id}:${g.name || ''}`);
    const deepseek = arr.find(g => /deepseek/i.test(String(g.name || '')) || /deepseek/i.test(JSON.stringify(g)));
    const chosen = deepseek || arr[0] || null;
    return { groupId: chosen ? chosen.id : null, names };
}

// Ключа ещё нет → создаём панелью. Сначала ищем уже существующий с нашим именем:
// повторный provision не должен плодить дубли (класс ensurePanelKey у FreeGG).
async function ensurePanelKey(page) {
    const list = await panelCall(page, 'GET', '/api/v1/keys?page=1&page_size=100');
    if (list.ok && list.data) {
        const arr = list.data.data || list.data.items || [];
        const existing = (Array.isArray(arr) ? arr : []).find(k => k && k.name === KEY_NAME);
        if (existing) {
            // Список отдаёт полный `key` (dto.APIKey.Key без маски), но проверяем:
            // маска не должна уйти в пул вместо ключа.
            if (typeof existing.key === 'string' && /^sk-[A-Za-z0-9]{16,}$/.test(existing.key)) {
                log(`ключ «${KEY_NAME}» уже есть — переиспользую (id ${existing.id})`);
                return { key: existing.key, reused: true };
            }
        }
    }
    const { groupId, names } = await pickGroupId(page);
    if (names.length) log(`группы аккаунта: ${names.join(', ')}`);
    const payload = { name: KEY_NAME };
    if (groupId != null) payload.group_id = groupId;
    const created = await panelCall(page, 'POST', '/api/v1/keys', payload);
    if (!created.ok) {
        return { key: '', error: `create key HTTP ${created.status}: ${JSON.stringify(created.data || {}).slice(0, 200)}` };
    }
    const key = created.data && created.data.data && created.data.data.key;
    if (typeof key !== 'string' || !/^sk-[A-Za-z0-9]{16,}$/.test(key)) {
        return { key: '', error: `в ответе создания ключа нет поля key: ${JSON.stringify(created.data || {}).slice(0, 200)}` };
    }
    return { key, reused: false, groupId };
}

// Пишем ключ в точную запись пула через сам хаб: тот же путь, что кнопка 🔑 (opmSetKey).
async function saveKeyToPool(key, hubOrigin = process.env.NEWAPI_HUB_ORIGIN || 'http://127.0.0.1:8200') {
    const id = label.replace(/^acct_/, '');
    try {
        const res = await fetch(`${hubOrigin}/__switch/api/opm/key`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: hubOrigin },
            body: JSON.stringify({ id, api_key: key }),
        });
        if (!res.ok) return { ok: false, error: `hub HTTP ${res.status}` };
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
        args: ['--window-size=600,1000', '--window-position=60,40'],
    });

    const page = context.pages()[0] || await context.newPage();

    try {
        const imported = loadImportedSession();
        const existingToken = await (async () => {
            await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(1200);
            return readPanelToken(page);
        })();
        if (imported && !existingToken) {
            const applied = await applyImportedSession(context, imported);
            if (applied) log('Выбранная сессия заселена в профиль (GitHub/кабинет).');
        }

        if (mode === 'provision') {
            if (!/^[A-Za-z0-9._-]{20,}$/.test(existingToken)) {
                const link = refUrl();
                if (link) {
                    await page.goto(link, { waitUntil: 'domcontentloaded' }).catch(() => {});
                    await page.waitForTimeout(1500);
                    log(`открыл реф-ссылку: ${link}`);
                }
                const loginUrl = `${PANEL_ORIGIN}/login`;
                if (!page.url().startsWith(`${PANEL_ORIGIN}/login`)) {
                    await page.goto(loginUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
                }
                await page.waitForTimeout(1500);
                const clicked = await clickGithubSignIn(page);
                if (!clicked) {
                    log('⚠ кнопку GitHub-входа не нашёл — открой страницу входа в окне и нажми её сам');
                } else if (account) {
                    const res = await serviceGithubLogin(context, account,
                        u => u.startsWith(API_ORIGIN) || u.startsWith(PANEL_ORIGIN));
                    if (!res.ok) log(`GitHub-вход остановлен: ${res.code}${res.why ? ` — ${res.why}` : ''}`);
                } else {
                    log('⚠ у записи нет GitHub-привязки (ghId) — вход руками в окне');
                }
            }

            // Ждём токен: после коллбэка SPA кладёт его в localStorage и уходит на /dashboard.
            const deadline = Date.now() + 30000;
            let token = '';
            while (Date.now() < deadline) {
                token = await readPanelToken(page).catch(() => '');
                if (/^[A-Za-z0-9._-]{20,}$/.test(token)) break;
                await page.waitForTimeout(700);
            }
            if (!/^[A-Za-z0-9._-]{20,}$/.test(token)) {
                log('⚠ вход не завершён — токена панели нет. Дожми вход в окне и повтори.');
            } else {
                const made = await ensurePanelKey(page);
                if (!made.key) {
                    log(`⚠ ключ не создан: ${made.error}`);
                } else {
                    const saved = await saveKeyToPool(made.key);
                    log(saved.ok
                        ? `✅ ключ ${made.key.slice(0, 6)}… ${made.reused ? 'переиспользован' : 'создан'} и записан в пул`
                        : `⚠ ключ получен, но не записан: ${saved.error}`);
                    try {
                        const s = require('../routing/lib/durable-write');
                        s.writeJsonSync(path.join(__dirname, 'sessions', label + '.json'), await context.storageState());
                    } catch {}
                }
            }
            if (process.env.OPENMO_KEEP_OPEN !== '1') { await context.close().catch(() => {}); return; }
        }

        // Обычный (не provision) режим: открыть кабинет и держать окно.
        await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' }).catch((e) => log('goto:', e.message));
        await page.bringToFront().catch(() => {});
        try { raiseBrowserWindow(); } catch {}
        await page.waitForTimeout(2500);

        if (mode === 'register' && !/^[A-Za-z0-9._-]{20,}$/.test(existingToken)) {
            const signed = await clickGithubSignIn(page);
            log(signed
                ? 'окно входа открыто, вход GitHub запущен — если 2FA спрашивают вручную, дожми в окне'
                : 'окно открыто — нажми «Continue with GitHub» вручную; профиль сохранится сам');
        } else {
            log(/^[A-Za-z0-9._-]{20,}$/.test(existingToken) ? '✅ профиль уже вошёл — открыл ключи' : '⚠ похоже на форму входа — войди вручную, профиль сохранится');
        }
        log(`окно открыто: ${CONSOLE_URL} (профиль ${label}, режим ${mode})`);
        await new Promise(resolve => context.once('close', resolve));
        process.exit(0);
    } catch (e) {
        log('❌', (e && e.stack) || e);
        await context.close().catch(() => {});
        process.exitCode = 1;
    }
}

module.exports = { readPanelToken, ensurePanelKey, saveKeyToPool };

if (require.main === module) main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
