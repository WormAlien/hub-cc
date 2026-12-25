// routing/lib/newapi-account.js
//
// Точный баланс аккаунта New-API: agentrouter.org, gorouter.app, tabitoken.com,
// xpeach.codes, api.justwoker.icu.
//
// Зачем: по API-ключу сервис отдаёт только потраченное (/dashboard/billing/usage,
// причём это расход ТОКЕНА, а не аккаунта). Остаток приходилось угадывать от
// «гранта», и цифра в дашборде разъезжалась вплоть до минусов. Аккаунтный
// эндпоинт /api/user/self отдаёт остаток точно:
//
//   GET /api/user/self → { quota, used_quota }   в единицах квоты
//   USD = quota / quota_per_unit                 (quota_per_unit = 500000, из /api/status)
//
// Авторизация там аккаунтная, не ключевая, и различается по версиям New-API:
//
//   classic (agentrouter.org, gorouter.app rc.21)
//     Cookie: session=…  +  заголовок New-Api-User: <id>
//     id лежит В САМОЙ куке: gorilla/sessions её подписывает, но не шифрует
//     (см. sessionUserId).
//
//   jwt (tabitoken.com rc.23, xpeach.codes, api.justwoker.icu)
//     POST /api/user/auth/refresh с Cookie: new_api_refresh=… → { access_token }
//     дальше Authorization: Bearer <access_token>
//     У xpeach.codes ответ refresh сразу несёт user{quota,used_quota} — отдельный
//     /api/user/self не нужен (та же ветка, что tabitoken).
//
// Куки берём НАПРЯМУЮ из персистентных Chromium-профилей (<provider>/profiles/<label>),
// без запуска браузера: схема шифрования у них v10 (не app-bound v20), ключ лежит
// в Local State под DPAPI. Прецедент «куки → API вместо скрейпа Playwright» —
// internal/freemodel-manager.js:fmApiQuota. Форма клиента — как helpcoder/lib/helpcoder-api.js
// (helpcoder.cc это тоже New-API, и там уже ровно этот набор функций).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// ─────────────────────── прокси: строго опционально ───────────────────────
//
// До 2026-09-10 все запросы баланса шли напрямую, и это упёрлось в край: седьмой подряд
// автоподарок получил от ПУБЛИЧНОГО `GET /api/status` пустое тело. Режет не авторизация,
// а исходящий IP — все 20+ аккаунтов стучатся к agentrouter.org с одного домашнего
// адреса. Паузами (HOST_GAP_OVERRIDE, 2.5 с на хост) это не лечится, лечится разными IP.
// Разбор, формат списка и контракт ответов — в шапке ./proxy-pool.js.
//
// 🪤 Пул не настроен → PROXY отдаёт proxy:null, и весь путь ниже идёт тем же самым
// `fetch`, что и раньше. Это главное требование правки: включение прокси не должно
// менять поведение тех, кто его не включал.
let PROXY = null;
let PROXY_LOAD_ERROR = null;
try { PROXY = require('./proxy-pool.js'); }
catch (e) { PROXY_LOAD_ERROR = (e && (e.message || String(e))) || 'не загружается'; }

// 🔴 Модуль не загрузился, а конфиг пула на диске ЕСТЬ — значит прокси включали, и тихий
// уход на домашний IP был бы ровно тем провалом, ради которого модуль и написан. Такую
// пару называем вслух и запрос не делаем. Нет конфига — нет и претензий: идём как раньше.
function proxyModuleBroken() {
    if (!PROXY_LOAD_ERROR) return null;
    try { if (!fs.existsSync(path.join(__dirname, '..', 'proxy-pool.json'))) return null; }
    catch { return null; }
    return `модуль пула прокси не загрузился (${PROXY_LOAD_ERROR}), а routing/proxy-pool.json на месте`;
}

// Прокси для аккаунта. Ответ читать строго по контракту proxy-pool.forAccount():
//   { ok:true,  proxy:null } — идти напрямую, как раньше;
//   { ok:true,  proxy:{…}  } — идти через него;
//   { ok:false, error }      — назначен и мёртв → НЕ ходить вообще, ни через что.
//
// 🪤 accountId — это `id` записи пула (`ar_1786714708319_0`). Не передали — ключ липкости
// соберётся из имени профиля (оно и так производное от id), иначе из хоста. Отсутствие
// поля у вызывающего НЕ должно превращаться в поход с домашнего IP.
async function accountProxy({ host, profileDir = null, accountId = null, force = false, usePreflight = true } = {}) {
    const broken = proxyModuleBroken();
    if (broken) return { ok: false, error: broken };
    if (!PROXY) return { ok: true, proxy: null };
    try {
        return await PROXY.forAccount(PROXY.stickyKey({ accountId, profileDir, host }), { host, force, usePreflight });
    } catch (e) {
        // Исключение внутри пула тоже не повод течь домашним IP — но только если пул на
        // этом хосте включён. На выключенном это просто баг, и ронять из-за него баланс
        // всего флота нельзя.
        let on = false;
        try { on = PROXY.enabledForHost(host); } catch {}
        return on
            ? { ok: false, error: `пул прокси упал: ${(e && e.message) || e}` }
            : { ok: true, proxy: null };
    }
}

// better-sqlite3 — нативный модуль, и на свежей машине он может не собраться (нет
// prebuild под её версию Node, отвалился node-gyp, установка шла с --ignore-scripts).
// Раньше это выглядело как «в профиле нет куки»: точный баланс молча деградировал в
// прикидку, а причина не читалась ниоткуда — у пользователя на другой машине из всей
// диагностики был только текст уведомления. Теперь ошибку загрузки помним и называем.
//
// 🪤 С 12.x помнить по `require` НЕЛЬЗЯ: биндинг там грузится лениво, внутри конструктора
// (`node_modules/better-sqlite3/lib/database.js:48`), поэтому `require('better-sqlite3')`
// отвечает успехом и на модуле без собранной нативной части. Замер 21.09 в изолированной
// копии без бинарника: `require` - OK, падает только `new Database(':memory:')`
// («Could not locate the bindings file»). Диагностика ниже писалась 18.08 уже под эту
// версию и потому не срабатывала НИ РАЗУ: `SQLITE_ERROR` оставался null, отказ сборки молча
// уходил в прикидку баланса (`guessGrant`), а `cookieFailReason` вместо «модуль не собран»
// выдавал «войди в ЛК заново» или «ключ не расшифровался» - то есть уводил разбор туда, где
// дефекта нет. Поэтому нативную часть пробуем здесь же, один раз на процесс.
let SQLITE_ERROR = null;
let SQLITE_BINDING_OK = false;      // проба прошла: конструктор реально поднимается
function sqliteModule() {
    try {
        const Database = require('better-sqlite3');
        if (!Database) return null;
        if (!SQLITE_BINDING_OK) {
            new Database(':memory:').close();   // ленивый биндинг поднимается только здесь
            SQLITE_BINDING_OK = true;
        }
        SQLITE_ERROR = null;        // успех обнуляет отставший диагноз
        return Database;
    } catch (e) {
        SQLITE_ERROR = (e && (e.message || String(e))) || 'не загружается';
        SQLITE_BINDING_OK = false;
        return null;
    }
}

// Готовность бэкенда куки — для громкой строки в логе прокси при старте.
function cookieBackendReady() {
    return sqliteModule() ? { ok: true } : { ok: false, error: String(SQLITE_ERROR).split('\n')[0].slice(0, 120) };
}

// Где у профиля БД куки. Путь менялся: до Chromium 96 это Default/Cookies, потом
// Default/Network/Cookies. Проверяем оба и отдаём существующий — иначе на сборке с
// другим layout'ом мы молча решаем «куки нет» и роняем точный баланс в прикидку.
// Возвращает null, если нет ни одного.
const COOKIE_DB_RELS = [
    ['Default', 'Network', 'Cookies'],
    ['Default', 'Cookies'],
];
function cookieDbPath(profileDir) {
    for (const rel of COOKIE_DB_RELS) {
        const p = path.join(profileDir, ...rel);
        try { if (fs.existsSync(p)) return p; } catch {}
    }
    return null;
}

