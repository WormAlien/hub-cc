'use strict';
/*
 * gazai-routes.js — весь HTTP вкладки GAZAI одним входом.
 *
 * Зачем один вход. У gazai НЕТ New API-панели и нет Anthropic-тракта: это японская
 * Next.js image-SaaS поверх Gemini «Nano Banana» и gpt-image, где весь доступ — сессионная
 * кука Auth.js. Поэтому вкладка — не шлюз канона [[ADDING-A-GATEWAY]], а пульт над
 * ЛОКАЛЬНЫМ шимом (`gazai/gazai_shim.py`, OpenAI-форма `/v1/images/generations`), который
 * держит пул аккаунтов из `gazai/sessions/bank.jsonl`.
 *
 * Модуль — по прецеденту MEDIA/a6api: в большом файле остаётся ОДНА строка делегирования,
 * своих реестров вкладка не заводит. Сравнение пути идёт по pathname, чтобы `?query` не
 * пролетал мимо (грабля лестницы предикатов в transparent-proxy.js).
 *
 * 🪤 Реестр аккаунтов — не боевой bank.jsonl, а копия, которой владеет этот модуль: сам
 * шим переписывает bank целиком (`dead()`), и править его из дашборда параллельно значит
 * ловить потерянные обновления. Здесь bank у шима читается на старте, а списком управляет
 * дашборд.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROUTING = path.join(__dirname, '..');
const FOLDER = path.join(ROUTING, 'gazai');
const BANK_FILE = process.env.GAZAI_BANK || path.join(FOLDER, 'sessions', 'bank.jsonl');
const SESSIONS_FILE = process.env.GAZAI_SESSIONS_FILE || path.join(ROUTING, 'gazai-sessions.json');
const SHIM_PORT = Number(process.env.GAZAI_PORT || 20196);
const SHIM_SCRIPT = path.join(FOLDER, 'gazai_shim.py');
const PREFIX = '/__switch/api/gazai/';
// Стоимость картинки в кредитах площадки — по каталогу /api/base-models (замер 01.12).
// Нужна, чтобы показать «сколько картинок осталось», а не голые кредиты.
const MODEL_COST = {
    'gemini-3.1-flash-lite-image': 20,
    'gemini-3.1-flash-image-preview': 30,
    'gemini-nano-banana-2.1': 35,
    'gemini-3-pro-image-preview': 60,
    'gemini-2.5-flash-image': 20,
    'gpt-image-2': 100,
    'gpt-image-2.5-sunburst': 100,
    'gpt-image-2.5-flare': 100,
    'gpt-image-2.6-sunburst': 100,
    'gpt-image-2.6-flare': 100,
};

function json(res, code, body) {
    if (res.writableEnded) return;
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
}

function readBody(req, limit = 32768) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', c => {
            size += c.length;
            if (size > limit) { reject(new Error('тело больше лимита')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); }
            catch { reject(new Error('ожидается JSON')); }
        });
        req.on('error', reject);
    });
}

/* ── Изменение только с localhost и same-origin ───────────────────────────────
 * Тот же контракт, что у a6api-routes: панель можно открыть с Mac по loopback-пробросу,
 * и запись с чужого origin молча ломала бы пул. Читает — кто угодно локальный. */
function loopback(s) { return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1'; }
function canWrite(req) {
    if (!loopback(req.socket && req.socket.remoteAddress)) return false;
    const h = req.headers || {};
    if (typeof h.host !== 'string' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(h.host)) return false;
    let host;
    try { host = new URL((req.socket.encrypted ? 'https:' : 'http:') + '//' + h.host); } catch { return false; }
    if (h['sec-fetch-site'] !== undefined && h['sec-fetch-site'] !== 'same-origin') return false;
    if (h.origin !== undefined) {
        if (typeof h.origin !== 'string') return false;
        try { const o = new URL(h.origin); if (o.origin !== host.origin) return false; } catch { return false; }
    }
    return true;
}

/* ── Пул ─────────────────────────────────────────────────────────────────────
 * bank.jsonl — источник истины для шима (он и живёт с ним рядом). Запись атомарная:
 * шим читает файл на каждый pick() и переживёт подмену, а обрыв посреди записи — нет.
 * cookie у записи ровно одна и она secret: наружу отдаём только хвост. */
function loadBank() {
    const out = [];
    let raw = '';
    try { raw = fs.readFileSync(BANK_FILE, 'utf8'); } catch { return out; }
    for (const line of raw.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
            const a = JSON.parse(s);
            if (a && a.result === 'ok' && (a.session || (a.cookies && a.cookies.length))) out.push(a);
        } catch { /* битая строка — пропустить, а не ронять вкладку */ }
    }
    return out;
}

