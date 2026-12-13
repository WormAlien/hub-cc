'use strict';
// Живой макет: настоящий дашборд + настоящие данные /__switch/api/active-feed из
// token-usage.jsonl и *-sessions.json. Нужен, чтобы посмотреть виджет на РЕАЛЬНЫХ
// остатках, не трогая работающий :8200 (бэкенд там ещё старый, без этой ручки).
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { readActiveFeed } = require('../routing/lib/active-feed');

const ROOT = path.resolve(__dirname, '..');
const ROUTING = path.join(ROOT, 'routing');
const PORT = Number(process.argv[2]) || 8788;
const OUT = path.join(process.env.TMPDIR || '.', 'active-widget');

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html')));
  }
  if (p.startsWith('/vendor/')) {
    const full = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const t = { '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[path.extname(full)];
      res.writeHead(200, { 'Content-Type': t || 'application/octet-stream' });
      return res.end(fs.readFileSync(full));
    }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') {
    return json(readActiveFeed({ journalPath: path.join(ROUTING, 'token-usage.jsonl'), routingDir: ROUTING }));
  }
  if (p === '/__switch/api/status') {
    const cur = (() => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(ROOT, '.secrets', 'settings.json'), 'utf8'));
        return s.env?.ANTHROPIC_BASE_URL ? 'agentrouter' : 'official';
      } catch { return 'official'; }
    })();
    return json({ current: cur, urls: {}, oauth: { loggedIn: true }, backends: {} });
  }
  if (/\/auto\/(status|start|stop)$/.test(p)) {
    return json({ enabled: true, shared: true, switches: 4, totalSwitches: 11, poolReady: 12, poolBalance: 420.5 });
  }
  if (p.startsWith('/__switch/api/')) return json({ ok: true, sessions: [], services: [], entries: [], models: [], providers: [], rows: [], list: [] });
  res.writeHead(404); res.end('');
});

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const data = readActiveFeed({ journalPath: path.join(ROUTING, 'token-usage.jsonl'), routingDir: ROUTING });
  console.log('providers:', data.providers.length);
  for (const p of data.providers) console.log(` ${p.label} ${p.balance}${p.unit ? ' ' + p.unit : ''} → ${p.models.map(m => `${m.name}:${m.rate}`).join(', ')}`);

  for (const [name, vp] of [['desktop', { width: 1400, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const page = await browser.newPage({ viewport: vp, isMobile: name === 'mobile', hasTouch: name === 'mobile', deviceScaleFactor: 2 });
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.getElementById('side-active-card')?.getBoundingClientRect().height > 0, null, { timeout: 15000 });
    await page.waitForTimeout(1200);
    const card = page.locator('#side-active-card');
    const box = await card.boundingBox();
    await card.screenshot({ path: path.join(OUT, `card-${name}.png`) });
    await page.screenshot({ path: path.join(OUT, `page-${name}.png`) });
    const geo = await card.evaluate(el => {
      const b = document.getElementById('side-active-feed');
      return { w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height), scroll: b.scrollHeight - b.clientHeight };
    });
    console.log(name, JSON.stringify({ ...geo, box: [Math.round(box.width), Math.round(box.height)], errors: errs.length }));
    await page.close();
  }
  await browser.close();
  server.close();
  console.log('shots in', OUT);
})().catch(e => { console.error(e); process.exitCode = 1; });
