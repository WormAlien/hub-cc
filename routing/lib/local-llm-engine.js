'use strict';
/*
 * local-llm-engine.js - реестр локальных LLM-движков, адаптер Strata, мониторинг RAM/VRAM
 * и управление процессом (:20333) и локальным шлюзом хаба (:20332).
 *
 * Архитектура под расширение:
 *   ADAPTERS.strata          - управляемый движок Strata (/health, /metrics, /slots, /load, /unload)
 *   ADAPTERS['openai-compat'] - любой внешний локальный сервер (llama.cpp, vLLM, LM Studio)
 *
 * Жизненный цикл:
 *   - Холодный старт хаба: Strata НЕ запускается сама (бережём 32 ГБ RAM и игры).
 *   - Рестарт хаба (`restart`): Strata помечена `respawn: false` в lifecycle, поэтому
 *     загруженная в память модель переживает перезагрузку дашборда.
 *   - Остановка из HUB.bat (`stop`): гасит и шлюз :20332, и управляемый процесс Strata :20333.
 *   - Жёсткая пауза: `POST /unload` освобождает RAM/VRAM у Strata, а флаг `paused: true`
 *     в `routing/local-llm.json` заставляет прокси :20332 мгновенно отвечать
 *     `503 Локальная LLM на паузе`, не давая случайному запросу агента загрузить модель обратно.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const durable = require('./durable-write.js');

const ROUTING = path.resolve(__dirname, '..');
const ROOT = path.resolve(ROUTING, '..');
const IS_WIN = process.platform === 'win32';

const DEFAULT_PROXY_PORT = Number(process.env.LOCAL_LLM_PROXY_PORT || 20332);
const DEFAULT_STRATA_PORT = Number(process.env.LOCAL_LLM_ENGINE_PORT || 20333);
const DEFAULT_STATE_FILE = process.env.LOCAL_LLM_STATE_FILE || path.join(ROUTING, 'local-llm.json');
const DEFAULT_LOG_DIR = process.env.LOCAL_LLM_LOG_DIR || path.join(ROOT, 'logs', 'hub');
const PAUSED_ERROR_CODE = 'local_llm_paused';
const PAUSED_ERROR_MESSAGE = 'Локальная LLM на паузе. Нажмите «Вернуть модель» на вкладке «Локальные LLM» (:8200).';

const PRESETS = Object.freeze([
    Object.freeze({
        id: 'sc117-iq3-xxs',
        label: 'Qwen4-35B-A3B · SC117 IQ3_XXS (15.5 ГБ + PLE)',
        modelId: 'qwen4-35b-sc117-iq3-xxs',
        displayName: 'Qwen4 35B Local (SC117)',
        strataFamily: 'qwen4-35b-a3b',
        strataModel: 'GSQ-RCO-IQ3_XXS-abliterated',
        diskGb: 37.3,
        ramBudgetGb: 18,
        vramBudgetGb: 7.0,
        vramReserveMib: 1024,
        contextTokens: 65536,
        kvMode: 'int8',
        hint: 'Гибрид VRAM + RAM под RTX 2080 Ti (11 ГБ) и 32 ГБ ОЗУ (E:/Strata/data)',
    }),
    Object.freeze({
        id: 'qwen4-35b-q4-km',
        label: 'Qwen4-35B-A3B · UD-Q4_K_M (35.2 ГБ · тяжёлый)',
        modelId: 'qwen4-35b-q4-km',
        displayName: 'Qwen4 35B Local (Q4_K_M)',
        strataFamily: 'qwen4-35b-a3b',
        strataModel: 'UD-Q4_K_M',
        diskGb: 35.2,
        ramBudgetGb: 28,
        vramBudgetGb: 8.5,
        vramReserveMib: 1024,
        contextTokens: 32768,
        kvMode: 'k8v4',
        hint: 'Требует почти всей свободной RAM на 32 ГБ машине',
    }),
    Object.freeze({
        id: 'custom',
        label: 'Своя модель / профиль',
        modelId: 'strata',
        displayName: 'Local LLM',
        strataFamily: '',
        strataModel: '',
        diskGb: 0,
        ramBudgetGb: 16,
        vramBudgetGb: 6.0,
        vramReserveMib: 1024,
        contextTokens: 65536,
        kvMode: 'int8',
        hint: 'Произвольный ID модели и команда/адрес локального сервера',
    }),
]);

function defaultEndpoint() {
    const preset = PRESETS[0];
    return {
        id: 'ep_strata_main',
        engine: 'strata',
        presetId: preset.id,
        displayName: preset.displayName,
        modelId: preset.modelId,
        wireModel: '',
        port: DEFAULT_STRATA_PORT,
        baseUrl: `http://127.0.0.1:${DEFAULT_STRATA_PORT}/v1`,
        protocol: 'messages',
        apiKey: '',
        contextTokens: preset.contextTokens,
        outputTokens: 32000,
        ramBudgetGb: preset.ramBudgetGb,
        vramBudgetGb: preset.vramBudgetGb,
        vramReserveMib: preset.vramReserveMib,
        kvMode: preset.kvMode,
        idleUnloadSec: 0,
        executable: '',
        configPath: '',
        ggufDir: '',
        extraArgs: '',
        managed: true,
    };
}

function defaultState() {
    const ep = defaultEndpoint();
    return {
        version: 1,
        activeId: ep.id,
        paused: false,
        pausedAt: null,
        proxyPort: DEFAULT_PROXY_PORT,
        runtime: {
            pid: 0,
            port: ep.port,
            endpointId: ep.id,
            executable: '',
            startedAt: null,
        },
        endpoints: [ep],
    };
}

function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n * 10) / 10));
}

function cleanModelId(value, fallback = 'qwen4-35b-sc117-iq3-xxs') {
    let raw = String(value || '').trim();
    if (raw.toLowerCase().startsWith('local/')) raw = raw.slice(6);
    if (!raw || /\s|[\x00-\x1f\x7f]/u.test(raw) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(raw)) {
        return fallback;
    }
    return raw;
}

function trimTrailingSlashes(text) {
    let out = String(text || '');
    while (out.endsWith('/')) out = out.slice(0, -1);
    return out;
}

function normalizeLoopbackBaseUrl(rawUrl, fallbackPort = DEFAULT_STRATA_PORT) {
    const text = String(rawUrl || '').trim();
    const fallback = `http://127.0.0.1:${fallbackPort}/v1`;
    if (!text) return fallback;
    try {
        const u = new URL(text);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
        return trimTrailingSlashes(u.toString());
    } catch {
        return fallback;
    }
}

function portFromBaseUrl(baseUrl, fallback = DEFAULT_STRATA_PORT) {
    try {
        const u = new URL(baseUrl);
        const p = Number(u.port);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
    } catch { /* ignore */ }
    return fallback;
}

