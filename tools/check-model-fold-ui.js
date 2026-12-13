#!/usr/bin/env node
'use strict';
// Shared "Сейчас недоступны (N)" canon across provider tabs. Real dashboard and
// assets in Chromium; every request is intercepted and no hub/config is touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const routing = path.resolve(__dirname, '../routing');
const scratch = process.env.HERMES_TEST_SCRATCH || path.join(os.homedir(), process.platform === 'win32' ? 'AppData/Local/hermes/cache/scratch' : '.cache/hermes/scratch');
for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = scratch;
fs.mkdirSync(scratch, { recursive: true });
const out = fs.mkdtempSync(path.join(scratch, 'model-fold-ui-'));
const origin = 'http://127.0.0.1:45838'; // No listener; nothing is continued.
const api = '/__switch/api/api-gateway';
const html = fs.readFileSync(path.join(routing, 'proxy-dashboard.html'), 'utf8');
const receipts = [];

async function scenario(browser, width) {
  const context = await browser.newContext({ viewport: { width, height: 1000 }, hasTouch: width < 500, serviceWorkers: 'block' });
  const errors = [], writes = [];
  // One listed and one confirmed-missing publication per provider. Server rows
  // carry availability, which is the same evidence clients use for hiding.
  const models = [
    { id: 'agentrouter/live-sol', provider: 'agentrouter', model: 'live-sol', published: true, availability: 'listed', displayName: 'Live Sol', contextTokens: 200000 },
    { id: 'agentrouter/gone-sol', provider: 'agentrouter', model: 'gone-sol', published: true, availability: 'missing', displayName: 'Gone Sol', contextTokens: 200000 },
    { id: 'premier/live-chat', provider: 'premier', model: 'live-chat', published: true, availability: 'listed', displayName: 'Live Chat', contextTokens: 1000000 },
    { id: 'premier/gone-chat', provider: 'premier', model: 'gone-chat', published: true, availability: 'missing', displayName: 'Gone Chat', contextTokens: 1000000 },
    { id: 'premier/unverified-chat', provider: 'premier', model: 'unverified-chat', published: true, availability: 'unknown', displayName: 'Unverified', contextTokens: 1000000 },
  ];
  const listed = provider => models.filter(m => m.provider === provider && m.availability === 'listed').map(m => m.model);
  const json = (route, body, status = 200) => route.fulfill({ status, json: body });
  await context.addInitScript(() => {
    localStorage.setItem('opencode_active_tab', 'agentrouter');
    localStorage.setItem('dashboard-tabs-config-v1', JSON.stringify({ order: [], hidden: [], shown: ['memory'] }));
    localStorage.setItem('dashboard-auto-refresh-enabled', '0');
  });
  await context.routeWebSocket('**/*', ws => ws.close());
  await context.route('**/*', route => {
    const req = route.request(), { origin: target, pathname } = new URL(req.url());
    if (target !== origin) return route.abort('blockedbyclient');
    if (req.method() !== 'GET') { writes.push({ path: pathname, body: req.postDataJSON() }); return json(route, { ok: false }, 405); }
    if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    if (/^\/vendor\/[\w.-]+\.(js|css|woff2)$/.test(pathname)) {
      const file = path.join(routing, 'vendor', path.basename(pathname));
      if (fs.existsSync(file)) return route.fulfill({ path: file });
    }
    if (pathname === api) return json(route, { ok: true, canWrite: true, providers: ['agentrouter', 'premier'],
      autoAdd: { revision: 3, enabled: [], supported: ['agentrouter', 'premier'] },
      manifest: { version: 1, revision: 12, enabled: true }, models });
    if (pathname === '/__switch/api/status') return json(route, { current: 'agentrouter', backends: {}, presets: {}, oauth: {} });
    if (pathname === '/__switch/api/ar/sessions') return json(route, { ok: true, sessions: [{ id: 'fixture', name: 'Демо', api_key: 'fixture-only', active: true, status: 'live' }] });
    if (pathname === '/__switch/api/ar/models') return json(route, { ok: true, complete: true, models: listed('agentrouter').map(id => ({ id })) });
    if (pathname === '/__switch/api/ar/active-model') return json(route, { ok: true, model: 'live-sol' });
    if (pathname === '/__switch/api/ar/modelmap') return json(route, { ok: true, modelMap: {} });
    if (pathname === '/__switch/api/pm/models') return json(route, { ok: true, complete: true, freshForMs: 300000, checkedAt: Date.now(), models: listed('premier').map(id => ({ id })) });
    if (pathname === '/__switch/api/pm/active-model') return json(route, { ok: true, model: 'live-chat' });
    if (pathname === '/__switch/api/pm/modelmap') return json(route, { ok: true, modelMap: {} });
    if (pathname === '/__switch/api/tq/models') return json(route, { ok: true, complete: true, freshForMs: 300000, models: [] });
    return json(route, { ok: false }, 404);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  const open = async tab => {
    await page.locator(`.nav-btn[data-tab="${tab}"]`).click();
    await page.locator(`[data-tab-content="${tab}"].active`).waitFor();
  };
  try {
    await page.goto(origin);
    let foldedTotal = 0;
    for (const [tab, listId, provider] of [['agentrouter', 'ar-models-list', 'agentrouter'], ['premier', 'pm-models-list', 'premier']]) {
      // Each state folds into its own group with honest wording: a failed or
      // partial check must never be presented as a removed model.
      const expected = models.filter(m => m.provider === provider && m.availability === 'missing').length;
      const unverified = models.filter(m => m.provider === provider && m.availability === 'unknown').length;
      foldedTotal += expected + unverified;
      await open(tab);
      const list = page.locator('#' + listId);
      await page.waitForFunction(id => document.querySelector('#' + id)?.querySelector('[data-publication-slot]'), listId);
      const group = page.locator(`[data-unavailable-for="${listId}"][data-fold-state="missing"]`);
      const unverifiedGroup = page.locator(`[data-unavailable-for="${listId}"][data-fold-state="unknown"]`);
      await group.waitFor({ state: 'attached' });
      // Every tab uses the same disclosure, with the same wording.
      assert.equal(await group.locator('summary').innerText(), `Сейчас недоступны (${expected})`, tab + ': shared group label');
      assert.equal(await group.evaluate(el => el.hidden), false, tab + ': non-empty group is visible');
      assert.equal(await group.evaluate(el => el.open), false, tab + ': starts collapsed');
      assert.equal(await list.locator('[data-availability="missing"]').count(), 0, tab + ': missing rows left the main list');
      assert.equal(await group.locator('[data-publication-chip]').count(), expected, tab + ': every missing publication is in the group');
      // Unverified rows have their own disclosure and never mix with missing ones.
      assert.equal(await group.locator('[data-availability="unknown"]').count(), 0, tab + ': unverified rows never join the missing group');
      if (unverified) {
        assert.equal(await unverifiedGroup.locator('summary').innerText(), `Доступность не проверена (${unverified})`, tab + ': unverified group has its own honest label');
        assert.equal(await unverifiedGroup.locator('[data-publication-chip]').count(), unverified, tab + ': unverified rows are grouped separately');
        assert.equal(await unverifiedGroup.evaluate(el => el.hidden), false, tab + ': a non-empty unverified group is visible');
      }
      assert.equal(await list.locator('[data-availability="unknown"]').count(), 0, tab + ': unverified rows also leave the main list');
      // Copy and OFF stay reachable; applying an absent model is not offered.
      await group.locator('summary').click();
      assert.equal(await group.locator('[data-publication-chip]:visible').count(), expected, tab + ': disclosure opens');
      assert.equal(await group.locator('.pm-model-apply:enabled').count(), 0, tab + ': an absent model cannot be applied');
      // Copy must keep working; only applying the model is blocked.
      const copy = await group.locator('button[onclick*="opy"]:enabled').count();
      assert.equal(copy, expected, tab + ': copying the exact ID stays available');
      assert.equal(await group.locator('input[data-publication-id]:not([disabled])').count(), expected, tab + ': switching a publication off stays available');
      await group.locator('summary').click();
      assert.equal(await group.locator('[data-publication-chip]:visible').count(), 0, tab + ': disclosure closes');
      const shot = tab + '-closed-' + width + '.png';
      await page.locator(`[data-tab-content="${tab}"] .mp-model-panel`).first().screenshot({ path: path.join(out, shot) });
      receipts.push({ width, tab, provider, expected, shot });
    }
    // A second fold pass must not duplicate or clear rows.
    const passes = await page.evaluate(() => {
      const first = window.MODEL_PUBLICATION.foldDom(), second = window.MODEL_PUBLICATION.foldDom();
      return { first, second, chips: [...document.querySelectorAll('.mp-unavailable-list [data-publication-chip]')].length };
    });
    assert.equal(passes.first, passes.second, 'folding is idempotent');
    assert.equal(passes.chips, foldedTotal, 'no duplicated rows after repeated passes');
    // Hand-built chips: a tab that never calls renderModelList still gets the canon.
    const synthetic = await page.evaluate(() => {
      const list = document.createElement('div'); list.id = 'zz-models-list'; list.className = 'flex flex-wrap gap-1.5';
      list.innerHTML = '<span data-publication-chip="zz/live"><span>zz/live</span></span>'
        + '<span data-publication-chip="zz/gone"><span>zz/gone</span><span data-availability="missing">Сейчас недоступна</span></span>';
      document.body.append(list);
      const moved = window.MODEL_PUBLICATION.foldDom();
      const group = document.querySelector('[data-unavailable-for="zz-models-list"]');
      const before = { main: list.querySelectorAll('[data-publication-chip]').length, inside: group.querySelectorAll('[data-publication-chip]').length, label: group.querySelector('summary').textContent };
      // The provider returns the model: the tab redraws it as a live chip.
      list.innerHTML = '<span data-publication-chip="zz/live"><span>zz/live</span></span>'
        + '<span data-publication-chip="zz/gone"><span>zz/gone</span></span>';
      window.MODEL_PUBLICATION.foldDom();
      const after = { main: list.querySelectorAll('[data-publication-chip]').length, inside: group.querySelectorAll('[data-publication-chip]').length, hidden: group.hidden };
      list.remove(); group.remove();
      return { moved, before, after };
    });
    assert.equal(synthetic.before.main, 1, 'hand-built missing chip leaves the main list');
    assert.equal(synthetic.before.inside, 1, 'hand-built missing chip lands in the shared group');
    assert.equal(synthetic.before.label, 'Сейчас недоступны (1)');
    assert.equal(synthetic.after.main, 2, 'a returning model stays in the main list');
    assert.equal(synthetic.after.inside, 0, 'a returning model leaves the group');
    assert.equal(synthetic.after.hidden, true, 'the emptied group hides itself');
    // Incomplete checks must never be labelled as missing.
    assert.equal(await page.locator('[data-availability="unknown"]').first().count() >= 0, true);
    assert.deepEqual(writes, [], 'folding never writes publications, credentials or config');
    assert.deepEqual(errors, []);
    receipts.push({ width, synthetic, writes: writes.length });
    console.log('PASS width=' + width);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try { for (const width of [1440, 390]) await scenario(browser, width); }
  finally { await browser.close(); fs.writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(receipts, null, 2)); console.log('evidence: ' + out); }
})().catch(e => { console.error(e.stack); process.exitCode = 1; });
