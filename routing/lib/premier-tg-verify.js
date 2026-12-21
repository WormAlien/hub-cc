'use strict';
// Premier: авто-подтверждение Telegram-подписки аккаунта через Telegram-аккаунт из ТГ-пула.
//
// С 21.12.2026 API Premier отвечает 403 `telegram_subscription_required`
// («Verify Telegram membership at https://eide.pro/developers») для аккаунтов
// без подтверждённой Telegram-подписки. Флоу сайта: /developers ->
// POST /api/dev/telegram/link -> t.me/EideAiBot?start=<token> ->
// бот «Подтвердить привязку» (callback bind:<data>) -> сообщение с каналами
// и кнопкой «Check membership» (callback check) -> подписка на каналы ->
// check -> status ok:true. Здесь этот флоу повторяется через gramjs (auth_key
// из tg_pool), без окна браузера. Каналы и токен реальные, запросы к Prelier
// идут с cookie профиля аккаунта (only host eide.pro).
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const premierApi = require('./premier-api');
const { readProfileCookies } = require('./newapi-account');
const tgPool = require('../../freemodel/lib/tg-pool');
const tgHealth = require('../../freemodel/lib/tg-health');
const tgClient = require('../../freemodel/lib/tg-client');

const ORIGIN = 'https://eide.pro';
const BOT_USERNAME = 'EideAiBot';
const REQUEST_TIMEOUT_MS = 15000;
const TG_CALL_TIMEOUT_MS = 15000;

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label || 'operation'} timeout ${ms}мс`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Cookie для eide.pro из живого профиля аккаунта; snapshot — запасной путь.
// Заголовок не смешивает домены: только хосты eide.pro (см. premier-api.siteCookieHeader).
function eideCookieHeader(target) {
    const label = premierApi.labelFor(target);
    if (!label) return null;
    let cookies = [];
    const profile = path.join(ROOT, 'premier', 'profiles', label);
    try { cookies = readProfileCookies(profile) || []; } catch {}
    const pick = (list, hostOf) => list.filter(c => {
        const h = String(hostOf(c) || '').replace(/^\./, '').toLowerCase();
        const expOk = !(typeof c.expires === 'number' && c.expires > 0 && c.expires * 1000 <= Date.now());
        return h === 'eide.pro' && c.name && c.value && expOk && !/[\r\n;]/.test(c.name + c.value);
    });
    let live = pick(cookies, c => c.host || c.domain);
    if (!live.some(c => c.name === 'premier_session')) {
        const snap = premierApi.readSnapshot(target);
        const snapCookies = (snap && snap.cookies) || [];
        const snapLive = pick(snapCookies, c => c.domain || c.host);
        if (snapLive.some(c => c.name === 'premier_session')) live = snapLive;
    }
    if (!live.length) return null;
    return live.map(c => c.name + '=' + c.value).join('; ');
}

async function premierRequest(cookie, pathname, { method = 'GET', body = null, fetchImpl = fetch } = {}) {
    const headers = {
        Accept: 'application/json',
        Cookie: cookie,
        Origin: ORIGIN,
        Referer: ORIGIN + '/developers',
    };
    if (body !== null) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(ORIGIN + pathname, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, ok: res.ok, data };
}

async function premierTgStatus(cookie, opts) {
    const r = await premierRequest(cookie, '/api/dev/telegram/status', opts);
    if (r.status === 401) return { state: 'unauth', ok: false, linked: false, channels: [], error: 'Сессия Premier истекла, войди заново' };
    if (!r.ok || !r.data) return { state: 'error', ok: false, linked: false, channels: [], error: r.data && r.data.error || ('HTTP ' + r.status) };
    return r.data;
}

async function premierTgLink(cookie, opts) {
    const r = await premierRequest(cookie, '/api/dev/telegram/link', { ...opts, method: 'POST', body: {} });
    if (!r.ok || !r.data || !r.data.url) {
        return { ok: false, error: (r.data && r.data.error) || ('HTTP ' + r.status), code: r.data && r.data.code };
    }
    const m = /[?&]start=([A-Za-z0-9_-]+)/.exec(String(r.data.url));
    return m ? { ok: true, url: r.data.url, token: m[1] } : { ok: false, error: 'в ссылке нет start-токена' };
}

function channelUsername(url) {
    const m = /t\.me\/([A-Za-z0-9_]{4,64})/.exec(String(url || ''));
    return m ? m[1] : null;
}

function reactButtons(msg) {
    try {
        const rm = msg && msg.replyMarkup;
        if (!rm || !rm.rows) return [];
        return rm.rows.flatMap(row => (row.buttons || []).map(b => ({
            text: b.text || '',
            data: Buffer.isBuffer(b.data) ? b.data.toString('utf8') : (b.data ? String(b.data) : (b.url || null)),
        })));
    } catch { return []; }
}

// Найдите свежее (id > sinceId) сообщение бота, где predicate(msg,buttons) истинен.
async function waitBotMessage(client, bot, { sinceId = 0, predicate, timeoutMs = 20000, label = 'bot message' }) {
    const deadline = Date.now() + timeoutMs;
    let lastSeen = sinceId;
    while (Date.now() < deadline) {
        let history = [];
        try {
            const res = await withTimeout(client.invoke(new (require('telegram').Api.messages.GetHistory)({
                peer: bot, limit: 10, offsetId: 0,
            })), 8000, 'GetHistory');
            history = (res.messages || []).slice().sort((a, b) => Number(a.id) - Number(b.id));
        } catch {}
        for (const m of history) {
            if (Number(m.id) <= lastSeen) continue;
            const btns = reactButtons(m);
            const hit = predicate(m, btns);
            if (hit) return { msg: m, buttons: btns };
            if (Number(m.id) > lastSeen) lastSeen = Number(m.id);
        }
        await sleep(600);
    }
    throw new Error('не дождались сообщения бота: ' + label);
}

function latestBotMessageId(client, bot) {
    return withTimeout(client.invoke(new (require('telegram').Api.messages.GetHistory)({
        peer: bot, limit: 1, offsetId: 0,
    })), 8000, 'GetHistory').then(r => {
        const list = r.messages || [];
        return list.length ? Number(list[0].id) : 0;
    }).catch(() => 0);
}

// Живой ответ бота (21.12): «This Telegram is linked or in a deletion cooldown.»
// / «Этот Telegram уже привязан». Один TG = один Premier-аккаунт.
function isBusyText(text) {
    return /linked or in a deletion cooldown|другой аккаунт|another account|already (linked|bound)|уже привязан|is linked/i.test(String(text || ''));
}

async function clickButton(client, bot, msgId, data, label) {
    const { Api } = require('telegram');
    await withTimeout(client.invoke(new Api.messages.GetBotCallbackAnswer({
        peer: bot, msgId, data: Buffer.from(String(data)), cacheTime: 0,
    })), TG_CALL_TIMEOUT_MS, label || 'callback');
}

// Оформить подписку на каналы из status.channels (ошибка «уже подписан» — норма).
async function joinPremierChannels(client, channels) {
    const { Api } = require('telegram');
    const joined = [], failed = [];
    for (const ch of channels || []) {
        if (ch && ch.missing === false) continue;
        const username = channelUsername(ch && ch.url);
        if (!username) continue;
        try {
            await withTimeout(client.invoke(new Api.channels.JoinChannel({ channel: username })), TG_CALL_TIMEOUT_MS, 'JoinChannel');
            joined.push(username);
        } catch (e) {
            const msg = String(e && e.message || e);
            if (/ALREADY_PARTICIPANT|USER_ALREADY_PARTICIPANT/i.test(msg)) joined.push(username);
            else failed.push({ username, error: msg.slice(0, 120) });
        }
    }
    return { joined, failed };
}

// Полный флоу для одного Premier-аккаунта с одним Telegram-аккаунтом.
// target — запись пула Premier (id/api_key/email); tgEntry — запись tg_pool (phone/dc_id/auth_key_hex).
// opts.onLinked(tgPhone) — вызывается сразу после привязки, чтобы сохранить занятость TG.
async function verifyWithTg(target, tgEntry, opts = {}) {
    const cookie = opts.cookie || eideCookieHeader(target);
    if (!cookie) return { ok: false, reason: 'no_eide_session', error: 'нет сессии еide.pro в профиле аккаунта' };
    const st0 = await premierTgStatus(cookie);
    if (st0.state === 'unauth') return { ok: false, reason: 'no_eide_session', error: st0.error };
    if (st0.error) return { ok: false, reason: 'status_error', error: st0.error };
    if (st0.ok || st0.state === 'yes') return { ok: true, already: true, state: st0.state, linked: true, channels: st0.channels || [] };

    const log = opts.log || (() => {});
    let client = null, bot = null;
    let linkedThisRun = false;
    const phone = String(tgEntry.phone);
    try {
        const created = await tgClient.createClient(tgEntry, { logger: log });
        client = created.client;
        const { Api } = require('telegram');
        // Резолв бота через ResolveUsername: getEntity может кешировать старый кеш и давать USERNAME_NOT_OCCUPIED.
        let resolved = null;
        try {
            resolved = await withTimeout(client.invoke(new Api.contacts.ResolveUsername({ username: BOT_USERNAME })), TG_CALL_TIMEOUT_MS, 'ResolveUsername');
        } catch (e) {
            return { ok: false, reason: 'tg_bot_unresolved', error: 'Telegram не находит @' + BOT_USERNAME + ': ' + String(e && e.message || e).slice(0, 100) };
        }
        bot = (resolved.users || []).find(u => String(u.username || '').toLowerCase() === BOT_USERNAME.toLowerCase()) || (resolved.users || [])[0];
        if (!bot) return { ok: false, reason: 'tg_bot_unresolved', error: 'бот @' + BOT_USERNAME + ' не найден' };

        // Если уже связан (state 'no'), нужен только join + check: сообщение с кнопкой check ищем в истории.
        let checkMsg = null;
        if (!st0.linked) {
            const link = await premierTgLink(cookie);
            if (!link.ok) return { ok: false, reason: 'link_error', error: link.error || 'не выдалась ссылка' };
            const sinceId = await latestBotMessageId(client, bot);
            await withTimeout(client.sendMessage(bot, { message: '/start ' + link.token }), TG_CALL_TIMEOUT_MS, 'send /start');
            const bind = await waitBotMessage(client, bot, {
                sinceId,
                timeoutMs: 20000,
                label: 'кнопка подтверждения привязки',
                predicate: (m, btns) => btns.some(b => /^bind:/.test(b.data || '')) || isBusyText(m.message),
            });
            if (isBusyText(bind.msg.message) && !bind.buttons.some(b => /^bind:/.test(b.data || ''))) {
                return { ok: false, reason: 'tg_already_linked_elsewhere', error: 'TG уже привязан к другому аккаунту Premier: ' + String(bind.msg.message || '').slice(0, 120) };
            }
            if (!bind.buttons.some(b => /^bind:/.test(b.data || ''))) {
                return { ok: false, reason: 'no_bind_button', error: 'бот не прислал кнопку подтверждения: ' + String(bind.msg.message || '').slice(0, 120) };
            }
            const bindBtn = bind.buttons.find(b => /^bind:/.test(b.data || ''));
            await clickButton(client, bot, bind.msg.id, bindBtn.data, 'bind callback');
            linkedThisRun = true;
            if (typeof opts.onLinked === 'function') {
                try { opts.onLinked(phone); } catch {}
            }
            checkMsg = await waitBotMessage(client, bot, {
                sinceId: bind.msg.id,
                timeoutMs: 20000,
                label: 'сообщение с кнопкой Check membership',
                predicate: (m, btns) => btns.some(b => b.data === 'check'),
            });
        }
        // Свежий статус: после привязки тут уже появились каналы и их missing-флаги.
        const st1 = await premierTgStatus(cookie);
        const channels = Array.isArray(st1.channels) ? st1.channels : [];
        if (!checkMsg) {
            // Уже связан ранее (state 'no'): в истории ищем последнее сообщение с кнопкой check.
            const hist = await waitBotMessage(client, bot, {
                sinceId: 0, timeoutMs: 12000, label: 'история с Check membership',
                predicate: (m, btns) => btns.some(b => b.data === 'check'),
            }).catch(() => null);
            if (hist) {
                checkMsg = hist;
            } else {
                // Сообщение с check могло уйти из окна истории (limit 10). Зовём link заново:
                // для уже привязанного TG бот ответит «already linked», значит его сам аккаунт
                // помнит привязку и можно жать join/check заново, если знаем message id.
                // Fallback: отправить /start с токеном и дождаться либо check, либо «linked».
                const again = await premierTgLink(cookie);
                if (again.ok) {
                    const sinceId = await latestBotMessageId(client, bot);
                    await withTimeout(client.sendMessage(bot, { message: '/start ' + again.token }), TG_CALL_TIMEOUT_MS, 'send /start (relink)');
                    const next = await waitBotMessage(client, bot, {
                        sinceId, timeoutMs: 15000, label: 'ответ бота после повторного /start',
                        predicate: (m, btns) => btns.some(b => b.data === 'check') || btns.some(b => /^bind:/.test(b.data || '')) || isBusyText(m.message),
                    });
                    if (next.buttons.some(b => /^bind:/.test(b.data || ''))) {
                        const btn = next.buttons.find(b => /^bind:/.test(b.data || ''));
                        await clickButton(client, bot, next.msg.id, btn.data, 'bind callback (relink)');
                        linkedThisRun = true;
                        if (typeof opts.onLinked === 'function') { try { opts.onLinked(phone); } catch {} }
                        checkMsg = await waitBotMessage(client, bot, {
                            sinceId: next.msg.id, timeoutMs: 15000, label: 'check после bind',
                            predicate: (m, btns) => btns.some(b => b.data === 'check'),
                        });
                    } else if (next.buttons.some(b => b.data === 'check')) {
                        checkMsg = next;
                    }
                }
            }
        }
        if (!checkMsg) {
            return {
                ok: false, reason: st0.linked ? 'already_linked_no_check' : 'no_check_button',
                error: 'бот не прислал кнопку Check membership (возможно, TG уже привязан к другому аккаунту)',
            };
        }

        // Подписываемся на каналы из статуса (или из кнопок сообщения бота — там t.me ссылки).
        const toJoin = channels.length
            ? channels
            : (checkMsg.buttons || []).filter(b => /t\.me\//.test(String(b.data || ''))).map(b => ({ url: b.data, missing: true }));
        const joinRes = await joinPremierChannels(client, toJoin);
        if (joinRes.failed.length && channels.length && joinRes.joined.length === 0) {
            return { ok: false, reason: 'join_failed', error: 'не удалось подписаться на каналы: ' + joinRes.failed.map(f => f.username + ' ' + f.error).join('; ').slice(0, 200) };
        }
        await sleep(800);
        await clickButton(client, bot, checkMsg.msg.id, 'check', 'check membership');
        // Ждём статус ok:true (до ~12 с).
        let last = null;
        for (let i = 0; i < 6; i++) {
            await sleep(2000);
            last = await premierTgStatus(cookie);
            if (last && last.ok) {
                return { ok: true, state: last.state, linked: !!last.linked, channels: last.channels || [], joined: joinRes.joined, tgPhone: phone };
            }
        }
        return {
            ok: false, reason: 'not_verified', state: last && last.state, linked: !!(last && last.linked),
            channels: (last && last.channels) || [], joined: joinRes.joined,
            error: 'после Check membership статус не стал ok (' + JSON.stringify(last && last.state) + ')',
        };
    } catch (e) {
        return { ok: false, reason: 'tg_error', error: String(e && e.message || e).slice(0, 200) };
    } finally {
        if (client) { try { await tgClient.disconnect(client); } catch {} }
    }
}

// Кандидаты-TG для Premier: живые по кешу health (alive), не занятые другими
// премьер-аккаунтами (s.tgPhone) и не помеченные как непригодные.
function availableTgEntries(sessions, { excludedPhones = [] } = {}) {
    const used = new Set();
    for (const s of sessions || []) if (s && s.tgPhone) used.add(String(s.tgPhone));
    for (const p of excludedPhones || []) used.add(String(p));
    const health = tgHealth.loadCache();
    return tgPool.list().filter(e => {
        const h = health[e.phone];
        if (!h || h.status !== 'alive') return false;
        if (e.status === 'banned') return false;
        if (used.has(String(e.phone))) return false;
        return true;
    });
}

module.exports = {
    BOT_USERNAME, ORIGIN,
    eideCookieHeader, premierTgStatus, premierTgLink, channelUsername,
    reactButtons, verifyWithTg, availableTgEntries,
};