function isDefaultLoopbackV1(rawUrl) {
    if (!rawUrl) return true;
    try {
        const u = new URL(String(rawUrl).trim());
        const host = u.hostname.toLowerCase();
        const pathname = trimTrailingSlashes(u.pathname);
        return (host === '127.0.0.1' || host === 'localhost') && pathname === '/v1';
    } catch {
        return false;
    }
}

function normalizeEndpoint(raw, index = 0) {
    const base = defaultEndpoint();
    const src = raw && typeof raw === 'object' ? raw : {};
    const engine = src.engine === 'openai-compat' ? 'openai-compat' : 'strata';
    const preset = PRESETS.find(p => p.id === src.presetId) || PRESETS[0];
    const port = clampInt(src.port ?? portFromBaseUrl(src.baseUrl, base.port), 1024, 65535, base.port);
    let baseUrl = normalizeLoopbackBaseUrl(src.baseUrl, port);
    if (isDefaultLoopbackV1(src.baseUrl)) {
        baseUrl = `http://127.0.0.1:${port}/v1`;
    }
    const protocol = ['messages', 'chat', 'responses'].includes(src.protocol) ? src.protocol : 'messages';
    const kvMode = ['int8', 'k8v4', 'q4_0'].includes(src.kvMode) ? src.kvMode : base.kvMode;
    const id = typeof src.id === 'string' && /^[A-Za-z0-9_.-]{2,64}$/.test(src.id)
        ? src.id
        : `ep_local_${index + 1}`;
    const modelId = cleanModelId(src.modelId, preset.modelId || base.modelId);
    const displayName = String(src.displayName || '').trim().slice(0, 120) || preset.displayName || modelId;
    return {
        id,
        engine,
        presetId: preset.id,
        displayName,
        modelId,
        wireModel: String(src.wireModel || '').trim().slice(0, 140),
        port,
        baseUrl,
        protocol,
        apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim().slice(0, 512) : '',
        contextTokens: clampInt(src.contextTokens, 2048, 1048576, preset.contextTokens || base.contextTokens),
        outputTokens: clampInt(src.outputTokens, 256, 131072, base.outputTokens),
        ramBudgetGb: clampFloat(src.ramBudgetGb, 1, 512, preset.ramBudgetGb || base.ramBudgetGb),
        vramBudgetGb: clampFloat(src.vramBudgetGb, 0, 128, preset.vramBudgetGb || base.vramBudgetGb),
        vramReserveMib: clampInt(src.vramReserveMib, 0, 32768, preset.vramReserveMib || base.vramReserveMib),
        kvMode,
        idleUnloadSec: clampInt(src.idleUnloadSec, 0, 86400, 0),
        executable: String(src.executable || '').trim().slice(0, 520),
        configPath: String(src.configPath || '').trim().slice(0, 520),
        ggufDir: String(src.ggufDir || '').trim().slice(0, 520),
        extraArgs: String(src.extraArgs || '').trim().slice(0, 600),
        managed: src.managed !== undefined ? !!src.managed : engine === 'strata',
    };
}

