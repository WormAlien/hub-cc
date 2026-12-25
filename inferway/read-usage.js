'use strict';
// inferway/read-usage.js
//
// Читает ТОЧНУЮ дневную квоту Inferway из кабинета `/console/usage` и печатает JSON.
// Ключом она не читается вообще: `/v1/usage`, `/v1/billing`, `/v1/keys` под API-ключом
// отвечают 401/403. Кабинет ходит в те же ручки СЕССИЕЙ Clerk (Authorization: Bearer <JWT>),
// поэтому нужен браузер с профилем аккаунта.
//
//   node inferway/read-usage.js <profileDir> [--json]
//
// Почему копия профиля, а не сам профиль: окно аккаунта обычно уже открыто владельцем
// (кнопка 🌐), и Chromium второй раз тот же user-data-dir не отдаст. Тогда копируем
// профиль без кэшей во временную папку и читаем из копии. Cookies копируем отдельно:
// robocopy спотыкается на заблокированном файле, а `fs.copyFileSync` его читает.
//
// Что читаем: страницу `/console/usage`, блок «Model tokens · Free daily» - две карточки
// `<модель> · N used today · M left`. Это ровно те цифры, что видит владелец в кабинете.
// Дополнительно берём `Wallet $X` (там же в сайдбаре).
//
// Печатает: {"ok":true,"models":[{"id":"...","used":28,"limit":600000,"remaining":599972}],
//            "walletUsd":0.1979,"readAt":"..."}  |  {"ok":false,"error":"..."}
// Код возврата 0 = прочитали, 1 = нет.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const CONSOLE_URL = 'https://inferway.ai/console/usage';
const CACHE_EXCLUDES = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
    'GrShaderCache', 'ShaderCache', 'Crashpad', 'component_crx_cache', 'extensions_crx_cache',
    'GraphiteDawnCache', 'Service Worker'];

function log(...a) { console.error('[inferway/read-usage]', ...a); }

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

function profileBusy(profileDir) {
    // Признак занятости - lock-файлы Chromium. На Windows надёжнее всего попробовать
    // открыть профиль и поймать отказ (см. main): lock-файлов там может не быть вовсе,
    // а окно владельца при этом открыто.
    try {
        return ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']
            .some(f => fs.existsSync(path.join(profileDir, f)));
    } catch { return false; }
}

function copyProfile(profileDir) {
    const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'iw-usage-'));
    const xd = CACHE_EXCLUDES.flatMap(d => ['/XD', path.join(profileDir, d)]);
    const r = spawnSync('robocopy', [profileDir, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:0', '/W:0', ...xd], { windowsHide: true });
    if (r.status != null && r.status > 7) { log('robocopy код', r.status); }
    // Cookies блокируются живым Chromium: robocopy их пропускает, а node читает.
    const src = path.join(profileDir, 'Default', 'Network', 'Cookies');
    const to = path.join(dst, 'Default', 'Network', 'Cookies');
    if (fs.existsSync(src)) {
        try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(src, to); }
        catch (e) { log('cookies:', e.message); }
    }
    return dst;
}

function parseUsageText(text) {
    // 25.12.2026: Inferway переверстал карточку Free daily - модель, «!», остаток, расход и
    // лимит теперь идут РАЗНЫМИ строками, а не одной строкой через «·». Схлопываем пробелы
    // и переводы строк в один пробел, тогда один регексп понимает и старую, и новую вёрстку.
    const t = String(text || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ');
    const models = [];
    const num = s => Number(String(s).replace(/[^0-9.]/g, ''));
    // Карточки идут парами: «<модель> ... <N> used today · <M> tokens ... in all ... <K> left».
    // Точнее: в DOM текст карточки - модель, потом «N left», потом «N used today · M tokens».
    // Порядок в innerText: «Qwen3.8 27B Uncensored ! 599,972 left 28 used today · 600,000 tokens (input plus output) in all».
    // 22.12.2026: после смены тарифа Qwen4 пишет «1,500,000 token-equivalents in all»,
    // поэтому хвост после числа - и «tokens», и «token-equivalents».
    const re = /([A-Za-z0-9 .\-]{3,40}?)\s*!?\s*([\d,]+)\s+left\s+([\d,]+)\s+used today\s*(?:·\s*)?([\d,]+)\s+(?:tokens?|token[-\s]?equivalents?)/gi;
    let m;
    while ((m = re.exec(t))) {
        const label = m[1].trim().replace(/^.*?(?=(?:qwen|glm|gpt|claude|deepseek))/i, '') || m[1].trim();
        const remaining = num(m[2]);
        const used = num(m[3]);
        const limit = num(m[4]);
        if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) continue;
        // id модели выводим по названию: кабинет печатает человеческое имя, а нам нужен id.
        const id = /qwen3\.8/i.test(label) ? 'inferway/qwen3.8-27b-uncensored'
            : /qwen4/i.test(label) ? 'qwen/qwen4-35b-a3b-uncensored'
                : null;
        models.push({ id, label, used, limit, remaining });
    }
    const w = /Wallet\s*\$([0-9]+(?:\.[0-9]+)?)/i.exec(t);
    return { models, walletUsd: w ? Number(w[1]) : null };
}

