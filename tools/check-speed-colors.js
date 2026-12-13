'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
const FEED = { ok: true, stale: false, providers: [
  { id: 'agentrouter', label: 'AgentRouter', balance: '$98.20', unit: null, tone: null,
    pool: '$98.20', account: '$98.20', accounts: 1,
    models: [{ name: 'deepseek-v4.1-flash', rate: 98, avg: 98, samples: 3 }] },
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
  await page.waitForFunction(() => document.querySelectorAll('.active-model-line .live-reading').length > 0, null, { timeout: 15000 });
  await page.waitForTimeout(600);

  const info = await page.evaluate(() => {
    const line = document.querySelector('.active-model-line .live-reading');
    const live = line.querySelector('.live-reading__number');
    const avg = line.querySelector('.live-reading__avg');
    const unit = line.querySelector('.live-reading__unit');
    const cs = el => el ? getComputedStyle(el).color : null;
    return { text: line.innerText.replace(/\n/g, ' '), live: cs(live), avg: cs(avg), unit: cs(unit) };
  });
  console.log(JSON.stringify(info));

  // Цвета в этом проекте задаются в oklch/oklab. Hue в oklch — 240 (синий), 295 (фиолетовый);
  // в oklab синий даёт отрицательный b, фиолетовый — положительный b. Проверяем именно
  // цветовую семью по этим каналам: перевод в rgb через канвас/color() неоднозначен.
  const colors = await page.evaluate(() => {
    const line = document.querySelector('.active-model-line .live-reading');
    const css = sel => getComputedStyle(line.querySelector(sel)).color;
    const parse = s => {
      const m = s.match(/-?[\d.]+/g) || [];
      const v = m.map(Number);
      const isOklch = s.startsWith('oklch');
      // oklch:      L  C   H
      // oklab:      L  a   b      (a — краснота, b — синева; у синего b < 0)
      return isOklch
        ? { kind: 'oklch', light: v[0], chroma: v[1], hue: v[2], raw: s }
        : { kind: 'oklab', light: v[0], axisA: v[1], axisB: v[2], raw: s };
    };
    return {
      live: parse(css('.live-reading__number')),
      avg: parse(css('.live-reading__avg')),
      unit: parse(css('.live-reading__unit')),
    };
  });
  console.log('parsed colors:', JSON.stringify(colors));

  // Синяя семья: hue 210..265 (oklch) либо заметная синева без красноты (oklab).
  const blueFamily = c => c.kind === 'oklch'
    ? (c.hue > 210 && c.hue < 265)
    : (c.axisB < -0.03 && c.axisA < 0.03);
  // Фиолетовая: hue 275..320 либо КРАСНОТА вместе с синевой (в oklab это a > 0 и b < 0).
  const violetFamily = c => c.kind === 'oklch'
    ? (c.hue > 275 && c.hue < 320)
    : (c.axisA > 0.02 && c.axisB < -0.05);
  if (!blueFamily(colors.live)) throw new Error('live rate must be blue (hue ~240): ' + colors.live.raw);
  if (!violetFamily(colors.avg)) throw new Error('average rate must be violet (hue ~295): ' + colors.avg.raw);
  if (!blueFamily(colors.unit)) throw new Error('unit must be a muted blue: ' + colors.unit.raw);
  if (colors.unit.light >= colors.live.light) throw new Error('unit must be dimmer than the live value');

  await page.locator('#side-active-card').screenshot({ path: path.join(process.env.TMPDIR, 'speed-color.png') });
  await browser.close();
  server.close();
  console.log('OK: both speed values and the unit are in the blue family');
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