function normalizeState(doc) {
    const fallback = defaultState();
    if (!doc || typeof doc !== 'object') return fallback;
    const rawList = Array.isArray(doc.endpoints) && doc.endpoints.length ? doc.endpoints : fallback.endpoints;
    const seen = new Set();
    const endpoints = [];
    for (const [idx, item] of rawList.entries()) {
        const ep = normalizeEndpoint(item, idx);
        if (seen.has(ep.id)) ep.id = `${ep.id}_${idx + 1}`;
        seen.add(ep.id);
        endpoints.push(ep);
    }
    const activeId = endpoints.some(e => e.id === doc.activeId) ? doc.activeId : endpoints[0].id;
    const active = endpoints.find(e => e.id === activeId) || endpoints[0];
    const rt = doc.runtime && typeof doc.runtime === 'object' ? doc.runtime : {};
    return {
        version: 1,
        activeId,
        paused: doc.paused === true,
        pausedAt: typeof doc.pausedAt === 'string' ? doc.pausedAt : null,
        proxyPort: clampInt(doc.proxyPort, 1024, 65535, DEFAULT_PROXY_PORT),
        runtime: {
            pid: Number.isInteger(Number(rt.pid)) && Number(rt.pid) > 0 ? Number(rt.pid) : 0,
            port: clampInt(rt.port, 1024, 65535, active.port),
            endpointId: typeof rt.endpointId === 'string' ? rt.endpointId : active.id,
            executable: typeof rt.executable === 'string' ? rt.executable : '',
            startedAt: typeof rt.startedAt === 'string' ? rt.startedAt : null,
        },
        endpoints,
    };
}

function readState(stateFile = DEFAULT_STATE_FILE) {
    try {
        const raw = fs.readFileSync(stateFile, 'utf8');
        const parsed = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
        return normalizeState(parsed);
    } catch {
        return defaultState();
    }
}

function writeState(nextState, stateFile = DEFAULT_STATE_FILE) {
    const normalized = normalizeState(nextState);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const lf = String.fromCharCode(10);
    durable.writeAtomic(stateFile, Buffer.from(JSON.stringify(normalized, null, 2) + lf, 'utf8'));
    return normalized;
}

function publicEndpoint(ep) {
    if (!ep) return null;
    const { apiKey, ...rest } = ep;
    return {
        ...rest,
        hasApiKey: Boolean(apiKey && apiKey.length > 0),
        apiKeyMask: apiKey ? (apiKey.length <= 6 ? '***' : `${apiKey.slice(0, 3)}…${apiKey.slice(-3)}`) : '',
        canonicalId: `local/${ep.modelId}`,
    };
}

function detectStrataInstallation({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
    const candidates = [];
    if (env.STRATA_BIN) candidates.push(env.STRATA_BIN);
    const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
        if (platform === 'win32') {
            candidates.push(path.join(dir, 'strata.exe'), path.join(dir, 'strata.cmd'), path.join(dir, 'strata.bat'));
        } else {
            candidates.push(path.join(dir, 'strata'));
        }
    }
    if (platform === 'win32') {
        const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
        const progFiles = env.ProgramFiles || 'C:/Program Files';
        candidates.push(
            path.join(localApp, 'Strata', 'terminal', 'current', 'bin', 'strata.cmd'),
        path.win32.join('E:', 'Strata', 'terminal', 'current', 'bin', 'strata.cmd'),
        path.win32.join('D:', 'Strata', 'terminal', 'current', 'bin', 'strata.cmd'),
        path.join(localApp, 'Programs', 'Strata', 'strata.exe'),
            path.join(localApp, 'Programs', 'Strata', 'Strata.exe'),
            path.join(localApp, 'Strata', 'strata.exe'),
            path.join(localApp, 'Strata', 'bin', 'strata.exe'),
            path.join(progFiles, 'Strata', 'strata.exe'),
            path.win32.join('D:', 'Strata', 'strata.exe'),
            path.win32.join('D:', 'Strata', 'START-HERE.bat'),
            path.win32.join('E:', 'Strata', 'strata.exe'),
            path.win32.join('E:', 'Strata', 'START-HERE.bat'),
        );
    } else {
        candidates.push(
            path.join(home, '.local', 'bin', 'strata'),
            path.join(home, '.strata', 'bin', 'strata'),
            '/usr/local/bin/strata',
        );
    }
    const seen = new Set();
    for (const file of candidates) {
        if (!file || seen.has(file)) continue;
        seen.add(file);
        try {
            if (fs.existsSync(file) && fs.statSync(file).isFile()) {
                return { installed: true, executable: file };
            }
        } catch { /* ignore */ }
    }
    return { installed: false, executable: '' };
}

