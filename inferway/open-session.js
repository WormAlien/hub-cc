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
const { spawn } = require('child_process');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const { writeJsonSync: durableWriteJson } = require('../routing/lib/durable-write.js');
const camoufoxPython = require('../tools/camoufox-python.js');
const fs = require('fs');
const path = require('path');

const PANEL_ORIGIN = 'https://inferway.ai';
const CONSOLE_URL = `${PANEL_ORIGIN}/console`;
const SIGNIN_URL = `${PANEL_ORIGIN}/sign-in`;
const PROFILES_DIR = path.join(__dirname, 'profiles');
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const GH_SESSIONS_DIR = path.join(__dirname, 'gh-sessions');
const SHARED_GH_DIR = path.join(__dirname, '..', 'github', 'sessions');
const GH_ACCOUNTS_FILE = path.join(__dirname, '..', 'routing', 'github-accounts.json');
const POOL_FILE = path.join(__dirname, '..', 'routing', 'inferway-sessions.json');

// Ручной вход в GitHub внутри открытого окна тоже должен сохраниться (как у
// kvotum/malibu/nova): копия сессии пишется в inferway/gh-sessions и в общий снимок.
const ghLive = require('../routing/lib/gh-live-capture.js');
const ghCapture = ghLive.makeCapture({
    label: (process.argv[2] || '').replace(/[^\w-]/g, '_'),
    moduleDir: __dirname,
    poolFile: POOL_FILE,
});

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const modeArg = String(process.argv[3] || 'auto');
const profileDir = path.join(PROFILES_DIR, label);

function log(...a) { console.log('[inferway/open-session]', ...a); }

function isFreshProfile() {
    if (fs.existsSync(path.join(profileDir, 'Default', 'Preferences'))) return false;
    // Регистрация могла пройти в Camoufox (Firefox): профиль Chromium ещё пуст,
    // но полный снимок с куками панели уже есть - аккаунт заведён, идём в консоль.
    const ms = readJsonSafe(path.join(SESSIONS_DIR, label + '.json'));
    if (ms && ms.seed !== 'github' && Array.isArray(ms.cookies)) {
        const panel = ms.cookies.some(c => /(^|\.)inferway\.ai$/i.test(
            String((c && c.domain) || '').replace(/^\./, '')));
        if (panel) return false;
    }
    return true;
}

