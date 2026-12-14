// github/harvest-session.js
//
// Снимает GitHub-сессию из ЛЮБОГО профиля Chromium в формате Playwright storageState
// и пишет её в указанный файл.
//
// Отличие от <provider>/share-session.js: тот умеет только свой профиль по label
// (tabi/profiles/<label>), а сессия нужного GitHub-аккаунта может лежать в профиле
// любого модуля — поэтому здесь принимаем путь целиком.
//
// Использование:
//   node github/harvest-session.js <profileDir> <outFile>
//
// Зачем через Playwright, а не чтением БД профиля: атрибуты кук
// (path/secure/httpOnly/sameSite/expires) в storageState приходят от самого Chromium.
// Синтезировать их нельзя — среди семи GitHub-кук есть __Host-user_session_same_site,
// а __Host--префикс требует Secure + Path=/ + host-only, и Chromium отвергнет куку,
// собранную неправильно.
//
// Профиль открывается headless. Если он занят открытым браузером — Playwright падает,
// ловим и выходим с понятным кодом (заодно это и есть проверка занятости).
//
// Живость сессии проверяем ЗДЕСЬ ЖЕ, навигацией на /settings/profile, и это единственное
// допустимое место для такой проверки. Сырым https.request с самодельным User-Agent
// ходить нельзя: 2026-08-19 три сессии (impeccableso, serpentinesep, lankymapping) после
// такой «проверки» получили от GitHub 302 → /login, то есть были погашены как угон, а два
// аккаунта, которых проба не касалась, остались живы. Здесь UA настоящий, браузерный —
// GitHub видит обычный визит. Плюс запуск профиля всё равно нужен для снимка, так что
// проверка ничего не стоит.
//
// Коды возврата: 0 = снимок сохранён и подтверждён живым, 2 = профиль занят,
// 3 = заселять нечем (в профиле нет куки user_session), 4 = снимок сохранён, но
// живость НЕ подтверждена (settings увёл на /login). Код 4 не блокирует заселение:
// вход в аккаунт (панельный OAuth) либо молча переавторизует по этой user_session,
// либо попросит логин у человека — и тот же логин через gh-live-capture обновит снимок.
// Хардблок на непроверенной сессии отбирал у владельца ровно этот шаг восстановления.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const profileDir = process.argv[2];
const outFile = process.argv[3];

if (!profileDir || !outFile) {
  console.error('❌ Использование: node github/harvest-session.js <profileDir> <outFile>');
  process.exit(1);
}
if (!fs.existsSync(profileDir)) {
  console.error(`❌ Профиля нет на диске: ${profileDir}`);
  process.exit(1);
}

const SNAP_DELAY_MS = Number(process.env.SNAP_DELAY_MS || 2000);
// Страница настроек требует авторизации: анонима она уводит на /login. Дешёвый и точный
// индикатор «сессия ещё жива», и в отличие от корня github.com не отдаёт 200 всем подряд.
const CHECK_URL = 'https://github.com/settings/profile';

// Фильтр на github.com — ОБЯЗАТЕЛЕН, не косметика.
//
// Профиль-источник почти всегда принадлежит какому-то провайдеру, и его собственные
// куки (session / new_api_refresh) в снимке не нужны: в лучшем случае они утекут в
// чужой профиль, в худшем — если источник с ТОГО ЖЕ хоста, куда заселяем, — залогинят
// нас в УЖЕ СУЩЕСТВУЮЩИЙ аккаунт вместо создания нового.
function isGithubDomain(domain) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase();
  return d === 'github.com' || d.endsWith('.github.com');
}
function isGithubOrigin(origin) {
  try { return isGithubDomain(new URL(origin).hostname); } catch { return false; }
}


// Куки GitHub из БД профиля — в формате, который примет `context.addCookies`.
//
// Зачем это здесь. `user_session` у GitHub бывает СЕССИОННОЙ (без срока). Chromium
// кладёт её в БД, но новый контекст Playwright сессионные куки не восстанавливает:
// на macOS из-за этого харвест всегда выходил кодом 3 при живой куке в профиле —
// заселение не работало вовсе, а в индексе профиль числился «с сессией».
// Атрибуты берём из самой БД (is_secure/is_httponly/path/samesite), а не придумываем:
// для `__Host-` кук неверные атрибуты означают молчаливый отброс.
function cookiesFromProfileDb(dir) {
  try {
    const nac = require('../routing/lib/newapi-account');
    const rows = nac.readProfileCookies(dir, { attrs: true });
    const sameSite = { strict: 'Strict', no_restriction: 'None' };
    return rows
      .filter(c => isGithubDomain(c.host) && c.value)
      .map(c => ({
        name: c.name,
        value: c.value,
        domain: c.host,                       // без точки = host-only, как у __Host-
        path: c.path || '/',
        expires: Number(c.expires) > 0 ? Math.round(Number(c.expires) / 1000) : -1,
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
        sameSite: sameSite[c.sameSite] || 'Lax',
      }));
  } catch { return []; }
}