let gpuCache = { ts: 0, data: null };
const GPU_CACHE_TTL_MS = 2500;
const LINE_SPLIT_RE = new RegExp(String.fromCharCode(13) + '?' + String.fromCharCode(10));

function queryGpuMemory({ force = false, runSync = spawnSync } = {}) {
    const now = Date.now();
    if (!force && gpuCache.data && now - gpuCache.ts < GPU_CACHE_TTL_MS) return gpuCache.data;
    try {
        const r = runSync('nvidia-smi', [
            '--query-gpu=name,memory.used,memory.total,memory.free',
            '--format=csv,noheader,nounits',
        ], { encoding: 'utf8', timeout: 2500, windowsHide: true });
        if (r.status === 0 && String(r.stdout || '').trim()) {
            const firstLine = String(r.stdout).trim().split(LINE_SPLIT_RE)[0];
            const parts = firstLine.split(',').map(s => s.trim());
            if (parts.length >= 4) {
                const usedMib = Number(parts[1]) || 0;
                const totalMib = Number(parts[2]) || 0;
                const freeMib = Number(parts[3]) || Math.max(0, totalMib - usedMib);
                const data = {
                    available: totalMib > 0,
                    name: parts[0] || 'NVIDIA GPU',
                    usedMib,
                    totalMib,
                    freeMib,
                    usedGb: Math.round((usedMib / 1024) * 10) / 10,
                    totalGb: Math.round((totalMib / 1024) * 10) / 10,
                    freeGb: Math.round((freeMib / 1024) * 10) / 10,
                    usedPct: totalMib > 0 ? Math.min(100, Math.round((usedMib / totalMib) * 100)) : 0,
                };
                gpuCache = { ts: now, data };
                return data;
            }
        }
    } catch { /* no nvidia-smi */ }
    const empty = {
        available: false,
        name: 'GPU не обнаружен',
        usedMib: 0,
        totalMib: 0,
        freeMib: 0,
        usedGb: 0,
        totalGb: 0,
        freeGb: 0,
        usedPct: 0,
    };
    gpuCache = { ts: now, data: empty };
    return empty;
}

function readHardwareMemory({ endpoint, engineLoaded = false, forceGpu = false, osModule = os, gpuReader = queryGpuMemory } = {}) {
    const totalBytes = osModule.totalmem();
    const freeBytes = osModule.freemem();
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const toGb = b => Math.round((b / (1024 ** 3)) * 10) / 10;
    const ram = {
        totalBytes,
        freeBytes,
        usedBytes,
        totalGb: toGb(totalBytes),
        freeGb: toGb(freeBytes),
        usedGb: toGb(usedBytes),
        usedPct: totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0,
    };
    const vram = gpuReader({ force: forceGpu });
    const ep = endpoint || defaultEndpoint();
    const needRamGb = Number(ep.ramBudgetGb) || 16;
    const needVramGb = Number(ep.vramBudgetGb) || 6;
    const reserveGb = Math.round(((Number(ep.vramReserveMib) || 1024) / 1024) * 10) / 10;

    let verdict = 'ok';
    let verdictLabel = 'Памяти достаточно для запуска';
    let ramDeficitGb = 0;
    let vramLowGuard = false;

    if (engineLoaded) {
        if (vram.available && vram.freeMib < 1024) {
            verdict = 'warn';
            vramLowGuard = true;
            verdictLabel = `Модель в памяти · мало запаса VRAM (${vram.freeMib} МБ < 1 ГБ, риск WDDM-просадки)`;
        } else {
            verdict = 'loaded';
            verdictLabel = 'Модель загружена в память и готова отвечать';
        }
    } else {
        ramDeficitGb = Math.max(0, Math.round((needRamGb - ram.freeGb) * 10) / 10);
        const vramNeedWithReserve = needVramGb;
        const vramShort = vram.available && vram.freeGb < Math.min(vramNeedWithReserve, Math.max(2.5, reserveGb + 1.5));
        if (ramDeficitGb > 2.5) {
            verdict = 'bad';
            verdictLabel = `Мало свободной ОЗУ: нужно ~${needRamGb} ГБ, свободно ${ram.freeGb} ГБ (не хватает ~${ramDeficitGb} ГБ)`;
        } else if (ramDeficitGb > 0 || vramShort) {
            verdict = 'warn';
            verdictLabel = ramDeficitGb > 0
                ? `ОЗУ впритык: свободно ${ram.freeGb} ГБ при бюджете ~${needRamGb} ГБ`
                : `Мало свободной VRAM (${vram.freeGb} ГБ): часть экспертов уйдёт в ОЗУ`;
        } else {
            verdict = 'ok';
            verdictLabel = `Готово к запуску: свободно ${ram.freeGb} ГБ ОЗУ${vram.available ? ` и ${vram.freeGb} ГБ VRAM` : ''}`;
        }
    }

    if (vram.available && vram.freeMib < 1024) vramLowGuard = true;

    return {
        ram,
        vram,
        budget: {
            ramBudgetGb: needRamGb,
            vramBudgetGb: needVramGb,
            vramReserveMib: Number(ep.vramReserveMib) || 1024,
            ramDeficitGb,
            vramLowGuard,
            verdict,
            verdictLabel,
        },
    };
}

