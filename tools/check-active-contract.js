'use strict';
// Приёмка нового контракта карточки ACTIVE:
//   1. подпись «Баланс», а не «Остатки»;
//   2. баланс = ПУЛ по умолчанию, клик переключает на текущий аккаунт;
//   3. скорость показана ОБОИМИ значениями сразу: «68 · ~54 ток/с»;
//   4. ручка тянет только высоту, горизонтального скролла в сайдбаре нет.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
const OUT = path.join(process.env.TMPDIR || '.', 'active-contract');
const PORT = Number(process.argv[2]) || 8795;

const FEED = {
  ok: true, stale: false,
  providers: [
    {
      id: 'agentrouter', label: 'AgentRouter', balance: '$451.25', unit: null, tone: 'low',
      pool: '$451.25', account: '$6.25', accounts: 7,
      models: [{ name: 'gpt-6.2-sol', rate: 68, avg: 54, samples: 5 }],
    },
    {
      id: 'premier', label: 'Premier', balance: '71%', unit: 'квота', tone: null,
      pool: '71%', account: '71%', accounts: 1,
      models: [{ name: 'claude-opus-4-8', rate: 31, avg: 28, samples: 3 }],
    },
    {
      id: 'uncensoredlabs', label: 'UncensoredLabs', balance: '$78634.96', unit: null, tone: null,
      pool: '$78634.96', account: '$98634.96', accounts: 7,
      models: [{ name: 'claude-opus-4-8', rate: 31, avg: 28, samples: 3 }],
    },
    {
      id: 'malibu', label: 'Malibu', balance: '868k', unit: 'ток', tone: null,
      pool: '868k', account: '868k', accounts: 1,
      models: [{ name: 'gpt-5.4', rate: null, avg: null, samples: 0 }],
    },
  ],
};

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'))); }
  if (p.startsWith('/vendor/')) {
    const full = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(full)); }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') return json(FEED);
  if (p === '/__switch/api/status') return json({ current: 'agentrouter', urls: {}, oauth: { loggedIn: true } });
  if (/\/auto\/(status|start|stop)$/.test(p)) return json({ enabled: true, shared: true, totalSwitches: 4 });
  if (p.startsWith('/__switch/api/')) return json({ ok: true, sessions: [], services: [], entries: [], models: [], providers: [], rows: [] });
  res.writeHead(404); res.end('');
});

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('side-active-card')?.getBoundingClientRect().height > 0, null, { timeout: 15000 });
  await page.waitForTimeout(900);

  const read = () => page.evaluate(() => ({
    caption: document.querySelector('.active-widget__wave') ? 'wave' : null,
    waveLive: document.querySelector('.active-widget__wave')?.dataset.live,
    pulse: Boolean(document.querySelector('.active-widget__pulse')),
    icons: [...document.querySelectorAll('.active-provider__icon')].map(el => el.textContent),
    money: [...document.querySelectorAll('.active-provider__money')].map(el => el.textContent),
    moneyIsButton: [...document.querySelectorAll('.active-provider__money')].map(el => el.tagName === 'BUTTON'),
    units: [...document.querySelectorAll('.active-provider__unit')].map(el => el.textContent),
    readings: [...document.querySelectorAll('.active-model-line .live-reading')].map(el => el.innerText.replace(/\n/g, ' ').trim()),
    navOverflowX: getComputedStyle(document.getElementById('main-nav')).overflowX,
    asideW: document.querySelector('aside').getBoundingClientRect().width,
    navScroll: (() => { const n = document.getElementById('main-nav'); return n.scrollWidth - n.clientWidth; })(),
    gripCursor: getComputedStyle(document.getElementById('side-active-grip')).cursor,
    // Ни имя шлюза, ни сумма не должны обрезаться точкой: крупные балансы вида $78634.96
    // раньше выжимали имя в «AgentRoo…».
    // Фактический кегль баланса: кнопка-переключатель раньше наследовала крупный размер
    // родителя, и цифра выглядела огромной, хотя в CSS стоял 10.5px.
    moneyFontSizes: [...document.querySelectorAll('.active-provider__money')]
      .map(el => parseFloat(getComputedStyle(el).fontSize)),
    headFit: [...document.querySelectorAll('.active-provider__head')].map(h => {
      const n = h.querySelector('.active-provider__name');
      const m = h.querySelector('.active-provider__money');
      return { name: n.textContent, nameCut: n.scrollWidth > n.clientWidth + 1, moneyCut: m.scrollWidth > m.clientWidth + 1 };
    }),
  }));

  let s = await read();
  console.log('default:', JSON.stringify(s));

  // 1. подпись
  if (s.caption !== 'wave') throw new Error('the word «Баланс» must be replaced by the wave animation');
  if (s.waveLive !== '1') throw new Error('wave must run while a live rate exists, got ' + s.waveLive);
  if (!s.pulse) throw new Error('ACTIVE must carry the pulsing emerald dot');
  if (!s.icons.length) throw new Error('gateway rows must show their emoji');
  // Кегль баланса = системный размер цифры в дашборде (13px, как .lgrow .lgv в Лиге).
  for (const px of s.moneyFontSizes) {
    if (Math.abs(px - 13) > 0.6) throw new Error(`balance font must be 13px like league rows, got ${px}px`);
  }
  for (const h of s.headFit) {
    if (h.nameCut) throw new Error(`gateway name is truncated: ${h.name} — the balance font must be small enough`);
    if (h.moneyCut) throw new Error(`balance is truncated for ${h.name}`);
  }

  // 2. пул по умолчанию
  if (s.money[0] !== '$451.25') throw new Error('default balance must be the POOL ($451.25), got ' + s.money[0]);
  if (!s.moneyIsButton[0]) throw new Error('pool/account balance must be clickable when they differ');
  if (s.moneyIsButton[1]) throw new Error('premier has pool === account, so it must NOT be a button');
  // Метка «пул» допустима только там, где пул и аккаунт различаются.
  if (s.units.some(u => u.includes('пул') && !u.includes('·'))) throw new Error('bare pool label is meaningless: ' + JSON.stringify(s.units));
  const premierUnit = s.units[1] || '';
  if (/пул/.test(premierUnit)) throw new Error('premier must not claim a pool when pool === account, got ' + premierUnit);

  // 3. скорость обоими значениями
  if (!/^68 · ~54 ток/.test(s.readings[0])) throw new Error('speed must show live AND average, got ' + s.readings[0]);
  if (!/^31 · ~28 ток/.test(s.readings[1])) throw new Error('premier speed must show both, got ' + s.readings[1]);
  const lastIdx = s.readings.length - 1;
  if (!/нет замера/.test(s.readings[lastIdx])) throw new Error('malibu must be «нет замера», got ' + s.readings[lastIdx]);

  // 4. сайдбар
  if (s.gripCursor !== 'ns-resize') throw new Error('grip must be vertical-only, got ' + s.gripCursor);
  if (s.navOverflowX !== 'hidden') throw new Error('main-nav must not scroll horizontally, got ' + s.navOverflowX);
  if (s.navScroll > 1) throw new Error('main-nav still overflows by ' + s.navScroll + 'px');

  await page.locator('#side-active-card').screenshot({ path: path.join(OUT, 'card-pool.png') });

  // 4b. Premier: квота в процентах, «н/д» не показывается как текст
  {
    const premier = await page.evaluate(() => {
      const heads = [...document.querySelectorAll('.active-provider__head')];
      const row = heads.find(h => h.textContent.includes('Premier'));
      const money = row.querySelector('.active-provider__money');
      return { text: money.textContent, tone: money.dataset.tone || null, title: money.title || '' };
    });
    console.log('premier quota:', JSON.stringify(premier));
    if (/н\/д/.test(premier.text)) throw new Error('«н/д» must never be rendered as text, got ' + premier.text);
    if (!/%|—|∞/.test(premier.text)) throw new Error('premier must show a percentage, got ' + premier.text);
    if (premier.text === '—' && !premier.title) throw new Error('missing quota must explain itself in the title');
  }

  // 5. клик по балансу → текущий аккаунт
  await page.locator('.active-provider__money').first().click();
  await page.waitForTimeout(200);
  s = await read();
  console.log('after balance click:', JSON.stringify({ money: s.money, readings: s.readings }));
  if (s.money[0] !== '$6.25') throw new Error('click must switch to the current account ($6.25), got ' + s.money[0]);
  if (!/^68 · ~54 ток/.test(s.readings[0])) throw new Error('speed must not change when balance toggles');
  await page.locator('#side-active-card').screenshot({ path: path.join(OUT, 'card-account.png') });

  // 6. обратно
  await page.locator('.active-provider__money').first().click();
  await page.waitForTimeout(200);
  s = await read();
  if (s.money[0] !== '$451.25') throw new Error('second click must return to the pool');

  if (errs.length) throw new Error('page errors: ' + errs.join(' | '));
  await browser.close();
  server.close();
  console.log('OK: Баланс = пул по клику ↔ аккаунт, скорость обоими значениями, сайдбар без горизонтали');
  console.log('shots in', OUT);
})().catch(e => { console.error('FAIL: ' + e.message); process.exitCode = 1; });