// Снимок сессии аккаунта (`inferway/sessions/<label>.json`) — это либо GitHub-seed,
// либо полный storageState из Camoufox (куки Clerk/панели + localStorage). Второй
// нужен, чтобы читалка квоты работала сразу после регистрации в Camoufox, ещё до
// первого открытия консоли в Chromium (22.12.2026).
function readSessionFile(file) {
    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (j && Array.isArray(j.cookies)) ? j : null;
    } catch { return null; }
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
function sessionTimeMs(snap, file) {
    for (const k of ['savedAt', 'seededAt', 'verifiedAt', 'harvestedAt', 'updatedAt']) {
        const t = Date.parse((snap && snap[k]) || '');
        if (Number.isFinite(t)) return t;
    }
    try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}
async function applySessionSnapshot(ctx, { sessionFile, profileDir }) {
    if (!sessionFile) return false;
    const snap = readSessionFile(sessionFile);
    if (!snap) return false;
    const sessionMs = sessionTimeMs(snap, sessionFile);
    let cookiesDbMs = 0;
    try {
        cookiesDbMs = fs.statSync(path.join(profileDir || '', 'Default', 'Network', 'Cookies')).mtimeMs;
    } catch { /* профиль мог ещё ни разу не открыться в Chromium */ }
    // Свежий снимок из Camoufox важнее старой банки профиля; если же профиль
    // логинились в Chromium позже снимка, его куки не затираем, только дополняем.
    const preferSnapshot = sessionMs > cookiesDbMs;
    let existing = [];
    try { existing = await ctx.cookies(); } catch { /* пусть решает addCookies */ }
    const have = new Set((existing || []).map(c => `${c.domain || ''}|${c.name}|${c.path || '/'}`));
    const toAdd = [];
    for (const raw of snap.cookies) {
        const c = cleanCookie(raw);
        if (!c) continue;
        const key = `${c.domain || ''}|${c.name}|${c.path || '/'}`;
        if (!preferSnapshot && have.has(key)) continue;
        toAdd.push(c);
    }
    if (toAdd.length) {
        try { await ctx.addCookies(toAdd); }
        catch (e) {
            log('session cookies:', e.message);
            for (const c of toAdd) {
                try { await ctx.addCookies([c]); } catch { /* одна кривая кука не валит остальные */ }
            }
        }
    }
    let lsCount = 0;
    for (const item of (Array.isArray(snap.origins) ? snap.origins : [])) {
        if (!item || !item.origin || !Array.isArray(item.localStorage) || !item.localStorage.length) continue;
        const entries = item.localStorage
            .filter(x => x && x.name != null)
            .map(({ name, value }) => ({ name: String(name), value: String(value == null ? '' : value) }));
        if (!entries.length) continue;
        try {
            await ctx.addInitScript(({ origin, entries, overwrite }) => {
                try {
                    if (location.origin !== origin) return;
                    for (const e of entries) {
                        try {
                            if (!overwrite && localStorage.getItem(e.name) !== null) continue;
                            localStorage.setItem(e.name, e.value);
                        } catch { /* квота/приватный режим */ }
                    }
                } catch { /* нет localStorage */ }
            }, { origin: item.origin, entries, overwrite: preferSnapshot });
            lsCount += entries.length;
        } catch { /* origin невалиден */ }
    }
    if (toAdd.length || lsCount) {
        log(`сессия ${path.basename(sessionFile)}: кук ${toAdd.length}${lsCount ? `, localStorage ${lsCount}` : ''}`
            + (preferSnapshot ? ' (снимок свежее профиля)' : ' (дополнение профиля)'));
    }
    return toAdd.length > 0 || lsCount > 0;
}