function httpJson(baseOrigin, pathname, { method = 'GET', body = null, headers = {}, timeoutMs = 2000 } = {}) {
    return new Promise(resolve => {
        let u;
        try { u = new URL(pathname, baseOrigin); }
        catch (e) { return resolve({ ok: false, status: 0, data: null, error: e.message }); }
        const client = u.protocol === 'https:' ? https : http;
        const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
        const reqHeaders = { Accept: 'application/json', ...headers };
        if (payload !== null) {
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = String(payload.length);
        }
        const req = client.request({
            protocol: u.protocol,
            hostname: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            method,
            path: u.pathname + u.search,
            headers: reqHeaders,
            timeout: timeoutMs,
        }, res => {
            const chunks = [];
            let size = 0;
            res.on('data', c => {
                size += c.length;
                if (size <= 2 * 1024 * 1024) chunks.push(c);
            });
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let data = null;
                try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 400) }; }
                resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, data, text });
            });
        });
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, data: null, error: 'timeout' }); });
        req.on('error', err => resolve({ ok: false, status: 0, data: null, error: err.code || err.message }));
        if (payload !== null) req.end(payload);
        else req.end();
    });
}

function originOfEndpoint(ep) {
    try {
        const u = new URL(ep.baseUrl);
        return `${u.protocol}//${u.host}`;
    } catch {
        return `http://127.0.0.1:${ep.port || DEFAULT_STRATA_PORT}`;
    }
}

function authHeadersOf(ep) {
    if (!ep || !ep.apiKey) return {};
    return {
        Authorization: `Bearer ${ep.apiKey}`,
        'x-api-key': ep.apiKey,
    };
}

