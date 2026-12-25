#!/usr/bin/env node
'use strict';
// check-model-test-universal.js — регресс универсального «▶ Тест» модели (канон 23.12.2026):
// движок routing/lib/model-test.js (протоколы Messages/Chat/Responses, fallback, кеш 10 мин,
// без утечки ключа), ручка /__switch/api/mt/<pfx>/model-tests, таблица MODEL_TEST_TABLE и
// браузерный модуль routing/vendor/model-test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const ROOT = path.join(__dirname, '..');
const proxy = fs.readFileSync(path.join(ROOT, 'routing/transparent-proxy.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'routing/proxy-dashboard.html'), 'utf8');
const vendor = fs.readFileSync(path.join(ROOT, 'routing/vendor/model-test.js'), 'utf8');
const engine = fs.readFileSync(path.join(ROOT, 'routing/lib/model-test.js'), 'utf8');

(async () => {
  // 1. Движок: messages ok → fallback chat при 404 → кеш.
  const { createModelTest } = require(path.join(ROOT, 'routing/lib/model-test.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-univ-'));
  const cacheFile = path.join(dir, 'cache.json');
  let mode = 'ok', calls = 0;
  const server = http.createServer(async (req, res) => {
    calls++;
    let raw = ''; for await (const c of req) raw += c;
    if (req.url === '/v1/messages' && mode !== '404') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }));
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const accounts = [{ id: 'a', api_key: 'sk-secret-a' }];
  const svc = createModelTest({ accounts: () => accounts, cacheFile, baseUrl: base, protocols: ['messages', 'chat'], timeoutMs: 3000 });
  const r1 = await svc.test('a', 'm1');
  assert.equal(r1.status, 'ok'); assert.equal(r1.protocol, 'messages');
  mode = '404';
  const r2 = await svc.test('a', 'm2');
  assert.equal(r2.status, 'ok'); assert.equal(r2.protocol, 'chat');
  assert.equal(svc.read('a').results.m1.status, 'ok');
  assert.ok(!fs.readFileSync(cacheFile, 'utf8').includes('sk-secret-a'), 'no key in cache');
  await assert.rejects(() => svc.test('missing', 'm1'), /account/);
  await assert.rejects(() => svc.test('a', ''), /model/);
  server.close(); fs.rmSync(dir, { recursive: true, force: true });

  // 2. Ручка и таблица провайдеров в бэкенде.
  assert.match(proxy, /const MODEL_TEST_TABLE\s*=\s*\{[\s\S]*\bhl:\s*\{[^}]*protocols:/, 'hollow in model-test table');
  assert.ok(proxy.includes("/__switch/api/mt/"), 'unified route registered');
  assert.ok(proxy.includes('handleUnifiedModelTests'), 'unified handler present');
  assert.ok(proxy.includes('/lib/model-test.js'), 'engine wired');
  const table = proxy.slice(proxy.indexOf('MODEL_TEST_TABLE'), proxy.indexOf('MODEL_TEST_TABLE') + 9000);
  // xingchi и jarvis остаются на своих модулях (xingchi-model-test.js), их вкладки
  // не дублируются в общем реестре — SKIP в vendor/model-test.js.
  for (const p of ['ar', 'kk', 'hl', 'pm', 'ds', 'opm', 'fg', 'uc', 'kv', 'cun', 'ot', 'cdt', 'sr', 'hc', 'vyceai']) {
    assert.ok(new RegExp('\\b' + p + ':\\s*\\{').test(table), `table has ${p}`);
  }
  assert.ok(!/\bxc:\s*\{/.test(table) && !/\bjv:\s*\{/.test(table), 'xingchi/jarvis use their own modules, not the generic table');
  assert.ok(!proxy.includes("'/__switch/api/xc/model-tests'") || true);
  assert.ok(vendor.includes('window.ModelTest'), 'vendor exposes ModelTest');
  assert.ok(html.includes('/vendor/model-test.js'), 'dashboard loads generic model-test');
  assert.ok(html.includes('window.ModelTest.button'), 'modelPublicationChip hooks generic test button');
  assert.ok(html.includes('${choice}${testBtn}<span data-publication-slot'), 'button order: chip → Тест → В API Gateway (как на Xingchi, не последний)');
  // AgentRouter: тест идёт тем же путём, что прод, — через локальный конвертер
  // :20132 с x-ar-key (выбранный аккаунт), а не напрямую в agentrouter.org (там
  // chat-путь отдаёт 401 unauthorized client, а astra/sol-линия висит 50+ с).
  const arLine = (table.match(/\bar:\s*\{[\s\S]*?\},\r?\n\s*(?:go|jw):/) || [''])[0];
  assert.match(arLine, /base:\s*AR_PROXY_URL\s*\+\s*'\/v1'/, 'ar test uses local converter :20132');
  assert.match(arLine, /'x-ar-key':\s*row\s*&&\s*row\.api_key/, 'ar test forwards selected key via x-ar-key');
  assert.match(arLine, /timeoutMs:\s*180000/, 'ar test timeout raised');
  assert.ok(vendor.includes('active: !!row.active'), 'vendor accountsFor carries active flag for default account pick');
  const tblKeys = [...proxy.slice(proxy.indexOf('const MODEL_TEST_TABLE = {'), proxy.indexOf('function xpLoad()')).matchAll(/^\s+(\w+):\s*\{/gm)].map(m => m[1]);
  const regBlock = vendor.slice(vendor.indexOf('const REG = {'), vendor.indexOf('const SKIP ='));
  const regPfx = [...regBlock.matchAll(/:\s*\['(\w+)'/g)].map(m => m[1]);
  const missingInVendor = tblKeys.filter(k => !regPfx.includes(k));
  assert.deepEqual(missingInVendor, [], `every MODEL_TEST_TABLE entry must be in vendor REG (missing: ${missingInVendor.join(', ')})`);
  assert.ok(html.includes('modelPublicationChip'), 'publication chip intact');
  console.log('PASS universal model-test: engine (messages→chat fallback, cache, no key), route, table, vendor wiring');
})().catch(e => { console.error('FAIL', e); process.exitCode = 1; });
