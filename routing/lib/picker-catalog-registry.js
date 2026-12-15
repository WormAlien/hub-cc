'use strict';

// Ephemeral catalog evidence, not a publication list. Preserve raw provider IDs;
// carry only the fields needed for identity and the Gateway's text-model filter.
function parseListing(body, { scopeComplete = false, rows = body?.data, strings = false } = {}) {
    if (!Array.isArray(rows) || !body || body.error || body.ok === false || body.success === false || body.stale || body.cached) return;
    let complete = scopeComplete && body.complete !== false && !body.partial
        && !body.has_more && !body.hasMore && !body.next && !body.next_cursor && !body.next_page
        && (body.total === undefined || body.total === rows.length);
    const models = new Map();
    for (const row of rows) {
        const id = strings && typeof row === 'string' ? row : row?.id;
        if (typeof id !== 'string' || !id || /[\s\x00-\x1f\x7f]/u.test(id)) { complete = false; continue; }
        models.set(id, { id, supported_endpoint_types: Array.isArray(row.supported_endpoint_types)
            ? row.supported_endpoint_types.filter(t => typeof t === 'string') : [] });
    }
    return { models: [...models.values()], complete };
}

function createPickerCatalogRegistry({ providers: passive = [], agentRouterPort, agentRouterScope = () => true,
    agentRouterCatalog = null, now = Date.now, ttlMs = 300_000, onChange = () => {} }) {
    const entries = new Map();
    const providers = new Set(['agentrouter', ...passive]);
    let agentRequest, checkedScope, agentNextAt = 0;

    function snapshot(provider) {
        const hit = entries.get(provider);
        const freshForMs = hit ? hit.expiresAt - now() : 0;
        if (freshForMs > 0 && (!hit.isCurrent || hit.isCurrent())) return { models: hit.models, complete: hit.complete, freshForMs };
    }
    function availability() {
        const lookups = new Map();
        return id => {
            const slash = id.indexOf('/'), provider = id.slice(0, slash);
            if (slash < 1 || !providers.has(provider)) return;
            if (!lookups.has(provider)) {
                const view = snapshot(provider);
                lookups.set(provider, { ids: new Set(view?.models.map(m => m.id)), complete: view?.complete });
            }
            const { ids, complete } = lookups.get(provider);
            return ids.has(id.slice(slash + 1)) ? 'listed' : complete ? 'missing' : 'unknown';
        };
    }
    function observe(provider, body, options) {
        if (provider === 'agentrouter' || !providers.has(provider)) return;
        const listing = parseListing(body, options);
        // A single tab/account read never proves provider-wide absence. Do not let it
        // overwrite fresher complete evidence produced by the background union check:
        // the next tab click must not turn a confirmed missing model back to unknown
        // before the background reader runs again.
        const hit = entries.get(provider);
        const completeEvidence = hit?.complete && hit.expiresAt > now() && (!hit.isCurrent || hit.isCurrent());
        if (!listing) {
            if (!completeEvidence) entries.delete(provider);
            return;
        }
        if (!options?.scopeComplete && completeEvidence) return;
        entries.set(provider, { ...listing, expiresAt: now() + ttlMs, isCurrent: options?.isCurrent });
        // The tab returns its original read-only response independently of the
        // serialized picker writer. Never retain credentials or raw bodies.
        void Promise.resolve().then(() => onChange(provider)).catch(() => {});
    }
    function refreshAgentRouter() {
        if (agentRequest) return agentRequest;
        const scope = agentRouterScope();
        if (scope == null) { entries.delete('agentrouter'); return Promise.resolve(); }
        if (scope === checkedScope && agentNextAt > now()) return Promise.resolve();
        const isCurrent = () => agentRouterScope() === scope;
        agentRequest = (async () => {
            let listing;
            try {
                if (agentRouterCatalog) {
                    // 🔴 Каталог AgentRouter зависит от ГРУППЫ аккаунта: `core` отдаёт
                    // gemini, `default` - нет (замер 14.12.2026). Пока источником был
                    // конвертер с ОДНИМ активным ключом, половина моделей выглядела
                    // «недоступной», стоило выбрать default-аккаунт. Вызывающий код
                    // отдаёт объединение по группам; если он его не дал - старый путь.
                    const body = await agentRouterCatalog();
                    if (body) listing = parseListing(body, { scopeComplete: true });
                } else {
                    // The converter supplies its own active credential. Do not call
                    // the keepalive, dashboard key/session handlers or quota APIs.
                    const response = await fetch(`http://127.0.0.1:${agentRouterPort}/v1/models`, {
                        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(4500),
                    });
                    if (response.status === 200) listing = parseListing(await response.json(), { scopeComplete: true });
                }
            } catch { /* failure is unknown, not an empty catalog */ }
            checkedScope = scope;
            // Refresh a complete listing before its five-minute evidence expires,
            // so the next 60-second tick does not land on an empty gap.
            const early = ttlMs > 120_000 ? ttlMs - 60_000 : Math.ceil(ttlMs / 2);
            agentNextAt = now() + (listing?.complete ? early : Math.min(ttlMs, 45_000));
            if (listing && isCurrent()) entries.set('agentrouter', { ...listing, expiresAt: now() + ttlMs, isCurrent });
            else entries.delete('agentrouter');
            await onChange('agentrouter');
        })().finally(() => { agentRequest = null; });
        return agentRequest;
    }
    return { providers: () => [...providers], snapshot, availability, observe, forget: p => entries.delete(p), refreshAgentRouter };
}

module.exports = { createPickerCatalogRegistry };
