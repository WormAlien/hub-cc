#!/usr/bin/env node
'use strict';
// check-malibu-free-tier-guard.js — регресс на «платную модель нельзя применить».
//
// Зачем. У Malibu нет ни поля цены, ни `free/`-префикса (в отличие от APINEX), а каталог
// помечает `available:true` у всех подряд — включая платные и даже те, что прямо сейчас
// отвечают `429 at capacity`. Клик по такой чипе молча записал бы в settings.json модель,
// которая гарантированно отдаёт 403 `routed_model_billing_unsupported`, и человек искал бы
// причину в агенте, а не в тарифе.
//
// Что проверяет:
//   1. В исходнике объявлен явный список бесплатных (по ЖИВОМУ замеру, не по каталогу).
//   2. `handleMbSetModel` отказывает платной модели 409 и называет бесплатные.
//   3. Явный `allowPaid:true` обходит отказ (владелец с депозитом должен уметь).
//   4. В дашборде платная чипа без `onclick` (нельзя применить кликом) и с бейджем PAID.
//   5. Зонд `probe-malibu-free-tier.js` существует и умеет оба имени (короткий алиас и
//      полный ID) — иначе он повторит ошибку «алиас есть, модели нет».
//
// Запуск: node tools/check-malibu-free-tier-guard.js

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PROXY = path.join(ROOT, 'routing', 'transparent-proxy.js');
const DASH = path.join(ROOT, 'routing', 'proxy-dashboard.html');
const PROBE = path.join(ROOT, 'tools', 'probe-malibu-free-tier.js');

let pass = 0;
const fails = [];
const ok = n => { pass += 1; console.log(`  \x1b[32m✓\x1b[0m ${n}`); };
const bad = (n, why) => { fails.push(`${n}: ${why}`); console.log(`  \x1b[31m✗\x1b[0m ${n}\n      ${why}`); };
const t = (n, fn) => { try { const r = fn(); if (r === true || r === undefined) ok(n); else bad(n, String(r)); } catch (e) { bad(n, e.message); } };

const proxy = fs.readFileSync(PROXY, 'utf8');
const dash = fs.readFileSync(DASH, 'utf8');

function blockOf(src, startMarker, endMarker = '\n}') {
    const i = src.indexOf(startMarker);
    if (i < 0) return '';
    const j = src.indexOf(endMarker, i);
    return j < 0 ? '' : src.slice(i, j);
}

t('список бесплатных объявлен константой по замеру', () => {
    const m = proxy.match(/const MB_FREE_MODELS = new Set\(\[([\s\S]*?)\]\);/);
    if (!m) return 'нет MB_FREE_MODELS';
    const ids = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
    if (!ids.length) return 'список пуст';
    // Ровно те две, что дали 200 на бесплатной квоте (замер 12.12.2026).
    for (const want of ['glm-5.3-flash-uncensored', 'llama-3.2-3b-instruct']) {
        if (!ids.includes(want)) return `нет ${want} в списке (${ids.join(', ')})`;
    }
    // Платные в список попасть не должны.
    for (const paid of ['claude-opus-5.5', 'glm-5.3-uncensored', 'deepseek-v4.1-flash']) {
        if (ids.includes(paid)) return `платная ${paid} объявлена бесплатной`;
    }
    return true;
});

t('каталог отдаёт признак free из этого списка', () => {
    if (!/free: MB_FREE_MODELS\.has\(m\.id\)/.test(proxy)) return 'нет поля free в handleMbModels';
    return true;
});

const setModel = blockOf(proxy, 'async function handleMbSetModel(req, res) {');

