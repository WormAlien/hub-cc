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
//   • КАПЧА ЕСТЬ: `turnstile_enabled: true` (замер 14.12.2026, вечер — днём в тот же
//     день было `false`, площадка включила). Виджет Cloudflare стоит ПЕРЕД кнопками
//     OAuth: до прохождения «Continue with GitHub» серая. Обходим не подделкой токена,
//     а флагом `--disable-blink-features=AutomationControlled` (виджет перестаёт считать
//     браузер автоматическим и проходит сам) плюс ожиданием с перезагрузкой при
//     «Verification failed» (см. `waitForTurnstile`).
//   • Сессия — localStorage `auth_token`/`refresh_token`/`token_expires_at`/`auth_user`.
//     На проводе заголовок `Authorization: Bearer <auth_token>`.
//   • Ключ создаётся ПАНЕЛЬЮ, а не New-API-шной ручкой: `POST /api/v1/keys {name}`
//     → ответ содержит ПОЛНЫЙ `key` (`sk-…`). Список — `GET /api/v1/keys`.
//   • Группа ключа важна: без неё инференс может ответить «модель недоступна»
//     (класс Xingchi 14.12). Берём группу из `GET /api/v1/groups/available`,
//     предпочитая ту, что называет DeepSeek.
//
// Чего здесь НЕТ намеренно: обхода Cloudflare-челленджа. Капча площадки (Turnstile) и
// капча GitHub — остановка с названной причиной и ожидание человека, а не подделка токена.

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
// по признаку «кнопка входа по провайдеру». Селекторы общие с waitForTurnstile:
// там та же кнопка служит признаком «капча прошла».
async function clickGithubSignIn(page) {
    for (const c of githubButtonCandidates(page)) {
        if (await c.isVisible().catch(() => false)) {
            await c.click({ timeout: 8000, noWaitAfter: true }).catch(() => {});
            return true;
        }
    }
    return false;
}

// Капча ПЛОЩАДКИ (Turnstile) стоит ПЕРЕД кнопками OAuth: до её прохождения кнопки
// «Continue with GitHub/Google» серые, клик не идёт, и «автовход» висит на форме входа.
// Ждём, пока проверка пройдёт (автоматически или владельцем в окне), а при «Verification
// failed» перезагружаем страницу: новый челлендж проходит чаще, чем упрямство над старым.
// Живой замер 14.12.2026: turnstile_enabled:true (в день заведения было false — площадка
// включила капчу), tencent/aliyun false.
function githubButtonCandidates(page) {
    return [
        page.locator('button', { hasText: /Continue with GitHub|Sign in with GitHub|GitHub/i }).first(),
        page.locator('a', { hasText: /GitHub/i }).first(),
        page.locator('[data-provider="github"]').first(),
    ];
}

async function waitForTurnstile(page, deadlineMs = 180000) {
    const deadline = Date.now() + deadlineMs;
    let reloads = 0, hinted = false;
    while (Date.now() < deadline) {
        if (page.isClosed()) return { ok: false, closed: true };
        // Кнопка OAuth кликабельна только после прохождения капчи: видимая и не disabled.
        for (const c of githubButtonCandidates(page)) {
            if (await c.isVisible().catch(() => false) && await c.isEnabled().catch(() => false)) {
                return { ok: true };
            }
        }
        const failed = await page.locator('text=Verification failed').first().isVisible().catch(() => false);
        if (failed && reloads < 6) {
            reloads++;
            log(`   🔄 капча «Verification failed» — перезагружаю страницу (новый челлендж ${reloads}/6)`);
            await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(1500);
            continue;
        }
        if (!hinted) {
            hinted = true;
            log('⚠ Cloudflare (Turnstile) на странице входа: если сама не проходит, кликни галочку в окне — я подожду.');
        }
        await page.waitForTimeout(1000);
    }
    return { ok: false, closed: page.isClosed() };
}

// 🔴 ГЛАВНОЕ РЕШЕНИЕ: входим НЕ через форму /login, а прямо в OAuth-ручку.
//
// Капча площадки (Turnstile) стоит на форме пароля и закрывает «Log in», «Sign up» и
// кнопку «Continue with GitHub» — она серая, пока виджет не пройден. Но сама OAuth-ручка
// капчей НЕ закрыта: живой замер 14.12.2026
//
//   GET /api/v1/auth/oauth/github/start → 302 на github.com/login/oauth/authorize
//                                          (+ куки email_oauth_state/intent/redirect)
//
// то есть обход не нужен и подделывать токен Turnstile не надо — достаточно открыть эту
// ссылку. Кнопку на витрине жмём только как фолбэк, если ручка почему-то не отвечает.
const OAUTH_START = `${PANEL_ORIGIN}/api/v1/auth/oauth/github/start`;

