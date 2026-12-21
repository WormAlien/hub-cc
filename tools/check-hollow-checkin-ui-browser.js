'use strict';
// Реальная Chromium-приёмка вкладки Hollow по извлечённому production-блоку
// (карточка + колонка 🎁 $500 + журнал) на loopback-заглушке API. Без сети к
// площадке, без импорта бэкенда, без чтения пула/профилей. Зеркало канона
// AgentRouter/Xingchi/JarvisAI для площадки Hollow.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'routing/proxy-dashboard.html'), 'utf8');
const start = source.indexOf('// ── Суточный сброс Hollow: трекер по канону сбора');
const end = source.indexOf('function jvPoolStats', start);
assert.ok(start > 0 && end > start, 'exact Hollow check-in function region exists');
const code = source.slice(start, end);
const theme = source.match(/<style type="text\/tailwindcss">[\s\S]*?<\/style>/)[0];
const escCode = source.match(/const esc = \(s\)[^\n]+/)[0];
const keyCode = source.match(/function isRealKey\(k\)[^\n]+/)[0];
const boxes = ['hl-checkin', 'hl-checkin-journal'].map(id => {
  const match = source.match(new RegExp('<div id="' + id + '"[^>]*></div>'));
  assert.ok(match, id + ' production container'); return match[0];
}).join('');
const accounts = [
  { id: 'fixture-default', email: 'default', api_key: 'sk-fixture-default', status: 'live' },
  { id: 'fixture-vip', email: 'vip', api_key: 'sk-fixture-vip', status: 'live' },
  { id: 'fixture-done', email: 'done', api_key: 'sk-fixture-done', status: 'live' },
  { id: 'fixture-invalid', email: 'invalid', api_key: 'placeholder', status: 'live' },
];
const fixture = `
const state={hollow:${JSON.stringify(accounts)}};
window.fixtureToasts=[];window.fixtureMenus=[];window.fixtureOpenLk=[];
function toast(text,type){fixtureToasts.push({text:String(text),type});$('toast').textContent=String(text);}
function agoShort(ts){return ts?'только что':'никогда';}
function _lsGet(k){try{return localStorage.getItem(k);}catch(e){return null;}}
function _lsSet(k,v){try{localStorage.setItem(k,v);}catch(e){}}
function closeFixtureMenu(){const m=$('fixture-menu');if(m)m.remove();}
function popMenu(ev,items){
  ev.preventDefault();ev.stopPropagation();
  const copy=items.map(it=>({icon:it.icon,label:it.label,run:String(it.run),hint:it.hint||''}));
  fixtureMenus.push({items:copy});
  closeFixtureMenu();
  const el=document.createElement('div');el.id='fixture-menu';
  el.className='fixed z-[200] min-w-[210px] py-1 rounded-lg border border-line-soft bg-elevated shadow-xl text-xs';
  copy.forEach(it=>{
    const b=document.createElement('button');b.type='button';b.dataset.icon=it.icon;
    b.className='w-full text-left px-3 py-1.5 flex items-center gap-2 text-ink hover:bg-surface';
    b.textContent=it.icon+' '+it.label;
    b.onclick=()=>{closeFixtureMenu();new Function(it.run)();};
    el.appendChild(b);
  });
  document.body.appendChild(el);
  const r=ev.currentTarget.getBoundingClientRect();
  const w=el.offsetWidth,h=el.offsetHeight;
  el.style.left=Math.max(8,Math.min(window.innerWidth-w-8,r.left+r.width/2-w/2))+'px';
  el.style.top=(r.bottom+h+8>window.innerHeight?Math.max(8,r.top-h-4):r.bottom+4)+'px';
}
async function hlOpenLk(id){fixtureOpenLk.push(String(id));toast('🌐 fixture open '+id,'info');}
function renderHl(){
  const el=$('hl-list');if(!el)return;
  const list=state.hollow||[];
  if(!list.length){el.innerHTML='<div class="p-6 text-center text-faint text-xs">пусто</div>';return;}
  el.innerHTML='<table class="w-full text-xs"><thead><tr><th class="px-2 py-1 text-left">Email</th>'
    +'<th class="px-2 py-1 text-center">🎁 $500</th></tr></thead><tbody>'
    +list.map(s=>'<tr data-fixture-id="'+esc(s.id)+'"><td class="px-2 py-1">'+esc(s.email||'')
      +'</td><td class="px-2 py-1 text-center" id="hl-cell-'+esc(s.id)+'">'+hlCheckinCell(s)+'</td></tr>').join('')
    +'</tbody></table>';
}
async function loadHlSessionsLight(){
  const res=await fetch('/__switch/api/hl/sessions');
  const data=await res.json();
  if(res.ok)state.hollow=data.sessions||[];
  renderHl();hlSetNavCount();await hlCheckinLoad(false);
}
`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="/vendor/tailwindcss-browser-4.js"></script><link rel="stylesheet" href="/vendor/fonts.css">${theme}</head><body class="bg-bg text-ink font-sans"><main class="px-6 py-8 space-y-4">${boxes}<div id="hl-list" class="rounded-xl bg-surface border border-line-soft overflow-x-auto"></div><span id="nav-count-hollow"></span><div id="toast" role="status"></div></main><script>const $=id=>document.getElementById(id);${escCode}\n${keyCode}\n${fixture}\n${code}\n(async()=>{await hlCheckinLoad(false);renderHl();hlSetNavCount();})();</script></body></html>`;
const scratch = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'hermes/cache/scratch');
fs.mkdirSync(scratch, { recursive: true });
const out = process.env.HL_UI_ARTIFACT_DIR || fs.mkdtempSync(path.join(scratch, 'hollow-checkin-ui-'));
fs.mkdirSync(out, { recursive: true });
let data, failNext, calls = [], unexpected = [];
const utcToday = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
function acct(id) { return data.accounts.find(a => a.id === id); }
function reset() {
  const now = new Date().toISOString();
  const today = utcToday();
  data = {
    config: { enabled: false, time: '09:00', timezone: 'UTC', resetHhmmUtc: '00:00' },
    accounts: [
      { id: 'fixture-default', status: { done: false, today, balance: 525, amount: 500 }, checkinAt: null, checkinFrom: null, marked: false },
      { id: 'fixture-vip', status: { done: false, today, balance: 525, amount: 500 }, checkinAt: null, checkinFrom: null, marked: false },
      { id: 'fixture-done', status: { done: false, today, balance: 312.5, amount: 500 }, checkinAt: now, checkinFrom: 'api', marked: false },
      { id: 'fixture-invalid', status: null, checkinAt: null, checkinFrom: null, marked: false },
    ],
    runs: [], events: [],
    batch: { total: 0, done: 0, ok: 0, failed: 0, cancelled: 0, active: false, collectAll: false, batches: 0, reason: null, restored: null },
    limit: 6, gapSec: 2,
  };
  failNext = null;
}
function event(text, kind = 'claimed') {
  const seq = (data.events.at(-1)?.seq || 0) + 1;
  data.events.push({ seq, at: '2026-12-22T01:00:00Z', kind, text });
}
function sessionsView() {
  return accounts.map(s => {
    const a = acct(s.id) || {};
    return { ...s, checkinAt: a.checkinAt || null, checkinFrom: a.checkinFrom || null, checkinStatus: a.status || null };
  });
}
function readyAccounts() {
  return data.accounts.filter(a => {
    const src = accounts.find(s => s.id === a.id) || {};
    if (!/^sk-/.test(String(src.api_key || ''))) return false;
    if (a.checkinFrom === 'manual' && a.checkinAt) return false;
    if (a.status && typeof a.status.done === 'boolean' && (!a.status.today || a.status.today === utcToday())) {
      if (a.status.done !== false) return false;
      return true;
    }
    return !a.checkinAt;
  });
}
const reply = (res, body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/__switch/api/hl/sessions' && req.method === 'GET') {
    calls.push({ method: 'GET', path: url.pathname, query: url.search, body: null });
    return reply(res, { sessions: sessionsView() });
  }
  if (url.pathname.startsWith('/__switch/api/hl/checkin-')) {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, path: url.pathname, query: url.search, body });
    const op = url.pathname.slice('/__switch/api/hl/checkin-'.length);
    if (failNext === op) { failNext = null; return reply(res, { error: 'fixture failure <safe>' }, 503); }
    if (op === 'status' && req.method === 'GET') return reply(res, { ok: true, ...data, accounts: data.accounts });
    if (op === 'events' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      return reply(res, { ok: true, events: data.events.filter(e => e.seq > since), runs: data.runs, batch: data.batch, config: data.config });
    }
    if (req.method !== 'POST') { unexpected.push(req.url); return reply(res, { error: 'method' }, 405); }
    if (op === 'claim') {
      const a = acct(body.id);
      if (!a) return reply(res, { error: 'аккаунт не найден' }, 404);
      data.runs = [...data.runs.filter(r => r.label !== body.id), { id: body.id, label: body.id, name: body.id, state: 'queued', message: 'в очереди', failureKind: null, retryAt: null }];
      event('queued 1', 'queued');
      return reply(res, { ok: true, queued: 1, ready: 1, position: 1, etaSec: 0, skipped: [], skippedWhy: [] });
    }
    if (op === 'all') {
      const ready = readyAccounts();
      data.runs = ready.map(a => ({ id: a.id, label: a.id, name: a.id, state: 'queued', message: 'в очереди', failureKind: null, retryAt: null }));
      data.batch = { total: ready.length, done: 0, ok: 0, failed: 0, cancelled: 0, active: ready.length > 0, collectAll: true, batches: 0, reason: null, restored: null };
      event('queued ' + ready.length, 'queued');
      return reply(res, { ok: true, queued: ready.length, ready: ready.length, skipped: [], skippedWhy: [], resumed: false });
    }
    if (op === 'cancel') {
      let cancelled = 0;
      data.runs = data.runs.map(r => {
        if (r.state !== 'queued') return r;
        cancelled++; event('снято с очереди', 'cancelled');
        return { ...r, state: 'cancelled', message: 'снято с очереди' };
      });
      data.batch = { ...data.batch, active: false, cancelled: data.batch.cancelled + cancelled };
      return reply(res, { ok: true, cancelled });
    }
    if (op === 'mark') {
      const a = acct(body.id); assert.ok(a, 'mark account exists');
      if (body.on !== false) { a.checkinAt = new Date().toISOString(); a.checkinFrom = 'manual'; a.marked = true; }
      else { a.checkinAt = null; a.checkinFrom = null; a.status = null; a.marked = false; }
      event(body.on === false ? 'отметка снята' : 'отмечено вручную', 'claimed');
      return reply(res, { ok: true, checkinAt: a.checkinAt, checkinFrom: a.checkinFrom });
    }
    if (op === 'config') {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) return reply(res, { error: 'время должно быть в формате ЧЧ:ММ' }, 400);
      if (body.timezone !== 'UTC') return reply(res, { error: 'Hollow поддерживает UTC' }, 400);
      if (!/^\d{1,2}:\d{2}$/.test(String(body.resetHhmmUtc || ''))) return reply(res, { error: 'граница суток должна быть в формате ЧЧ:ММ' }, 400);
      const [H, M] = body.resetHhmmUtc.split(':').map(Number);
      data.config = { enabled: body.enabled === true, time: body.time, timezone: 'UTC', resetHhmmUtc: `${String(H).padStart(2, '0')}:${String(M).padStart(2, '0')}` };
      event('config', 'config');
      return reply(res, { ok: true, config: data.config });
    }
    unexpected.push(req.url); return reply(res, { error: 'unexpected' }, 404);
  }
  if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
  const assets = { '/vendor/tailwindcss-browser-4.js': 'application/javascript', '/vendor/fonts.css': 'text/css' };
  if (assets[url.pathname] || /^\/vendor\/fonts\/[\w.-]+\.woff2$/.test(url.pathname)) {
    res.writeHead(200, { 'Content-Type': assets[url.pathname] || 'font/woff2' }); return res.end(fs.readFileSync(path.join(root, 'routing', url.pathname)));
  }
  unexpected.push(req.url); return reply(res, { error: 'not found' }, 404);
});
(async () => {
  let browser;
  const results = [], blocked = [];
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true });
    for (const [name, width, height, mobile] of [['desktop', 1440, 1000, false], ['mobile', 390, 844, true]]) {
      reset(); calls = [];
      const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin !== origin) { blocked.push(route.request().url()); return route.abort(); }
        return route.continue();
      });
      const page = await context.newPage(), errors = [], screenshots = [], checks = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push(m.text()); });
      const card = page.locator('#hl-checkin');
      const journal = page.locator('#hl-checkin-journal');
      const cell = id => page.locator('#hl-cell-' + id);
      const cellText = async id => (await cell(id).innerText()).trim();
      const waitCell = (id, needle) => page.waitForFunction(([i, t]) => {
        const el = document.getElementById('hl-cell-' + i); return !!el && el.innerText.includes(t);
      }, [id, needle]);
      const waitCard = needle => page.waitForFunction(t => {
        const el = document.getElementById('hl-checkin'); return !!el && el.innerText.includes(t);
      }, needle);
      const lastPost = () => calls.filter(c => c.method === 'POST').at(-1);
      const waitPost = op => page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/checkin-' + op));
      const clearToasts = () => page.evaluate(() => { window.fixtureToasts.length = 0; });
      const waitToast = needle => page.waitForFunction(n => (window.fixtureToasts || []).some(t => String(t.text).includes(n)), needle);
      const shot = async label => { const p = path.join(out, name + '-' + label + '.png'); await page.screenshot({ path: p, fullPage: true }); screenshots.push(p); };
      const openMenu = async id => {
        await cell(id).locator('button').first().click();
        await page.waitForSelector('#fixture-menu');
        return page.evaluate(() => window.fixtureMenus.at(-1).items.map(i => ({ icon: i.icon, label: i.label, run: i.run })));
      };
      const chooseMenu = icon => page.click('#fixture-menu button[data-icon="' + icon + '"]');
      await page.goto(origin);
      await waitCard('🎁 Суточный сброс Hollow · +$500, 00:00 UTC');
      await page.waitForFunction(() => document.querySelector('#hl-cell-fixture-default button'));
      await page.waitForFunction(() => document.querySelector('#hl-batch-go').textContent.includes('(2)'));
      assert.equal(await page.locator('#hl-cell-fixture-invalid').innerText(), '—');
      assert.match(await cellText('fixture-done'), /^📦/);
      assert.ok(Number(await cell('fixture-done').locator('button[data-hl-checkin]').getAttribute('data-hl-checkin')) > Date.now());
      assert.equal(await page.locator('#nav-count-hollow').innerText(), '🎁2');
      assert.match(await card.innerText(), /🎁 2 аккаунтов ждут сброса/);
      assert.match(await card.innerText(), /Пачка идёт по 6 за раз с паузой 2с/);
      assert.match(await card.innerText(), /UTC/);
      assert.equal(await page.locator('#hl-batch-stop').isVisible(), false);
      assert.equal(await page.locator('#hl-batch-go').isDisabled(), false);
      await shot('ready'); checks.push('card summary, ready count 2, invalid key excluded, no-key row dash, Stop hidden, nav 🎁2');
      // Rate-limit row: ⚠️ лимит · повтор ... instead of the gift menu.
      data.runs = [{ id: 'fixture-vip', label: 'fixture-vip', name: 'fixture-vip', state: 'error', failureKind: 'rate_limit', retryAt: new Date(Date.now() + 5 * 60_000).toISOString(), message: 'HTTP 429' }];
      await page.evaluate(async () => { await hlCheckinLoad(false); renderHl(); });
      await waitCell('fixture-vip', '⚠️ лимит');
      assert.match(await cellText('fixture-vip'), /⚠️ лимит · повтор/);
      data.runs = [];
      await page.evaluate(async () => { await hlCheckinLoad(false); renderHl(); });
      await waitCell('fixture-vip', '🎁'); checks.push('rate-limit row renders ⚠️ лимит · повтор');
      // Probe path asks the status endpoint with ?probe=1.
      await page.evaluate(() => hlCheckinLoad(true));
      await page.waitForFunction(() => window.fixtureToasts.length >= 0);
      assert.ok(calls.some(c => c.path.endsWith('checkin-status') && c.query === '?probe=1'));
      // 🎁 cell -> real menu with the three canon entries.
      const items = await openMenu('fixture-default');
      assert.deepEqual(items.map(i => i.icon), ['⚡', '🌐', '📦']);
      assert.deepEqual(items.map(i => i.label), ['замерить баланс и отметить', 'открыть кабинет руками', 'отметить забранным']);
      assert.equal(items[0].run, 'hlCheckinClaim("fixture-default")');
      assert.equal(items[1].run, 'hlOpenLk("fixture-default")');
      assert.equal(items[2].run, 'hlCheckinMark("fixture-default", true)');
      const claimReply = waitPost('claim');
      await chooseMenu('⚡'); await claimReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/hl/checkin-claim', query: '', body: { id: 'fixture-default' } });
      await waitCell('fixture-default', '⏳'); checks.push('🎁 menu has ⚡/🌐/📦; ⚡ POSTs claim {id}, cell shows ⏳');
      Object.assign(acct('fixture-default'), { status: { done: false, today: utcToday(), balance: 500, amount: 500 }, checkinAt: new Date().toISOString(), checkinFrom: 'api' });
      data.runs = data.runs.map(r => ({ ...r, state: 'done', message: 'сутки UTC отмечены (баланс $500.00)', checkedIn: true }));
      await page.waitForFunction(() => (window.fixtureToasts || []).some(t => String(t.text).includes('сутки UTC отмечены')), null, { timeout: 12000 });
      await waitCell('fixture-default', '📦');
      await page.waitForFunction(() => document.querySelector('#hl-batch-go').textContent.includes('(1)'));
      assert.ok(await cell('fixture-default').locator('button[data-hl-checkin]').count());
      assert.ok(Number(await cell('fixture-default').locator('button[data-hl-checkin]').getAttribute('data-hl-checkin')) > Date.now());
      checks.push('single Claim completion -> 📦 with data-hl-checkin');
      await shot('claimed');
      // 🌐 menu entry opens the account browser and sends no Claim POST.
      const postsBefore = calls.filter(c => c.method === 'POST').length;
      const bMenu = await openMenu('fixture-vip');
      assert.equal(bMenu[1].icon, '🌐');
      await chooseMenu('🌐');
      await page.waitForFunction(() => window.fixtureOpenLk.length === 1);
      assert.deepEqual(await page.evaluate(() => window.fixtureOpenLk), ['fixture-vip']);
      assert.equal(calls.filter(c => c.method === 'POST').length, postsBefore);
      checks.push('🌐 menu entry opens browser stub, no POST');
      // 📦 button on a collected row unmarks it (on:false)...
      let markReply = waitPost('mark');
      await cell('fixture-done').locator('button[data-hl-checkin]').click(); await markReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/hl/checkin-mark', query: '', body: { id: 'fixture-done', on: false } });
      await waitCell('fixture-done', '🎁');
      // ...and the menu 📦 entry marks it collected again (on:true).
      await openMenu('fixture-done'); markReply = waitPost('mark');
      await chooseMenu('📦'); await markReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/hl/checkin-mark', query: '', body: { id: 'fixture-done', on: true } });
      await waitCell('fixture-done', '📦');
      checks.push('📦 row button POSTs mark on:false; menu 📦 POSTs mark on:true');
      // Schedule + daily boundary travel as one POST, full body.
      await page.locator('#hl-checkin-hhmm').fill('05:30');
      await page.locator('#hl-checkin-time').fill('09:15');
      await page.locator('#hl-checkin-enabled').check();
      const cfgReply = waitPost('config');
      await page.locator('#hl-checkin button[onclick="hlCheckinSaveConfig()"]').first().click(); await cfgReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/hl/checkin-config', query: '', body: { enabled: true, time: '09:15', timezone: 'UTC', resetHhmmUtc: '05:30' } });
      assert.deepEqual(data.config, { enabled: true, time: '09:15', timezone: 'UTC', resetHhmmUtc: '05:30' });
      await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('✓ граница суток 05:30 UTC'));
      await page.waitForFunction(() => document.querySelector('#hl-checkin-hhmm').value === '05:30' && document.querySelector('#hl-checkin-time').value === '09:15' && document.querySelector('#hl-checkin-enabled').checked);
      checks.push('save-config POSTs {enabled,time,timezone,resetHhmmUtc} and persists inputs');
      // Client-side format guards happen before any request.
      const posts = calls.filter(c => c.method === 'POST').length;
      await page.locator('#hl-checkin-hhmm').fill('abc');
      await page.locator('#hl-checkin button[onclick="hlCheckinSaveConfig()"]').first().click();
      await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('время границы в формате ЧЧ:ММ'));
      assert.equal(calls.filter(c => c.method === 'POST').length, posts);
      await page.locator('#hl-checkin-hhmm').fill('05:30');
      checks.push('malformed boundary blocked client-side, no POST');
      // Status poll must not wipe fields being edited.
      await page.locator('#hl-checkin-hhmm').click();
      await page.locator('#hl-checkin-hhmm').fill('12:34');
      const draft = await page.evaluate(async () => {
        await hlCheckinLoad(false);
        await hlCheckinLoad(false);
        return {
          value: document.querySelector('#hl-checkin-hhmm').value,
          focused: document.activeElement === document.querySelector('#hl-checkin-hhmm'),
          summary: !!document.querySelector('#hl-checkin-summary'),
        };
      });
      assert.equal(draft.value, '12:34', 'status poll must not reset a boundary being typed');
      assert.equal(draft.focused, true, 'status poll must not steal focus from the boundary field');
      assert.equal(draft.summary, true, 'summary still refreshes while typing');
      await page.locator('#hl-checkin-hhmm').fill('05:30');
      await page.locator('#hl-checkin-hhmm').blur();
      await page.locator('#hl-checkin-time').fill('11:11');
      const draftTime = await page.evaluate(async () => {
        await hlCheckinLoad(false);
        return document.querySelector('#hl-checkin-time').value;
      });
      assert.equal(draftTime, '11:11', 'status poll must not reset a schedule being typed');
      await page.locator('#hl-checkin-time').fill('09:15');
      await page.locator('#hl-checkin-time').blur();
      await page.evaluate(() => hlRenderCheckinCard());
      checks.push('status poll never resets fields being edited (boundary and schedule)');
      // Journal must render server text as text.
      event('<img src=x onerror=window.__pwned=1>', 'claimed');
      await page.evaluate(() => hlJournalPoll());
      await page.waitForFunction(() => (document.getElementById('hl-checkin-journal') || {}).innerText?.includes('<img src=x onerror=window.__pwned=1>'));
      assert.equal(await journal.locator('img').count(), 0);
      assert.equal(await page.evaluate(() => window.__pwned), undefined);
      await shot('journal'); checks.push('journal escapes HTML, no element/pwned');
      // Batch: all -> Stop appears with progress; cancel hides it.
      const goReply = waitPost('all');
      await page.locator('#hl-batch-go').click(); await goReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/hl/checkin-all', query: '', body: {} });
      await page.waitForFunction(() => !document.querySelector('#hl-batch-stop').classList.contains('hidden'));
      assert.equal(await page.locator('#hl-batch-stop').isVisible(), true);
      assert.equal(await page.locator('#hl-batch-go').isDisabled(), true);
      assert.match(await page.locator('#hl-batch-progress').innerText(), /0\/2/);
      await shot('batch'); checks.push('checkin-all POST, Stop visible while queued, progress 0/2');
      const cancelReply = waitPost('cancel');
      await page.locator('#hl-batch-stop').click(); await cancelReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/hl/checkin-cancel', query: '', body: {} });
      await page.waitForFunction(() => document.querySelector('#hl-batch-stop').classList.contains('hidden'));
      assert.equal(await page.locator('#hl-batch-go').isDisabled(), false);
      checks.push('cancel POST -> Stop hidden again, go re-enabled');
      // Every API error path surfaces the server text as text.
      const expectError = async (label, action, pathNeedle) => {
        await clearToasts(); failNext = label;
        await action();
        await waitToast('fixture failure <safe>');
        assert.ok(String(await page.evaluate(() => window.fixtureToasts.at(-1).text)).includes('fixture failure <safe>'));
        assert.equal(await page.locator('#toast safe').count(), 0);
        if (pathNeedle) assert.ok(calls.some(c => c.path.endsWith(pathNeedle)), label + ' path');
      };
      await expectError('claim', async () => {
        await openMenu('fixture-vip');
        const r = waitPost('claim'); await chooseMenu('⚡'); await r;
      }, 'checkin-claim');
      await expectError('all', () => page.locator('#hl-batch-go').click(), 'checkin-all');
      await expectError('config', async () => {
        await page.locator('#hl-checkin button[onclick="hlCheckinSaveConfig()"]').first().click();
      }, 'checkin-config');
      await expectError('mark', async () => {
        const r = waitPost('mark');
        await cell('fixture-done').locator('button[data-hl-checkin]').click(); await r;
      }, 'checkin-mark');
      await expectError('cancel', async () => {
        failNext = null; const r = waitPost('all');
        await page.locator('#hl-batch-go').click(); await r;
        await page.waitForFunction(() => !document.querySelector('#hl-batch-stop').classList.contains('hidden'));
        failNext = 'cancel'; const c = waitPost('cancel');
        await page.locator('#hl-batch-stop').click(); await c;
      }, 'checkin-cancel');
      await waitToast('fixture failure <safe>'); assert.ok(String(await page.evaluate(() => window.fixtureToasts.at(-1).text)).includes('fixture failure <safe>'));
      await clearToasts(); failNext = 'status';
      await page.evaluate(() => hlCheckinLoad(true));
      await waitCard('Сброс: fixture failure <safe>');
      assert.equal(await page.locator('#hl-checkin safe').count(), 0);
      checks.push('claim/all/config/mark/cancel/status errors surface server text safely');
      // Empty pool after a successful reload.
      await page.evaluate(async () => { await hlCheckinLoad(false); state.hollow = []; renderHl(); hlRenderCheckinCard(); hlSetNavCount(); });
      await waitCard('нет живых ключей');
      assert.equal(await page.locator('#hl-batch-go').isDisabled(), true);
      assert.equal(await page.locator('#hl-list tr[data-fixture-id]').count(), 0);
      checks.push('empty account list: no ready, go disabled');
      // Layout: no horizontal page overflow, controls stay in the viewport.
      const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth, cardWidth: document.querySelector('#hl-checkin').scrollWidth }));
      assert.ok(layout.scrollWidth <= width, 'no page horizontal overflow: ' + JSON.stringify(layout));
      const rect = await page.locator('#hl-batch-go').boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width, 'control within viewport: #hl-batch-go');
      await shot('empty'); checks.push('no horizontal overflow, controls fit ' + width + 'px');
      assert.deepEqual(errors, []);
      checks.push('no console/page errors');
      results.push({ name, viewport: { width, height }, checks, layout, screenshots, calls, errors });
      await context.close();
    }
    assert.deepEqual(blocked, []); assert.deepEqual(unexpected, []);
    const report = { status: 'PASS', scope: 'Exact extracted production Hollow check-in block (card, gift column, batch, journal) with local production Tailwind/fonts; fake API only, not full dashboard or provider integration', command: 'node tools/check-hollow-checkin-ui-browser.js', headless: true, origin, browser: browser.version(), liveProviderCalls: 0, productionRestart: false, blocked, unexpected, results };
    fs.writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(report, null, 2));
    console.log('PASS Hollow check-in card/menu/batch/journal real headless Chromium desktop/mobile isolated HTTP UI acceptance');
    console.log(JSON.stringify({ artifactDirectory: out, receipt: path.join(out, 'receipt.json'), viewports: results.map(r => r.viewport), checks: results.map(r => ({ name: r.name, count: r.checks.length })), screenshots: results.flatMap(r => r.screenshots), requests: results.map(r => ({ name: r.name, count: r.calls.length })), liveProviderCalls: 0 }, null, 2));
  } catch (error) {
    fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify({ error: error.stack, results, calls, unexpected, blocked }, null, 2));
    console.error(error); console.error('Artifacts: ' + out); process.exitCode = 1;
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})();