function parseStrataMetrics(metricsDoc, slotsDoc) {
    const out = {
        outputTokPerSec: null,
        promptTokPerSec: null,
        vramHitRatePct: null,
        pcieSharePct: null,
        busySlots: 0,
        totalSlots: 0,
        activeContextTokens: 0,
        requestsTotal: 0,
    };
    if (Array.isArray(slotsDoc)) {
        out.totalSlots = slotsDoc.length;
        for (const s of slotsDoc) {
            if (s && (s.is_processing || s.busy || s.state === 'processing' || s.state === 'busy')) {
                out.busySlots += 1;
                out.activeContextTokens = Math.max(out.activeContextTokens, Number(s.n_prompt_tokens || s.context_tokens || 0) || 0);
            }
        }
    } else if (slotsDoc && typeof slotsDoc === 'object' && Array.isArray(slotsDoc.slots)) {
        return parseStrataMetrics(metricsDoc, slotsDoc.slots);
    }

    if (!metricsDoc || typeof metricsDoc !== 'object') return out;

    const recent = Array.isArray(metricsDoc.requests) ? metricsDoc.requests
        : Array.isArray(metricsDoc.recent) ? metricsDoc.recent : [];
    const last = recent.length ? recent[recent.length - 1] : metricsDoc.last_request || null;
    const totals = metricsDoc.totals && typeof metricsDoc.totals === 'object' ? metricsDoc.totals : metricsDoc;

    if (typeof totals.requests === 'number') out.requestsTotal = totals.requests;
    else if (recent.length) out.requestsTotal = recent.length;

    const pickRate = (obj, directKey, tokKey, msKey) => {
        if (!obj || typeof obj !== 'object') return null;
        if (typeof obj[directKey] === 'number' && Number.isFinite(obj[directKey]) && obj[directKey] > 0) {
            return Math.round(obj[directKey] * 10) / 10;
        }
        const tok = Number(obj[tokKey]);
        const ms = Number(obj[msKey]);
        if (tok > 0 && ms > 0) return Math.round(((tok / ms) * 1000) * 10) / 10;
        return null;
    };

    out.outputTokPerSec = pickRate(last, 'decode_tok_s', 'completion_tokens', 'decode_ms')
        ?? pickRate(last, 'output_tok_s', 'output_tokens', 'output_ms')
        ?? pickRate(metricsDoc, 'decode_tok_s', 'completion_tokens', 'decode_ms')
        ?? pickRate(totals, 'decode_tok_s', 'completion_tokens', 'decode_ms');

    const freshPromptTok = last && typeof last.prompt_tokens === 'number'
        ? Math.max(0, last.prompt_tokens - (Number(last.reused) || 0))
        : null;
    if (freshPromptTok && Number(last.prompt_ms) > 0) {
        out.promptTokPerSec = Math.round(((freshPromptTok / Number(last.prompt_ms)) * 1000) * 10) / 10;
    } else {
        out.promptTokPerSec = pickRate(last, 'prompt_tok_s', 'prompt_tokens', 'prompt_ms')
            ?? pickRate(metricsDoc, 'prompt_tok_s', 'prompt_tokens', 'prompt_ms');
    }

    const hitRaw = last?.hit_rate ?? metricsDoc.hit_rate ?? totals?.hit_rate;
    if (typeof hitRaw === 'number' && Number.isFinite(hitRaw)) {
        out.vramHitRatePct = Math.round((hitRaw <= 1 ? hitRaw * 100 : hitRaw) * 10) / 10;
    }
    const pcieRaw = last?.pcie_share ?? metricsDoc.pcie_share ?? totals?.pcie_share;
    if (typeof pcieRaw === 'number' && Number.isFinite(pcieRaw)) {
        out.pcieSharePct = Math.round((pcieRaw <= 1 ? pcieRaw * 100 : pcieRaw) * 10) / 10;
    }
    return out;
}

function splitExtraArgs(raw) {
    const out = [];
    let cur = '';
    let quote = '';
    const text = String(raw || '');
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = '';
            else cur += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (/\s/.test(ch)) {
            if (cur) { out.push(cur); cur = ''; }
        } else {
            cur += ch;
        }
    }
    if (cur) out.push(cur);
    return out;
}

function findInstalledStrataConfig(preset, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
    if (!preset || !preset.strataFamily || !preset.strataModel) return '';
    const slug = `${preset.strataFamily}-${preset.strataModel}`.toLowerCase();
    const dirs = [];
    if (platform === 'win32') {
        const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
        dirs.push(path.join(localApp, 'Strata', 'install'));
    } else {
        dirs.push(path.join(home, '.local', 'share', 'strata', 'install'));
    }
    for (const dir of dirs) {
        const candidate = path.join(dir, `strata-${slug}.json`);
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch { /* ignore */ }
    }
    return '';
}

