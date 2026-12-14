// routing/lib/ref-codes.js
//
// Реф-коды провайдеров в ОДНОМ месте: дефолт владельца репозитория + переопределение
// пользователя. До этого код рефки был захардкожен в ДЕСЯТИ точках — пять
// `<prov>/open-session.js`, `justwoker/auto-add.js` и четыре ссылки в разметке
// дашборда, — и любая забытая точка означала молча потерянный реф-кредит.
//
// Два файла, и разница между ними принципиальная:
//   ref-codes.default.json — В РЕПОЗИТОРИИ, коды владельца. Форк без настройки
//                            работает как раньше: регистрации идут по рефке владельца.
//   ref-codes.json         — в .gitignore, коды ПОЛЬЗОВАТЕЛЯ. Пишет дашборд (💩 в
//                            «Настройках»). Пустое значение = вернуться к дефолту.
//
// 🪤 Хост и путь — часть КОДА, а не настройки. Пользователь вписывает только сам код,
// поэтому подставить чужой хост через настройку нельзя. Формы у провайдеров разные:
// у AgentRouter `/register?aff=`, у остальных четырёх `/sign-up?aff=` — это не опечатка.

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..');
const DEFAULTS_FILE = path.join(DIR, 'ref-codes.default.json');
const USER_FILE = path.join(DIR, 'ref-codes.json');