// 🔴 Заселение GitHub-сессии - ОБЯЗАТЕЛЬНЫЙ шаг, а не оптимизация.
// `newapiAddGithub` кладёт снимок кук в `inferway/sessions/<label>.json`
// (`seed: 'github'`, ~15 кук включая `user_session`). Если этот файл не применить к
// контексту, профиль стартует пустым, и площадка просит логин заново - ровно то, что
// владелец увидел 13.12.2026: «зашёл в inferway добавить её же, а она не подтягивается».
// Прецедент - malibu/kvotum: там `applyImportedSession` вызывается до навигации.
//
// 22.12.2026: файл `sessions/<label>.json` мог отстать от `gh-sessions/<label>.json`
// и общего снимка (gh-live-capture долго писал только их). Поэтому перед открытием
// выбираем самую свежую GitHub-сессию из трёх мест и лечим seed на диске.
function readJsonSafe(p) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function fileMtimeMs(p) {
    try { return fs.statSync(p).mtimeMs || 0; } catch { return 0; }
}
function snapshotTime(obj, file) {
    if (obj && typeof obj === 'object') {
        for (const k of ['verifiedAt', 'savedAt', 'harvestedAt', 'seededAt', 'updatedAt']) {
            const t = Date.parse(obj[k] || '');
            if (Number.isFinite(t)) return t;
        }
    }
    return fileMtimeMs(file);
}
function cookieSig(cookies) {
    return (cookies || []).map(c => `${c.domain || ''}|${c.name}=${c.value}`).sort().join(';');
}
function ghLoginFrom(cookies, fallback) {
    const c = (cookies || []).find(x => x.name === 'dotcom_user' && x.value);
    return (c && c.value) || fallback || null;
}
function seedUsable(cand) {
    if (!cand || !Array.isArray(cand.cookies)) return false;
    if (cand.revokedAt) return false;
    const c = cand.cookies.find(x => x.name === 'user_session' && x.value);
    if (!c) return false;
    const exp = Number(c.expires);
    if (Number.isFinite(exp) && exp > 0 && exp * 1000 <= Date.now() + 60_000) return false;
    return true;
}
function ghIdFromPool() {
    const raw = readJsonSafe(POOL_FILE);
    const arr = Array.isArray(raw) ? raw : ((raw && (raw.sessions || raw.list)) || []);
    const id = label.replace(/^acct_/, '');
    const rec = arr.find(s => String((s && s.id) || '') === id);
    const gid = String((rec && rec.ghId) || '');
    return /^gh_/.test(gid) ? gid : null;
}
function githubCandidates(loginHint) {
    const out = [];
    const bp = path.join(GH_SESSIONS_DIR, label + '.json');
    const b = readJsonSafe(bp);
    let login = loginHint || null;
    if (b && Array.isArray(b.cookies)) {
        login = ghLoginFrom(b.cookies, login);
        out.push({
            source: 'gh-sessions/' + label,
            cookies: b.cookies,
            origins: [],
            ghLogin: login,
            ts: snapshotTime(b, bp),
        });
    }
    let gid = ghIdFromPool();
    if (!gid) {
        try { gid = ghLive.ghIdByLogin(GH_ACCOUNTS_FILE, login); } catch { /* необязательно */ }
    }
    if (gid) {
        const sp = path.join(SHARED_GH_DIR, gid + '.json');
        const sh = readJsonSafe(sp);
        if (sh && Array.isArray(sh.cookies)) {
            out.push({
                source: 'github/sessions/' + gid,
                cookies: sh.cookies,
                origins: Array.isArray(sh.origins) ? sh.origins : [],
                ghLogin: sh.ghLogin || ghLoginFrom(sh.cookies, login),
                revokedAt: sh.revokedAt || null,
                ts: snapshotTime(sh, sp),
            });
        }
    }
    return out.filter(seedUsable).sort((a, b) => b.ts - a.ts);
}
function persistResolvedSession(session) {
    const mp = path.join(SESSIONS_DIR, label + '.json');
    try {
        if (session.seed === 'github') {
            const cur = readJsonSafe(mp);
            // Полный снимок (Clerk/панель) не затираем seed-ом: его обновляет только
            // захват живой сессии, точечно по github-кукам.
            if (cur && cur.seed !== 'github' && Array.isArray(cur.cookies)) return;
            const next = {
                seed: 'github',
                ghLogin: session.ghLogin || null,
                seededAt: new Date(session.ts || Date.now()).toISOString(),
                cookies: session.cookies || [],
                origins: session.origins || [],
            };
            if (cur && cur.seed === 'github' && cookieSig(cur.cookies) === cookieSig(next.cookies)
                && (cur.ghLogin || null) === next.ghLogin) return;
            fs.mkdirSync(SESSIONS_DIR, { recursive: true });
            durableWriteJson(mp, next);
        } else if (session.raw && session.changed) {
            const next = { ...session.raw, cookies: session.cookies, origins: session.origins,
                ghSyncedAt: new Date().toISOString() };
            delete next.seed;
            fs.mkdirSync(SESSIONS_DIR, { recursive: true });
            durableWriteJson(mp, next);
        }
    } catch (e) { log('session persist:', e.message); }
}
function loadImportedSession() {
    const mp = path.join(SESSIONS_DIR, label + '.json');
    const ms = readJsonSafe(mp);
    let resolved = null;
    if (ms && typeof ms === 'object') {
        const cookies = Array.isArray(ms.cookies) ? ms.cookies : [];
        const origins = Array.isArray(ms.origins) ? ms.origins : [];
        const ghLogin = typeof ms.ghLogin === 'string' ? ms.ghLogin : null;
        if (ms.seed === 'github') {
            const cands = [];
            if (seedUsable({ cookies })) {
                cands.push({ source: 'sessions/' + label, cookies, origins,
                    ghLogin: ghLoginFrom(cookies, ghLogin), ts: snapshotTime(ms, mp) });
            }
            cands.push(...githubCandidates(ghLogin || ghLoginFrom(cookies)));
            cands.sort((a, b) => b.ts - a.ts);
            const best = cands[0];
            if (best) {
                resolved = { seed: 'github', ghLogin: best.ghLogin, cookies: best.cookies,
                    origins: (best.origins && best.origins.length) ? best.origins : origins,
                    source: best.source, ts: best.ts };
            } else {
                resolved = { seed: 'github', ghLogin, cookies, origins,
                    source: 'sessions/' + label, ts: snapshotTime(ms, mp) };
            }
            if (best && best.source !== 'sessions/' + label) {
                log(`🐙 seed обновлён из ${best.source} (кук ${best.cookies.length}, логин ${best.ghLogin || '?'})`);
            }
        } else {
            // Полный снимок (Clerk из Camoufox или share): основу берём из него, а
            // github-куки подтягиваем свежие, если общий снимок новее.
            let merged = cookies.slice();
            let changed = false;
            const baseTs = snapshotTime(ms, mp);
            const ghCands = githubCandidates(ghLogin || ghLoginFrom(cookies));
            const best = ghCands[0];
            if (best && best.ts > baseTs) {
                const curGh = merged.filter(ghLive.isGithubCookie);
                const newGh = best.cookies.filter(ghLive.isGithubCookie);
                if (cookieSig(curGh) !== cookieSig(newGh)) {
                    merged = [...merged.filter(c => !ghLive.isGithubCookie(c)), ...newGh];
                    changed = true;
                }
            }
            resolved = { seed: null, ghLogin: ghLogin || ghLoginFrom(merged), cookies: merged,
                origins, source: 'sessions/' + label, ts: baseTs, raw: ms, changed };
        }
    } else {
        const ghCands = githubCandidates(null);
        const best = ghCands[0];
        if (best) {
            log(`🐙 seed создан из ${best.source} (кук ${best.cookies.length}, логин ${best.ghLogin || '?'})`);
            resolved = { seed: 'github', ghLogin: best.ghLogin, cookies: best.cookies,
                origins: best.origins || [], source: best.source, ts: best.ts };
        }
    }
    if (resolved) persistResolvedSession(resolved);
    return resolved;
}

