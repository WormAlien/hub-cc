'use strict';
// Ежедневный «подарок» Hollow API — это НЕ кнопка на площадке: чек-ин у Hollow
// выключен (`checkin_enabled: false`), а «+$500 в день» — это автосброс баланса
// до $500.00 каждый день в 00:00 UTC, если баланс ниже $500 (FAQ/доки площадки,
// замер 22.12.2026). Выше $500 баланс не срезается (реф-бонус $25/$50 остаётся).
//
// Поэтому канон сбора ([[ABUSE HUB - Gift collection - Surface Canon]]) сохранён,
// но действие «забрать» здесь = свежий замер баланса ключом:
//   GET https://hollow.kz.ci/api/usage/token/  (Authorization: Bearer sk-...)
//   -> data.user_quota.total_available / quota_per_unit(500000) = остаток в USD.
// Если окно суток UTC уже сменилось, а отметки в этом окне нет — аккаунт «готов»;
// «Claim» перечитывает баланс и ставит отметку. POST на площадку не уходит:
// слать некуда, ошибка «чек-ин выключен» не должна выдаваться за сбор.
//
// Отличия от JarvisAI/Xingchi: ключом читается всё, панельная сессия и пароль не
// нужны; граница суток — 00:00 UTC; сумма — $500.
const fs = require('node:fs');
const path = require('node:path');

const MAX_LOG_LINES = 300;
const QUOTA_PER_UNIT = 500000;
const DAILY_CAP_USD = 500;

