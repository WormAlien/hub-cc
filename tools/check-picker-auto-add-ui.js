#!/usr/bin/env node
'use strict';
// The actual dashboard and local assets in Chromium. Every request is intercepted;
// state lives only inside a scenario. No hub process, provider, or owner config.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const routing = path.resolve(__dirname, '../routing');
const scratch = process.env.HERMES_TEST_SCRATCH || path.join(os.homedir(), process.platform === 'win32' ? 'AppData/Local/hermes/cache/scratch' : '.cache/hermes/scratch');
for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = scratch;
fs.mkdirSync(scratch, { recursive: true });
const out = fs.mkdtempSync(path.join(scratch, 'picker-auto-add-ui-'));
const origin = 'http://127.0.0.1:45837'; // No listener; no route.continue().
const api = '/__switch/api/api-gateway';
const html = fs.readFileSync(path.join(routing, 'proxy-dashboard.html'), 'utf8');
const staticRoutes = [...new Set([...html.matchAll(/modelPublicationChip\(["']([^"']+)["']/g)].map(m => m[1]))];
const providers = [...new Set([...staticRoutes, 'freemodel', 'fm_openai', 'a6api', 'gemini'])].sort();
const tabFor = provider => ({ fm_openai: 'freemodel', vyce_openai: 'vyceai' })[provider] || provider;
const label = 'Автодобавление новых моделей в пикер';
const receipts = [];

async function scenario(browser, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 500, serviceWorkers: 'block' });
  const errors = [], writes = [], reads = [], traffic = [], screenshots = [];
  const policy = { revision: 9, enabled: [], supported: providers };
  let legacy = false, canWrite = true, noSupport = false, available = false, failure = '', failReadback = false, holdNextRead;
  const published = { id: 'agentrouter/gpt-5.6-sol', provider: 'agentrouter', model: 'gpt-5.6-sol', published: true, displayName: 'Sol', contextTokens: 200000 };
  const snapshot = () => ({ ok: true, canWrite, providers, ...(!legacy && { autoAdd: noSupport ? { ...policy, supported: [], enabled: [] } : policy }), manifest: { version: 1, revision: 27, enabled: true }, models: [published] });
  await context.addInitScript(() => {
    if (!localStorage.getItem('opencode_active_tab')) localStorage.setItem('opencode_active_tab', 'claude');
    localStorage.setItem('dashboard-tabs-config-v1', JSON.stringify({ order: [], hidden: [], shown: ['memory'] }));
    localStorage.setItem('dashboard-auto-refresh-enabled', '0');
  });
  await context.routeWebSocket('**/*', ws => ws.close());
  await context.route('**/*', async route => {
    const req = route.request(), { origin: target, pathname } = new URL(req.url());
    if (target !== origin) return route.abort('blockedbyclient');
    const json = (body, status = 200) => route.fulfill({ status, json: body });
    if (req.method() !== 'GET') {
      const body = req.postDataJSON(); writes.push({ path: pathname, body }); traffic.push('POST');
      if (pathname !== api + '/auto-add' || req.method() !== 'POST') return json({ ok: false }, 405);
      if (!body || Object.keys(body).sort().join(',') !== 'enabled,expectedRevision,provider' || !policy.supported.includes(body.provider) || typeof body.enabled !== 'boolean') return json({ ok: false }, 400);
      if (body.expectedRevision !== policy.revision) return json({ ok: false }, 409);
      if (failure === 'conflict') { policy.revision++; return json({ ok: false }, 409); }

      if (failure === 'drift') return json({ ok: true, autoAdd: { ...policy, revision: ++policy.revision, enabled: [...policy.enabled, body.provider] } });
      policy.revision++; policy.enabled = body.enabled ? [...policy.enabled, body.provider] : policy.enabled.filter(p => p !== body.provider);
      if (failure === 'lost-readback') failReadback = true;
      return json({ ok: true, autoAdd: policy });
    }
    if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    if (/^\/vendor\/[\w.-]+\.(js|css|woff2)$/.test(pathname)) {
      const file = path.join(routing, 'vendor', path.basename(pathname));
      if (fs.existsSync(file)) return route.fulfill({ path: file });
    }
    if (pathname === api) {
      reads.push(api); traffic.push('GET');
      const captured = structuredClone(snapshot()), gate = holdNextRead; holdNextRead = null;
      if (gate) { gate.started(); await gate.release; }
      return failReadback ? json({ ok: false }, 503) : json(captured);
    }
    if (pathname === '/__switch/api/status') return json({ current: 'agentrouter', backends: {}, presets: {}, oauth: {} });
    if (pathname === '/__switch/api/ar/sessions') return json({ ok: true, sessions: available ? [{ id: 'fixture', name: 'Демо', api_key: 'fixture-only', active: true, status: 'live' }] : [] });
    if (pathname === '/__switch/api/ar/models') return json({ ok: true, models: ['gpt-5.6-sol', 'gpt-6.1-sol'].map(id => ({ id })) });
    if (pathname === '/__switch/api/ar/active-model') return json({ ok: true, model: 'gpt-5.6-sol' });
    if (pathname === '/__switch/api/pm/models') return json({ ok: true, complete: true, freshForMs: 300000, models: [{ id: 'fixture-chat' }] });
    if (pathname === '/__switch/api/tq/models') return json({ ok: true, complete: true, freshForMs: 300000, models: [] });
    if (pathname === '/__switch/api/a6api/state') return json({ ok: true, canWrite: true, connected: false, tokens: [], models: [] });
    if (pathname === '/__switch/api/gemini/list') return json({ ok: true, accounts: [], server: { up: true } });
    if (pathname === '/__switch/api/gemini/models') return json({ ok: true, models: [] });
    if (pathname === '/__switch/api/freemodel/active-key') return json({ activeKey: null });
    if (pathname === '/__switch/api/freemodel/models') return json({ models: [], note: 'Каталог пуст' });
    return json({ ok: false }, 404);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));
  const open = async tab => {
    const nav = page.locator(`.nav-btn[data-tab="${tab}"]`);
    if (await nav.evaluate(b => !!b.closest('[data-extra-nav="memory"]')) && !await nav.isVisible()) await page.getByText('Чтим память', { exact: true }).first().click();
    await nav.click();
    await page.locator(`[data-tab-content="${tab}"].active`).waitFor();
  };
  try {
    await page.goto(origin);
    await open('agentrouter');
    await page.getByText('нет ключей', { exact: true }).first().waitFor();
    const catalog = page.locator('#ar-models');
    const control = catalog.getByRole('switch', { name: new RegExp(label) });
    assert.equal(await control.count(), 1, 'an empty AgentRouter catalog must have one provider auto-add switch');
    assert.equal(await control.isChecked(), false, 'absence from enabled means OFF');
    assert.equal(await control.isEnabled(), true, 'the policy is editable even when no models are listed');
    assert.deepEqual(writes, [], 'opening a catalog must not configure anything');
    const readsBefore = reads.length;
    await page.evaluate(() => Promise.all([window.MODEL_PUBLICATION.refresh(true), ...Array.from({ length: 8 }, () => window.MODEL_PUBLICATION.refresh())]));
    assert.equal(reads.length - readsBefore, 1, 'passive renders share an ongoing Gateway GET');
    // An explicit readback after an external edit must not join a GET that
    // captured the pre-edit revision. Deliver that old response last.
    let started, release;
    const captured = new Promise(resolve => { started = resolve; });
    holdNextRead = { started, release: new Promise(resolve => { release = resolve; }) };
    await page.evaluate(() => { window.__oldRead = window.MODEL_PUBLICATION.refresh(true); });
    await captured; policy.revision++;
    await page.evaluate(() => { window.__newRead = window.MODEL_PUBLICATION.refresh(true); });
    release();
    const observed = await page.evaluate(async () => (await Promise.all([window.__oldRead, window.__newRead])).map(d => d?.autoAdd.revision));
    assert.equal(observed[1], policy.revision, 'explicit readback cannot return a stale in-flight snapshot');
    const toggleFor = provider => page.locator(`input[data-auto-add-provider="${provider}"]`);
    const confirmed = (provider, enabled) => page.waitForFunction(([p, on]) => { const el = document.querySelector(`input[data-auto-add-provider="${p}"]`); return el && !el.disabled && el.checked === on; }, [provider, enabled]);
    const change = async (provider, enabled, keyboard = false) => {
      const seq = traffic.length, revision = policy.revision, count = writes.length;
      const ack = page.waitForResponse(res => res.url() === origin + api + '/auto-add' && res.request().method() === 'POST');
      const toggle = toggleFor(provider);
      if (keyboard) { await toggle.focus(); await page.keyboard.press('Space'); } else await toggle.click();
      assert.equal((await ack).status(), 200);
      await confirmed(provider, enabled);
      assert.deepEqual(writes.slice(count), [{ path: api + '/auto-add', body: { expectedRevision: revision, provider, enabled } }]);
      assert.deepEqual(traffic.slice(seq), ['POST', 'GET'], 'one write and authoritative GET; no per-provider reads');
      assert.deepEqual(snapshot().models, [published], 'changing the provider rule does not write individual model choices');
    };
    const screenshot = async (provider, suffix) => {
      const toggle = toggleFor(provider); await toggle.scrollIntoViewIfNeeded();
      const rect = await toggle.boundingBox();
      assert.ok(rect && rect.width > 0 && rect.x >= 0 && rect.x + rect.width <= width + 1, `switch outside ${width}px: ${JSON.stringify(rect)}`);
      assert.equal(await page.evaluate(() => innerWidth), width);
      if (width < 500) assert.ok(rect.height >= 44, provider + ': touch target');
      const name = suffix + '-' + width + '.png'; await page.screenshot({ path: path.join(out, name) }); screenshots.push(name);
    };
    await change('agentrouter', true, true);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#ar-models [role="switch"]')?.checked);
    await change('agentrouter', false);
    assert.match(await catalog.innerText(), /уже добавленные модели остаются/i);
    const inputs = page.locator('input[data-auto-add-provider]');
    const routes = () => inputs.evaluateAll(controls => controls.map(c => c.dataset.autoAddProvider).sort());
    // Before visiting the lazy vendor shells, every static model tab has its slot;
    // no credential, Custom, Gateway, infrastructure or unrelated tab gets one.
    assert.deepEqual(await routes(), providers.filter(p => !['gemini', 'a6api'].includes(p)), 'one control per canonical provider on every static model tab');
    for (const tab of ['freemodel', 'vyceai', 'a6api', 'gemini']) {
      await open(tab);
      if (tab === 'gemini') await page.getByRole('button', { name: /модели и тиры/ }).click();
      const pane = page.locator(`[data-tab-content="${tab}"].active`);
      for (const provider of providers.filter(p => tabFor(p) === tab)) {
        const toggle = pane.locator(`input[data-auto-add-provider="${provider}"]`);
        await toggle.waitFor();
        assert.equal(await toggle.isEnabled(), true, provider + ': empty/missing credentials must not hide the policy');
        assert.equal(await toggle.evaluate(e => !!e.closest('[data-publication-chip]')), false, provider + ': never nested in a model chip');
        await change(provider, true); await change(provider, false);
      }
      if (tab === 'gemini') {
        const before = reads.length;
        await pane.getByRole('button', { name: /модели и тиры/ }).click();
        await pane.getByRole('button', { name: /модели и тиры/ }).click();
        assert.equal(await toggleFor('gemini').count(), 1, 're-rendered empty catalog still has a single usable policy');
        await confirmed('gemini', false);
        assert.equal(reads.length, before, 'rendering the empty Gemini panel does not trigger a Gateway read loop');
        await page.reload();
        await page.getByRole('button', { name: /модели и тиры/ }).click();
        await confirmed('gemini', false);
        await open('a6api'); // restore the other lazy shell after the full reload
      }
    }
    assert.deepEqual(await routes(), providers, 'one control per canonical provider, including both FreeModel routes');
    const wrongTabs = await inputs.evaluateAll(els => els.map(e => [e.dataset.autoAddProvider, e.closest('[data-tab-content]').dataset.tabContent]));
    assert.ok(wrongTabs.every(([provider, tab]) => tab === tabFor(provider)), 'no controls on non-model tabs');
    const visited = [];
    for (const tab of new Set(providers.map(tabFor))) {
      await open(tab);
      for (const provider of providers.filter(p => tabFor(p) === tab)) {
        assert.ok(await toggleFor(provider).isVisible(), `rule not reachable in the ${tab} tab: ${provider}`);
        visited.push(provider);
      }
    }
    assert.deepEqual(visited.sort(), providers);
    await open('premier');
    await confirmed('premier', false);
    await page.waitForFunction(() => !!document.querySelector('#pm-models-list [data-publication-slot]'));
    await change('premier', true);
    available = true; await open('agentrouter'); await page.reload();
    const modelOn = page.locator('#ar-models-list [data-publication-id="agentrouter/gpt-5.6-sol"]');
    const modelOff = page.locator('#ar-models-list [data-publication-id="agentrouter/gpt-6.1-sol"]');
    await modelOff.waitFor();
    for (const [mode, expected] of [['conflict', 409], ['drift', 200]]) {
      failure = mode;
      const ack = page.waitForResponse(r => r.url() === origin + api + '/auto-add');
      await control.click(); assert.equal((await ack).status(), expected);
      await catalog.getByText(/состояние сервера/i).waitFor(); await confirmed('agentrouter', false);
    }
    failure = 'lost-readback'; await control.click();
    await catalog.getByText(/не удалось подтвердить/i).waitFor();
    assert.equal(await control.isDisabled(), true, 'unreadable state cannot look confirmed');
    failure = ''; failReadback = false; await page.reload(); await confirmed('agentrouter', true);
    assert.deepEqual(policy.enabled.slice().sort(), ['agentrouter', 'premier']);
    assert.equal(await modelOn.isChecked(), true); assert.equal(await modelOff.isChecked(), false, 'individual OFF is not changed by provider policy');
    await screenshot('agentrouter', 'owner-choice');
    await open('talos'); await confirmed('talos', false);
    assert.doesNotMatch(await page.locator('#tq-models').innerText(), /попадут только/);
    await open('premier'); await confirmed('premier', true);
    assert.doesNotMatch(await page.locator('#pm-models').innerText(), /появляются в пикере автоматически/);
    await open('agentrouter');
    const beforeGuards = writes.length;
    for (const mode of ['readonly', 'legacy', 'unsupported']) {
      canWrite = mode !== 'readonly'; legacy = mode === 'legacy'; noSupport = mode === 'unsupported';
      await page.reload();
      const message = mode === 'readonly' ? /только просмотр/i : mode === 'legacy' ? /версии хаба/i : /для этого провайдера/i;
      await catalog.locator('.mp-auto-note').getByText(message).waitFor();
      assert.equal(await control.isDisabled(), true, mode);
      assert.equal(await modelOn.isChecked(), true, 'old servers still provide real model publications');
    }
    assert.equal(writes.length, beforeGuards);
    assert.ok(writes.every(w => w.path === api + '/auto-add'), 'no activation, publication, credential or infrastructure mutation');
    assert.deepEqual(errors, []);
    receipts.push({ width, providers: visited, tabs: [...new Set(visited.map(tabFor))], screenshots, reads: reads.length, writes, finalEnabled: policy.enabled });
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try { for (const width of [1440, 390]) { await scenario(browser, width); console.log('PASS width=' + width); } }
  finally { await browser.close(); fs.writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(receipts, null, 2)); console.log('evidence: ' + out); }
})().catch(e => { console.error(e.stack); process.exitCode = 1; });
