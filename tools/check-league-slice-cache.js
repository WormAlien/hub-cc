'use strict';
// Приёмка: карточка Лиги в сайдбаре появляется СРАЗУ после F5, не дожидаясь сети.
// Фикстура кладёт прошлый срез в localStorage, а ручку /__switch/api/league держит
// «молчащей» — если карточка всё равно нарисована, значит работает кеш.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
const OUT = path.join(process.env.TMPDIR || '.', 'league-slice');

const GID = '0123456789abcdef0123456789abcdef';
const SLICE = {
  at: Date.now() - 5 * 60_000,
  metric: 'cc',
  range: 'd7',
  // Форма реального ответа /__switch/api/league: цифры лежат в tot.tokW (не в cc), а
  // участники — в peers с полем rid, не installId.
  data: {
    me: { installId: GID, nick: 'WormAlien', rid: 'rid-me', tot: { tokW: 2120000000, tokD: 300000000 } },
    peers: [
      { rid: 'a'.repeat(32), nick: 'Hennessy', tot: { tokW: 2470000000 } },
      { rid: 'b'.repeat(32), nick: 'someone', tot: { tokW: 1500000000 } },
    ],
    chart: { n: 3 },
    receiver: { ok: true },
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
  // Лига «молчит»: смысл теста — карточка обязана быть без её ответа.
  if (p === '/__switch/api/league') return new Promise(() => {});
  if (p.startsWith('/__switch/api/')) return json({ ok: true, sessions: [], services: [], entries: [], models: [], providers: [], rows: [] });
  res.writeHead(404); res.end('');
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(slice => {
    try { window.localStorage.setItem('abusehub-league-slice', JSON.stringify(slice)); } catch {}
  }, SLICE);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof lgCacheRestoreSlice === 'function', null, { timeout: 15000 });

  const read = () => page.evaluate(() => {
    const card = document.getElementById('league-mini');
    const place = document.getElementById('league-mini-place');
    const val = document.getElementById('league-mini-val');
    return {
      hidden: card ? card.classList.contains('hidden') : null,
      h: card ? Math.round(card.getBoundingClientRect().height) : 0,
      place: place ? place.textContent : null,
      val: val ? val.textContent : null,
      hasData: !!LG.data,
    };
  });

  const t0 = await read();
  await page.waitForTimeout(400);
  const t1 = await read();
  console.log('t0:', JSON.stringify(t0));
  console.log('t1:', JSON.stringify(t1));

  if (t0.hidden !== false) throw new Error('league card must be visible immediately from cache, before any network reply');
  if (t0.h > 0 === false) throw new Error('league card has no height: ' + t0.h);
  if (!t0.hasData) throw new Error('cached slice must populate LG.data');
  if (!t0.place || t0.place === '—') throw new Error('cached rank must be painted, got ' + t0.place);
  if (!/2[\.,]?12/.test(t0.val || '')) throw new Error('cached token value missing, got ' + t0.val);
  if (t1.hidden !== false) throw new Error('card must stay visible');

  await page.locator('#league-mini').screenshot({ path: path.join(OUT, 'league-cached.png') });
  if (errs.length) throw new Error('page errors: ' + errs.join(' | '));
  await browser.close();
  server.close();
  console.log('OK: league card paints instantly from the cached slice, no network needed');
  console.log('shots in', OUT);
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