// Заперта ли БД куки прямо сейчас. Chromium с открытым окном держит
// `Default/Network/Cookies` исключительно: на Windows и `copyFileSync`, и обычный
// `openSync(...,'r')` отвечают EBUSY (замерено 2026-08-24 на живом профиле JustWoker).
// Это НЕ «куки не сохранились» — они есть, просто читать их сейчас нечем.
function cookieDbLocked(profileDir) {
    const src = cookieDbPath(profileDir);
    if (!src) return false;
    try { fs.closeSync(fs.openSync(src, 'r')); return false; }
    catch (e) { return e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'); }
}

// Почему у профиля не нашлось куки — текст прямо в UI, без обращения к машине владельца.
// Дёшево: модуль в require-кеше, AES-ключ профиля кеширован на процесс.
function cookieFailReason(profileDir, host) {
    if (!sqliteModule()) {
        return `better-sqlite3 не собран → npm rebuild better-sqlite3 (${String(SQLITE_ERROR).split('\n')[0].slice(0, 70)})`;
    }
    try {
        if (!cookieDbPath(profileDir)) {
            return 'в профиле нет БД куки — открой ЛК (🌐) и войди в аккаунт';
        }
    } catch {}
    // 🪤 ЗАПЕРТУЮ БД проверяем ДО всего остального. Иначе получается совет, который
    // делает хуже: пока окно ЛК этого аккаунта открыто, читать куки нельзя, а текст
    // «сессия не сохранилась, войди в ЛК заново» отправляет владельца открыть ЛК ещё
    // раз — то есть держать замок дальше. Ровно в эту петлю упёрся аккаунт
    // `WA justwoker` 24.08: в кабинете $604.38, в дашборде вписанные вручную $0.26.
    if (cookieDbLocked(profileDir)) {
        return 'браузер этого аккаунта ОТКРЫТ — Chromium держит файл куки, прочитать их нельзя.'
            + ' Закрой окно ЛК, и точный баланс появится сам (перечёт после закрытия автоматический)';
    }
    // Отсутствие ключа — диагноз ТОЛЬКО если куки реально зашифрованы. У профилей от
    // `chrome-headless-shell` (авто-заведение) ключа нет по устройству, а значения лежат
    // открытым текстом — раньше здесь печаталось «ключ не расшифровался» и уводило
    // разбор в DPAPI, которого в этом пути нет вовсе.
    if (!profileAesKey(profileDir) && !profileCookiesArePlain(profileDir)) {
        return IS_MAC
            ? (MAC_KEY_ERROR
                ? `подбор ключа куки упал: ${String(MAC_KEY_ERROR).slice(0, 90)}`
                : 'ключ профиля не подобрался (mock keychain / Keychain «Chromium Safe Storage»)')
            : 'ключ профиля не расшифровался (Local State / DPAPI)';
    }
    return `в профиле нет куки для ${host} — сессия не сохранилась, войди в ЛК заново`;
}

// Лежат ли куки профиля открытым текстом: `encrypted_value` пустой, а `value` заполнена.
// Так пишет `chrome-headless-shell`, которым Playwright поднимает headless-режим.
function profileCookiesArePlain(profileDir) {
    try {
        const src = cookieDbPath(profileDir);
        if (!src) return false;
        const Database = sqliteModule();
        if (!Database) return false;
        const tmp = path.join(os.tmpdir(), `nacp_${process.pid}_${Math.random().toString(36).slice(2)}.db`);
        try {
            fs.copyFileSync(src, tmp);
            const db = new Database(tmp, { readonly: true });
            try {
                const r = db.prepare(
                    'SELECT COUNT(*) n FROM cookies WHERE (encrypted_value IS NULL OR length(encrypted_value) = 0) AND length(value) > 0'
                ).get();
                return !!(r && r.n > 0);
            } finally { db.close(); }
        } finally { try { fs.unlinkSync(tmp); } catch {} }
    } catch { return false; }
}

const QUOTA_PER_UNIT_DEFAULT = 500000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const TIMEOUT_MS = 15000;

// Схема авторизации по хосту. jwt — только у инстансов, где cookie `session`
// заменена на short-lived JWT + httpOnly refresh-куку.
const HOST_AUTH = {
    'agentrouter.org': 'classic',
    'gorouter.app': 'classic',
    'tabitoken.com': 'jwt',
    // xpeach.codes — та же ветка New-API, что tabitoken: кука new_api_refresh на
    // пути /api/user/auth, обмен на JWT. Проверено живым refresh 2026-08-18.
    'xpeach.codes': 'jwt',
    // api.justwoker.icu — ключ С ПОДДОМЕНОМ: панель и API там на одном хосте.
    // jwt, а не classic: `POST /api/user/auth/refresh` без кук отвечает 401
    // `{"code":"AUTH_UNAUTHORIZED",...}` — байт в байт как у xpeach (замер 22.08),
    // сборка свежая (`version: init-20260820-…`). Залогиненного аккаунта на момент
    // замера ещё не было, так что проверена ФОРМА маршрута, а не полный обмен.
    // 🪤 Промах в эту сторону дорог не деньгами, а тишиной: на classic-ветке код
    // ищет куку `session`, её у jwt-сборки нет, и точный баланс молча падает в
    // «угадать грант». Появится живой аккаунт — проверить, что цифра идёт из
    // /api/user/self, а не из guessGrant.
    'api.justwoker.icu': 'jwt',
    // kktoken.cc — схема НЕ ПРОВЕРЕНА живым входом (2026-08-31). Ставим jwt по поколению
    // панели: это New API `v1.0.0-rc.25`, а у этого поколения авторизация именно
    // короткоживущим JWT + httpOnly refresh-кука. Подтвердить формой маршрута, как у
    // justwoker, не удалось: `POST /api/user/auth/refresh` без кук отдаёт 403, а у
    // kktoken 403 неинформативен — там каждый четвёртый запрос возвращает пустой 403 от
    // Cloudflare, и отличить «нет кук» от «Cloudflare моргнул» по коду нельзя.
    // 🪤 Промах молчаливый: на classic-ветке код ищет куку `session`, у jwt-сборки её нет,
    // и точный баланс тихо падает в «угадать грант». Проверить ПЕРВЫМ живым логином:
    // цифра обязана прийти из /api/user/self, а не из guessGrant.
    'kktoken.cc': 'jwt',
    'api.duduplus.cv': 'jwt',
    'openpool.top': 'jwt',
    'hollow.kz.ci': 'jwt',
    'jarvisai.to': 'jwt',
    'api.deepseek.com': 'jwt',
    // 🪤 DeepSeek (14.12.2026) — ОФИЦИАЛЬНЫЙ API, не New API и не sub2api. Ручек
    // `/api/user/self` и `/v1/dashboard/billing/*` у него нет вовсе; баланс читает
    // `dsBalance` (`routing/lib/deepseek-balance.js`) из `GET /user/balance`, где
    // цифра точная и в юанях. Эта карта нужна только как маркер семейства: cookie-ветка
    // здесь мертва по построению, и `classic` был бы враньём. Панель — отдельный хост
    // `platform.deepseek.com`, куки которой к инференсу отношения не имеют.
    // OpenMo (14.12.2026) — движок sub2api, сессия в localStorage `auth_token` (Bearer),
    // кук панели нет вовсе. New-API-ручек (`/api/user/self`, billing/usage) у площадки
    // тоже нет: точный баланс читает `opmBalance` из `/v1/usage`, а `HOST_AUTH` остаётся
    // маркером семейства — эта ветка тут мёртвая по построению.
    'openmo.dev': 'jwt',
    'nousai.site': 'jwt',
    'api.inferway.ai': 'jwt',
    'malibu.tech': 'jwt',
    // talosapi.com — движок sub2api (как api.threerouter.com и rumeng), не New API.
    // Замер 03.12.2026: `/api/user/self`, `/api/status`, `/v1/dashboard/billing/*` →
    // `403 {"code":"unsupported_panel_endpoint"}`, `/v1/me` → `403 unsupported_business_endpoint`.
    // Панель живёт на `/api/v1/*` и держит сессию в localStorage (`auth_token`), а не в
    // куке — поэтому точный баланс берётся НЕ отсюда: он приходит ключом из `GET /v1/usage`
    // (см. `tqBalance` в transparent-proxy.js). `jwt` оставлен как маркер семейства
    // sub2api: cookie-ветка New API тут всё равно мертва, и `classic` был бы враньём.
    'talosapi.com': 'jwt',
    'uncensoredlabs.dev': 'jwt',
    // Xingchi: две строки — панель и API это разные хосты (см. NEWAPI_PROFILE_DIRS).
    // `jwt` — диалект New-API (cookie new_api_refresh), подтверждён на панели.
    'xingchiapi.com': 'jwt',
    'api.xingchiapi.com': 'jwt',
    'freegg.app': 'jwt',
    'api.apinex.bond': 'jwt',
    // myapi.buzz (KVOTUM, 2026-10-30) — НЕ New API вовсе: свой движок (FastAPI + SPA).
    // Инструмент вписал `jwt` копией от kktoken - для несуществующей панели. Панель
    // живёт JWT в localStorage (`localStorage.setItem('token', r.token)` бандла),
    // НЕ в куках, а `GET /api/me` с Bearer-токеном сессии отвечает 401 «Сессия
    // истекла» (замер: ключ API панелью не признаётся вообще). Новые API-ручки:
    // /api/me/keys (ключи+лимиты), /api/me/usage (расход), /api/public/config.
    // cookie-ветки тут не нужно: баланс вкладки пока РУЧНОЙ (✏️ set-balance),
    // 402-отказ инферсенса печатает точный остаток («на балансе -7,33 ₽»).
    'myapi.buzz': 'classic',
    'api.threerouter.com': 'jwt',
    'eide.pro': 'classic', // Custom site cookie; quota lives in premier-api, not New API billing.
    'api.vani.ai': 'jwt',
    'api-ru.dacall.ai': 'jwt',
    'cleanapis.com': 'jwt',
    // api.artbloom.tech — НЕ New API вовсе: свой шлюз (витрина `Artbloom`, кромка Caddy).
    // Замер 28.09: `GET /api/status`, `/api/user/self`, `POST /api/user/auth/refresh` — все
    // 404 `page not found` в стиле Go-кромки, JSON панели нет ни на одной ручке. Инструмент
    // вписал сюда `jwt` копией от kktoken: строка стояла между kktoken.cc и fxqidian.de5.net
    // без единого комментария, в отличие от всех двадцати соседей. Это был бы тихий промах
    // того же класса, что у lsapi.cloud ниже, — jwt-ветка ищет куку `new_api_refresh`,
    // которой панель не отдаёт, и точный баланс молча падал бы в «угадать грант».
    // Баланс у этой площадки приходит НЕ отсюда: он читается ключом со страницы `/usage`
    // (см. `abBalance`), поэтому cookie-ветка тут вообще не нужна.
    'api.artbloom.tech': 'classic',
    'fxqidian.de5.net': 'jwt',
    // lsapi.cloud — classic, замер 21.09 по ЖИВОМУ аккаунту (id 3520, регистрация авторегой).
    // Инструмент вписал сюда `jwt` копией от kktoken, и это был бы тихий промах: ветка jwt
    // ищет куку `new_api_refresh`, а панель её не отдаёт вовсе - в jar лежат только
    // `theme_scale` и `session`. Проверено прямым запросом: `GET /api/user/self` с этой кукой
    // и заголовком `New-Api-User: 3520` отвечает 200 и отдаёт quota. То есть цифра обязана
    // идти из /api/user/self, а не из guessGrant.
    'lsapi.cloud': 'classic',
    'apichat.budsin.dev': 'jwt',
    'nova.vcrauo.com': 'jwt',
    // odysseyapi.tech — НЕ New-API вовсе: свой шлюз на Next.js, вход через Clerk
    // (`clerk.odysseyapi.tech`), публичных /api/user/* нет — `GET /api/status` отдаёт
    // HTML страницы, а не JSON панели (замер 16.09). Поэтому classic: точного остатка
    // тут ждать неоткуда, у вкладки баланс РУЧНОЙ (✏️ set-balance) до браузерного чтения.
    'odysseyapi.tech': 'classic',
    // chat.b.ai — НЕ New-API панель: аккаунт живёт в отдельном приложении на Next.js,
    // вход только Google OAuth, публичных /api/user/* у него нет (проверено 15.09).
    // Стоит classic как безопасная сторона: баланс у вкладки РУЧНОЙ (✏️ set-balance),
    // пока не найдена ручка точного остатка. Промах сюда дешёвый — kindEff поднимет
    // classic до jwt по куке профиля, если панель окажется jwt-веткой.
    'chat.b.ai': 'classic',
    // emtf.aipm9527.site — classic: кука `session`, как у agentrouter и gorouter.
    // Проверено живой пробой 09.09: в профиле acct_ap_..._0 лежит cookie `session`,
    // `new_api_refresh` нет. Первоначально стояло `jwt` от клона kktoken-шаблона.
    'emtf.aipm9527.site': 'classic',
    // api.hcnsec.cn — ключ С ПОДДОМЕНОМ (панель и API на одном хосте). Схема НЕ
    // ПРОВЕРЕНА живым входом (2026-08-31): это ДОГАДКА по поколению сборки — в
    // `/api/status` есть `passkey_login`, а такой набор флагов встречается только у
    // свежих New API, где авторизация короткоживущим JWT + httpOnly refresh-кука.
    // Формой маршрута не подтверждали, аккаунта на момент правки не было.
    // Ошибка в эту сторону НЕ громкая: путь выбирается по содержимому профиля (есть кука
    // `new_api_refresh` → jwt, см. `kindEff` ниже), а таблица осталась подсказкой на
    // случай, когда профиля ещё нет. Проверить ПЕРВЫМ живым логином: цифра баланса
    // обязана прийти из /api/user/self, а не из guessGrant.
    'api.hcnsec.cn': 'jwt',
    // api.wisdomsatan.club — ЗАМЕРЕНО живым логином 2026-09-10, не догадка по сборке.
    // `POST /api/user/login` завёл ровно одну куку: `session` на домене
    // api.wisdomsatan.club. Куки `new_api_refresh` нет ⇒ classic.
    // 🪤 По поколению сборки напрашивался бы `jwt`: это New API v0.11.5, и у неё в
    // `/api/status` есть `passkey_login` — тот самый флаг, по которому выше угадали
    // `jwt` для hcnsec. Здесь догадка была бы НЕВЕРНА. JWT-переписка (кука
    // `new_api_refresh`, `POST /api/user/auth/refresh`) в релизных тегах New API
    // отсутствует вовсе — она есть только в неотпущенном `main`; проверено по
    // исходникам v0.11.5…v0.13.1, все на gorilla-сессии + заголовке `New-Api-User`.
    // Отсюда же второе: любой запрос в панель обязан нести `New-Api-User: <id>`,
    // иначе 401 «не предоставлен New-Api-User» — на classic-ветке это уже учтено.
    'api.wisdomsatan.club': 'classic',
    'www.aikeysapi.com': 'classic',
    // www.getunikey.ai — classic: ДОГАДКА по косвенным признакам (2026-09-15), живого
    // входа не было — на регистрации и на входе стоит Turnstile, автоматически не
    // залогиниться. Признаки за classic: во фронтовом бандле нет ни `new_api_refresh`,
    // ни `/api/user/auth/refresh` (у jwt-ветки они есть), а ближайший родственник по
    // пути входа (www.aikeysapi.com, тот же `POST /api/user/login`) стоит classic.
    // 🪤 Промах здесь дешёвый ровно в одну сторону: `kindEff` выбирает по содержимому
    // профиля и умеет поднять classic→jwt, когда найдёт куку `new_api_refresh`, а
    // обратно не опускает. Поэтому `jwt` авансом тут был бы дороже, чем classic.
    // Проверить ПЕРВЫМ живым логином: цифра баланса обязана прийти из /api/user/self,
    // а не из guessGrant.
    'www.getunikey.ai': 'classic',
};

function authKind(host) {
    return HOST_AUTH[host] || 'classic';
}

// ───────────────────── свой cookie-jar поверх профиля ─────────────────────
//
// Зачем он нужен: на jwt-инстансах refresh-кука ОДНОРАЗОВАЯ — сервер отдаёт новое
// значение в set-cookie при каждом обмене. Кука в профиле Chromium после первого же
// нашего запроса становится недействительной, а в живую БД профиля (браузер открыт)
// писать нельзя. Поэтому держим свой оверлей: значения из jar приоритетнее профильных,
// а после каждого ответа мержим set-cookie обратно.
// Сюда же кешируем access-токен, чтобы не жечь refresh на каждый чек.
//
// Но jar сам по себе создавал вторую беду: браузерный профиль оставался со старым
// значением, и при ручном открытии ЛК Chromium шёл refresh'ем по уже погашенной куке →
// 401 → разлогин. Поэтому есть writeProfileCookies/syncJarToProfile: когда браузер этого
// профиля закрыт, ротированное значение уезжает в профиль, и jar с профилем сходятся.

const JAR_FILE = path.join(__dirname, '..', 'newapi-jar.json');

function loadJar() {
    try {
        const raw = fs.readFileSync(JAR_FILE, 'utf8');
        const j = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
        return (j && typeof j === 'object') ? j : {};
    } catch { return {}; }
}

function saveJar(jar) {
    try { fs.writeFileSync(JAR_FILE, JSON.stringify(jar, null, 2) + '\n', 'utf8'); } catch {}
}

function jarKey(host, profileDir) {
    return `${host}|${profileDir ? path.basename(profileDir) : '-'}`;
}

function extractSetCookie(res) {
    try { if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie(); } catch {}
    const h = res.headers.get('set-cookie');
    return h ? [h] : [];
}

// Мерж set-cookie в jar. Сброс (max-age=0 / дата в прошлом) удаляет запись,
// иначе бы мы вечно таскали протухшее значение поверх живого профильного.
function mergeSetCookie(jar, key, setCookieList) {
    if (!setCookieList || !setCookieList.length) return false;
    const entry = jar[key] || (jar[key] = { cookies: {} });
    if (!entry.cookies) entry.cookies = {};
    let changed = false;
    for (const sc of setCookieList) {
        const m = /^([^=;]+)=([^;]*)/.exec(sc);
        if (!m) continue;
        const name = m[1].trim(), value = m[2];
        const cleared = /max-age\s*=\s*0/i.test(sc) || /expires\s*=\s*thu,\s*01\s*jan\s*1970/i.test(sc) || value === '';
        if (cleared) { if (name in entry.cookies) { delete entry.cookies[name]; changed = true; } continue; }
        if (entry.cookies[name] !== value) { entry.cookies[name] = value; changed = true; }
    }
    // cookiesAt — время именно КУКОВОЙ ротации. Отдельно от updatedAt, потому что тот
    // бампается ещё и при кеше access-токена, а нам нужно честно сравнивать давность
    // с last_update_utc из профиля (см. effectiveCookieHeader / syncJarToProfile).
    if (changed) { entry.updatedAt = new Date().toISOString(); entry.cookiesAt = entry.updatedAt; }
    return changed;
}

// Куки, снятые в ЖИВОМ браузере, — в jar. Зачем отдельная дверь: у Aliyun WAF (шлюзы
// agentrouter/tabi за ним) проверка построена на JS-челлендже. Браузер его решает сам и
// получает куку-пруф (`acw_sc__v2`, `cdn_sec_tc`), а наш node-клиент JS не исполняет и на
// `/api/user/self` получает HTML-заглушку — тот самый «WAF-заглушка (слишком часто)».
// Пруф-кука СЕССИОННАЯ: в SQLite профиля она не попадает вообще, поэтому чтение профиля
// её не видит и бэкенд остаётся без пруфа навсегда. Замер 25.08 на `lustrouscult`: в
// профиле только `acw_tc` и `session`, и одиночный запрос через минуты после прогона всё
// равно получил заглушку — значит дело не в частоте, а в отсутствии пруфа.
//
// Поэтому браузерные сценарии перед закрытием окна отдают сюда ВСЁ, что есть у контекста.
// → сколько имён записано.
function putJarCookies(host, profileDir, cookies) {
    const list = Object.entries(cookies || {}).filter(([k, v]) => k && typeof v === 'string' && v);
    if (!list.length) return 0;
    const jar = loadJar();
    const key = jarKey(host, profileDir);
    const entry = jar[key] || (jar[key] = { cookies: {} });
    if (!entry.cookies) entry.cookies = {};
    let changed = 0;
    for (const [name, value] of list) {
        if (entry.cookies[name] !== value) { entry.cookies[name] = value; changed++; }
    }
    if (changed) {
        entry.updatedAt = new Date().toISOString();
        entry.cookiesAt = entry.updatedAt;
        entry.fromBrowserAt = entry.updatedAt;
        saveJar(jar);
    }
    return changed;
}

// Когда jar последний раз получал куку от сервера (мс epoch).
function jarCookiesAt(entry) {
    if (!entry) return 0;
    const t = Date.parse(entry.cookiesAt || entry.updatedAt || '');
    return isFinite(t) ? t : 0;
}

// Итоговый Cookie-заголовок: профиль как база, jar сверху — но с оглядкой на давность.
// Ротация двусторонняя: куку обновляем и мы (через refresh), и сам браузер, когда
// ты сидишь в ЛК. Если слепо класть jar поверх профиля, то после ручного входа в ЛК
// мы бы ходили нашим УЖЕ ПОГАШЕННЫМ значением и снова всё ломали. Поэтому сравниваем
// last_update_utc куки в профиле с updatedAt записи jar: чья ротация свежее, той и верим.
function effectiveCookieHeader(host, profileDir, jar) {
    const base = new Map();   // name → { value, at }
    if (profileDir) {
        for (const c of readProfileCookies(profileDir)) {
            if (c.host === host || c.host.endsWith('.' + host)) {
                base.set(c.name, { value: c.value, at: c.lastUpdate || 0 });
            }
        }
    }
    const entry = jar[jarKey(host, profileDir)];
    const jarAt = jarCookiesAt(entry);
    if (entry && entry.cookies) {
        for (const [k, v] of Object.entries(entry.cookies)) {
            const prof = base.get(k);
            if (prof && prof.at && jarAt && prof.at > jarAt) continue;   // браузер новее — не мешаем
            base.set(k, { value: v, at: jarAt });
        }
    }
    return [...base.entries()].map(([k, v]) => `${k}=${v.value}`).join('; ');
}

// access_expires_at приходит по-разному (сек / мс / ISO) — нормализуем в мс.
function toMillis(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
    const t = Date.parse(v);
    return isFinite(t) ? t : 0;
}

// ─────────────────────────── куки из профиля Chromium ───────────────────────────

// Ключ AES-256 профиля: Local State → os_crypt.encrypted_key (base64, префикс
// 'DPAPI') → DPAPI-раскрытие. Нативного модуля не нужно — зовём PowerShell.
// Вызов дорогой (~300мс), поэтому кешируем на процесс: ключ профиля не меняется.
const AES_KEY_CACHE = new Map();   // profileDir → Buffer | null

// DPAPI-блоб ключа профиля из Local State. null — профиля/ключа нет.
function readAesBlob(profileDir) {
    try {
        const raw = fs.readFileSync(path.join(profileDir, 'Local State'), 'utf8');
        const ls = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
        const enc = ls.os_crypt && ls.os_crypt.encrypted_key;
        return enc ? Buffer.from(enc, 'base64').slice(5) : null;   // снять префикс 'DPAPI'
    } catch { return null; }
}

function aesKeyFromBase64(out) {
    const buf = Buffer.from(String(out || '').trim(), 'base64');
    return buf.length === 32 ? buf : null;
}

// Расшифровать ключи СРАЗУ У МНОГИХ профилей одним процессом PowerShell.
//
// Зачем: profileAesKey поднимает по процессу на профиль, ~650 мс каждый. Пока это был
// один-два профиля на чек баланса, никто не замечал; скан всех папок ради индекса
// GitHub-сессий (lib/github-session.js) упёрся в 41 профиль = 27 СЕКУНД молчания в
// модалке. Один запуск на всех — около секунды.
//
// Блобы передаём файлом, а не аргументом: 41 блоб это уже ~16 КБ командной строки, а её
// лимит в Windows 32767 символов — на сотне профилей команда просто не собралась бы.
//
// Путь к файлу вклеиваем В САМУ КОМАНДУ, и это не лень:
//   • `-args <path>` НЕ РАБОТАЕТ с `-Command` (только с `-File`) — powershell ругается
//     «-args не распознано», $args[0] пуст, ReadAllLines('') падает. Батч при этом молча
//     откатывался на процесс-на-профиль: 48 профилей = 30 секунд вместо 0.7.
//   • `env: {...process.env, NAC_BLOBS}` работает, но переписывать окружение дочернему
//     процессу на элевированном дашборде оказалось себе дороже.
// Кавычки в пути удваиваем — в PowerShell внутри '...' это escape для одинарной.
// Строк на выходе ровно столько же, сколько на входе: пустая = не расшифровалось.
//
// ВНИМАНИЕ: вызов СИНХРОННЫЙ и блокирует событийный цикл. Из обработчика HTTP-запроса его
// звать нельзя — дашборд перестанет отвечать на всё. Единственное штатное место —
// routing/gh-index-build.js, отдельный процесс.
function warmAesKeys(profileDirs) {
    // На macOS батчить нечего: пароль один на систему (Keychain), дорогого
    // процесса-на-профиль нет — есть только проба кандидата по БД профиля.
    if (IS_MAC) {
        let warmed = 0, failed = 0;
        for (const dir of profileDirs || []) {
            if (AES_KEY_CACHE.has(dir)) continue;
            if (profileAesKey(dir)) warmed++; else failed++;
        }
        return { warmed, failed };
    }
    const pending = [];
    for (const dir of profileDirs || []) {
        if (AES_KEY_CACHE.has(dir)) continue;
        const blob = readAesBlob(dir);
        if (!blob) { AES_KEY_CACHE.set(dir, null); continue; }
        pending.push({ dir, blob });
    }
    if (!pending.length) return { warmed: 0, failed: 0 };

    const listFile = path.join(os.tmpdir(), `nac_keys_${process.pid}_${pending.length}.txt`);
    try {
        fs.writeFileSync(listFile, pending.map(p => p.blob.toString('base64')).join('\n'), 'utf8');
        const psPath = listFile.replace(/'/g, "''");
        const ps = 'Add-Type -AssemblyName System.Security;'
            + `foreach($l in [IO.File]::ReadAllLines('${psPath}')){`
            + 'if(-not $l){ \'\'; continue }'
            + 'try{ [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect('
            + '[Convert]::FromBase64String($l),$null,\'CurrentUser\')) }catch{ \'\' } }';
        const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
            encoding: 'utf8', timeout: 60000, windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],   // stdin закрыт: PowerShell не должен его ждать
        }).split(/\r?\n/);
        let warmed = 0, failed = 0;
        pending.forEach((p, i) => {
            const key = aesKeyFromBase64(out[i]);
            AES_KEY_CACHE.set(p.dir, key);
            if (key) warmed++; else failed++;
        });
        return { warmed, failed };
    } catch (e) {
        // Батч не задался — НЕ кешируем null, пусть profileAesKey добьёт по одному.
        return { warmed: 0, failed: pending.length, error: e.message };
    } finally {
        try { fs.unlinkSync(listFile); } catch {}
    }
}

