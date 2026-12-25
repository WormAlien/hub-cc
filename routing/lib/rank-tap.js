'use strict';

// Observe objects already decoded by the gateway. Keep only counters and flags.
function createRankTap(res, { provider, model, models, start = Date.now(), record }) {
    if (typeof provider !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(provider)
        || provider === 'local' || typeof model !== 'string' || !model || model.length > 256
        || /[\x00-\x20\x7f]|:\/\//.test(model) || !models || !Object.hasOwn(models, `${provider}/${model}`)) return null;
    let first = null, tokens = null, failed = false, settled = false, streaming = false;
    const text = x => typeof x === 'string' && x.trim().length > 0;
    function observe(value) {
        try {
            if (value.error || value.type === 'error') failed = true;
            if (value.delta || value.content_block || value.choices?.[0]?.delta) streaming = true;
            const count = value.usage?.output_tokens ?? value.usage?.completion_tokens;
            if (Number.isSafeInteger(count) && count > 0) tokens = count;
            if (first !== null) return;
            const block = b => text(b?.text) || (b?.type === 'tool_use' && text(b.id) && text(b.name));
            if (block(value.content_block) || text(value.delta?.text)
                || (Array.isArray(value.content) && value.content.some(block))
                || (Array.isArray(value.choices) && value.choices.some(choice => {
                    const part = choice?.message || choice?.delta;
                    return text(part?.content) || (Array.isArray(part?.tool_calls)
                        && part.tool_calls.some(call => text(call?.function?.name)));
                }))) first = Date.now();
        } catch { /* Ignore unknown shapes. */ }
    }
    function finish(reason) {
        if (settled) return;
        settled = true;
        const at = Date.now();
        const code = res.statusCode;
        const outcome = reason || (code === 429 ? 'limit' : code >= 400 && code < 500 ? 'excluded'
            : code >= 200 && code < 300 && !failed && first !== null ? 'success' : 'failure');
        const ok = outcome === 'success';
        try {
            const write = record || require('./rank-local').record;
            write({ provider, model, at, outcome, ttft: ok && streaming ? Math.max(0, first - start) : null,
                tps: ok && streaming && tokens > 1 && at > first ? (tokens - 1) * 1000 / (at - first) : null });
        } catch { /* Writer failures must never affect traffic. */ }
    }
    res.once('finish', () => finish());
    res.once('close', () => finish(failed ? 'failure' : 'excluded'));
    return { observe, upstreamError: () => { failed = true; } };
}

module.exports = { createRankTap };
