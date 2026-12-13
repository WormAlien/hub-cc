'use strict';

const { isDeepStrictEqual } = require('node:util');
const { textOnly } = require('./routes-catalog');
const { optOutFields } = require('./picker-visibility');

const BLOCKED_DTO_KEYS = /^(?:api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|password|secret|cookie|authorization|headers?|credentials?|email|path|configPath|fullConfig|config|root|body|raw|content|diff|before|after)$/i;
const MODEL_INPUT_FIELDS = Object.freeze([
    'expectedRevision',
    'id',
    'published',
    'displayName',
    'claudeBehavesAs',
    'contextTokens',
    'outputTokens',
]);
const CATALOG_SOURCES = new Set(['live', 'accounts', 'pricing', 'snapshot', 'configured']);
const DEFAULT_FRESH_MS = 24 * 60 * 60 * 1000;
// Пока модель не опубликована, лимитов у неё нет: манифест хранит только опубликованные метаданные.
// Подставляем типовые значения, чтобы поле не было пустым. Дефолт - окно 1M и вывод 32K: это то,
// что владелец ставит всем своим моделям (решение 12.11: «дефолт лям везде»). Только для чтения:
// подстановка ничего не сохраняет и ничего не требует - Save принимает уже заполненные поля.
const DEFAULT_CONTEXT_TOKENS = 1000000;
const DEFAULT_OUTPUT_TOKENS = 32000;
// behaveAs без решения владельца: пикер Claude Code должен получить осмысленный «сорт» модели,
// иначе строка не отрисуется. Opus 5 - класс, под который у нас настроены лимиты и thinking.
const DEFAULT_CLAUDE_BEHAVES_AS = 'claude-opus-5';
const OPENCODE_ERROR_CODES = new Set([
    'api_gateway_opencode_invalid_options',
    'api_gateway_opencode_invalid_manifest',
    'api_gateway_opencode_target_invalid',
    'api_gateway_opencode_source_conflict',
    'api_gateway_opencode_transaction_failed',
    'api_gateway_opencode_recovery_conflict',
    'api_gateway_opencode_busy',
    'api_gateway_opencode_unavailable',
    'api_gateway_opencode_sync_failed',
    'api_gateway_opencode_readback_failed',
]);

class ApiGatewayDashboardError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'ApiGatewayDashboardError';
        this.code = code;
        this.status = status;
    }
}

function invalidInput() {
    throw new ApiGatewayDashboardError(
        'api_gateway_dashboard_invalid_input',
        'Invalid API Gateway dashboard input.',
        400,
    );
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isPositiveSafeInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function isNonemptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function cleanText(value, limit = 2000) {
    let text = String(value == null ? '' : value);
    text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
    text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]');
    text = text.replace(/\b(?:sk|key|token)-[A-Za-z0-9._-]{8,}\b/g, '[redacted-secret]');
    text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>|]*/g, '[redacted-path]');
    text = text.replace(/(?:\/Users\/|\/home\/)[^\s"'<>]*/g, '[redacted-path]');
    return text.slice(0, Math.max(0, limit));
}

function safeDto(value, depth = 0) {
    if (depth > 12) return null;
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') return cleanText(value);
    if (Array.isArray(value)) return value.map(item => safeDto(item, depth + 1));
    if (!isPlainObject(value)) return null;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
        if (BLOCKED_DTO_KEYS.test(key) || item === undefined || typeof item === 'function') continue;
        out[key] = safeDto(item, depth + 1);
    }
    return out;
}

function compareText(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}

function splitCanonicalId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value
        || /\s|[\x00-\x1f\x7f]/u.test(value)) return null;
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1) return null;
    return {
        id: value,
        provider: value.slice(0, slash),
        model: value.slice(slash + 1),
    };
}

function validIso(value) {
    if (typeof value !== 'string') return null;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return null;
    try { return new Date(time).toISOString() === value ? value : null; }
    catch { return null; }
}

function timestamp(value) {
    const iso = validIso(value);
    return iso === null ? null : Date.parse(iso);
}

function evidenceId(value) {
    if (typeof value !== 'string') return null;
    const separator = value.indexOf('|');
    if (separator > 0 && separator < value.length - 1) {
        return `${value.slice(0, separator)}/${value.slice(separator + 1)}`;
    }
    return value.includes('/') ? value : null;
}