// ───────────────────── macOS: другой ключ и другой шифр ─────────────────────
//
// На Windows ключ лежит в Local State под DPAPI, а значение — AES-256-GCM.
// На macOS всё иначе, поэтому Windows-ветка там не деградирует, а просто не
// работает: profileAesKey возвращал null → readProfileCookies отдавал [] →
// accountSelf не авторизовался → точный баланс молча превращался в «~ прикидку»
// (замер на чистом MacBook 2026-08-20: 6 профилей, ключ не расшифровался ни в одном).
//
// Схема macOS (OSCrypt):
//   пароль — Keychain, generic-password сервиса «Chromium Safe Storage»
//            (у Chrome — «Chrome Safe Storage»). Playwright, запущенный с
//            --use-mock-keychain, вместо Keychain берёт константу 'peanuts',
//            поэтому кандидатов несколько и рабочий выбирается по факту.
//   ключ   — PBKDF2-SHA1(пароль, 'saltysalt', 1003 итераций, 16 байт).
//   значение — 'v10' + AES-128-CBC, IV = 16 пробелов, PKCS#7. Нонса нет,
//            тега нет: короче GCM-формата, поэтому длину проверяем отдельно.
const IS_MAC = process.platform === 'darwin';
const MAC_SALT = 'saltysalt';
const MAC_ITER = 1003;
const MAC_IV = Buffer.alloc(16, 0x20);   // ровно 16 пробелов
let MAC_KEY_ERROR = null;                // последняя внутренняя ошибка подбора ключа

// Плейнтекст у Chromium 130+ префиксован 32 байтами SHA-256(host_key) — тем же,
// что и на Windows (это уровень OSCrypt, не платформы). Срезаем по той же
// эвристике «начало не похоже на текст».
function macStripPrefix(out) {
    if (out.length > 32 && /[\x00-\x08\x0e-\x1f]/.test(out.toString('latin1').slice(0, 32))) return out.slice(32);
    return out;
}

function macDecryptCookie(enc, key) {
    try {
        if (!Buffer.isBuffer(enc) || enc.length < 3 + 16) return null;
        const tag = enc.slice(0, 3).toString('latin1');
        if (tag !== 'v10' && tag !== 'v11') return null;
        const cipherKey = Buffer.isBuffer(key) ? (tag === 'v10' ? key : null) : key && key[tag];
        if (!cipherKey) return null;
        const d = crypto.createDecipheriv('aes-128-cbc', cipherKey, MAC_IV);
        d.setAutoPadding(false);            // padding снимаем сами: Chromium иногда пишет свой
        let out = Buffer.concat([d.update(enc.slice(3)), d.final()]);
        const pad = out[out.length - 1];
        if (pad >= 1 && pad <= 16 && pad <= out.length) out = out.slice(0, out.length - pad);
        out = macStripPrefix(out);
        const s = out.toString('utf8');
        // Куки — печатный ASCII. Проверка отсеивает «расшифровку» неверным ключом:
        // CBC без тега аутентичности молча отдаёт мусор вместо ошибки.
        return /^[\x20-\x7e]*$/.test(s) && s.length ? s : null;
    } catch { return null; }
}