function utcToday(now = new Date()) {
    return now.toISOString().slice(0, 10).replace(/-/g, '');
}
function utcDateOf(ts) {
    const t = Date.parse(ts || '');
    if (!isFinite(t)) return '';
    return utcToday(new Date(t));
}
function statusFresh(status, now) {
    if (!status) return false;
    if (!status.today) return true;
    const at = typeof now === 'function' ? now() : (now || new Date());
    return String(status.today) === utcToday(at);
}
function labelOf(account, id) {
    return (account && (account.name || account.email)) || String(id);
}
function safeAccount(list, id) {
    const account = (list || []).find(item => String(item && item.id) === String(id));
    if (!account) throw Object.assign(new Error('аккаунт не найден'), { statusCode: 404 });
    if (!/^sk-/.test(String(account.api_key || '')) || account.status === 'dead' || account.status === 'no_key') {
        throw Object.assign(new Error('для аккаунта нет действующего API-ключа'), { statusCode: 409 });
    }
    return account;
}
function readState(file) {
    try {
        const state = JSON.parse(fs.readFileSync(file, 'utf8'));
        return state && typeof state === 'object' ? state : {};
    } catch { return {}; }
}
function writeState(file, state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function createHollowCheckin(options = {}) {
    const accounts = options.accounts || (() => []);
    // keyStatus(account) -> { balance, spent } | бросает Error со status/statusCode
    const keyStatus = options.keyStatus || (async () => { throw new Error('keyStatus не настроен'); });
    const stateFile = options.stateFile || path.join(__dirname, '..', 'runtime', 'hollow-checkin.json');
    const now = options.now || (() => new Date());
    const log = options.log || (() => {});
    const cap = Number(options.dailyCapUsd) > 0 ? Number(options.dailyCapUsd) : DAILY_CAP_USD;
    let state = readState(stateFile);
    if (!Array.isArray(state.events)) state.events = [];
    if (!state.config || typeof state.config !== 'object') state.config = { enabled: false, time: '09:00', timezone: 'UTC', resetHhmmUtc: '00:00' };
    if (!state.config.timezone) state.config.timezone = 'UTC';
    if (typeof state.config.enabled !== 'boolean') state.config.enabled = false;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(state.config.time || ''))) state.config.time = '09:00';
    if (!/^\d{1,2}:\d{2}$/.test(String(state.config.resetHhmmUtc || ''))) state.config.resetHhmmUtc = '00:00';

    function save() { writeState(stateFile, state); }
    function saveAccounts(all) { if (all) options.saveAccounts?.(all); }
    function note(kind, text, id = null) {
        const event = { at: now().toISOString(), kind, text: String(text).slice(0, 400), id };
        state.events.push(event);
        if (state.events.length > MAX_LOG_LINES) state.events = state.events.slice(-MAX_LOG_LINES);
        save();
        log(event);
        return event;
    }
    async function readStatus(account) {
        let raw;
        try {
            raw = await keyStatus(account);
        } catch (e) {
            const error = Object.assign(new Error(String((e && e.message) || e)), {
                status: (e && (e.status || e.statusCode)) || 500,
            });
            if (e && e.reason) error.reason = e.reason;
            throw error;
        }
        const balance = raw && typeof raw.balance === 'number' ? raw.balance : null;
        const spent = raw && typeof raw.spent === 'number' ? raw.spent : null;
        return {
            done: false,
            amount: cap,
            dailyCap: cap,
            balance,
            spent,
            today: utcToday(now()),
        };
    }
    function applyStatus(account, status, atIso) {
        account.checkinStatus = status;
        account.checkinCheckedAt = atIso;
        delete account.checkinError;
    }
    function applyBalance(account, status) {
        if (!status || typeof status.balance !== 'number') return;
        account.status = 'live';
        account.balance = Math.round(status.balance * 100) / 100;
        account.balanceSource = 'key';
        if (typeof status.spent === 'number') account.spent = Math.round(status.spent * 100) / 100;
        account.balanceCheckedAt = new Date().toISOString();
        if (typeof account.granted !== 'number' || account.granted < status.balance) account.granted = status.balance;
    }

    async function getStatus(id) {
        const all = accounts() || [];
        const account = safeAccount(all, id);
        let status;
        try {
            status = await readStatus(account);
        } catch (e) {
            saveAccounts(all);
            throw e;
        }
        applyStatus(account, status, now().toISOString());
        applyBalance(account, status);
        saveAccounts(all);
        return status;
    }

    async function claim(id) {
        const all = accounts() || [];
        const account = safeAccount(all, id);
        // Свежий замер ДО отметки: баланс — единственная правда о том, что сброс
        // уже случился; локальная отметка внутри окна тоже закрывает сутки.
        let raw;
        try {
            raw = await keyStatus(account);
        } catch (e) {
            saveAccounts(all);
            throw e;
        }
        const balance = raw && typeof raw.balance === 'number' ? raw.balance : null;
        if (balance == null && raw && typeof raw.balance !== 'number') {
            saveAccounts(all);
            throw Object.assign(new Error('Hollow не вернул баланс'), { statusCode: 502 });
        }
        const status = { done: false, amount: cap, dailyCap: cap, balance, spent: raw && typeof raw.spent === 'number' ? raw.spent : null, today: utcToday(now()) };
        applyStatus(account, status, now().toISOString());
        applyBalance(account, status);
        const at = now().toISOString();
        const boundary = utcWindowStart(state.config.resetHhmmUtc, now().getTime());
        const markedAt = account.checkinAt ? Date.parse(account.checkinAt) : 0;
        if (markedAt && markedAt >= boundary) {
            // уже отмечались в этом окне (или площадка успела сама): не второй заход
            saveAccounts(all);
            note('already', `${labelOf(account, id)}: сброс уже отмечен в этих сутках`, id);
            throw Object.assign(new Error('сброс уже отмечен в этих сутках'), {
                statusCode: 409, reason: 'CHECKIN_ALREADY_CLAIMED', status,
            });
        }
        account.checkinAt = at;
        account.checkinFrom = 'api';
        account.checkinAmount = cap;
        if (balance != null) account.checkinBalance = balance;
        saveAccounts(all);
        note('claimed', `${labelOf(account, id)}: сутки UTC отмечены, баланс $${balance != null ? Number(balance).toFixed(2) : '?'} из $${cap}`, id);
        return {
            amount: cap,
            balance,
            status,
        };
    }

    function mark(id, on) {
        const sessions = accounts() || [];
        const account = safeAccount(sessions, id);
        if (on) {
            account.checkinAt = now().toISOString();
            account.checkinFrom = 'manual';
        } else {
            delete account.checkinAt;
            delete account.checkinFrom;
            delete account.checkinAmount;
            delete account.checkinBalance;
            delete account.checkinStatus;
            delete account.checkinCheckedAt;
        }
        saveAccounts(sessions);
        note(on ? 'manual' : 'unmarked', `${labelOf(account, id)}: отметка ${on ? 'поставлена' : 'снята'} вручную`, id);
        return { checkinAt: account.checkinAt || null, checkinFrom: account.checkinFrom || null };
    }

    function configure(input) {
        const time = String(input && input.time || '').trim();
        const timezone = String(input && input.timezone || 'UTC').trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Object.assign(new Error('время должно быть в формате ЧЧ:ММ'), { statusCode: 400 });
        if (timezone !== 'UTC') throw Object.assign(new Error('для Hollow используется часовой пояс UTC'), { statusCode: 400 });
        const rawHhmm = String((input && input.resetHhmmUtc) || '').trim();
        if (rawHhmm && !/^\d{1,2}:\d{2}$/.test(rawHhmm)) throw Object.assign(new Error('граница суток должна быть в формате ЧЧ:ММ'), { statusCode: 400 });
        const reset = rawHhmm || state.config.resetHhmmUtc || '00:00';
        const [H, M] = reset.split(':').map(Number);
        const normReset = `${String(H).padStart(2, '0')}:${String(M).padStart(2, '0')}`;
        state.config = { enabled: input.enabled === true, time, timezone: 'UTC', resetHhmmUtc: normReset };
        save();
        note('config', state.config.enabled ? `расписание включено: ${time} UTC, граница ${normReset} UTC` : 'расписание выключено');
        return { ...state.config };
    }
    function snapshot() {
        return { config: { ...state.config }, events: state.events.slice(-100), scheduleLastRun: state.scheduleLastRun || null };
    }
    function setScheduleRun(at) {
        state.scheduleLastRun = at;
        save();
    }

    return Object.freeze({ getStatus, claim, mark, configure, snapshot, setScheduleRun, note });
}

// Начало текущего суточного окна UTC по границе ЧЧ:ММ. У Hollow площадка живёт
// по UTC (сброс в 00:00 UTC), поэтому считаем арифметикой UTC.
function utcWindowStart(hhmm, nowMs) {
    const parts = String(hhmm || '00:00').split(':');
    const H = Number(parts[0]), M = Number(parts[1]);
    const at = nowMs == null ? Date.now() : nowMs;
    const d = new Date(at);
    let b = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), isFinite(H) ? H : 0, isFinite(M) ? M : 0);
    if (b > at) b -= 86400_000;
    return b;
}

module.exports = { createHollowCheckin, utcToday, statusFresh, utcWindowStart, QUOTA_PER_UNIT, DAILY_CAP_USD };
