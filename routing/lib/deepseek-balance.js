'use strict';
// deepseek-balance.js — баланс и курс официального DeepSeek API.
//
// Зачем отдельным модулем, а не телом dsBalance в transparent-proxy.js (46 тыс. строк):
// у площадки СВОЙ ответ на баланс, к New API он отношения не имеет, и логика «прочитать
// юани → перевести в доллары → отдать оба числа» живёт целиком здесь. Правка этой
// логики не должна проходить через файл, где рядом лежат 28 чужих шлюзов.
//
// ── Что читает ───────────────────────────────────────────────────────────────
// `GET https://api.deepseek.com/v1/user/balance`, Bearer-ключ (замер 14.12.2026):
//
//   { "is_available": true,
//     "balance_infos": [ { "currency": "CNY",
//                          "total_balance": "93.48",
//                          "granted_balance": "0.00",
//                          "topped_up_balance": "93.48" } ] }
//
// 🪤 Числа приходят СТРОКАМИ (не числами) — `parseFloat`, а не `typeof === 'number'`.
// 🪤 `is_available:false` бывает при ОТРИЦАТЕЛЬНОМ балансе (замер: `-4.73`): ключ жив,
//    но инференс отвечает `insufficient_balance_error`. Такой аккаунт отдаётся как
//    `dead` с нулём, а НЕ как «отрицательные деньги»: ноль честнее, потому что
//    потратить этот минус всё равно нельзя.
// 🪤 В массиве может быть несколько валют (CNY и USD) — берём CNY как основную
//    (у площадки CNY), иначе первую.
//
// ── Курс ─────────────────────────────────────────────────────────────────────
// Хаб считает всё в долларах (`MONEY_GW`, общая планка, сумма «Общий запас»), а
// DeepSeek показывает юани. Владелец 14.12.2026: «и юанями и долларами по курсу».
// Значит нужен курс, и он ОДИН на весь хаб — кеш в `routing/runtime/deepseek-fx.json`
// (папка в .gitignore). Источник — `open.er-api.com` (проверено 14.12.2026:
// `{"result":"success","base_code":"CNY","rates":{"USD":0.149523}}`), TTL 12 часов.
//
// 🪤 Курс НЕ запрашивается из статусбара и не из дашборда: бар рендерится на каждый
//    промпт, сеть там запрещена. Считает только сервер (эта функция), оба числа
//    кладутся в запись пула, и потребители читают готовое.
// 🪤 Источник недоступен — берём курс из файла, даже протухший: «вчерашний курс» лучше
//    пустой цифры. Файла нет вовсе — константа-заглушка с пометкой `estimated: true`,
//    чтобы в интерфейсе было видно, что цифра прикидочная.

const fs = require('fs');
const path = require('path');

const FX_FILE = path.join(__dirname, '..', 'runtime', 'deepseek-fx.json');
const FX_TTL_MS = 12 * 60 * 60 * 1000;
// Заглушка на «совсем холодный» старт: около фактического курса декабря 2026.
// Не «удобный» круглый 7.0 — при таком курсе разъезд ~4%, и цифра $ молча врёт.
const FX_FALLBACK_CNY_PER_USD = 6.687;
const FX_SOURCE = 'https://open.er-api.com/v6/latest/CNY';

let fxCache = { cnyPerUsd: 0, at: 0, estimated: true };

function readFxFile() {
    try {
        const raw = fs.readFileSync(FX_FILE, 'utf8');
        const d = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
        const cnyPerUsd = Number(d && d.cnyPerUsd);
        const at = Date.parse(String((d && d.at) || ''));
        if (!(cnyPerUsd > 0) || !Number.isFinite(at)) return null;
        return { cnyPerUsd, at, source: d.source || FX_SOURCE, estimated: d.estimated === true };
    } catch { return null; }
}

function writeFxFile(state) {
    try {
        fs.mkdirSync(path.dirname(FX_FILE), { recursive: true });
        const body = JSON.stringify({
            cnyPerUsd: state.cnyPerUsd,
            usdPerCny: Math.round((1 / state.cnyPerUsd) * 1e6) / 1e6,
            at: new Date(state.at).toISOString(),
            source: state.source || FX_SOURCE,
            estimated: state.estimated === true,
        }, null, 2) + '\n';
        const tmp = FX_FILE + '.tmp';
        fs.writeFileSync(tmp, body, 'utf8');
        fs.renameSync(tmp, FX_FILE);
    } catch { /* кеш — украшение: без него курс посчитается из константы */ }
}

/**
 * Курс «сколько юаней за один доллар». Читает кеш файла, при протухании пробует сеть.
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<{cnyPerUsd:number, at:number, estimated:boolean, source:string}>}
 */