function macEncryptCookie(value, key, hostKey, tag = 'v10') {
    const cipherKey = Buffer.isBuffer(key) ? key : key[tag];
    const c = crypto.createCipheriv('aes-128-cbc', cipherKey, MAC_IV);
    const prefix = crypto.createHash('sha256').update(String(hostKey)).digest();
    const body = Buffer.concat([c.update(Buffer.concat([prefix, Buffer.from(String(value), 'utf8')])), c.final()]);
    return Buffer.concat([Buffer.from(tag, 'latin1'), body]);
}

function macKeyFromPassword(pw) {
    // Chrome's custom user-data directories now use v11 with the pepper salt.
    // Keep both derivations: one profile can contain old v10 and new v11 rows.
    return {
        v10: crypto.pbkdf2Sync(String(pw), MAC_SALT, MAC_ITER, 16, 'sha1'),
        v11: crypto.pbkdf2Sync(String(pw), 'pepper', MAC_ITER, 16, 'sha1'),
    };
}

// Кандидаты ключей в порядке ДЕШЕВИЗНЫ, а не вероятности.
//
// `security find-generic-password` на каждый процесс поднимает системный диалог
// «введите пароль» — на живом маке это восемь окон за один прогон (пробник +
// дашборд + keepalive'ы, у каждого свой процесс и свой кеш). Поэтому сперва
// пробуем то, что не стоит ничего, и к Keychain лезем только если не подошло.
//
// Рабочий вариант (замер на живом маке 2026-08-20, Chrome for Testing 148, Intel:
// 11/11 куки в 6 профилях): пароль 'mock_password'. Playwright запускает Chromium
// с --use-mock-keychain, а MockAppleKeychain отдаёт именно эту константу — не
// 'peanuts' (то Linux-схема) и не Keychain-запись «Chromium Safe Storage»,
// которая на маке есть, но принадлежит другому браузеру и не подходит.
function macCheapCandidates() {
    return [
        { label: "'mock_password' (--use-mock-keychain)", key: macKeyFromPassword('mock_password') },
        { label: "'peanuts' (Linux-схема)", key: macKeyFromPassword('peanuts') },
        { label: 'пустой пароль', key: macKeyFromPassword('') },
    ];
}

let MAC_KEYCHAIN = null;
function macKeychainCandidates() {
    if (MAC_KEYCHAIN) return MAC_KEYCHAIN;
    const out = [];
    for (const svc of ['Chromium Safe Storage', 'Chrome Safe Storage']) {
        try {
            const pw = execFileSync('security', ['find-generic-password', '-w', '-s', svc, '-a', svc.split(' ')[0]], {
                encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
            }).trim();
            if (pw) out.push({ label: svc, key: macKeyFromPassword(pw) });
        } catch {}
    }
    MAC_KEYCHAIN = out;
    return out;
}

// Сырые encrypted_value из БД профиля — только чтобы выбрать рабочий кандидат.
// Отдельно от readProfileCookies, потому что та сама зовёт profileAesKey.
function macSampleEncrypted(profileDir, limit = 6) {
    const src = cookieDbPath(profileDir);
    if (!src) return [];
    const Database = sqliteModule();
    if (!Database) return [];
    const tmp = path.join(os.tmpdir(), `nac_probe_${process.pid}_${Math.random().toString(36).slice(2)}.db`);
    const copied = [tmp];
    try {
        fs.copyFileSync(src, tmp);
        for (const suf of ['-wal', '-shm']) {
            if (fs.existsSync(src + suf)) { fs.copyFileSync(src + suf, tmp + suf); copied.push(tmp + suf); }
        }
        const db = new Database(tmp, { readonly: true });
        try {
            return db.prepare('SELECT encrypted_value FROM cookies LIMIT ?').all(limit)
                .map(r => r.encrypted_value)
                .filter(v => Buffer.isBuffer(v) && v.length > 3);
        } finally { db.close(); }
    } catch { return []; }
    finally { for (const f of copied) { try { fs.unlinkSync(f); } catch {} } }
}

// Рабочий ключ профиля на macOS: тот кандидат, которым реально расшифровалась
// хотя бы одна кука. Сначала дешёвые (без диалога пароля), и только если ни один
// не подошёл — Keychain. Если БД пустая/отсутствует — отдаём первый дешёвый
// кандидат, чтобы причину сформулировал cookieFailReason («нет БД куки»), а не
// «ключ не подобрался».
function macProfileKey(profileDir) {
    const cheap = macCheapCandidates();
    const sample = macSampleEncrypted(profileDir);
    if (!sample.length) return cheap[0] ? cheap[0].key : null;
    for (const c of cheap) {
        if (sample.some(enc => macDecryptCookie(enc, c.key) !== null)) return c.key;
    }
    for (const c of macKeychainCandidates()) {
        if (sample.some(enc => macDecryptCookie(enc, c.key) !== null)) return c.key;
    }
    return null;
}

function profileAesKey(profileDir) {
    if (AES_KEY_CACHE.has(profileDir)) return AES_KEY_CACHE.get(profileDir);
    let key = null;
    if (IS_MAC) {
        // Ошибку НЕ глотаем молча: раньше здесь стоял пустой catch, и опечатка в
        // имени функции (macKeyCandidates → macCheapCandidates после рефакторинга)
        // выглядела в UI как «ключ профиля не подобрался». Час диагностики на маке.
        try { key = macProfileKey(profileDir); }
        catch (e) { MAC_KEY_ERROR = (e && e.message) || String(e); key = null; }
        AES_KEY_CACHE.set(profileDir, key);
        return key;
    }
    try {
        const blob = readAesBlob(profileDir);
        if (blob) {
            const ps = 'Add-Type -AssemblyName System.Security;'
                + `$b=[Convert]::FromBase64String('${blob.toString('base64')}');`
                + "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";
            const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
                encoding: 'utf8', timeout: 20000, windowsHide: true,
            }).trim();
            key = aesKeyFromBase64(out);
        }
    } catch { key = null; }
    AES_KEY_CACHE.set(profileDir, key);
    return key;
}

// v10/v11: 'v10' + 12б nonce + ciphertext + 16б GCM-tag.
// У сборок начиная с Chrome 130-х плейнтекст префиксован 32 байтами хеша домена —
// срезаем, если начало не похоже на текст.
function decryptCookieValue(enc, key) {
    if (IS_MAC) return macDecryptCookie(enc, key);
    try {
        if (!Buffer.isBuffer(enc) || enc.length < 32) return null;
        const tag = enc.slice(0, 3).toString('latin1');
        if (tag !== 'v10' && tag !== 'v11') return null;
        const iv = enc.slice(3, 15);
        const gcmTag = enc.slice(enc.length - 16);
        const ct = enc.slice(15, enc.length - 16);
        const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
        d.setAuthTag(gcmTag);
        let out = Buffer.concat([d.update(ct), d.final()]);
        if (out.length > 32 && /[\x00-\x08\x0e-\x1f]/.test(out.toString('latin1').slice(0, 32))) {
            out = out.slice(32);
        }
        return out.toString('utf8');
    } catch { return null; }
}

// Зеркало decryptCookieValue: собираем ровно тот формат, который Chromium ждёт при
// чтении, включая 32-байтный префикс SHA-256 от host_key (проверено на живом профиле:
// у всех записей плейнтекст начинается именно им). Без префикса браузер сочтёт куку
// испорченной и молча её выбросит.
function encryptCookieValue(value, key, hostKey, tag = 'v10') {
    if (IS_MAC) return macEncryptCookie(value, key, hostKey, tag);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const prefix = crypto.createHash('sha256').update(String(hostKey)).digest();
    const body = Buffer.concat([
        c.update(Buffer.concat([prefix, Buffer.from(String(value), 'utf8')])),
        c.final(),
    ]);
    return Buffer.concat([Buffer.from('v10', 'latin1'), iv, body, c.getAuthTag()]);
}

// Время Chromium — микросекунды от 1601-01-01.
const CHROME_EPOCH_OFFSET_MS = 11644473600000;
const chromeTimeToMs = utc => Math.round(Number(utc) / 1000) - CHROME_EPOCH_OFFSET_MS;
const msToChromeTime = ms => (Number(ms) + CHROME_EPOCH_OFFSET_MS) * 1000;

// Читаем Default/Network/Cookies. Работаем по КОПИИ: живой браузер держит файл,
// а readonly-открытие оригинала всё равно требует создать -wal/-shm рядом.
// Возвращаем [{ host, name, value, lastUpdate }]; host без ведущей точки,
// lastUpdate — мс epoch (по нему решаем, чья ротация свежее, см. effectiveCookieHeader).
// opts.attrs — добрать к записи атрибуты куки (path/secure/httpOnly/sameSite/expires).
// Нужно тому, кто собирает storageState ИЗ БД, а не из живого браузера: у `__Host-`
// кук атрибуты не косметика, с неверными Chromium молча её выбросит. По умолчанию
// выключено — прежние вызовы получают ровно те же записи, что и раньше.
function readProfileCookies(profileDir, opts) {
    const attrs = !!(opts && opts.attrs);
    const src = cookieDbPath(profileDir);
    if (!src) return [];
    // 🪤 Ключа может не быть ЗАКОННО, и это не повод сдаваться. Playwright при
    // `headless: true` поднимает `chrome-headless-shell`, а он os_crypt не
    // провизионит вовсе: `Local State` не создаётся, `encrypted_value` пустой, а
    // значение кладётся ОТКРЫТЫМ ТЕКСТОМ в колонку `value`. Замер 2026-08-23 на
    // профилях justwoker/auto-add.js: headless — `encrypted_value` 0 байт, `value`
    // 101 байт; профиль от open-session.js (полный chrome.exe) — `encrypted_value`
    // 164 байта с префиксом `v10`, `value` пустой.
    // До этой правки ранний `return []` по отсутствию ключа выкидывал живые куки, и
    // точный баланс всех авто-заведённых аккаунтов молча падал в `guessGrant` с
    // диагнозом «ключ профиля не расшифровался (Local State / DPAPI)» — то есть
    // сообщение указывало на шифрование там, где шифрования не было.
    const key = profileAesKey(profileDir);
    const tmp = path.join(os.tmpdir(), `nac_${process.pid}_${Math.random().toString(36).slice(2)}.db`);
    const copied = [tmp];
    try {
        fs.copyFileSync(src, tmp);
        for (const suf of ['-wal', '-shm']) {
            if (fs.existsSync(src + suf)) { fs.copyFileSync(src + suf, tmp + suf); copied.push(tmp + suf); }
        }
        let Database = sqliteModule();
        if (!Database) return [];   // модуль есть в package.json, но не падаем если не собран
        const db = new Database(tmp, { readonly: true });
        let rows;
        try {
            rows = db.prepare(attrs
                ? 'SELECT host_key, name, value, encrypted_value, last_update_utc, expires_utc, path, is_secure, is_httponly, samesite FROM cookies'
                : 'SELECT host_key, name, value, encrypted_value, last_update_utc FROM cookies').all();
        } finally { db.close(); }
        const out = [];
        for (const r of rows) {
            const enc = r.encrypted_value;
            const hasEnc = enc && enc.length > 0;
            // Порядок важен: зашифрованное значение — источник правды, открытый текст
            // берём только когда шифрованного нет вообще. Иначе на обычном профиле
            // (где `value` пустая строка) мы бы затирали расшифрованное пустотой.
            const value = hasEnc
                ? (key ? decryptCookieValue(enc, key) : null)
                : (typeof r.value === 'string' && r.value ? r.value : null);
            if (!value) continue;
            const rec = {
                host: String(r.host_key || '').replace(/^\./, ''),
                name: r.name,
                value,
                lastUpdate: r.last_update_utc ? chromeTimeToMs(r.last_update_utc) : 0,
            };
            if (attrs) {
                // В БД срок тоже в микросекундах от 1601. Ноль/мусор = сессионная кука.
                const expMs = Number(r.expires_utc) > 0 ? chromeTimeToMs(r.expires_utc) : 0;
                rec.path = r.path || '/';
                rec.secure = !!r.is_secure;
                rec.httpOnly = !!r.is_httponly;
                rec.expires = expMs > 0 ? expMs : -1;            // -1 — как у Playwright
                rec.sameSite = ['no_restriction', 'lax', 'strict'][Number(r.samesite)] || 'lax';
            }
            out.push(rec);
        }
        return out;
    } catch {
        return [];
    } finally {
        for (const f of copied) { try { fs.unlinkSync(f); } catch {} }
    }
}

