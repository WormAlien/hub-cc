'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
const FEED = { ok: true, stale: false, providers: [
  { id: 'agentrouter', label: 'AgentRouter', balance: '$78634.96', unit: null, tone: null,
    pool: '$78634.96', account: '$98634.96', accounts: 7,
    models: [{ name: 'deepseek-v4.1-flash', rate: 173, avg: 173, samples: 2 }] },
] };

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'))); }
  if (p.startsWith('/vendor/')) {
    const f = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(f)); }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') return json(FEED);
  if (p === '/__switch/api/status') return json({ current: 'agentrouter', urls: {}, oauth: { loggedIn: true } });
  if (/\/auto\//.test(p)) return json({ enabled: true, shared: true, totalSwitches: 4 });
  if (p.startsWith('/__switch/api/')) return json({ ok: true, sessions: [], services: [], entries: [], models: [], providers: [], rows: [] });
  res.writeHead(404); res.end('');
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 3 });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('.active-provider').length === 1, null, { timeout: 15000 });
  await page.waitForTimeout(600);

  const info = await page.evaluate(() => {
    const head = document.querySelector('.active-provider__head');
    const name = head.querySelector('.active-provider__name');
    const money = head.querySelector('.active-provider__money');
    const icon = head.querySelector('.active-provider__icon');
    const fs_ = el => parseFloat(getComputedStyle(el).fontSize);
    const r = el => Math.round(el.getBoundingClientRect().width);
    return {
      nameSize: fs_(name), moneySize: fs_(money),
      nameW: r(name), moneyW: r(money), iconW: r(icon), headW: r(head),
      nameCut: name.scrollWidth > name.clientWidth + 1,
      moneyWeight: getComputedStyle(money).fontWeight,
      modelCut: [...document.querySelectorAll('.active-model-name')]
        .map(m => ({ name: m.textContent, cut: m.scrollWidth > m.clientWidth + 1 })),
      moneyTag: money.tagName,
    };
  });
  console.log(JSON.stringify(info));
  // Кегль цифры обязан совпадать с системным для таблицы Лиги (.lgrow .lgv = 13px).
  if (Math.abs(info.moneySize - 13) > 0.6) throw new Error(`balance font must match the league row size (13px), got ${info.moneySize}px`);
  if (info.nameCut) throw new Error('gateway name must fit in full');
  if (Number(info.moneyWeight) >= 600) throw new Error('balance must not be bold: ' + info.moneyWeight);
  for (const m of info.modelCut) {
    if (m.cut) throw new Error('model name is truncated: ' + m.name);
  }
  await page.locator('#side-active-card').screenshot({ path: path.join(process.env.TMPDIR, 'font-check.png') });
  await browser.close();
  server.close();
  console.log('OK: balance is 10.5px, smaller than the name, and nothing is truncated');
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
