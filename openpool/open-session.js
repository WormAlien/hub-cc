'use strict';
// openpool/open-session.js
//
// Вход в OpenPool через видимый браузер с персональным профилем аккаунта.
// Площадка требует ручную капчу OpenPool Guard (4 фигуры + Cloudflare Turnstile),
// поэтому первые шаги делает человек в окне, а всё после неё - скрипт:
//   1. открывает https://openpool.top/dashboard?ref=<рефка> (рефка ложится в localStorage op-ref);
//   2. ждёт, пока человек решит капчу; ловит ответ POST /api/guard {id, link};
//   3. по ссылке из link запускает Telegram-бота @openpool_bot через gramjs
//      (аккаунт из tg_pool, по умолчанию 236213723), подписывает его на канал
//      @openpoolai и ждёт 6-значный одноразовый код;
//   4. вставляет код в окно браузера и входит (POST /api/login, сессия в куках);
//   5. создаёт API-ключ POST /api/keys, если у записи пула его ещё нет, и
//      сохраняет ключ в routing/openpool-sessions.json, снимок - в sessions/<label>.json,
//      копию ключа - в ~/.secrets/openpool.json.
//
// Использование:
//   node openpool/open-session.js <label> [register|console|auto]
//   label - acct_<id> из дашборда (профиль: openpool/profiles/<label>/).
// Браузер остаётся открытым после входа; закрытие окна завершает процесс.

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { writeJsonSync } = require('../routing/lib/durable-write');
const { makeCapture } = require('../routing/lib/gh-live-capture');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const refCodes = require('../routing/lib/ref-codes');
const tgPool = require('../freemodel/lib/tg-pool');
const tgClient = require('../freemodel/lib/tg-client');

