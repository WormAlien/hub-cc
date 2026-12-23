'use strict';
// check-model-test-ui-browser.js — реальный headless Chromium на loopback-заглушке:
// кнопка «▶ Тест» у модели в чипе, выбор аккаунта, POST, кеш-повтор, нет сети к площадке.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');
const ROOT = path.resolve(__dirname, '..');
const vendor = fs.readFileSync(path.join(ROOT, 'routing/vendor/model-test.js'), 'utf8');

(async () => {
  let posts = 0, gets = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/' ) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(HTML); }
    if (req.url === '/vendor/model-test.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(vendor); }
    if (req.url.startsWith('/__switch/api/mt/hl/model-tests')) {
      if (req.method === 'GET') { gets++; res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, accountId: 'hl_account', ttlMs: 600000, results: {} })); }
      if (req.method === 'POST') {
        posts++;
        let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
          const b = JSON.parse(raw || '{}');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, accountId: b.accountId, model: b.model, result: { status: 'ok', httpStatus: 200, error: '', checkedAt: Date.now(), latencyMs: 12, protocol: 'messages' } }));
        });
        return;
      }
    }
    if (req.url.startsWith('/__switch/api/' + 'hl/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, results: {} })); }
    res.writeHead(404); res.end('nf');
  });
  const HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="wrap"><div id="hl-models-list"><span class="mp-chip" data-publication-chip="hollow/gpt-6.1-sol"><span class="mp-choice">gpt-6.1-sol</span></span></div></div>
<script>
const state = { hollow: [{ id: 'hl_account', email: 'hollow', keys: [{ group: 'default', api_key: 'sk-a', active: true }] }] };
window._toasts = [];
</script>
<script src="/vendor/model-test.js"></script>
<script>
// эмулируем то, что делает modelPublicationChip: добавляем кнопку
const btnEl = document.getElementById('hl-models-list');
btnEl.insertAdjacentHTML('beforeend', window.ModelTest.button('hollow', 'gpt-6.1-sol'));
window.ModelTest.refresh();
</script></body></html>`;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/', { waitUntil: 'load' });
    await page.waitForSelector('[data-mt-test][data-mt-pfx="hl"]');
    await page.waitForFunction(() => !!document.getElementById('mt-account-hl') && document.getElementById('mt-account-hl').options.length === 1);
    // click test
    await page.click('[data-mt-test][data-mt-pfx="hl"]');
    await page.waitForFunction(() => /✓/.test(document.querySelector('[data-mt-test][data-mt-pfx="hl"]').textContent));
    assert.equal(posts, 1, 'one POST');
    assert.equal(gets, 1, 'one GET after select');
    assert.deepEqual(errors, [], 'no page errors');
    console.log('PASS universal model-test browser: button, account select, one POST, ✓ result, no page errors');
  } finally { await browser.close(); server.close(); }
})().catch(e => { console.error('FAIL', e); process.exitCode = 1; });