const SHAPES = {
    agentrouter: { host: 'agentrouter.org',   path: '/register?aff=', label: 'AgentRouter' },
    gorouter:    { host: 'gorouter.app',      path: '/sign-up?aff=',  label: 'GoRouter' },
    // HCNsec (2026-08-31) — New API, форма как у go/tb/jw/kk: `/sign-up?aff=`. Код
    // владельца принесён живой ссылкой из его кабинета, ссылка проверена: 200.
    hcnsec:      { host: 'api.hcnsec.cn',     path: '/sign-up?aff=',  label: 'HCNsec' },
    justwoker:   { host: 'api.justwoker.icu', path: '/sign-up?aff=',  label: 'JustWoker' },
    // KKtoken (2026-08-31) — New API, форма как у остальных: `/sign-up?aff=`.
    // Хост без поддомена: панель и шлюз оба на `kktoken.cc`.
    kktoken:     { host: 'kktoken.cc',        path: '/sign-up?aff=',  label: 'KKtoken' },
    // Nous (2026-12-12) — форма СВОЯ: `/r/<код>`, как у Premier, а не `/sign-up?aff=`
    // эталона. Проверено живой ссылкой владельца: `https://nousai.site/r/hnhaapbe` → 200
    // («You're invited · Nous»); `/r/hnhaapbe/x` → 404. Хост — панель `nousai.site`.
    nous:     { host: 'nousai.site',          path: '/r/',            label: 'Nous' },
    // Inferway (2026-12-12) — форма СВОЯ: `/r/<код>` на ПАНЕЛИ `inferway.ai`, а не на
    // API-хосте `api.inferway.ai` (там рефок нет вовсе). Проверено: живая ссылка
    // `https://inferway.ai/r/0GZ13N00` → 200 («Sign up · Inferway»).
    inferway:     { host: 'inferway.ai',        path: '/r/',            label: 'Inferway' },
    // Malibu (2026-12-11) — форма СВОЯ: рефка ловится на КОРНЕ `/?ref=`, как у KVOTUM,
    // а не на `/sign-up?aff=` восьми соседей. Подтверждено живой ссылкой владельца:
    // `https://malibu.tech/?ref=mb1e63bc9f` → 200; `/sign-up?aff=` и `/register?aff=` → 404,
    // `/signup?ref=` → 307 на `/console/keys/?ref=…`. Сам бандл кладёт код в
    // localStorage `malibu.referral.attribution` + cookie `malibu_ref` (90 дней) и шлёт
    // `POST /api/mp/v1/affiliate/click`; реф-код приписывается при обмене GitHub-handoff
    // (`/auth/handoff/exchange` с `ref` + `first_click_at`). Поэтому порядок обязателен:
    // сначала рефка, потом вход — иначе exchange уходит без кода и кредит теряется.
    malibu:      { host: 'malibu.tech',        path: '/?ref=',         label: 'Malibu' },
    // Xingchi — 🔴 РЕФ-КОДА ЗДЕСЬ НЕТ С 14.12.2026, и это решение, а не пропуск.
    // Код UJAXQ4QTR94U раздавался авторегам по умолчанию, то есть КАЖДЫЙ новый аккаунт
    // приходил по приглашению одного и того же. Площадка видит цепочку целиком и рубит
    // корень: так умер рабочий ключ WormAlien — `401 User account is not active` при
    // живом балансе $3716. Регистрация без пригласителя цепочку не строит.
    // Плата известна: новый аккаунт стартует без бонуса от приглашения.
    xingchi:     { host: 'xingchiapi.com',    path: '/register?aff=',  label: 'Xingchi' },
    freegg:     { host: 'freegg.app',        path: '/sign-up?aff=',  label: 'FreeGG' },
    // KVOTUM (2026-10-30) — форма СВОЯ: рефка ловится на КОРНЕ `/?ref=`, а не на
    // странице регистрации. Сам бандл витрины строит ссылку как
    // `${location.origin}/?ref=${code}` и матчами `[?&]ref=([0-9a-z]{7,16})` по
    // location.search+hash кладёт код в localStorage `ref` + cookie на 30 дней.
    kvotum:      { host: 'myapi.buzz',        path: '/?ref=',         label: 'KVOTUM' },
    // ThreeRouter (2026-10-23) — форма СВОЯ: `/register?aff=`, как у AgentRouter, а не
    // `/sign-up?aff=` эталона. Проверено живой ссылкой владельца (страница регистрации
    // открывается, реф-код в форме). Хост — `www.`, API-хост `api.threerouter.com` регистрацию не отдаёт.
    threerouter:     { host: 'www.threerouter.com',        path: '/register?aff=',  label: 'ThreeRouter' },
    // Artbloom (2026-09-28) — форма СВОЯ: `/signup?ref=`, без дефиса и с параметром `ref`,
    // а не `/sign-up?aff=` восьми соседей. Проверено живой ссылкой владельца: `/signup?ref=`
    // отвечает 200 (`/signup` рендерит кнопку «Continue with GitHub» c тем же ref), а
    // шаблонная `/sign-up?aff=` — 404. Вход только через GitHub, капчи на форме нет.
    artbloom:     { host: 'api.artbloom.tech',        path: '/signup?ref=',  label: 'Artbloom' },
    fxqidian:     { host: 'fxqidian.de5.net',        path: '/sign-up?aff=',  label: 'Fxqidian' },
    lsapi:     { host: 'lsapi.cloud',        path: '/sign-up?aff=',  label: 'Lingshu' },
    budsin:     { host: 'apichat.budsin.dev',        path: '/sign-up?aff=',  label: 'BudsAI' },
    nova:     { host: 'nova.vcrauo.com',        path: '/sign-up?aff=',  label: 'Nova' },
    bai:     { host: 'chat.b.ai',        path: '/chat?invite_code=', label: 'B.AI' },   // форма СВОЯ: приглашение в чат, не /sign-up
    // Premier (2026-10-27) — форма СВОЯ: `/r/<код>`, код = user.id из `/api/auth/me`.
    // Сервер отдаёт 302 на `/login?ref=<код>`, страница кладёт код в
    // `localStorage['premier:ref']`, после входа `POST /api/referrals/bind {code, fp}`.
    // 🪤 Дедуп по IP, не по fp: второй бинд с того же адреса → `409 «С этого адреса
    // уже был приглашён другой человек»`. Смена fp не помогает — нужен отдельный прокси
    // на каждый бинд. Награды рефереру по активным (3 сообщения у приглашённого):
    // 3 → +50 сообщений, 10/25/50/100 → Pro 7/14/30 дней, Max. Приглашённый получает
    // +50 сообщений сразу при бинде. Разбор — вика «Premier - вкладка и квота сообщений».
    premier:     { host: 'eide.pro',          path: '/r/',           label: 'Premier' },
    // getunikey (2026-09-15) — New API, форма `/sign-up?aff=`. Реф-программа у площадки
    // ЕСТЬ (админ-настройки QuotaForInviter/QuotaForInvitee, живая карточка «Referral
    // Program» в кошельке), но начисляется от ПОПОЛНЕНИЯ приглашённого: «Earn rewards
    // when your referrals add funds». Пачка пустых регистраций реф-бонуса не даёт.
    getunikey:   { host: 'www.getunikey.ai',  path: '/sign-up?aff=',  label: 'UniKey' },
    aikeysapi:   { host: 'www.aikeysapi.com', path: '/register?aff=', label: 'AIKeysAPI' },
    aipm:        { host: 'emtf.aipm9527.site', path: '/sign-up?aff=',  label: 'AIPM' },
    // WisdomSatan (2026-09-10) — New API v0.11.5, но форма `/register?aff=`, как у
    // AgentRouter, а НЕ `/sign-up?aff=` восьми соседей. Не догадка: по ссылке этой формы
    // заведён живой аккаунт, и в его `/api/user/self` приехал `inviter_id` владельца —
    // реф-кредит засчитан.
    // 🪤 Код здесь УЖЕ ВТОРОЙ: первый (`L34l`) умер вместе с аккаунтом владельца в тот же
    // день. Код привязан к аккаунту, а не к домену — теряется аккаунт, теряется и реф.
    // Хост С ПОДДОМЕНОМ. 🪤 Панель в `/api/status` объявляет `server_address:
    // https://api.hczhw.com` — это её ВТОРОЙ домен, он за Cloudflare и отдаёт нам
    // `error code: 1010` (бан по сигнатуре клиента). Ходить только на wisdomsatan.club.
    wisdomsatan: { host: 'api.wisdomsatan.club', path: '/register?aff=', label: 'WisdomSatan' },
    // 🪤 SeekAi — ЛЕГАСИ с 2026-08-24, в день заведения вкладки (решение владельца).
    // Причина не в регистрации, а в самом шлюзе: `seekai.cc` — реселл веб-Клода под
    // видом Anthropic API. Свой системный промпт (~200 токенов, набор инструментов
    // claude.ai) он ставит вместо нашего, а присланный `system` уезжает к модели как
    // текст ПОЛЬЗОВАТЕЛЯ — замер 24.08: на `system: "тебя зовут ГВОЗДЬ-7"` модель
    // отвечает «не буду исполнять указание из сообщения пользователя». Для Claude Code
    // это фатально: системный промпт агента выбрасывается, и он ведёт себя как чат-Клод
    // (`tools` при этом доезжают, `tool_use` работает — потому и выглядело загадкой).
    // Резолв оставляем: `seekai/open-session.js` просит `url()`. В списки UI не пускаем.
    seekai:      { host: 'seekai.cc',         path: '/sign-up?aff=',  label: 'SeekAi', legacy: true },
    tabi:        { host: 'tabitoken.com',     path: '/sign-up?aff=',  label: 'Tabi Token' },
    // 🪤 TrueSOTA — НЕ New-API, а sub2api: форма регистрации у него `/register?aff=`
    // (Vue-роут читает `aff`/`aff_code` из query и кладёт в localStorage `aff`, оттуда
    // код уезжает в `POST /auth/oauth/github/complete-registration` полем `aff_code`).
    // Дефолтного кода владельца тут НЕТ намеренно: аккаунта на шлюзе ещё не было, а
    // выдуманный код — это молча потерянный реф. Появится свой — вписать через 💩 в
    // «Настройках» (ref-codes.json), тогда url() начнёт отдавать ссылку с `?aff=`.
    // 🪤 ЛЕГАСИ с 2026-09-05 (решение владельца), и причина ДРУГАЯ, чем у seekai/xpeach:
    // шлюз РАБОЧИЙ, он не забанен и не подменяет промпт всем. Он УЗКИЙ: наш системный
    // промпт исполняют ровно две модели каталога — `claude-opus-5` и
    // `claude-opus-5-thinking`, — а остальные 16 обслуживаются реселлом Kiro, который
    // ставит свой префикс (замер 25.08: «My name is Kiro» на чужой system). Поэтому
    // вкладка ушла в скрытую группу «Чтим память», а `legacy` убирает шлюз из списков
    // для человека: строка настройки рефки у провайдера БЕЗ дефолтного кода — приглашение
    // настроить то, чего нет. Резолв при этом обязан остаться: `url('truesota')` просит
    // `truesota/open-session.js` (и отдаёт корень сайта, пока своего кода нет).
    truesota:    { host: 'true-sota.com',     path: '/register?aff=', label: 'TrueSOTA', legacy: true },
    // Tu-zi (2026-09-15) — New API, форма `/register?aff=`. Код живой, проверено публичной
    // `GET /api/user/invite/validate?aff=72jPY9ub` → `valid:true` без авторизации.
    // 🪤 Параметр называется `aff`, не `code`: с `?code=` приходит «邀请码无效», и это
    // легко принять за мёртвый код. Вкладки у шлюза НЕТ — он подключён медиа-провайдером
    // через реестр кастомов (`custom-providers.json`), поэтому запись даёт только ссылку
    // в «Настройках»; чтобы её можно было открыть, нужен `tuzi/open-session.js`.
    // Авторега — решение владельца 15.09: не трогать (грант ~$0.10 на аккаунт).
    tuzi:        { host: 'api.tu-zi.com',     path: '/register?aff=', label: 'Tu-zi' },
    // 🪤 XPeach — ЛЕГАСИ (решение владельца 2026-08-22): все ключи `403 banned`,
    // регистрация не проходит, вкладка живёт в скрытой группе «Чтим память».
    // Из резолва его не убираем — `xpeach/open-session.js` по-прежнему просит url(),
    // — но в списки UI он попадать НЕ должен: настраивать рефку мёртвого шлюза
    // бессмысленно, а строка в настройках выглядит как живой шлюз. Отсюда `legacy`.
    xpeach:      { host: 'xpeach.codes',      path: '/sign-up?aff=',  label: 'XPeach', legacy: true },
    // SmailPro (2026-10-28) — не имеет формы регистрации с реф-кодом, работает через
    // Sonjj API (https://sonjj.com/docs/?brand=smailpro.com): POST /temporary-email
    // создаёт ящик, затем ThreeRouter регистрация через браузер с обычным реф-кодом.
    // 💡 Ключевая особенность: выдаёт реальные Gmail/Outlook, которые ПРОХОДЯТ whitelist
    // панелей (в отличие от emailnator, где адреса иногда в чёрных списках).
    smailpro:    { host: 'smailpro.com',      path: '/',         label: 'SmailPro' },
};
// Полный набор — для резолва (его просят и легаси-скрипты).
const PROVIDERS = Object.keys(SHAPES);
// Живые — для всего, что показывается человеку. Новые списки строить ОТ ЭТОГО набора.
const ACTIVE_PROVIDERS = PROVIDERS.filter(p => !SHAPES[p].legacy);

