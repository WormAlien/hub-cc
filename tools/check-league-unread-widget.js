'use strict';
// Приёмка: непрочитанные в чате Лиги видны не только на кнопке вкладки, но и на самом
// мини-виджете Лиги. Проверяем оба места, скрытие при нуле и то, что карточка не ломается.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
const OUT = path.join(process.env.TMPDIR || '.', 'league-unread');
const PORT = Number(process.argv[2]) || 8796;

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'))); }
  if (p.startsWith('/vendor/')) {
    const full = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(full)); }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') return json({ ok: true, stale: false, providers: [] });
  if (p === '/__switch/api/status') return json({ current: 'agentrouter', urls: {}, oauth: { loggedIn: true } });
  if (p.startsWith('/__switch/api/league')) return json({ ok: true, rows: [] });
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
  await page.waitForFunction(() => typeof lgChatBadge === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(600);

  const read = () => page.evaluate(() => {
    const mini = document.getElementById('league-mini-unread');
    const nav = document.getElementById('nav-unread-league');
    const card = document.getElementById('league-mini');
    return {
      miniExists: Boolean(mini),
      miniHidden: mini ? mini.hidden : null,
      miniText: mini ? mini.textContent : null,
      navText: nav ? nav.textContent : null,
      navOn: nav ? nav.classList.contains('on') : null,
      cardVisible: card ? !card.classList.contains('hidden') : null,
      cardW: card ? Math.round(card.getBoundingClientRect().width) : 0,
    };
  });

  // 1. Ноль непрочитанных — бейджа нет ни там, ни там
  await page.evaluate(() => {
    // LGC.unread — геттер суммы по группам (см. Object.defineProperty в дашборде),
    // поэтому присваивать ему нельзя: правим счётчик самой группы.
    if (!Object.keys(LGC.g).length) LGC.g.test = lgGNew();
    const key = Object.keys(LGC.g)[0];
    for (const k of Object.keys(LGC.g)) LGC.g[k].unread = 0;
    lgChatBadge();
  });
  let s = await read();
  console.log('zero:', JSON.stringify(s));
  if (!s.miniExists) throw new Error('league mini widget must carry the unread slot');
  if (!s.miniHidden) throw new Error('unread badge must be hidden at zero');
  if (s.navOn) throw new Error('nav badge must be off at zero');

  // 2. Есть непрочитанные — оба места показывают одно число
  await page.evaluate(() => {
    const key = Object.keys(LGC.g)[0];
    LGC.g[key].unread = 5;
    lgChatBadge();
  });
  s = await read();
  console.log('five:', JSON.stringify(s));
  if (s.miniHidden) throw new Error('unread badge must show on the league widget');
  if (s.miniText !== '5') throw new Error('mini badge must show 5, got ' + s.miniText);
  if (s.navText !== '5') throw new Error('nav badge must show 5, got ' + s.navText);
  if (!s.navOn) throw new Error('nav badge must be on');

  // 3. Три цифры → 99+ в обоих местах
  await page.evaluate(() => {
    const key = Object.keys(LGC.g)[0];
    LGC.g[key].unread = 137;
    lgChatBadge();
  });
  s = await read();
  console.log('many:', JSON.stringify(s));
  if (s.miniText !== '99+' || s.navText !== '99+') throw new Error('badges must cap at 99+, got ' + s.miniText + '/' + s.navText);

  // 4. Ширина карточки не поехала от лишнего элемента
  if (s.cardW && (s.cardW < 200 || s.cardW > 250)) throw new Error('league card width broke: ' + s.cardW);

  // 5. Скриншот карточки лиги
  await page.evaluate(() => { document.getElementById('league-mini').classList.remove('hidden'); });
  await page.waitForTimeout(150);
  await page.locator('#league-mini').screenshot({ path: path.join(OUT, 'league-card.png') });

  if (errs.length) throw new Error('page errors: ' + errs.join(' | '));
  await browser.close();
  server.close();
  console.log('OK: unread is mirrored onto the league widget, capped and hidden at zero');
  console.log('shots in', OUT);
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