function normalizePassive(value) {
    const out = Object.create(null);
    const add = (rawId, row) => {
        const id = evidenceId(rawId);
        if (!id) return;
        const raw = typeof row === 'string' ? row : row && (
            row.lastSuccess ?? row.last_success ?? row.lastSeen ?? row.last_seen ?? row.at
        );
        out[id] = { lastSuccess: validIso(raw) };
    };
    const rows = Array.isArray(value) ? value : (value && Array.isArray(value.pairs) ? value.pairs : null);
    if (rows) {
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const rawId = row.id || (
                (row.provider || row.bk) && (row.model || row.m)
                    ? `${row.provider || row.bk}/${row.model || row.m}`
                    : null
            );
            add(rawId, row);
        }
        return out;
    }
    if (value instanceof Map) {
        for (const [id, row] of value) add(id, row);
        return out;
    }
    if (isPlainObject(value)) {
        for (const [id, row] of Object.entries(value)) add(id, row);
    }
    return out;
}

function normalizeProbes(value) {
    const out = Object.create(null);
    const add = (rawId, row) => {
        const id = evidenceId(rawId);
        if (!id || !row || typeof row !== 'object') return;
        const skipped = row.skipped == null ? null : cleanText(row.skipped, 160);
        out[id] = {
            ok: skipped ? null : (typeof row.ok === 'boolean' ? row.ok : null),
            at: skipped ? null : validIso(row.at ?? row.t),
            reason: skipped || (row.reason == null ? null : cleanText(row.reason, 160)),
        };
    };
    const rows = Array.isArray(value) ? value : (value && Array.isArray(value.results) ? value.results : null);
    if (rows) {
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const rawId = row.id || (
                (row.provider || row.bk) && (row.model || row.m)
                    ? `${row.provider || row.bk}/${row.model || row.m}`
                    : null
            );
            add(rawId, row);
        }
        return out;
    }
    if (value instanceof Map) {
        for (const [id, row] of value) add(id, row);
        return out;
    }
    if (isPlainObject(value)) {
        for (const [id, row] of Object.entries(value)) add(id, row);
    }
    return out;
}

function healthOf(passive, probe, now, freshMs) {
    const passiveAt = timestamp(passive.lastSuccess);
    const probeAt = timestamp(probe.at);
    const passiveFresh = passiveAt !== null && passiveAt <= now && now - passiveAt <= freshMs;
    const probeFresh = probeAt !== null && probeAt <= now && now - probeAt <= freshMs;
    const malformedProbe = probe.ok !== null && probeAt === null;
    const futureEvidence = (passiveAt !== null && passiveAt > now) || (probeAt !== null && probeAt > now);

    if (futureEvidence || malformedProbe) {
        return { state: 'warning', reason: 'invalid or future health timestamp' };
    }
    if (probe.ok === true && probeFresh) {
        return { state: 'healthy', reason: null };
    }
    if (passiveFresh && (probe.ok !== false || probeAt === null || passiveAt > probeAt)) {
        return { state: 'healthy', reason: probe.ok === false ? 'newer real traffic succeeded' : null };
    }
    if (probe.ok === false && probeFresh) {
        return { state: 'unhealthy', reason: probe.reason || 'probe failed' };
    }
    if (passiveAt !== null || probeAt !== null) {
        return { state: 'warning', reason: 'health evidence is stale or contradictory' };
    }
    return { state: 'unknown', reason: 'no health evidence' };
}

function normalizeCandidate(row) {
    if (!row || typeof row !== 'object') return null;
    const split = splitCanonicalId(row.id);
    if (!split) return null;
    return {
        ...split,
        catalogSource: CATALOG_SOURCES.has(row.catalogSource) ? row.catalogSource : null,
    };
}

function candidateMap(rows) {
    const result = new Map();
    for (const raw of Array.isArray(rows) ? rows : []) {
        const row = normalizeCandidate(raw);
        if (!row || result.has(row.id)) continue;
        result.set(row.id, row);
    }
    return result;
}

function normalizeNow(now) {
    const value = typeof now === 'function' ? now() : Date.now();
    if (value instanceof Date) return value.getTime();
    const number = Number(value);
    return Number.isFinite(number) ? number : Date.now();
}