async function main() {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  console.log(`📸 Снимаю GitHub-сессию из профиля: ${profileDir}`);

  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: { width: 1280, height: 800 },
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (e) {
    const msg = String(e.message || '');
    if (/lock|in use|already open|profile/i.test(msg)) {
      console.error(`❌ Профиль занят: ${msg}`);
      console.error('    Похоже, браузер этого профиля открыт. Закрой его и попробуй снова.');
      process.exit(2);
    }
    throw e;
  }

  try {
    const page = context.pages()[0] || await context.newPage();

    // Сначала живость, потом снимок: мёртвую сессию кешировать нельзя — заселим ею
    // профиль, браузер откроется и снова попросит пароль, а причина будет не видна.
    // Живость settings-страницы — ВЕРДИКТ, а не блокировка. Мёртвой её делает /login,
    // но заселять снимок всё равно можно (см. заголовок про код 4): вход в аккаунт
    // сам оживит сессию, а хардблок этот шаг отбирал.
    const liveSession = async () => {
      try {
        return (await context.cookies('https://github.com')).some(c => c.name === 'user_session' && c.value);
      } catch { return false; }
    };
    const visit = async () => {
      await page.goto(CHECK_URL, { waitUntil: 'domcontentloaded' }).catch(e => {
        console.log(`⚠️  навигация не задалась: ${e.message}`);
      });
      return {
        verified: !/\/login/.test(page.url()),
        login: await page.evaluate(() => {
          const m = document.querySelector('meta[name="user-login"]');
          if (m && m.content) return m.content;
          const el = document.querySelector('[data-login]');
          return el ? el.getAttribute('data-login') : null;
        }).catch(() => null),
      };
    };

    let { verified, login: pageLogin } = await visit();

    // Браузер сессионную куку не поднял — значит берём её из БД профиля и заходим ещё раз.
    if (!await liveSession()) {
      const fromDb = cookiesFromProfileDb(profileDir);
      if (fromDb.length) {
        await context.addCookies(fromDb).catch(e => {
          console.log(`⚠️  куки из БД не принялись: ${e.message}`);
        });
        console.log(`   сессия взята из БД профиля (${fromDb.length} кук)`);
        await new Promise(r => setTimeout(r, 500));
        ({ verified, login: pageLogin } = await visit());
      }
    }

    console.log(verified ? `🔓 сессия жива${pageLogin ? ` (${pageLogin})` : ''}`
                         : '⚠️  settings увёл на /login — живость не подтверждена, снимаю снимок как непроверенный');

    // Даём Chromium'у досинхронизировать банку кук после навигации.
    await new Promise(r => setTimeout(r, SNAP_DELAY_MS));
    const state = await context.storageState();

    const cookies = (state.cookies || []).filter(c => isGithubDomain(c.domain));
    const origins = (state.origins || []).filter(o => isGithubOrigin(o.origin));

    const login = pageLogin || (cookies.find(c => c.name === 'dotcom_user') || {}).value || null;
    const hasUserSession = cookies.some(c => c.name === 'user_session' && c.value);

    const dropped = (state.cookies || []).length - cookies.length;
    console.log(`   github-кук: ${cookies.length} (отброшено чужих: ${dropped}), origins: ${origins.length}`);
    console.log(`   логин: ${login || '—'} · user_session: ${hasUserSession ? 'есть' : 'НЕТ'}`);

    // Единственный настоящий хардблок: куки user_session нет — заселять физически нечем.
    if (!hasUserSession) {
      console.error('❌ В профиле нет куки user_session — заселять нечем.');
      console.error('    Залогинься в этом аккаунте один раз через вкладку GitHub («Открыть GitHub»).');
      process.exit(3);
    }

    fs.writeFileSync(outFile, JSON.stringify({
      seed: 'github',
      ghLogin: login,
      harvestedAt: new Date().toISOString(),
      verifiedAt: verified ? new Date().toISOString() : null,
      unverified: !verified,
      source: profileDir,
      cookies, origins,
    }, null, 2) + '\n', 'utf8');

    console.log(`✅ Снимок сохранён${verified ? '' : ' (НЕ подтверждён — вход попросит логин и оживит сессию)'}: ${outFile}`);
    process.exit(verified ? 0 : 4);
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch(err => {
  console.error('❌ Ошибка:', err.message);
  process.exit(1);
});