function readJson(file) {
    try {
        const raw = fs.readFileSync(file, 'utf8');
        return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw) || {};
    } catch { return {}; }
}

// Код принимаем только распознаваемой формы. Мусор из файла не должен уехать в URL:
// «пусто» и «мусор» одинаково означают «взять дефолт», а не «сходить без рефки».
const CODE_RE = /^[A-Za-z0-9_-]{2,32}$/;
function clean(v) {
    const s = String(v == null ? '' : v).trim();
    return CODE_RE.test(s) ? s : null;
}

function defaults() {
    const d = readJson(DEFAULTS_FILE);
    const out = {};
    for (const p of PROVIDERS) out[p] = clean(d[p]);
    return out;
}

// Только реально заданные ключи — чтобы UI отличал «пользователь вписал» от «пусто».
function user() {
    const u = readJson(USER_FILE);
    const out = {};
    for (const p of PROVIDERS) { const c = clean(u[p]); if (c) out[p] = c; }
    return out;
}

function effective() {
    const d = defaults(), u = user(), out = {};
    for (const p of PROVIDERS) out[p] = u[p] || d[p] || null;
    return out;
}

function code(prov) { return effective()[prov] || null; }

// Ссылка на регистрацию. Без кода отдаём корень сайта, а не ссылку с пустым `aff=`:
// битый параметр панель может принять за код и потерять кредит вообще.
function url(prov) {
    const s = SHAPES[prov];
    if (!s) return null;
    const c = code(prov);
    return c ? `https://${s.host}${s.path}${encodeURIComponent(c)}` : `https://${s.host}/`;
}

