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
// На Linux интерпретатор зовут `python3`: `spawn('python')` там ENOENT. Резолвер —
// lib/python-cmd.js, он же используется валидатором прокси ниже. Для отсоединённого
// шима (detached: true) на Windows берём pythonDetached(): venv-`python.exe` в режиме
// без консоли создаёт новую, и Windows 11 показывает её вкладкой в Windows Terminal
// (23.12.2026, вкладка «Default: …venv\Scripts\python.exe»).
const { pythonCmd, pythonDetached } = require('./python-cmd');
// 🪤 Быстрая копия фермы. Замер 03.12: 17–23 с на аккаунт против 110 с у эталона —
// один браузер на пачку вместо одного на аккаунт. Переключается переменной окружения,
// чтобы можно было вернуться на эталон без правки кода:
//   GAZAI_FARM=slow  -> gazai_farm.py (эталон, проверен, но медленный)
//   не задано        -> gazai_farm_fast.py
// Эталон всегда лежит в routing/gazai/versions/gazai_farm.working.py.
const FARM_FAST = path.join(FOLDER, 'gazai_farm_fast.py');
const FARM_SLOW = path.join(FOLDER, 'gazai_farm.py');
const FARM_SCRIPT = process.env.GAZAI_FARM === 'slow' ? FARM_SLOW : FARM_FAST;
const FARM_PID_FILE = path.join(FOLDER, 'sessions', 'autoreg.pid');
// 🪤 Свой файл прокси, НЕ общий `live-for-host.txt`. Тот делят семь вкладок
// (ak/ls/dc/tr/vn/rm/…), у каждой свой хост, и общий список означал бы, что прокси
// под aikeysapi идёт в регу gazai — то есть тот же адрес уже «засвечен» чужой
// площадкой. Здесь только выходы, проверенные живым HTTPS до gazai.ai.
const VALIDATOR_DIR = path.join(ROUTING, '..', 'tools', 'proxy-validator');
let PROXY_FILE = path.join(FOLDER, 'sessions', 'proxies.txt');
// Тестовый шов: регресс обязан смотреть на СВОЙ файл. Без него проба видит живой
// список вкладки и вместо ветки «ищу прокси» запускает настоящую ферму.
function __setProxyFileForTests(p) { if (process.env.NODE_ENV !== 'production') PROXY_FILE = p; }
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
            if (!a || a.result !== 'ok' || !(a.session || (a.cookies && a.cookies.length))) continue;
            // 🪤 Ферма кладёт баланс объектом (`balance: {balance: 100, free, paid}`), а не
            // числом. Без этого разбора пул показывал «кредиты ?» у свежего живого
            // аккаунта — кнопка «Сверить» переписывала бы то, что и так известно.
            if (a.credits == null && a.balance && typeof a.balance.balance === 'number') a.credits = a.balance.balance;
            out.push(a);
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

