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
        const chip = raw => page.locator(`#pm-models-list [data-publication-chip="premier/${raw}"]`);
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
        const reloadCatalog = async mode => {
            await upstream(mode);
            const made = page.waitForResponse(response => new URL(response.url()).pathname === '/__switch/api/pm/models'
                && new URL(response.url()).searchParams.get('force') === '1');
            await page.locator('#pm-models button[onclick="loadPmModels(true)"]').click();
            await made;
        };
        const marker = (locator, label) => locator.getByText(label, { exact: true });
        const pickerLabel = async () => (await snapshot()).claude.picker.options.find(option => option.model === id + '[1m]')?.label;
        const noPublicationWrites = () => assert.deepEqual(fs.readFileSync(fixture.paths.manifestPath), manifestBefore);
        await page.goto(fixture.url, { waitUntil: 'load' });
        await open('premier');
        await toggle.waitFor();
        await page.waitForFunction(id => document.querySelector(`[data-publication-id="${id}"]`)?.checked, id);
        await page.locator('#pm-mm-sonnet').selectOption(models.vanished);
        assert.equal(await pickerLabel(), originalMetadata.displayName);
        await reloadCatalog('missing');
        await marker(vanished, missing).waitFor();
        assert.equal(await page.locator('#pm-mm-sonnet').inputValue(), models.vanished, 'catalog changes must not erase the tier draft');
        assert.equal(await page.locator('#pm-mm-haiku option').evaluateAll(options => options.some(option => option.value === 'vendor/deepseek-fixture')), false);
        assert.equal(await toggle.isChecked(), true);
        assert.equal(await toggle.isEnabled(), true);
        assert.equal(await vanished.getByRole('button', { name: models.vanished, exact: true }).isDisabled(), true);
        assert.equal(await survivor.getByRole('button', { name: models.survivor, exact: true }).isEnabled(), true);
        await vanished.getByRole('button', { name: /^Копировать/ }).click();
        assert.deepEqual(await page.evaluate(() => window.__copied), ['/model ' + id + '[1m]']);
        assert.equal(await pickerLabel(), originalMetadata.displayName + ' · ' + missing);
        noPublicationWrites();
        await page.locator('#pm-models').scrollIntoViewIfNeeded();
        await screenshot(page, 'provider-missing');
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
        await marker(vanished, unknown).waitFor();
        assert.equal(await toggle.isEnabled(), true);
        assert.equal(await pickerLabel(), originalMetadata.displayName + ' · ' + unknown);
        await reloadCatalog('empty');
        await marker(vanished, missing).waitFor();
        await marker(survivor, missing).waitFor();
        assert.equal(await pickerLabel(), originalMetadata.displayName + ' · ' + missing);
        await reloadCatalog('full');
        await vanished.getByRole('button', { name: models.vanished, exact: true }).isEnabled().then(async enabled => {
            if (!enabled) await page.waitForFunction(id => !document.querySelector(`[data-publication-chip="${id}"] .pm-model-apply`)?.disabled, id);
        });
        assert.equal(await marker(vanished, missing).count(), 0);
        assert.equal(await pickerLabel(), originalMetadata.displayName);
        assert.equal(await toggle.isChecked(), true);
        noPublicationWrites();
        await reloadCatalog('missing');
        await marker(vanished, missing).waitFor();
        await page.reload({ waitUntil: 'load' });
        await marker(vanished, missing).waitFor();
        await toggle.click();
        await vanished.waitFor({ state: 'detached' });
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
        assert.deepEqual(errors, []);
        return { width, screenshots, run: fixture.run, manifestRevision: after.manifest.revision };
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
            try { rows.push(await scenario(browser, width)); console.log(`PASS Premier catalog, Gateway, Claude picker and OFF width=${width}`); }
            catch (error) { console.error(`FAIL width=${width}\n${error.stack}`); process.exitCode = 1; }
        }
    } finally {
        await browser.close();
        fs.writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify({ rows, ok: !process.exitCode }, null, 2) + '\n');
        console.log('PREMIER_MODELS_EVIDENCE ' + evidence);
    }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