// Записать куки обратно в профиль. Нужно потому, что refresh-кука одноразовая: наш
// чек баланса её ротирует, профиль остаётся со старой, и при ручном открытии ЛК
// браузер разлогинивается (проверено: у 9 из 10 tabi-аккаунтов значения расходились).
//
// ВАЖНО: звать только когда браузер этого профиля ЗАКРЫТ. Chromium держит куки в
// памяти и на выходе пишет своё — наша правка потерялась бы, а при неудачном стыке
// могла бы и БД покорёжить. Проверку «браузер жив» делает вызывающая сторона: у неё
// есть карты pid'ов открытых ЛК. Здесь только вторая линия — busy_timeout и отказ
// по SQLITE_BUSY.
//
// Только UPDATE существующих строк: вставка потребовала бы выдумывать десяток
// NOT NULL-полей Chromium, а нам нужен ровно случай «строка есть, значение устарело».
// → { ok, written: [names], missing: [names], busy, error }
function writeProfileCookies(profileDir, host, cookies) {
    const names = Object.keys(cookies || {});
    if (!names.length) return { ok: true, written: [], missing: [] };
    const src = cookieDbPath(profileDir);
    if (!fs.existsSync(src)) return { ok: false, error: 'в профиле нет БД куки' };
    const key = profileAesKey(profileDir);
    if (!key) return { ok: false, error: 'нет AES-ключа профиля' };
    const Database = sqliteModule();
    if (!Database) return { ok: false, error: cookieFailReason(profileDir, host) };
    let db = null;
    try {
        db = new Database(src);
        db.pragma('busy_timeout = 2000');
        const sel = db.prepare(
            'SELECT rowid, host_key, name, encrypted_value FROM cookies WHERE name = ? AND (host_key = ? OR host_key = ?)'
        );
        const upd = db.prepare(
            'UPDATE cookies SET value = \'\', encrypted_value = ?, last_update_utc = ?, last_access_utc = ? WHERE rowid = ?'
        );
        const written = [], missing = [];
        const now = msToChromeTime(Date.now());
        db.transaction(() => {
            for (const name of names) {
                const row = sel.get(name, host, '.' + host);
                if (!row) { missing.push(name); continue; }
                // Префикс считаем от host_key ИМЕННО этой строки: у части куки он
                // с ведущей точкой, и хеш от другого варианта браузер не примет.
                const tag = IS_MAC && Buffer.isBuffer(row.encrypted_value)
                    && row.encrypted_value.subarray(0, 3).toString('latin1') === 'v11' ? 'v11' : 'v10';
                upd.run(encryptCookieValue(cookies[name], key, row.host_key, tag), now, now, row.rowid);
                written.push(name);
            }
        })();
        return { ok: true, written, missing };
    } catch (e) {
        const busy = /SQLITE_BUSY|database is locked/i.test(e.message || '');
        return { ok: false, busy, error: e.message };
    } finally {
        if (db) { try { db.close(); } catch {} }
    }
}

// Слить куки хоста из jar в профиль — чтобы браузер стартовал со свежим значением,
// а не с тем, что мы уже погасили своим refresh'ем.
//
// Ротация ДВУСТОРОННЯЯ, и это главная тонкость: если ты сам входил в ЛК, то куку
// последним ротировал браузер, и в jar лежит уже мёртвое значение. Записать его в
// профиль — значит своими руками разлогинить живую сессию. Поэтому пишем только те
// куки, чья версия в jar новее профильной (сравнение по cookiesAt vs last_update_utc).
function syncJarToProfile(host, profileDir, jar = null) {
    if (!profileDir) return { ok: false, error: 'нет профиля' };
    const j = jar || loadJar();
    const entry = j[jarKey(host, profileDir)];
    if (!entry || !entry.cookies || !Object.keys(entry.cookies).length) {
        return { ok: true, written: [], missing: [], empty: true };
    }
    const jarAt = jarCookiesAt(entry);
    const profile = new Map();
    for (const c of readProfileCookies(profileDir)) {
        if (c.host === host || c.host.endsWith('.' + host)) profile.set(c.name, c);
    }
    const fresh = {}, skipped = [];
    for (const [name, value] of Object.entries(entry.cookies)) {
        const prof = profile.get(name);
        if (prof && prof.value === value) continue;                       // уже совпадает
        if (prof && jarAt && prof.lastUpdate > jarAt) { skipped.push(name); continue; }
        fresh[name] = value;
    }
    if (!Object.keys(fresh).length) {
        dropStaleJarCookies(host, profileDir, skipped);
        return { ok: true, written: [], missing: [], skipped, empty: !skipped.length };
    }
    const r = writeProfileCookies(profileDir, host, fresh);
    dropStaleJarCookies(host, profileDir, skipped);
    return { ...r, skipped };
}

// Выкинуть из jar куки, которые браузер успел ротировать после нас: они гарантированно
// погашены сервером, и таскать их дальше — только путать себя (effectiveCookieHeader их
// и так игнорирует по давности, но пусть мусор не накапливается). Перечитываем диск и
// правим только свой ключ — пачка балансов идёт параллельно, снимок целиком писать нельзя.
function dropStaleJarCookies(host, profileDir, names) {
    if (!names || !names.length) return;
    const k = jarKey(host, profileDir);
    const j = loadJar();
    const e = j[k];
    if (!e || !e.cookies) return;
    let changed = false;
    for (const n of names) if (n in e.cookies) { delete e.cookies[n]; changed = true; }
    if (changed) { e.updatedAt = new Date().toISOString(); saveJar(j); }
}

function cookieHeaderFor(cookies, host) {
    return cookies
        .filter(c => c.host === host || c.host.endsWith('.' + host))
        .map(c => `${c.name}=${c.value}`)
        .join('; ');
}

// GitHub-логин аккаунта из того же профиля — ключ связки профиля с записью пула
// (в *-sessions.json он лежит в поле email/name).
function githubLogin(cookies) {
    const c = cookies.find(x => x.name === 'dotcom_user');
    return c ? c.value : null;
}

// ───────────────────── user id из подписанной gob-сессии ─────────────────────

// gorilla/sessions с одним hash-ключом (без block-ключа) НЕ шифрует значение,
// только подписывает. Формат: base64( "<unix-ts>|" + base64(gob) + "|" + mac ).
// В gob-мапе ищем маркер `id\x03int`, за ним идут: тип (0x04), длина значения,
// delta-маркер (0x00) и сам gob-uint в zigzag-кодировке.
// Откалибровано на аккаунте с известным id (gorouter 26737 и agentrouter 410630).
function gobUintAt(buf, p) {
    const first = buf[p];
    if (first === undefined) return null;
    if (first < 0x80) return first;
    const n = 0x100 - first;
    if (n > 8 || p + n >= buf.length) return null;
    let u = 0;
    for (let i = 1; i <= n; i++) u = u * 256 + buf[p + i];
    return u;
}

function zigzag(u) {
    return (u & 1) ? ~(u >>> 1) : (u >>> 1);
}

function sessionUserId(sessionCookieValue) {
    try {
        const outer = Buffer.from(sessionCookieValue, 'base64').toString('latin1').split('|');
        if (outer.length < 2) return null;
        const buf = Buffer.from(outer[1], 'base64');
        const at = buf.indexOf(Buffer.from('id\x03int', 'latin1'));
        if (at < 0) return null;
        // Штатная раскладка — значение на +9 от маркера. Если структура иная,
        // пробуем соседние смещения и берём первое правдоподобное значение.
        const offsets = (buf[at + 6] === 0x04 && buf[at + 8] === 0x00) ? [9] : [9, 8, 7, 10, 11];
        for (const off of offsets) {
            const u = gobUintAt(buf, at + off);
            if (u == null) continue;
            const id = zigzag(u);
            if (id > 0 && id < 1e9) return id;
        }
        return null;
    } catch { return null; }
}

// Резерв: у agentrouter username — литерально `github_<id>`, из него id тоже виден.
function userIdFromUsername(username) {
    const m = /^github_(\d{1,9})$/.exec(String(username || ''));
    return m ? Number(m[1]) : null;
}

// ──────────────────────────────── HTTP ────────────────────────────────

// Шлюз частоты на хост. Зачем: у agentrouter.org перед API стоит Aliyun WAF, и при
// частых запросах он отдаёт JS-заглушку с кодом 200 ВМЕСТО JSON (проверено: первые
// 7 аккаунтов пачки прошли, следующие два получили заглушку). tabitoken на
// /api/user/auth/refresh в тех же условиях отвечает 429. Поэтому запросы к одному
// хосту идут строго по очереди с паузой — балансы всё равно считаются в фоне,
// и лишняя секунда на аккаунт заметно дешевле, чем потеря точной цифры.
const HOST_GATE = new Map();       // host → хвост цепочки
const HOST_LAST_START = new Map(); // host → когда СТАРТОВАЛ последний запрос (мс)
const HOST_MIN_GAP_MS = 900;
// agentrouter.org сидит за самым злым WAF: на 900мс он всё равно начинал отдавать
// заглушку к середине пачки из 11 аккаунтов. Пачка балансов — фоновая операция,
// лишние секунды дешевле потерянной точной цифры.
const HOST_GAP_OVERRIDE = { 'agentrouter.org': 2500 };

// Шлюз держит период МЕЖДУ СТАРТАМИ запросов, а не спит фиксированно после каждого.
// Потолок частоты тот же (≤1 запрос на gap к хосту) — WAF считает именно частоту, —
// но исчезают две паузы на пустом месте:
//   • хвостовая: раньше после ПОСЛЕДНЕГО запроса цепочки всё равно спали gap;
//   • перекрытая: сам запрос идёт 0.5–2с, и это время уже входит в период.
// Одиночный чек баланса делает 3–4 запроса, так что раньше он стоил
// (сумма запросов + 4×2.5с) ≈ 10с, теперь — (сумма запросов + добор до периода).
function hostGate(host, fn) {
    const gap = HOST_GAP_OVERRIDE[host] || HOST_MIN_GAP_MS;
    const prev = HOST_GATE.get(host) || Promise.resolve();
    const run = async () => {
        const wait = gap - (Date.now() - (HOST_LAST_START.get(host) || 0));
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        HOST_LAST_START.set(host, Date.now());
        return fn();
    };
    // Ошибка предыдущего звена не должна рвать очередь — глотаем её на стыке.
    const next = prev.then(run, run);
    HOST_GATE.set(host, next.then(() => {}, () => {}));
    return next;
}

// Второй шлюз частоты: не аккаунт, а пара «исходящий прокси + хост».
// Инцидент с agentrouter.org (разбор 15.09): бан домашнего IP одновременно переводит
// аккаунты на fallback, и несколько липких назначений бьют с одного прокси подряд.
// Хостовая очередь не видит исходящий адрес; accountFetch/apiFetchRawAuth к тому же
// вызывают directFirstRequest без внутреннего hostGate. Поэтому нужен отдельный хвост.
const PROXY_GATE = new Map();       // proxyId|host → хвост цепочки
const PROXY_LAST_START = new Map(); // proxyId|host → когда СТАРТОВАЛ последний запрос (мс)
// Фоновый баланс может подождать, но минутная очередь fallback после того же бана
// выглядит как зависший дашборд. 30с ограничивают ОЖИДАНИЕ старта, не сам HTTP-запрос.
const PROXY_GATE_MAX_WAIT_MS = 30_000;

function proxyGate(proxyId, host, fn) {
    const key = `${proxyId}|${host}`;
    const gap = HOST_GAP_OVERRIDE[host] || HOST_MIN_GAP_MS;
    const prev = PROXY_GATE.get(key) || Promise.resolve();
    const deadline = Date.now() + PROXY_GATE_MAX_WAIT_MS;
    let expired = false, started = false, timer;
    const timeoutError = () => new Error(
        `proxy fallback: ожидание очереди ${key} превысило ${PROXY_GATE_MAX_WAIT_MS / 1000} с; запрос не отправлен`);
    // Таймер начинается при постановке, а не после prev: зависший предыдущий запрос
    // тоже расходует бюджет. Одного Promise.race мало: просроченное звено иначе позже
    // всё равно отправит HTTP, хотя вызывающий уже получил отказ.
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            if (started) return;
            expired = true;
            reject(timeoutError());
        }, PROXY_GATE_MAX_WAIT_MS);
    });
    const run = async () => {
        if (expired || Date.now() >= deadline) throw timeoutError();
        // Как у hostGate, период МЕЖДУ СТАРТАМИ: время HTTP уже входит в gap.
        // Замер выше: 3-4 запроса с хвостовым сном добавляли до 10с без пользы для WAF.
        // После последнего запроса не спим; добираем только недостающую часть периода.
        const wait = gap - (Date.now() - (PROXY_LAST_START.get(key) || 0));
        if (wait > 0) {
            if (Date.now() + wait >= deadline) throw timeoutError();
            await new Promise(r => setTimeout(r, wait));
        }
        if (expired || Date.now() >= deadline) throw timeoutError();
        started = true;
        clearTimeout(timer);
        PROXY_LAST_START.set(key, Date.now());
        return fn();
    };
    // Ошибка предыдущего звена не рвёт очередь, как и в hostGate.
    const next = prev.then(run, run);
    // Хвост именно next, НЕ race: таймаут ожидающего не освобождает ещё работающего
    // предшественника и не даёт следующему запросу обогнать его. Просроченный run
    // пропустит отправку, когда очередь дойдёт до него.
    const tail = next.then(() => {}, () => {});
    PROXY_GATE.set(key, tail);
    tail.then(() => { if (PROXY_GATE.get(key) === tail) PROXY_GATE.delete(key); });
    return Promise.race([next, timeout]).finally(() => clearTimeout(timer));
}

