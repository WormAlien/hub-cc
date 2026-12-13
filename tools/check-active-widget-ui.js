'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const { readActiveFeed } = require('../routing/lib/active-feed');

const ROOT = path.resolve(__dirname, '..');
const ROUTING = path.join(ROOT, 'routing');
const HTML_FILE = path.join(ROUTING, 'proxy-dashboard.html');
const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + String.fromCharCode(10), 'utf8');
}

function startFixtureServer(tmpDir) {
  const journalPath = path.join(tmpDir, 'token-usage.jsonl');
  const routingDir = path.join(tmpDir, 'routing');
  const secretDir = path.join(tmpDir, 'secrets');
  const now = Date.now();
  const iso = ms => new Date(now + ms).toISOString();

  writeJson(path.join(routingDir, 'agentrouter-sessions.json'), [
    { id: 'ar-1', name: 'ar-low', api_key: 'sk-ar-111111111111', active: true, status: 'live', balance: 6.25 },
  ]);
  writeJson(path.join(routingDir, 'premier-sessions.json'), [
    { id: 'pm-1', name: 'pm-one', api_key: 'sk-pm-111111111111', active: true, status: 'live', quota: { unit: 'percent', remainingPct: 71, checkedAt: iso(-10_000) } },
  ]);
  writeJson(path.join(routingDir, 'kvotum-sessions.json'), [
    { id: 'kv-1', name: 'kv-one', api_key: 'sk-kv-111111111111', active: true, status: 'live', balance: 41.30 },
  ]);
  writeJson(path.join(routingDir, 'gorouter-sessions.json'), [
    { id: 'go-1', name: 'go-one', api_key: 'sk-go-111111111111', active: true, status: 'live', balance: 12.40 },
  ]);
  writeJson(path.join(routingDir, 'xpeach-sessions.json'), [
    { id: 'xp-1', name: 'xp-dead', api_key: 'sk-xp-111111111111', active: true, status: 'dead', balance: 10 },
  ]);
  writeJson(path.join(secretDir, 'a6api-balance.json'), {
    balanceUsd: 24.80, spentUsd: 1.20, checkedAt: iso(-20_000),
  });

  const allRecords = [
    { t: iso(-30_000), bk: 'xpeach', m: 'claude-haiku-4-5-20251001', h: 'claude-code', st: 1, ms: 3000, out: 0 },
    { t: iso(-26_000), bk: 'gorouter', m: 'gpt-5.4', h: 'hermes-agent', st: 0, ms: 0, out: 150 },
    { t: iso(-22_000), bk: 'kvotum', m: 'claude-sonnet-4-6-20260217', h: 'claude-code', st: 1, ms: 1000, out: 286 },
    { t: iso(-18_000), bk: 'premier', m: 'claude-opus-4-8', h: 'claude-code', st: 1, ms: 2000, out: 62 },
    { t: iso(-180_000), bk: 'a6api', m: 'a6api/gpt-6-sol', h: 'opencode', st: 1, ms: 2000, out: 120 },
    { t: iso(-10_000), bk: 'agentrouter', m: 'gpt-6.2-astra', h: 'opencode', st: 1, ms: 2000, out: 68 },
    { t: iso(-5_000), bk: 'agentrouter', m: 'agentrouter/gpt-6.2-sol[1m]', h: 'hermes-agent', st: 1, ms: 2000, out: 136 },
  ];

  let activeCount = 6;
  function syncJournal(n) {
    activeCount = n;
    const allowedBks = ['agentrouter', 'a6api', 'premier', 'kvotum', 'gorouter', 'xpeach'].slice(0, n);
    const filtered = allRecords.filter(r => allowedBks.includes(r.bk));
    fs.writeFileSync(
      journalPath,
      filtered.map(r => JSON.stringify(r)).join(String.fromCharCode(10)) + (filtered.length ? String.fromCharCode(10) : ''),
      'utf8'
    );
  }
  syncJournal(6);

  let autoEnabled = true;
  let totalSwitches = 4;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    const json = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && p === '/__fixture/count') {
      syncJournal(Number(u.searchParams.get('n') || 0));
      return json(200, { ok: true, activeCount });
    }
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(HTML_FILE, 'utf8'));
    }
    if (req.method === 'GET' && p.startsWith('/vendor/')) {
      const rel = p.slice('/vendor/'.length);
      const full = path.join(ROUTING, 'vendor', rel);
      if (full.startsWith(path.join(ROUTING, 'vendor')) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full);
        const types = { '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
        res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
        return res.end(fs.readFileSync(full));
      }
      res.writeHead(404);
      return res.end('not found');
    }
    if (req.method === 'GET' && p === '/__switch/api/active-feed') {
      return json(200, readActiveFeed({ now: Date.now(), journalPath, routingDir, secretDir }));
    }
    if (req.method === 'GET' && p === '/__switch/api/status') {
      return json(200, {
        current: 'official',
        urls: { agentrouter: 'http://127.0.0.1:20133' },
        backends: { agentrouter: { label: 'AgentRouter', base_url: 'http://127.0.0.1:20133' } },
        oauth: { loggedIn: true, email: 'test@local' },
      });
    }
    const autoMatch = new RegExp('^/__switch/api/([a-z]+)/auto/(status|start|stop)$').exec(p);
    if (autoMatch) {
      const [, pref, act] = autoMatch;
      if (act === 'start') autoEnabled = true;
      if (act === 'stop') autoEnabled = false;
      return json(200, {
        provider: pref,
        label: pref.toUpperCase(),
        enabled: autoEnabled,
        shared: true,
        switches: pref === 'ar' ? 3 : 1,
        totalSwitches,
        poolReady: 12,
        poolBalance: 420.5,
        recent: [],
      });
    }
    const sessMatch = new RegExp('^/__switch/api/([a-z]+)/sessions$').exec(p);
    if (sessMatch) {
      const map = { ar: 'agentrouter-sessions.json', pm: 'premier-sessions.json', kv: 'kvotum-sessions.json', go: 'gorouter-sessions.json', xp: 'xpeach-sessions.json' };
      const f = map[sessMatch[1]];
      const arr = f && fs.existsSync(path.join(routingDir, f)) ? JSON.parse(fs.readFileSync(path.join(routingDir, f), 'utf8')) : [];
      return json(200, { ok: true, sessions: arr });
    }
    if (p.startsWith('/__switch/api/')) {
      return json(200, { ok: true, services: [], sessions: [], entries: [], models: [], providers: [], rows: [] });
    }
    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-widget-ui-'));
  const { server, port } = await startFixtureServer(tmpDir);
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    ignoreDefaultArgs: ['--hide-scrollbars'],
  });
  try {
    for (const mobile of [false, true]) {
      const mode = mobile ? 'mobile' : 'desktop';
      const page = await browser.newPage({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
        isMobile: mobile,
        hasTouch: mobile,
        deviceScaleFactor: 2,
      });
      await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page.evaluate(() => document.fonts.ready);
      // Кабинет рисует сайдбар после первого /__switch/api/status — до этого body пуст,
      // и любые геометрические проверки увидели бы 0×0.
      await page.waitForFunction(() => {
        const t = document.getElementById('side-auto-toggle');
        return t && t.getBoundingClientRect().width > 0 && document.getElementById('side-active-card')?.getBoundingClientRect().height > 0;
      }, null, { timeout: 15000 });

      const card = page.locator('#side-active-card');
      const body = page.locator('#side-active-feed');
      const grip = page.locator('#side-active-grip');
      const fold = page.locator('#side-active-collapse');
      const footAuto = page.locator('#side-auto-toggle');

      // 1. Gateway Index rendered inside #side-active-card with no auto-rotate inside card
      await page.waitForFunction(() => document.querySelectorAll('#side-active-feed .live-reading').length === 7, null, { timeout: 5000 });
      assert.equal(await card.locator('#side-auto-toggle').count(), 0, 'auto-rotate toggle must not live inside ACTIVE card');

      // 2. Variant A: Global auto-rotate switch lives in sidebar footer above #log-toggle-btn and works even when current='official'
      assert.equal(await footAuto.isVisible(), true, `${mode}: footer auto-rotate switch must be visible even on non-money current target`);
      const orderOk = await page.evaluate(() => {
        const autoEl = document.getElementById('side-auto');
        const logBtn = document.getElementById('log-toggle-btn');
        return Boolean(autoEl && logBtn && autoEl.parentElement === logBtn.parentElement && (autoEl.compareDocumentPosition(logBtn) & Node.DOCUMENT_POSITION_FOLLOWING));
      });
      assert.equal(orderOk, true, 'auto-rotate row must sit in sidebar footer directly above Logs button');
      assert.equal(await footAuto.getAttribute('aria-checked'), 'true');
      await footAuto.click();
      await page.waitForFunction(() => document.getElementById('side-auto-toggle')?.getAttribute('aria-checked') === 'false');
      await footAuto.click();
      await page.waitForFunction(() => document.getElementById('side-auto-toggle')?.getAttribute('aria-checked') === 'true');

      // 3. Compact geometry, overflow scroll, right-aligned balances & rates
      const compact = await card.evaluate(el => {
        const r = el.getBoundingClientRect();
        const b = document.getElementById('side-active-feed');
        return { w: Math.round(r.width), h: Math.round(r.height), overflow: b.scrollHeight - b.clientHeight };
      });
      if (!mobile) {
        assert.equal(compact.h, 137, `desktop compact height must be 137px, got ${compact.h}`);
        assert(compact.w >= 210 && compact.w <= 240, `desktop compact width in sidebar expected 210..240, got ${compact.w}`);
        const wide = await page.evaluate(() => {
          const c = document.getElementById('side-active-card');
          return { pop: c.hasAttribute('data-wide-pop'), max: getComputedStyle(c).maxWidth };
        });
        assert.equal(wide.pop, false, 'compact card must not claim wide-pop while it fits the column');
      }
      assert(compact.overflow > 0, `${mode}: 6 gateways must scroll internally`);

      // 4. Short list shrinks with zero blank space underneath
      await page.evaluate(async () => {
        await fetch('/__fixture/count?n=1', { method: 'POST' });
        await activeFeedTick();
      });
      const one = await card.evaluate(el => {
        const r = el.getBoundingClientRect();
        const b = document.getElementById('side-active-feed');
        return { h: Math.round(r.height), overflow: b.scrollHeight - b.clientHeight };
      });
      assert(one.h < 110 && one.overflow === 0, `${mode}: 1 gateway must shrink without empty tail: ${JSON.stringify(one)}`);

      // Restore 6 gateways, verify collapse (shows low balance alert AgentRouter $6.25) and resize
      await page.evaluate(async () => {
        await fetch('/__fixture/count?n=6', { method: 'POST' });
        await activeFeedTick();
      });
      await fold.click();
      assert.equal(await fold.getAttribute('aria-expanded'), 'false');
      const foldedH = Math.round((await card.boundingBox()).height);
      assert.equal(foldedH, 34, `${mode}: collapsed height must be 34px`);
      assert.match(await card.innerText(), /AgentRouter\s+\$6\.25/);
      await fold.click();
      assert.equal(await fold.getAttribute('aria-expanded'), 'true');

      await grip.click();
      const expanded = await card.boundingBox();
      assert(Math.round(expanded.height) > 137, `${mode}: grip click must expand height cap`);
      await grip.press('Home');

      console.log(`${mode}: ACTIVE Gateway Index + Footer Auto-Rotate UI verified`);
      await page.close();
    }
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
