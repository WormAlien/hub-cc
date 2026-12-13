'use strict';
// Счётчик вкладки «Модели» на кнопке в сайдбаре ДО её открытия.
//
// Владелец 13.12.2026: «на кнопке вкладки модели прочерк пока не нажмешь на нее,
// не кэшируется». Прочерк был честным («ещё не мерили»), но повторялся при каждой
// перезагрузке, хотя замер уже делали.
//
// Проверяем три вещи, каждая - отдельным требованием:
//   1. без кеша и без захода во вкладку цифра появляется сама (лёгкий запрос на старте);
//   2. при загрузке этой цифры вкладка НЕ рендерится - ни KPI, ни таблицы;
//   3. прошлый замер из localStorage виден сразу и заменяется актуальным, когда придёт ответ.
//
// Запуск: node tools/check-models-navcount.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'routing/vendor/models-tab.js'), 'utf8');

// Две модели с трафиком за сутки и одна пятидневной давности: цифра счётчика - 2.
// Если фильтр «за сутки» сломается, тест увидит 3.
const DAY = 86400e3;
const health = {
  ok: true,
  window: { days: 15 },
  pairs: [
    { bk: 'agentrouter', m: 'deepseek-v4.1-flash', last_seen: new Date(Date.now() - 3600e3).toISOString() },
    { bk: 'premier', m: 'gpt-6.2-astra', last_seen: new Date(Date.now() - 7200e3).toISOString() },
    { bk: 'fregg', m: 'gpt-6.1-sol', last_seen: new Date(Date.now() - 5 * DAY).toISOString() },
  ],
  gateways: [], catalog: [], catalog_gateways: [], reliability: {}, probes: {}, warnings: [],
};

function page(seedCache) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>
<button id="nav"><span id="nav-count-models">—</span></button>
<div id="models-kpi"></div><div id="models-table"></div>
<script>${seedCache ? "localStorage.setItem('models-nav-count-v1', JSON.stringify({alive: 9, at: Date.now() - 3600e3}));" : ''}</script>
<script src="/models-tab.js"></script></body></html>`;
}

function makeServer(seedCache) {
  return http.createServer((req, res) => {
    if (req.url === '/models-tab.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      return res.end(source);
    }
    if (req.url.startsWith('/__switch/api/models/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(health));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(seedCache));
  });
}

(async () => {
  const withoutCache = makeServer(false);
  const withCache = makeServer(true);
  await new Promise(r => withoutCache.listen(0, '127.0.0.1', r));
  await new Promise(r => withCache.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true });
  const checks = [];
  try {
    // 1+2: без кеша цифра приходит сама, а вкладка остаётся нетронутой.
    const p1 = await browser.newPage();
    await p1.goto('http://127.0.0.1:' + withoutCache.address().port + '/');
    await p1.waitForFunction(
      () => document.getElementById('nav-count-models').textContent !== '—',
      null, { timeout: 8000 });
    const fresh = await p1.evaluate(() => {
      const el = document.getElementById('nav-count-models');
      return { text: el.textContent, title: el.title, cls: el.className,
        kpi: document.getElementById('models-kpi').textContent.trim(),
        table: document.getElementById('models-table').innerHTML.length };
    });
    assert.equal(fresh.text, '2', 'счётчик считает модели с трафиком за сутки, а пятидневную не берёт');
    assert.match(fresh.title, /Моделей с трафиком за сутки: 2/, 'подсказка объясняет цифру');
    assert.match(fresh.cls, /text-emerald/, 'живая цифра красится акцентом');
    assert.equal(fresh.kpi, '', 'KPI не рендерится: считаем только цифру для сайдбара');
    assert.equal(fresh.table, 0, 'таблица не рендерится: считаем только цифру для сайдбара');
    checks.push('цифра появляется без захода во вкладку, вкладка при этом не рендерится');

    // 3: прошлый замер виден сразу и заменяется актуальным.
    const p2 = await browser.newPage();
    await p2.goto('http://127.0.0.1:' + withCache.address().port + '/');
    const seeded = await p2.evaluate(() => {
      const el = document.getElementById('nav-count-models');
      return { text: el.textContent, cls: el.className };
    });
    assert.equal(seeded.text, '9', 'прошлый замер виден сразу, до ответа сервера');
    assert.match(seeded.cls, /text-faint/, 'прошлый замер приглушён: он не про сейчас');
    await p2.waitForFunction(
      () => document.getElementById('nav-count-models').textContent === '2',
      null, { timeout: 8000 });
    checks.push('кеш показывается сразу и заменяется актуальной цифрой');

    console.log('PASS счётчик вкладки «Модели»: виден без захода, кеш не врёт, вкладка не рендерится');
    console.log(JSON.stringify({ checks, browser: browser.version(), liveProviderCalls: 0 }, null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await browser.close();
    await new Promise(r => withoutCache.close(r));
    await new Promise(r => withCache.close(r));
  }
})();