// WAF отвечает HTML с кодом 200. Без этой проверки такой ответ выглядел бы как
// «200, но без данных» и причина была бы неочевидна.
function wafBlocked(res, text) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return true;
    return typeof text === 'string' && /^\s*<(!doctype|html)/i.test(text);
}

// Остывание после отказа по частоте. Aliyun WAF у agentrouter.org, поймав нас на
// частых запросах, начинает отбивать ВСЁ — и повторы только продлевают блокировку
// (проверено: с ретраями пачка из 11 аккаунтов шла 109 секунд и не дала ни одной
// точной цифры). Ретраев здесь по-прежнему НЕТ, они делают хуже.
//
// Но длина паузы 25.08 пересмотрена: было глухих 10 минут на первый же отказ, и это
// стоило дороже самого отказа — на все 10 минут точный баланс пропадал у ВСЕГО пула, а
// в таблицу лезла прикидка (владелец: «даже по клику вызывает эту сраную прикидку»).
// Замер: после залпа чек-ина одиночный запрос через ~20 мин прошёл за 268 мс, а свежий
// headless прошёл корень сайта сразу — то есть бан короткий, а не десятиминутный.
// Теперь пауза РАСТЁТ от повторов: 45с → 2м → 5м → 10м (потолок), и сама забывается
// через 15 минут тишины. Плюс явный клик владельца имеет право на ОДИН пробный запрос
// (см. `force` в accountSelf): если бан уже снят, цифра появится сразу.
const HOST_COOLDOWN = new Map();   // host → timestamp, до которого не ходим
const HOST_STRIKES = new Map();    // host → { n, at } сколько раз подряд отбивали
const COOLDOWN_STEPS_MS = [45_000, 120_000, 300_000, 600_000];
const STRIKE_FORGET_MS = 15 * 60_000;

function hostCoolingDown(host) {
    const until = HOST_COOLDOWN.get(host) || 0;
    return until > Date.now() ? Math.round((until - Date.now()) / 1000) : 0;
}

function coolDownHost(host) {
    const prev = HOST_STRIKES.get(host);
    const fresh = prev && (Date.now() - prev.at) < STRIKE_FORGET_MS;
    const n = fresh ? Math.min(prev.n + 1, COOLDOWN_STEPS_MS.length) : 1;
    HOST_STRIKES.set(host, { n, at: Date.now() });
    HOST_COOLDOWN.set(host, Date.now() + COOLDOWN_STEPS_MS[n - 1]);
    return COOLDOWN_STEPS_MS[n - 1];
}

// Запрос прошёл — серию отказов забываем, иначе следующая случайная заглушка начнёт
// отсчёт не с 45 секунд, а с потолка.
function clearHostStrikes(host) {
    if (HOST_STRIKES.has(host)) HOST_STRIKES.delete(host);
    if (HOST_COOLDOWN.has(host)) HOST_COOLDOWN.delete(host);
}

function transportFailure(error) {
    const message = (error && error.cause && error.cause.code) || (error && error.message) || String(error);
    return { status: 0, ok: false, json: null, text: null, waf: false, viaProxy: false,
        error: message, transportError: true };
}

function retryableDirectFailure(result) {
    return !!(result && (result.transportError || result.waf || result.status === 429));
}

function directFailureLabel(result) {
    if (!result) return 'неизвестный direct-отказ';
    if (result.transportError) return `direct transport: ${result.error || 'ошибка транспорта'}`;
    if (result.waf) return `direct WAF HTML (HTTP ${result.status})`;
    return `direct HTTP ${result.status}`;
}

// Хосты, у которых прямого пути нет вовсе. Решение владельца 20.09 (вариант 3 из трёх):
// чек идёт ТЕМ ЖЕ адресом, что и перелогин аккаунта, а если адрес в отстое - прямым путём,
// чтобы отчёт не врал «шлюз лежит».
//
// Повод измеренный: «прямой» путь с рабочей станции выходит адресом ноды - его выбирает
// балансир локального tun'а (ночью это была CH, утром FI). То есть чек аккаунта и его
// перелогин приезжали к панели с РАЗНЫХ адресов, и какой достанется - не наша воля.
const PROXY_FIRST_HOSTS = new Set(['agentrouter.org']);

// Через адрес аккаунта. Возвращает ответ либо null, если идти надо прямым путём
// (адреса нет, он в отстое, или туннель не поднялся вовсе).
async function addressFirst({ host, accountId, profileDir, force, direct, viaProxy }) {
    // У proxy-first AgentRouter сам HTTP-запрос уже является проверкой адреса и имеет
    // таймаут + один повтор. Отдельный preflight удваивал TLS-заходы; на маршруте
    // PL -> Aliyun именно он случайно терял ServerHello до основного запроса.
    const px = await accountProxy({ host, accountId, profileDir, force, usePreflight: false });
    if (!px.ok || !px.proxy) {
        console.log(`[чек] ${host}: адреса нет (${px.error || 'не выдан'}) — иду прямым путём`);
        return null;
    }
    if (PROXY && PROXY.ledgerRow && PROXY.ledgerRow(px.proxy.id).cooling) {
        console.log(`[чек] ${host}: адрес ${px.proxy.id} в отстое — иду прямым путём`);
        return null;
    }
    let through;
    let proxyRetry = false;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            through = await proxyGate(px.proxy.id, host, () => viaProxy(px.proxy));
        } catch {
            if (attempt === 0) { proxyRetry = true; continue; }
            return null;                   // обе попытки не смогли начаться - падаем в direct
        }
        // Транспортный обрыв на липком адресе не доказывает, что сам адрес мёртв.
        // Живой случай 09.11: маршрут PL -> Aliyun терял SYN-ACK/первый сегмент
        // ServerHello случайно; новое TCP-соединение через тот же PL проходило. Один
        // повтор сохраняет IP аккаунта и дешевле прямого fallback, который меняет IP.
        if (!through.transportError || attempt === 1) break;
        proxyRetry = true;
    }
    if (proxyRetry) through = { ...through, proxyRetry: true };
    const out = { ...through, viaProxy: true, proxyFirst: true };
    console.log(`[чек] ${host}: ${out.ok ? 'через адрес' : 'адрес отбил'} ${px.proxy.id} (HTTP ${out.status})`);
    if (!retryableDirectFailure(out)) return out;     // смысловой ответ - он и есть ответ
    // Адрес отбился транспортом, WAF или 429. Аккаунт без цифры не оставляем - добираем прямым
    // путём, но причину отказа адреса сохраняем в ответе: иначе это выглядело бы как «шлюз лежит».
    const failure = out.transportError ? `адрес: ${out.error || 'ошибка транспорта'}`
        : out.waf ? `адрес: WAF HTML (HTTP ${out.status})` : `адрес: HTTP ${out.status}`;
    const fallback = await direct().catch(e => transportFailure(e));
    return { ...fallback, proxyFirst: true, proxyFirstFailure: failure };
}

async function directFirstRequest({ host, accountId = null, profileDir = null, force = false,
    direct, viaProxy }) {
    if (PROXY_FIRST_HOSTS.has(String(host || '').toLowerCase())) {
        const viaAddr = await addressFirst({ host, accountId, profileDir, force, direct, viaProxy });
        if (viaAddr) return viaAddr;
    }
    let original;
    try { original = await direct(); }
    catch (e) { original = transportFailure(e); }
    if (!retryableDirectFailure(original)) return original;

    const originalFailure = directFailureLabel(original);
    const px = await accountProxy({ host, accountId, profileDir, force });
    if (!px.ok) {
        return { ...original, proxyError: true, originalFailure,
            proxyFallbackError: px.error || 'прокси fallback недоступен' };
    }
    if (!px.proxy) {
        return { ...original, originalFailure,
            proxyFallbackError: 'прокси fallback не настроен' };
    }
    try {
        // Только fallback: direct сохраняет прежний путь и не занимает прокси-очередь.
        // apiFetch уже держит hostGate(host), но карты и ключи шлюзов независимы:
        // host → proxyId|host → fetchVia. Обратного ожидания hostGate из callback НЕТ,
        // поэтому нет цикла блокировок. Raw-auth/accountFetch входят сюда и без hostGate.
        const retry = await proxyGate(px.proxy.id, host, () => viaProxy(px.proxy));
        const out = { ...retry, viaProxy: true, originalFailure };
        if (!retry.ok) out.proxyFallbackError = retry.waf
            ? `proxy fallback WAF HTML (HTTP ${retry.status})`
            : `proxy fallback HTTP ${retry.status}`;
        return out;
    } catch (e) {
        const proxyFallbackError = (e && e.cause && e.cause.code) || (e && e.message) || String(e);
        return { ...original, proxyError: true, originalFailure, proxyFallbackError };
    }
}

async function apiFetch(host, pathQuery, { method = 'GET', body = null, cookie = '', userId = null,
    bearer = null, timeoutMs = TIMEOUT_MS, jar = null, jarK = null,
    accountId = null, profileDir = null, force = false } = {}) {
    const headers = {
        'accept': 'application/json',
        'user-agent': UA,
        'referer': `https://${host}/console`,
    };
    if (cookie) headers['cookie'] = cookie;
    if (userId) headers['new-api-user'] = String(userId);
    if (bearer) headers['authorization'] = `Bearer ${bearer}`;
    if (body != null) headers['content-type'] = 'application/json';
    return hostGate(host, async () => {
        const url = `https://${host}${pathQuery}`;
        const payload = body != null ? JSON.stringify(body) : undefined;
        const parse = async (res, viaProxy) => {
            const setCookie = extractSetCookie(res);
            if (jarK && setCookie.length) {
                const fresh = loadJar();
                if (mergeSetCookie(fresh, jarK, setCookie)) saveJar(fresh);
                if (jar) mergeSetCookie(jar, jarK, setCookie);
            }
            let json = null, text = null;
            try { text = await res.text(); json = text ? JSON.parse(text) : null; } catch {}
            return { status: res.status, ok: res.ok, json, text,
                waf: wafBlocked(res, text), viaProxy: !!viaProxy };
        };
        return directFirstRequest({
            host, accountId, profileDir, force,
            direct: async () => parse(await fetch(url, {
                method, headers, body: payload, redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
            }), false),
            viaProxy: async proxy => parse(await PROXY.fetchVia(proxy, url, {
                method, headers, body: payload, timeoutMs,
            }), true),
        });
    });
}

// quota_per_unit хоста. Публичный эндпоинт, без авторизации; кешируем на процесс.
const QPU_CACHE = new Map();   // host → number
async function quotaPerUnit(host, request = {}) {
    return (await statusMeta(host, request)).qpu;
}

// Валютная карточка хоста из того же `/api/status`, одним запросом на процесс.
//
// Зачем отдельно от quotaPerUnit: у New API «единица квоты» это ВСЕГДА доллар
// (quota / quota_per_unit), а вот в чём панель ПОКАЗЫВАЕТ остаток — её собственная
// настройка. У api.hcnsec.cn (замер 05.09) `quota_display_type: 'CNY'`, `price` и
// `usd_exchange_rate` = 7.3: то есть шлюз, который в вике и в пуле назывался «−$2174»,
// на самом деле считает в юанях, и цифра была завышена ровно в 7.3 раза.
//
// 🪤 Курс НЕ хардкодим: он настройка панели и меняется её админом. Промах в эту сторону
// молчаливый — сумма просто разъедется, никакой ошибки в логе не будет.
// 🪤 `custom_currency_*` читаем, но в расчёт не берём: у hcnsec там symbol `¤` и rate 1,
// то есть заполнено «для галочки». Символ выбираем по displayType, а не по этому полю.
const META_CACHE = new Map();  // host → { qpu, rate, symbol, displayType }
const SYMBOLS = { CNY: '¥', USD: '$', EUR: '€', RUB: '₽', TOKENS: '' };
async function statusMeta(host, request = {}) {
    if (META_CACHE.has(host)) return META_CACHE.get(host);
    const meta = { qpu: QUOTA_PER_UNIT_DEFAULT, rate: 1, symbol: '$', displayType: 'USD' };
    try {
        const r = await apiFetch(host, '/api/status', { timeoutMs: 10000, ...request });
        const d = (r.json && (r.json.data || r.json)) || {};
        if (process.env.NEWAPI_DEBUG) {
            console.error(`[newapi] statusMeta ${host}: HTTP ${r.status} waf=${!!r.waf}`
                + ` json=${r.json ? 'да' : 'нет'} keys=${Object.keys(d).length}`
                + ` qpu=${d.quota_per_unit} display=${d.quota_display_type} rate=${d.usd_exchange_rate || d.price}`);
        }
        const q = Number(d.quota_per_unit);
        if (q > 0) meta.qpu = q;
        const dt = String(d.quota_display_type || '').toUpperCase();
        if (dt) meta.displayType = dt;
        const rate = Number(d.usd_exchange_rate || d.price);
        // Курс осмыслен только для НЕдолларового показа: у долларовой панели он всё равно 1.
        if (rate > 0 && dt && dt !== 'USD' && dt !== 'TOKENS') meta.rate = rate;
        meta.symbol = SYMBOLS[meta.displayType] != null ? SYMBOLS[meta.displayType] : '$';
    } catch (e) {
        if (process.env.NEWAPI_DEBUG) console.error(`[newapi] statusMeta ${host} упал: ${e && e.message}`);
    }
    META_CACHE.set(host, meta);
    QPU_CACHE.set(host, meta.qpu);
    return meta;
}