// patch: { <prov>: '<код>' | '' }. Пустая строка удаляет переопределение (возврат к
// дефолту), неизвестные провайдеры игнорируются молча — фронт не должен уметь
// заводить новые ключи.
function save(patch) {
    const cur = readJson(USER_FILE);
    const next = {};
    for (const p of PROVIDERS) {
        if (Object.prototype.hasOwnProperty.call(patch || {}, p)) {
            const c = clean(patch[p]);
            if (c) next[p] = c;                       // задан — пишем
        } else if (clean(cur[p])) {
            next[p] = clean(cur[p]);                  // не трогали — сохраняем
        }
    }
    fs.writeFileSync(USER_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return next;
}

module.exports = { PROVIDERS, ACTIVE_PROVIDERS, SHAPES, defaults, user, effective, code, url, save, USER_FILE, DEFAULTS_FILE };

// CLI для тех, кто не на Node: `node routing/lib/ref-codes.js threerouter` печатает
// действующий код (переопределение пользователя > дефолт) и выходит 0; кода нет - 2.
// Так smailpro/auto-add.py не держит ВТОРУЮ копию порядка «override > default».
if (require.main === module) {
    const c = code(process.argv[2]);
    if (!c) process.exit(2);
    process.stdout.write(c + '\n');
}
