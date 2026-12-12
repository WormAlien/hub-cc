#!/usr/bin/env node
'use strict';
// probe-malibu-free-tier.js — живьём классифицирует модели Malibu по ДОСТУПНОСТИ на
// бесплатной квоте. Нужен, потому что каталог площадки врёт: у бесплатных моделей
// `available:true` при занятом пуле, а платные вообще отдают 403 не про занятость.
//
// Классы (все замерены 12.12.2026 ключом владельца, повторяемы):
//   free     — 200 на бесплатной квоте (депозит не нужен)
//   busy     — 429/503 no_provider_available: модель бесплатная, но слотов нет СЕЙЧАС
//   paid     — 403 routed_model_billing_unsupported: нужен депозит (квота не работает)
//   missing  — 404 model_not_found: алиас из каталога, но не за ним провайдера
//
// 🔴 Главная ловушка: каталог `/api/mp/v1/models` отдаёт КОРОТКИЕ алиасы
// (`glm-5.3-flash-uncensored`), а инференс принимает ПОЛНЫЕ ID
// (`Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2`) — ровно те, что площадка
// публикует в своей рекламе. Поэтому зонд пробует оба имени и запоминает рабочее.
//
// Запуск: node tools/probe-malibu-free-tier.js [--json]
// Ключ берётся из пула `routing/malibu-sessions.json` (active) или MALIBU_API_KEY.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const POOL = path.join(ROOT, 'routing', 'malibu-sessions.json');
const PANEL = 'https://malibu.tech/api/mp/v1';
const BASE = 'https://api.malibu.tech/v1';
const TIMEOUT_MS = 45000;

function apiKey() {
    if (process.env.MALIBU_API_KEY) return process.env.MALIBU_API_KEY.trim();
    try {
        const rows = JSON.parse(fs.readFileSync(POOL, 'utf8'));
        const list = Array.isArray(rows) ? rows : rows.sessions || [];
        const row = list.find(r => r.active && /^mp_/.test(String(r.api_key || ''))) || list.find(r => /^mp_/.test(String(r.api_key || '')));
        return row ? String(row.api_key) : '';
    } catch { return ''; }
}

// Полный ID для алиаса: берём `aliases[0]` из каталога панели, если он там есть.
async function fullIdsByAlias(key) {
    const map = new Map();
    try {
        const r = await fetch(`${PANEL}/models`, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
        });
        const d = await r.json();
        for (const m of d.data || []) {
            if (!m || typeof m.id !== 'string') continue;
            // У бесплатных моделей каталог отдаёт и `id`, и `aliases` — короткий алиас среди них.
            const names = [m.id, ...(Array.isArray(m.aliases) ? m.aliases : [])];
            for (const n of names) if (!map.has(n)) map.set(n, m.id);
        }
    } catch { /* каталога нет — работаем по коротким именам */ }
    return map;
}

async function classify(key, model) {
    let res;
    try {
        res = await fetch(`${BASE}/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({ model, max_tokens: 24, messages: [{ role: 'user', content: 'hi' }] }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (e) {
        return { status: 0, code: 'transport', kind: 'unknown', why: e.message };
    }
    let body = null;
    try { body = await res.json(); } catch { /* не JSON */ }
    const code = (body && body.error && body.error.code) || '';
    if (res.status === 200) return { status: 200, code: '', kind: 'free' };
    if (code === 'routed_model_billing_unsupported') return { status: res.status, code, kind: 'paid' };
    if (code === 'model_not_found') return { status: res.status, code, kind: 'missing' };
    if (res.status === 429 || res.status === 503 || code === 'no_provider_available') {
        return { status: res.status, code, kind: 'busy' };
    }
    return { status: res.status, code, kind: 'unknown' };
}

async function main() {
    const key = apiKey();
    if (!/^mp_/.test(key)) {
        console.error('нет ключа Malibu: положи активную запись в routing/malibu-sessions.json или задай MALIBU_API_KEY');
        return 2;
    }
    const aliasMap = await fullIdsByAlias(key);
    const aliases = [...new Set([...aliasMap.keys()])].sort();
    const out = [];
    for (const alias of aliases) {
        const full = aliasMap.get(alias);
        // Сначала полный ID (он и есть рабочий у бесплатных), потом сам алиас.
        const candidates = [...new Set([full, alias].filter(Boolean))];
        let picked = null;
        for (const name of candidates) {
            const r = await classify(key, name);
            if (r.kind === 'free' || r.kind === 'busy') { picked = { model: name, ...r }; break; }
            if (r.kind === 'paid' || r.kind === 'missing') { picked = { model: name, ...r }; break; }
            picked = { model: name, ...r };
        }
        out.push({ alias, full, ...picked });
        const tag = { free: 'FREE ', busy: 'BUSY ', paid: 'PAID ', missing: 'NOIDX', unknown: '?????' }[picked.kind] || '?????';
        console.log(`${tag} ${alias.padEnd(38)} -> ${picked.model}  (HTTP ${picked.status}${picked.code ? ' ' + picked.code : ''})`);
    }
    const free = out.filter(r => r.kind === 'free');
    const busy = out.filter(r => r.kind === 'busy');
    const paid = out.filter(r => r.kind === 'paid');
    console.log(`\nИТОГО: free=${free.length} busy=${busy.length} paid=${paid.length} missing=${out.filter(r => r.kind === 'missing').length}`);
    console.log('БЕСПЛАТНЫЕ (депозит не нужен):');
    for (const r of [...free, ...busy]) console.log(`  ${r.kind === 'free' ? '✓' : '~'} ${r.model}`);
    const file = path.join(require('node:os').tmpdir(), 'malibu-free-tier.json');
    fs.writeFileSync(file, JSON.stringify({ checkedAt: new Date().toISOString(), rows: out }, null, 2) + '\n');
    console.log(`\nevidence: ${file}`);
    if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
    return 0;
}

main().then(code => { process.exitCode = code; }).catch(e => { console.error('probe failed:', e.message); process.exitCode = 1; });
