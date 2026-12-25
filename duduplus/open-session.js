// duduplus/open-session.js
//
// Открывает видимый Chromium с ПЕРСОНАЛЬНЫМ ПРОФИЛЕМ аккаунта duduplus
// (полный профиль на диск: история, куки, localStorage, сессии).
//
// Панель — New API (duduplus.cv), регистрация по email (github_oauth:false —
// GitHub-входа нет). Флоу площадки: email + код из Telegram-бота, приветственный
// промокод 100 积分 на странице «兑换» (/redeem), ежедневный чекин 100 积分
// (граница суток Asia/Shanghai). Баланс вкастера читается ключом из GET /v1/usage
// (см. duBalance в transparent-proxy.js), поэтому куки панели здесь не обязательны —
// окно нужно для регистрации, промокода и чекина руками.
//
// Сценарий:
//   1. В дашборде добавляешь аккаунт (email, ключ можно оставить пустым), жмёшь
//      🌐 «Открыть браузер».
//   2. Открывается Chromium с профилем duduplus/profiles/<label>/.
//   3. Ключа ещё нет → открывается панель на регистрацию (email + код из TG-бота).
//      Ключ уже вписан → открывается та же панель (баланс / чекин).
//   4. В консоли duduplus возьми API-ключ и вставь его в аккаунт кнопкой 🔑
//      на дашборде (или впиши сразу при добавлении).
//   5. Профиль сохраняется автоматически — при следующих открытиях duduplus уже залогинен.
//
// Использование:
//   node duduplus/open-session.js <label> [register|console|auto]
//     label — имя профиля (папка duduplus/profiles/<label>/)
//     режим — register: регистрация (аккаунта ещё нет),
//             console:  страница баланса (ключ уже есть),
//             auto (по умолчанию): чистый профиль = register, иначе console.
//
// Код возврата 0 = профиль открыт и закрыт человеком.

const { chromium } = require('playwright');
const { raiseBrowserWindow } = require('../routing/lib/focus-window.js');
const fs = require('fs');
const path = require('path');

const PANEL = 'https://duduplus.cv';           // панель: регистрация, «兑换» (промокод), чекин
const PROFILES_DIR = path.join(__dirname, 'profiles');
const SESSIONS_DIR = path.join(__dirname, 'sessions');

const labelArg = process.argv[2];
const label = (labelArg || `session_${Date.now()}`).replace(/[^\w-]/g, '_');
const mode = String(process.argv[3] || 'auto'); // register | console | auto
const profileDir = path.join(PROFILES_DIR, label);

// Первый ли запуск профиля: нет файла Default/Preferences → чистый профиль, ждём регистрацию.
function isFreshProfile() {
  try {
    return !fs.existsSync(path.join(profileDir, 'Default', 'Preferences'));
  } catch { return true; }
}

async function main() {
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const fresh = isFreshProfile();

  console.log('🚀 Запускаю Chromium (видимый режим)…');
  console.log(`📂 профиль аккаунта: ${profileDir} · ${fresh ? 'чистый (нужна регистрация)' : 'уже есть (сохранённый)'}`);

  // launchPersistentContext держит профиль открытым и пишет на диск всё сам.
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: null,                 // без него страница запирается в 1280×800 и не тянется
    // Разрешаем расширения в окне и берём системный Chrome — Chrome Web Store
    // ставит расширения только в него, не в комплектный Chromium.
    channel: 'chrome',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--window-size=600,1000', '--disable-blink-features=AutomationControlled'],
  });

  const page = context.pages()[0] || await context.newPage();
  await page.bringToFront();
  raiseBrowserWindow(); // bringToFront поднимает только вкладку — окно ОС наверх выносит WinAPI

  const wantRegister = mode === 'register' ? true
    : mode === 'console' ? false
    : fresh;                                   // 'auto': чистый профиль = регистрация

  await page.goto(PANEL, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForTimeout(1500);

  console.log(wantRegister
    ? '⚠️  Регистрируйся по email (код придёт из Telegram-бота), затем введи промокод 100 积分 на странице «兑换» и отметь ежедневный чекин.'
    : '✅ Профиль восстановлен (duduplus). Баланс / чекин на открывшейся панели.');
  console.log('   Браузер открыт — закрой когда закончишь (Ctrl+C или крестик окна).');

  // Держим браузер открытым, пока человек его не закроет: на exit дашборд пересчитает
  // баланс (newapiRecheckAfterLk в handleDuSessionOpen).
  await new Promise(resolve => context.on('close', resolve));
}

main().catch(err => {
  console.error('❌ Ошибка:', err.message);
  process.exit(1);
});