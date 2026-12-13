'use strict';

// Actual dashboard and publication HTTP/writers; only Premier's upstream catalog is simulated.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const scratch = process.env.HERMES_TEST_SCRATCH || (process.platform === 'win32'
    ? path.join(os.homedir(), 'AppData/Local/hermes/cache/scratch') : path.join(os.homedir(), '.cache/hermes/scratch'));
fs.mkdirSync(scratch, { recursive: true });
const evidence = fs.mkdtempSync(path.join(scratch, 'premier-model-availability-'));
const models = { survivor: 'glm-5.3-flash', vanished: 'vendor/deepseek-fixture' };
const id = 'premier/' + models.vanished;
const missing = 'Сейчас недоступна';
const unknown = 'Доступность не проверена';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

async function start() {
    const child = spawn(process.execPath, [path.join(root, 'tools/model-publication-preview.js')], {
        cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HERMES_TEST_SCRATCH: scratch, PUBLICATION_PREVIEW_PORT: '0', PUBLICATION_PREVIEW_PREMIER: '1' },
    });
    let output = '', stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const closed = once(child, 'exit');
    const receipt = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('preview boot timeout: ' + stderr)), 10000);
        child.once('exit', code => { clearTimeout(timer); reject(new Error('preview exited: ' + code + ' ' + stderr)); });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.stdout.on('data', data => {
            output += data;
            const line = output.split(/\r?\n/).find(value => value.startsWith('PUBLICATION_PREVIEW '));
            if (!line) return;
            try { const parsed = JSON.parse(line.slice('PUBLICATION_PREVIEW '.length)); clearTimeout(timer); resolve(parsed); } catch {}
        });
    }).catch(error => { child.kill(); throw error; });
    assert.equal(receipt.pid, child.pid);
    return { ...receipt, async stop() {
        child.kill(); await closed;
        await assert.rejects(fetch(receipt.url + '/__publication-preview/ready', { signal: AbortSignal.timeout(1000) }));
        assert.equal(stderr, '');
    } };
}