async function fxRate(opts = {}) {
    const now = Date.now();
    const fromFile = readFxFile();
    const fresh = state => state && (now - state.at) < FX_TTL_MS && !state.estimated;

    if (!opts.force && fxCache.cnyPerUsd > 0 && fresh({ at: fxCache.at, estimated: fxCache.estimated })) {
        return fxCache;
    }
    if (!opts.force && fresh(fromFile)) {
        fxCache = { cnyPerUsd: fromFile.cnyPerUsd, at: fromFile.at, estimated: false };
        return fromFile;
    }

    try {
        const res = await fetch(FX_SOURCE, { signal: AbortSignal.timeout(10000) });
        if (res.ok) {
            const d = await res.json();
            const usdPerCny = Number(d && d.rates && d.rates.USD);
            if (usdPerCny > 0) {
                const state = { cnyPerUsd: 1 / usdPerCny, at: now, estimated: false, source: FX_SOURCE };
                fxCache = state;
                writeFxFile(state);
                return state;
            }
        }
    } catch { /* сеть — не повод терять цифру */ }

    // Сеть молчит: сначала последний известный из файла (пусть и протухший — он настоящий),
    // и только потом константа.
    if (fromFile) {
        fxCache = { ...fromFile, estimated: false };
        return fxCache;
    }
    fxCache = { cnyPerUsd: FX_FALLBACK_CNY_PER_USD, at: now, estimated: true, source: 'fallback' };
    return fxCache;
}

/** Разбор одного `balance_infos[]` — юани и остальные числа. Строки! */
function pickInfo(balanceInfos) {
    const list = Array.isArray(balanceInfos) ? balanceInfos : [];
    const byCurrency = cur => list.find(x => String((x && x.currency) || '').toUpperCase() === cur);
    return byCurrency('CNY') || list[0] || null;
}

const toNum = v => {
    const n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v));
    return Number.isFinite(n) ? n : null;
};

/**
 * Читает баланс ключа DeepSeek и отдаёт его сразу в двух валютах.
 *
 * Форма ответа — та же, что у `newapiApplyBalance` (её ждёт `MONEY_GW`):
 *   balance   — ОСТАТОК в USD (хаб считает деньги в долларах)
 *   balanceLocal / currency / currencySymbol  — остаток в юанях, как его видит кабинет
 *   currencyRate — сколько юаней за $1 (его печатает дашборд подписью «курс … за $1»)
 *   spent     — расход, если площадка его отдала (у `/user/balance` его нет → null)
 *
 * @param {{api_key?:string}} target — запись пула
 * @param {{force?:boolean}} [opts]
 */
async function readBalance(target, opts = {}) {
    const t = typeof target === 'string' ? { api_key: target } : (target || {});
    const apiKey = String(t.api_key || '').trim();
    if (!apiKey) return { status: 'no_key', error: 'ключа ещё нет' };

    let res;
    try {
        res = await fetch('https://api.deepseek.com/user/balance', {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Accept': 'application/json',
                // Заголовки Claude Code: у официального API фильтра по UA нет, но пусть
                // запрос выглядит одинаково со всеми прочими проверками хаба.
                'user-agent': 'claude-cli/2.1.270 (external, sdk-cli)',
            },
            signal: AbortSignal.timeout(15000),
        });
    } catch (e) { return { status: 'unknown', error: (e && e.message) || 'сеть' }; }

    if (res.status === 401 || res.status === 403) return { status: 'dead', error: `HTTP ${res.status}` };
    if (res.status !== 200) return { status: 'unknown', error: `HTTP ${res.status}` };

    let d = {};
    try { d = await res.json(); } catch { return { status: 'unknown', error: 'ответ не JSON' }; }

    const info = pickInfo(d.balance_infos);
    const total = toNum(info && info.total_balance);
    if (total == null) return { status: 'unknown', error: 'в ответе нет total_balance' };

    const granted = toNum(info && info.granted_balance);
    const currency = String((info && info.currency) || 'CNY').toUpperCase();
    const fx = await fxRate(opts);

    if (d.is_available === false || total <= 0) {
        // Отрицательный или нулевой баланс: ключ принимается, но платить нечем.
        // 🪤 `balance` (USD) отдаём 0 — в минус деньги хаба не уходят, и складывать
        // минус в «Общий запас» нельзя. Но `balanceLocal` отдаём НАСТОЯЩИЙ, включая
        // отрицательный: иначе в таблице стоит `¥0.00`, и по ней не понять, что ключ
        // в долгах, а не просто пуст (владелец 14.12.2026: «а ключи где, я же 3 кидал» —
        // ровно этот случай: человек ждал цифру −4.73, а видел ноль).
        return {
            status: 'dead',
            balanceSource: 'key',
            balance: 0,
            balanceLocal: total,
            granted: granted == null ? 0 : granted,
            spent: null,
            currency,
            currencySymbol: currency === 'CNY' ? '¥' : '$',
            currencyRate: Math.round(fx.cnyPerUsd * 100) / 100,
            fxEstimated: fx.estimated,
            error: d.is_available === false
                ? (total < 0 ? `в минусе (${total} ${currency})` : 'is_available=false (нет средств)')
                : 'нулевой баланс',
        };
    }

    const isCny = currency === 'CNY';
    return {
        status: 'live',
        balanceSource: 'key',
        // В долларах: хаб складывает пулы именно в них.
        balance: isCny ? Math.round((total / fx.cnyPerUsd) * 100) / 100 : total,
        // В юанях: то, что человек видит в кабинете DeepSeek.
        balanceLocal: isCny ? total : null,
        granted: isCny ? granted : (granted == null ? null : granted),
        spent: null,                     // /user/balance расхода не отдаёт
        currency,
        currencySymbol: isCny ? '¥' : '$',
        currencyRate: Math.round(fx.cnyPerUsd * 100) / 100,
        fxEstimated: fx.estimated,
    };
}

module.exports = { readBalance, fxRate, FX_FILE, FX_TTL_MS };