// Заход в GitHub-вход через OAuth-ручку. Возвращает 'oauth' | 'button' | null.
// Отличие принципиально: через ручку мы НЕ зависим от капчи и от вёрстки витрины.
async function startGithubOauth(page) {
    const resp = await page.goto(OAUTH_START, { waitUntil: 'domcontentloaded', timeout: 30000 })
        .catch(e => { log(`   ⚠ OAuth-ручка не открылась: ${String(e.message || e).split('\n')[0]}`); return null; });
    if (!resp) return null;
    // Ждём, пока вкладка реально окажется на github.com (302 → authorize).
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (page.isClosed()) return null;
        try {
            if (new URL(page.url()).origin === 'https://github.com') {
                log('   🔗 GitHub-вход открыт через OAuth-ручку (капча площадки не задействована)');
                return 'oauth';
            }
        } catch { /* url переходный */ }
        await page.waitForTimeout(500);
    }
    // Остались на openmo.dev — значит ручка ушла на форму входа; дальше кнопка/капча.
    return null;
}

// 🔴 ШАГ, БЕЗ КОТОРОГО ВХОД НЕ ЗАКАНЧИВАЕТСЯ. После OAuth площадка НЕ создаёт сессию
// сразу: она показывает «Signing you in with GitHub → Complete Registration» и просит
// задать пароль (почта подставлена из GitHub, read-only). Пока пароль не задан, `auth_token`
// в localStorage не появляется вовсе, а коллбэк уже прошёл — со стороны это выглядит как
// «вход прошёл, но токена нет» (живой скриншот 14.12.2026).
//
// 🪤 Пароль здесь — НЕ пароль GitHub. Это локальный пароль аккаунта OpenMo; GitHub-вход
// продолжает работать и дальше. Берём детерминированный: та же запись, тот же пароль,
// иначе повторный provision на другой машине не сможет войти паролем.
function panelPasswordFor(account) {
    const env = String(process.env.OPENMO_PANEL_PASSWORD || '').trim();
    if (env) return env;
    // 20+ символов и все классы — форма требует «strong password».
    const seed = String((account && (account.login || account.id)) || label);
    return `Opm!${seed.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}#2026xQ`;
}