async function scenario(browser, width) {
    const fixture = await start();
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', hasTouch: width < 500 });
    const errors = [];
    const screenshots = {};
    const request = async (suffix, options) => {
        const response = await fetch(fixture.url + suffix, options);
        assert.equal(response.status, 200, suffix);
        return response.json();
    };
    const snapshot = () => request('/__publication-preview/state');
    const upstream = mode => request('/__publication-preview/premier-catalog', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
    });
    const screenshot = async (page, suffix) => {
        const file = path.join(evidence, `${suffix}-${width}.png`);
        await page.screenshot({ path: file });
        screenshots[suffix] = file;
    };
    try {
        const initial = await snapshot();
        const originalSettings = read(fixture.paths.settingsPath);
        const manifestBefore = fs.readFileSync(fixture.paths.manifestPath);
        const originalMetadata = initial.manifest.models[id];
        assert.ok(originalMetadata, 'test must start with both Premier publications');
        await context.addInitScript(() => {
            localStorage.setItem('opencode_active_tab', 'premier');
            localStorage.setItem('dashboard-auto-refresh-enabled', '0');
            window.__copied = [];
            Object.defineProperty(navigator, 'clipboard', { configurable: true,
                value: { writeText: async text => window.__copied.push(text) } });
        });
        await context.route('**/*', route => new URL(route.request().url()).origin === fixture.url
            ? route.continue() : route.abort('blockedbyclient'));
        const page = await context.newPage();
        page.setDefaultTimeout(11000);
        page.on('pageerror', error => errors.push(error.message));
        const panel = page.locator('#pm-models');
        const chip = raw => panel.locator(`[data-publication-chip="premier/${raw}"]`);
        const unavailable = panel.locator('details[data-fold-state="missing"]');
        const summary = unavailable.locator('summary');
        const expectGroup = async (count, expanded = false) => {
            await summary.waitFor({ state: count ? 'visible' : 'hidden' });
            if (!count) return;
            assert.equal(await summary.innerText(), `Сейчас недоступны (${count})`);
            assert.equal(await unavailable.evaluate(el => el.open), expanded);
            assert.equal(await unavailable.locator('[data-publication-chip]').count(), count);
        };
        // An inconclusive check keeps its own disclosure and must never be
        // counted as a removed model.
        const expectUnverified = async count => {
            const group = panel.locator('details[data-fold-state="unknown"]');
            await group.locator('summary').waitFor({ state: count ? 'visible' : 'hidden' });
            assert.equal(await group.locator('summary').innerText(), `Доступность не проверена (${count})`);
            assert.equal(await group.locator('[data-publication-chip]').count(), count);
        };
        const vanished = chip(models.vanished);
        const survivor = chip(models.survivor);
        const toggle = vanished.getByRole('switch');
        const gatewayRow = page.locator(`#api-gateway-root .ag-model[data-model-id="${id}"]`);
        const open = async tab => {
            const activeTab = page.locator(`[data-tab-content="${tab}"].active`);
            if (await activeTab.count()) return;
            await page.locator(`.nav-btn[data-tab="${tab}"]`).click();
            await activeTab.waitFor();
        };
        const feedback = page.locator('#pm-models [data-pm-catalog-status]');
        const reloadCatalog = async (mode, button = page.locator('#pm-models button[onclick="loadPmModels(true)"]')) => {
            await upstream(mode);
            const made = page.waitForResponse(response => new URL(response.url()).pathname === '/__switch/api/pm/models'
                && new URL(response.url()).searchParams.get('force') === '1');
            await button.click();
            await made;
        };
        const marker = (locator, label) => locator.getByText(label, { exact: true });
        const pickerLabel = async () => (await snapshot()).claude.picker.options.find(option => option.model === id + '[1m]')?.label;
        const visibleEverywhere = async expected => {
            const state = await snapshot();
            assert.equal(state.claude.picker.options.some(option => option.model === id + '[1m]'), expected, 'Claude picker');
            assert.ok(state.opencode.every(target => target.models.includes(id) === expected), 'every OpenCode target');
            assert.equal((await request('/openai/v1/models')).data.some(model => model.id === id), expected, 'Hermes discovery');
            assert.deepEqual(state.manifest.models[id], originalMetadata, 'catalog checks never unpublish a model');
            assert.equal(state.claude.current, originalSettings.model);
        };
        const noPublicationWrites = () => assert.deepEqual(fs.readFileSync(fixture.paths.manifestPath), manifestBefore);
        await page.goto(fixture.url, { waitUntil: 'load' });
        await open('premier');
        await toggle.waitFor();
        await page.waitForFunction(id => document.querySelector(`[data-publication-id="${id}"]`)?.checked, id);
        await page.locator('#pm-mm-sonnet').selectOption(models.vanished);
        assert.equal(await pickerLabel(), originalMetadata.displayName);
        await expectGroup(0);
        // Hold the browser request, not the upstream outcome: observe busy before a real response.
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const manualUrl = fixture.url + '/__switch/api/pm/models?force=1';
        await page.route(manualUrl, async route => { await gate; await route.continue(); }, { times: 1 });
        const button = page.locator('#pm-models [data-pm-catalog-refresh]');
        await button.click();
        try {
            assert.match(await feedback.innerText(), /Проверяю/);
            assert.equal(await button.getAttribute('aria-busy'), 'true');
        } finally { release(); }
        await page.waitForFunction(() => document.querySelector('#pm-models [data-pm-catalog-refresh]').getAttribute('aria-busy') === 'false');
        await reloadCatalog('missing');
        await marker(vanished, missing).waitFor({ state: 'attached' });
        await expectGroup(1);
        assert.equal(await vanished.count(), 1);
        assert.equal(await vanished.isVisible(), false, 'a missing card must not clutter the main catalog');
        assert.equal(await survivor.isVisible(), true);
        await panel.scrollIntoViewIfNeeded();
        await screenshot(page, 'premier-missing-collapsed');
        await summary.focus();
        await page.keyboard.press('Enter');
        await marker(vanished, missing).waitFor();
        await expectGroup(1, true);
        assert.equal(await page.locator('#pm-mm-sonnet').inputValue(), models.vanished, 'catalog changes must not erase the tier draft');
        assert.equal(await page.locator('#pm-mm-haiku option').evaluateAll(options => options.some(option => option.value === 'vendor/deepseek-fixture')), false);
        assert.equal(await toggle.isChecked(), true);
        assert.equal(await toggle.isEnabled(), true);
        assert.equal(await vanished.getByRole('button', { name: models.vanished, exact: true }).isDisabled(), true);
        assert.equal(await survivor.getByRole('button', { name: models.survivor, exact: true }).isEnabled(), true);
        await vanished.getByRole('button', { name: /^Копировать/ }).click();
        assert.deepEqual(await page.evaluate(() => window.__copied), ['/model ' + id + '[1m]']);
        await visibleEverywhere(false);
        noPublicationWrites();
        await page.locator('#pm-models').scrollIntoViewIfNeeded();
        await screenshot(page, 'provider-missing');
        await reloadCatalog('empty');
        await marker(survivor, missing).waitFor({ state: 'attached' });
        await expectGroup(2, true); // a change in count must not close an open disclosure
        await reloadCatalog('missing');
        await marker(survivor, missing).waitFor({ state: 'detached' });
        await expectGroup(1, true);
        assert.equal(await survivor.isVisible(), true, 'a returning card moves out of the disclosure');
        noPublicationWrites();
        await open('api-gateway');
        await marker(gatewayRow, missing).waitFor();
        await gatewayRow.scrollIntoViewIfNeeded();
        const geometry = await gatewayRow.evaluate(row => {
            const id = row.querySelector('.ag-model-id').getBoundingClientRect();
            const caption = row.querySelector('.mp-caption').getBoundingClientRect();
            return { captionRight: caption.right, idLeft: id.left, overlap: caption.bottom > id.top && id.bottom > caption.top };
        });
        assert.ok(!geometry.overlap || geometry.captionRight <= geometry.idLeft, 'model ID overlaps the publication caption');
        await screenshot(page, 'gateway-missing');
        await open('premier');
        await reloadCatalog('rate-limited');
        // A failed check puts every published row it could not confirm into the
        // "не проверена" disclosure: not the main list, not the missing group.
        await marker(vanished, unknown).waitFor({ state: 'attached' });
        const unverifiedCount = await panel.locator('details[data-fold-state="unknown"] [data-publication-chip]').count();
        await expectGroup(0); // a failed check is not proof of absence
        assert.ok(unverifiedCount >= 1, 'the unconfirmed model must be grouped, not dropped');
        await expectUnverified(unverifiedCount);
        assert.equal(await panel.locator('#pm-models-list [data-availability="unknown"]').count(), 0, 'nothing unverified stays in the main list');
        const unverifiedGroup = panel.locator('details[data-fold-state="unknown"]');
        await unverifiedGroup.locator('summary').click();
        await marker(vanished, unknown).waitFor();
        assert.match(await feedback.innerText({ timeout: 2500 }), /HTTP 429/, 'a failed refresh has a visible reason, not just the unchanged badge');
        await screenshot(page, 'provider-refresh-failed');
        // The switch stays usable inside the group: an inconclusive check is not
        // a reason to lock the publication control.
        assert.equal(await toggle.isEnabled(), true);
        await unverifiedGroup.locator('summary').click();
        await visibleEverywhere(false); // no evidence of recovery in a 429
        assert.ok((await snapshot()).opencode.every(target => target.models.includes('premier/' + models.survivor)));
        await reloadCatalog('empty', page.locator('[data-tab-content="premier"]').getByRole('button', { name: '↻ Обновить', exact: true }));
        await marker(vanished, missing).waitFor({ state: 'attached' });
        await marker(survivor, missing).waitFor({ state: 'attached' });
        await expectGroup(2);
        assert.match(await feedback.innerText(), /каталог пуст/i, 'a complete empty catalog is not a failed check');
        await visibleEverywhere(false);
        await reloadCatalog('full');
        await vanished.getByRole('button', { name: models.vanished, exact: true }).isEnabled().then(async enabled => {
            if (!enabled) await page.waitForFunction(id => !document.querySelector(`[data-publication-chip="${id}"] .pm-model-apply`)?.disabled, id);
        });
        assert.equal(await marker(vanished, missing).count(), 0);
        assert.equal(await pickerLabel(), originalMetadata.displayName);
        await expectGroup(0);
        await visibleEverywhere(true);
        assert.equal(await toggle.isChecked(), true);
        noPublicationWrites();
        await reloadCatalog('missing');
        await marker(vanished, missing).waitFor({ state: 'attached' });
        await page.reload({ waitUntil: 'load' });
        await marker(vanished, missing).waitFor({ state: 'attached' });
        await expectGroup(1); // F5 resets only the disclosure, not the saved publication
        await summary.click();
        await marker(vanished, missing).waitFor();
        await toggle.click();
        await vanished.waitFor({ state: 'detached' });
        await expectGroup(0);
        const after = await snapshot();
        assert.equal(after.manifest.revision, initial.manifest.revision + 1);
        assert.equal(Object.hasOwn(after.manifest.models, id), false);
        assert.equal(await pickerLabel(), undefined);
        assert.ok(after.opencode.every(target => !target.models.includes(id)));
        const discovery = await request('/openai/v1/models');
        assert.ok(discovery.data.every(model => model.id !== id));
        await open('api-gateway');
        await gatewayRow.waitFor({ state: 'detached' });
        await open('premier');
        assert.deepEqual(Object.keys(after.manifest.models).sort(), Object.keys(initial.manifest.models).filter(model => model !== id).sort());
        const afterSettings = read(fixture.paths.settingsPath);
        assert.deepEqual({ ...afterSettings, modelPicker: originalSettings.modelPicker }, originalSettings);
        assert.deepEqual(after.guards, []);
        assert.equal(after.requests.filter(row => row.method === 'POST' && /\/(set-model|modelmap|activate)$/.test(row.pathname)).length, 0);
        await reloadCatalog('full');
        await vanished.waitFor();
        assert.equal(await toggle.isChecked(), false, 'a returning model must not be republished after OFF');
        assert.equal(await marker(vanished, missing).count(), 0);
        await open('talos');
        const talosId = 'talos/claude-fixture';
        // A confirmed-missing chip moves into the shared disclosure beside the
        // list, so both places count as the model's own row.
        const talosChip = page.locator(`#tq-models-list [data-publication-chip="${talosId}"],`
            + ` [data-unavailable-for="tq-models-list"] [data-publication-chip="${talosId}"]`);
        await talosChip.first().waitFor();
        assert.equal(await talosChip.count(), 1, 'a published Talos model must not appear in every family');
        const talosVisibility = async expected => {
            const state = await snapshot();
            const wanted = expected ? [talosId] : [];
            assert.deepEqual(state.claude.picker.options.map(row => row.model).filter(id => id.startsWith('talos/')), wanted.map(id => id + '[1m]'));
            for (const target of state.opencode) assert.deepEqual(target.models.filter(id => id.startsWith('talos/')), wanted);
            assert.deepEqual((await request('/openai/v1/models')).data.map(row => row.id).filter(id => id.startsWith('talos/')), wanted);
        };
        const talosRefresh = async mode => {
            await request('/__publication-preview/talos-catalog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
            const response = page.waitForResponse(r => new URL(r.url()).pathname === '/__switch/api/tq/models' && new URL(r.url()).search === '?force=1');
            await page.locator('#tq-models button[onclick="loadTqModels(true)"]').click();
            await response;
        };
        await talosVisibility(true);
        await talosRefresh('missing');
        // Confirmed-missing rows live in the shared collapsed group, so the badge
        // is attached but not visible until that disclosure opens.
        const talosGroups = {
            missing: page.locator('[data-unavailable-for="tq-models-list"][data-fold-state="missing"] summary'),
            unknown: page.locator('[data-unavailable-for="tq-models-list"][data-fold-state="unknown"] summary'),
        };
        await marker(talosChip, missing).waitFor({ state: 'attached' });
        await talosGroups.missing.click();
        await marker(talosChip, missing).waitFor();
        await talosGroups.missing.click();
        await talosVisibility(false);
        await talosRefresh('error');
        // A failed check is grouped separately and never reported as missing.
        await marker(talosChip, unknown).waitFor({ state: 'attached' });
        assert.equal(await page.locator('[data-unavailable-for="tq-models-list"][data-fold-state="missing"] summary').innerText(), 'Сейчас недоступны (0)');
        await talosGroups.unknown.click();
        await marker(talosChip, unknown).waitFor();
        await talosGroups.unknown.click();
        await talosVisibility(false);
        await talosRefresh('full');
        await talosChip.getByRole('button', { name: 'claude-fixture', exact: true }).waitFor();
        await talosVisibility(true);
        await page.locator('#tq-models').scrollIntoViewIfNeeded();
        await screenshot(page, 'talos-curated');
        await open('premier');
        const newId = 'premier/vendor/new-chat';
        const assertNewModel = async expected => {
            const state = await snapshot();
            assert.equal(state.claude.picker.options.some(row => row.model === newId + '[1m]'), expected, 'first-time Premier model in Claude without a toggle');
            assert.ok(state.opencode.every(target => target.models.includes(newId) === expected), 'every OpenCode target reflects Premier discovery');
            assert.equal((await request('/openai/v1/models')).data.some(row => row.id === newId), expected, 'Hermes discovery');
            assert.equal(state.claude.current, originalSettings.model);
            assert.equal(Object.hasOwn(state.manifest.models, 'premier/vendor/image-generation'), false);
            assert.equal(Object.hasOwn(state.manifest.models, id), false, 'an explicit OFF survives discovery');
            return state;
        };
        await assertNewModel(false);
        await reloadCatalog('expanded');
        const expanded = await assertNewModel(true);
        const newMeta = expanded.manifest.models[newId];
        assert.ok(newMeta, 'new Premier models must use the canonical exact route and publication metadata');
        await page.waitForFunction(id => document.querySelector(`#pm-models input[data-publication-id="${id}"]`)?.checked, newId);
        await page.locator('#pm-models').scrollIntoViewIfNeeded();
        await screenshot(page, 'premier-new-automatic');
        await reloadCatalog('rate-limited');
        await assertNewModel(true);
        await reloadCatalog('full');
        await assertNewModel(false);
        await reloadCatalog('expanded');
        const back = await assertNewModel(true);
        assert.deepEqual(back.manifest.models[newId], newMeta);
        assert.equal(back.manifest.revision, expanded.manifest.revision, 'no publication churn on a returning catalog entry');
        await talosVisibility(true);
        assert.deepEqual(back.manifest.autoPublishOff, [id]);
        await toggle.click();
        await page.waitForFunction(id => document.querySelector(`#pm-models input[data-publication-id="${id}"]`)?.checked, id);
        const restored = await snapshot();
        assert.equal(Object.hasOwn(restored.manifest, 'autoPublishOff'), false, 'explicit ON releases the durable exception');
        assert.ok((await request('/openai/v1/models')).data.some(row => row.id === id));

        // The server preference is exercised through the actual shared control.
        // Same raw model name in Premier and AgentRouter must not couple the lists.
        await open('agentrouter');
        const agentRule = page.locator('input[data-auto-add-provider="agentrouter"]');
        const agentId = 'agentrouter/vendor/new-chat';
        const ruleState = async () => (await request('/__switch/api/api-gateway')).autoAdd.enabled;
        const checkAgent = async expected => {
            const s = await snapshot();
            assert.equal(s.claude.picker.options.some(r => r.model === agentId + '[1m]'), expected, 'Claude AgentRouter');
            assert.ok(s.opencode.every(target => target.models.includes(agentId) === expected), 'OpenCode AgentRouter');
            assert.equal((await request('/openai/v1/models')).data.some(r => r.id === agentId), expected, 'Hermes AgentRouter');
            assert.ok(s.claude.picker.options.some(r => r.model === newId + '[1m]'), 'same raw Premier model stays visible');
            assert.equal(s.claude.current, originalSettings.model);
            return s;
        };
        const agentCatalog = async mode => {
            await request('/__publication-preview/agentrouter-catalog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
            return request('/__switch/api/ar/models?force=1');
        };
        await agentRule.waitFor();
        assert.deepEqual(await ruleState(), ['premier']);
        await agentCatalog('full');
        await checkAgent(false);
        await agentRule.click(); // checked follows server readback, not the native click event
        await page.waitForFunction(async () => (await (await fetch('/__switch/api/api-gateway')).json()).autoAdd.enabled.includes('agentrouter'));
        await page.waitForFunction(() => document.querySelector('input[data-auto-add-provider="agentrouter"]')?.checked === true);
        assert.deepEqual(await ruleState(), ['agentrouter','premier']);
        await agentCatalog('full');
        const firstAgentMeta = (await checkAgent(true)).manifest.models[agentId];
        await agentCatalog('rate-limited'); await checkAgent(true);
        await agentCatalog('missing'); await checkAgent(false);
        await agentCatalog('full'); assert.deepEqual((await checkAgent(true)).manifest.models[agentId], firstAgentMeta);
        await agentRule.scrollIntoViewIfNeeded();
        await screenshot(page, 'agentrouter-opt-in');
        await agentRule.click();
        await page.waitForFunction(async () => !(await (await fetch('/__switch/api/api-gateway')).json()).autoAdd.enabled.includes('agentrouter'));
        await page.waitForFunction(() => document.querySelector('input[data-auto-add-provider="agentrouter"]')?.checked === false);
        await agentCatalog('expanded');
        const final = await checkAgent(true);
        assert.equal(Object.hasOwn(final.manifest.models, 'agentrouter/not-selected-yet'), false);
        assert.deepEqual(await ruleState(), ['premier']);
        assert.deepEqual(errors, []);
        return { width, screenshots, run: fixture.run, manifestRevision: final.manifest.revision };
    } finally {
        await context.close(); await fixture.stop();
    }
}

(async () => {
    const browser = await chromium.launch({ headless: true });
    const rows = [];
    try {
        const widths = process.argv.includes('--desktop-only') ? [1440] : [1440, 390];
        for (const width of widths) {
            try { rows.push(await scenario(browser, width)); console.log(`PASS Premier discovery, AgentRouter opt-in/OFF, model return and curated Talos in Claude/OpenCode/Hermes width=${width}`); }
            catch (error) { console.error(`FAIL width=${width}\n${error.stack}`); process.exitCode = 1; }
        }
    } finally {
        await browser.close();
        fs.writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify({ rows, ok: !process.exitCode }, null, 2) + '\n');
        console.log('PREMIER_MODELS_EVIDENCE ' + evidence);
    }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
