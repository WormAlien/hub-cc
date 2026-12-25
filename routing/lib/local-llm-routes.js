'use strict';
/*
 * local-llm-routes.js - весь HTTP вкладки «Локальные LLM» одним входом.
 *
 * Маршруты под `/__switch/api/local-llm/`:
 *   GET  state        - полный снимок (RAM/VRAM, статус Strata, телеметрия, пресеты, эндпоинты, хвост лога)
 *   GET  sessions     - совместимость с routesCatalog / model-test
 *   GET  models       - каталог моделей локального стенда для API Gateway / Маршрутов / автодобавления
 *   GET  logs         - хвост лога движка Strata
 *   POST endpoint     - создать или обновить эндпоинт (настройки UI + Advanced)
 *   POST endpoint/del - удалить дополнительный эндпоинт (основной не удаляется)
 *   POST select       - выбрать активный эндпоинт
 *   POST start        - запустить Strata (и снять паузу, если была)
 *   POST pause        - жёсткая пауза: `POST /unload` (освободить RAM/VRAM) + блок 503 на шлюзе
 *   POST resume       - снять паузу и `POST /load` (загрузить модель обратно в память)
 *   POST stop         - полностью остановить управляемый процесс Strata (:20333)
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const durable = require('./durable-write.js');
const engineLib = require('./local-llm-engine.js');

const ROUTING = path.resolve(__dirname, '..');
const PREFIX = '/__switch/api/local-llm/';
const PROXY_SCRIPT = path.join(ROUTING, 'local-llm-proxy.js');

function json(res, code, body) {
    if (res.writableEnded || res.destroyed) return;
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
}

function readBody(req, limit = 65536) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', c => {
            size += c.length;
            if (size > limit) {
                reject(Object.assign(new Error('Тело запроса превышает лимит'), { status: 413 }));
                req.resume();
                return;
            }
            chunks.push(c);
        });
        req.on('end', () => {
            if (size > limit) return;
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
            catch { reject(Object.assign(new Error('Ожидался корректный JSON'), { status: 400 })); }
        });
        req.on('error', reject);
    });
}

function loopback(addr) {
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function defaultCanWrite(req) {
    if (!loopback(req.socket && req.socket.remoteAddress)) return false;
    const h = req.headers || {};
    if (typeof h.host !== 'string' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(h.host)) return false;
    let host;
    try { host = new URL((req.socket.encrypted ? 'https:' : 'http:') + '//' + h.host); } catch { return false; }
    if (h['sec-fetch-site'] !== undefined && h['sec-fetch-site'] !== 'same-origin') return false;
    if (h.origin !== undefined) {
        if (typeof h.origin !== 'string') return false;
        try {
            const o = new URL(h.origin);
            if (o.origin !== host.origin) return false;
        } catch { return false; }
    }
    return true;
}

function portIsFree(port) {
    return new Promise(resolve => {
        const sock = net.createServer();
        sock.once('error', () => resolve(false));
        sock.listen(Number(port), '127.0.0.1', () => sock.close(() => resolve(true)));
    });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function createLocalLlmController(options = {}) {
    const stateFile = options.stateFile || engineLib.DEFAULT_STATE_FILE;
    const logDir = options.logDir || engineLib.DEFAULT_LOG_DIR;
    const claudeDir = options.claudeDir || path.join(os.homedir(), '.claude');
    const routingDir = options.routingDir || ROUTING;
    const proxyPort = Number(options.proxyPort || engineLib.DEFAULT_PROXY_PORT);
    const canWrite = options.canWrite || defaultCanWrite;
    const log = options.log || (() => {});
    const onCatalogChanged = options.onCatalogChanged || (() => {});
    const osModule = options.osModule || os;
    const gpuReader = options.gpuReader || engineLib.queryGpuMemory;
    const detectInstall = options.detectInstall || engineLib.detectStrataInstallation;

    let proxySpawnInflight = null;
    let engineActionInflight = null;

    async function proxyAlive() {
        const res = await engineLib.httpJson(`http://127.0.0.1:${proxyPort}`, '/__keepalive/api/status', { timeoutMs: 1200 });
        return Boolean(res.ok && res.data && res.data.ok === true);
    }

    async function spawnProxy({ force = false } = {}) {
        if (proxySpawnInflight) return proxySpawnInflight;
        proxySpawnInflight = (async () => {
            if (!force && await proxyAlive()) {
                return { ok: true, already: true, port: proxyPort };
            }
            if (force && !(await portIsFree(proxyPort))) {
                await engineLib.httpJson(`http://127.0.0.1:${proxyPort}`, '/__drain', { method: 'POST', timeoutMs: 1000 });
                for (let i = 0; i < 10; i += 1) {
                    if (await portIsFree(proxyPort)) break;
                    await sleep(100);
                }
            }
            if (!(await portIsFree(proxyPort))) {
                if (await proxyAlive()) return { ok: true, already: true, port: proxyPort };
                return { ok: false, port: proxyPort, error: `Порт локального шлюза :${proxyPort} занят посторонним процессом.` };
            }
            fs.mkdirSync(logDir, { recursive: true });
            const outFd = fs.openSync(path.join(logDir, 'local-llm-proxy.log'), 'a');
            let child;
            try {
                child = spawn(process.execPath, [PROXY_SCRIPT], {
                    cwd: routingDir,
                    detached: true,
                    stdio: ['ignore', outFd, outFd],
                    env: {
                        ...process.env,
                        PORT: String(proxyPort),
                        LOCAL_LLM_PROXY_PORT: String(proxyPort),
                        LOCAL_LLM_STATE_FILE: stateFile,
                    },
                });
                child.unref();
            } finally {
                fs.closeSync(outFd);
            }
            for (let i = 0; i < 24; i += 1) {
                await sleep(150);
                if (await proxyAlive()) {
                    log(`local-llm: шлюз поднят на :${proxyPort} (pid ${child.pid})`);
                    return { ok: true, pid: child.pid, port: proxyPort };
                }
            }
            return { ok: false, pid: child.pid, port: proxyPort, error: `Локальный шлюз :${proxyPort} не ответил за 3.6 с.` };
        })().finally(() => { proxySpawnInflight = null; });
        return proxySpawnInflight;
    }

    async function inspectState({ forceGpu = false } = {}) {
        const st = engineLib.readState(stateFile);
        const active = st.endpoints.find(e => e.id === st.activeId) || st.endpoints[0];
        const adapter = engineLib.adapterFor(active);
        const detected = detectInstall();
        const [probe, proxyUp] = await Promise.all([
            adapter.probe(active),
            proxyAlive(),
        ]);
        const trackedAlive = st.runtime.pid > 0 && engineLib.pidAlive(st.runtime.pid);
        const listeners = probe.reachable ? [...engineLib.portListeningPids(active.port)] : [];
        const pid = trackedAlive ? st.runtime.pid : (listeners[0] || 0);

        let status = 'stopped';
        if (st.paused) {
            status = 'paused';
        } else if (probe.reachable && probe.loaded) {
            status = 'running';
        } else if (probe.reachable && !probe.loaded) {
            status = 'unloaded';
        } else if (trackedAlive) {
            status = 'starting';
        }

        const startedMs = st.runtime.startedAt ? Date.parse(st.runtime.startedAt) : NaN;
        const uptimeSec = (probe.reachable || trackedAlive) && Number.isFinite(startedMs)
            ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
            : null;

        const hardware = engineLib.readHardwareMemory({
            endpoint: active,
            engineLoaded: probe.reachable && probe.loaded && !st.paused,
            forceGpu,
            osModule,
            gpuReader,
        });

        const logFile = engineLib.engineLogPath(logDir);
        const logs = engineLib.readLogTail(logFile, 60);

        return {
            ok: true,
            canWrite: true,
            status,
            paused: st.paused,
            pausedAt: st.pausedAt,
            activeId: st.activeId,
            proxy: {
                port: proxyPort,
                up: proxyUp,
            },
            installation: {
                strataInstalled: detected.installed,
                detectedExecutable: detected.executable || null,
                configuredExecutable: active.executable || null,
            },
            engine: {
                type: active.engine,
                label: adapter.label,
                supportsPauseUnload: adapter.supportsPauseUnload,
                reachable: probe.reachable,
                loaded: probe.loaded,
                healthStatus: probe.healthStatus || null,
                port: active.port,
                baseUrl: active.baseUrl,
                pid: pid || null,
                managedPid: trackedAlive ? st.runtime.pid : null,
                uptimeSec,
                startedAt: st.runtime.startedAt,
                discoveredModels: probe.models,
                telemetry: probe.telemetry,
                probeError: probe.error,
            },
            hardware,
            presets: engineLib.PRESETS,
            endpoints: st.endpoints.map(engineLib.publicEndpoint),
            logs,
        };
    }

    async function saveEndpoint(input) {
        const st = engineLib.readState(stateFile);
        let existingIdx = input && input.id ? st.endpoints.findIndex(e => e.id === input.id) : -1;
        if (existingIdx < 0 && !(input && input.id) && st.endpoints.length > 0) {
            existingIdx = st.endpoints.findIndex(e => e.id === st.activeId);
            if (existingIdx < 0) existingIdx = 0;
        }
        const prev = existingIdx >= 0 ? st.endpoints[existingIdx] : null;
        const merged = {
            ...(prev || {}),
            ...(input || {}),
        };
        // Пустой apiKey при редактировании без флага clearApiKey сохраняет старый секрет.
        if (prev && (input.apiKey === undefined || input.apiKey === '') && input.clearApiKey !== true) {
            merged.apiKey = prev.apiKey;
        }
        if (input && input.clearApiKey === true) merged.apiKey = '';
        if (!merged.id) merged.id = `ep_local_${Date.now().toString(36)}`;

        const normalized = engineLib.normalizeEndpoint(merged, existingIdx >= 0 ? existingIdx : st.endpoints.length);
        if (normalized.port === proxyPort || normalized.port === 8200 || normalized.port === 20100) {
            throw Object.assign(new Error(`Порт :${normalized.port} занят самим хабом. Выберите свободный порт (например 20333).`), { status: 400 });
        }
        if (existingIdx >= 0) st.endpoints[existingIdx] = normalized;
        else st.endpoints.push(normalized);

        if (input.makeActive !== false) st.activeId = normalized.id;
        engineLib.writeState(st, stateFile);
        onCatalogChanged();
        return engineLib.publicEndpoint(normalized);
    }

    async function deleteEndpoint(id) {
        const st = engineLib.readState(stateFile);
        if (st.endpoints.length <= 1) {
            throw Object.assign(new Error('Нельзя удалить единственный локальный профиль - отредактируйте его.'), { status: 400 });
        }
        const next = st.endpoints.filter(e => e.id !== id);
        if (next.length === st.endpoints.length) {
            throw Object.assign(new Error('Профиль не найден.'), { status: 404 });
        }
        st.endpoints = next;
        if (!st.endpoints.some(e => e.id === st.activeId)) st.activeId = st.endpoints[0].id;
        const saved = engineLib.writeState(st, stateFile);
        onCatalogChanged();
        return { ok: true, activeId: saved.activeId };
    }

    async function selectEndpoint(id) {
        const st = engineLib.readState(stateFile);
        const found = st.endpoints.find(e => e.id === id);
        if (!found) throw Object.assign(new Error('Профиль не найден.'), { status: 404 });
        st.activeId = found.id;
        const saved = engineLib.writeState(st, stateFile);
        onCatalogChanged();
        return { ok: true, activeId: saved.activeId };
    }

    function runExclusive(fn) {
        if (engineActionInflight) {
            return Promise.reject(Object.assign(new Error('Операция с движком уже выполняется, подождите пару секунд.'), { status: 409 }));
        }
        engineActionInflight = Promise.resolve().then(fn).finally(() => { engineActionInflight = null; });
        return engineActionInflight;
    }

    async function startEngine() {
        return runExclusive(async () => {
            await spawnProxy();
            const st = engineLib.readState(stateFile);
            const active = st.endpoints.find(e => e.id === st.activeId) || st.endpoints[0];
            const adapter = engineLib.adapterFor(active);

            // Если сервер уже отвечает на порту (например пережил рестарт хаба или был на паузе):
            const initialProbe = await adapter.probe(active);
            if (initialProbe.reachable) {
                if (!initialProbe.loaded && adapter.supportsPauseUnload) {
                    const loadRes = await adapter.load(active);
                    if (!loadRes.ok) {
                        throw Object.assign(new Error(`Движок на :${active.port} ответил, но не смог загрузить модель (HTTP ${loadRes.status || 0}).`), { status: 502 });
                    }
                }
                st.paused = false;
                st.pausedAt = null;
                if (!st.runtime.startedAt) st.runtime.startedAt = new Date().toISOString();
                st.runtime.port = active.port;
                st.runtime.endpointId = active.id;
                engineLib.writeState(st, stateFile);
                return { ok: true, reused: true, port: active.port };
            }

            // Порт занят чем-то, что не отвечает как LLM?
            if (!(await portIsFree(active.port))) {
                throw Object.assign(new Error(`Порт :${active.port} уже занят другой программой и не отвечает на /health. Укажите другой порт в настройках.`), { status: 409 });
            }

            const detected = detectInstall();
            const spec = adapter.buildSpawnSpec(active, detected);
            if (!spec.ok) {
                throw Object.assign(new Error(spec.error), { status: 400, code: spec.code });
            }

            fs.mkdirSync(logDir, { recursive: true });
            const logFile = engineLib.engineLogPath(logDir);
            const banner = `${String.fromCharCode(10)}=== [${new Date().toISOString()}] spawn: ${spec.executable} ${spec.args.join(' ')} ===${String.fromCharCode(10)}`;
            fs.appendFileSync(logFile, banner, 'utf8');
            const outFd = fs.openSync(logFile, 'a');

            const isBat = process.platform === 'win32' && /\.(bat|cmd)$/i.test(spec.executable);
            const cmd = isBat ? (process.env.COMSPEC || 'cmd.exe') : spec.executable;
            const args = isBat ? ['/d', '/s', '/c', spec.executable, ...spec.args] : spec.args;

            let child;
            try {
                child = spawn(cmd, args, {
                    cwd: path.dirname(path.resolve(spec.executable)),
                    detached: true,
                    stdio: ['ignore', outFd, outFd],
                    env: { ...process.env, STRATA_DATA_DIR: fs.existsSync('E:/Strata') ? 'E:/Strata' : (process.env.STRATA_DATA_DIR || '') },
                });
                child.unref();
            } finally {
                fs.closeSync(outFd);
            }

            const spawnFailed = await new Promise(resolve => {
                let settled = false;
                child.once('error', err => { if (!settled) { settled = true; resolve(err); } });
                setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, 250);
            });
            if (spawnFailed) {
                throw Object.assign(new Error(`Не удалось запустить движок: ${spawnFailed.message}`), { status: 500 });
            }

            st.paused = false;
            st.pausedAt = null;
            st.runtime = {
                pid: child.pid || 0,
                port: active.port,
                endpointId: active.id,
                executable: path.resolve(spec.executable),
                startedAt: new Date().toISOString(),
            };
            engineLib.writeState(st, stateFile);

            // Ждём до 12 с быстрой готовности HTTP; если модель большая и грузится дольше — возвращаем starting: true
            const waitLoops = Number(options.startWaitLoops || 32);
            for (let i = 0; i < waitLoops; i += 1) {
                await sleep(250);
                const p = await adapter.probe(active);
                if (p.reachable) {
                    log(`local-llm: движок поднят на :${active.port} (pid ${child.pid})`);
                    return { ok: true, pid: child.pid, port: active.port, ready: true };
                }
                if (!engineLib.pidAlive(child.pid)) {
                    const tail = engineLib.readLogTail(logFile, 8).join(' | ');
                    throw Object.assign(new Error(`Процесс движка завершился сразу после старта.${tail ? ' Лог: ' + tail : ''}`), { status: 500 });
                }
            }
            return { ok: true, pid: child.pid, port: active.port, ready: false, starting: true };
        });
    }

    async function pauseEngine() {
        return runExclusive(async () => {
            await spawnProxy();
            const st = engineLib.readState(stateFile);
            const active = st.endpoints.find(e => e.id === st.activeId) || st.endpoints[0];
            const adapter = engineLib.adapterFor(active);

            let unloaded = false;
            let unloadNote = null;
            const probe = await adapter.probe(active);
            if (probe.reachable && probe.loaded && adapter.supportsPauseUnload) {
                const res = await adapter.unload(active);
                unloaded = res.ok;
                if (!res.ok) {
                    unloadNote = `Команда /unload вернула HTTP ${res.status || 0}; шлюзовая пауза (503) всё равно включена.`;
                }
            }

            st.paused = true;
            st.pausedAt = new Date().toISOString();
            engineLib.writeState(st, stateFile);
            log(`local-llm: жёсткая пауза ВКЛ (unloaded=${unloaded})`);
            return { ok: true, paused: true, unloaded, note: unloadNote };
        });
    }

    async function resumeEngine() {
        return runExclusive(async () => {
            await spawnProxy();
            const st = engineLib.readState(stateFile);
            const active = st.endpoints.find(e => e.id === st.activeId) || st.endpoints[0];
            const adapter = engineLib.adapterFor(active);
            const probe = await adapter.probe(active);

            if (probe.reachable && !probe.loaded && adapter.supportsPauseUnload) {
                const res = await adapter.load(active);
                if (!res.ok) {
                    throw Object.assign(new Error(`Не удалось загрузить модель обратно в память (HTTP ${res.status || 0}). Проверьте свободную RAM/VRAM.`), { status: 502 });
                }
            }
            st.paused = false;
            st.pausedAt = null;
            engineLib.writeState(st, stateFile);
            log(`local-llm: пауза снята (reachable=${probe.reachable})`);
            return { ok: true, paused: false, engineReachable: probe.reachable };
        });
    }

    async function stopEngine() {
        return runExclusive(async () => {
            const st = engineLib.readState(stateFile);
            const active = st.endpoints.find(e => e.id === st.activeId) || st.endpoints[0];
            const adapter = engineLib.adapterFor(active);

            // Сначала аккуратно выгружаем VRAM, если Strata отвечает (гарантия против залипшей VRAM в драйвере)
            const probe = await adapter.probe(active);
            if (probe.reachable && probe.loaded && adapter.supportsPauseUnload) {
                await adapter.unload(active).catch(() => {});
            }

            let killed = false;
            if (st.runtime.pid > 0 && engineLib.pidAlive(st.runtime.pid)) {
                killed = engineLib.killExactPid(st.runtime.pid);
            }
            // Если PID ушёл в дочерний слушатель порта ТОГО ЖЕ управляемого движка:
            if (active.managed) {
                const holders = [...engineLib.portListeningPids(active.port)];
                for (const pid of holders) {
                    if (pid && pid !== process.pid) {
                        engineLib.killExactPid(pid);
                        killed = true;
                    }
                }
            }
            // При запуске через `strata launch --no-tui` сервер держит strata runtime - дублируем мягкий stop
            if (active.engine === 'strata') {
                const detected = detectInstall();
                const exe = active.executable || (detected && detected.executable) || '';
                if (exe && /^strata(?:\.(?:exe|cmd|bat))?$/i.test(path.basename(exe))) {
                    try {
                        const isCmd = /\.(bat|cmd)$/i.test(exe);
                        spawnSync(isCmd ? 'cmd.exe' : exe, isCmd ? ['/c', exe, 'launch', '--stop'] : ['launch', '--stop'], {
                            timeout: 5000,
                            windowsHide: true,
                            stdio: 'ignore',
                        });
                    } catch { /* ignore */ }
                }
            }

            st.paused = false;
            st.pausedAt = null;
            st.runtime = {
                pid: 0,
                port: active.port,
                endpointId: active.id,
                executable: '',
                startedAt: null,
            };
            engineLib.writeState(st, stateFile);
            log(`local-llm: движок остановлен (killed=${killed})`);
            return { ok: true, stopped: true, killed };
        });
    }

    function modelTestSessions() {
        const st = engineLib.readState(stateFile);
        return st.endpoints.map(ep => ({
            id: ep.id,
            name: `${ep.displayName} (:${ep.port})`,
            email: `${ep.displayName} · :${ep.port}`,
            api_key: ep.apiKey || 'local-no-key',
            status: 'live',
            active: ep.id === st.activeId,
        }));
    }

    function configuredModels() {
        const st = engineLib.readState(stateFile);
        const seen = new Set();
        const list = [];
        for (const ep of st.endpoints) {
            if (!seen.has(ep.modelId)) {
                seen.add(ep.modelId);
                list.push({ id: ep.modelId, owned_by: ep.engine, displayName: ep.displayName });
            }
        }
        return list;
    }

    function handle(req, res) {
        const rawUrl = String(req.url || '');
        const pathname = rawUrl.split('?')[0];
        if (!pathname.startsWith(PREFIX)) return false;
        const sub = pathname.slice(PREFIX.length);

        const writable = canWrite(req);

        if (req.method === 'GET' && (sub === 'state' || sub === '')) {
            const urlObj = new URL(rawUrl, 'http://127.0.0.1');
            const forceGpu = urlObj.searchParams.get('force') === '1';
            inspectState({ forceGpu })
                .then(data => json(res, 200, { ...data, canWrite: writable }))
                .catch(e => json(res, 500, { ok: false, error: e.message }));
            return true;
        }

        if (req.method === 'GET' && sub === 'sessions') {
            return json(res, 200, { ok: true, sessions: modelTestSessions() }), true;
        }

        if (req.method === 'GET' && sub === 'models') {
            return json(res, 200, { ok: true, models: configuredModels() }), true;
        }

        if (req.method === 'GET' && sub === 'logs') {
            const lines = engineLib.readLogTail(engineLib.engineLogPath(logDir), 120);
            return json(res, 200, { ok: true, lines }), true;
        }

        if (req.method !== 'POST') {
            json(res, 405, { ok: false, error: 'Метод не поддерживается' });
            return true;
        }

        if (!writable) {
            json(res, 403, { ok: false, error: 'Управление локальной LLM разрешено только с localhost.' });
            return true;
        }

        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'application/json') {
            json(res, 415, { ok: false, error: 'Ожидается Content-Type: application/json' });
            return true;
        }

        (async () => {
            const body = await readBody(req);
            if (sub === 'endpoint') {
                const ep = await saveEndpoint(body);
                const state = await inspectState();
                return json(res, 200, { ...state, savedEndpoint: ep });
            }
            if (sub === 'endpoint/del') {
                await deleteEndpoint(String(body.id || ''));
                const state = await inspectState();
                return json(res, 200, state);
            }
            if (sub === 'select') {
                await selectEndpoint(String(body.id || ''));
                const state = await inspectState();
                return json(res, 200, state);
            }
            if (sub === 'start') {
                const result = await startEngine();
                const state = await inspectState({ forceGpu: true });
                return json(res, 200, { ...state, action: result });
            }
            if (sub === 'pause') {
                const result = await pauseEngine();
                const state = await inspectState({ forceGpu: true });
                return json(res, 200, { ...state, action: result });
            }
            if (sub === 'resume') {
                const result = await resumeEngine();
                const state = await inspectState({ forceGpu: true });
                return json(res, 200, { ...state, action: result });
            }
            if (sub === 'stop') {
                const result = await stopEngine();
                const state = await inspectState({ forceGpu: true });
                return json(res, 200, { ...state, action: result });
            }
            return json(res, 404, { ok: false, error: `Неизвестное действие local-llm: ${sub}` });
        })().catch(err => {
            json(res, err.status || 500, { ok: false, code: err.code || 'local_llm_error', error: err.message });
        });
        return true;
    }

    return {
        PREFIX,
        PROXY_PORT: proxyPort,
        handle,
        spawnProxy,
        proxyAlive,
        inspectState,
        saveEndpoint,
        deleteEndpoint,
        selectEndpoint,
        startEngine,
        pauseEngine,
        resumeEngine,
        stopEngine,
        modelTestSessions,
        configuredModels,
    };
}

let defaultInstance = null;
function getDefaultInstance(opts) {
    if (!defaultInstance) defaultInstance = createLocalLlmController(opts);
    return defaultInstance;
}

module.exports = {
    PREFIX,
    DEFAULT_PROXY_PORT: engineLib.DEFAULT_PROXY_PORT,
    DEFAULT_STRATA_PORT: engineLib.DEFAULT_STRATA_PORT,
    createLocalLlmController,
    getDefaultInstance,
    handle: (req, res) => getDefaultInstance().handle(req, res),
    spawnProxy: opts => getDefaultInstance().spawnProxy(opts),
    modelTestSessions: () => getDefaultInstance().modelTestSessions(),
    configuredModels: () => getDefaultInstance().configuredModels(),
};
