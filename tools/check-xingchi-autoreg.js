'use strict';

// Гейт автореги Xingchi: драйвер, обвязка маршрутов, UI и маркеры.
//
// Почему статикой, а не живым прогоном. Живая регистрация стоит реального аккаунта и
// ~20 секунд у площадки, поэтому воротами она быть не может - её место в приёмке по
// требованию владельца. Здесь проверяется то, что ломается МОЛЧА при любой правке:
// маршрут без хендлера, кнопка без функции, разъехавшийся префикс маркера и драйвер,
// который не собирается.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const PROXY = path.join(ROOT, 'routing', 'transparent-proxy.js');
const HTML = path.join(ROOT, 'routing', 'proxy-dashboard.html');
const DRIVER = path.join(ROOT, 'xingchi', 'auto-add.py');

const proxy = fs.readFileSync(PROXY, 'utf8');
const html = fs.readFileSync(HTML, 'utf8');

// ── 1. Драйвер существует и собирается ────────────────────────────────────────
assert.ok(fs.existsSync(DRIVER), 'xingchi/auto-add.py должен существовать');
const py = process.env.PYTHON || 'python';
const ast = spawnSync(py, ['-c', 'import ast,sys;ast.parse(open(sys.argv[1],encoding="utf-8").read())', DRIVER], { encoding: 'utf8' });
assert.equal(ast.status, 0, `драйвер не парсится: ${ast.stderr || ast.error}`);
const driver = fs.readFileSync(DRIVER, 'utf8');
// Маркеры - контракт с обвязкой. Разъехавшийся префикс означает «этап не доезжает до UI».
assert.ok(driver.includes('XC_STAGE '), 'драйвер обязан печатать маркер XC_STAGE');
assert.ok(driver.includes('XC_AUTOADD_RESULT '), 'драйвер обязан печатать маркер XC_AUTOADD_RESULT');
const driverPrefix = (driver.match(/"XC_STAGE "/) ? 'XC_STAGE ' : null);
assert.ok(driverPrefix, 'префикс маркера этапа должен быть "XC_STAGE "');
console.log('PASS драйвер xingchi/auto-add.py существует, парсится и печатает маркеры');