function cleanCookie(c) {
    if (!c || typeof c !== 'object') return null;
    const out = {};
    for (const k of ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure']) {
        if (c[k] !== undefined && c[k] !== null) out[k] = c[k];
    }
    if (!out.path) out.path = '/';
    if (typeof c.sameSite === 'string') {
        const low = c.sameSite.trim().toLowerCase();
        if (low === 'strict') out.sameSite = 'Strict';
        else if (low === 'lax') out.sameSite = 'Lax';
        else if (low === 'none') out.sameSite = 'None';
    }
    return out.name && out.domain !== undefined ? out : null;
}

function profileStorageTime() {
    try {
        const dir = path.join(profileDir, 'Default', 'Local Storage', 'leveldb');
        let max = 0;
        for (const name of fs.readdirSync(dir)) {
            try { max = Math.max(max, fs.statSync(path.join(dir, name)).mtimeMs || 0); } catch { /* файл исчез */ }
        }
        return max;
    } catch { return 0; }
}

function profileCookiesTime() {
    try { return fs.statSync(path.join(profileDir, 'Default', 'Network', 'Cookies')).mtimeMs || 0; }
    catch { return 0; }
}

async function applyImportedSession(context, session, opts = {}) {
    if (!session) return false;
    let applied = false;
    if (session.cookies && session.cookies.length) {
        const cookies = session.cookies.map(cleanCookie).filter(Boolean);
        if (cookies.length) {
            // GitHub-куки уже выбраны самыми свежими в loadImportedSession - их кладём
            // всегда. Остальные (Clerk/панель) из снимка Camoufox не должны затирать
            // более свежую банку Chromium-профиля: если профиль логинились позже
            // снимка, только добираем отсутствующие.
            const overwriteAll = !!opts.overwriteCookies;
            let existing = [];
            try { existing = await context.cookies(); } catch { /* решает addCookies */ }
            const have = new Set((existing || []).map(c => `${c.domain || ''}|${c.name}|${c.path || '/'}`));
            const toAdd = cookies.filter(c => {
                if (overwriteAll || ghLive.isGithubCookie(c)) return true;
                return !have.has(`${c.domain || ''}|${c.name}|${c.path || '/'}`);
            });
            if (toAdd.length) {
                try { await context.addCookies(toAdd); applied = true; }
                catch (e) {
                    log('cookies:', e.message);
                    // Одна кривая кука из Firefox-снимка не должна ронять весь seed.
                    for (const c of toAdd) {
                        try { await context.addCookies([c]); applied = true; } catch { /* пропускаем */ }
                    }
                }
            }
        }
    }
    const overwrite = !!opts.overwrite;
    for (const item of (session.origins || [])) {
        if (!item || !item.origin || !item.localStorage || !item.localStorage.length) continue;
        const entries = item.localStorage
            .filter(x => x && x.name != null)
            .map(({ name, value }) => ({ name: String(name), value: String(value == null ? '' : value) }));
        if (!entries.length) continue;
        try {
            // 🪤 Раньше скрипт не сверял origin и безусловно перезаписывал localStorage
            // на каждой навигации: чужие ключи попадали на inferway.ai, а свежие
            // значения Clerk затирались старым снимком. Теперь - свой origin,
            // один раз на вкладку (sessionStorage-флаг), запись только если снимок
            // свежее профиля либо ключа в профиле ещё нет.
            await context.addInitScript(({ origin, entries, overwrite }) => {
                try {
                    if (location.origin !== origin) return;
                    const FLAG = '__iw_seed_ls_done';
                    if (sessionStorage.getItem(FLAG) === '1') return;
                    for (const { name, value } of entries) {
                        try {
                            if (!overwrite && localStorage.getItem(name) !== null) continue;
                            localStorage.setItem(name, value);
                        } catch { /* квота/приватный режим */ }
                    }
                    sessionStorage.setItem(FLAG, '1');
                } catch { /* нет localStorage/sessionStorage */ }
            }, { origin: item.origin, entries, overwrite });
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

// Режим register идёт через Camoufox (Firefox без CDP): Clerk на protect-check
// показывает Cloudflare Turnstile, и в Chromium под CDP он не проходит даже руками
// (красная галочка / «The security check did not appear»). Camoufox показывает виджет,
// человек жмёт его сам, а скрипт сохраняет полную сессию (Clerk-куки + localStorage)
// в inferway/sessions/<label>.json для читалки квоты и консоли в Chromium.
function openInCamoufox(targetUrl, imported, mode) {
    return new Promise((resolve) => {
        const script = path.join(__dirname, 'open-session-camoufox.py');
        let gid = ghIdFromPool();
        if (!gid) {
            try { gid = ghLive.ghIdByLogin(GH_ACCOUNTS_FILE, imported && imported.ghLogin); } catch { /* необязательно */ }
        }
        const env = {
            ...process.env,
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            IW_LABEL: label,
            IW_MODE: mode,
            IW_TARGET_URL: targetUrl,
            IW_GH_ID: gid || '',
            IW_GH_LOGIN: (imported && imported.ghLogin) || '',
        };
        const py = camoufoxPython();
        let child;
        // windowsHide: true - python.exe консольный, и без флага Windows открывает
        // ему пустое чёрное окно терминала поверх Firefox (владелец 22.12).
        // PowerShell-подъём окна не зовём: для Firefox хватает page.bring_to_front(),
        // а TOPMOST + minimize/restore из focus-window давал лишнее мерцание.
        try {
            child = spawn(py, [script], { env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
        } catch (e) {
            console.error('[inferway/open-session] Camoufox python не запустился:', e.message);
            resolve(1);
            return;
        }
        let done = false;
        const finish = (code) => { if (done) return; done = true; resolve(code == null ? 1 : code); };
        child.on('error', e => {
            console.error('[inferway/open-session] Camoufox python ошибка:', e.message);
            finish(1);
        });
        child.on('exit', code => finish(code == null ? 1 : code));
    });
}

async function main() {
    if (!label.startsWith('acct_')) {
        log('❌ label должен быть вида acct_<id>, получено:', label);
        process.exit(1);
    }
    fs.mkdirSync(profileDir, { recursive: true });

    let mode = modeArg;
    if (mode !== 'register' && mode !== 'console') mode = isFreshProfile() ? 'register' : 'console';

    // Заселение ДО навигации: куки должны лежать в контексте, иначе первый же запрос
    // уйдёт гостем и Clerk покажет форму входа. Заодно лечим отставший seed на диске.
    const imported = loadImportedSession();

    // Порядок важен: сначала рефка, потом вход. Код приписывается к аккаунту при
    // регистрации, а не при последующем заходе.
    // 🪤 Рефка у Inferway - редирект-цепочка: `inferway.ai/r/<код>` → 307 →
    // `api.inferway.ai/r/<код>` → 303 → `inferway.ai/sign-up?ref=<код>`. Значит «открыть
    // рефку» = оказаться на `/sign-up?ref=`; отдельный переход на `/sign-in` после неё
    // code теряет. Поэтому в режиме register идём ТОЛЬКО на рефку и остаёмся там.
    if (mode === 'register') {
        const ref = refUrl();
        const target = ref || SIGNIN_URL;
        log(imported && imported.cookies.length
            ? `🐙 GitHub-сессия заселена${imported.ghLogin ? ` (${imported.ghLogin})` : ''}, кук ${imported.cookies.length}`
            : '⚠️ GitHub-сессия не найдена - войди в GitHub руками в открывшемся окне');
        log('регистрация: Camoufox (Firefox без CDP) - капчу Clerk проходишь руками, сессия сохранится сама');
        log('после входа: Console → API Keys → создай ключ `inferway_live_…` и вставь его кнопкой 🔑 на вкладке');
        log('там же, на Console → Usage, видно дневную квоту (1.5M на Qwen4) - ключом она не читается');
        log('открываю:', target);
        const code = await openInCamoufox(target, imported, mode);
        process.exit(code);
    }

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

    let seeded = false;
    if (imported) {
        const lsProfileMs = profileStorageTime();
        const cookiesProfileMs = profileCookiesTime();
        const fresh = !cookiesProfileMs || (imported.ts || 0) > cookiesProfileMs + 1500;
        const overwriteLs = !lsProfileMs || (imported.ts || 0) > lsProfileMs + 1500;
        seeded = await applyImportedSession(ctx, imported, { overwriteCookies: fresh, overwrite: overwriteLs });
        if (seeded) log(`🐙 сессия заселена${imported.ghLogin ? ` (${imported.ghLogin})` : ''}, кук ${imported.cookies.length}`);
    }

    await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' }).catch(e => log('goto console:', e.message));

    await page.bringToFront().catch(() => {});
    try { raiseBrowserWindow(); } catch { /* окно останется в общем порядке */ }

    await page.waitForTimeout(3500);
    const signed = await isSignedIn(page);
    log(signed ? '✅ внутри кабинета' : '⚠️ похоже на экран входа - войди руками, профиль сохранится');

    log(`окно открыто: ${page.url()} (профиль ${label}, режим ${mode})`);
    // Держит процесс до закрытия окна и по дороге забирает ручной GitHub-вход
    // (как у kvotum/malibu). Закрытие окна завершает процесс само.
    await ghCapture.holdOpen(ctx);
    process.exit(0);
}

main().catch(e => { log('❌', (e && e.stack) || e); process.exit(1); });
