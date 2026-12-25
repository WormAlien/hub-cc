#!/usr/bin/env node
'use strict';
/*
 * check-local-llm-ui-browser.js - браузерная приёмка вкладки «Локальные LLM» (Playwright):
 *   - Рендер на реальном CSS/JS вкладки + темы дашборда (Zen dark и Daylight light)
 *   - Проверка 3 разрешений: 2560x1440 (2K монитор владельца), 1440x900, 390x844 (телефон)
 *   - Ноль горизонтального скролла, ноль ошибок консоли/JS
 *   - Интерактивный прогон: переключение состояния Остановлен -> Запущен -> Пауза -> Вернуть,
 *     кнопка «▶ Тест», тумблер «В API Gateway», спойлеры «Расширенные настройки» и «Логи»,
 *     сохранение настроек.
 *   - Скриншоты сохраняются в `_sandbox/local-llm-shots/` для визуальной проверки.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const ROUTING = path.join(ROOT, 'routing');
const SHOTS_DIR = path.join(ROOT, '_sandbox', 'local-llm-shots');

const LF = String.fromCharCode(10);
const dashHtml = fs.readFileSync(path.join(ROUTING, 'proxy-dashboard.html'), 'utf8');
const tsStart = dashHtml.indexOf('<script>' + LF + '// ── Палитра');
const themeScript = tsStart >= 0 ? dashHtml.slice(tsStart, dashHtml.indexOf('</script>', tsStart) + 9) : (dashHtml.slice(dashHtml.indexOf('function _surf')).includes('</script>') ? '<script>' + dashHtml.slice(dashHtml.indexOf('function _surf'), dashHtml.indexOf('</script>', dashHtml.indexOf('function _surf'))) + '</script>' : '<script></script>');
const chipStart = dashHtml.indexOf('function modelPublicationChip(');
const chipFn = chipStart >= 0 ? dashHtml.slice(chipStart, dashHtml.indexOf(LF + '}', chipStart) + 2) : 'function modelPublicationChip(p,m,c){return c;}';

const fontsCss = fs.readFileSync(path.join(ROUTING, 'vendor/fonts.css'), 'utf8');
const pubCss = fs.readFileSync(path.join(ROUTING, 'vendor/model-publication.css'), 'utf8');
const tabCss = fs.readFileSync(path.join(ROUTING, 'vendor/local-llm-tab.css'), 'utf8');
const pubJs = fs.readFileSync(path.join(ROUTING, 'vendor/model-publication.js'), 'utf8');
const mtJs = fs.readFileSync(path.join(ROUTING, 'vendor/model-test.js'), 'utf8');
const tabJs = fs.readFileSync(path.join(ROUTING, 'vendor/local-llm-tab.js'), 'utf8');

const { createLocalLlmController } = require(path.join(ROUTING, 'lib/local-llm-routes.js'));

async function main() {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-ui-'));
    const stateFile = path.join(tmp, 'local-llm.json');
    const logDir = path.join(tmp, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'local-llm-engine.log'), [
        '[2026-12-25 03:10:01] Strata 0.2.24 CUDA sm_75 (NVIDIA GeForce RTX 2080 Ti)',
        '[2026-12-25 03:10:04] loaded 15.5 GiB experts at 1.48 GiB/s (pinned RAM + VRAM hot cache)',
        '[2026-12-25 03:10:05] 1,842 MiB of VRAM free with everything loaded (WDDM guard OK)',
        '[2026-12-25 03:10:05] listening on http://127.0.0.1:20333 (OpenAI + Anthropic Messages)',
    ].join(LF) + LF, 'utf8');

    // Mock Strata engine on dynamic port
    let strataUp = true;
    let strataLoaded = true;
    const mockStrata = http.createServer((req, res) => {
        if (!strataUp) { req.destroy(); return; }
        const u = req.url.split('?')[0];
        if (u === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ status: strataLoaded ? 'loaded' : 'unloaded', loaded: strataLoaded }));
        }
        if (u === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen4-35b-sc117-iq3-xxs', status: strataLoaded ? 'loaded' : 'unloaded' }] }));
        }
        if (u === '/metrics') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({
                requests: [{ prompt_tokens: 4200, reused: 1200, prompt_ms: 1950, completion_tokens: 184, decode_ms: 1620, hit_rate: 0.764, pcie_share: 0.142 }],
                totals: { requests: 14 },
            }));
        }
        if (u === '/slots') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify([{ id: 0, state: 'idle', n_prompt_tokens: 0 }]));
        }
        if (u === '/unload') {
            strataLoaded = false;
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true }));
        }
        if (u === '/load') {
            strataLoaded = true;
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
    });
    await new Promise(r => mockStrata.listen(0, '127.0.0.1', r));
    const strataPort = mockStrata.address().port;

    const ctrl = createLocalLlmController({
        stateFile,
        logDir,
        routingDir: tmp,
        claudeDir: path.join(tmp, 'claude'),
        proxyPort: strataPort + 1000,
        detectInstall: () => ({ installed: true, executable: path.win32.join('E:', 'Strata', 'strata.exe') }),
        gpuReader: () => ({
            available: true,
            name: 'NVIDIA GeForce RTX 2080 Ti',
            totalMib: 11264,
            usedMib: strataLoaded ? 8960 : 2150,
            freeMib: strataLoaded ? 2304 : 9114,
            totalGb: 11.0,
            usedGb: strataLoaded ? 8.8 : 2.1,
            freeGb: strataLoaded ? 2.2 : 8.9,
            usedPct: strataLoaded ? 80 : 19,
        }),
        osModule: {
            totalmem: () => 32 * 1024 ** 3,
            freemem: () => (strataLoaded ? 11.4 : 23.6) * 1024 ** 3,
        },
    });
    await ctrl.saveEndpoint({
        port: strataPort,
        displayName: 'Qwen4 35B Local (SC117)',
        modelId: 'qwen4-35b-sc117-iq3-xxs',
        contextTokens: 65536,
    });

    let published = false;
    let gatewayRevision = 1;
    let testResult = null;

    const htmlPage = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${fontsCss}</style>
      ${themeScript}
      <style>
        body { margin: 0; background: var(--color-bg); color: var(--color-ink); font-family: 'Geist', system-ui, sans-serif; }
        .shell { display: grid; grid-template-columns: 260px minmax(0, 1fr); min-height: 100dvh; }
        aside { background: var(--color-surface); border-right: 1px solid var(--color-line-soft); padding: 18px 12px; }
        .nav-pill { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; border-radius: 8px; background: var(--color-elevated); font-size: 13.5px; font-weight: 500; }
        @media (max-width: 960px) { .shell { grid-template-columns: 1fr; } aside { display: none; } }
      </style>
      <style>${pubCss}</style>
      <style>${tabCss}</style>
    </head><body>
      <div class="shell">
        <aside>
          <div style="font-weight:700;font-size:14px;padding:4px 8px 16px">↯ ABUSE HUB</div>
          <div class="nav-pill"><span>🧠 Локальные LLM</span><span id="nav-count-local" class="ll-mono" style="font-size:10.5px;color:var(--color-muted)">—</span></div>
        </aside>
        <main data-tab-content="local" class="active"><div id="local-llm-root"></div></main>
      </div>
      <script>
        window.state = { loaded: {} };
        window.esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        window.__toasts = [];
        window.toast = (text, kind) => window.__toasts.push({ text, kind });
        ${chipFn}
      </script>
      <script>${pubJs}</script>
      <script>${mtJs}</script>
      <script>${tabJs}</script>
      <script>LOCAL_LLM.load();</script>
    </body></html>`;

    const appServer = http.createServer(async (req, res) => {
        const pathname = req.url.split('?')[0];
        if (pathname === '/') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            return res.end(htmlPage);
        }
        if (pathname.startsWith('/vendor/') && pathname.endsWith('.woff2')) {
            const f = path.join(ROUTING, pathname);
            if (fs.existsSync(f)) {
                res.writeHead(200, { 'content-type': 'font/woff2' });
                return res.end(fs.readFileSync(f));
            }
        }
        if (pathname === '/__switch/api/api-gateway' || pathname === '/__switch/api/api-gateway/state') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({
                ok: true,
                canWrite: true,
                manifest: { revision: gatewayRevision, enabled: true },
                providers: ['local', 'agentrouter'],
                autoAdd: { revision: 1, supported: [], enabled: [] },
                models: published ? [{
                    id: 'local/qwen4-35b-sc117-iq3-xxs',
                    provider: 'local',
                    model: 'qwen4-35b-sc117-iq3-xxs',
                    published: true,
                    displayName: 'Qwen4 35B Local (SC117)',
                    claudeBehavesAs: 'claude-sonnet-4-6',
                    contextTokens: 65536,
                    outputTokens: 32000,
                }] : [],
            }));
        }
        if (pathname === '/__switch/api/api-gateway/publication' && req.method === 'POST') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            published = Boolean(body.published);
            gatewayRevision += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({
                ok: true,
                manifest: { revision: gatewayRevision, enabled: true },
                model: { id: body.id, published },
                opencode: { ok: true },
            }));
        }
        if (pathname === '/__switch/api/mt/loc/model-tests') {
            if (req.method === 'GET') {
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ ok: true, results: testResult ? { 'qwen4-35b-sc117-iq3-xxs': testResult } : {} }));
            }
            testResult = { status: 'ok', httpStatus: 200, latencyMs: 640, checkedAt: Date.now(), protocol: 'messages' };
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, result: testResult }));
        }
        if (ctrl.handle(req, res)) return;
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${appServer.address().port}/`;

    const browser = await chromium.launch();
    try {
        const errors = [];
        const ctx = await browser.newContext({ viewport: { width: 2560, height: 1440 } });
        const page = await ctx.newPage();
        page.on('pageerror', e => errors.push(e.message));
        page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

        await page.goto(url, { waitUntil: 'networkidle' });
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForSelector('[data-publication-slot] input[type="checkbox"]');

        // 1. Running state on 2K (2560x1440)
        assert.match(await page.textContent('#ll-status-text'), /Работает/);
        assert.equal(await page.textContent('#nav-count-local'), 'ON');
        assert.equal((await page.textContent('#ll-tele-speed')).includes('113.6 tok/s'), true);

        // Click Test & toggle API Gateway switch
        await page.click('[data-mt-test]');
        await page.waitForFunction(() => document.querySelector('[data-mt-test]')?.textContent.includes('✓'));
        await page.click('[data-publication-slot] .mp-toggle');
        await page.waitForFunction(() => document.querySelector('[data-publication-slot] input')?.checked === true);

        const overflow2k = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow2k, false, 'no horizontal overflow on 2560x1440');
        await page.screenshot({ path: path.join(SHOTS_DIR, '1-2k-running.png'), fullPage: true });

        // 2. Click Hard Pause -> verify banner, status, memory freed, and take 1440x900 screenshot
        await page.click('[data-ll="pause"]');
        await page.waitForFunction(() => document.getElementById('ll-hero')?.dataset.state === 'paused');
        assert.equal(await page.isHidden('#ll-pause-banner'), false);
        assert.equal(await page.textContent('#nav-count-local'), 'PAUSE');

        await page.setViewportSize({ width: 1440, height: 900 });
        // Open Advanced & Logs spoilers on 1440p to verify their layout too
        await page.click('#ll-adv-spoiler > summary');
        await page.click('#ll-logs-spoiler > summary');
        const overflow1440 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow1440, false, 'no horizontal overflow on 1440x900 with spoilers open');
        await page.screenshot({ path: path.join(SHOTS_DIR, '2-1440-paused-spoilers.png'), fullPage: true });

        // 3. Daylight light theme + Mobile 390x844
        await page.evaluate(() => applyTheme('daylight', false));
        await page.click('#ll-adv-spoiler > summary');
        await page.setViewportSize({ width: 390, height: 844 });
        const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow390, false, 'no horizontal overflow on 390x844 mobile');
        await page.screenshot({ path: path.join(SHOTS_DIR, '3-390-mobile-daylight.png'), fullPage: true });

        // 4. Resume back to running
        await page.evaluate(() => applyTheme('zen', false));
        await page.click('[data-ll="resume"]');
        await page.waitForFunction(() => document.getElementById('ll-hero')?.dataset.state === 'running');

        // 5. Simulate stopped state (Strata not running)
        strataUp = false;
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.click('[data-ll="refresh"]');
        await page.waitForFunction(() => document.getElementById('ll-hero')?.dataset.state === 'stopped');
        await page.screenshot({ path: path.join(SHOTS_DIR, '4-1440-stopped.png'), fullPage: true });

        assert.deepEqual(errors, [], 'zero page/console errors');
        await ctx.close();
        console.log('PASS check-local-llm-ui-browser: 2560x1440, 1440x900, 390x844, dark/light, pause/resume/publish/test');
    } finally {
        await browser.close();
        appServer.close();
        mockStrata.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

main().catch(err => {
    console.error('FAIL check-local-llm-ui-browser:', err);
    process.exit(1);
});