// ── 1b. Turnstile умеет два пути: тихий и с кликом ───────────────────────────
// 🔴 Замер 14.12 вечером: Cloudflare показал `Verify you are human` с чекбоксом, и
// пассивное ожидание токена висело 120 с, хотя виджет был нарисован и ждал клика.
// Утром того же дня клик не требовался - поведение зависит от репутации IP. Гейт
// требует ОБА пути, иначе одна из правок молча вернёт зависание.
assert.ok(/async def solve_turnstile\(/.test(driver), 'ожидание Turnstile вынесено в solve_turnstile');
assert.ok(/mouse\.click\(x, y\)/.test(driver), 'solve_turnstile обязан уметь клик по чекбоксу');
assert.ok(/turnstile-wrapper/.test(driver), 'клик идёт по границам .turnstile-wrapper, а не по DOM внутри iframe');
assert.ok(/token = await solve_turnstile\(page\)/.test(driver), 'регистрация обязана звать solve_turnstile, а не ждать пассивно');
console.log('PASS Turnstile: пассивное ожидание и клик по чекбоксу оба на месте');

// ── 1c. Версия клиента и проверка инференса ──────────────────────────────────
// 🔴 14.12.2026 площадка подняла планку: `codex_cli_rs/0.150.0` -> 403
// client_not_allowed, 0.161.0 -> 200. Версия живёт в трёх местах (драйвер, заголовки
// хаба, конвертер), и разъехавшаяся копия ломает ровно один тракт - молча.
const uaDriver = (driver.match(/codex_cli_rs\/([0-9.]+)/) || [])[1];
const uaHub = (proxy.match(/XC_CLIENT_UA \|\| 'codex_cli_rs\/([0-9.]+)'/) || [])[1];
const converterPath = path.join(ROOT, 'routing', 'xingchi-proxy.js');
const uaConv = fs.existsSync(converterPath)
  ? (fs.readFileSync(converterPath, 'utf8').match(/XC_CLIENT_UA \|\| 'codex_cli_rs\/([0-9.]+)'/) || [])[1]
  : null;
assert.ok(uaDriver, 'драйвер должен задавать UA клиента');
assert.ok(uaHub, 'заголовки хаба должны задавать XC_CLIENT_UA');
assert.equal(uaDriver, uaHub, `UA драйвера (${uaDriver}) и хаба (${uaHub}) должны совпадать`);
if (uaConv) assert.equal(uaDriver, uaConv, `UA драйвера (${uaDriver}) и конвертера (${uaConv}) должны совпадать`);
// Порог замерен: ниже 0.161 площадка отбивает 403 client_not_allowed.
const [major, minor] = uaDriver.split('.').map(Number);
assert.ok(major > 0 || minor >= 161, `UA ${uaDriver} ниже замеренного порога 0.161 - площадка отдаст 403`);

// Проверка ключа обязана доходить до инференса: `/usage` и `/models` отвечают 200
// даже когда сам ответ модели отбит, и без этого в пул попадает мёртвый ключ.
assert.ok(/out\["inference"\]/.test(driver), 'probe_key обязан проверять инференс');
assert.ok(/\/v1\/responses/.test(driver), 'проверка инференса идёт на /v1/responses');
console.log(`PASS версия клиента ${uaDriver} синхронна, проверка ключа доходит до инференса`);

// ── 1d. Инфраструктурный отказ отделён от содержательного ────────────────────
// 🔴 Замер 14.12 23:40: `POST /auth/register` висел 126 с и вернул `524` - Cloudflare
// сдался, бэкенд площадки молчал. Повтор через минуту прошёл. Такой отказ обязан быть
// ПОВТОРЯЕМЫМ (код 7), иначе прогон жжёт попытки как «площадка отказала в регистрации».
assert.ok(/timeout_ms=45000/.test(driver), 'у запросов обязан быть свой таймаут');
assert.ok(/return 7, rec/.test(driver), 'транзиентный отказ регистрации идёт кодом 7');
assert.ok(/reg\["status"\] >= 500/.test(driver), '5xx считается транзиентным, а не отказом площадки');
assert.ok(/code == 7/.test(driver), 'после транзиентного отказа пауза длиннее обычной');
console.log('PASS транзиентный отказ площадки (5xx/таймаут) отделён от отказа регистрации');

// ── 1e. Профиль браузера засевается парой токенов ────────────────────────────
// 🔴 Авторега регистрирует в Camoufox (Firefox), профиля Chromium у аккаунта нет, и
// кнопка 🌐 открывала окно входа - «браузер открывается не залогиненный». Хаб передаёт
// пару в env, скрипт кладёт её в localStorage. 🪤 Одной пары МАЛО: замер 14.12 - SPA
// всё равно уводила на /login, пока не появлялся `auth_user` (объект юзера с числовым id).
const opener = fs.readFileSync(path.join(ROOT, 'xingchi', 'open-session.js'), 'utf8');
assert.ok(/XC_SEED_TOKENS/.test(proxy), 'хаб обязан передавать пару токенов в открытие браузера');
assert.ok(/XC_SEED_TOKENS/.test(opener), 'скрипт профиля обязан читать пару из env');
assert.ok(/auth_user/.test(opener), 'засев обязан писать auth_user, иначе SPA уводит на /login');
assert.ok(/\/auth\/me/.test(opener), 'объект юзера забирается через /auth/me тем же токеном');
// Чтение пула самим скриптом = засев работает без рестарта дашборда (env передаёт прокси,
// а он в памяти). Гейт держит оба пути.
assert.ok(/seedFromPool/.test(opener), 'скрипт обязан уметь взять пару из пула сам');
assert.ok(/xingchi-sessions\.json/.test(opener), 'источник пары - файл пула');
// Проверка «я вошёл» обязана смотреть те же ключи, что пишет засев: первая версия
// смотрела `token`/`user`, которых SPA не использует, и врала «форма входа».
assert.ok(/auth_token`\)/.test(opener) || /'auth_token'/.test(opener), 'проверка входа читает auth_token');
assert.ok(!/localStorage\.getItem\('user'\)/.test(opener), 'проверка не должна опираться на несуществующий ключ user');
console.log('PASS профиль браузера засевается парой токенов и открывается залогиненным');

// ── 1f. Режим регистрации открывает РЕГИСТРАЦИЮ ──────────────────────────────
// 🔴 Жалоба с мака 15.12: «добавляю аккаунт вручную - открывается страница входа».
// Причина двойная: `ref-codes.url()` при пустом коде отдаёт голый ХОСТ, а не null, и
// скрипт открывал корень (SPA уводит на маркетинг, оттуда в Вход). Проверять надо
// наличие кода в ссылке, а без него открывать `/register` явно.
assert.ok(/REGISTER_PLAIN/.test(opener), 'у режима регистрации обязан быть адрес без рефки');
assert.ok(/\[\?&\]aff=\[\^&#/.test(opener), 'реф-ссылка принимается только с непустым кодом');
assert.ok(/const url = \(mode === 'register'\) \? \(refUrl \|\| REGISTER_PLAIN\)/.test(opener),
  'режим register не должен вести на кабинет или корень');
console.log('PASS регистрация открывается даже без реф-кода, а не форма входа');

// ── 2. Маршруты есть и указывают на определённые хендлеры ─────────────────────
for (const [method, url, handler] of [
  ['POST', '/__switch/api/xc/autoreg/start', 'handleXcAutoregStart'],
  ['GET', '/__switch/api/xc/autoreg/status', 'handleXcAutoregStatus'],
  ['POST', '/__switch/api/xc/autoreg/stop', 'handleXcAutoregStop'],
]) {
  const route = new RegExp(`req\\.method === '${method}'\\s*&&\\s*req\\.url === '${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'[^\\n]*${handler}\\(`);
  assert.ok(route.test(proxy), `маршрут ${method} ${url} должен звать ${handler}`);
  assert.ok(new RegExp(`(?:async )?function ${handler}\\(`).test(proxy), `${handler} должен быть объявлен`);
}
// Обвязка обязана читать маркеры, а не человекочитаемые строки лога.
assert.ok(proxy.includes("line.startsWith('XC_STAGE ')"), 'обвязка читает этап из машинного маркера');
assert.ok(proxy.includes("line.startsWith('XC_AUTOADD_RESULT ')"), 'обвязка читает итог из машинного маркера');
// Коды возврата драйвера имеют подписи для человека.
for (const code of ['1', '2', '3', '4', '5', '6', '7']) {
  assert.ok(new RegExp(`\\n\\s+${code}: '`).test(proxy), `код возврата ${code} должен иметь подпись в XC_AUTOADD_FAIL`);
}
console.log('PASS маршруты автореги ведут на объявленные хендлеры и читают машинные маркеры');

// ── 3. UI: элементы есть, функции определены, нет висячих onclick ─────────────
for (const id of ['xc-autoreg-start', 'xc-autoreg-stop', 'xc-autoreg-want', 'xc-autoreg-status',
  'xc-autoreg-log-wrap', 'xc-autoreg-log', 'xc-autoreg-log-err', 'xc-autoreg-stage']) {
  assert.ok(html.includes(`id="${id}"`), `в дашборде должен быть элемент #${id}`);
}
for (const fn of ['xcAutoregStart', 'xcAutoregStatus', 'xcAutoregStop', 'xcAutoregLogHide', 'xcRenderLog', 'xcRenderStage']) {
  assert.ok(new RegExp(`(?:async )?function ${fn}\\(`).test(html), `в дашборде должна быть функция ${fn}`);
  // Достаточно, чтобы функция ГДЕ-ТО вызывалась: цепочка может быть непрямой
  // (кнопка -> xcAutoregStatus -> xcRenderLog), и требовать onclick на каждой -
  // значит запрещать нормальную композицию.
  const calls = [...html.matchAll(new RegExp(`${fn}\\(`, 'g'))].length;
  assert.ok(calls >= 2, `${fn} объявлена, но ниоткуда не зовётся`);
}
// Кнопка запуска обязана быть достижима: вкладка грузит статус, иначе после F5 кнопка
// показывала бы «Авторег» при уже идущем прогоне и второй запуск упирался бы в 409.
assert.ok(/if \(name === 'xingchi'\)[^\n]*xcAutoregStatus\(/.test(html),
  'открытие вкладки обязано подтягивать статус автореги');
// Лог перечитывает таблицу БЕЗ каскада - иначе цикл «статус → перезагрузка → статус».
assert.ok(html.includes('await loadXcSessionsLight()'), 'лог обязан обновлять таблицу лёгким путём');
console.log('PASS UI автореги: элементы, функции и хук вкладки на месте');

// ── 4. Инлайн-JS дашборда парсится целиком ────────────────────────────────────
const inline = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
assert.ok(inline.length > 1000, 'в дашборде должны быть инлайн-скрипты');
new vm.Script(inline, { filename: 'proxy-dashboard.html#inline' });
console.log('PASS инлайн-JS дашборда парсится');

// ── 5. Хранилище сессии и запасной вход ───────────────────────────────────────
// 🔴 Кук у панели НЕТ (замер 14.12), а `refresh` одноразовый. Поэтому мало «сохранить
// сессию»: нужны и пара токенов, и пароль, и автоматический подъём пары по паролю.
assert.ok(proxy.includes('onTokens:'), 'panel-session должен отдавать ротированную пару в пул');
assert.ok(/panel: panelTokens/.test(proxy), '/xc/add должен сохранять пару токенов панели');
assert.ok(driver.includes('"panel": panel') || driver.includes('payload["panel"] = panel'),
  'драйвер должен передавать пару токенов панели в пул');

// Пароль: и в пул, и в драйвере, и как рабочий путь восстановления.
assert.ok(/login: loginCreds/.test(proxy), '/xc/add должен сохранять логин/пароль аккаунта');
assert.ok(driver.includes('login = {"email": email, "password": password}'),
  'драйвер должен передавать логин/пароль в пул');
// 🔴 ПЕРЕЛОГИН ОБЯЗАН БЫТЬ АСИНХРОННЫМ. Первая версия была `spawnSync`, а скрипт внутри
// ходил за записью пула на этот же дашборд - заблокированный event loop не мог ответить,
// и прогон падал по таймауту («xingchi relogin failed: ... timed out»), хотя руками
// скрипт проходил целиком. Гейт держит: async-вызов, креды через env, без spawnSync.
assert.ok(proxy.includes('relogin: account => xcReloginAccount(account)'),
  'panel-session должен получать рабочий перелогин, а не заглушку');
assert.ok(/async function xcReloginAccount\(/.test(proxy), 'перелогин должен быть async-функцией');
assert.ok(!/function xcReloginBlocking\(/.test(proxy), 'синхронная xcReloginBlocking не должна вернуться');
assert.ok(/await xcReloginAccount\(target\)/.test(proxy), 'ручка перелогина обязана await-ить результат');
assert.ok(proxy.includes("'/__switch/api/xc/relogin'"), 'должен быть маршрут ручного перелогина');
assert.ok(/XCP_PASSWORD/.test(proxy) && /XCP_EMAIL/.test(proxy),
  'креды уезжают окружением, а не обратным запросом в хаб');
assert.ok(fs.existsSync(path.join(ROOT, 'xingchi', 'relogin.py')), 'xingchi/relogin.py должен существовать');
assert.ok(/XCP_PASSWORD/.test(fs.readFileSync(path.join(ROOT, 'xingchi', 'relogin.py'), 'utf8')),
  'скрипт перелогина обязан читать пароль из env');
assert.ok(proxy.includes("line.startsWith('XC_RELOGIN_RESULT ')"), 'результат перелогина читается машинным маркером');

// Кнопки в строке: перелогин и креды (логин + пароль).
assert.ok(/function xcRelogin\(/.test(html), 'в дашборде должна быть кнопка перелогина');
assert.ok(/function xcCredBtn\(/.test(html), 'в дашборде должна быть кнопка кредов xcCredBtn');
assert.ok(/xcCredBtn\(s\)/.test(html), 'кнопка кредов должна стоять в строке пула');
assert.ok(/скопировать пароль/.test(html), 'меню кнопки обязано уметь копировать пароль');
console.log('PASS сессия и запасной вход: пара токенов, пароль и автоматический перелогин связаны');