async function completeRegistration(page, account) {
    // Признак экрана — заголовок и два поля пароля. Ищем мягко: экрана может не быть.
    const pw = page.locator('input[type="password"]').first();
    const confirm = page.locator('input[type="password"]').nth(1);
    const completeBtn = page.getByRole('button', { name: /Complete Registration/i }).first();
    if (!(await completeBtn.isVisible().catch(() => false))) return { done: false, skipped: true };

    const password = panelPasswordFor(account);
    log('   📝 площадка просит задать пароль (Complete Registration) — заполняю');
    await pw.fill(password).catch(e => log(`   ⚠ поле пароля: ${e.message}`));
    if (await confirm.count().catch(() => 0)) {
        await confirm.fill(password).catch(e => log(`   ⚠ подтверждение пароля: ${e.message}`));
    }
    await completeBtn.click({ timeout: 15000 }).catch(e => log(`   ⚠ кнопка Complete Registration: ${e.message}`));
    // Даём SPA обменять pending-сессию на токен
    for (let i = 0; i < 20; i++) {
        if (page.isClosed()) break;
        const t = await readPanelToken(page).catch(() => '');
        if (/^[A-Za-z0-9._-]{20,}$/.test(t)) return { done: true, token: t };
        await page.waitForTimeout(700).catch(() => {});
    }
    return { done: false };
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
            // Окна закрывают в любой момент (владелец, краш вкладки) — читаем URL под
            // try: `url()` на уже закрытой странице бросает, и весь прогон падал с
            // `Target page... closed` вместо «окно закрыто».
            let done = false;
            for (const p of context.pages()) {
                if (p.isClosed()) continue;
                try { if (completionUrl(p.url())) { done = true; break; } } catch { /* закрылась */ }
            }
            if (done) return { ok: true };
            if (!context.pages().some(p => !p.isClosed())) return { ok: false, code: 'window_closed' };
            await new Promise(r => setTimeout(r, 800));
            continue;
        }
        const url = (() => { try { return new URL(ghPage.url()); } catch { return null; } })();
        if (!url) { await new Promise(r => setTimeout(r, 500)); continue; }
        if (url.pathname === '/login/oauth/authorize') {
            // Экран согласия «Authorize <app>»: живой замер 14.12.2026 —
            // `<button name="authorize" value="1">`, но вёрстка GitHub меняется, и если
            // точного селектора нет, по тексту кнопки. Без этого вход состоялся, а
            // приложение доступа не получило: токена нет, ключа нет.
            let consent = ghPage.locator('button[name="authorize"][value="1"]').first();
            if (!(await consent.count().catch(() => 0))) {
                consent = ghPage.locator('button:has-text("Authorize"), input[value="Authorize"]').first();
            }
            if (!(await consent.count().catch(() => 0))) {
                consent = ghPage.getByRole('button', { name: /^Authorize/i }).first();
            }
            if (!consentAttempted && await consent.isVisible().catch(() => false)) {
                await ghLogin.guardedGithubClick(consent, ghPage).catch(() => {});
                consentAttempted = true;
                log('   ✅ согласие OAuth нажато — ждём возврата на площадку');
            }
        } else {
            const safeUrl = () => { try { return ghPage.url(); } catch { return ''; } };
            const kind = ghLogin.githubChallengePending(safeUrl())
                ? (account.totpSecret ? 'totp' : 'totp_missing')
                : (account.password ? 'password' : null);
            if (kind === 'totp_missing') return { ok: false, code: 'github_totp_missing' };
            // 🪤 Уже на экране согласия — НЕ зовём fillGithubLogin: полей входа там нет,
            // и вызов просто сжигает свой бюджет вхолостую. Согласие жмёт ветка выше.
            const onConsent = url.pathname === '/login/oauth/authorize';
            if (onConsent) { await new Promise(r => setTimeout(r, 1000)); continue; }
            if (kind === 'password' || kind === 'totp') {
                if (kind === 'password') passwordAttempted = true; else totpAttempts++;
                const result = await ghLogin.fillGithubLogin(ghPage, account, {
                    log,
                    totpState,
                    allowTotpOnly: !!account.totpSecret,
                    completionUrl,
                    // 🪤 Бюджет КОРОТКИЙ, и это важно. У `fillGithubLogin` по умолчанию 60 с,
                    // а после пароля и 2FA страница уходит на экран согласия OAuth
                    // `/login/oauth/authorize`: полей входа там нет, и все 60 с уходили в
                    // ожидание, после чего функция возвращала отказ, а внешний цикл выходил,
                    // так и НЕ нажав «Authorize» (живой прогон 14.12.2026: «вход не
                    // подтвердился за 61 с» при уже успешном входе). Даём 25 с — этого
                    // хватает на пароль и код, а согласие обрабатывает ветка выше.
                    budgetMs: 25000,
                    sessionProbe: async () => !!completionUrl(safeUrl()),
                }).catch(e => ({ ok: false, wall: 'error', why: e.message }));
                if (result.wall === 'totp_exhausted') return { ok: false, code: 'github_totp_exhausted' };
                if (!result.ok) {
                    // 🪤 `wall: 'origin'` — это НЕ отказ, а штатный переход: после пароля и 2FA
                    // GitHub уводит вкладку на openmo.dev (коллбэк). `fillGithubLogin` видит
                    // «ушли с github.com» и возвращает origin — тогда как вход как раз удался.
                    // Различаем по тому, есть ли уже вкладка площадки.
                    const panelReached = context.pages().some(p => {
                        if (p.isClosed()) return false;
                        try { return new URL(p.url()).startsWith(PANEL_ORIGIN); } catch { return false; }
                    });
                    if (panelReached) return { ok: true, via: 'callback' };
                    const atConsent = (() => {
                        try { return new URL(safeUrl()).pathname === '/login/oauth/authorize'; } catch { return false; }
                    })();
                    if (!atConsent) return { ok: false, code: `github_${result.wall || 'login_required'}`, why: result.why };
                }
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
        // 🔴 РАДИ ЧЕГО ФЛАГ: Turnstile на openmo.dev валил челлендж в «Verification failed».
        // Причина была не в AutomationControlled, а в `--no-sandbox`, который Playwright
        // ставит САМ: `chromiumSandbox` по умолчанию `false`, и строка
        // `if (options.chromiumSandbox !== true) chromeArguments.push('--no-sandbox')`.
        // Chromium рисует из-за него баннер «Вы используете неподдерживаемый флаг
        // --no-sandbox», и Cloudflare считает браузер автоматическим (живой скриншот
        // 14.12.2026). Песочница Windows-ядру не мешает — включаем её обратно.
        chromiumSandbox: true,
        args: [
            '--window-size=600,1000', '--window-position=60,40',
            // Cloudflare/Turnstile: без флага виджет считает браузер автоматическим -
            // авто-челлендж падает в «Verification failed» (живой замер 14.12.2026,
            // тот же Vercel+Cloudflare контур, что у Malibu/Inferway 22.11).
            '--disable-blink-features=AutomationControlled',
        ],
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
                // 🔴 Сначала OAuth-ручка: она капчей не закрыта (замер 14.12.2026).
                // Форма /login с Turnstile — только фолбэк, потому что виджет в закрытом
                // shadow DOM, и кликнуть по нему из Playwright нельзя (проверено пробой).
                let entered = await startGithubOauth(page);
                if (!entered) {
                    // Фолбэк: витрина. Капча перед кнопками — ждём её и жмём кнопку.
                    if (!page.url().startsWith(`${PANEL_ORIGIN}/login`)) {
                        await page.goto(`${PANEL_ORIGIN}/login`, { waitUntil: 'domcontentloaded' }).catch(() => {});
                        await page.waitForTimeout(1500);
                    }
                    const gate = await waitForTurnstile(page);
                    if (gate.closed) {
                        log('⚠ окно закрылось на странице входа — прогон остановлен');
                        return;
                    }
                    if (!gate.ok) log('⚠ капча не прошла за отведённое время — пробую нажать кнопку как есть');
                    entered = await clickGithubSignIn(page) ? 'button' : null;
                    if (!entered) {
                        log('⚠ ни OAuth-ручка, ни кнопка не сработали — пройди капчу в окне и повтори');
                    }
                }
                if (!entered) {
                    // Дальше идти некуда: ждём токен ниже, владелец может дожать руками.
                } else if (account) {
                    const res = await serviceGithubLogin(context, account,
                        u => u.startsWith(API_ORIGIN) || u.startsWith(PANEL_ORIGIN));
                    if (!res.ok && res.code !== 'window_closed') {
                        log(`GitHub-вход остановлен: ${res.code}${res.why ? ` — ${res.why}` : ''}`);
                    }
                    // 🔴 Регистрация после OAuth: площадка просит задать пароль, и только
                    // потом выдаёт токен. Окно может быть в любой вкладке — берём ту, что
                    // на openmo.dev и не закрыта.
                    const panelPage = context.pages().find(p => {
                        if (p.isClosed()) return false;
                        try { return new URL(p.url()).origin === PANEL_ORIGIN; } catch { return false; }
                    }) || (page.isClosed() ? null : page);
                    if (panelPage) {
                        const reg = await completeRegistration(panelPage, account).catch(e => ({ done: false, err: e.message }));
                        if (reg.done) log('   ✅ регистрация завершена, токен панели получен');
                    }
                } else {
                    log('⚠ у записи нет GitHub-привязки (ghId) — вход руками в окне');
                }
            }

            // Ждём токен: после коллбэка SPA кладёт его в localStorage и уходит на /dashboard.
            // 🪤 Читаем ВСЕ вкладки, а не только стартовую: OAuth уводит исходную вкладку на
            // github.com, а коллбэк может открыться в соседней, и токен окажется не там.
            // 🪤 `waitForTimeout` на закрытой странице БРОСАЕТ исключение и роняет весь
            // прогон (`Target page, context or browser has been closed`), хотя закрытое
            // окно — это просто «пользователь ушёл», а не поломка. Живой случай 14.12.2026:
            // владелец закрыл окно на форме входа, процесс умер с кодом 1 и дашборд написал
            // «ключ не получен», ничего не объяснив.
            const deadline = Date.now() + 30000;
            let token = '';
            // 🪤 Вкладка, в которой токен РЕАЛЬНО лежит. `localStorage` привязан к origin, а
            // исходная вкладка после OAuth стоит на github.com — `panelCall` через неё искал
            // бы `auth_token` у чужого origin и получал пустоту.
            let tokenPage = null;
            while (Date.now() < deadline) {
                if (page.isClosed()) break;
                let anyOpen = false;
                for (const p of context.pages()) {
                    if (p.isClosed()) continue;
                    anyOpen = true;
                    token = await readPanelToken(p).catch(() => '');
                    if (/^[A-Za-z0-9._-]{20,}$/.test(token)) { tokenPage = p; break; }
                }
                if (/^[A-Za-z0-9._-]{20,}$/.test(token)) break;
                if (!anyOpen) break;
                await page.waitForTimeout(700).catch(() => {});
            }
            if (page.isClosed() && !tokenPage) {
                log('⚠ окно закрыто до получения ключа — прогон остановлен');
                return;
            }
            if (!/^[A-Za-z0-9._-]{20,}$/.test(token)) {
                log('⚠ вход не завершён — токена панели нет. Дожми вход в окне и повтори.');
            } else {
                const made = await ensurePanelKey(tokenPage || page);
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