function saveBank(list) {
    fs.mkdirSync(path.dirname(BANK_FILE), { recursive: true });
    const tmp = `${BANK_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, list.map(a => JSON.stringify(a)).join('\n') + (list.length ? '\n' : ''), 'utf8');
    fs.renameSync(tmp, BANK_FILE);
}

function sessionOf(acc) {
    if (!acc) return null;
    if (acc.session) return acc.session;
    const c = (acc.cookies || []).find(c => c.name === '__Secure-authjs.session-token');
    return c ? c.value : null;
}

function publicAccount(i, acc) {
    const sess = sessionOf(acc) || '';
    return {
        index: i,
        email: acc.email || null,
        name: acc.name || null,
        created: acc.created || null,
        sessionTail: sess ? '…' + sess.slice(-6) : null,
        credits: typeof acc.credits === 'number' ? acc.credits : null,
        checkedAt: acc.checkedAt || null,
        // сколько картинок дешёвой модели осталось — грубая метрика жизни аккаунта
        imagesLeft: typeof acc.credits === 'number' ? Math.floor(acc.credits / MODEL_COST['gemini-3.1-flash-lite-image']) : null,
    };
}

/* ── Шим ─────────────────────────────────────────────────────────────────────
 * Поднимаем `python gazai_shim.py` отдельным процессом: шим stdlib-only и уже проверен
 * на площадке. Писать его логику второй раз в node — расхождение на первой правке. */
let shimPid = null;
let shimStarting = null;

function shimAlive() {
    return new Promise(resolve => {
        const req = http.request({ host: '127.0.0.1', port: SHIM_PORT, path: '/healthz', method: 'GET', timeout: 1500 }, r => {
            r.resume(); resolve(r.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.end();
    });
}

function spawnShim() {
    if (shimStarting) return shimStarting;
    shimStarting = (async () => {
        if (await shimAlive()) return { ok: true, already: true, port: SHIM_PORT };
        const { spawn } = require('child_process');
        const logFile = path.join(FOLDER, 'sessions', 'shim.log');
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        const out = fs.openSync(logFile, 'a');
        const child = spawn(process.env.PYTHON || 'python', [SHIM_SCRIPT], {
            cwd: FOLDER,
            env: { ...process.env, GAZAI_PORT: String(SHIM_PORT), GAZAI_BANK: BANK_FILE },
            detached: true,
            stdio: ['ignore', out, out],
            windowsHide: true,
        });
        child.unref();
        shimPid = child.pid;
        for (let i = 0; i < 20; i++) {
            await new Promise(r => setTimeout(r, 250));
            if (await shimAlive()) return { ok: true, pid: child.pid, port: SHIM_PORT };
        }
        return { ok: false, pid: child.pid, port: SHIM_PORT, error: 'шим не ответил на /healthz за 5 с, смотри sessions/shim.log' };
    })().finally(() => { shimStarting = null; });
    return shimStarting;
}

function fetchJson(url, method = 'GET', body = null, timeout = 15000) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const data = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
        const req = http.request({
            host: u.hostname, port: u.port, path: u.pathname + u.search, method, timeout,
            headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
        }, r => {
            const chunks = [];
            r.on('data', c => chunks.push(c));
            r.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try { parsed = JSON.parse(text); } catch { /* не JSON */ }
                resolve({ status: r.statusCode, json: parsed, text });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('таймаут шима')); });
        if (data) req.write(data);
        req.end();
    });
}

/* ── Ручки ──────────────────────────────────────────────────────────────────── */

async function handleSessions(req, res) {
    const list = loadBank();
    const alive = await shimAlive();
    json(res, 200, {
        ok: true,
        accounts: list.map((a, i) => publicAccount(i, a)),
        count: list.length,
        shim: { alive, port: SHIM_PORT },
    });
}

async function handleBalance(req, res) {
    // Кредиты читаются по одному аккаунту с площадки: /api/me/token-balance — дешёвая ручка.
    // Живёт в шиме (он же держит куки); без живого шима — честный unknown.
    const list = loadBank();
    const url = new URL(req.url, 'http://localhost');
    const only = url.searchParams.get('id');
    const targets = only != null ? [Number(only)] : list.map((_, i) => i);
    const out = [];
    for (const i of targets) {
        const acc = list[i];
        if (!acc) continue;
        try {
            const r = await fetchJson(`http://127.0.0.1:${SHIM_PORT}/__gazai/balance?i=${i}&session=${encodeURIComponent(sessionOf(acc) || '')}`, 'GET', null, 12000);
            const credits = r.json && typeof r.json.credits === 'number' ? r.json.credits : null;
            if (credits != null) { acc.credits = credits; acc.checkedAt = new Date().toISOString(); }
            out.push({ email: acc.email, credits, error: credits == null ? (r.json && r.json.error) || `HTTP ${r.status}` : null });
        } catch (e) {
            out.push({ email: acc.email, credits: null, error: e.message });
        }
    }
    if (out.some(x => x.credits != null)) saveBank(list);
    json(res, 200, { ok: true, results: out });
}

