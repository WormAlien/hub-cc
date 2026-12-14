#!/usr/bin/env node
'use strict';
// check-openmo-surface.js — регресс на вкладку OpenMo (sub2api на openmo.dev).
//
// Зачем. OpenMo — НЕ New API: панель sub2api, баланс читается `/v1/usage`, ключ
// создаётся `POST /api/v1/keys`, вход только OAuth. Классы ошибок, которые здесь
// дорого стоят:
//   1. Баланс смотрит в мёртвую New-API-ручку — цифры нет ни одной ветвью, авторотация
//      мертва по построению (класс artbloom 28.09, talos 03.12).
//   2. Префикс `om` уже занят legacy-провайдером `omniroute` — инструмент принял бы
//      ЧУЖИЕ `omLoad`/`omSave` за «уже на месте», и вкладка молча читала бы чужой пул
//      и ходила на localhost:20128 (живой случай 14.12.2026, до боя пойман чтением).
//   3. Кнопка 🐙 без `autoOnboarding` не запускает provision — «автовход» превращается
//      в «открой окно и войди сам».
//   4. Ключ создаётся без группы — инференс отвечает «модель недоступна» (класс Xingchi).
//   5. Комментарии клона несут факты эталона («каждый четвёртый 403») — вкладка врёт
//      о своём шлюзе молча.
//
// Запуск: node tools/check-openmo-surface.js

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PROXY = path.join(ROOT, 'routing', 'transparent-proxy.js');
const DASH = path.join(ROOT, 'routing', 'proxy-dashboard.html');
const SESSION = path.join(ROOT, 'openmo', 'open-session.js');
const CONFIG = path.join(ROOT, 'tools', 'gateways.config.json');
const MODELMAP = path.join(ROOT, 'routing', 'openmo-modelmap.json');
const KEEPCFG = path.join(ROOT, 'routing', 'keepalive-config-20199.json');
const LIFECYCLE = path.join(ROOT, 'routing', 'lifecycle.js');

let pass = 0;
const fails = [];
const ok = n => { pass += 1; console.log(`  \x1b[32m✓\x1b[0m ${n}`); };
const bad = (n, why) => { fails.push(`${n}: ${why}`); console.log(`  \x1b[31m✗\x1b[0m ${n}\n      ${why}`); };
const t = (n, fn) => { try { const r = fn(); if (r === true || r === undefined) ok(n); else bad(n, String(r)); } catch (e) { bad(n, e.message); } };

const proxy = fs.readFileSync(PROXY, 'utf8');
const dash = fs.readFileSync(DASH, 'utf8');
const session = fs.readFileSync(SESSION, 'utf8');
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));

function blockOf(src, startMarker, endMarker = '\n}') {
    const i = src.indexOf(startMarker);
    if (i < 0) return '';
    const j = src.indexOf(endMarker, i);
    return j < 0 ? '' : src.slice(i, j);
}

// Код без комментариев: часть утверждений ниже проверяет, что вызов НЕ делается, а в
// пояснительных комментариях мёртвая ручка законно упоминается как «сюда не ходим».
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

console.log('\n1. Конфиг и префикс');
t('вкладка заведена с префиксом opm (om занят ominroute)', () => {
    const g = cfg.openmo;
    if (!g) return 'нет записи openmo в gateways.config.json';
    if (g.p !== 'opm') return `p=${g.p}, ожидался opm (om занят legacy-omniroute)`;
    if (g.PORT !== 20199) return `PORT=${g.PORT}`;
    if (g.customPanel !== true) return 'customPanel не выставлен: площадка не New API';
    if (g.anthropic !== true) return 'anthropic не выставлен: /v1/messages нативный';
    return true;
});
t('префикс ominroute не переиспользован функциями OpenMo', () => {
    // 🪤 Живая грабля: `omLoad`/`omSave`/`omBalance` уже существуют у ominroute,
    // а инструмент считает точку «уже на месте» по иголке. Если OpenMo снова сядет
    // на `om`, он читает ЧУЖОЙ пул (`omniroute-sessions.json`).
    if (/const OPM_SESSIONS_FILE = path\.join\(__dirname, 'omniroute-sessions\.json'\)/.test(proxy)) return 'OpenMo указывает на пул ominroute';
    if (/base_url: 'http:\/\/localhost:20128\/v1'/.test(blockOf(proxy, 'openmo: {', '\n    },'))) return 'openmo BACKENDS смотрит на localhost:20128';
    return true;
});
t('у OpenMo свои объявления, не чужие', () => {
    const need = ['function opmLoad', 'function opmSave', 'async function opmProbe',
        'async function opmBalance', 'const OPM_SESSIONS_FILE', 'const OPM_ACTIVE_KEY_FILE'];
    const miss = need.filter(n => !proxy.includes(n));
    return miss.length ? `нет: ${miss.join(', ')}` : true;
});

