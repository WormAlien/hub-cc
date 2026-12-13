'use strict';
// Приёмка анимации эквалайзера: она не должна «прерываться и застывать точками».
// Проверяем три вещи, которые это вызывали:
//   1. полоски не с нулевой высотой и не схлопываются в точку;
//   2. анимация идёт В ОБОИХ состояниях (живая генерация / простой), а не только в живом;
//   3. повторные тики без смены данных не сбрасывают анимацию (нет лишних мутаций атрибутов).
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROUTING = path.join(__dirname, '..', 'routing');
const OUT = path.join(process.env.TMPDIR || '.', 'wave');
const PORT = Number(process.argv[2]) || 8797;

let FEED = {
  ok: true, stale: false,
  providers: [{ id: 'agentrouter', label: 'AgentRouter', balance: '$91.73', unit: null, tone: null,
    pool: '$91.73', account: '$91.73', accounts: 1,
    models: [{ name: 'deepseek-v4.1-flash', rate: 68, avg: 54, samples: 3 }] }],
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 3 });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('side-active-wave'), null, { timeout: 15000 });
  await page.waitForTimeout(700);

  const readBars = () => page.evaluate(() => {
    const wave = document.getElementById('side-active-wave');
    const bars = [...wave.querySelectorAll('i')];
    const cs = bars.map(b => getComputedStyle(b));
    return {
      live: wave.dataset.live,
      hidden: wave.hidden,
      anim: cs.map(c => c.animationName),
      duration: cs.map(c => c.animationDuration),
      heights: bars.map(b => Math.round(b.getBoundingClientRect().height * 100) / 100),
      widths: bars.map(b => Math.round(b.getBoundingClientRect().width * 100) / 100),
    };
  });

  // 1. Живая генерация: полоски высокие, анимация active-wave
  let s = await readBars();
  console.log('live:', JSON.stringify(s));
  if (s.hidden) throw new Error('wave must be visible when providers exist');
  if (s.live !== '1') throw new Error('live rate present → data-live must be 1, got ' + s.live);
  if (s.anim.some(a => a === 'none')) throw new Error('all bars must be animated in live mode: ' + JSON.stringify(s.anim));
  if (s.widths.some(w => w < 1.5)) throw new Error('bars must stay visible, not collapse to dots: ' + JSON.stringify(s.widths));

  // Сэмплируем высоты во времени: анимация реально идёт, а не застыла
  const samples = [];
  for (let i = 0; i < 5; i++) {
    samples.push((await readBars()).heights[1]);
    await page.waitForTimeout(120);
  }
  console.log('heights over time (live):', JSON.stringify(samples));
  if (new Set(samples).size < 2) throw new Error('animation is frozen: bar height never changed ' + JSON.stringify(samples));

  await page.locator('#side-active-wave').screenshot({ path: path.join(OUT, 'wave-live.png') });

  // 2. Простой (нет живого замера): анимация замедляется, но НЕ исчезает и не в точки
  FEED = {
    ok: true, stale: false,
    providers: [{ id: 'agentrouter', label: 'AgentRouter', balance: '$91.73', unit: null, tone: null,
      pool: '$91.73', account: '$91.73', accounts: 1,
      models: [{ name: 'deepseek-v4.1-flash', rate: 'idle', avg: 54, samples: 3 }] }],
  };
  await page.evaluate(() => activeFeedTick());
  await page.waitForTimeout(400);
  s = await readBars();
  console.log('idle:', JSON.stringify(s));
  if (s.live !== '0') throw new Error('no live rate → data-live must be 0, got ' + s.live);
  if (s.anim.some(a => a === 'none')) throw new Error('idle bars must still animate (slowly), got none');
  if (!s.duration.every(d => /3\.6/.test(d))) throw new Error('idle animation must be the slow one, got ' + JSON.stringify(s.duration));
  if (s.heights.some(h => h < 2)) throw new Error('idle bars must not collapse into dots: ' + JSON.stringify(s.heights));

  const idleSamples = [];
  for (let i = 0; i < 6; i++) {
    idleSamples.push((await readBars()).heights[3]);
    await page.waitForTimeout(150);
  }
  console.log('heights over time (idle):', JSON.stringify(idleSamples));
  if (new Set(idleSamples).size < 2) throw new Error('idle animation is frozen: ' + JSON.stringify(idleSamples));

  await page.locator('#side-active-wave').screenshot({ path: path.join(OUT, 'wave-idle.png') });

  // 3. Повторные тики с теми же данными не должны трогать атрибуты
  const mutations = await page.evaluate(async () => {
    const wave = document.getElementById('side-active-wave');
    let count = 0;
    const obs = new MutationObserver(list => { count += list.length; });
    obs.observe(wave, { attributes: true });
    for (let i = 0; i < 4; i++) { await activeFeedTick(); }
    await new Promise(r => setTimeout(r, 200));
    obs.disconnect();
    return count;
  });
  console.log('attribute mutations on 4 identical ticks:', mutations);
  if (mutations > 0) throw new Error('identical ticks must not mutate the wave element (' + mutations + ' mutations) — they restart the animation');

  // 4. СВЁРНУТЫЙ вид: точка и эквалайзер обязаны остаться на месте
  await page.evaluate(() => { document.getElementById('side-active-collapse').click(); });
  await page.waitForTimeout(400);
  const folded = await page.evaluate(() => {
    const card = document.getElementById('side-active-card');
    const wave = document.getElementById('side-active-wave');
    const pulse = card.querySelector('.active-widget__pulse');
    const bars = [...wave.querySelectorAll('i')];
    const wr = wave.getBoundingClientRect();
    const pr = pulse ? pulse.getBoundingClientRect() : null;
    return {
      cardH: Math.round(card.getBoundingClientRect().height),
      waveHidden: wave.hidden,
      waveW: Math.round(wr.width),
      waveH: Math.round(wr.height),
      barsH: bars.map(b => Math.round(b.getBoundingClientRect().height)),
      pulseVisible: Boolean(pr && pr.width > 0 && pr.height > 0),
      anim: bars.map(b => getComputedStyle(b).animationName),
      text: card.innerText.replace(/\n/g, ' | ').trim(),
    };
  });
  console.log('folded:', JSON.stringify(folded));
  if (folded.cardH !== 34) throw new Error('collapsed height must be 34px, got ' + folded.cardH);
  if (folded.waveHidden) throw new Error('wave must stay visible in the collapsed row');
  if (folded.waveW < 8 || folded.waveH < 4) throw new Error('wave collapsed to nothing: ' + folded.waveW + 'x' + folded.waveH);
  if (!folded.pulseVisible) throw new Error('pulsing dot must stay visible when collapsed');
  if (folded.anim.some(a => a === 'none')) throw new Error('bars must keep animating when collapsed: ' + JSON.stringify(folded.anim));
  await page.locator('#side-active-card').screenshot({ path: path.join(OUT, 'wave-folded.png') });
  await page.evaluate(() => { document.getElementById('side-active-collapse').click(); });

  if (errs.length) throw new Error('page errors: ' + errs.join(' | '));
  await browser.close();
  server.close();
  console.log('OK: wave animates in both states, never collapses to dots, and survives identical ticks');
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