function makeRow(id, metadata, candidate, passiveById, probesById, now, freshMs, availability) {
    const split = splitCanonicalId(id) || {
        id,
        provider: '',
        model: id,
    };
    const published = !!metadata;
    const passive = passiveById[id] || { lastSuccess: null };
    const probe = probesById[id] || { ok: null, at: null, reason: null };
    const health = healthOf(passive, probe, now, freshMs);
    const publishedContext = published && isPositiveSafeInteger(metadata.contextTokens) ? metadata.contextTokens : null;
    const publishedOutput = published && isPositiveSafeInteger(metadata.outputTokens) ? metadata.outputTokens : null;
    return {
        id: cleanText(split.id),
        provider: cleanText(split.provider),
        model: cleanText(split.model),
        published,
        displayName: published
            ? cleanText(metadata.displayName)
            : `${cleanText(split.provider)} / ${cleanText(split.model)}`,
        claudeBehavesAs: published
            ? cleanText(metadata.claudeBehavesAs || DEFAULT_CLAUDE_BEHAVES_AS)
            : DEFAULT_CLAUDE_BEHAVES_AS,
        contextTokens: publishedContext === null ? DEFAULT_CONTEXT_TOKENS : publishedContext,
        outputTokens: publishedOutput === null ? DEFAULT_OUTPUT_TOKENS : publishedOutput,
        // Подставленные значения помечены отдельно: поле может быть заполнено, не будучи опубликованным.
        limitsDefaulted: {
            contextTokens: publishedContext === null,
            outputTokens: publishedOutput === null,
        },
        behavesAsDefaulted: !published || !metadata.claudeBehavesAs,
        publishedAt: published ? validIso(metadata.publishedAt) : null,
        ...(['listed', 'missing', 'unknown'].includes(availability) ? { availability } : {}),
        catalog: {
            present: !!candidate,
            source: candidate ? candidate.catalogSource : null,
        },

        passive: { lastSuccess: passive.lastSuccess || null },
        probe: {
            ok: probe.ok,
            at: probe.at,
            reason: probe.reason,
        },
        health,
    };
}

function validateUpdateInput(input) {
    if (!isPlainObject(input)) invalidInput();
    const keys = Object.keys(input).sort();
    const expected = [...MODEL_INPUT_FIELDS].sort();
    if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) invalidInput();
    if (!isPositiveSafeInteger(input.expectedRevision)
        || !splitCanonicalId(input.id)
        || typeof input.published !== 'boolean'
        || !isNonemptyString(input.displayName)
        || !isNonemptyString(input.claudeBehavesAs)
        || !isPositiveSafeInteger(input.contextTokens)
        || !isPositiveSafeInteger(input.outputTokens)) invalidInput();
    return input;
}

function validatePublicationInput(input) {
    if (!isPlainObject(input)) invalidInput();
    const fields = ['expectedRevision', 'id', 'published'];
    const keys = Reflect.ownKeys(input);
    if (keys.length !== fields.length || keys.some(key => !fields.includes(key))
        || !isPositiveSafeInteger(input.expectedRevision)
        || !splitCanonicalId(input.id)
        || typeof input.published !== 'boolean') invalidInput();
    return input;
}

// 🔴 Целей OpenCode НЕ всегда три. Третья - «Wiki config» - создаётся, только когда
// корень вики существует (у владельца `D:\WORMALIENAIGIGANT`, у остальных его нет).
// Пока здесь стояло жёсткое `length === 3`, на любой другой машине синк проходил, но
// дашборд объявлял его провалившимся: у человека с двумя целями кнопка «Повторить Sync»
// висела постоянно при исправном конфиге (сообщение владельца 13.12.2026).
// Число целей передаётся из сборки сервиса (`expectedTargets`), дефолт - три.
function hasSyncedTargets(value, expectedTargets = 3) {
    const want = Number.isInteger(expectedTargets) && expectedTargets > 0 ? expectedTargets : 3;
    return isPlainObject(value) && value.status === 'synced'
        && Array.isArray(value.targets) && value.targets.length === want
        && value.targets.every(row => isPlainObject(row) && isNonemptyString(row.label)
            && row.status === 'synced' && row.synced === true)
        && new Set(value.targets.map(row => row.label)).size === want;
}

function cloneModels(models) {
    const result = {};
    for (const [id, metadata] of Object.entries(isPlainObject(models) ? models : {})) {
        result[id] = isPlainObject(metadata) ? { ...metadata } : metadata;
    }
    return result;
}