const ORIGIN = 'https://openpool.top';
const BOT_USERNAME = 'openpool_bot';
const DEFAULT_CHANNEL = 'openpoolai';
const DEFAULT_TG_PHONE = '236213723';
const PROFILES_DIR = path.join(__dirname, 'profiles');
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const POOL_FILE = path.join(__dirname, '..', 'routing', 'openpool-sessions.json');
const SECRETS_FILE = path.join(require('os').homedir(), '.secrets', 'openpool.json');
const TG_CALL_TIMEOUT_MS = 15000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label || 'operation'} timeout ${ms}мс`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function readJson(file, fallback) {
    try {
        const raw = fs.readFileSync(file, 'utf8');
        return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    } catch { return fallback; }
}

function poolRecord(id) {
    const arr = readJson(POOL_FILE, []);
    return Array.isArray(arr) ? arr.find(s => String(s.id) === String(id)) || null : null;
}

function updatePoolRecord(id, patch) {
    const arr = readJson(POOL_FILE, []);
    if (!Array.isArray(arr)) return false;
    const idx = arr.findIndex(s => String(s.id) === String(id));
    if (idx < 0) return false;
    Object.assign(arr[idx], patch);
    writeJsonSync(POOL_FILE, arr);
    return true;
}

// Рефка аккаунта: своя из пула, иначе общая из ref-codes (форма openpool - /?ref=).
function refUrl(id) {
    const rec = poolRecord(id);
    const own = rec && typeof rec.ref === 'string' && /^[\w-]{2,32}$/.test(rec.ref) ? rec.ref : null;
    const code = own || refCodes.code('openpool') || '';
    return code ? `${ORIGIN}/?ref=${encodeURIComponent(code)}` : ORIGIN + '/';
}

// Профиль хранит сессию OpenPool; чужие домены (например, GitHub) сюда не тащим.
function permittedHost(host) {
    const h = String(host || '').replace(/^\./, '').toLowerCase();
    return h === 'openpool.top' || h.endsWith('.openpool.top');
}
async function applyImportedSession(context, session) {
    if (!session || typeof session !== 'object') return false;
    const cookies = (Array.isArray(session.cookies) ? session.cookies : []).filter(c => permittedHost(c.domain));
    if (cookies.length) { try { await context.addCookies(cookies); } catch {} }
    const origins = (Array.isArray(session.origins) ? session.origins : []).filter(o => {
        try { const u = new URL(o.origin); return u.protocol === 'https:' && permittedHost(u.hostname); } catch { return false; }
    });
    if (origins.length) {
        await context.addInitScript(entries => {
            const own = entries.find(o => o.origin === location.origin);
            if (!own) return;
            for (const item of own.localStorage || []) {
                try { localStorage.setItem(item.name, item.value); } catch {}
            }
        }, origins);
    }
    return cookies.length > 0 || origins.length > 0;
}

function tgEntryForOpenPool() {
    const wanted = String(process.env.OPENPOOL_TG_PHONE || DEFAULT_TG_PHONE);
    const pool = tgPool.list();
    const entry = pool.find(e => String(e.phone) === wanted)
        || pool.find(e => String(e.user_id) === '8788908249');
    if (!entry) throw new Error(`Telegram-аккаунт ${wanted} не найден в tg_pool.json`);
    return entry;
}

function extractStartToken(link) {
    const s = String(link || '');
    const m = /[?&](?:start|startapp)=([A-Za-z0-9_-]+)/.exec(s);
    return m ? m[1] : null;
}

function buttonsOf(msg) {
    try {
        const rm = msg && msg.replyMarkup;
        if (!rm || !rm.rows) return [];
        return rm.rows.flatMap(row => (row.buttons || []).map(b => ({
            text: b.text || '',
            data: Buffer.isBuffer(b.data) ? b.data.toString('utf8') : (b.data ? String(b.data) : ''),
            url: b.url || null,
        })));
    } catch { return []; }
}

async function latestBotMessageId(client, bot) {
    try {
        const res = await withTimeout(client.invoke(new (require('telegram').Api.messages.GetHistory)({
            peer: bot, limit: 1, offsetId: 0,
        })), 8000, 'GetHistory');
        const list = res.messages || [];
        return list.length ? Number(list[0].id) : 0;
    } catch { return 0; }
}

async function joinChannel(client, username) {
    const { Api } = require('telegram');
    const name = String(username || DEFAULT_CHANNEL).replace(/^@/, '');
    try {
        await withTimeout(client.invoke(new Api.channels.JoinChannel({ channel: name })), TG_CALL_TIMEOUT_MS, 'JoinChannel');
        return { joined: true, username: name };
    } catch (e) {
        const msg = String(e && e.message || e);
        if (/ALREADY_PARTICIPANT|USER_ALREADY_PARTICIPANT/i.test(msg)) return { joined: true, already: true, username: name };
        return { joined: false, username: name, error: msg.slice(0, 160) };
    }
}

async function clickCallback(client, bot, msgId, data) {
    const { Api } = require('telegram');
    await withTimeout(client.invoke(new Api.messages.GetBotCallbackAnswer({
        peer: bot, msgId, data: Buffer.from(String(data)), cacheTime: 0,
    })), TG_CALL_TIMEOUT_MS, 'callback');
}

// Полный Telegram-флоу: /start с токеном → подписка на канал → 6-значный код.
// Возвращает { code, tgPhone, raw, messages }. Бросает Error с понятной причиной.
async function telegramLoginCode(link, { channel = DEFAULT_CHANNEL, log = console.log } = {}) {
    const entry = tgEntryForOpenPool();
    const phone = String(entry.phone);
    const token = extractStartToken(link);
    const startCmd = token ? '/start ' + token : '/start';
    log(`Telegram: аккаунт ${phone}, бот @${BOT_USERNAME}${token ? ' (start-токен есть)' : ' (без токена)'}`);
    let client = null;
    try {
        const created = await tgClient.createClient(entry, { logger: log });
        client = created.client;
        const { Api } = require('telegram');
        const resolved = await withTimeout(client.invoke(new Api.contacts.ResolveUsername({ username: BOT_USERNAME })), TG_CALL_TIMEOUT_MS, 'ResolveUsername');
        const bot = (resolved.users || []).find(u => String(u.username || '').toLowerCase() === BOT_USERNAME)
            || (resolved.users || [])[0];
        if (!bot) throw new Error(`бот @${BOT_USERNAME} не найден`);

        // Сначала подписка на канал: бот проверяет её в момент /start.
        const join = await joinChannel(client, channel);
        if (join.joined) log(`Telegram: подписка на @${join.username}${join.already ? ' (уже был подписан)' : ' оформлена'}`);
        else log(`Telegram: не удалось подписаться на @${join.username}: ${join.error}`);

        const sinceId = await latestBotMessageId(client, bot);
        await withTimeout(client.sendMessage(bot, { message: startCmd }), TG_CALL_TIMEOUT_MS, 'send /start');
        log(`Telegram: отправлено ${token ? '/start <токен>' : '/start'} → @${BOT_USERNAME}`);

        const deadline = Date.now() + 45000;
        let lastSeen = sinceId;
        let clicked = new Set();
        let resent = false;
        while (Date.now() < deadline) {
            let history = [];
            try {
                const res = await withTimeout(client.invoke(new Api.messages.GetHistory)({
                    peer: bot, limit: 10, offsetId: 0,
                }), 8000, 'GetHistory');
                history = (res.messages || []).slice().sort((a, b) => Number(a.id) - Number(b.id));
            } catch {}
            for (const m of history) {
                const id = Number(m.id);
                if (id <= lastSeen) continue;
                lastSeen = id;
                const text = String(m.message || '');
                const btns = buttonsOf(m);
                // Пара «текст + кнопки» в лог: если бот поменяет сценарий, причина видна сразу.
                log(`Telegram <- @${BOT_USERNAME}: ${JSON.stringify(text.slice(0, 220))}`
                    + (btns.length ? ` [кнопки: ${btns.map(b => b.text + (b.data ? ':' + b.data : '') + (b.url ? ' -> ' + b.url : '')).join(' | ').slice(0, 240)}]` : ''));
                const six = /(?<!\d)(\d{6})(?!\d)/.exec(text);
                if (six) return { code: six[1], tgPhone: phone, raw: text, messages: history.length };
                // Кнопка-проверка подписки или подтверждения: жмём один раз и ждём код.
                const positive = btns.find(b => b.data && /провер|подпис|check|verify|продолж|готово|continue|confirm/i.test(b.text + ' ' + b.data));
                if (positive && !clicked.has(positive.data)) {
                    clicked.add(positive.data);
                    try {
                        await clickCallback(client, bot, m.id, positive.data);
                        log(`Telegram: нажата кнопка «${positive.text}»`);
                    } catch (e) { log(`Telegram: кнопка «${positive.text}» не нажалась: ${String(e && e.message || e).slice(0, 120)}`); }
                } else if (!resent && join.joined && /подпис|subscribe/i.test(text)) {
                    // Бот успел ответить до вступления в канал - повторяем /start уже подписанным.
                    resent = true;
                    await sleep(1200);
                    await withTimeout(client.sendMessage(bot, { message: startCmd }), TG_CALL_TIMEOUT_MS, 'send /start (после подписки)');
                    log('Telegram: повторно отправлен /start после подписки');
                }
            }
            await sleep(700);
        }
        throw new Error('бот не прислал 6-значный код за 45 с (текст сообщений в логе выше)');
    } finally {
        if (client) { try { await tgClient.disconnect(client); } catch {} }
    }
}

async function pageAccount(context, page) {
    try {
        return await page.evaluate(async () => {
            const r = await fetch('/api/account', { headers: { 'X-OpenPool': '1' }, credentials: 'same-origin', cache: 'no-store' });
            const data = await r.json().catch(() => ({}));
            return { status: r.status, ok: r.ok, data };
        });
    } catch (e) { return { status: 0, ok: false, data: { detail: e.message } }; }
}

function rankLabel(rpm, parallel) {
    if (Number(rpm) >= 240) return 'Проксик';
    if (Number(rpm) >= 120) return 'Прошаренный';
    if (Number(rpm) > 0) return 'Новичок';
    return '';
}

async function createApiKey(page, account) {
    const existing = new Set(((account && account.keys) || []).map(k => String(k.label || '')));
    let label = 'hub-cc';
    for (let n = 2; existing.has(label); n++) label = 'hub-cc-' + n;
    const res = await page.evaluate(async (label) => {
        const r = await fetch('/api/keys', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-OpenPool': '1' },
            credentials: 'same-origin',
            body: JSON.stringify({ label }),
        });
        const data = await r.json().catch(() => ({}));
        return { status: r.status, ok: r.ok, data };
    }, label);
    if (!res.ok || !res.data || !res.data.key) {
        throw new Error('POST /api/keys: ' + ((res.data && res.data.detail) || ('HTTP ' + res.status)));
    }
    return { key: String(res.data.key), label };
}

async function keyStatus(key) {
    try {
        const r = await fetch('https://openpool.top/v1/models', {
            headers: { 'Authorization': 'Bearer ' + key },
            signal: AbortSignal.timeout(15000),
        });
        if (r.status === 200) return 'live';
        if (r.status === 401 || r.status === 403) return 'dead';
        return 'unknown';
    } catch { return 'unknown'; }
}

async function submitCode(page, code) {
    const otp = page.locator('input.otp').first();
    await otp.waitFor({ state: 'visible', timeout: 10000 });
    await otp.fill(String(code));
    const waitLogin = page.waitForResponse(r => {
        try { const u = new URL(r.url()); return u.pathname === '/api/login' && r.request().method() === 'POST'; }
        catch { return false; }
    }, { timeout: 20000 });
    await otp.press('Enter');
    const resp = await waitLogin.catch(() => null);
    if (!resp) throw new Error('POST /api/login не дождались');
    let data = null;
    try { data = await resp.json(); } catch {}
    if (!resp.ok()) throw new Error('POST /api/login ' + resp.status + ': ' + ((data && data.detail) || 'отказ'));
    return data;
}

async function main() {
    const label = String(process.argv[2] || '');
    if (!/^acct_[A-Za-z0-9_-]+$/.test(label)) throw new Error('Expected dashboard account label acct_<id>');
    const id = label.replace(/^acct_/, '');
    const mode = String(process.argv[3] || 'auto');
    const profileDir = path.join(PROFILES_DIR, label);
    const sessionFile = path.join(SESSIONS_DIR, label + '.json');
    const imported = readJson(sessionFile, null);
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });

    const context = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        channel: 'chrome',
        viewport: null,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: ['--window-size=620,1000', '--disable-blink-features=AutomationControlled'],
    });
    const page = context.pages()[0] || await context.newPage();
    try { await page.bringToFront(); raiseBrowserWindow(); } catch {}
    let closed = false;
    const done = new Promise(resolve => context.once('close', () => { closed = true; resolve(); }));

    let channel = DEFAULT_CHANNEL;
    let tgStarted = false;
    let loggedIn = false;
    let accountCache = null;

    const saveState = async ({ key, account, tgPhone } = {}) => {
        try {
            const storage = await context.storageState();
            const user = account && account.user || null;
            const rpm = user && user.rpm || null;
            const parallel = user && user.parallel || null;
            const cloud = {
                ...storage,
                seed: null,
                savedAt: new Date().toISOString(),
                openpoolAccount: account ? {
                    user: user ? { id: user.id, name: user.name, ref: user.ref, rpm, parallel } : null,
                    stats: account.stats || null,
                    keys: (account.keys || []).map(k => ({ id: k.id, label: k.label, hint: k.hint, created: k.created, used: k.used })),
                } : null,
                ...(tgPhone ? { openpoolTgPhone: tgPhone } : {}),
            };
            writeJsonSync(sessionFile, cloud);
            if (key) {
                const patch = {
                    api_key: key,
                    status: await keyStatus(key),
                    tgPhone: tgPhone || undefined,
                    tgLinked: tgPhone ? true : undefined,
                    rpm, parallel,
                    rank: rankLabel(rpm, parallel) || undefined,
                    lastLoginAt: new Date().toISOString(),
                };
                for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
                updatePoolRecord(id, patch);
                try {
                    fs.mkdirSync(path.dirname(SECRETS_FILE), { recursive: true });
                    writeJsonSync(SECRETS_FILE, {
                        apiKey: key,
                        ref: refCodes.code('openpool') || null,
                        tgPhone: tgPhone || null,
                        user: user ? { id: user.id, name: user.name, ref: user.ref, rpm, parallel } : null,
                        updatedAt: new Date().toISOString(),
                    });
                } catch (e) { console.log('OpenPool: ~/.secrets/openpool.json не записан: ' + e.message); }
                console.log(`OpenPool: ключ ${key.slice(0, 6)}…${key.slice(-6)} записан в пул (${id})${tgPhone ? ' · TG ' + tgPhone : ''}`);
            } else if (account) {
                updatePoolRecord(id, {
                    ...(tgPhone ? { tgPhone, tgLinked: true } : {}),
                    ...(rpm ? { rpm } : {}), ...(parallel ? { parallel } : {}),
                    ...(rankLabel(rpm, parallel) ? { rank: rankLabel(rpm, parallel) } : {}),
                    lastLoginAt: new Date().toISOString(),
                });
            }
            console.log('OpenPool: сессия сохранена в ' + path.relative(path.join(__dirname, '..'), sessionFile));
        } catch (e) { console.log('OpenPool: сохранение сессии: ' + e.message); }
    };

    const finishLogin = async (code, tgPhone) => {
        if (loggedIn || closed) return;
        try {
            await submitCode(page, code);
            loggedIn = true;
            console.log('OpenPool: вход выполнен, сессия в куках браузера');
            await sleep(1200);
            const acc = await pageAccount(context, page);
            if (!acc.ok) throw new Error('GET /api/account ' + acc.status + ': ' + (acc.data && acc.data.detail || '?'))
            accountCache = acc.data;
            const rec = poolRecord(id);
            let key = rec && /^op_[A-Za-z0-9_-]{10,}$/.test(String(rec.api_key || '')) ? String(rec.api_key) : null;
            if (!key) {
                const made = await createApiKey(page, accountCache);
                key = made.key;
                console.log(`OpenPool: создан API-ключ (${made.label})`);
                accountCache = (await pageAccount(context, page)).data || accountCache;
            } else {
                console.log('OpenPool: у записи уже есть ключ - использую его');
            }
            await saveState({ key, account: accountCache, tgPhone });
            console.log('OpenPool: готово. Ключ в пуле; активируй его кликом на вкладке (или он уже активный).');
        } catch (e) {
            console.log('OpenPool: ❌ вход/ключ: ' + e.message);
        }
    };

    const onGuardPost = async (data) => {
        if (tgStarted || loggedIn) return;
        tgStarted = true;
        const link = String(data && data.link || '');
        console.log('OpenPool: Guard пройден, ссылка Telegram: ' + (link || '(нет в ответе)'));
        if (!link) { console.log('OpenPool: в ответе /api/guard нет link - введи код из Telegram вручную'); tgStarted = false; return; }
        try {
            const res = await telegramLoginCode(link, { channel, log: console.log });
            console.log(`OpenPool: код из Telegram получен (${res.tgPhone}) - вхожу`);
            await finishLogin(res.code, res.tgPhone);
        } catch (e) {
            console.log('OpenPool: ❌ Telegram-автоматика: ' + e.message);
            console.log('OpenPool: можно открыть ссылку вручную в Telegram и ввести код в окне браузера.');
        }
    };

    context.on('response', async (resp) => {
        try {
            const u = new URL(resp.url());
            if (u.hostname !== 'openpool.top' || !u.pathname.startsWith('/api/guard')) return;
            if (resp.request().method() === 'GET' && resp.ok()) {
                const g = await resp.json().catch(() => null);
                if (g && g.channel) channel = String(g.channel);
                if (g && g.siteKey) console.log('OpenPool: Guard-задание получено, реши капчу в окне (4 фигуры + Turnstile).');
                return;
            }
            if (resp.request().method() === 'POST' && resp.ok()) {
                const g = await resp.json().catch(() => null);
                if (g && g.link && g.id) onGuardPost(g);
            }
        } catch {}
    });

    const refreshState = async () => {
        if (closed || loggedIn) return;
        try {
            const urls = context.pages().map(p => p.url());
            if (!urls.some(x => x.startsWith(ORIGIN + '/'))) return;
            const acc = await pageAccount(context, page);
            if (acc.ok && acc.data && acc.data.user) {
                loggedIn = true;
                accountCache = acc.data;
                console.log('OpenPool: профиль уже залогинен');
                const rec = poolRecord(id);
                let key = rec && /^op_[A-Za-z0-9_-]{10,}$/.test(String(rec.api_key || '')) ? String(rec.api_key) : null;
                const tgPhone = rec && rec.tgPhone || readJson(sessionFile, {}).openpoolTgPhone || null;
                if (!key) {
                    const made = await createApiKey(page, accountCache);
                    key = made.key;
                    console.log(`OpenPool: создан API-ключ (${made.label})`);
                    accountCache = (await pageAccount(context, page)).data || accountCache;
                }
                await saveState({ key, account: accountCache, tgPhone });
            }
        } catch {}
    };

    try {
        const existing = await context.cookies();
        const hasSite = existing.some(c => permittedHost(c.domain) && c.name && c.value && !/^(cf_clearance|__cf_bm|_cfuvid|cf_chl)/i.test(c.name));
        if (imported && !hasSite) {
            const used = await applyImportedSession(context, imported);
            if (used) console.log('OpenPool: импортированная сессия применена');
        }
        const url = ORIGIN + '/dashboard';
        const ref = refUrl(id);
        if (ref.includes('?ref=')) {
            // Сначала корень с рефкой: модуль сайта кладёт её в localStorage op-ref.
            await page.goto(ref, { waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(1200);
            console.log('OpenPool: рефка в localStorage: ' + await page.evaluate(() => { try { return localStorage.getItem('op-ref') || 'нет'; } catch { return 'нет'; } }).catch(() => '?'));
        }
        await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
        console.log('OpenPool: браузер открыт. Пройди капчу Guard в окне - Telegram-подписка, код и API-ключ дальше автоматически.');
        if (mode === 'register') console.log('OpenPool: режим регистрации - новый аккаунт заводится входом через Telegram-бота.');
        await refreshState();
        const watch = p => p.on('framenavigated', () => { refreshState().catch(() => {}); });
        context.pages().forEach(watch);
        context.on('page', watch);
        const timer = setInterval(() => { refreshState().catch(() => {}); }, 5000);
        process.once('SIGINT', () => { context.close().catch(() => {}); });
        process.once('SIGTERM', () => { context.close().catch(() => {}); });
        await done;
        clearInterval(timer);
    } finally {
        await context.close().catch(() => {});
    }
}

module.exports = { telegramLoginCode, extractStartToken, rankLabel };
if (require.main === module) main().catch(e => { console.error('OpenPool: ' + e.message); process.exitCode = 1; });