function spawnShim(opts = {}) {
    if (shimStarting) return shimStarting;
    shimStarting = (async () => {
        // 🪤 force — рестарт хаба обязан означать рестарт шима. Дети живут detached и
        // переживают рестарт дашборда на СТАРОМ коде: без force живой процесс читался
        // как «уже поднято», и правки шима (ротация, коды ошибок) не применялись до
        // ручного убийства порта. Наступал на это дважды 03.12.
        if (await shimAlive()) {
            if (!opts.force) return { ok: true, already: true, port: SHIM_PORT };
            await stopShim();
        }
        const { spawn } = require('child_process');
        const logFile = path.join(FOLDER, 'sessions', 'shim.log');
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        const out = fs.openSync(logFile, 'a');
        const child = spawn(pythonDetached(), [SHIM_SCRIPT], {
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

// Снять шим, чтобы пересоздать на новом коде. Убиваем по PID процесса, слушающего
// порт, а не по `shimPid`: после рестарта дашборда шим остался от ПРОШЛОГО запуска,
// и в нашей памяти pid'а нет вовсе — иначе имели бы два LISTENING на одном порту.
function stopShim() {
    return new Promise(resolve => {
        const { execSync } = require('child_process');
        let killed = 0;
        try {
            const out = execSync('netstat -ano', { encoding: 'utf8', timeout: 8000 });
            const pids = new Set();
            for (const line of out.split('\n')) {
                if (line.includes(':' + SHIM_PORT) && /LISTENING/i.test(line)) {
                    const m = line.trim().match(/(\d+)\s*$/);
                    if (m) pids.add(m[1]);
                }
            }
            for (const pid of pids) {
                try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', timeout: 8000 }); killed++; } catch { }
            }
        } catch { }
        shimPid = null;
        setTimeout(() => resolve({ ok: true, killed }), 600);
    });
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

/* ── Авторега ────────────────────────────────────────────────────────────────
 * Прецедент — uncensoredlabs: python-скрипт фермы, PID-файл, статус-опрос, стоп по PID.
 * Регистрация у gazai без капчи, verify-письмо приходит на IMAP за ~10 с, поэтому
 * аккаунт собирается сценарием без человека.
 *
 * 🪤 Донор почты — ПУЛ Google-аккаунтов хаба (`google/accounts.json`), а не хардкод
 * Gmail в env: у площадки проходит `+alias`, значит один живой ящик с паролем
 * приложения кормит сколько угодно регистраций. Без донора скрипт не стартует —
 * молча зарегистрировать «на you@gmail.com» и ждать письма бессмысленно.
 * 🪤 Интерпретатор: Camoufox живёт только в venv. Порядок — GAZAI_FARM_PYTHON →
 * venv рядом с фермой (routing/gazai/.venv) → venv фермы UncensoredLabs → PYTHON.
 * Системный python 3.14 на этой машине Camoufox НЕ имеет.
 */
/* ── Поиск прокси под gazai.ai ────────────────────────────────────────────────
 * Тот же валидатор, что у ak/ls/dc/tr: `find_for_host` скрапит открытые списки,
 * отсеивает нетуннелирующие и проверяет ЖИВОЙ HTTPS до целевого хоста, останавливаясь,
 * когда набрано нужное. Список публичных прокси живёт минуты, поэтому пересобирается
 * перед каждым прогоном.
 *
 * 🪤 Прокси выдаётся ПО ОДНОМУ на регу и не переиспользуется. Два аккаунта через один
 * выход — ровно то палево, которого избегаем; поэтому в ферму уходит файл, где адресов
 * не меньше, чем аккаунтов, а не голая строка.
 */
const findProxy = { proc: null, running: false, phase: '—', found: [], log: [], want: 0, error: null, exitCode: null, startedAt: null };

function findProxyPublic() {
    return { running: findProxy.running, phase: findProxy.phase, found: findProxy.found,
        log: findProxy.log.slice(-25), want: findProxy.want, error: findProxy.error,
        exitCode: findProxy.exitCode, startedAt: findProxy.startedAt };
}

function proxyLines() {
    try {
        return fs.readFileSync(PROXY_FILE, 'utf8').split(/\r?\n/).map(s => s.trim())
            .filter(s => s && !s.startsWith('#'));
    } catch { return []; }
}

// 🪤 Публичный прокси живёт минуты, а файл — нет. Замер 03.12: `proxies.txt` от 01.12
// содержал 12 строк, из них 1 живая, но проверка «строк >= аккаунтов» считала список
// полным и свежий скрап не запускался. Аккаунт садился на мёртвый адрес и падал
// по таймауту. Поэтому перед стартом прогоняем ЖИВУЮ пробу той же командой, что и
// ферма (`curl -x <proxy>` до публичного `/api/base-models`), и оставляем только
// отвечающие 200. Проба параллельная: 12 адресов — секунды, а не минуты.
function proxyAliveList(list, timeout = 12) {
    const { execFile } = require('child_process');
    const probe = (p) => new Promise((resolve) => {
        execFile('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-m', String(timeout),
            '-x', p, 'https://gazai.ai/api/base-models'],
            { timeout: (timeout + 6) * 1000, windowsHide: true },
            (err, stdout) => resolve(err ? null : (String(stdout).trim() === '200' ? p : null)));
    });
    return Promise.all(list.map(probe)).then(rs => rs.filter(Boolean));
}

function findProxyLaunch(want) {
    if (findProxy.running) return { ok: false, error: 'поиск прокси уже идёт' };
    const w = Math.max(1, Math.min(60, Number(want) || 10));
    const { spawn } = require('child_process');
    fs.mkdirSync(path.dirname(PROXY_FILE), { recursive: true });
    // 🪤 Валидатор пишет `--out` ЗАМЕНОЙ. Для добора это яд: ферма уже читает файл,
    // а старые живые адреса из него исчезают на каждом тике. Поэтому сначала — во
    // временный файл, потом долив к текущему списку (свежие впереди, дубли убраны).
    const TMP_OUT = `${PROXY_FILE}.new`;
    const proc = spawn(pythonCmd(), [
        '-u', '-m', 'proxy_scraper.find_for_host',
        '--host', 'gazai.ai', '--want', String(w), '--json', '--out', TMP_OUT,
        // 🔴 Путь пробы ОБЯЗАТЕЛЕН и не дефолтный. У `find_for_host` по умолчанию
        // `/api/status` — New API-ручка; у gazai её нет (замер 01.12: 404 с тела 18 КБ,
        // то есть HTML-страница ошибки). С дефолтом валидатор прогнал 10 736 адресов
        // и нашёл 0 живых при живых прокси. `/api/base-models` — публичный JSON 200.
        '--path', '/api/base-models',
    ], {
        cwd: VALIDATOR_DIR, windowsHide: true,
        // Консоль Windows по умолчанию cp1252 — русская строка лога валидатора
        // роняет прогон UnicodeEncodeError ещё до первой проверки.
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    Object.assign(findProxy, { proc, running: true, want: w, found: [], log: [], phase: 'запуск',
        error: null, exitCode: null, startedAt: new Date().toISOString() });
    let tail = '', jsonLine = null;
    const feed = chunk => {
        const lines = (tail + String(chunk)).split(/\r?\n/);
        tail = lines.pop();
        for (const l of lines) {
            const s = l.trim();
            if (!s) continue;
            if (s.startsWith('{')) { jsonLine = s; continue; }
            findProxy.log.push(s);
            if (findProxy.log.length > 120) findProxy.log.shift();
        }
    };
    proc.stdout.on('data', feed);
    proc.stderr.on('data', feed);
    proc.on('error', e => { findProxy.error = e.message; });
    proc.on('exit', code => {
        findProxy.running = false; findProxy.proc = null; findProxy.exitCode = code;
        let parsed = null;
        try { parsed = jsonLine ? JSON.parse(jsonLine) : null; } catch { /* не наш JSON */ }
        if (parsed && parsed.ok) {
            // Долив, а не замена: свежие впереди, старые следом, дубли убраны.
            // Замена выкинула бы адреса, которые ещё не истратил текущий прогон.
            let merged = [];
            try {
                const fresh = fs.readFileSync(TMP_OUT, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                const old = proxyLines();
                merged = [...new Set([...fresh, ...old])].slice(0, 120);
                fs.writeFileSync(PROXY_FILE, merged.join('\n') + '\n', 'utf8');
                fs.unlinkSync(TMP_OUT);
            } catch (e) {
                findProxy.error = `список найден, но в файл не записан: ${e.message}`;
            }
            findProxy.found = parsed.proxies || [];
            findProxy.phase = `готово: ${parsed.found || findProxy.found.length} живых, в файле ${merged.length}`;
        } else {
            findProxy.error = (parsed && parsed.error) || 'валидатор не отдал результат';
            findProxy.phase = 'ошибка';
        }
    });
    return { ok: true, want: w };
}

/* ── Фоновый добор прокси под прогоном ────────────────────────────────────────
 * Прецедент — AIKeysAPI (`akRefillTick`): тик, «запас», долив, остановка вместе с
 * прогоном. Нужен потому, что публичный прокси живёт минуты: за 5 аккаунтов gazai
 * съел ~20 адресов (замер 01.12), и второй половине пачки выхода просто не хватало.
 *
 * Отличия от ak-версии, обе вынужденные:
 *   1. Считаем не `describe().count` общего пула, а свой файл — gazai не участвует в
 *      общем пуле хаба (`proxy-pool.json`), у него собственный список под свой хост.
 *   2. Сколько адресов уже съедено, знает ферма, а не мы: она тратит до 6 попыток на
 *      аккаунт. Поэтому «сколько осталось» считаем по числу живых адресов на диске и
 *      по остатку аккаунтов с запасом, а не по номеру текущего аккаунта.
 */
const REFILL_TICK_MS = 45_000;
const REFILL_RESERVE = 8;      // сколько адресов держим сверх остатка аккаунтов

const refill = { timer: null, reason: null, runs: 0, live: null };

function refillStop(why) {
    if (refill.timer) clearInterval(refill.timer);
    refill.timer = null;
    if (why) refill.reason = why;
}

function refillTick() {
    if (!autoreg.running) { refillStop('прогон завершён'); return; }
    if (findProxy.running) { refill.reason = 'поиск уже идёт'; return; }
    if (!autoreg.usesProxy) { refill.reason = 'прогон без прокси'; return; }

    const live = proxyLines().length;
    refill.live = live;

    // Аккаунтов ещё впереди: всего минус те, что ферма уже отработала.
    const total = Number(autoreg.count || 0);
    const done = (autoreg.stdout || []).filter(l => /"result":/.test(l)).length;
    const remaining = Math.max(1, total - done);
    // 🪤 Запас считается в адресах, а не в аккаунтах: один аккаунт может сжечь до шести
    // мёртвых прокси, прежде чем найдёт живой. Без коэффициента добор вечно «догоняет».
    const need = remaining * 2 + REFILL_RESERVE;

    if (live >= need) {
        refill.reason = `запас есть: живых ${live}, нужно ${need}`;
        return;
    }
    const want = Math.max(4, Math.min(40, need - live));
    refill.runs++;
    refill.reason = `доливаю ${want}: живых ${live}, нужно ${need}`;
    const r = findProxyLaunch(want);
    if (!r.ok) refill.reason = `запуск не удался: ${r.error}`;
}

function refillStart() {
    if (refill.timer) return;
    refill.runs = 0;
    refillTick();
    refill.timer = setInterval(refillTick, REFILL_TICK_MS);
}

function refillPublic() {
    return { active: !!refill.timer, reserve: REFILL_RESERVE, reason: refill.reason, runs: refill.runs, live: refill.live };
}

const autoreg = { proc: null, pid: null, running: false, startedAt: null, count: 0, stdout: [], stderr: [], exitCode: null, stage: null, usesProxy: false };

function autoregPublic() {
    return { running: autoreg.running, pid: autoreg.pid, startedAt: autoreg.startedAt, count: autoreg.count,
        stdout: autoreg.stdout.slice(-40), stderr: autoreg.stderr.slice(-20), exitCode: autoreg.exitCode, stage: autoreg.stage,
        usesProxy: autoreg.usesProxy, refill: refillPublic(), proxyLive: proxyLines().length };
}

function farmPython() {
    const fallback = pythonCmd();
    const cands = [
        process.env.GAZAI_FARM_PYTHON,
        path.join(FOLDER, '.venv', 'Scripts', 'python.exe'),
        path.join(FOLDER, '.venv', 'bin', 'python'),
        path.join(ROUTING, '..', 'uncensoredlabs', 'farm', '.venv', 'Scripts', 'python.exe'),
        path.join(ROUTING, '..', 'uncensoredlabs', 'farm', '.venv', 'bin', 'python'),
        process.env.PYTHON,
        fallback,
    ].filter(Boolean);
    for (const c of cands) {
        if (c === fallback || fs.existsSync(c)) return c;
    }
    return fallback;
}

function mailDonorSync() {
    // Кандидаты: env (ручное переопределение) → пул Google. Личный ящик владельца
    // (kind: personal) идёт последним.
    const pool = [];
    try {
        const raw = fs.readFileSync(path.join(ROUTING, '..', 'google', 'accounts.json'), 'utf8');
        const doc = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
        const arr = Array.isArray(doc) ? doc : (doc.accounts || []);
        for (const a of arr) if (a && a.email && a.appPassword) pool.push({ email: a.email, appPassword: a.appPassword, personal: a.kind === 'personal' });
    } catch { /* пула нет — останется только env */ }
    pool.sort((a, b) => Number(a.personal) - Number(b.personal));
    if (process.env.GAZAI_GMAIL && process.env.GAZAI_GPASS) {
        pool.unshift({ email: process.env.GAZAI_GMAIL, appPassword: process.env.GAZAI_GPASS });
    }
    return pool;
}

/**
 * 🪤 Проверять донора ВХОДОМ, а не наличием поля. Замер 01.12: в пуле лежали два
 * аккаунта, у одного appPassword пуст, у другого — отозванный, и ферма проходила
 * регистрацию, но не могла прочитать verify-письмо (`no_verify`). Годный нашёлся
 * третий. Один короткий IMAP-логин отсекает это за секунды.
 */
async function mailDonor(only = null) {
    let cands = mailDonorSync();
    // Явный выбор с вкладки: донор по email идёт первым, остальные — фолбэк.
    if (only) {
        const first = cands.filter(c => c.email.toLowerCase() === String(only).toLowerCase());
        cands = [...first, ...cands.filter(c => c.email.toLowerCase() !== String(only).toLowerCase())];
    }
    if (!cands.length) return { donor: null, tried: [] };
    const py = farmPython();
    const tried = [];
    for (const c of cands) {
        const ok = await new Promise(resolve => {
            const { spawn } = require('child_process');
            const code = 'import imaplib,sys\ntry:\n M=imaplib.IMAP4_SSL("imap.gmail.com",993);M.login(sys.argv[1],sys.argv[2]);M.logout();print("OK")\nexcept Exception as e: print("NO",type(e).__name__)\n';
            const p = spawn(py, ['-c', code, c.email, c.appPassword], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
            let out = '';
            p.stdout.on('data', d => { out += d; });
            const t = setTimeout(() => { try { p.kill(); } catch { } resolve(false); }, 20000);
            p.on('exit', () => { clearTimeout(t); resolve(/OK/.test(out)); });
            p.on('error', () => { clearTimeout(t); resolve(false); });
        });
        tried.push({ email: c.email, imap: ok });
        if (ok) return { donor: c, tried };
    }
    return { donor: null, tried };
}

async function handleAutoregStart(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'только с localhost' });
    let body = {};
    try { body = await readBody(req); } catch { /* тело необязательно */ }
    if (autoreg.running && autoreg.proc) return json(res, 409, { ok: false, error: 'авторега уже идёт', ...autoregPublic() });
    if (!fs.existsSync(FARM_SCRIPT)) return json(res, 404, { ok: false, error: 'gazai_farm.py не найден: ' + FARM_SCRIPT });

    // ── Настройки прогона ────────────────────────────────────────────────────
    // Все четыре поля приходят с вкладки. Дефолты подобраны под «не палиться»:
    // прокси включён, адресов берём с запасом, пауза между аккаунтами есть.
    const count = Math.max(1, Math.min(50, Number(body.count) || 5));
    const start = Math.max(0, Number(body.start) || 10);
    const useProxy = body.proxy !== false;
    const wantProxies = Math.max(count, Math.min(60, Number(body.proxyCount) || count));
    const headless = body.headless !== false;
    const askDonor = body.donor ? String(body.donor) : null;

    // 🔴 Без прокси прогон разрешён только явным согласием: аккаунты с домашнего IP —
    // ровно то палево, от которого уходим, и молча так делать нельзя.
    if (!useProxy && body.allowDirect !== true) {
        return json(res, 409, {
            ok: false,
            error: 'прокси выключен. Пачка с домашнего IP — это палево: включи прокси или явно разреши allowDirect.',
        });
    }

    let proxyList = [];
    if (useProxy) {
        // 🪤 Файл НЕ доказывает, что прокси жив: 03.12 в `proxies.txt` от 01.12 лежало
        // 12 строк, из которых отвечал 1. Прежняя проверка «строк >= аккаунтов»
        // считала список полным, свежий скрап не запускался, и ферма сажала аккаунт
        // на мёртвый адрес. Поэтому сначала ЖИВАЯ проба, и только её результат идёт
        // в дело. Это несколько секунд (проба параллельная, curl -m 12).
        const onDisk = proxyLines();
        const live = onDisk.length ? await proxyAliveList(onDisk) : [];
        if (live.length < onDisk.length) {
            console.log(`gazai: живых прокси ${live.length} из ${onDisk.length} в файле`);
        }
        proxyList = live;
        // Список публичных прокси живёт минуты: если живых меньше, чем аккаунтов,
        // ищем свежие ДО старта фермы, иначе аккаунты пойдут напрямую хвостом.
        if (proxyList.length < count) {
            if (findProxy.running) {
                return json(res, 409, { ok: false, error: 'идёт поиск прокси, дождись его и запусти снова' });
            }
            const launched = findProxyLaunch(wantProxies);
            return json(res, 202, {
                ok: true, pending: 'proxies',
                message: `живых прокси ${proxyList.length} из ${onDisk.length} на ${count} аккаунтов — ищу свежие, запущу авторегу сам`,
                ...findProxyPublic(),
            });
        }
        proxyList = proxyList.slice(0, count);
    }

    // 🪤 Донора-ящика больше нет. Каждый аккаунт получает СВОЙ временный @gmail.com
    // от SmailPro (`uc_mail_smailpro.py`), ферма поднимает ящик сама. Свой IMAP-пул
    // и пароли приложений ушли: они отзываются, и прогон вставал на `no_verify`.
    const { spawn } = require('child_process');
    fs.mkdirSync(path.dirname(FARM_PID_FILE), { recursive: true });

    // В ферму уходит ФАЙЛ прокси на этот прогон: адрес обязан быть свой у каждого
    // аккаунта, и ферма раздаёт их по одному.
    let proxyFileForRun = null;
    if (useProxy) {
        proxyFileForRun = path.join(FOLDER, 'sessions', `proxies-run-${Date.now()}.txt`);
        fs.writeFileSync(proxyFileForRun, proxyList.join('\n') + '\n', 'utf8');
    }

    const args = ['-u', FARM_SCRIPT, String(count), String(start)];
    const proc = spawn(farmPython(), args, {
        cwd: FOLDER,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            ...process.env,
            PYTHONIOENCODING: 'utf-8',
            GAZAI_BANK: BANK_FILE,
            GAZAI_PROXIES: proxyFileForRun || '',
            GAZAI_NO_PROXY: useProxy ? '0' : '1',
            GAZAI_HEADLESS: headless ? '1' : '0',
        },
    });
    fs.writeFileSync(FARM_PID_FILE, String(proc.pid));
    Object.assign(autoreg, { proc, pid: proc.pid, running: true, startedAt: new Date().toISOString(),
        count, stdout: [], stderr: [], exitCode: null, stage: 'запуск', usesProxy: useProxy,
        settings: { count, start, proxy: useProxy, proxies: proxyList.length, headless } });

    const push = (which, chunk) => {
        for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
            (which === 'out' ? autoreg.stdout : autoreg.stderr).push(line);
            const arr = which === 'out' ? autoreg.stdout : autoreg.stderr;
            if (arr.length > 200) arr.shift();
            const m = /"result":\s*"([a-z_]+)/.exec(line);
            if (m) autoreg.stage = m[1] === 'ok' ? 'аккаунт готов' : 'провал: ' + m[1];
            else if (/^\S*прокси:\s*(\d+)/.test(line)) autoreg.stage = 'прокси готовы';
            else if (/ящик /.test(line)) autoreg.stage = 'ящик получен';
            else if (/DONE/.test(line)) autoreg.stage = 'финиш';
        }
    };
    proc.stdout.on('data', c => push('out', c));
    proc.stderr.on('data', c => push('err', c));
    proc.on('exit', code => {
        Object.assign(autoreg, { running: false, exitCode: code, stage: `завершён code=${code}` });
        refillStop('прогон завершён');
        try { if (proxyFileForRun) fs.unlinkSync(proxyFileForRun); } catch { /* уже нет */ }
        try { fs.unlinkSync(FARM_PID_FILE); } catch { /* уже нет */ }
    });
    if (useProxy) refillStart();
    json(res, 200, { ok: true, mail: 'smailpro: временный gmail на каждый аккаунт', ...autoregPublic() });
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

/* ── Прокси и доноры: состояния для настроек на вкладке ─────────────────────── */

function handleProxies(req, res) {
    const list = proxyLines();
    // Адреса отдаём с маской логина/пароля: прокси с кредом — это секрет, а вкладке
    // для выбора и счёта достаточно host:port.
    json(res, 200, {
        ok: true,
        count: list.length,
        file: PROXY_FILE,
        proxies: list.map(p => String(p).replace(/\/\/[^@/]*@/, '//…@')),
        find: findProxyPublic(),
    });
}

async function handleFindProxy(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'только с localhost' });
    let body = {};
    try { body = await readBody(req); } catch { /* тело необязательно */ }
    const launched = findProxyLaunch(body.want || 10);
    if (!launched.ok) return json(res, 409, { ok: false, error: launched.error, ...findProxyPublic() });
    json(res, 202, { ok: true, ...findProxyPublic() });
}

function handleFindProxyStatus(req, res) {
    json(res, 200, { ok: true, count: proxyLines().length, ...findProxyPublic() });
}

/** Состояние фонового добора прокси (для UI). */
function handleAutoregStatus(req, res) {
    json(res, 200, { ok: true, ...autoregPublic() });
}

async function handleAutoregStop(req, res) {
    if (!canWrite(req)) return json(res, 403, { ok: false, error: 'только с localhost' });
    try {
        if (autoreg.proc && autoreg.running) autoreg.proc.kill();
        try { const pid = Number(fs.readFileSync(FARM_PID_FILE, 'utf8').trim()); if (pid) process.kill(pid); } catch { /* нет файла */ }
        refillStop('остановлено вручную');
        json(res, 200, { ok: true, stopped: true, ...autoregPublic() });
    } catch (e) { json(res, 500, { ok: false, error: e.message }); }
}


function handleRefillState(req, res) {
    json(res, 200, { ok: true, proxyLive: proxyLines().length, ...refillPublic() });
}

/** Доноры почты для выпадашки: без паролей, только «годен/не годен» ещё не знаем. */
function handleDonors(req, res) {
    json(res, 200, {
        ok: true,
        donors: mailDonorSync().map(d => ({ email: d.email, personal: !!d.personal })),
    });
}

// 🎛 «Что будет, если нажать»: цена модели, баланс выбранного аккаунта и вердикт.
// Кредитов не тратит. Вкладка дёргает это при смене модели/аккаунта, чтобы человек
// видел «не хватит» ДО запроса, а не ловил 402 после.
async function handlePlan(req, res) {
    const up = await spawnShim();
    if (!up.ok) return json(res, 502, { ok: false, error: up.error || 'шим не поднялся' });
    const u = new URL(req.url, 'http://x');
    const qs = new URLSearchParams();
    for (const k of ['model', 'i', 'account']) {
        const v = u.searchParams.get(k);
        if (v) qs.set(k, v);
    }
    try {
        const r = await fetchJson(`http://127.0.0.1:${SHIM_PORT}/__gazai/plan?${qs}`, 'GET', null, 30000);
        json(res, r.status, r.json || { ok: false, error: 'плохой ответ шима' });
    } catch (e) {
        json(res, 502, { ok: false, error: e.message });
    }
}

const ROUTES = {
    'GET /sessions': handleSessions,
    'GET /plan': handlePlan,
    'GET /balance': handleBalance,
    'POST /generate': handleGenerate,
    'POST /start': handleStart,
    'POST /add': handleAdd,
    'POST /delete': handleDelete,
    'POST /autoreg/start': handleAutoregStart,
    'GET /autoreg/status': handleAutoregStatus,
    'POST /autoreg/stop': handleAutoregStop,
    'GET /proxies': handleProxies,
    'POST /proxies/find': handleFindProxy,
    'GET /proxies/status': handleFindProxyStatus,
    'GET /refill': handleRefillState,
    'GET /donors': handleDonors,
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

module.exports = { handle, canWrite, loadBank, saveBank, sessionOf, poolEntries, spawnShim, stopShim, shimAlive, SHIM_PORT, BANK_FILE, __setProxyFileForTests };