async function handleGenerate(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'генерация только с localhost' });
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return json(res, 400, { ok: false, error: 'нужен prompt' });
    const up = await spawnShim();
    if (!up.ok) return json(res, 502, { ok: false, error: up.error || 'шим не поднялся' });
    try {
        const r = await fetchJson(`http://127.0.0.1:${SHIM_PORT}/v1/images/generations`, 'POST', {
            model: String(body.model || 'gazai-banana-lite'),
            prompt,
            size: String(body.size || '1024x1024'),
            n: Math.max(1, Math.min(Number(body.n) || 1, 4)),
        }, 180000);
        json(res, r.status, { ok: r.status === 200, upstream: r.json, raw: r.status === 200 ? undefined : r.text.slice(0, 400) });
    } catch (e) {
        // шим отдаёт 180-секундный таймаут на картинку; сетевой обрыв — отдельная причина
        json(res, 502, { ok: false, error: e.message });
    }
}

async function handleStart(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'только с localhost' });
    const up = await spawnShim();
    json(res, up.ok ? 200 : 502, { ok: up.ok, ...up });
}

async function handleAdd(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'только с localhost' });
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    const session = String(body.session || '').trim();
    if (!/^[A-Za-z0-9._-]{20,}$/.test(session)) return json(res, 400, { ok: false, error: 'session-кука выглядит неверно' });
    const list = loadBank();
    if (list.some(a => sessionOf(a) === session)) return json(res, 409, { ok: false, error: 'такая сессия уже в пуле' });
    list.push({ email: String(body.email || '').trim() || null, name: null, session, result: 'ok', created: new Date().toISOString() });
    saveBank(list);
    json(res, 200, { ok: true, count: list.length });
}

async function handleDelete(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'только с localhost' });
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    const list = loadBank();
    const idx = Number(body.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return json(res, 404, { ok: false, error: 'аккаунта нет' });
    const [gone] = list.splice(idx, 1);
    saveBank(list);
    json(res, 200, { ok: true, removed: gone.email || null, count: list.length });
}

const ROUTES = {
    'GET /sessions': handleSessions,
    'GET /balance': handleBalance,
    'POST /generate': handleGenerate,
    'POST /start': handleStart,
    'POST /add': handleAdd,
    'POST /delete': handleDelete,
};

function handle(req, res) {
    if (!req.url || !req.url.startsWith(PREFIX)) return false;
    const pathname = req.url.split('?')[0].slice(PREFIX.length - 1);
    const fn = ROUTES[`${req.method} ${pathname}`];
    if (!fn) { json(res, 404, { ok: false, error: 'нет такой ручки' }); return true; }
    Promise.resolve(fn(req, res)).catch(e => json(res, 500, { ok: false, error: e.message }));
    return true;
}

/* ── Реестры для остальных потребителей ─────────────────────────────────────────────────
 * Пул виден менеджеру балансов и списку вкладок хаба. Изменение парка аккаунтов -
 * событие пула, но НЕ публикация моделей: тиры тут не выбираются.
 */
function poolEntries() {
    return loadBank().map((a, i) => ({ index: i, email: a.email || null, credits: a.credits ?? null }));
}

module.exports = { handle, canWrite, loadBank, saveBank, sessionOf, poolEntries, SHIM_PORT, BANK_FILE };