t('handleMbSetModel отказывает платной модели', () => {
    if (!setModel) return 'нет handleMbSetModel';
    if (!/MB_FREE_MODELS\.has\(m\)/.test(setModel)) return 'нет проверки на бесплатность';
    if (!/jsonRes\(res, 409/.test(setModel)) return 'нет отказа 409';
    if (!/paid: true/.test(setModel)) return 'отказ не помечен paid:true';
    if (!/freeModels: \[\.\.\.MB_FREE_MODELS\]/.test(setModel)) return 'отказ не называет бесплатные';
    return true;
});

t('явный allowPaid обходит отказ', () => {
    if (!/body\.allowPaid !== true/.test(setModel)) return 'нет обхода allowPaid';
    return true;
});

t('отказ стоит ДО записи settings.json', () => {
    const iGuard = setModel.indexOf('MB_FREE_MODELS.has(m)');
    const iWrite = setModel.indexOf('writeFileSync(MB_ACTIVE_MODEL_FILE');
    if (iGuard < 0 || iWrite < 0) return 'не нашёл точку отказа или записи';
    if (iGuard > iWrite) return 'отказ стоит ПОСЛЕ записи — модель уже применена';
    return true;
});

const renderMb = blockOf(dash, 'async function renderMbModels(models) {');

t('платная модель уходит в свёрнутую группу, а не в верхний список', () => {
    if (!renderMb) return 'нет renderMbModels';
    // Признак с бэкенда, посчитанный по живому замеру.
    if (!/const isFree = m\.free === true;/.test(renderMb)) return 'нет проверки m.free';
    // 🔴 Ключевая строка: платная получает 'missing', и именно это сворачивает `fold`.
    // Первая редакция оставляла 'listed' (её ставил `modelRows`), и платные висели сверху
    // при любом виде чипа — `fold` читает свойство строки, а не разметку.
    if (!/const availability = isFree \? 'listed' : 'missing';/.test(renderMb)) {
        return 'нет availability=missing для платной — fold её не свернёт';
    }
    if (!/publication\.fold\(host, entries, empty\)/.test(renderMb)) return 'нет вызова publication.fold';
    // Комментарий внутри функции намеренно упоминает renderModelList (объясняет, почему НЕ он),
    // поэтому слово в комментарии не считается - проверяем сам вызов.
    const codeOnly = renderMb.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    if (/publication\??\.renderModelList\(/.test(codeOnly)) return 'снова renderModelList — modelRows перетрёт availability на listed';
    return true;
});

t('платную нельзя применить, но можно скопировать ID', () => {
    const iPaid = renderMb.indexOf('const chip = !isFree');
    if (iPaid < 0) return 'нет ветки платной';
    const iEnd = renderMb.indexOf('</span>`)', iPaid);
    const paidBranch = renderMb.slice(iPaid, iEnd);
    if (/mbSelectModel/.test(paidBranch)) return 'в платной ветке есть mbSelectModel — клик применит';
    if (!/cursor-not-allowed/.test(paidBranch)) return 'нет визуального признака «нельзя»';
    if (!/PAID/.test(paidBranch)) return 'нет бейджа PAID';
    if (!/copyModelCmd/.test(paidBranch)) return 'потеряно копирование ID (им и возвращают модель)';
    return true;
});

t('бесплатная кликабельна и помечена FREE', () => {
    const iFree = renderMb.indexOf(': modelPublicationChip("malibu", id,');
    if (iFree < 0) return 'нет ветки бесплатной';
    const freeBranch = renderMb.slice(iFree, renderMb.indexOf('return { availability', iFree));
    if (!/mbSelectModel/.test(freeBranch)) return 'бесплатную нельзя применить';
    if (!/FREE/.test(freeBranch)) return 'нет бейджа FREE';
    return true;
});

t('зонд существует и пробует оба имени', () => {
    if (!fs.existsSync(PROBE)) return 'нет tools/probe-malibu-free-tier.js';
    const src = fs.readFileSync(PROBE, 'utf8');
    if (!/routed_model_billing_unsupported/.test(src)) return 'зонд не знает класс 403';
    if (!/no_provider_available/.test(src)) return 'зонд не знает класс 429/503';
    if (!/model_not_found/.test(src)) return 'зонд не знает класс 404';
    if (!/aliases/.test(src)) return 'зонд не берёт полные ID из aliases';
    return true;
});

t('шапка вкладки не обещает бесплатность всем моделям', () => {
    const m = dash.match(/<p class="text-sm text-muted mt-1">ключи <code class="font-mono text-teal text-xs">malibu\.tech<\/code>[\s\S]*?<\/p>/);
    if (!m) return 'не нашёл подпись вкладки';
    if (!/FREE/.test(m[0]) && !/бесплатн/i.test(m[0])) return 'подпись не объясняет, где FREE, а где PAID';
    return true;
});

// ── Дневная квота: показ как баланс и участие в авторотации ─────────────────
const KEEPALIVE = path.join(ROOT, 'routing', 'keepalive-proxy.js');
const keepalive = fs.existsSync(KEEPALIVE) ? fs.readFileSync(KEEPALIVE, 'utf8') : '';

t('дневная квота читается из /usage и возвращается вместе с балансом', () => {
    const src = blockOf(proxy, 'async function mbBalance(target, opts = {}) {');
    if (!src) return 'нет mbBalance';
    if (!/MB_PANEL_URL\}\/usage/.test(src)) return 'mbBalance не ходит в /usage';
    if (!/daily_tokens_limit/.test(src) || !/daily_tokens_remaining/.test(src)) return 'нет полей квоты';
    if (!/unit: 'tokens'/.test(src)) return 'квота не помечена unit: tokens';
    return true;
});

t('квота пишется в пул до newapiApplyBalance — кик на нуле видит свежую цифру', () => {
    const src = blockOf(proxy, 'function mbApplyBalance(target, bal) {');
    if (!src) return 'нет mbApplyBalance';
    const iQuota = src.indexOf('target.quota =');
    const iApply = src.indexOf('newapiApplyBalance(target, bal');
    if (iQuota < 0) return 'mbApplyBalance не сохраняет quota';
    if (iApply < 0) return 'mbApplyBalance не зовёт newapiApplyBalance';
    if (iQuota > iApply) return 'квота пишется после apply — moneyKickOnZero не увидит ноль';
    return true;
});

t('Malibu ротируется по токенам: quotaMode и ветка unit=tokens', () => {
    if (!/mb: \{[^\n]*quotaMode: true/.test(proxy)) return 'у mb нет quotaMode';
    const src = blockOf(proxy, 'function moneyLeft(s, p) {');
    if (!src) return 'нет moneyLeft';
    if (!/q\.unit === 'tokens'/.test(src)) return 'moneyLeft не знает unit=tokens';
    return true;
});

t('keepalive узнаёт Malibu по хосту апстрима', () => {
    if (!keepalive) return 'нет routing/keepalive-proxy.js';
    if (!/'api\.malibu\.tech': 'mb'/.test(keepalive)) return "нет GW_BY_HOST['api.malibu.tech']";
    return true;
});

t('дашборд показывает остаток токенов вместо денег', () => {
    if (!/malibu:[^\n]*quotaUnit: true/.test(dash)) return 'у Malibu нет quotaUnit';
    if (!/function mbBalanceCell\(s, kJ\) \{[\s\S]*?unit === 'tokens'[\s\S]*?fmtTok\(q\.remaining\)/.test(dash)) {
        return 'mbBalanceCell не рисует остаток токенов';
    }
    return true;
});

const STATUSLINE = path.join(ROOT, 'routing', 'statusline-autoreger.sh');
t('статусбар Claude Code показывает квоту токенов, а не $0', () => {
    const src = fs.existsSync(STATUSLINE) ? fs.readFileSync(STATUSLINE, 'utf8') : '';
    if (!src) return 'нет routing/statusline-autoreger.sh';
    if (!/quota_mode=1; quota_rem/.test(src)) return 'gauge не переключается на квоту';
    if (!/ tok%s/.test(src)) return 'в выводе бара нет подписи tok';
    return true;
});

const XC_TURNS = path.join(ROOT, 'routing', 'statusline-xingchi-turns.js');
t('статусбар считает ходы Xingchi из подсказки конвертера, а не из транскрипта', () => {
    const bar = fs.existsSync(STATUSLINE) ? fs.readFileSync(STATUSLINE, 'utf8') : '';
    if (!bar) return 'нет statusline-autoreger.sh';
    if (!/xingchi-turns\.json/.test(bar)) return 'бар не читает routing/xingchi-turns.json';
    if (/\$transcript_path/.test(bar)) return 'бар всё ещё считает по транскрипту - счёт завышен';
    const proxy = fs.readFileSync(path.join(ROOT, 'routing', 'xingchi-proxy.js'), 'utf8');
    if (!/role === 'assistant'/.test(proxy)) return 'конвертер не считает assistant-сообщения запроса';
    if (!/TURNS_FILE/.test(proxy)) return 'конвертер не пишет подсказку для бара';
    const rd = fs.existsSync(XC_TURNS) ? fs.readFileSync(XC_TURNS, 'utf8') : '';
    if (!rd) return 'нет statusline-xingchi-turns.js';
    if (!/30 \* 60_000/.test(rd)) return 'нет отсева протухшей подсказки';
    return true;
});

t('ходы считаются отдельно по клиентам, а не одной цифрой на всех', () => {
    const proxy = fs.readFileSync(path.join(ROOT, 'routing', 'xingchi-proxy.js'), 'utf8');
    // Один файл на Claude Code и Hermes врал: бар показывал ходы соседнего диалога.
    if (!/v: 2, sessions/.test(proxy)) return 'конвертер не ведёт карту сессий';
    if (!/x-session-id/.test(proxy)) return 'ключ сессии из x-session-id не читается';
    if (!/claude-cli/.test(proxy) || !/hermes/.test(proxy)) return 'клиенты не разводятся по User-Agent';
    if (!/x-xingchi-turns/.test(proxy)) return 'нет заголовка с текущим счётом';
    const rd = fs.readFileSync(path.join(ROOT, 'routing', 'statusline-xingchi-turns.js'), 'utf8');
    if (!/--key|wantKey/.test(rd)) return 'читатель не умеет выбирать запись по ключу';
    return true;
});

t('обновление доставляет статусбар: install.sh зовёт enable-statusline', () => {
    // doPostUpdate выполняет install.sh/install-mac.sh, поэтому если установщик зовёт
    // enable-statusline.js, новый бар доезжает и при обновлении, а не только при первой
    // установке. Рабочий скрипт живёт в репо, шим лишь читает оттуда путь - значит
    // git pull обновляет сам бар без переустановки.
    for (const installer of ['install.sh', 'install-mac.sh']) {
        const src = fs.readFileSync(path.join(ROOT, installer), 'utf8');
        if (!/tools\/enable-statusline\.js/.test(src)) return `${installer} не подключает статусбар`;
    }
    const hub = fs.readFileSync(path.join(ROOT, 'hub.js'), 'utf8');
    if (!/install\.sh|install-mac\.sh/.test(hub)) return 'post-update не зовёт установщик';
    const enabler = fs.readFileSync(path.join(ROOT, 'tools', 'enable-statusline.js'), 'utf8');
    if (!/statusline-shim\.sh/.test(enabler)) return 'enable-statusline не копирует шим';
    return true;
});

console.log(`\ncheck-malibu-free-tier-guard: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exitCode = 1;