const ADAPTERS = {
    strata: {
        id: 'strata',
        label: 'Strata Engine',
        supportsPauseUnload: true,
        async probe(ep) {
            const origin = originOfEndpoint(ep);
            const headers = authHeadersOf(ep);
            const [healthRes, modelsRes, metricsRes, slotsRes] = await Promise.all([
                httpJson(origin, '/health', { headers, timeoutMs: 1200 }),
                httpJson(origin, '/v1/models', { headers, timeoutMs: 1500 }),
                httpJson(origin, '/metrics', { headers, timeoutMs: 1200 }),
                httpJson(origin, '/slots', { headers, timeoutMs: 1200 }),
            ]);
            const reachable = healthRes.ok || modelsRes.ok;
            if (!reachable) {
                return {
                    reachable: false,
                    loaded: false,
                    models: [],
                    unloadedModels: [],
                    telemetry: parseStrataMetrics(null, null),
                    error: healthRes.error || modelsRes.error || null,
                };
            }
            const h = healthRes.data && typeof healthRes.data === 'object' ? healthRes.data : {};
            const rawModels = Array.isArray(modelsRes.data?.data) ? modelsRes.data.data
                : Array.isArray(modelsRes.data?.models) ? modelsRes.data.models : [];
            const models = [];
            const unloadedModels = [];
            for (const item of rawModels) {
                const id = typeof item === 'string' ? item : item && item.id;
                if (!id) continue;
                const isUnloaded = item && (item.status === 'unloaded' || item.loaded === false || item.state === 'unloaded');
                if (isUnloaded) unloadedModels.push(id);
                models.push(id);
            }
            let loaded = true;
            if (h.status === 'unloaded' || h.loaded === false || h.state === 'unloaded' || h.is_sleeping === true) {
                loaded = false;
            } else if (rawModels.length > 0 && unloadedModels.length === rawModels.length && h.loaded !== true && h.status !== 'loaded') {
                loaded = false;
            }
            return {
                reachable: true,
                loaded,
                healthStatus: h.status || (loaded ? 'loaded' : 'unloaded'),
                models,
                unloadedModels,
                telemetry: parseStrataMetrics(metricsRes.ok ? metricsRes.data : null, slotsRes.ok ? slotsRes.data : null),
                error: null,
            };
        },
        async unload(ep) {
            const origin = originOfEndpoint(ep);
            const headers = authHeadersOf(ep);
            let res = await httpJson(origin, '/unload?wait=1', { method: 'POST', body: {}, headers, timeoutMs: 15000 });
            if (!res.ok && (res.status === 404 || res.status === 401 || res.status === 403)) {
                res = await httpJson(origin, '/v1/unload', { method: 'POST', body: {}, headers, timeoutMs: 15000 });
            }
            return res;
        },
        async load(ep) {
            const origin = originOfEndpoint(ep);
            const headers = authHeadersOf(ep);
            let res = await httpJson(origin, '/load', { method: 'POST', body: {}, headers, timeoutMs: 120000 });
            if (!res.ok && (res.status === 404 || res.status === 401 || res.status === 403)) {
                res = await httpJson(origin, '/v1/load', { method: 'POST', body: {}, headers, timeoutMs: 120000 });
            }
            return res;
        },
        buildSpawnSpec(ep, detected) {
            const exe = ep.executable || (detected && detected.executable) || '';
            if (!exe) {
                return {
                    ok: false,
                    code: 'strata_not_installed',
                    error: 'Strata ещё не установлена (или путь к бинарнику не указан в «Расширенных настройках»).',
                };
            }
            const args = [];
            const baseName = path.basename(exe).toLowerCase();
            const isTerminalCli = /^strata(?:\.(?:exe|cmd|bat))?$/i.test(baseName);
            const preset = PRESETS.find(p => p.id === ep.presetId);
            if (isTerminalCli) {
                const cfgPath = ep.configPath || findInstalledStrataConfig(preset);
                if (cfgPath) {
                    args.push('serve', '--profile', cfgPath, '--port', String(ep.port));
                    if (ep.extraArgs) args.push(...splitExtraArgs(ep.extraArgs));
                    return { ok: true, executable: exe, args };
                }
                args.push('launch');
                if (preset && preset.strataFamily && preset.strataModel) {
                    args.push('--family', preset.strataFamily, '--model', preset.strataModel);
                }
                const defaultDataDir = process.platform === 'win32' && fs.existsSync(path.win32.join('E:', 'Strata', 'data'))
                    ? path.win32.join('E:', 'Strata', 'data')
                    : '';
                const dataDir = ep.ggufDir || defaultDataDir;
                if (dataDir) args.push('--data-dir', dataDir);
                if (ep.contextTokens) args.push('--context', String(ep.contextTokens));
                if (ep.kvMode) args.push('--kv', ep.kvMode);
                args.push('--vision', 'off', '--tune', 'skip', '--access', 'local', '--port', String(ep.port));
                if (!ep.apiKey) args.push('--no-api-key');
                else args.push('--api-key', ep.apiKey);
                if (Number(ep.vramReserveMib) > 0) args.push('--vram-reserve-mib', String(ep.vramReserveMib));
                if (Number(ep.idleUnloadSec) > 0) args.push('--set', `idle-unload=${ep.idleUnloadSec}`);
                args.push('--yes', '--no-tui');
                if (ep.extraArgs) args.push(...splitExtraArgs(ep.extraArgs));
                return { ok: true, executable: exe, args };
            }
            args.push('--port', String(ep.port));
            if (ep.configPath) args.push('--config', ep.configPath);
            if (ep.ggufDir) args.push('--gguf-dir', ep.ggufDir);
            if (ep.contextTokens) args.push('--max-context', String(ep.contextTokens));
            if (ep.kvMode) args.push('--kv', ep.kvMode);
            if (Number(ep.vramReserveMib) > 0) args.push('--vram-reserve-mib', String(ep.vramReserveMib));
            if (Number(ep.idleUnloadSec) > 0) args.push('--idle-unload', String(ep.idleUnloadSec));
            if (ep.extraArgs) args.push(...splitExtraArgs(ep.extraArgs));
            return { ok: true, executable: exe, args };
        },
    },
    'openai-compat': {
        id: 'openai-compat',
        label: 'OpenAI / Anthropic Compatible',
        supportsPauseUnload: false,
        async probe(ep) {
            const origin = originOfEndpoint(ep);
            const headers = authHeadersOf(ep);
            const [modelsRes, healthRes] = await Promise.all([
                httpJson(origin, '/v1/models', { headers, timeoutMs: 1500 }),
                httpJson(origin, '/health', { headers, timeoutMs: 1200 }),
            ]);
            const reachable = modelsRes.ok || healthRes.ok;
            const rawModels = Array.isArray(modelsRes.data?.data) ? modelsRes.data.data : [];
            return {
                reachable,
                loaded: reachable,
                healthStatus: reachable ? 'ok' : 'down',
                models: rawModels.map(m => (typeof m === 'string' ? m : m && m.id)).filter(Boolean),
                unloadedModels: [],
                telemetry: parseStrataMetrics(null, null),
                error: reachable ? null : (modelsRes.error || healthRes.error || null),
            };
        },
        async unload() {
            return { ok: false, status: 501, error: 'Внешний сервер не поддерживает выгрузку /unload - пауза включит только шлюзовой блок 503.' };
        },
        async load() {
            return { ok: true, status: 200 };
        },
        buildSpawnSpec(ep) {
            if (!ep.executable) {
                return { ok: false, code: 'executable_missing', error: 'Укажите команду/путь к бинарнику в «Расширенных настройках» или запустите сервер вручную.' };
            }
            return { ok: true, executable: ep.executable, args: splitExtraArgs(ep.extraArgs) };
        },
    },
};