function quotaToUsd(quota, qpu) {
    if (quota == null || !isFinite(quota)) return null;
    return Math.round((Number(quota) / (qpu || QUOTA_PER_UNIT_DEFAULT)) * 100) / 100;
}

// Долларовую цифру — в валюту показа панели. null остаётся null: «неизвестно» не
// умножается на курс и не превращается в ноль.
function usdToLocal(usd, rate) {
    if (usd == null || !isFinite(usd)) return null;
    const r = Number(rate) > 0 ? Number(rate) : 1;
    return Math.round(Number(usd) * r * 100) / 100;
}

// ─────────────────────────── access-токен (jwt-хосты) ───────────────────────────

// POST /api/user/auth/refresh с refresh-кукой → { access_token, user }.
// Путь найден в публичном бандле консоли tabitoken.com. Кука одноразовая:
// новое значение приходит в set-cookie и уезжает в jar внутри apiFetch.
// Ответ уже содержит user с quota и used_quota — отдельный /api/user/self не нужен.
async function refreshAccessToken(host, cookie, jar = null, jarK = null, request = {}) {
    const r = await apiFetch(host, '/api/user/auth/refresh', {
        method: 'POST', body: {}, cookie, jar, jarK, ...request,
    });
    if (r.waf || r.status === 429) {
        return { ok: false, status: r.status,
            error: r.proxyFallbackError
                ? `${r.waf ? 'WAF-заглушка' : 'слишком часто (429)'}; proxy fallback: ${r.proxyFallbackError}`
                : (r.waf ? 'WAF-заглушка (слишком часто)' : 'слишком часто (429)') };
    }
    if (r.status !== 200 || !r.json || r.json.success === false) {
        return { ok: false, status: r.status, error: (r.json && r.json.message) || `HTTP ${r.status}` };
    }
    const d = r.json.data || {};
    const token = d.access_token || d.token || d.accessToken || null;
    if (!token) return { ok: false, status: r.status, error: 'в ответе refresh нет access_token' };
    return { ok: true, token, user: d.user || null, expiresAt: toMillis(d.access_expires_at) };
}

// ──────────────────────────── точный баланс ────────────────────────────

function selfToBalance(me, qpu, meta) {
    const quota = Number(me.quota);
    const used = Number(me.used_quota);
    const balance = quotaToUsd(quota, qpu);
    const spent = quotaToUsd(used, qpu);
    const granted = (balance != null && spent != null) ? Math.round((balance + spent) * 100) / 100 : null;
    // Валюта показа панели. Поля ДОБАВОЧНЫЕ: `balance`/`spent`/`granted` остаются в
    // долларах, потому что на них построены и сортировка таблиц, и сумма шапки хаба, и
    // порог годности авторотации ($2). Юани едут рядом, а не вместо — иначе одна панель
    // с `quota_display_type: CNY` перекосила бы всё, что складывает деньги девяти пулов.
    const rate = (meta && Number(meta.rate) > 0) ? Number(meta.rate) : 1;
    const local = rate !== 1 ? {
        currency: (meta && meta.displayType) || 'USD',
        symbol: (meta && meta.symbol) || '$',
        rate,
        balanceLocal: usdToLocal(balance, rate),
        spentLocal: usdToLocal(spent, rate),
        grantedLocal: usdToLocal(granted, rate),
    } : {};
    return {
        ok: true,
        source: 'self',
        userId: me.id != null ? Number(me.id) : null,
        username: me.username || null,
        // Группа аккаунта (`default`/`core`/…). Она решает, какие каналы моделей ему
        // видны: у agentrouter.org группа `default` не видит Gemini вовсе (замер
        // 05.12.2026). `/api/user/groups` её не назовёт - этот же ответ `/api/user/self`
        // единственное место, где она приходит бесплатно.
        group: me.group || null,
        quota, usedQuota: used,
        balance,
        spent,
        // «Выдано всего» = остаток + расход. Реальная сумма, а не угаданный грант.
        granted,
        ...local,
    };
}

// Главная функция. Даём ей хост и путь профиля (или готовый accessToken) —
// получаем точный остаток. Ни один провал не кидает: возвращаем { ok:false, error },
// вызывающая сторона откатывается на свой прежний расчёт.
//
// { host, profileDir, accessToken, userId } → { ok, source, balance, spent, granted, userId, username }
async function accountSelf(opts) {
  try {
    return await accountSelfInner(opts);
  } catch (e) {
    // Сетевые обрывы отдаём результатом: вызывающая сторона откатится на анкер,
    // а не потеряет весь расчёт баланса из-за одного таймаута.
    return selfFailure((e.cause && e.cause.code) || e.message);
  }
}

// Успешный ответ = серия отказов по частоте закончилась. Без этого сброса следующая
// случайная заглушка начинала бы отсчёт паузы не с 45 секунд, а с потолка.
function selfOk(host, data, qpu, meta) {
    clearHostStrikes(host);
    return selfToBalance(data, qpu, meta);
}

// Почему попытка взять точную цифру не далась — машинным полем, а не текстом.
//
// 🪤 Текст `error` читает человек и он же попадает в тесты, поэтому менять его ради UI нельзя.
// Но и разбирать его регуляркой на фронте нельзя тем более: `сессия профиля недействительна
// (HTTP 401)` и `WAF просит JS-челлендж…` — это ПРОТИВОПОЛОЖНЫЕ факты про логин («мёртв» и
// «неизвестно»), а в таблице 13.09 они выглядели одинаково. Отсюда отдельное поле.
//
// Набор намеренно узкий: только то, что интерфейс обязан различать.
//   deferred     — запрос НЕ отправляли (идёт пауза после серии отказов). Не то же, что сбой.
//   no_profile   — у аккаунта нет каталога профиля (залп не довёл заведение до конца)
//   no_cookie    — профиль есть, а годной куки нет
//   login_expired— jwt-ветка: refresh-кука отвергнута шлюзом
//   login_dead   — 401/403 на JWT или на classic-пути (состояние куки = состояние сайта:
//                  это ЕДИНСТВЕННЫЙ случай, доказывающий разлогин)
//   no_proof     — WAF, и куки-пруфа `acw_sc__v2` в профиле нет: про логин не знаем НИЧЕГО
//   waf          — WAF отбил даже с пруфом
//   rate_limited — 429
//   no_uid       — New-API не назвал цель запроса; это состояние ПАНЕЛИ, не обязательно логина
//   browser_open — браузер этого аккаунта открыт и держит куки: точный чек невозможен В ПРИНЦИПЕ,
//                  пока окно живо. Ждать нечего, надо закрыть окно
//   relogin_unverified — вход в ЛК был ПОСЛЕ показанной цифры, а переспросить шлюз не удалось
//                  (класс ложного 401 на отставшей копии куки). Ставится не здесь, а в
//                  дашборде (`newapiApplyBalance`). Означает «не подтверждено», НЕ «мёртв»
//   transport    — до шлюза не достучались (сеть, туман туннеля, таймаут)
//   other        — всё прочее (в том числе `self: HTTP 5xx`)
const SELF_FAILURE_KINDS = ['deferred', 'no_profile', 'no_cookie', 'login_expired', 'login_dead',
    'no_proof', 'waf', 'rate_limited', 'no_uid', 'browser_open', 'relogin_unverified',
    'transport', 'other'];

function classifySelfFailure(error) {
    const text = String((error && (error.error || error.message)) || '');
    if (!text) return 'other';
    if (/не удалось определить New-Api-User id/.test(text)) return 'no_uid';
    if (/сессия профиля истекла/.test(text)) return 'login_expired';
    if (/сессия профиля недействительна \(HTTP 40[13]\)/.test(text)) return 'login_dead';
    if (/слишком часто \(429\)/.test(text)) return 'rate_limited';
    // Пруф отличаем ДО общей ветки WAF: «WAF и пруфа нет» и «WAF даже с пруфом» — разные причины.
    if (/пруфа \(acw_sc__v2\) у нас нет/.test(text)) return 'no_proof';
    if (/WAF/.test(text)) return 'waf';
    if (/браузер этого аккаунта ОТКРЫТ/.test(text)) return 'browser_open';
    if (/вход выполнялся после этой цифры/.test(text)) return 'relogin_unverified';
    if (/нет профиля с куками|профиль не найден на диске|профиля аккаунта нет/.test(text)) return 'no_profile';
    if (/нет годной куки|куки нет|профиль пуст/.test(text)) return 'no_cookie';
    if (/пауза ещё \d+с/.test(text)) return 'deferred';
    if (/^(fetch failed|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN)/.test(text)
        || /timeout|socket hang up/i.test(text)) return 'transport';
    return 'other';
}

// Раскладываем отказ на текст (для человека и тестов) и вид (для машины). Вызывается на каждом
// `ok: false` — иначе новую ветку отказа забудут разметить, и она молча станет `other`.
function selfFailure(error, extra = {}) {
    return { ok: false, error, failureKind: classifySelfFailure({ error }), ...extra };
}

