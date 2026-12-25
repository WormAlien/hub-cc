'use strict';
// ─────────────────────────────────────────────────────────────────────────────
//  hub-balance.js — последний ИЗВЕСТНЫЙ баланс пулов для шапки хаба.
//
//  Читается с диска (routing/*-sessions.json), а не по HTTP у дашборда: цифра
//  нужна и когда дашборд лежит — как раз тогда её больше нигде и не увидеть.
//  Это кэш, который дашборд обновляет сам при опросе, поэтому число «последнее
//  известное», а не живое; хаб так его и подписывает.
//
//  🪤 Мёртвый ключ с остатком — не деньги. Такой же предикат стоит в сортировке
//  таблиц дашборда (ARCHITECTURE.md § «Таблица аккаунтов шлюза»): деньги на
//  отозванном ключе недоступны, и складывать их в «доступно» значит врать.
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');

const ROUTING = path.join(__dirname, '..', 'routing');

// Живые денежные шлюзы.
const POOLS = [
    { id: 'ar', file: 'agentrouter-sessions.json', name: 'AgentRouter' },
    { id: 'go', file: 'gorouter-sessions.json', name: 'GoRouter' },
    { id: 'jw', file: 'justwoker-sessions.json', name: 'JustWoker' },
    { id: 'tb', file: 'tabi-sessions.json', name: 'Tabi Token' },
    { id: 'xp', file: 'xpeach-sessions.json', name: 'XPeach' },
    // KKtoken (31.08) — восьмой шлюз, деньги живые, значит идёт в сумму шапки.
    { id: 'kk', file: 'kktoken-sessions.json', name: 'KKtoken' },
    { id: 'du', file: 'duduplus-sessions.json', name: 'DuduPlus' },
    { id: 'op', file: 'openpool-sessions.json', name: 'OpenPool', noMoney: true },
    { id: 'hl', file: 'hollow-sessions.json', name: 'Hollow' },
    { id: 'jv', file: 'jarvis-sessions.json', name: 'JarvisAI' },
    { id: 'ds', file: 'deepseek-sessions.json', name: 'DeepSeek' },
    { id: 'opm', file: 'openmo-sessions.json', name: 'OpenMo' },
    { id: 'ns', file: 'nous-sessions.json', name: 'Nous' },
    { id: 'iw', file: 'inferway-sessions.json', name: 'Inferway' },
    { id: 'mb', file: 'malibu-sessions.json', name: 'Malibu' },
    { id: 'tq', file: 'talos-sessions.json', name: 'TalosAPI' },
    { id: 'uc', file: 'uncensoredlabs-sessions.json', name: 'UncensoredLabs' },
    { id: 'xc', file: 'xingchi-sessions.json', name: 'Xingchi' },
    { id: 'fg', file: 'freegg-sessions.json', name: 'FreeGG' },
    { id: 'ax', file: 'apinex-sessions.json', name: 'APINEX' },
    { id: 'kv', file: 'kvotum-sessions.json', name: 'KVOTUM' },
    { id: 'tr', file: 'threerouter-sessions.json', name: 'ThreeRouter' },
    { id: 'pm', file: 'premier-sessions.json', name: 'Premier', noMoney: true },
    { id: 'vn', file: 'vani-sessions.json', name: 'Vani' },
    { id: 'dc', file: 'dacall-sessions.json', name: 'dacall.AI' },
    { id: 'cp', file: 'cleanapis-sessions.json', name: 'Clean APIs' },
    // Artbloom (2026-09-28) — свой шлюз, не New API, за Claude-каналом Amazon Kiro.
    // В сумму идёт наравне с соседями: деньги на аккаунте настоящие, а вот ЧИТАТЬ их
    // ключом площадка не даёт вовсе (шесть ручек баланса из шести - 404), поэтому цифра
    // появится только из ЛК куками профиля. Пока их нет, вкладка честно светит резерв.
    { id: 'ab', file: 'artbloom-sessions.json', name: 'Artbloom' },
    { id: 'fx', file: 'fxqidian-sessions.json', name: 'Fxqidian' },
    { id: 'ls', file: 'lsapi-sessions.json', name: 'Lingshu' },
    { id: 'bd', file: 'budsin-sessions.json', name: 'BudsAI' },
    { id: 'nv', file: 'nova-sessions.json', name: 'Nova' },
    { id: 'od', file: 'odyssey-sessions.json', name: 'Odyssey' },
    { id: 'bai', file: 'bai-sessions.json', name: 'B.AI' },
    { id: 'uk', file: 'getunikey-sessions.json', name: 'UniKey' },
    { id: 'ap', file: 'aipm-sessions.json', name: 'AIPM' },
    { id: 'ak', file: 'aikeysapi-sessions.json', name: 'AIKeysAPI' },
    // HCNsec (31.08) — девятый шлюз. Тариф токенный (не плоский за запрос), остаток
    // на аккаунте настоящий, поэтому в сумму «Общий запас» он тоже идёт.
    // 🪤 Складывается ТОЛЬКО поле `balance` — оно в долларах. Юаневая цифра панели живёт
    // отдельным `balanceLocal`, иначе ¥ попали бы в долларовую сумму с ошибкой ×7.3.
    { id: 'hn', file: 'hcnsec-sessions.json', name: 'HCNsec' },
    // WisdomSatan (2026-09-10) — десятый шлюз. Та же связка, что у hcnsec: New API,
    // тариф токенный, панель показывает остаток в ЮАНЯХ (`quota_display_type: CNY`,
    // курс 7.3 живьём из /api/status). Поэтому та же оговорка про `balance` в долларах
    // против `balanceLocal` в ¥ действует и здесь — ×7.3 иначе.
    { id: 'ws', file: 'wisdomsatan-sessions.json', name: 'WisdomSatan' },
];

function readPool(p) {
    if (p.noMoney) return { ...p, keys: 0, live: 0, available: 0, checkedAt: 0 };
    let rows = [];
    try {
        const doc = JSON.parse(fs.readFileSync(path.join(ROUTING, p.file), 'utf8'));
        rows = Array.isArray(doc) ? doc : (doc.accounts || doc.sessions || Object.values(doc).find(Array.isArray) || []);
    } catch {
        return { ...p, keys: 0, live: 0, available: 0, checkedAt: 0 };
    }

    let live = 0, available = 0, checkedAt = 0;
    for (const r of rows) {
        const dead = String(r.status || '').toLowerCase() === 'dead';
        const bal = Number(r.balance);
        if (!dead) live++;
        // В сумму идут только живые ключи с ОПРОШЕННОЙ цифрой: `balance` без
        // `balanceCheckedAt` — это не ноль, а «мы не знаем».
        if (!dead && Number.isFinite(bal) && r.balanceCheckedAt) available += Math.max(0, bal);
        const t = Date.parse(r.balanceCheckedAt || 0);
        if (Number.isFinite(t) && t > checkedAt) checkedAt = t;
    }
    return { ...p, keys: rows.length, live, available, checkedAt };
}

function balance() {
    const pools = POOLS.map(readPool);
    return {
        pools,
        keys: pools.reduce((s, p) => s + p.keys, 0),
        live: pools.reduce((s, p) => s + p.live, 0),
        available: pools.reduce((s, p) => s + p.available, 0),
        checkedAt: Math.max(0, ...pools.map(p => p.checkedAt)),
    };
}

module.exports = { balance, POOLS };