function newPublication(id, publishedAt) {
    const { provider, model } = splitCanonicalId(id);
    return { displayName: `${provider} / ${model}`, claudeBehavesAs: DEFAULT_CLAUDE_BEHAVES_AS,
        contextTokens: DEFAULT_CONTEXT_TOKENS, outputTokens: DEFAULT_OUTPUT_TOKENS, publishedAt };
}

function dependency(options, names, fallback = null) {
    for (const name of names) {
        if (typeof options[name] === 'function') return options[name];
    }
    return fallback;
}

function createApiGatewayDashboardService(options = {}) {
    if (!isPlainObject(options)) {
        throw new ApiGatewayDashboardError('api_gateway_dashboard_invalid_options', 'Dashboard options are required.', 500);
    }

    const manifestApi = isPlainObject(options.manifest) ? options.manifest : {};
    const readManifest = dependency(options, ['readPublishedManifest'], manifestApi.read);
    const writeManifest = dependency(options, ['saveManifestAndPicker'], manifestApi.save);
    const readProviders = dependency(options, ['readCanonicalProviders'], manifestApi.readCanonicalProviders);
    const validatePublication = dependency(options, ['validatePublication']);
    if (typeof readManifest !== 'function' || typeof writeManifest !== 'function') {
        throw new ApiGatewayDashboardError(
            'api_gateway_dashboard_invalid_options',
            'Manifest reader and transaction are required.',
            500,
        );
    }

    const resolveCandidates = dependency(options, ['resolveModelCandidates'], async () => []);
    const getModelAvailability = options.getModelAvailability || (() => () => undefined);
    const saveManifest = args => writeManifest(options.getModelAvailability
        ? { ...args, getModelAvailability: getModelAvailability() } : args);
    const readPassive = dependency(options, ['readPassive'], async () => ({}));
    const readProbes = dependency(options, ['readProbes'], async () => ({}));
    const sidecarReader = dependency(options, ['getSidecarStatus'], async () => ({ status: 'unavailable' }));
    const openCode = options.openCodeService || {};
    // Сколько целей OpenCode ждать в ответе синка. У владельца их три (User/Wiki/Hub),
    // на машине без вики - две. Приходит из интеграции; дефолт 3 - совместимость.
    const expectedOpenCodeTargets = () => {
        const n = Number(options.expectedOpenCodeTargets);
        return Number.isInteger(n) && n > 0 ? n : 3;
    };
    const hermes = options.hermesService || {};
    const filePaths = isPlainObject(options.paths) ? options.paths : {};
    const candidateOptions = options.candidateOptions || {};
    const publicUrls = isPlainObject(options.publicUrls) ? safeDto(options.publicUrls) : {
        anthropicBaseUrl: null,
        openaiBaseUrl: null,
    };
    const freshMs = Number.isFinite(Number(options.freshMs)) && Number(options.freshMs) > 0
        ? Number(options.freshMs)
        : DEFAULT_FRESH_MS;

    async function readCurrentManifest() {
        return await readManifest(filePaths);
    }

    function catalogProviders(canonical) {
        const active = new Set(canonical);
        return [...new Set(options.pickerCatalogProviders?.() || [])].filter(p => active.has(p)).sort();
    }

    async function setAutoAdd(input) {
        return serializeMutation(async () => {
            const supported = catalogProviders(await readProviders(filePaths.backendsPath));
            const observed = options.autoAddPolicy.set(input, supported);
            // The catalog callback may enter this same mutation queue. Schedule it
            // after saving the preference; a slow upstream must not hold the switch.
            if (input.enabled && observed.revision !== input.expectedRevision) {
                // Some providers supply evidence passively, during a normal tab read.
                // Consume any fresh listing first; an optional active refresh is independent.
                setImmediate(() => refreshPickerCatalog(input.provider)
                    .then(() => options.autoAddPolicy.read().enabled.includes(input.provider) && options.onAutoAddEnabled?.(input.provider))
                    .catch(() => console.warn('Picker: catalog refresh deferred until the next check.')));
            }
            return { ok: true, autoAdd: { ...observed, supported } };
        });
    }

    async function unavailableStatus(call) {
        try {
            if (typeof call !== 'function') return { status: 'unavailable' };
            const value = await call();
            const safe = safeDto(value);
            return isPlainObject(safe) ? safe : { status: 'unavailable' };
        } catch {
            return { status: 'unavailable' };
        }
    }

    async function sidecarStatus() {
        return unavailableStatus(() => sidecarReader(filePaths));
    }

    async function clientsFromManifest(manifest) {
        const [openCodeStatus, hermesStatus] = await Promise.all([
            unavailableStatus(() => typeof openCode.status === 'function'
                ? openCode.status(manifest)
                : { status: 'unavailable' }),
            unavailableStatus(() => typeof hermes.status === 'function'
                ? hermes.status()
                : { status: 'unavailable' }),
        ]);
        return {
            claude: {
                status: 'managed-on-save',
                manifestRevision: isPositiveSafeInteger(manifest && manifest.revision) ? manifest.revision : null,
                publishedModelCount: Object.keys(manifest && isPlainObject(manifest.models) ? manifest.models : {}).length,
            },
            opencode: openCodeStatus,
            hermes: hermesStatus,
        };
    }

    async function clientsStatus() {
        return clientsFromManifest(await readCurrentManifest());
    }

    function manifestDto(manifest) {
        return {
            version: manifest.version,
            revision: manifest.revision,
            enabled: manifest.enabled,
        };
    }

    function publishedRows(manifest, candidates = new Map(), passive = {}, probes = {}, availability = getModelAvailability()) {
        const currentNow = normalizeNow(options.now);
        const publishedModels = isPlainObject(manifest.models) ? manifest.models : {};
        return Object.keys(publishedModels)
            .sort(compareText)
            .map(id => makeRow(
                id,
                publishedModels[id],
                candidates.get(id) || null,
                passive,
                probes,
                currentNow,
                freshMs,
                availability(id),
            ));
    }

    // Первый экран читает только локальный манифест. Discovery, Hermes API, OpenCode status,
    // health-agg и checksum sidecar живут в отдельных запросах: один медленный шлюз не должен
    // держать всю вкладку на «Loading...». Это также делает /api-gateway дешёвым источником
    // опубликованных 1M-моделей для вкладки a6api.
    async function state() {
        const manifest = await readCurrentManifest();
        const providers = typeof readProviders === 'function'
            ? [...await readProviders(filePaths.backendsPath)].sort(compareText)
            : null;
        return {
            ok: true,
            public: publicUrls,
            manifest: manifestDto(manifest),
            providers,
            ...(options.autoAddPolicy ? { autoAdd: { ...options.autoAddPolicy.read(), supported: catalogProviders(providers) } } : {}),
            models: publishedRows(manifest),
            candidatesLoaded: false,
        };
    }

    // Каталог - явная вторичная операция. UI вызывает её только после выбора провайдера.
    async function candidates({ providers } = {}) {
        const manifest = await readCurrentManifest();
        // Каталог собирается только по видимым вкладкам шлюзов: скрытый провайдер не должен стоить
        // ни сетевых запросов, ни строк в списке. Опубликованная строка остаётся всегда - прятать
        // её значило бы бросить точный ID без ручки.
        const visibleProviders = providers instanceof Set
            ? [...providers]
            : Array.isArray(providers) ? providers : null;
        const discoveryOptions = visibleProviders === null
            ? candidateOptions
            : { ...candidateOptions, providers: visibleProviders };
        const [candidatesRaw, passiveRaw, probesRaw] = await Promise.all([
            Promise.resolve().then(() => resolveCandidates(discoveryOptions)).catch(() => []),
            Promise.resolve().then(() => readPassive(filePaths)).catch(() => ({})),
            Promise.resolve().then(() => readProbes(filePaths)).catch(() => ({})),
        ]);
        const candidates = candidateMap(candidatesRaw);
        const passive = normalizePassive(passiveRaw);
        const probes = normalizeProbes(probesRaw);
        const currentNow = normalizeNow(options.now);
        const publishedModels = isPlainObject(manifest.models) ? manifest.models : {};
        const availability = getModelAvailability();
        const currentPublishedRows = publishedRows(manifest, candidates, passive, probes, availability);
        const visibleSet = visibleProviders === null ? null : new Set(visibleProviders);
        const candidateRows = [...candidates.values()]
            .filter(row => !Object.prototype.hasOwnProperty.call(publishedModels, row.id))
            .filter(row => visibleSet === null || visibleSet.has(row.provider))
            .sort((left, right) => compareText(left.provider, right.provider)
                || compareText(left.model, right.model)
                || compareText(left.id, right.id))
            .map(row => makeRow(
                row.id,
                null,
                row,
                passive,
                probes,
                currentNow,
                freshMs,
                availability(row.id),
            ));
        return {
            ok: true,
            public: publicUrls,
            manifest: manifestDto(manifest),
            models: currentPublishedRows.concat(candidateRows),
            candidatesLoaded: true,
        };
    }

    async function updateModel(rawInput) {
        const input = validateUpdateInput(rawInput);
        return serializeMutation(() => applyModel(input));
    }

    async function applyModel(input) {
        const current = await readCurrentManifest();
        if (current.revision !== input.expectedRevision) {
            throw new ApiGatewayDashboardError('api_gateway_revision_conflict', 'API Gateway manifest revision conflict.', 409);
        }
        const models = cloneModels(current.models);
        if (input.published) {
            const previous = isPlainObject(models[input.id]) ? models[input.id] : null;
            if (!previous && validatePublication) await validatePublication({ id: input.id, published: true });
            models[input.id] = {
                displayName: input.displayName,
                claudeBehavesAs: input.claudeBehavesAs,
                contextTokens: input.contextTokens,
                outputTokens: input.outputTokens,
                publishedAt: previous && validIso(previous.publishedAt)
                    ? previous.publishedAt
                    : new Date(normalizeNow(options.now)).toISOString(),
            };
        } else {
            delete models[input.id];
        }
        const result = await saveManifest({
            ...filePaths,
            expectedRevision: input.expectedRevision,
            draft: {
                enabled: current.enabled,
                models,
            },
            ...(!input.published ? { explicitlyHidden: input.id } : {}),
        });
        return safeDto(result);
    }

    // Serialize dashboard writers across Sync/readback; disk transactions retain their own locks.
    let mutationTail = Promise.resolve();

    function serializeMutation(operation) {
        const pending = mutationTail.then(operation);
        mutationTail = pending.catch(() => {});
        return pending;
    }

    async function setPublication(rawInput) {
        const input = { ...validatePublicationInput(rawInput) };
        return serializeMutation(() => applyPublication(input));
    }

    async function applyPublication(input) {
        const current = await readCurrentManifest();
        if (current.revision !== input.expectedRevision) {
            throw new ApiGatewayDashboardError('api_gateway_revision_conflict', 'API Gateway manifest revision conflict.', 409);
        }
        if (typeof readProviders === 'function') {
            const providers = await readProviders(filePaths.backendsPath);
            if (!providers.has(splitCanonicalId(input.id).provider)) {
                throw new ApiGatewayDashboardError('api_gateway_unknown_provider', 'Unknown API Gateway provider.', 404);
            }
        }
        const models = cloneModels(current.models);
        if (input.published) {
            if (validatePublication) await validatePublication({ id: input.id, published: true });
            if (!Object.hasOwn(models, input.id)) {
                models[input.id] = newPublication(input.id, new Date(normalizeNow(options.now)).toISOString());
            }
        } else {
            delete models[input.id];
        }
        const result = await saveManifest({
            ...filePaths,
            expectedRevision: input.expectedRevision,
            draft: { enabled: current.enabled, models },
            ...(!input.published ? { explicitlyHidden: input.id } : {}),
        });
        let latest;
        try { latest = await readCurrentManifest(); }
        catch {
            throw new ApiGatewayDashboardError(
                'api_gateway_publication_readback_failed', 'Publication readback failed.', 409,
            );
        }
        const expected = {
            version: current.version,
            revision: input.expectedRevision + 1,
            enabled: current.enabled,
            models,
            ...optOutFields(current, models, input.published ? undefined : input.id),
        };
        if (!result || result.ok !== true || result.revision !== expected.revision
            || !isDeepStrictEqual(latest, expected)) {
            throw new ApiGatewayDashboardError(
                'api_gateway_publication_readback_failed', 'Publication readback failed.', 409,
            );
        }
        let opencode = await syncPublication(latest);
        let observed;
        try { observed = await readCurrentManifest(); }
        catch {
            // The commit is known, but the current state is not. Never invent a revision or switch state.
            return {
                ok: true,
                manifest: null,
                model: { id: input.id, published: null },
                opencode: { ok: false, code: 'api_gateway_publication_readback_failed' },
            };
        }
        if (!isDeepStrictEqual(observed, latest)) {
            opencode = { ok: false, code: 'api_gateway_publication_changed' };
        }
        return {
            ok: true,
            manifest: manifestDto(observed),
            model: { id: input.id, published: Object.hasOwn(observed.models, input.id) },
            opencode,
        };
    }

    // Only a fresh snapshot of an explicitly enabled provider may introduce models. Gateway
    // candidates (including pricing/snapshots) never enter this path.
    async function publishDiscovered(provider) {
        const current = await readCurrentManifest();
        if (!current.enabled || !catalogProviders(await readProviders(filePaths.backendsPath)).includes(provider)) return;
        const snapshot = options.getPickerCatalog(provider);
        if (!Number.isFinite(snapshot?.freshForMs) || snapshot.freshForMs <= 0) return;
        const off = new Set(current.autoPublishOff);
        const added = textOnly(snapshot.models).filter(raw => typeof raw === 'string').map(raw => `${provider}/${raw}`)
            .filter(id => splitCanonicalId(id) && !Object.hasOwn(current.models, id) && !off.has(id));
        if (!added.length) return;
        const models = cloneModels(current.models);
        const stamp = new Date(normalizeNow(options.now)).toISOString();
        for (const id of added) models[id] = newPublication(id, stamp);
        const saved = await saveManifest({ ...filePaths, expectedRevision: current.revision,
            draft: { enabled: true, models }, catalogDiscovery: true });
        const latest = await readCurrentManifest();
        if (saved?.ok !== true || saved.revision !== current.revision + 1 ||
            !isDeepStrictEqual(latest, { ...current, revision: saved.revision, models })) {
            throw new ApiGatewayDashboardError('api_gateway_publication_readback_failed', 'Catalog publication readback failed.', 409);
        }
    }

    function refreshPickerCatalog(provider) {
        return serializeMutation(async () => {
            if (options.getPickerCatalog && options.autoAddPolicy.read().enabled.includes(provider)) await publishDiscovered(provider);
            return options.refreshPickerViews();
        });
    }

    async function syncPublication(manifest) {
        try {
            if (typeof openCode.sync !== 'function') {
                throw new ApiGatewayDashboardError('api_gateway_opencode_unavailable', 'OpenCode service is unavailable.', 503);
            }
            const expectedTargets = expectedOpenCodeTargets();
            const synced = await openCode.sync(manifest);
            if (!hasSyncedTargets(synced, expectedTargets) || synced.ok !== true) {
                throw new ApiGatewayDashboardError(
                    'api_gateway_opencode_sync_failed', 'OpenCode sync did not complete.', 409,
                );
            }
            const readback = typeof openCode.status === 'function' ? await openCode.status(manifest) : null;
            if (!hasSyncedTargets(readback, expectedTargets)
                || readback.targets.some(row => !synced.targets.some(target => target.label === row.label))) {
                throw new ApiGatewayDashboardError(
                    'api_gateway_opencode_readback_failed', 'OpenCode readback failed.', 409,
                );
            }
            return safeDto(synced);
        } catch (error) {
            return {
                ok: false,
                code: OPENCODE_ERROR_CODES.has(error && error.code)
                    ? error.code : 'api_gateway_opencode_transaction_failed',
            };
        }
    }

    async function openCodePreview() {
        if (typeof openCode.preview !== 'function') {
            throw new ApiGatewayDashboardError('api_gateway_opencode_unavailable', 'OpenCode service is unavailable.', 503);
        }
        return safeDto(await openCode.preview(await readCurrentManifest()));
    }

    async function openCodeSync() {
        if (typeof openCode.sync !== 'function') {
            throw new ApiGatewayDashboardError('api_gateway_opencode_unavailable', 'OpenCode service is unavailable.', 503);
        }
        return serializeMutation(async () => safeDto(await openCode.sync(await readCurrentManifest())));
    }

    async function hermesSync() {
        if (typeof hermes.sync !== 'function') {
            throw new ApiGatewayDashboardError('api_gateway_hermes_unavailable', 'Hermes service is unavailable.', 503);
        }
        return safeDto(await hermes.sync());
    }

    return {
        state,
        candidates,
        updateModel,
        setPublication,
        setAutoAdd,
        refreshPickerCatalog,
        sidecarStatus,
        clientsStatus,
        openCodePreview,
        openCodeSync,
        hermesSync,
    };
}

module.exports = {
    ApiGatewayDashboardError,
    createApiGatewayDashboardService,
};
