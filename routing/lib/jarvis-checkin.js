'use strict';
// Ежедневный подарок JarvisAI. Схема та же, что у AgentRouter и Xingchi, но площадка
// своя: статус и забор живут на `https://jarvisai.to/perks/api` по панельной сессии
// (`panel.access`), а не по API-ключу. Перелогин по паролю уже встроен в `jvPerksCall`
// и повторяет запрос сам; прокси для забора не нужен.
const fs = require('node:fs');
const path = require('node:path');

const MAX_LOG_LINES = 300;
const BEIJING_OFFSET_MS = 8 * 3600_000;

function beijingToday(now = new Date()) {
    const local = new Date(now.getTime() + BEIJING_OFFSET_MS);
    return local.toISOString().slice(0, 10).replace(/-/g, '');
}
function beijingDateOf(ts) {
    const t = Date.parse(ts || '');
    if (!isFinite(t)) return '';
    return beijingToday(new Date(t));
}
function statusFresh(status, now) {
    if (!status) return false;
    if (!status.today) return true;
    const at = typeof now === 'function' ? now() : (now || new Date());
    return String(status.today) === beijingToday(at);
}
function labelOf(account, id) {
    return (account && (account.name || account.email)) || String(id);
}
function safeAccount(list, id) {
    const account = (list || []).find(item => String(item && item.id) === String(id));
    if (!account) throw Object.assign(new Error('аккаунт не найден'), { statusCode: 404 });
    if (!account.api_key || !/^sk-/.test(String(account.api_key))
        || account.status === 'dead' || account.status === 'no_key') {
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

function createJarvisCheckin(options = {}) {
    const accounts = options.accounts || (() => []);
    const perksCall = options.perksCall || (async () => { throw new Error('perksCall не настроен'); });
    const stateFile = options.stateFile || path.join(__dirname, '..', 'runtime', 'jarvis-checkin.json');
    const now = options.now || (() => new Date());
    const log = options.log || (() => {});
    let state = readState(stateFile);
    if (!Array.isArray(state.events)) state.events = [];
    if (!state.config || typeof state.config !== 'object') state.config = { enabled: false, time: '09:00', timezone: 'Asia/Shanghai' };
    if (!state.config.timezone) state.config.timezone = 'Asia/Shanghai';
    if (typeof state.config.enabled !== 'boolean') state.config.enabled = false;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(state.config.time || ''))) state.config.time = '09:00';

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
    async function call(account, apiPath, method) {
        try {
            return await perksCall(account, apiPath, method);
        } catch (e) {
            const error = Object.assign(new Error(String((e && e.message) || e)), {
                status: (e && (e.status || e.statusCode)) || 500,
            });
            if (e && e.reason) error.reason = e.reason;
            if (e && e.failureKind) error.failureKind = e.failureKind;
            throw error;
        }
    }
    async function fetchStatus(account) {
        const data = await call(account, '/status', 'GET');
        const status = data && data.checkin ? data.checkin : null;
        if (!status || typeof status !== 'object' || typeof status.done !== 'boolean') {
            throw Object.assign(new Error('Jarvis вернул неожиданный статус подарка'), { statusCode: 502 });
        }
        return status;
    }
    function applyStatus(account, status, atIso) {
        account.checkinStatus = status;
        account.checkinCheckedAt = atIso;
        delete account.checkinError;
        if (status && status.done === true && statusFresh(status, now())) {
            const stampDate = beijingDateOf(account.checkinAt);
            if (!account.checkinAt || (status.today && stampDate && stampDate !== String(status.today))) {
                account.checkinAt = atIso;
                account.checkinFrom = account.checkinFrom || 'status';
            }
            const amount = Number(status.amount);
            if (Number.isFinite(amount)) account.checkinAmount = amount;
            if (Number.isFinite(Number(status.streak))) account.checkinStreak = Number(status.streak);
        }
    }

    async function getStatus(id) {
        // Один снимок пула на операцию: jvLoad читает файл заново, и повторный вызов
        // accounts() потерял бы свежую панельную пару после перелогина внутри jvPerksCall.
        const all = accounts() || [];
        const account = safeAccount(all, id);
        let status;
        try {
            status = await fetchStatus(account);
        } catch (e) {
            saveAccounts(all);
            throw e;
        }
        applyStatus(account, status, now().toISOString());
        saveAccounts(all);
        return status;
    }

    async function claim(id) {
        const all = accounts() || [];
        const account = safeAccount(all, id);
        // Сначала свежий статус: он главнее локальной отметки и без него нельзя понять,
        // что подарок уже забран. Запрос не повторяем после POST: прерванный мог пройти.
        let before;
        try {
            before = await fetchStatus(account);
        } catch (e) {
            saveAccounts(all);
            throw e;
        }
        applyStatus(account, before, now().toISOString());
        saveAccounts(all);
        if (before.done === true && statusFresh(before, now())) {
            note('already', `${labelOf(account, id)}: уже получен сегодня`, id);
            throw Object.assign(new Error('подарок уже получен сегодня'), {
                statusCode: 409, reason: 'CHECKIN_ALREADY_CLAIMED', status: before,
            });
        }
        let result;
        try {
            result = await call(account, '/checkin', 'POST');
        } catch (error) {
            // «今日份已领» - это не сбой: подарок уже забран. Площадка отвечает ошибкой
            // на повторный POST, но для очереди это «уже получен сегодня».
            if (/已领|已经|already/i.test(String(error.message || ''))) {
                let after = null;
                try { after = await fetchStatus(account); } catch { /* статус не обязателен */ }
                if (after) applyStatus(account, after, now().toISOString());
                else {
                    account.checkinAt = account.checkinAt || now().toISOString();
                    account.checkinFrom = account.checkinFrom || 'api';
                }
                saveAccounts(all);
                note('already', `${labelOf(account, id)}: уже получен сегодня`, id);
                throw Object.assign(new Error('подарок уже получен сегодня'), {
                    statusCode: 409, reason: 'CHECKIN_ALREADY_CLAIMED', status: after || before,
                });
            }
            saveAccounts(all);
            throw error;
        }
        const at = now().toISOString();
        const amount = Number(result && result.amount);
        let afterStatus = null;
        try { afterStatus = await fetchStatus(account); } catch { /* отметка уже стоит */ }
        account.checkinAt = at;
        account.checkinFrom = 'api';
        if (Number.isFinite(amount)) account.checkinAmount = amount;
        if (result && Number.isFinite(Number(result.streak))) account.checkinStreak = Number(result.streak);
        if (afterStatus) applyStatus(account, afterStatus, now().toISOString());
        // Подарок зачислен - баланс перечитываем сразу: иначе в таблице висит старая
        // цифра и это читается как «сбор не сработал». Падение чека не роняет Claim.
        if (options.refreshBalance) {
            try {
                const fresh = await options.refreshBalance(account);
                if (fresh && typeof fresh === 'object') Object.assign(account, fresh);
            } catch { /* чек баланса - не причина терять отметку */ }
        }
        saveAccounts(all);
        note('claimed', `${labelOf(account, id)}: подарок получен${Number.isFinite(amount) ? ` (+$${amount})` : ''}`, id);
        return {
            amount: Number.isFinite(amount) ? amount : undefined,
            streak: result && result.streak != null ? result.streak : null,
            balance: account.balance != null ? account.balance : null,
            status: afterStatus || { done: true, amount: Number.isFinite(amount) ? amount : null },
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
            delete account.checkinStreak;
            // Снятая вручную отметка должна вернуть 🎁 даже если в кеше лежал свежий
            // `done:true`: иначе клик по 📦 выглядел бы как пустой.
            delete account.checkinStatus;
            delete account.checkinCheckedAt;
        }
        saveAccounts(sessions);
        note(on ? 'manual' : 'unmarked', `${labelOf(account, id)}: отметка ${on ? 'поставлена' : 'снята'} вручную`, id);
        return { checkinAt: account.checkinAt || null, checkinFrom: account.checkinFrom || null };
    }

    function configure(input) {
        const time = String(input && input.time || '').trim();
        const timezone = String(input && input.timezone || '').trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Object.assign(new Error('время должно быть в формате ЧЧ:ММ'), { statusCode: 400 });
        if (timezone !== 'Asia/Shanghai') throw Object.assign(new Error('для Jarvis используется часовой пояс Asia/Shanghai'), { statusCode: 400 });
        state.config = { enabled: input.enabled === true, time, timezone };
        save();
        note('config', `расписание ${state.config.enabled ? `включено на ${time} ${timezone}` : 'выключено'}`);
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

module.exports = { createJarvisCheckin, beijingToday, statusFresh };