console.log('\n2. Баланс — sub2api, не New API');
t('opmBalance читает /v1/usage и не зовёт newapiBalance', () => {
    const fn = stripComments(blockOf(proxy, 'async function opmBalance('));
    if (!fn) return 'нет opmBalance';
    if (/return newapiBalance\(/.test(fn)) return 'opmBalance делегирует в newapiBalance (мёртвая ручка)';
    if (!/openmo\.dev\/v1\/usage/.test(fn)) return 'opmBalance не ходит в /v1/usage';
    if (/dashboard\/billing\/usage/.test(fn)) return 'opmBalance содержит мёртвую New-API-ручку';
    return true;
});
t('opmBalance уважает isValid:false как dead', () => {
    const fn = blockOf(proxy, 'async function opmBalance(');
    return /isValid === false/.test(fn) ? true : 'нет проверки isValid';
});
t('opmBalance в реестре денежных шлюзов', () => {
    return /opm: \{ tag: 'openmo'[^}]*balanceFn: opmBalance/.test(proxy) ? true : 'MONEY_GW.opm не заведён';
});

console.log('\n3. Автовход и ключ');
t('маршрут session/open принимает provision', () => {
    const fn = blockOf(proxy, 'async function handleOpmSessionOpen(');
    if (!fn) return 'нет handleOpmSessionOpen';
    return /wantMode === 'provision'/.test(fn) ? true : 'provision отбрасывается — автовход не запустится';
});
t('фронт помечает вкладку autoOnboarding', () => {
    const m = dash.match(/opm: \{[^\n]*\},/);
    if (!m) return 'нет записи opm в NEWAPI_SEED_PROV';
    return /autoOnboarding: true/.test(m[0]) ? true : 'без autoOnboarding кнопка 🐙 не идёт в provision';
});
t('open-session.js синтаксически валиден и знает provision', () => {
    new vm.Script(session, { filename: 'open-session.js' });
    if (!/mode === 'provision'/.test(session)) return 'нет ветки provision';
    if (!/POST', '\/api\/v1\/keys'|'POST', "\/api\/v1\/keys"/.test(session)) return 'ключ не создаётся через POST /api/v1/keys';
    return true;
});
t('ключ создаётся, а не угадывается: переиспользование по имени', () => {
    // Повторный provision обязан НЕ плодить дубли (класс ensurePanelKey у FreeGG).
    if (!/GET', '\/api\/v1\/keys\?page=/.test(session)) return 'нет чтения списка ключей перед созданием';
    if (!/reused: true/.test(session)) return 'нет переиспользования существующего ключа';
    return true;
});
t('группа берётся из панели, а не из воздуха', () => {
    if (!/groups\/available/.test(session)) return 'группа не читается';
    if (!/group_id/.test(session)) return 'group_id не передаётся при создании ключа';
    return true;
});
t('капча площадки обрабатывается, а не игнорируется', () => {
    // 🔴 Площадка ВКЛЮЧИЛА Turnstile 14.12.2026 вечером (`turnstile_enabled: true`,
    // днём в тот же день было false). Виджет Cloudflare стоит перед кнопками OAuth:
    // без ожидания «Continue with GitHub» серая, клик уходит в пустоту, прогон висит.
    // Класс ошибки: код написан по утреннему замеру и молча разошёлся с площадкой.
    if (!/function waitForTurnstile/.test(session)) return 'нет ожидания капчи площадки';
    if (!/Verification failed/.test(session)) return 'нет ветки перезагрузки при упавшем челлендже';
    if (!/await waitForTurnstile\(/.test(session)) return 'waitForTurnstile объявлен, но не вызывается';
    if (!/--disable-blink-features=AutomationControlled/.test(session)) {
        return 'нет флага AutomationControlled — виджет считает браузер автоматическим и падает';
    }
    // 🔴 Главная причина провала 14.12.2026 была не в AutomationControlled, а в
    // `--no-sandbox`: Playwright ставит его САМ, когда `chromiumSandbox !== true`
    // (исходник playwright-core: `if (options.chromiumSandbox !== true) push('--no-sandbox')`).
    // Chromium рисует баннер «неподдерживаемый флаг --no-sandbox», и Cloudflare валит
    // челлендж. Без этой строки капча вернётся молча.
    if (!/chromiumSandbox:\s*true/.test(session)) {
        return 'chromiumSandbox не включён — Playwright добавит --no-sandbox и Turnstile упадёт';
    }
    return true;
});
t('вход идёт в OAuth-ручку, а не в форму с капчей', () => {
    // 🔴 Главный урок 14.12.2026. Капча площадки стоит на форме /login и закрывает кнопки
    // OAuth — а сама ручка `/api/v1/auth/oauth/github/start` капчей НЕ закрыта и сразу
    // отдаёт 302 на github.com. Значит, входить надо ею. Виджет Turnstile живёт в закрытом
    // shadow DOM: кликнуть по нему из Playwright НЕЛЬЗЯ (проверено пробой), поэтому
    // «пройти капчу автоматически» — тупик, а ручка — штатный вход.
    if (!/const OAUTH_START = `\$\{PANEL_ORIGIN\}\/api\/v1\/auth\/oauth\/github\/start`/.test(session)) {
        return 'нет прямой ручки OAuth-входа';
    }
    if (!/await startGithubOauth\(page\)/.test(session)) return 'startGithubOauth не вызывается в provision';
    // Ручка обязана идти ПЕРВОЙ, а ожидание капчи — фолбэком после неё.
    const oauthAt = session.indexOf('let entered = await startGithubOauth(page);');
    const gateAt = session.indexOf('const gate = await waitForTurnstile(page);');
    if (oauthAt < 0) return 'OAuth-ручка не первая в цепочке входа';
    if (gateAt > 0 && gateAt < oauthAt) return 'капча ждётся РАНЬШЕ OAuth-ручки — вход снова упрётся в Turnstile';
    return true;
});
t('провал «вход не подтвердился», пока идёт OAuth — это успех', () => {
    // 🪤 После пароля и 2FA GitHub уводит вкладку на openmo.dev (коллбэк). `fillGithubLogin`
    // видит «ушли с github.com» и возвращает wall 'origin' — то есть ОТКАЗ по форме, хотя
    // вход как раз удался. Живой прогон 14.12.2026: «вход не подтвердился за 61 с» при
    // уже выданном токене. Признак успеха — вкладка площадки в контексте.
    if (!/panelReached/.test(session)) return 'нет распознавания возврата на площадку как успеха';
    if (!/via: 'callback'/.test(session)) return 'возврат после OAuth не помечен успехом';
    return true;
});
t('регистрация после OAuth: площадка требует пароль', () => {
    // 🔴 Без этого шага токена не будет ВООБЩЕ: площадка показывает «Complete Registration»
    // и просит задать пароль, хотя GitHub-вход уже прошёл (живой скриншот 14.12.2026).
    if (!/async function completeRegistration/.test(session)) return 'нет шага завершения регистрации';
    if (!/Complete Registration/.test(session)) return 'шаг не ищет кнопку Complete Registration';
    if (!/await completeRegistration\(/.test(session)) return 'completeRegistration не вызывается';
    if (!/function panelPasswordFor/.test(session)) return 'нет источника пароля панели';
    return true;
});
t('закрытое окно не роняет прогон исключением', () => {
    // 🪤 `waitForTimeout` на закрытой странице БРОСАЕТ, и процесс умирал с кодом 1
    // (`Target page... closed`), хотя окно просто закрыли. Живой случай 14.12.2026.
    if (!/page\.isClosed\(\)/.test(session)) return 'нет проверки закрытого окна';
    if (/await page\.waitForTimeout\(700\);/.test(session)) return 'waitForTimeout без .catch — упадёт на закрытом окне';
    return true;
});
t('рефка — форма площадки /register?aff=', () => {
    return /register\?aff=\$\{encodeURIComponent\(own\)\}/.test(session) ? true : 'реф-ссылка не той формы';
});

console.log('\n4. Порт, каталог, тир-карта');
t('keepalive :20199 без параллельных дублей', () => {
    const j = JSON.parse(fs.readFileSync(KEEPCFG, 'utf8'));
    return j.maxHedges === 0 ? true : `maxHedges=${j.maxHedges}, новая вкладка стартует без дублей`;
});
t('порт объявлен в lifecycle', () => {
    const lc = fs.readFileSync(LIFECYCLE, 'utf8');
    return /port: 20199, name: 'OpenMo keepalive'/.test(lc) ? true : 'нет в children()';
});
t('тир-карта смотрит на живые модели каталога', () => {
    const mm = JSON.parse(fs.readFileSync(MODELMAP, 'utf8'));
    const allowed = new Set(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash',
        'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214']);
    const bad = Object.entries(mm).filter(([, v]) => !allowed.has(v));
    if (bad.length) return `в каталоге площадки нет: ${bad.map(([k, v]) => `${k}→${v}`).join(', ')}`;
    if (!mm.opus || !mm.sonnet || !mm.haiku) return 'пустой тир';
    return true;
});

console.log('\n5. Комментарии не врут о площадке');
t('нет утверждения «у openmo каждый четвёртый 403»', () => {
    // Фраза как таковая законна, когда сказано, что это факт ЭТАЛОНА и к OpenMo не
    // относится. Запрещено присваивать её самому openmo.
    const hit = proxy.match(/(?:у|У)\s+openmo[^\n]{0,80}(?:каждый|КАЖДЫЙ)\s+(?:четвёртый|ЧЕТВЁРТЫЙ)/);
    return hit ? `факт эталона присвоен OpenMo: «${hit[0]}»` : true;
});
t('шапка вкладки называет свой каталог, не эталонный', () => {
    const m = dash.match(/<p class="text-sm text-muted mt-1">ключи <code[^>]*>openmo\.dev[\s\S]*?<\/p>/);
    if (!m) return 'шапка не найдена';
    if (/23 модели|gpt-6\.1-sol|только <code[^>]*>\/v1\/responses/.test(m[0])) return 'шапка несёт факты эталона';
    // 🔴 «капчи нет» — протухший факт: площадка включила Turnstile 14.12.2026 вечером.
    if (/капчи нет/.test(m[0])) return 'шапка говорит «капчи нет», а площадка включила Turnstile';
    // 🔴 «5 моделей / только deepseek» — тоже протухло: после обновления us.5 каталог вырос
    // до 40 моделей в 7 группах, и Claude-модели в нём ЕСТЬ. Требуем каталог, а не deepseek.
    if (/5 моделей|все <code[^>]*>deepseek/.test(m[0])) return 'шапка описывает утренний каталог (5 моделей deepseek)';
    // Шапка обязана называть объём каталога и хотя бы одну не-deepseek группу.
    return /40 модел|Claude/.test(m[0]) ? true : 'шапка не называет реальный каталог площадки';
});
t('инлайн-скрипты дашборда компилируются', () => {
    const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let m, i = 0;
    while ((m = re.exec(dash))) { i += 1; new vm.Script(m[1], { filename: 'inline-' + i }); }
    return i > 0 ? true : 'инлайн-скриптов не найдено';
});

console.log(`\n${fails.length ? '\x1b[31m' : '\x1b[32m'}Итого: ${pass} пройдено, ${fails.length} провалено\x1b[0m`);
if (fails.length) { console.log(fails.map(f => ' - ' + f).join('\n')); process.exit(1); }