async function accountSelfInner({ host, profileDir, accessToken = null, userId = null, accountId = null, force = false }) {
    if (!host) return selfFailure('host обязателен');
    const kind = authKind(host);
    const cooling = hostCoolingDown(host);
    // Клик владельца по цифре (force) имеет право на ОДИН пробный запрос сквозь паузу:
    // бан у WAF короткий, и чаще всего к моменту клика он уже снят. Автоматические тики
    // паузу соблюдают — именно они её и вызывают.
    if (cooling && !force) return selfFailure(`шлюз отбивает по частоте, пауза ещё ${cooling}с`);
    if (cooling && force) console.log(`[newapi] ${host}: пауза ещё ${cooling}с, но клик владельца — пробую один раз`);

    const request = { host, profileDir, accountId, force };

    // Одним запросом и делитель квоты, и валюта показа: у панели с `quota_display_type`
    // не-USD цифра из /api/user/self всё равно в долларах, а показывать её надо в её
    // валюте (у api.hcnsec.cn это юани по курсу 7.3 — см. statusMeta).
    const meta = await statusMeta(host, request);
    const qpu = meta.qpu;
    const jar = loadJar();
    const jarK = jarKey(host, profileDir);
    const entry = jar[jarK] || {};

    // 1. Готовый access-токен (переданный или закешированный в jar). Ни куки,
    // ни профиля не нужно. classic-инстансы принимают его в Authorization ГОЛЫМ
    // (без схемы), jwt-инстансы — как Bearer.
    const cachedFresh = entry.access && (!entry.accessExpiresAt || entry.accessExpiresAt - Date.now() > 30_000);
    const token = accessToken || (cachedFresh ? entry.access : null);
    if (token) {
        try {
            const r = kind === 'jwt'
                ? await apiFetch(host, '/api/user/self', { bearer: token, jar, jarK, ...request })
                : await apiFetchRawAuth(host, '/api/user/self', token, request);
            if (r.status === 200 && r.json && r.json.data) return selfOk(host, r.json.data, qpu, meta);
        } catch { /* токен протух — ниже пробуем куки профиля */ }
    }

    if (!profileDir || !fs.existsSync(profileDir)) {
        return selfFailure('нет профиля с куками');
    }
    const cookie = effectiveCookieHeader(host, profileDir, jar);
    if (!cookie) return selfFailure(cookieFailReason(profileDir, host));

    // 🪤 Панель может переехать на jwt, а таблица AUTH об этом не узнает — и тогда classic-путь
    // обречён на вечный 401. Ровно это случилось с `gorouter.app` (разбор 29.08): в профиле
    // лежал `new_api_refresh`, обновлённый браузером минуту назад, а `session` — **от 20.08**,
    // девятидневный. Причина в природе куки: у `session` нет expires, то есть она session-only,
    // и Chromium её на диск не пишет вовсе — на диске навсегда остаётся снимок от того дня,
    // когда профиль последний раз завершался «правильно». Classic читает именно его, получает
    // 401, и никакое «открой ЛК и войди» этого не лечит: браузеру-то хорошо, он держит свежую
    // копию в памяти. Признак берём из самого профиля, а не из таблицы: есть refresh-кука —
    // значит панель умеет jwt, и идти надо этим путём. Заодно снимает тот же класс поломки с
    // будущих хостов, которые обновят New-API.
    const kindEff = kind !== 'jwt' && /(?:^|;\s*)new_api_refresh=/.test(cookie) ? 'jwt' : kind;

    if (kindEff === 'jwt') {
        const rt = await refreshAccessToken(host, cookie, jar, jarK, request);
        if (!rt.ok) {
            const expired = rt.status === 401 || rt.status === 403;
            return selfFailure(
                expired ? 'сессия профиля истекла — открой ЛК аккаунта, чтобы обновить'
                    : `refresh: ${rt.error}`,
                { stale: expired });
        }
        // Кешируем access-токен, чтобы следующий чек не жёг одноразовую refresh-куку.
        const j = loadJar();
        const e = j[jarK] || (j[jarK] = {});
        e.access = rt.token;
        e.accessExpiresAt = rt.expiresAt || 0;
        e.updatedAt = new Date().toISOString();
        saveJar(j);
        // Ответ refresh уже содержит quota и used_quota — второй запрос не нужен.
        if (rt.user && rt.user.quota != null && rt.user.used_quota != null) {
            return selfOk(host, rt.user, qpu, meta);
        }
        const r = await apiFetch(host, '/api/user/self', { bearer: rt.token, ...request });
        if (r.status === 200 && r.json && r.json.data) return selfOk(host, r.json.data, qpu, meta);
        if (rt.user && rt.user.quota != null) return selfOk(host, rt.user, qpu, meta);
        return selfFailure(`self: HTTP ${r.status}`);
    }

    // classic: нужен New-Api-User — берём id из подписанной сессионной куки.
    const cookies = readProfileCookies(profileDir);
    const sess = cookies.find(c => (c.host === host || c.host.endsWith('.' + host)) && c.name === 'session');
    const cookieUid = sess ? sessionUserId(sess.value) : null;
    const uid = userId || cookieUid;
    if (!uid) return selfFailure('не удалось определить New-Api-User id');
    let r = await apiFetch(host, '/api/user/self', { cookie, userId: uid, jar, jarK, ...request });
    // Переданный id мог протухнуть: в записи пула лежит id прежнего аккаунта, а куки в
    // профиле — уже от нового. New-API на такую пару отвечает 401, и это неотличимо от
    // мёртвой сессии: точный баланс пропадает навсегда, владелец вписывает цифру руками.
    // Кука — источник правды про то, чей это сеанс, поэтому пробуем её id вторым заходом.
    // Успех вернёт настоящие userId/username, и вызывающая сторона перепишет запись.
    // Поймано живьём: gorouter WormAlien, запись 26601/impeccableso против куки 18063.
    if ((r.status === 401 || r.status === 403) && cookieUid && Number(cookieUid) !== Number(uid)) {
        r = await apiFetch(host, '/api/user/self', { cookie, userId: cookieUid, jar, jarK, ...request });
    }
    if (r.status === 200 && r.json && r.json.data) return selfOk(host, r.json.data, qpu, meta);
    if (r.waf || r.status === 429) {
        // Cooldown only after the one allowed proxy retry also failed (or no fallback exists).
        coolDownHost(host);
        // 🪤 Текст «слишком часто» был догадкой и уводил разбор в частоту запросов.
        // Замер 25.08 (`lustrouscult`, agentrouter): одиночный запрос через минуты после
        // прогона всё равно получил челлендж, а в куках профиля лежали только `acw_tc` и
        // `session`. Значит дело не в частоте, а в ОТСУТСТВИИ ПРУФА: Aliyun отдаёт
        // JS-челлендж, браузер его решает и получает `acw_sc__v2` (кука сессионная, на
        // диск не попадает), а наш клиент JS не исполняет. Пруф теперь приносит в jar
        // сам браузер — см. putJarCookies и harvestCookiesToJar в agentrouter/open-session.js.
        const hasProof = /(^|;\s*)acw_sc__v2=/.test(String(cookie || ''));
        return selfFailure(r.waf
            ? (hasProof
                ? 'WAF отбил запрос даже с пруфом (acw_sc__v2) — пауза 10 мин'
                : 'WAF просит JS-челлендж, а пруфа (acw_sc__v2) у нас нет: открой ЛК кнопкой 🌐 или ⚡ — браузер добудет куку. Пауза 10 мин')
            : 'слишком часто (429), пауза 10 мин');
    }
    if (r.status === 401 || r.status === 403) {
        return selfFailure(`сессия профиля недействительна (HTTP ${r.status})`, { stale: true });
    }
    return selfFailure(`self: HTTP ${r.status}`);
}

// classic-инстансы New-API принимают access-токен в Authorization БЕЗ схемы Bearer.
//
// 🪤 Прокси здесь обязателен наравне с apiFetch: это единственный оставшийся путь, которым
// запрос аккаунта мог уйти мимо туннеля. Один такой промах показывает панели два адреса в
// одном сеансе — сигнал заметнее, чем общий IP, ради ухода от которого пул и заводили.
async function apiFetchRawAuth(host, pathQuery, token, request = {}) {
    const url = `https://${host}${pathQuery}`;
    const headers = {
        'accept': 'application/json',
        'user-agent': UA,
        'referer': `https://${host}/console`,
        'authorization': token,
    };
    const parse = async (res, viaProxy) => {
        let json = null, text = null;
        try { text = await res.text(); json = text ? JSON.parse(text) : null; } catch {}
        return { status: res.status, ok: res.ok, json, text,
            waf: wafBlocked(res, text), viaProxy: !!viaProxy };
    };
    return directFirstRequest({
        ...request, host,
        direct: async () => parse(await fetch(url, {
            method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        }), false),
        viaProxy: async proxy => parse(await PROXY.fetchVia(proxy, url, {
            method: 'GET', headers, timeoutMs: TIMEOUT_MS,
        }), true),
    });
}

// Выпуск долгоживущего access-токена аккаунта (classic-инстансы: GET /api/user/token).
// ВНИМАНИЕ: перезатирает прежний access-токен аккаунта. Провал мягкий — вызывающая
// сторона просто продолжает ходить куками.
async function mintAccessToken({ host, profileDir, userId = null }) {
    try {
        if (authKind(host) === 'jwt') return { ok: false, error: 'jwt-инстанс: access-токен берётся через refresh' };
        const cookies = readProfileCookies(profileDir);
        const cookie = cookieHeaderFor(cookies, host);
        if (!cookie) return { ok: false, error: 'нет куки' };
        const sess = cookies.find(c => (c.host === host || c.host.endsWith('.' + host)) && c.name === 'session');
        const uid = userId || (sess ? sessionUserId(sess.value) : null);
        if (!uid) return { ok: false, error: 'нет user id' };
        const r = await apiFetch(host, '/api/user/token', { cookie, userId: uid });
        const tok = r.json && (r.json.data || r.json.message);
        if (r.status === 200 && typeof tok === 'string' && tok.length >= 16) return { ok: true, token: tok };
        return { ok: false, error: `HTTP ${r.status}` };
    } catch (e) { return { ok: false, error: e.message }; }
}

// ──────────────────── ключи аккаунта (для связки профиль ↔ запись) ────────────────────

// GET /api/token/ отдаёт ключ ЗАМАСКИРОВАННЫМ (sk-78xp******), поэтому полный
// ключ раскрываем отдельным POST /api/token/<id>/key — как getTokenKey
// в helpcoder/lib/helpcoder-api.js. Нужно только для сопоставления, не для баланса.
async function listAccountKeys({ host, profileDir, userId = null, reveal = true }) {
  try {
    return await listAccountKeysInner({ host, profileDir, userId, reveal });
  } catch (e) {
    // Сетевые обрывы к шлюзу — обычное дело; наверх отдаём как результат, а не как
    // исключение, иначе сопоставление профилей падает целиком из-за одного аккаунта.
    return { ok: false, error: (e.cause && e.cause.code) || e.message, keys: [] };
  }
}

async function listAccountKeysInner({ host, profileDir, userId, reveal }) {
    const kind = authKind(host);
    const jar = loadJar();
    const jarK = jarKey(host, profileDir);
    const cookie = effectiveCookieHeader(host, profileDir, jar);
    if (!cookie) return { ok: false, error: cookieFailReason(profileDir, host), keys: [] };

    let auth;
    if (kind === 'jwt') {
        const entry = jar[jarK] || {};
        const cachedFresh = entry.access && (!entry.accessExpiresAt || entry.accessExpiresAt - Date.now() > 30_000);
        let token = cachedFresh ? entry.access : null;
        if (!token) {
            const rt = await refreshAccessToken(host, cookie, jar, jarK);
            if (!rt.ok) return { ok: false, error: `refresh: ${rt.error}`, keys: [] };
            token = rt.token;
            const j = loadJar();
            const e = j[jarK] || (j[jarK] = {});
            e.access = token; e.accessExpiresAt = rt.expiresAt || 0; e.updatedAt = new Date().toISOString();
            saveJar(j);
        }
        auth = { bearer: token };
    } else {
        const cookies = readProfileCookies(profileDir);
        const sess = cookies.find(c => (c.host === host || c.host.endsWith('.' + host)) && c.name === 'session');
        const uid = userId || (sess ? sessionUserId(sess.value) : null);
        if (!uid) return { ok: false, error: 'нет user id', keys: [] };
        auth = { cookie, userId: uid };
    }

    const r = await apiFetch(host, '/api/token/?p=0&size=50', auth);
    if (r.status !== 200 || !r.json) return { ok: false, error: `token list HTTP ${r.status}`, keys: [] };
    const d = r.json.data || {};
    const items = Array.isArray(d) ? d : (d.items || d.records || []);
    const keys = [];
    for (const it of items) {
        // Инстансы ведут себя по-разному: agentrouter отдаёт в поле key ПОЛНЫЙ ключ
        // (только без префикса sk-), gorouter — замаскированный вида sk-78xp******.
        // Раскрывающий POST есть не везде, поэтому дёргаем его лишь когда реально
        // видим звёздочки, иначе зря шлём запрос (и получаем пустоту).
        const raw = it.key ? String(it.key) : '';
        const masked = !raw || raw.includes('*');
        let full = null;
        if (raw && !masked) {
            full = raw.startsWith('sk-') ? raw : 'sk-' + raw;
        } else if (reveal) {
            try {
                const rr = await apiFetch(host, `/api/token/${encodeURIComponent(it.id)}/key`, { method: 'POST', ...auth });
                const k = rr.json && rr.json.data && (rr.json.data.key || rr.json.data);
                if (k && typeof k === 'string') full = k.startsWith('sk-') ? k : 'sk-' + k;
            } catch {}
        }
        keys.push({ id: it.id, name: it.name, key: full, masked: masked ? raw : null });
    }
    return { ok: true, keys };
}

// Произвольный запрос аккаунта через ЕГО прокси. Нужен тем вызывающим, что ходят к шлюзу
// мимо accountSelf — прежде всего `/dashboard/billing/usage` в transparent-proxy.js.
//
// 🪤 Без этой обёртки получалась асимметрия: точный баланс шёл через туннель, а расход по
// ключу — напрямую. В рамках ОДНОГО чека панель видела бы два разных адреса у одного
// аккаунта; это заметнее, чем общий IP, ради ухода от которого пул и заводили.
//
// Контракт ответа тот же, что у apiFetch: { status, ok, json, text }. Отказ прокси не
// прячется в текст, а помечается `proxyError` — вызывающий обязан отличать «шлюз ответил
// плохо» от «идти было НЕ через что».
async function accountFetch({ host, accountId = null, profileDir = null, url, options = {}, force = false }) {
    if (!host) return { ok: false, status: 0, error: 'host обязателен', proxyError: false };
    if (!url) return { ok: false, status: 0, error: 'url обязателен', proxyError: false };

    const { method = 'GET', headers = {}, body = null, timeoutMs = TIMEOUT_MS } = options || {};
    const h = { 'accept': 'application/json', 'user-agent': UA, ...headers };
    const payload = body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    if (payload != null && !h['content-type'] && !h['Content-Type']) h['content-type'] = 'application/json';
    const parse = async (res, viaProxy) => {
        let json = null, text = null;
        try { text = await res.text(); json = text ? JSON.parse(text) : null; } catch {}
        return { status: res.status, ok: res.ok, json, text,
            waf: wafBlocked(res, text), viaProxy: !!viaProxy };
    };
    return directFirstRequest({
        host, accountId, profileDir, force,
        direct: async () => parse(await fetch(url, {
            method, headers: h, body: payload, redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        }), false),
        viaProxy: async proxy => parse(await PROXY.fetchVia(proxy, url, {
            method, headers: h, body: payload, timeoutMs,
        }), true),
    });
}

module.exports = {
    QUOTA_PER_UNIT_DEFAULT, HOST_AUTH, authKind,
    profileAesKey, warmAesKeys, readProfileCookies, cookieHeaderFor, githubLogin,
    cookieBackendReady, cookieFailReason, cookieDbLocked, cookieDbPath,
    writeProfileCookies, syncJarToProfile,
    sessionUserId, userIdFromUsername,
    quotaPerUnit, quotaToUsd, statusMeta, usdToLocal, hostGate,
    loadJar, saveJar, jarKey, effectiveCookieHeader, putJarCookies,
    accountSelf, refreshAccessToken, mintAccessToken, listAccountKeys,
    accountProxy, accountFetch, proxyGate,
    SELF_FAILURE_KINDS, classifySelfFailure,
};
