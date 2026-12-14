#!/usr/bin/env node
/**
 * check-autorotate.js — регресс-тест авторотации аккаунтов денежных шлюзов.
 *
 * Зачем файл существует. Шлюз отказывает по деньгам ПОСРЕДИ работы Claude Code:
 * `403 Insufficient account balance` или его китайский вариант
 * `预扣费额度失败, 用户剩余额度: $0.309854, 需要预扣费额度: $0.800000`. До ротации оба
 * текста доезжали до клиента и роняли задачу, хотя в пуле лежали живые деньги
 * (замер 22.08: активный аккаунт GoRouter −$0.16 при $2006 на 25 живых ключах).
 * Теперь keepalive-прокси на такой ответ просит дашборд подменить активный ключ и
 * повторяет запрос. Цена ошибки в этой логике — либо запрос всё равно падает в лицо
 * пользователю, либо пул прокручивается зря и деньги размазываются по огрызкам.
 *
 * Что проверяем:
 *   1. выбор кандидата: самый маленький, которому ХВАТАЕТ (жирные — в резерве);
 *   2. цепочку: кеш обещал деньги, живой чек показал меньше нужного → следующий;
 *   3. пометки ушедшему аккаунту (dead / реальный остаток из текста ошибки);
 *   4. дедуп и мьютекс: пять параллельных сессий Orca = одна подмена, не пять;
 *   5. сухой пул: ротации нет, ошибка обязана уйти клиенту (врать нельзя);
 *   6. ротация НЕ трогает settings.json (иначе бэкап и запись на каждый отказ);
 *   7. в прокси проверка «нет баланса» стоит РАНЬШЕ isTransientBody — иначе
 *      китайский текст съест RETRY_NO_ZH, а английский уйдёт в три пустых ретрая;
 *   8. таблицы хостов дашборда и прокси совпадают (иначе прокси звонит в никуда);
 *   9. фронт: подмену видно без F5 (перерисовка НЕ ждёт тумблера «Автообновление»), а
 *      объявляет её журнал шлюза в «Истории уведомлений» — локальный тост из детектора
 *      убран 24.08 по просьбе владельца, он давал на одно событие вторую строку без
 *      причины отказа.
 *
 * Как: вырезает ТЕКСТ функций ротации из transparent-proxy.js и прогоняет их в
 * песочнице с заглушками fs/баланса. Ни одного сетевого запроса, живые пулы и
 * `~/.claude/*-active-key.txt` не задеты.
 *
 * Запуск: node tools/check-autorotate.js      (exit 1 = ротация сломана)
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DASH = path.join(__dirname, '..', 'routing', 'transparent-proxy.js');
const KA = path.join(__dirname, '..', 'routing', 'keepalive-proxy.js');
const HTML = path.join(__dirname, '..', 'routing', 'proxy-dashboard.html');
const src = fs.readFileSync(DASH, 'utf8');
const kaSrc = fs.readFileSync(KA, 'utf8');
const htmlSrc = fs.readFileSync(HTML, 'utf8');

const fails = [];
const ok = [];
function check(cond, msg) { (cond ? ok : fails).push(msg); }

// Вырезать функцию по балансу фигурных скобок (как в check-keepalive-bring.js):
// тело считаем только ПОСЛЕ списка параметров, иначе дефолт аргумента `opts = {}`
// закрывает счётчик на себе же.
function cutFn(text, head) {
    const start = text.indexOf(head);
    if (start < 0) throw new Error(`не нашёл в исходнике: ${head}`);
    let i = start, paren = 0, sawParen = false;
    for (; i < text.length; i += 1) {
        const c = text[i];
        if (c === '(') { paren += 1; sawParen = true; }
        else if (c === ')') { paren -= 1; if (sawParen && paren === 0) { i += 1; break; } }
    }
    let depth = 0, seen = false;
    for (; i < text.length; i += 1) {
        const c = text[i];
        if (c === '{') { depth += 1; seen = true; }
        else if (c === '}') {
            depth -= 1;
            if (seen && depth === 0) return text.slice(start, i + 1);
        }
    }
    throw new Error(`не смог закрыть тело: ${head}`);
}
// Однострочное объявление константы — берём ИЗ ИСХОДНИКА, а не подставляем своё
// число: тест обязан ломаться, если порог в коде поедет.
function cutConst(text, name) {
    const m = new RegExp(`^const ${name} = [^\\n]+$`, 'm').exec(text);
    if (!m) throw new Error(`не нашёл константу ${name}`);
    return m[0];
}
// Многострочная константа-объект (`const X = {\n ... \n};`): cutConst умеет только одну
// строку, а cutFn ждёт список параметров в скобках, которого у объекта нет.
function cutObjConst(text, name) {
    const start = text.indexOf(`const ${name} = {`);
    if (start < 0) throw new Error(`не нашёл объект-константу ${name}`);
    let depth = 0;
    for (let i = text.indexOf('{', start); i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') { depth -= 1; if (depth === 0) return `${text.slice(start, i + 1)};`; }
    }
    throw new Error(`не смог закрыть объект-константу ${name}`);
}

const parts = [
    cutConst(src, 'MONEY_MIN_BAL'),
    cutConst(src, 'MONEY_MAX_PROBES'),
    // Бюджет ротации и оценка одной живой проверки (20.09). Бюджет берём ИЗ ИСХОДНИКА, а
    // проверяем его сценой 1в через env: иначе тест кодировал бы своё число, а не боевое.
    cutConst(src, 'MONEY_ROTATE_BUDGET_MS'),
    cutConst(src, 'MONEY_PROBE_EST_MS'),
    cutConst(src, 'MONEY_DEDUP_MS'),
    cutConst(src, 'moneyAuto'),
    cutConst(src, 'moneyAutoShared'),
    cutFn(src, 'function moneyState('),
    // 🪤 `moneyUsable` зовёт `moneyKeyUsable`, и без неё в песочнице весь прогон падал
    // одной строкой `moneyKeyUsable is not defined` — то есть регресс молчал ЦЕЛИКОМ,
    // пока в исходнике не появилась эта прослойка (поймано 17.09 при правке ротации
    // Odyssey). Вырезаем и её: она нужна ровно затем, чтобы у `ak`/`rm` был свой
    // валидатор ключа, а провайдер песочницы — `go`.
    cutFn(src, 'function moneyKeyUsable('),
    // `moneyRank`/`moneyRotate` зовут `moneyMinBal` (планка годности, у каждого шлюза своя).
    cutFn(src, 'function moneyMinBal('),
    // 25.10: единица остатка перестала быть только долларом - у Premier это сообщения.
    // `moneyLeft`/`moneyBar`/`moneyFmt` вырезаем вместе с остальными: без них песочница
    // падает одной строкой `moneyLeft is not defined`, то есть регресс молчит ЦЕЛИКОМ
    // (та же ловушка, что была с `moneyKeyUsable` 17.09).
    cutFn(src, 'function moneyLeft('),
    cutFn(src, 'function moneyBar('),
    cutFn(src, 'function moneyCanAfford('),
    cutFn(src, 'function moneyFmt('),
    cutFn(src, 'function moneyUsable('),
    cutFn(src, 'function moneyRank('),
    cutFn(src, 'function moneySwitchKey('),
    cutFn(src, 'async function moneyRotate('),
];

// ── Песочница ────────────────────────────────────────────────────────────────
// Пул задаётся списком {name, balance, status}. balanceFn отдаёт «живую» цифру:
// по умолчанию ту же, что в кеше; live[name] — если хотим расхождение (кеш врал).
function makeWorld(opts = {}) {
    const pool = (opts.pool || []).map((s, i) => Object.assign({
        id: 'go_' + i,
        email: s.name,
        api_key: s.key || ('sk-' + s.name),
        active: false,
        status: 'live',
    }, s));
    const pmPool = (opts.pmPool || []).map((s, i) => Object.assign({
        id: 'pm_' + i,
        email: s.name,
        api_key: s.key || ('prm_' + s.name),
        active: false,
        status: 'live',
    }, s));
    // UncensoredLabs (24.11): у площадки аккаунты по $0.10, поэтому у неё СВОЯ планка
    // (`minBal: 0.01`) и свой пул. Общая $2.0 объявляла живые аккаунты непригодными —
    // ротация отвечала `pool-dry` при полном пуле.
    const ucPool = (opts.ucPool || []).map((s, i) => Object.assign({
        id: 'uc_' + i,
        email: s.name,
        api_key: s.key || ('sk-uc-' + s.name),
        active: false,
        status: 'live',
    }, s));
    const world = {
        pool, pmPool, ucPool, saves: 0, probes: [], logs: [],
        keyFile: {
            'go.txt': opts.activeKey || (pool.find(s => s.active) || {}).api_key || '',
            'pm.txt': opts.activePmKey || (pmPool.find(s => s.active) || {}).api_key || '',
            'uc.txt': opts.activeUcKey || (ucPool.find(s => s.active) || {}).api_key || '',
        },
    };
    const deps = {
        fs: {
            readFileSync: (f) => {
                if (f !== 'go.txt' && f !== 'pm.txt' && f !== 'uc.txt') throw new Error('ENOENT ' + f);
                return world.keyFile[f];
            },
            writeFileSync: (f, v) => { world.keyFile[f] = v; },
        },
        logLine: (m) => world.logs.push(m),
        isRealKey: (k) => /^sk-/.test(String(k || '').trim()) || /^prm_/.test(String(k || '').trim()),
        round2: (v) => Math.round(Number(v) * 100) / 100,
        MONEY_GW: {
            go: {
                tag: 'gorouter', label: 'GoRouter', host: 'gorouter.app', keyFile: 'go.txt',
                load: () => world.pool,
                save: () => { world.saves += 1; },
                // `noProbe` (Odyssey, 17.09): живой чек кандидата стоит 15 с подъёма
                // браузерного профиля и в 20-секундный бюджет ротации не влезает —
                // такой шлюз берёт кандидата по кешу. Пробрасываем флагом, чтобы
                // песочница умела проверять обе ветки одним и тем же кодом.
                noProbe: !!opts.noProbe,
                balanceFn: async (target) => {
                    world.probes.push(target.email);
                    const live = (opts.live || {})[target.email];
                    return { status: 'live', balance: live === undefined ? target.balance : live };
                },
                applyFn: (target, bal) => { target.balance = bal.balance; target.status = bal.status; },
            },
            // UncensoredLabs (24.11): свой пул и своя планка $0.01 — у площадки аккаунты
            // по $0.10, и настоящую планку задаёт `need` из текста отказа.
            uc: {
                tag: 'uncensoredlabs', label: 'UncensoredLabs', host: 'uncensoredlabs.dev',
                keyFile: 'uc.txt', minBal: 0.01,
                load: () => world.ucPool,
                save: () => { world.saves += 1; },
                balanceFn: async (target) => {
                    world.probes.push(target.email);
                    const live = (opts.liveUc || {})[target.email];
                    return { status: 'live', balance: live === undefined ? target.balance : live };
                },
                applyFn: (target, bal) => { target.balance = bal.balance; target.status = bal.status; },
            },
            // Premier (25.10): та же ротация, но остаток считают в сообщениях. Пул - свой
            // файл, нужен для сцен квоты; живой чек возвращает quota.remaining.
            pm: {
                tag: 'premier', label: 'Premier', host: 'eide.pro', keyFile: 'pm.txt',
                quotaMode: true,
                load: () => world.pmPool,
                save: () => { world.saves += 1; },
                balanceFn: async (target) => {
                    world.probes.push(target.email);
                    const live = (opts.liveQuota || {})[target.email];
                    const quota = live === undefined ? target.quota : { ...target.quota, remaining: live, used: target.quota.limit - live };
                    return { quota, status: 'live' };
                },
                applyFn: (target, bal) => {
                    if (bal.quota) target.quota = bal.quota;
                    if (bal.status) target.status = bal.status;
                },
            },
        },
        Date,
    };
    const factory = new Function('deps', `
        const { fs, logLine, isRealKey, round2, MONEY_GW } = deps;
        ${parts.join('\n')}
        return { moneyRotate, moneyRank, moneyUsable, moneyState, moneyAutoShared, MONEY_MIN_BAL };
    `);
    world.api = factory(deps);
    return world;
}
const activeKeyOf = (w) => w.keyFile['go.txt'];
const nameByKey = (w, key) => (w.pool.find(s => s.api_key === key) || {}).email || null;

async function main() {
    // 1. Кандидат — самый маленький, которому хватает. Огрызок ниже порога не берём:
    //    на нём предоплата под запрос не пройдёт, и мы бы вернулись сюда же.
    //    🪤 Суммы подняты 31.08 вместе с порогом (1.0 → 2.0): прежний «small $1.85» был
    //    рассчитан на порог $1 и с новым перестал быть достаточным — на нём тест и
    //    покраснел, что правильно. Смысл проверки не изменился: берём самый маленький
    //    ИЗ ГОДНЫХ, а не самый маленький вообще.
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: -0.16, active: true },
                { name: 'fat', balance: 1338.48 },
                { name: 'crumb', balance: 0.11 },
                { name: 'belowBar', balance: 1.85 },
                { name: 'small', balance: 2.40 },
                { name: 'mid', balance: 77.16 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(r.ok && nameByKey(w, activeKeyOf(w)) === 'small',
            `выбран самый маленький достаточный: ${r.email} (ждали small $2.40)`);
        check(nameByKey(w, activeKeyOf(w)) !== 'belowBar',
            'аккаунт ниже порога ($1.85 при пороге $2) не берётся, хотя он «самый маленький»');
        check(w.pool.filter(s => s.active).length === 1 && w.pool.find(s => s.active).email === 'small',
            'флаг active переставлен ровно на одного');
        check(w.probes.length === 1, `живой чек только у выбранного кандидата (было ${w.probes.length})`);
    }

    // 1в. Бюджет ротации исчерпан - кандидат берётся по кешу, а не теряется запрос.
    //     Живой случай 20.09 10:18 МСК: у agentrouter.org живой чек идёт через гейт хоста
    //     2,5 с и стоит ~10 с на кандидата, три кандидата не влезали в ответ `askRotate`,
    //     прокси сдавался (`ротация не состоялась (rotate timeout)`) и клиент получал
    //     сырой `403` при пуле в 37 живых аккаунтов. Теперь бюджет считает дашборд.
    //     🪤 Проверяем ОБЕ половины правила: без живой проверки подмена всё равно есть, и
    //     о ней сказано в логе - молчаливая подмена неотличима от «кеш взяли наугад».
    {
        process.env.MONEY_ROTATE_BUDGET_MS = '1';
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0.0, active: true },
                { name: 'small', balance: 2.40 },
                { name: 'mid', balance: 77.16 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(r.ok && nameByKey(w, activeKeyOf(w)) === 'small',
            `бюджет кончился - подмена всё равно состоялась: ${r.email} (ждали small $2.40)`);
        check(w.probes.length === 0,
            `при исчерпанном бюджете живых чеков нет (было ${w.probes.length})`);
        check(w.logs.some(l => /бюджет ротации исчерпан/.test(l)),
            'подмена по кешу названа в логе, а не сделана молча');
        delete process.env.MONEY_ROTATE_BUDGET_MS;
    }

    // 1б. Шлюз назвал нужную сумму — кандидатов ниже неё НЕ берём вовсе.
    //     Разбор 31.08 на Tabi: 32 аккаунта по $0.59–0.77 при предоплате $0.80, ротация
    //     уходила на $0.59 «последним шансом», отказ повторялся, и через пять ротаций та
    //     же ошибка уезжала клиенту. Честный `pool-dry` вместо этого — чтобы человек
    //     увидел «пополни», а не пять подмен подряд.
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0.13, active: true },
                { name: 'crumb1', balance: 0.77 },
                { name: 'crumb2', balance: 0.60 },
                { name: 'crumb3', balance: 0.59 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active', needUsd: 0.80 });
        check(!r.ok && r.error === 'pool-dry',
            `сухой пул при известном «нужно $0.80» → pool-dry, а не подмена на $0.59 (получили ${JSON.stringify(r)})`);
        check(nameByKey(w, activeKeyOf(w)) === 'active',
            'активный ключ не переставлен: менять на заведомо недостаточный незачем');
    }

    // 1в. И без названной суммы кандидат ниже порога тоже не берётся. Раньше на это был
    //     «последний шанс» — но он срабатывал только ЗА лимитом живых проверок, то есть
    //     подмена шла на непроверенную цифру. Ставка на «кеш врёт в минус» стоила ровно
    //     того случая на Tabi, поэтому её больше нет: три вероятных кандидата и так
    //     переспрашиваются живьём, а если не годится никто — честный pool-dry.
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0.13, active: true },
                { name: 'maybe', balance: 0.90 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(!r.ok && r.error === 'pool-dry',
            `без «нужно» кандидат ниже порога тоже не берётся: ${JSON.stringify(r)}`);
        check(nameByKey(w, activeKeyOf(w)) === 'active', 'активный ключ остался на месте');
    }

    // 2. Порог из кода, а не из головы: огрызок не годится, запас на пару запросов — годится.
    {
        const w = makeWorld({ pool: [{ name: 'a', balance: 5 }] });
        check(w.api.MONEY_MIN_BAL >= 1.6,
            `порог годности ${w.api.MONEY_MIN_BAL} даёт запас минимум на две предоплаты ($0.80 в пойманной ошибке)`);
    }

    // 3. Шлюз сказал, сколько нужно ($5) — маленькие мимо, берём самого маленького из
    //    достаточных. Так работает «если на маленьком не хватает, ротируй дальше».
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0.3, active: true },
                { name: 'small', balance: 1.85 },
                { name: 'enough', balance: 7.34 },
                { name: 'fat', balance: 79.12 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active', needUsd: 5 });
        check(r.ok && r.email === 'enough', `нужно $5 → взят enough $7.34 (получили ${r.email})`);
    }

    // 4. Цепочка: кеш обещал деньги, живой чек показал меньше нужного → следующий.
    //    Ровно этот случай владелец назвал «если не хватит, оно должно ротировать дальше».
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0, active: true },
                { name: 'stale', balance: 4.69 },     // в кеше $4.69...
                { name: 'real', balance: 5.37 },
            ],
            live: { stale: 0.02 },                    // ...а на самом деле $0.02
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(r.ok && r.email === 'real', `протухший кандидат пропущен, взят real (получили ${r.email})`);
        check(w.probes.join(',') === 'stale,real', `порядок проверок stale→real (было ${w.probes.join(',')})`);
        check(w.pool.find(s => s.email === 'stale').balance === 0.02, 'кеш протухшего исправлен живой цифрой');
    }

    // 5. Пометки ушедшему: мёртвый ключ → status dead; остаток из текста ошибки → в кеш.
    {
        const w = makeWorld({ pool: [{ name: 'active', balance: 3, active: true }, { name: 'next', balance: 9 }] });
        w.api.moneyState('go').enabled = true;
        await w.api.moneyRotate('go', { reason: 'dead', fromKey: 'sk-active' });
        check(w.pool.find(s => s.email === 'active').status === 'dead', 'ушедший по dead помечен status:dead');
    }
    {
        const w = makeWorld({ pool: [{ name: 'active', balance: 12, active: true }, { name: 'next', balance: 9 }] });
        w.api.moneyState('go').enabled = true;
        await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active', leftUsd: 0.309854 });
        const gone = w.pool.find(s => s.email === 'active');
        check(gone.balance === 0.31 && gone.balanceSource === 'gateway',
            `остаток из текста ошибки лёг в кеш: ${gone.balance} / ${gone.balanceSource}`);
        check(gone.status !== 'dead', 'аккаунт без денег НЕ помечается мёртвым — деньги вернутся, ключ живой');
    }

    // 6. Дедуп: второй отказ на СТАРОМ ключе сразу после подмены не крутит пул заново.
    //    Без этого пять сессий Orca на одном ключе высаживают пять аккаунтов подряд.
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0, active: true },
                { name: 'first', balance: 10 },
                { name: 'second', balance: 20 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const a = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        const b = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(a.ok && a.email === 'first', `первая подмена → first (${a.email})`);
        check(b.ok && b.already === true, 'вторая просьба с тем же старым ключом → already, без новой подмены');
        check(nameByKey(w, activeKeyOf(w)) === 'first', 'активным остался first');
    }

    // 7. Мьютекс: пять одновременных просьб = одна подмена.
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0, active: true },
                { name: 'first', balance: 10 },
                { name: 'second', balance: 20 },
                { name: 'third', balance: 30 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const rs = await Promise.all(Array.from({ length: 5 }, () =>
            w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' })));
        check(rs.every(r => r.ok && r.email === rs[0].email), 'все пять получили один и тот же аккаунт');
        check(w.probes.length === 1, `живой чек сделан один раз (было ${w.probes.length})`);
    }

    // 8. Сухой пул: подменять нечем — честный отказ, чтобы прокси отдал ошибку клиенту.
    {
        const w = makeWorld({
            pool: [
                { name: 'active', balance: 0, active: true },
                { name: 'dead', balance: 50, status: 'dead' },        // деньги на мёртвом ключе не деньги
                { name: 'nokey', balance: 50, key: 'no-key-abc' },    // заглушка вместо ключа
                { name: 'crumb', balance: 0.2 },                      // ниже порога
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(!r.ok && r.error === 'pool-dry', `сухой пул → pool-dry (получили ${JSON.stringify(r)})`);
        check(nameByKey(w, activeKeyOf(w)) === 'active', 'активный ключ не тронут');
    }

    // 9. Предикат годности: мёртвый / без ключа / без цифры баланса — не кандидаты.
    {
        const w = makeWorld({ pool: [] });
        const u = w.api.moneyUsable;
        check(u({ api_key: 'sk-x', balance: 5, status: 'live' }), 'живой с балансом — кандидат');
        check(!u({ api_key: 'sk-x', balance: 5, status: 'dead' }), 'мёртвый ключ — не кандидат');
        check(!u({ api_key: 'no-key-1', balance: 5 }), 'заглушка вместо ключа — не кандидат');
        check(!u({ api_key: 'sk-x', status: 'live' }), 'без опрошенного баланса — не кандидат');
        check(!u({ api_key: 'sk-x', balance: 5, banned: true }), 'забаненный вручную — не кандидат');
    }

    // 10. Ротация не трогает settings.json: провайдер тот же, база уже смотрит на его
    //     keepalive. Иначе на каждый отказ шлюза мы бы писали settings и плодили бэкапы.
    {
        const body = cutFn(src, 'async function moneyRotate(') + cutFn(src, 'function moneySwitchKey(');
        check(!/SETTINGS_FILE|writeSettings|makeSettingsBackup/.test(body),
            'moneyRotate/moneySwitchKey не пишут settings.json');
        check(/active = s\.api_key === key/.test(body) && /writeFileSync\(gw\.keyFile/.test(body),
            'подмена = файл активного ключа + флаг active в пуле');
    }

    // 11. Реестр покрывает все пять шлюзов, и хосты совпадают с таблицей прокси.
    //     Разъезд здесь = прокси звонит в несуществующий пул и молча отдаёт 403.
    //     ⚠️ Список тегов в обоих regexp — не украшение: пятый шлюз (jw, 22.08) под
    //     старым `(ar|go|tb|xp)` не подходил ВООБЩЕ, и проверка «четыре шлюза»
    //     оставалась зелёной, ничего про JustWoker не проверив. Заводя шестой —
    //     дописывать тег здесь и поднимать число ниже.
    const MONEY_TAGS = ['ar', 'go', 'tb', 'xp', 'jw'];
    {
        const tags = MONEY_TAGS.join('|');
        const reg = /const MONEY_GW = \{([\s\S]*?)\n\};/.exec(src);
        check(!!reg, 'реестр MONEY_GW найден');
        const hostsDash = {};
        for (const m of (reg ? reg[1].matchAll(new RegExp(`^\\s*(${tags}):[\\s\\S]*?host: '([^']+)'`, 'gm')) : [])) hostsDash[m[2]] = m[1];
        const gw = /const GW_BY_HOST = \{([\s\S]*?)\n\};/.exec(kaSrc);
        check(!!gw, 'таблица GW_BY_HOST в keepalive-proxy.js найдена');
        const hostsProxy = {};
        for (const m of (gw ? gw[1].matchAll(new RegExp(`'([^']+)':\\s*'(${tags})'`, 'g')) : [])) hostsProxy[m[1]] = m[2];
        check(Object.keys(hostsDash).length === MONEY_TAGS.length,
            `в реестре ${MONEY_TAGS.length} шлюзов (нашли ${Object.keys(hostsDash).length}: ${Object.values(hostsDash).join(', ')})`);
        check(JSON.stringify(hostsDash) === JSON.stringify(hostsProxy)
            || Object.keys(hostsDash).every(h => hostsProxy[h] === hostsDash[h]),
            `хосты дашборда и прокси совпадают (${JSON.stringify(hostsDash)} vs ${JSON.stringify(hostsProxy)})`);
    }


    // 12. Порядок в прокси: «нет баланса» решается ДО isTransientBody. Иначе китайский
    //     текст уйдёт в RETRY_NO_ZH (постоянная → 403 клиенту), а английский — в три
    //     пустых ретрая и 502. Ровно так и было до ротации.
    {
        const branch = kaSrc.indexOf('if (shouldRetryStatus(status)) {');
        const reason = kaSrc.indexOf('rotateReason(status, buf)', branch);
        const transient = kaSrc.indexOf('isTransientBody(status, buf)', branch);
        check(branch > 0 && reason > 0 && reason < transient,
            'в ветке ответа rotateReason проверяется раньше isTransientBody');
        check(/launched >= cfg\.maxAttempts \+ bonusAttempts/.test(kaSrc),
            'у цепочки ротаций свой бюджет попыток (bonusAttempts), а не бюджет ретраев');
        check(/rotations < MAX_ROTATIONS/.test(kaSrc), 'цепочка ротаций ограничена сверху');
        check(!/log\(`[^`]*\$\{sentKey\}/.test(kaSrc) && !/fromKey: sentKey \|\| null[^]]*log/.test(kaSrc),
            'ключ в лог не пишется — только маска');
    }

    // 13. Фронт: подмена активного аккаунта видна БЕЗ F5. Флаг `active` в
    //     `<prov>-sessions.json` переезжает сразу, но таблицу шлюза с зелёной меткой
    //     перерисовывал только autoRefreshTick — а он слушается тумблера
    //     «Автообновление». С выключенным тумблером метка врала до перезагрузки
    //     страницы: ротация сработала, а на экране прежний аккаунт.
    //     Функцию режем из HTML и прогоняем в песочнице.
    {
        const fnSrc = cutFn(htmlSrc, 'function sideDetectRotation(');
        const mapSrc = cutConst(htmlSrc, '_sideActiveKey');
        const calls = { reload: 0, toasts: [], autoRefAsked: 0 };
        const acct = (name, key, bal, active) => ({ email: name, api_key: key, balance: bal, active });
        const factory = new Function('deps', `
            const { MONEY_PROVIDERS, localStorage, toast, console, autoRefreshEnabled } = deps;
            ${mapSrc}
            ${fnSrc}
            return sideDetectRotation;
        `);
        const sideDetectRotation = factory({
            MONEY_PROVIDERS: { gorouter: { label: 'GoRouter', sym: '$', reload: () => { calls.reload += 1; } } },
            localStorage: { getItem: () => 'gorouter' },
            // `toast` подставлен не ради тоста, а ради его ОТСУТСТВИЯ: локальный тост
            // убран 24.08 (см. ниже), и если его вернут «для наглядности» — заглушка
            // это поймает.
            toast: (m) => calls.toasts.push(m),
            console,
            // Тумблер выключен. Если функция его спросит — тест это увидит и упадёт.
            autoRefreshEnabled: () => { calls.autoRefAsked += 1; return false; },
        });

        const before = [acct('cicidewiy', 'sk-a', 0, true), acct('melodicknot', 'sk-b', 79, false)];
        const after = [acct('cicidewiy', 'sk-a', 0, false), acct('melodicknot', 'sk-b', 79, true)];

        check(sideDetectRotation('gorouter', before) === false,
            'первый тик после загрузки страницы подменой не считается');
        check(calls.reload === 0 && calls.toasts.length === 0,
            'на первом тике таблица не перерисовывается и никто ничего не объявляет');
        check(sideDetectRotation('gorouter', before) === false,
            'тот же активный ключ — не событие');
        check(calls.reload === 0, 'без смены ключа таблицу не трогаем (не прыгает под курсором)');
        check(sideDetectRotation('gorouter', after) === true, 'смена активного ключа поймана');
        check(calls.reload === 1, 'таблица открытой вкладки перерисована ровно один раз');
        check(calls.autoRefAsked === 0,
            'перерисовка НЕ спрашивает тумблер «Автообновление» — иначе метка снова врала бы до F5');
        // 🪤 Тоста в детекторе БОЛЬШЕ НЕТ — просьба владельца 24.08 («хочу, чтобы лог не был
        //    отдельным, а был в нашей Истории уведомлений»). Локальный тост давал на одно
        //    событие вторую строку, и без причины отказа. Проверяем ОТСУТСТВИЕ; кто теперь
        //    называет аккаунт и его баланс — блок 13б.
        check(calls.toasts.length === 0,
            `детектор молчит: объявлять подмену — дело журнала (тостов: ${calls.toasts.length})`);
        check(sideDetectRotation('gorouter', after) === false && calls.reload === 1,
            'повторный тик после подмены ничего не перерисовывает');
        // Вкладка шлюза закрыта — перерисовывать нечего, но событие всё равно событие:
        // возврат `true` форсирует перечит статуса, и свежая запись журнала доезжает в
        // историю сразу, а таблицу подтянет refreshNavCounts при открытии вкладки.
        {
            const w = factory({
                MONEY_PROVIDERS: { gorouter: { label: 'GoRouter', sym: '$', reload: () => { calls.reload += 1; } } },
                localStorage: { getItem: () => 'health' },
                toast: (m) => calls.toasts.push(m),
                console,
                autoRefreshEnabled: () => false,
            });
            const hits = calls.reload;
            const toastsWere = calls.toasts.length;
            w('gorouter', before);
            const seen = w('gorouter', after);
            check(calls.reload === hits, 'на чужой открытой вкладке таблица шлюза не перерисовывается');
            check(seen === true,
                'подмена с чужой вкладки — всё равно событие: `true` форсирует перечит статуса, иначе запись журнала ждала бы своего тика');
            check(calls.toasts.length === toastsWere,
                `и с чужой вкладки детектор молчит (тостов добавилось: ${calls.toasts.length - toastsWere})`);
        }
    }

    // 13б. Кто объявляет подмену теперь. Тост из sideDetectRotation убран 24.08 по просьбе
    //      владельца, но сама проверка обязана жить: подмена не должна проходить молча —
    //      человек узнаёт, НА КОГО переехали и СКОЛЬКО там денег. Источник честнее локального
    //      детекта: журнал `recent` из `/auto/status` помнит подмены, случившиеся при закрытой
    //      странице, и знает ПРИЧИНУ отказа. Строку журнала пишет moneyRotate в
    //      transparent-proxy.js (`st.recent.unshift({ ts, reason, from, to, balance, needUsd })`) —
    //      здесь ровно её форма, чтобы разъезд производителя и потребителя было видно.
    {
        const histParts = [
            cutObjConst(htmlSrc, 'MONEY_ROTATE_REASON'),
            cutConst(htmlSrc, '_moneyRotateSeen'),
            cutFn(htmlSrc, 'function moneyRotateToHistory('),
        ].join('\n');
        const world = { renders: 0, state: { toastLog: [] }, moneyAutoLast: {} };
        const toHistory = new Function('deps', `
            const { MONEY_PROVIDERS, moneyAutoLast, state, renderLogPanel } = deps;
            ${histParts}
            return moneyRotateToHistory;
        `)({
            MONEY_PROVIDERS: { gorouter: { label: 'GoRouter', sym: '$' } },
            moneyAutoLast: world.moneyAutoLast,
            state: world.state,
            renderLogPanel: () => { world.renders += 1; },
        });

        world.moneyAutoLast.gorouter = { recent: [{
            ts: Date.now(), reason: 'out-of-balance',
            from: 'cicidewiy', to: 'melodicknot', balance: 79, needUsd: 0.8,
        }] };
        toHistory('gorouter');
        const line = (world.state.toastLog[0] || {}).text || '';
        check(/melodicknot/.test(line) && /\$79\.00/.test(line),
            `история называет новый аккаунт и его баланс (${line || '—'})`);
        check(/cicidewiy/.test(line),
            'и с какого аккаунта ушли — иначе цепочку подмен по истории не собрать');
        check(/нет баланса/.test(line),
            'в строке есть причина отказа — то, чего локальный тост не знал вовсе');
        check(world.renders === 1, `панель истории перерисована один раз (было ${world.renders})`);
        // Статус опрашивается каждые 10 с и отдаёт те же 20 записей: без дедупа история
        // набивалась бы копиями одного события каждые десять секунд.
        toHistory('gorouter');
        check(world.state.toastLog.length === 1 && world.renders === 1,
            `повтор того же журнала историю не двоит (записей: ${world.state.toastLog.length})`);
        // И событие обязано доезжать в тот же тик: детектор рядом с импортом журнала, а его
        // `true` форсирует перечит статуса — иначе свежая запись ждала бы следующего опроса.
        const tick = cutFn(htmlSrc, 'async function sideBalanceTick(');
        check(/sideDetectRotation\(/.test(tick) && /moneyRotateToHistory\(/.test(tick),
            'детектор подмены и импорт журнала в историю стоят в одном тике');
        check(/moneyAutoFetch\([^)]*rotated/.test(tick),
            'возврат детектора форсирует перечит статуса — moneyAutoFetch(..., rotated)');
    }

    // 14. Тумблер ОДИН на все шлюзы. Был по шлюзу, и смена провайдера читалась как
    //     «авторотация выключилась»: включил на GoRouter, перешёл на Tabi — там свой
    //     флаг, по умолчанию выключённый, и следующий отказ по деньгам снова в лицо.
    {
        const w = makeWorld({ pool: [{ name: 'a', balance: 5, active: true }] });
        const st = w.api.moneyState;
        check(MONEY_TAGS.every(t => st(t).enabled === false),
            `по умолчанию авторотация выключена у всех ${MONEY_TAGS.length} шлюзов`);
        st('go').enabled = true;
        const onElsewhere = MONEY_TAGS.filter(t => t !== 'go' && st(t).enabled !== true);
        check(onElsewhere.length === 0,
            `включил на одном шлюзе — включено на всех (смена провайдера не выключает)${onElsewhere.length ? ' — мимо: ' + onElsewhere.join(', ') : ''}`);
        check(w.api.moneyAutoShared.enabled === true,
            'хранилище флага одно — moneyAutoShared, а не поле на каждом шлюзе');
        st('xp').enabled = false;
        check(st('go').enabled === false && st('jw').enabled === false, 'выключение тоже общее');
        // Журнал подмен и дедуп обязаны остаться ПО шлюзу: это состояние работы,
        // а не выбор пользователя. Слить их вместе — потерять, кто куда переехал.
        st('go').recent.push({ to: 'go-acct' });
        st('go').lastAt = 111;
        check(st('tb').recent.length === 0 && st('tb').lastAt === 0,
            'журнал подмен и дедуп остались раздельными по шлюзам');
    }


    // 15. Файл состояния: новый формат — один флаг, старый (по шлюзу) читается как
    //     «включён хоть где-то = включён». Иначе владелец, у которого тумблер стоял на
    //     GoRouter, после обновления нашёл бы авторотацию молча выключенной.
    {
        const persistParts = [
            cutConst(src, 'moneyAutoShared'),
            cutFn(src, 'function moneySavePersist('),
            cutFn(src, 'function moneyLoadPersist('),
        ].join('\n');
        const makePersist = (fileBody) => {
            const disk = { has: fileBody !== null, body: fileBody };
            const logs = [];
            const deps = {
                fs: {
                    existsSync: (f) => (f === 'AUTO.json' ? disk.has : true),
                    mkdirSync: () => {},
                    readFileSync: () => disk.body,
                    writeFileSync: (f, v) => { disk.has = true; disk.body = v; },
                },
                path: { dirname: () => 'logs', join: () => 'AUTO.json' },
                MONEY_AUTO_FILE: 'AUTO.json',
                MONEY_GW: Object.fromEntries(MONEY_TAGS.map(t => [t, {}])),
                logLine: (m) => logs.push(m),
            };
            const f = new Function('deps', `
                const { fs, path, MONEY_AUTO_FILE, MONEY_GW, logLine } = deps;
                ${persistParts}
                return { moneySavePersist, moneyLoadPersist, moneyAutoShared, disk: null };
            `);
            return Object.assign(f(deps), { disk, logs });
        };

        const legacy = makePersist(JSON.stringify({ ar: { enabled: false }, go: { enabled: true }, tb: { enabled: false }, xp: { enabled: false } }));
        legacy.moneyLoadPersist();
        check(legacy.moneyAutoShared.enabled === true,
            'старый формат: тумблер стоял на GoRouter → после обновления авторотация всё ещё включена');

        const legacyOff = makePersist(JSON.stringify({ ar: { enabled: false }, go: { enabled: false } }));
        legacyOff.moneyLoadPersist();
        check(legacyOff.moneyAutoShared.enabled === false, 'старый формат без включённых — выключено');

        const fresh = makePersist(null);
        fresh.moneyAutoShared.enabled = true;
        fresh.moneySavePersist();
        check(/"enabled":\s*true/.test(fresh.disk.body) && !/"go"/.test(fresh.disk.body),
            `на диск пишется один общий флаг, без разбивки по шлюзам (${String(fresh.disk.body).replace(/\s+/g, ' ').trim()})`);
        const reread = makePersist(fresh.disk.body);
        reread.moneyLoadPersist();
        check(reread.moneyAutoShared.enabled === true, 'новый формат читается обратно — переживает рестарт дашборда');

        const offFile = makePersist(JSON.stringify({ enabled: false }));
        offFile.moneyAutoShared.enabled = true;   // мусор в памяти обязан быть перезатёрт
        offFile.moneyLoadPersist();
        check(offFile.moneyAutoShared.enabled === false,
            'явное `{enabled:false}` в файле уважается, а не «включаем, если хоть что-то»');
    }

    // 16. Рукопожатие фронта и бэкенда: `shared: true` в статусе. HTML читается с диска
    //     на каждый запрос (обновляется по F5), а бэкенд — только рестартом `:8200`.
    //     В окне между F5 и рестартом новый фронт видит СТАРЫЙ статус без этого поля и
    //     обязан не подставлять состояние одного шлюза другому — иначе пообещает
    //     включённую авторотацию там, где её нет.
    {
        const statusFn = cutFn(src, 'function moneyAutoStatus(');
        check(/shared:\s*true/.test(statusFn), 'статус шлюза несёт признак `shared: true`');
        const anyKnown = cutFn(htmlSrc, 'function moneyAutoAnyKnown(');
        check(/\.shared/.test(anyKnown),
            'фронт подставляет чужой статус только при `shared` (совместимость со старым процессом :8200)');
        const toggle = cutFn(htmlSrc, 'async function sideAutoToggle(');
        check(/if \(st\.shared\)/.test(toggle),
            'раскраска соседних вкладок после клика тоже под `shared`');
    }

    // 16b. Тексты отказа квоты, которые регулярка ОБЯЗАНА узнавать. Живой случай 13.12.2026:
    //      Premier на 429 ответил «Оставшегося дневного лимита не хватает для этой модели
    //      (он общий с чатом). Выберите модель полегче…», регулярка знала только «исчерпан»
    //      и «daily limit reached» — совпадения не было, 429 уезжал клиенту при пуле с 96%.
    {
        const kaSrc = fs.readFileSync(KA, 'utf8');
        const reMatch = /const OUT_OF_BALANCE_RE = \/(.+?)\/i;/.exec(kaSrc);
        check(Boolean(reMatch), 'регулярка OUT_OF_BALANCE_RE найдена в keepalive');
        const RE = new RegExp(reMatch[1], 'i');
        const mustRotate = [
            ['Premier RU 429', 'Оставшегося дневного лимита не хватает для этой модели (он общий с чатом). Выберите модель полегче или дождитесь обновления лимита — в 00:00 по Москве.'],
            ['Premier EN 429', 'Not enough of the daily limit left for this model: pick a lighter model or wait until the limit resets at 00:00 Moscow time.'],
            ['старый RU', 'Дневной лимит исчерпан'],
            ['старый EN', 'daily limit reached'],
        ];
        for (const [label, text] of mustRotate) check(RE.test(text), `ротация узнаёт: ${label}`);
        const mustNot = [
            ['чужая модель', 'Model not supported for this endpoint'],
            ['обычный rate limit', 'Rate limit exceeded, retry later'],
        ];
        for (const [label, text] of mustNot) check(!RE.test(text), `ротация НЕ трогает: ${label}`);
    }

    // 17. Мерж-запись баланса не воскрешает `active` ушедшего аккаунта. Балансовый чек
    //     снимает снимок пула ДО запроса в биллинг (1-2 с), и если в это окно сменился
    //     активный ключ, Object.assign возвращал на диск `active: true` ушедшего — в файле
    //     оказывалось ДВА активных (пойман 22.08: previoussack $0.58 + greedybelieve $105).
    //     Правда о владении ключом — только файл `<prov>-active-key.txt`.
    {
        const mergeSrc = [
            cutConst(src, 'BALANCE_CLEARABLE'),
            cutFn(src, 'function arSaveMerge('),
        ].join('\n');
        const makeDisk = (arr, keyFile) => {
            const world = { disk: arr, keyFile };
            const deps = {
                fs: {
                    readFileSync: (f) => {
                        if (f === 'AR_KEY') { if (world.keyFile === null) throw new Error('ENOENT'); return world.keyFile; }
                        throw new Error('ENOENT ' + f);
                    },
                },
                arLoad: () => JSON.parse(JSON.stringify(world.disk)),
                arSave: (a) => { world.disk = a; },
                AR_ACTIVE_KEY_FILE: 'AR_KEY',
            };
            const f = new Function('deps', `
                const { fs, arLoad, arSave, AR_ACTIVE_KEY_FILE } = deps;
                ${mergeSrc}
                return arSaveMerge;
            `);
            return { world, arSaveMerge: f(deps) };
        };
        const act = (w) => w.disk.filter(s => s.active).map(s => s.email);

        // Гонка: снимок снят до подмены, ротация переставила активного, чек добрался
        // до диска после неё и принёс `active: true` старого владельца.
        {
            const { world, arSaveMerge } = makeDisk(
                [{ email: 'gone', api_key: 'sk-a', active: false }, { email: 'now', api_key: 'sk-b', active: true }],
                'sk-b',
            );
            arSaveMerge({ email: 'gone', api_key: 'sk-a', active: true, balance: 0.58 });
            check(act(world).join(',') === 'now',
                `мерж не воскресил active ушедшего (активны: ${act(world).join(',') || '—'})`);
            check(world.disk.find(s => s.api_key === 'sk-a').balance === 0.58,
                'цифра баланса из того же мержа при этом записана');
        }
        // Лечение уже испорченного файла: два активных на входе, один на выходе.
        {
            const { world, arSaveMerge } = makeDisk(
                [{ email: 'gone', api_key: 'sk-a', active: true }, { email: 'now', api_key: 'sk-b', active: true }],
                'sk-b',
            );
            arSaveMerge({ email: 'now', api_key: 'sk-b', balance: 105 });
            check(act(world).join(',') === 'now',
                `испорченный файл вылечен по файлу ключа (активны: ${act(world).join(',') || '—'})`);
        }
        // Файла ключа нет — активного не выдумываем, чужие флаги не трогаем.
        {
            const { world, arSaveMerge } = makeDisk(
                [{ email: 'a', api_key: 'sk-a', active: true }, { email: 'b', api_key: 'sk-b', active: false }],
                null,
            );
            arSaveMerge({ email: 'b', api_key: 'sk-b', balance: 3 });
            check(act(world).join(',') === 'a',
                `без файла ключа флаги не переставляются (активны: ${act(world).join(',') || '—'})`);
        }
        // Новая запись из мержа не приезжает активной.
        {
            const { world, arSaveMerge } = makeDisk([{ email: 'a', api_key: 'sk-a', active: true }], 'sk-a');
            arSaveMerge({ email: 'fresh', api_key: 'sk-new', active: true, balance: 9 });
            check(act(world).join(',') === 'a' && world.disk.length === 2,
                `дописанная мержем запись не становится активной (активны: ${act(world).join(',') || '—'})`);
        }
        // BALANCE_CLEARABLE продолжает работать: метка ошибки снимается успешным чеком.
        {
            const { world, arSaveMerge } = makeDisk(
                [{ email: 'a', api_key: 'sk-a', active: true, balanceError: 'таймаут' }], 'sk-a',
            );
            arSaveMerge({ email: 'a', api_key: 'sk-a', balance: 5 });
            check(!('balanceError' in world.disk[0]), 'успешный чек по-прежнему снимает balanceError');
        }
    }

    // 18. Odyssey (17.09): 402 «Your credit balance is empty» обязан ротировать аккаунт.
    //     Две поломки были тихими, и обе - про невидимость, а не про отсутствие логики:
    //     (а) текста площадки не было в `OUT_OF_BALANCE_RE`, поэтому 402 уезжал клиенту
    //         как есть - у владельца на этом умерла живая сессия при живых аккаунтах в пуле;
    //     (б) в списке ручек `/__switch/api/<p>/rotate` не было `od`: просьба о подмене
    //         уходила в 404, то есть авторотация «обходила шлюз стороной».
    //     Отдельно проверяем `noProbe`: баланс Odyssey читается только браузером (~15 с),
    //     а просьба о ротации ждёт 20 с - живой чек трёх кандидатов не влезает, и кандидат
    //     берётся по кешу (у New-API-соседей чек стоит 1.5 с и остаётся).
    {
        const OD402 = '{"type":"error","error":{"type":"billing_error","message":"Your credit balance is empty. Add credit or start an Odyssey subscription to keep making requests."}}';
        const rotate = new Function('deps', `
            ${cutConst(kaSrc, 'OUT_OF_BALANCE_RE')}
            ${cutConst(kaSrc, 'DEAD_KEY_RE')}
            ${cutFn(kaSrc, 'function rotateReason(')}
            return rotateReason;
        `)({});
        check(rotate(402, Buffer.from(OD402)) === 'out-of-balance',
            'текст Odyssey на 402 распознан как «кончились деньги» — а не как чужая ошибка запроса');
        check(rotate(402, Buffer.from('{"error":{"message":"Budget pool quota has been exhausted"}}')) === null,
            'пул наливки agentrouter по-прежнему НЕ считается кончиной аккаунта (подменой ключа не лечится)');

        // Ручек ротации две карты: реестр MONEY_GW и список в роуте. Разъехались они молча.
        const i = src.indexOf('/__switch\\/api\\/(ar|go');
        const routeList = i < 0 ? '' : (src.slice(i).match(/\(([a-z|]+)\)/) || [])[1] || '';
        check(routeList.split('|').includes('od'),
            `od есть в списке ручек /__switch/api/<p>/rotate (в списке: ${routeList || 'строка не найдена'})`);
        // Проверяем ВЕСЬ реестр, а не одну `od`: тест знал про один шлюз, и 21.09 тем же
        // молчанием прошли budsin (новая вкладка) и nova (с 17.09) - запись в `MONEY_GW`
        // есть, а ручки нет, то есть просьба о подмене уезжала бы в 404.
        // Исключение - `bai`, `uk` и `ax`: их отсутствие в списке НЕ пропуск, а мёртвая
        // ветка (пулов на диске у этих площадок нет вовсе, см. комментарий в transparent-proxy.js).
        const ms = src.indexOf('const MONEY_GW');
        const me = ms < 0 ? -1 : src.indexOf('\n};', ms);
        const moneyKeys = me < 0 ? [] : [...src.slice(ms, me).matchAll(/^ {4}([a-z0-9_]+): \{ tag:/gm)].map(x => x[1]);
        const moneyDead = ['bai', 'uk', 'ax'];
        const moneyMissing = moneyKeys.filter(k => !moneyDead.includes(k) && !routeList.split('|').includes(k));
        check(moneyKeys.length >= 10 && moneyMissing.length === 0,
            `у каждого шлюза MONEY_GW (кроме bai/uk) есть ручка ротации — реестр ${moneyKeys.length}, без ручки: ${moneyMissing.join(',') || 'ни одного'}`);
        check(/od: \{[^}]*noProbe: true/.test(src), 'у Odyssey в MONEY_GW стоит `noProbe: true` (баланс берётся из кеша)');

        // Поведение: шлюз с noProbe меняет ключ по кешу и НЕ поднимает браузер.
        const w = makeWorld({
            noProbe: true,
            pool: [
                { name: 'active', balance: 0, active: true },
                { name: 'spare', balance: 5 },
            ],
        });
        w.api.moneyState('go').enabled = true;
        const r = await w.api.moneyRotate('go', { reason: 'out-of-balance', fromKey: 'sk-active' });
        check(r.ok && nameByKey(w, activeKeyOf(w)) === 'spare' && w.probes.length === 0,
            `noProbe: подмена по кешу без единого живого чека (получили ${r.email}, проб ${w.probes.length})`);
    }

    // 19. AgentRouter (17.09): 403 `user quota is not enough` - та же нехватка денег, но
    //     словами в ОБРАТНОМ порядке. `insufficient user quota` ловилось, а это - нет, и
    //     403 уезжал клиенту: Claude Code показывал владельцу «Please run /login» вместо
    //     молчаливой подмены аккаунта, хотя в пуле лежали живые ключи. Замер: четыре отказа
    //     за вечер 17.09 на боевом `:20133`, все на аккаунте ***7lQZYS ($0.30 остатка).
    //     🪤 Ловится ФРАЗА, а не слово `quota`: рядом живёт `quota exceeded for this model`
    //     («нет прав на модель»), на которой ротация крутила бы пул зря.
    {
        const AR_QUOTA = '{"error":{"message":"user quota is not enough (request id: 20260918005258839199178snqllZ9bDMT0Y)","type":"new_api_error"}}';
        const AR_QUOTA_ANTH = '{"type":"error","error":{"type":"invalid_request_error","message":"user quota is not enough (request id: 20260918005258839199178snqllZ9bDMT0Y)"}}';
        const rotate = new Function('deps', `
            ${cutConst(kaSrc, 'OUT_OF_BALANCE_RE')}
            ${cutConst(kaSrc, 'DEAD_KEY_RE')}
            ${cutFn(kaSrc, 'function rotateReason(')}
            return rotateReason;
        `)({});
        check(rotate(403, Buffer.from(AR_QUOTA)) === 'out-of-balance',
            'ar: `user quota is not enough` распознан как «кончились деньги» — а не отдан клиенту');
        check(rotate(403, Buffer.from(AR_QUOTA_ANTH)) === 'out-of-balance',
            'тот же текст в конверте Anthropic (второй вид тела у того же шлюза)');
        check(rotate(403, Buffer.from('{"error":{"message":"quota exceeded for this model"}}')) === null,
            '«нет прав на модель» ротацию НЕ запускает — пул не крутится зря');
    }

    // 20. Premier (25.10): отказ по ДНЕВНОЙ КВОТЕ, а не по деньгам. До этой правки ротация
    //     была выключена целиком (`noAuto`), и 429 «Сообщения на сегодня закончились» уезжал
    //     клиенту при живых аккаунтах в пуле. Проверяем то, что нельзя проверить текстом:
    //     отбор кандидата по остатку сообщений, обнуление ушедшего и сухой пул.
    {
        const q = (remaining, limit = 50) => ({ unit: 'messages', remaining, limit, used: limit - remaining, checkedAt: new Date().toISOString() });
        // Кандидат — с наименьшим остатком, которому хватает хотя бы одного сообщения.
        const w = makeWorld({
            pmPool: [
                { name: 'exhausted', quota: q(0), active: true },
                { name: 'almost', quota: q(3) },
                { name: 'full', quota: q(50) },
            ],
        });
        w.api.moneyState('pm').enabled = true;
        const r = await w.api.moneyRotate('pm', { reason: 'out-of-balance', fromKey: 'prm_exhausted' });
        check(r.ok && w.keyFile['pm.txt'] === 'prm_almost',
            `premier: подмена ушла на аккаунт с наименьшим живым остатком (получили ${r.email})`);
        check(w.pmPool.find(s => s.email === 'exhausted').quota.remaining === 0,
            'premier: у ушедшего по квоте остаток обнулён — в кандидаты он не вернётся');
        check(w.pmPool.filter(s => s.active).length === 1 && w.pmPool.find(s => s.active).email === 'almost',
            'premier: активен ровно один аккаунт, и это выбранный');

        // Сухой пул: все остатки нулевые — честный отказ, а не выдуманный кандидат.
        const dry = makeWorld({
            pmPool: [{ name: 'a', quota: q(0), active: true }, { name: 'b', quota: q(0) }],
        });
        dry.api.moneyState('pm').enabled = true;
        const rd = await dry.api.moneyRotate('pm', { reason: 'out-of-balance', fromKey: 'prm_a' });
        check(!rd.ok && rd.error === 'pool-dry' && dry.keyFile['pm.txt'] === 'prm_a',
            'premier: пустой пул отдаёт pool-dry и активный ключ не меняет');

        // Аккаунт без квоты (чек ещё не проходил) кандидатом не считается: цифры нет.
        const noData = makeWorld({
            pmPool: [{ name: 'a', quota: q(0), active: true }, { name: 'unknown' }, { name: 'live', quota: q(10) }],
        });
        noData.api.moneyState('pm').enabled = true;
        const rn = await noData.api.moneyRotate('pm', { reason: 'out-of-balance', fromKey: 'prm_a' });
        check(rn.ok && noData.keyFile['pm.txt'] === 'prm_live',
            `premier: аккаунт без прочитанной квоты пропущен (получили ${rn.email})`);

        // Живой чек важнее кеша: кеш обещал 30 сообщений, чек показал 0 — идём дальше.
        const stale = makeWorld({
            pmPool: [{ name: 'a', quota: q(0), active: true },
                { name: 'lying', quota: q(30) }, { name: 'real', quota: q(5) }],
            liveQuota: { lying: 0 },
        });
        stale.api.moneyState('pm').enabled = true;
        const rl = await stale.api.moneyRotate('pm', { reason: 'out-of-balance', fromKey: 'prm_a' });
        check(rl.ok && stale.keyFile['pm.txt'] === 'prm_real',
            `premier: живой чек отменил врущий кеш (получили ${rl.email}, проб ${stale.probes.length})`);

        // Ротация у Premier включается тем же общим тумблером, что у денежных шлюзов.
        const off = makeWorld({ pmPool: [{ name: 'a', quota: q(0), active: true }, { name: 'b', quota: q(9) }] });
        await off.api.moneyRotate('pm', { reason: 'manual', fromKey: 'prm_a' });
        check(off.api.moneyState('pm').enabled === false,
            'premier: тумблер остаётся выключенным по умолчанию, ротация не включает его сама');
    }

    // A fractional percentage is not a fractional message. Compare mixed readings by share.
    {
        const q = remainingPct => ({ unit: 'percent', remainingPct, usedPct: 100 - remainingPct });
        const w = makeWorld({ pmPool: [
            { name: 'spent', active: true, quota: q(15) },
            { name: 'empty', quota: q(0) },
            { name: 'legacy', quota: { unit: 'messages', remaining: 1, limit: 50 } },
            { name: 'partial', quota: q(0.25) },
        ] });
        const r = await w.api.moneyRotate('pm', { reason: 'out-of-balance', fromKey: 'prm_spent' });
        check(r.ok && w.keyFile['pm.txt'] === 'prm_partial' && w.probes.includes('partial'),
            'premier: ненулевая дробная квота участвует в выборе и подтверждается чеком');
        const spent = w.pmPool[0].quota;
        check(spent.remainingPct === 0 && spent.usedPct === 100 && !('remaining' in spent),
            'premier: отказ обнуляет процентную квоту без выдуманных сообщений');
    }

    // 21. UncensoredLabs (24.11): 402 «Insufficient available credit» обязан ротировать
    //     аккаунт, хотя площадка говорит не теми словами, что New-API. Три тихие поломки
    //     сложились в одну живую: 21×402 подряд при пяти живых аккаунтах по $0.10 в пуле.
    //     (а) `insufficient ` + `available ` рвало OUT_OF_BALANCE_RE — отказ уезжал клиенту;
    //     (б) в exact-маршруте ветка 402 была закрыта `!exactMode`, то есть авторотация
    //         не спала, а была НЕДОСТИЖИМА на том единственном пути, которым ходит Hermes;
    //     (в) планка MONEY_MIN_BAL = $2.0 объявляла аккаунт с $0.10 непригодным — ротация
    //         отвечала `pool-dry` при полном пуле.
    {
        const UC402 = JSON.stringify({ error: { message: 'Existing requests are holding enough credit to cover this request. Wait for settlement or automatic release before retrying. Insufficient available credit for this request. Available credit: $0.014398906. This request needs $0.016115400 reserved for input and up to 32000 output tokens. Lower max_tokens or add credit. No credit was reserved.', type: 'invalid_request_error', code: 'insufficient_credit' } });
        const rotate = new Function('deps', `
            ${cutConst(kaSrc, 'OUT_OF_BALANCE_RE')}
            ${cutConst(kaSrc, 'DEAD_KEY_RE')}
            ${cutFn(kaSrc, 'function rotateReason(')}
            return rotateReason;
        `)({});
        check(rotate(402, Buffer.from(UC402)) === 'out-of-balance',
            'uncensoredlabs: «Insufficient available credit» распознан как «кончились деньги»');

        // Обе цифры из текста обязаны читаться: need задаёт планку кандидата, left —
        // настоящий остаток ушедшего аккаунта (иначе он вернётся в кандидаты со старым).
        const nums = new Function('deps', `
            ${cutFn(kaSrc, 'function moneyNum(')}
            ${cutFn(kaSrc, 'function neededUsd(')}
            ${cutFn(kaSrc, 'function leftUsd(')}
            return { neededUsd, leftUsd };
        `)({});
        check(nums.neededUsd(UC402) === 0.0161154 && nums.leftUsd(UC402) === 0.014398906,
            `uncensoredlabs: need и left читаются из текста отказа (${nums.neededUsd(UC402)} / ${nums.leftUsd(UC402)})`);

        // Exact-маршрут: подмена АККАУНТА разрешена, подмена МОДЕЛИ — нет.
        check(/if \(status === 402\) \{/.test(kaSrc) && !/if \(status === 402 && !exactMode\) \{/.test(kaSrc),
            'ветка 402 достижима в exact-маршруте — иначе авторотация аккаунта спит на пути Hermes');
        check(/if \(exactMode\) \{[\s\S]{0,300}?подмены модели нет, отдаю ошибку клиенту/.test(kaSrc),
            'в exact-маршруте подмена модели запрещена: контракт держит тело неизменным');

        // Команда спавна обязана сообщать провайдера ротации: для этого keepalive апстрим —
        // петля на свой конвертер, а GW_BY_HOST выводит префикс из ХОСТА и петли не знает.
        check(/CUSTOM_PROVIDER_ID: 'uncensoredlabs'[\s\S]{0,600}?ROTATE_PROVIDER: 'uc'/.test(src),
            'спавн uncensoredlabs передаёт ROTATE_PROVIDER=uc — иначе rotate.on остаётся false');
        // 🪤 Главный путь: провайдер ротации выводится ещё и из CUSTOM_PROVIDER_ID, а не
        // только из хоста апстрима. У шлюзов со своим конвертером апстрим — петля, записи
        // в GW_BY_HOST у неё нет, и env, забытый в одном из трёх путей спавна, молча
        // выключал ротацию. Живой случай 24.11: правка spawn-env не подхватилась, потому
        // что дашборд держал старый код, а proxy читал только хост.
        check(/ROTATE_FROM_CUSTOM_ID/.test(kaSrc) && /ROTATE_PROVIDER \|\| ROTATE_P \|\| ROTATE_FROM_CUSTOM_ID/.test(kaSrc),
            'провайдер ротации выводится из CUSTOM_PROVIDER_ID — иначе локальный апстрим её выключает');
        check(/uncensoredlabs: 'uc'/.test(kaSrc) && /xingchi: 'xc'/.test(kaSrc) && /freegg: 'fg'/.test(kaSrc),
            'карта CUSTOM_PROVIDER_ID → префикс пула знает шлюзы со своим конвертером');

        // $0.10 на аккаунте — норма онбординга этой площадки, а не «пул пуст».
        check(/uc: \{[^}]*minBal: 0\.01/.test(src),
            'у uncensoredlabs в MONEY_GW своя планка: общая $2.0 объявляла живые аккаунты непригодными');

        // Поведение: аккаунт с $0.10 годится под need $0.016 и ротация его выбирает.
        const w = makeWorld({
            ucPool: [
                { name: 'dry', balance: 0.014, active: true },
                { name: 'small', balance: 0.10 },
            ],
        });
        w.api.moneyState('uc').enabled = true;
        const r = await w.api.moneyRotate('uc', { reason: 'out-of-balance', fromKey: 'sk-uc-dry', needUsd: 0.0161154, leftUsd: 0.014398906 });
        check(r.ok && w.keyFile['uc.txt'] === 'sk-uc-small',
            `uncensoredlabs: кандидат с $0.10 выбран под need $0.016 (получили ${r.ok ? r.email : r.error})`);
        // Баланс хранится округлённым до центов (round2, как у всех денежных шлюзов),
        // поэтому $0.014398906 записывается как $0.01 — важно, что цифра ВЗЯТА из текста
        // отказа, а не осталась прежней (0.014 по кешу не отличить от «не записали»).
        check(w.ucPool.find(s => s.email === 'dry').balance === 0.01,
            `uncensoredlabs: ушедшему записан остаток из текста отказа (получили ${w.ucPool.find(s => s.email === 'dry').balance})`);
    }

    // 22. Premier (01.12.2026): кабинет сменил счётчик квоты, и вместе с ним сменился
    //     ТЕКСТ отказа. Живой замер прямым запросом на исчерпанном аккаунте:
    //     `429 rate_limit_error` «Дневной лимит исчерпан (он общий с чатом)…
    //     / Daily limit reached; it resets at 00:00 Moscow time.»
    //     Ни одной фразы из OUT_OF_BALANCE_RE там не было, rotateReason отвечал null,
    //     и 429 уезжал клиенту: keepalive повторял тот же аккаунт, а пул с 98-100%
    //     стоял нетронутым. Ловилось как «авторотация не работает после смены счётчика».
    {
        const PREMIER_429 = JSON.stringify({
            type: 'error',
            error: {
                type: 'rate_limit_error',
                message: 'Дневной лимит исчерпан (он общий с чатом). Обновится в 00:00 по Москве '
                    + '— через 21 ч 48 мин. Увеличить лимит можно на https://eide.pro/chat. '
                    + '/ Daily limit reached; it resets at 00:00 Moscow time.',
            },
        });
        const rotate = new Function('deps', `
            ${cutConst(kaSrc, 'OUT_OF_BALANCE_RE')}
            ${cutConst(kaSrc, 'DEAD_KEY_RE')}
            ${cutFn(kaSrc, 'function rotateReason(')}
            return rotateReason;
        `)({});
        check(rotate(429, Buffer.from(PREMIER_429)) === 'out-of-balance',
            'premier: «Дневной лимит исчерпан» на 429 распознан как конец квоты, а не как транзиент');
        // Обе половины двуязычного текста обязаны работать по отдельности: вендор может
        // отдать только английскую строку, и тогда русская половина не поможет.
        check(rotate(429, Buffer.from('{"error":{"message":"Daily limit reached; it resets at 00:00 Moscow time."}}')) === 'out-of-balance',
            'premier: английская половина «Daily limit reached» тоже распознана');
        // Защита от расширения regex: лимит НА МОДЕЛЬ по-прежнему не повод менять аккаунт.
        check(rotate(429, Buffer.from('{"error":{"message":"quota exceeded for this model"}}')) === null,
            'лимит на модель не считается концом аккаунта — ротация не жжёт пул зря');
    }

    // 21. Nous (14.12.2026): отказ приходит по ЧАСОВОМУ окну, хотя неделя цела.
    //     `429 This request costs about $0.02, more than the $0.01 left in your hourly
    //     allowance and credit.` Ни одной фразы из OUT_OF_BALANCE_RE там не было,
    //     rotateReason отвечал null — аккаунт с выжранным часом оставался активным,
    //     и владелец видел `API Error: Request rejected (429)` при живых аккаунтах в пуле.
    {
        const NS_HOUR = JSON.stringify({
            type: 'error',
            error: {
                type: 'rate_limit_error',
                message: 'This request costs about $0.02, more than the $0.01 left in your '
                    + 'hourly allowance and credit. Send a shorter request, wait 49m, or use a '
                    + 'usage reset, upgrade your plan or buy a credit pack in the Nous console.',
            },
        });
        const rotate = new Function('deps', `
            ${cutConst(kaSrc, 'OUT_OF_BALANCE_RE')}
            ${cutConst(kaSrc, 'DEAD_KEY_RE')}
            ${cutFn(kaSrc, 'function rotateReason(')}
            return rotateReason;
        `)({});
        check(rotate(429, Buffer.from(NS_HOUR)) === 'out-of-balance',
            'nous: «left in your hourly allowance» на 429 распознан как конец квоты');

        // Числа из отказа: сколько стоит запрос и сколько осталось В ЧАСОВОМ окне.
        // Остаток обязан лечь в quotaHour, а НЕ в недельный balance: иначе аккаунт с
        // $1.53 на неделе объявлялся бы пустым до конца недели.
        const num = new Function('deps', `
            ${cutFn(kaSrc, 'function moneyNum(')}
            ${cutFn(kaSrc, 'function neededUsd(')}
            ${cutFn(kaSrc, 'function leftUsd(')}
            return { neededUsd, leftUsd };
        `)({});
        check(num.neededUsd(NS_HOUR) === 0.02 && num.leftUsd(NS_HOUR) === 0.01,
            `nous: числа из отказа разобраны (need ${num.neededUsd(NS_HOUR)}, left ${num.leftUsd(NS_HOUR)})`);

        // У Nous ротация обязана смотреть на МИНИМУМ из двух окон: неделя $1.53 при часе
        // $0.00 - аккаунт непригоден, хотя недельная цифра выглядит живой.
        const tpSrc = src;
        const moneyLeft = new Function('deps', `
            const MONEY_GW = { ns: { quotaMode: false } };
            ${cutFn(tpSrc, 'function moneyLeft(')}
            return moneyLeft;
        `)({});
        const fresh = new Date().toISOString();
        check(moneyLeft({ balance: 1.53, quotaHour: { used: 0.5, limit: 0.5, checkedAt: fresh } }, 'ns') === 0,
            'nous: выжранный час делает аккаунт непригодным при живом недельном остатке');
        const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
        check(moneyLeft({ balance: 1.53, quotaHour: { used: 0.5, limit: 0.5, checkedAt: stale } }, 'ns') === 1.53,
            'nous: протухший снимок часа не держит живой аккаунт вне пула');
    }

    // 22. AgentRouter (14.12.2026): ротация не сработала при полном пуле - дашборд был
    //     недостижим. Keepalive :20133 поднялся с `DASHBOARD_URL` чужого порта (20999,
    //     хвост прогона аудита в оболочке), каждая просьба о подмене умирала
    //     `ECONNREFUSED`, а клиент получал `403 pre-consume quota failed` при 50 живых
    //     аккаунтах. Две независимые страховки, и обе обязаны быть на месте.
    {
        check(/process\.env\.DASHBOARD_URL = `http:\/\/127\.0\.0\.1:\$\{LISTEN_PORT\}`/.test(src),
            'дашборд переписывает DASHBOARD_URL своим портом — дети не наследуют чужой');
        check(/askRotateAt\(fallback, payload\)/.test(kaSrc),
            'просьба о ротации имеет повтор на :8200, если унаследованный адрес молчит');
        const keepRestart = fs.readFileSync(path.join(__dirname, '..', 'routing', 'keepalive-restart.ps1'), 'utf8');
        check(/\$env:DASHBOARD_URL = 'http:\/\/127\.0\.0\.1:8200'/.test(keepRestart),
            'keepalive-restart.ps1 не наследует чужой DASHBOARD_URL молча');
    }

    // Итог
    for (const m of ok) console.log(`  ok   ${m}`);
    for (const m of fails) console.log(`  FAIL ${m}`);
    console.log(`\nauto-rotate: ${ok.length} ok, ${fails.length} fail`);
    process.exit(fails.length ? 1 : 0);
}

main().catch((e) => {
    console.error('check-autorotate упал:', e.message);
    process.exit(1);
});
