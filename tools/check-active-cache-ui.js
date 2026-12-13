'use strict';
// Приёмка кеша на живом дашборде: когда трафик в окне кончился, карточка НЕ показывает
// «нет запросов», а отдаёт прошлый срез с пометкой возраста. Фикстура поднимает
// readActiveFeed на настоящем журнале + настоящем кеше в изолированной папке.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { readActiveFeed } = require('../routing/lib/active-feed');

const ROOT = path.resolve(__dirname, '..');
const ROUTING = path.join(ROOT, 'routing');
const OUT = path.join(process.env.TMPDIR || '.', 'active-cache');
const PORT = Number(process.argv[2]) || 8794;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'active-cache-'));
const journalPath = path.join(tmp, 'journal.jsonl');
const routingDir = path.join(tmp, 'routing');
const secretDir = path.join(tmp, 'secrets');
const cachePath = path.join(tmp, 'cache.json');
fs.mkdirSync(routingDir, { recursive: true });
fs.writeFileSync(path.join(routingDir, 'gorouter-sessions.json'), JSON.stringify([
  { id: 'go-1', api_key: 'sk-go-111111111111', active: true, status: 'live', balance: 42.5 },
]));

const iso = ms => new Date(Date.now() + ms).toISOString();
const writeTraffic = n => fs.writeFileSync(journalPath, n ? [
  { t: iso(-20_000), bk: 'gorouter', m: 'gpt-5.4', h: 'claude-code', st: 1, ms: 2000, out: 120 },
  { t: iso(-15_000), bk: 'gorouter', m: 'gpt-5.4', h: 'hermes-agent', st: 1, ms: 3000, out: 150 },
].map(r => JSON.stringify(r)).join('\n') + '\n' : '');

writeTraffic(2);
// Первый прогон греет кеш.
const warm = readActiveFeed({ journalPath, routingDir, secretDir, cachePath });
if (!warm.providers.length) throw new Error('warm-up must produce providers');
// Затем трафика нет — окно пустое, должен включиться кеш.
writeTraffic(0);

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'))); }
  if (p.startsWith('/vendor/')) {
    const full = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(full)); }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') {
    // now сдвигаем вперёд на 10 минут: живых запросов в окне нет, кеш ещё свежий.
    return json(readActiveFeed({ now: Date.now() + 10 * 60_000, journalPath, routingDir, secretDir, cachePath }));
  }
  if (p === '/__switch/api/status') return json({ current: 'gorouter', urls: {}, oauth: { loggedIn: true } });
  if (/\/auto\/(status|start|stop)$/.test(p)) return json({ enabled: true, shared: true, totalSwitches: 2 });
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
  await page.waitForTimeout(1200);

  const state = await page.evaluate(() => {
    const card = document.getElementById('side-active-card');
    return {
      text: card.innerText,
      rows: [...document.querySelectorAll('.active-provider__name')].map(el => el.textContent),
      money: [...document.querySelectorAll('.active-provider__money')].map(el => el.textContent),
      age: document.getElementById('side-active-age')?.hidden === false
        ? document.getElementById('side-active-age').textContent : null,
    };
  });
  console.log('state:', JSON.stringify(state));

  if (!state.rows.length) throw new Error('cached snapshot must be shown, card is empty');
  if (!state.rows.includes('GoRouter')) throw new Error('cached gateway missing: ' + JSON.stringify(state.rows));
  if (!state.money.some(m => m.includes('42.50'))) throw new Error('cached balance missing: ' + JSON.stringify(state.money));
  if (/Нет недавних запросов|Срез ещё не собран/.test(state.text)) throw new Error('empty state must not appear when a cache exists');
  if (!state.age) throw new Error('cached snapshot must be marked with its age');

  await page.locator('#side-active-card').screenshot({ path: path.join(OUT, 'card-cached.png') });
  if (errs.length) throw new Error('page errors: ' + errs.join(' | '));

  await browser.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('OK: empty window falls back to the last snapshot and says how old it is');
  console.log('shots in', OUT);
})().catch(e => { console.error('FAIL: ' + e.message); process.exitCode = 1; });