function adapterFor(ep) {
    return ADAPTERS[ep && ep.engine] || ADAPTERS.strata;
}

function pidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function portListeningPids(port) {
    const pids = new Set();
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0) return pids;
    try {
        if (IS_WIN) {
            const r = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
            for (const line of String(r.stdout || '').split(LINE_SPLIT_RE)) {
                const t = line.trim().split(/\s+/);
                if (t.length < 5 || t[0].toUpperCase() !== 'TCP') continue;
                if (!(t[3] === 'LISTENING' || /:0$/.test(t[2]))) continue;
                const found = Number(t[1].slice(t[1].lastIndexOf(':') + 1));
                if (found === p && Number(t[4]) > 0) pids.add(Number(t[4]));
            }
        } else {
            const r = spawnSync('lsof', ['-nP', `-iTCP:${p}`, '-sTCP:LISTEN', '-F', 'pn'], { encoding: 'utf8', timeout: 4000 });
            let cur = 0;
            for (const line of String(r.stdout || '').split(LINE_SPLIT_RE)) {
                if (line[0] === 'p') cur = Number(line.slice(1));
                else if (line[0] === 'n' && cur > 0) pids.add(cur);
            }
        }
    } catch { /* ignore */ }
    return pids;
}

function killExactPid(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0 || !pidAlive(n)) return true;
    if (IS_WIN) {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(n)], { windowsHide: true, timeout: 5000 });
    } else {
        try { process.kill(n, 'SIGTERM'); } catch { /* ignore */ }
    }
    return !pidAlive(n);
}

function engineLogPath(logDir = DEFAULT_LOG_DIR) {
    return path.join(logDir, 'local-llm-engine.log');
}

function readLogTail(filePath, maxLines = 80, maxBytes = 24 * 1024) {
    try {
        const st = fs.statSync(filePath);
        if (!st.size) return [];
        const start = Math.max(0, st.size - maxBytes);
        const buf = Buffer.alloc(st.size - start);
        const fd = fs.openSync(filePath, 'r');
        try { fs.readSync(fd, buf, 0, buf.length, start); }
        finally { fs.closeSync(fd); }
        const lines = buf.toString('utf8').split(LINE_SPLIT_RE);
        if (start > 0 && lines.length > 1) lines.shift();
        while (lines.length && !lines[lines.length - 1]) lines.pop();
        return lines.slice(-maxLines);
    } catch {
        return [];
    }
}

module.exports = {
    DEFAULT_PROXY_PORT,
    DEFAULT_STRATA_PORT,
    DEFAULT_STATE_FILE,
    DEFAULT_LOG_DIR,
    PAUSED_ERROR_CODE,
    PAUSED_ERROR_MESSAGE,
    PRESETS,
    ADAPTERS,
    adapterFor,
    defaultEndpoint,
    defaultState,
    normalizeEndpoint,
    normalizeState,
    readState,
    writeState,
    publicEndpoint,
    detectStrataInstallation,
    queryGpuMemory,
    readHardwareMemory,
    httpJson,
    originOfEndpoint,
    authHeadersOf,
    parseStrataMetrics,
    splitExtraArgs,
    pidAlive,
    portListeningPids,
    killExactPid,
    engineLogPath,
    readLogTail,
};
