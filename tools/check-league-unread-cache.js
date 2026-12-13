'use strict';
// Приёмка «бейдж Лиги появляется сразу»: непрочитанное восстанавливается из кеша ленты и
// рисуется ДО первого сетевого ответа — и на кнопке вкладки, и на мини-виджете.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
// Формат строгий: LGC_GID_RE = /^[a-f0-9]{32}$/ , иначе кеш отбрасывается.
const GID = '0123456789abcdef0123456789abcdef';

// Кеш ленты в том виде, в каком его пишет lgCacheSave.
const CACHE = {
  at: Date.now(),
  gid: GID,
  nick: 'me',
  groups: {
    [GID]: {
      seq: 12, gseq: 3, firstSeq: 1, title: 'Друзья', gone: false, unread: 4,
      msgs: [{ seq: 11, at: new Date().toISOString(), from: 'abc', nick: 'friend', text: 'привет' }],
    },
  },
};

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'))); }
  if (p.startsWith('/vendor/')) {
    const f = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(f)); }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') return json({ ok: true, providers: [] });
  if (p === '/__switch/api/status') return json({ current: 'agentrouter', urls: {}, oauth: { loggedIn: true } });
  // Сеть лиги НЕ отвечает: смысл теста — бейдж обязан быть ДО ответа.
  if (p.startsWith('/__switch/api/league') || p.includes('/chat')) return new Promise(() => {});
  if (p.startsWith('/__switch/api/')) return json({ ok: true, sessions: [], services: [], entries: [], models: [], providers: [], rows: [] });
  res.writeHead(404); res.end('');
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Кеш кладём ДО загрузки страницы, как после прошлой сессии.
  await ctx.addInitScript(cache => {
    try { window.localStorage.setItem('abusehub-league-feed', JSON.stringify(cache)); } catch {}
  }, CACHE);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof lgChatBadge === 'function', null, { timeout: 15000 });

  // Три замера подряд: через 150 мс, 600 мс и 1.5 с после готовности скриптов.
  const snap = () => page.evaluate(() => {
    const mini = document.getElementById('league-mini-unread');
    const nav = document.getElementById('nav-unread-league');
    const card = document.getElementById('league-mini');
    return {
      unread: LGC.unread,
      miniText: mini ? mini.textContent : null,
      miniHidden: mini ? mini.hidden : null,
      navText: nav ? nav.textContent : null,
      cardHidden: card ? card.classList.contains('hidden') : null,
    };
  });

  const t0 = await snap();
  await page.waitForTimeout(150);
  const t1 = await snap();
  await page.waitForTimeout(600);
  const t2 = await snap();
  console.log('t0:', JSON.stringify(t0));
  console.log('t1:', JSON.stringify(t1));
  console.log('t2:', JSON.stringify(t2));

  // Главное: бейдж есть СРАЗУ, без ответа сети.
  if (t0.unread !== 4) throw new Error('unread must be restored from cache immediately, got ' + t0.unread);
  if (t0.miniText !== '4' || t0.miniHidden !== false) throw new Error('league widget badge must show 4 right away: ' + JSON.stringify(t0));
  if (t0.navText !== '4') throw new Error('nav badge must show 4 right away, got ' + t0.navText);
  if (t0.cardHidden) throw new Error('league card must be revealed when there is unread, even before the first slice');
  if (t1.miniText !== '4' || t2.miniText !== '4') throw new Error('badge must stay stable while the network is silent');

  if (errs.length) throw new Error('page errors: ' + errs.join(' | '));
  await browser.close();
  server.close();
  console.log('OK: unread badge is restored from the feed cache before any network reply');
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