async function readFrom(dir, snapOpts) {
    const ctx = await chromium.launchPersistentContext(dir, {
        headless: true,
        viewport: { width: 1320, height: 1200 },
        args: ['--disable-blink-features=AutomationControlled'],
    });
    try {
        const page = ctx.pages()[0] || await ctx.newPage();
        await applySessionSnapshot(ctx, snapOpts || {}).catch(e => log('session:', e.message));
        // 23.12.2026: «проверяю баланс одного - на других нет, потом опять проверяю и
        // баланс есть». Первый заход на /console/usage под свежей Clerk-сессией может
        // уйти на /sign-in, пока Clerk дожимает bootstrap (refresh-куки в снимке
        // Camoufox нет, она появляется после первого рендера). Поэтому одна перезагрузка
        // страницы, а не мгновенный вердикт «не авторизован».
        let text = '';
        let parsed = { models: [], walletUsd: null };
        for (let attempt = 0; attempt < 2; attempt++) {
            await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
            // Клиентский рендер: ждём, пока в тексте появится блок квот (максимум ~25 с).
            const deadline = Date.now() + 25000;
            let renderedAt = 0;
            text = '';
            while (Date.now() < deadline) {
                text = await page.evaluate(() => document.body.innerText).catch(() => '');
                if (/used today/i.test(text) || /sign-in|Sign in to manage/i.test(text)) break;
                // Страница usage уже отрисовалась (есть таблица и график), а карточки
                // Free daily нет: ждём ещё секунду на поздний рендер и выходим, не
                // добивая 25-секундный дедлайн на отключённом бенефите.
                if (/Today \(UTC\)/i.test(text) && /By model/i.test(text)) {
                    if (!renderedAt) renderedAt = Date.now();
                    else if (Date.now() - renderedAt > 1500) break;
                }
                await page.waitForTimeout(1000);
            }
            if (/sign-in|Sign in to manage/i.test(text) && !/used today/i.test(text)) {
                if (attempt === 0) { log('кабинет увёл на /sign-in - перезагружаю страницу ещё раз'); await page.waitForTimeout(2500); continue; }
                return { ok: false, error: 'профиль не авторизован: кабинет увёл на /sign-in' };
            }
            parsed = parseUsageText(text);
            if (parsed.models.length) break;
            // Страница usage отрисовалась, а карточки Free daily нет (например, у аккаунта
            // отключён бесплатный бенефит: 403 account_benefits_restricted) - это не
            // «вёрстка изменилась». Одна перезагрузка на случай позднего рендера, потом
            // честная причина.
            const hasUsagePage = /Today \(UTC\)|REQUESTS|TOKENS/i.test(text);
            if (attempt === 0) { log('блок «Model tokens» не найден - перезагружаю страницу ещё раз'); await page.waitForTimeout(2500); continue; }
            // 25.12.2026: отличаем «бенефит отключён» от «вёрстка изменилась». Если заголовок
            // «Model tokens» на странице ЕСТЬ, а цифры не разобрались - это сломанный парсер
            // (утром 25.12 переверстали карточку, и все аккаунты разом получили
            // «нет карточки Free daily» → benefitsRestricted → 0% → каскад zero-cache).
            // Такой аккаунт НЕ помечаем restricted.
            if (/Model tokens/i.test(text)) {
                return { ok: false, error: 'карточка Free daily есть, но цифры не разобрались (вёрстка изменилась?)' };
            }
            if (hasUsagePage) {
                return { ok: false, error: 'в кабинете нет карточки Free daily (бесплатная квота аккаунта, похоже, отключена)' };
            }
            return { ok: false, error: 'на странице не нашёл блок «Model tokens» (вёрстка изменилась?)' };
        }
        if (!parsed.models.length) {
            return { ok: false, error: 'на странице не нашёл блок «Model tokens» (вёрстка изменилась?)' };
        }
        return { ok: true, models: parsed.models, walletUsd: parsed.walletUsd, readAt: new Date().toISOString() };
    } finally {
        await ctx.close().catch(() => {});
    }
}

async function main() {
    const profileDir = process.argv[2];
    if (!profileDir || !fs.existsSync(profileDir)) { out({ ok: false, error: 'нет каталога профиля: ' + (profileDir || '?') }); return 1; }
    const profileName = path.basename(path.resolve(profileDir));
    const snapOpts = {
        profileDir,
        sessionFile: path.join(__dirname, 'sessions', profileName + '.json'),
    };
    let copy = null;
    try {
        let dir = profileDir;
        let res = null;
        // Сначала пробуем профиль напрямую: если окно закрыто, это быстрее и без копии.
        // Profile-in-use на Windows приходит как ошибка запуска Chromium - тогда копия.
        if (!profileBusy(profileDir)) {
            try { res = await readFrom(dir, snapOpts); }
            catch (e) {
                if (!/ProcessSingleton|profile|user data|already in use|locked/i.test(String(e && e.message))) throw e;
                log('профиль занят окном — читаю из копии');
            }
        } else log('профиль занят окном — читаю из копии');
        if (!res) {
            copy = copyProfile(profileDir);
            dir = copy;
            res = await readFrom(dir, snapOpts);
        }
        out(res);
        return res.ok ? 0 : 1;
    } catch (e) {
        out({ ok: false, error: e.message });
        return 1;
    } finally {
        if (copy) { try { fs.rmSync(copy, { recursive: true, force: true }); } catch { /* temp */ } }
    }
}

main().then(c => process.exit(c)).catch(e => { out({ ok: false, error: e.message }); process.exit(1); });
