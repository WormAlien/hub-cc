'use strict';
// Визуальная приёмка: настоящий сайдбар с реальными остатками, три состояния
// (обычный / свёрнутый / развёрнутый) + футер с авторотацией.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { readActiveFeed } = require('../routing/lib/active-feed');

const ROOT = path.resolve(__dirname, '..');
const ROUTING = path.join(ROOT, 'routing');
const OUT = path.join(process.env.TMPDIR || '.', 'active-widget');
const PORT = Number(process.argv[2]) || 8789;

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const json = o => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'))); }
  if (p.startsWith('/vendor/')) {
    const full = path.join(ROUTING, p.slice(1));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(full)); }
    res.writeHead(404); return res.end('');
  }
  if (p === '/__switch/api/active-feed') return json(readActiveFeed({ journalPath: path.join(ROUTING, 'token-usage.jsonl'), routingDir: ROUTING }));
  if (p === '/__switch/api/status') return json({ current: 'agentrouter', urls: {}, oauth: { loggedIn: true } });
  if (/\/auto\/(status|start|stop)$/.test(p)) return json({ enabled: true, shared: true, switches: 4, totalSwitches: 11, poolReady: 12, poolBalance: 420.5 });
  if (p.startsWith('/__switch/api/')) return json({ ok: true, sessions: [], services: [], entries: [], models: [], providers: [], rows: [] });
  res.writeHead(404); res.end('');
});

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('side-active-card')?.getBoundingClientRect().height > 0, null, { timeout: 15000 });
  await page.waitForTimeout(1200);

  const aside = page.locator('aside').first();
  await aside.screenshot({ path: path.join(OUT, 'sidebar-open.png') });

  await page.locator('#side-active-collapse').click();
  await page.waitForTimeout(350);
  await aside.screenshot({ path: path.join(OUT, 'sidebar-folded.png') });
  console.log('folded:', JSON.stringify(await page.evaluate(() => {
    const c = document.getElementById('side-active-card');
    return { h: Math.round(c.getBoundingClientRect().height), text: c.innerText.replace(/\n/g, ' | ') };
  })));

  await page.locator('#side-active-collapse').click();
  await page.waitForTimeout(300);
  // разворот ручкой: 304×246
  await page.locator('#side-active-grip').click();
  await page.waitForTimeout(400);
  await aside.screenshot({ path: path.join(OUT, 'sidebar-expanded.png') });
  console.log('expanded:', JSON.stringify(await page.evaluate(() => {
    const c = document.getElementById('side-active-card');
    const b = document.getElementById('side-active-feed');
    return { w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height), scroll: b.scrollHeight - b.clientHeight };
  })));
  await page.keyboard.press('Home');
  await page.locator('#side-active-grip').focus();
  await page.keyboard.press('Home');
  await browser.close();
  server.close();
  console.log('shots in', OUT);
})().catch(e => { console.error(e); process.exitCode = 1; });
