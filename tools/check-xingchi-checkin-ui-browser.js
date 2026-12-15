'use strict';
// Real Chromium acceptance of the exact dashboard Claim block (card + 🎁 column + journal)
// against a loopback-only fake API. Does not import the proxy/backend, read accounts/profiles,
// or call any provider. Mirrors the AgentRouter 1:1 rewrite of 2026-12-13.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'routing/proxy-dashboard.html'), 'utf8');
const start = source.indexOf('let xcCheckinState = ');
const end = source.indexOf('async function loadXcSessions(', start);
assert.ok(start > 0 && end > start, 'exact Claim function region exists');
const code = source.slice(start, end);
const theme = source.match(/<style type="text\/tailwindcss">[\s\S]*?<\/style>/)[0];
const escCode = source.match(/const esc = \(s\)[^\n]+/)[0];
const keyCode = source.match(/function isRealKey\(k\)[^\n]+/)[0];
const boxes = ['xc-checkin', 'xc-checkin-journal'].map(id => {
  const match = source.match(new RegExp('<div id="' + id + '"[^>]*></div>'));
  assert.ok(match, id + ' production container'); return match[0];
}).join('');
const accounts = [
  { id: 'fixture-a', email: 'demo-a@example.test', api_key: 'sk-fixture-a' },
  { id: 'fixture-b', email: 'demo-b@example.test', api_key: 'sk-fixture-b' },
  { id: 'fixture-c', email: 'demo-c@example.test', api_key: 'sk-fixture-c' },
  { id: 'fixture-stale', email: 'demo-stale@example.test', api_key: 'sk-fixture-stale' },
  { id: 'fixture-invalid', email: 'invalid@example.test', api_key: 'placeholder' },
];
// Fixture-only stand-ins for helpers that live OUTSIDE the extracted production block.
// popMenu records the items and renders real buttons that evaluate the chosen run string,
// so the test clicks the production menu entries instead of calling functions directly.
const fixture = `
const state={xingchi:${JSON.stringify(accounts)}};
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
  // Как у боевого popMenu: меню держится в окне. Без этого у нижних строк таблицы оно
  // уезжало за нижнюю границу мобильного viewport, и клик по пункту не доходил.
  const r=ev.currentTarget.getBoundingClientRect();
  const w=el.offsetWidth,h=el.offsetHeight;
  el.style.left=Math.max(8,Math.min(window.innerWidth-w-8,r.left+r.width/2-w/2))+'px';
  el.style.top=(r.bottom+h+8>window.innerHeight?Math.max(8,r.top-h-4):r.bottom+4)+'px';
}
async function xcOpenLk(id){fixtureOpenLk.push(String(id));toast('🌐 fixture open '+id,'info');}
function renderXc(){
  const el=$('xc-list');if(!el)return;
  const list=state.xingchi||[];
  if(!list.length){el.innerHTML='<div class="p-6 text-center text-faint text-xs">пусто</div>';return;}
  el.innerHTML='<table class="w-full text-xs"><thead><tr><th class="px-2 py-1 text-left">Email</th>'
    +'<th class="px-2 py-1 text-center">🎁 300</th></tr></thead><tbody>'
    +list.map(s=>'<tr data-fixture-id="'+esc(s.id)+'"><td class="px-2 py-1">'+esc(s.email||'')
      +'</td><td class="px-2 py-1 text-center" id="xc-cell-'+esc(s.id)+'">'+xcCheckinCell(s)+'</td></tr>').join('')
    +'</tbody></table>';
}
async function loadXcSessionsLight(){
  const res=await fetch('/__switch/api/xc/sessions');
  const data=await res.json();
  if(res.ok)state.xingchi=data.sessions||[];
  renderXc();xcSetNavCount();await xcCheckinLoad(false);
}
`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="/vendor/tailwindcss-browser-4.js"></script><link rel="stylesheet" href="/vendor/fonts.css">${theme}</head><body class="bg-bg text-ink font-sans"><main class="px-6 py-8 space-y-4">${boxes}<div id="xc-list" class="rounded-xl bg-surface border border-line-soft overflow-x-auto"></div><span id="nav-count-xingchi"></span><div id="toast" role="status"></div></main><script>const $=id=>document.getElementById(id);${escCode}\n${keyCode}\n${fixture}\n${code}\n(async()=>{await xcCheckinLoad(false);renderXc();xcSetNavCount();})();</script></body></html>`;
const scratch = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'hermes/cache/scratch');
fs.mkdirSync(scratch, { recursive: true });
const out = process.env.XC_UI_ARTIFACT_DIR || fs.mkdtempSync(path.join(scratch, 'xingchi-checkin-ui-'));
fs.mkdirSync(out, { recursive: true });
let data, failNext, calls = [], unexpected = [];
// Текущие сутки площадки: этим полем проверяется, что вчерашний claimed_today=true
// не считается сегодняшним и не прячет подарок.
const shanghaiToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
function acct(id) { return data.accounts.find(a => a.id === id); }
function reset() {
  const now = new Date().toISOString();
  // Сутки площадки: этим полем UI отличает свежий ответ Claim от вчерашнего снимка.
  const today = shanghaiToday();
  data = {
    config: { enabled: false, time: '09:00', timezone: 'Asia/Shanghai', resetHhmmMsk: '00:00' },
    accounts: [
      { id: 'fixture-a', status: { claimed_today: false, today }, checkinAt: null, checkinFrom: null, marked: false },
      { id: 'fixture-b', status: { claimed_today: false, today }, checkinAt: null, checkinFrom: null, marked: false },
      { id: 'fixture-c', status: { claimed_today: false, today }, checkinAt: now, checkinFrom: 'api', marked: false },
      // Вчерашний ответ: claimed_today=true, но про прошлые сутки площадки.
      { id: 'fixture-stale', status: { claimed_today: true, today: '2000-01-01' }, checkinAt: null, checkinFrom: null, marked: false },
      { id: 'fixture-invalid', status: null, checkinAt: null, checkinFrom: null, marked: false },
    ],
    runs: [], events: [],
    batch: { total: 0, done: 0, ok: 0, failed: 0, cancelled: 0, active: false, collectAll: false, batches: 0, reason: null, restored: null },
    limit: 6, gapSec: 3,
  };
  failNext = null;
}
function event(text, kind = 'claimed') {
  const seq = (data.events.at(-1)?.seq || 0) + 1;
  data.events.push({ seq, at: '2026-12-13T01:00:00Z', kind, text });
}
function sessionsView() {
  return accounts.map(s => {
    const a = acct(s.id) || {};
    return { ...s, checkinAt: a.checkinAt || null, checkinFrom: a.checkinFrom || null, checkinStatus: a.status || null };
  });
}
const reply = (res, body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/__switch/api/xc/sessions' && req.method === 'GET') {
    calls.push({ method: 'GET', path: url.pathname, query: url.search, body: null });
    return reply(res, { sessions: sessionsView() });
  }
  if (url.pathname.startsWith('/__switch/api/xc/checkin-')) {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, path: url.pathname, query: url.search, body });
    const op = url.pathname.slice('/__switch/api/xc/checkin-'.length);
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
      // Same disk-truth readiness the backend uses: live key, not claimed by the panel,
      // no local checkinAt inside the current window.
      const ready = data.accounts.filter(a => {
        const src = accounts.find(s => s.id === a.id) || {};
        if (!/^sk-/.test(String(src.api_key || ''))) return false;
        if (a.status && a.status.claimed_today && (!a.status.today || a.status.today === shanghaiToday())) return false;
        return !a.checkinAt;
      });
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
      else { a.checkinAt = null; a.checkinFrom = null; a.marked = false; }
      event(body.on === false ? 'отметка снята' : 'отмечено вручную', 'claimed');
      return reply(res, { ok: true, checkinAt: a.checkinAt, checkinFrom: a.checkinFrom });
    }
    if (op === 'config') {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) return reply(res, { error: 'время должно быть в формате ЧЧ:ММ' }, 400);
      if (body.timezone !== 'Asia/Shanghai') return reply(res, { error: 'Xingchi поддерживает Asia/Shanghai' }, 400);
      if (!/^\d{1,2}:\d{2}$/.test(String(body.resetHhmmMsk || ''))) return reply(res, { error: 'граница суток должна быть в формате ЧЧ:ММ' }, 400);
      const [H, M] = body.resetHhmmMsk.split(':').map(Number);
      data.config = { enabled: body.enabled === true, time: body.time, timezone: 'Asia/Shanghai', resetHhmmMsk: `${String(H).padStart(2, '0')}:${String(M).padStart(2, '0')}` };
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
      const card = page.locator('#xc-checkin');
      const journal = page.locator('#xc-checkin-journal');
      const cell = id => page.locator('#xc-cell-' + id);
      const cellText = async id => (await cell(id).innerText()).trim();
      const waitCell = (id, needle) => page.waitForFunction(([i, t]) => {
        const el = document.getElementById('xc-cell-' + i); return !!el && el.innerText.includes(t);
      }, [id, needle]);
      const waitCard = needle => page.waitForFunction(t => {
        const el = document.getElementById('xc-checkin'); return !!el && el.innerText.includes(t);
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
      await waitCard('🎁 Claim 300 кредитов');
      await page.waitForFunction(() => document.querySelector('#xc-cell-fixture-a button'));
      await page.waitForFunction(() => document.querySelector('#xc-batch-go').textContent.includes('(3)'));
      assert.equal(await page.locator('#xc-cell-fixture-invalid').innerText(), '—');
      assert.match(await cellText('fixture-c'), /^📦/);
      assert.ok(Number(await cell('fixture-c').locator('button[data-xc-checkin]').getAttribute('data-xc-checkin')) > Date.now());
      // Вчерашний claimed_today=true не прячет сегодняшний подарок.
      assert.match(await cellText('fixture-stale'), /^🎁/);
      assert.equal(await page.locator('#nav-count-xingchi').innerText(), '🎁3');
      assert.match(await card.innerText(), /🎁 3 подарков ждут/);
      assert.match(await card.innerText(), /Пачка идёт по 6 за раз с паузой 3с/);
      assert.equal(await page.locator('#xc-batch-stop').isVisible(), false);
      assert.equal(await page.locator('#xc-batch-go').isDisabled(), false);
      await shot('ready'); checks.push('card summary, ready count 2, invalid key excluded, Stop hidden, nav 🎁2');
      // Rate-limit row: ⚠️ лимит · повтор ... instead of the gift menu.
      data.runs = [{ id: 'fixture-b', label: 'fixture-b', name: 'fixture-b', state: 'error', failureKind: 'rate_limit', retryAt: new Date(Date.now() + 5 * 60_000).toISOString(), message: 'HTTP 429' }];
      await page.evaluate(async () => { await xcCheckinLoad(false); renderXc(); });
      await waitCell('fixture-b', '⚠️ лимит');
      assert.match(await cellText('fixture-b'), /⚠️ лимит · повтор/);
      data.runs = [];
      await page.evaluate(async () => { await xcCheckinLoad(false); renderXc(); });
      await waitCell('fixture-b', '🎁'); checks.push('rate-limit row renders ⚠️ лимит · повтор');
      // Probe path still asks the status endpoint with ?probe=1.
      await page.evaluate(() => xcCheckinLoad(true));
      await page.waitForFunction(() => window.fixtureToasts.length >= 0);
      assert.ok(calls.some(c => c.path.endsWith('checkin-status') && c.query === '?probe=1'));
      // 🎁 cell -> real menu with the three AgentRouter entries.
      const items = await openMenu('fixture-a');
      assert.deepEqual(items.map(i => i.icon), ['⚡', '🌐', '📦']);
      assert.deepEqual(items.map(i => i.label), ['забрать автоматически', 'открыть браузер руками', 'отметить забранным']);
      assert.equal(items[0].run, 'xcCheckinClaim("fixture-a")');
      assert.equal(items[1].run, 'xcOpenLk("fixture-a")');
      assert.equal(items[2].run, 'xcCheckinMark("fixture-a", true)');
      const claimReply = waitPost('claim');
      await chooseMenu('⚡'); await claimReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/xc/checkin-claim', query: '', body: { id: 'fixture-a' } });
      await waitCell('fixture-a', '⏳'); checks.push('🎁 menu has ⚡/🌐/📦; ⚡ POSTs claim {id}, cell shows ⏳');
      // Finish the single claim the same way the runner does; xcCheckinWatch picks it up.
      Object.assign(acct('fixture-a'), { status: { claimed_today: true }, checkinAt: new Date().toISOString(), checkinFrom: 'api' });
      data.runs = data.runs.map(r => ({ ...r, state: 'done', message: 'Claim принят (+300)', checkedIn: true }));
      await page.waitForFunction(() => (window.fixtureToasts || []).some(t => String(t.text).includes('Claim принят (+300)')), null, { timeout: 12000 });
      await waitCell('fixture-a', '📦');
      await page.waitForFunction(() => document.querySelector('#xc-batch-go').textContent.includes('(2)'));
      assert.ok(await cell('fixture-a').locator('button[data-xc-checkin]').count());
      assert.ok(Number(await cell('fixture-a').locator('button[data-xc-checkin]').getAttribute('data-xc-checkin')) > Date.now());
      checks.push('single Claim completion -> 📦 with data-xc-checkin');
      await shot('claimed');
      // 🌐 menu entry opens the account browser and sends no Claim POST.
      const postsBefore = calls.filter(c => c.method === 'POST').length;
      const bMenu = await openMenu('fixture-b');
      assert.equal(bMenu[1].icon, '🌐');
      await chooseMenu('🌐');
      await page.waitForFunction(() => window.fixtureOpenLk.length === 1);
      assert.deepEqual(await page.evaluate(() => window.fixtureOpenLk), ['fixture-b']);
      assert.equal(calls.filter(c => c.method === 'POST').length, postsBefore);
      checks.push('🌐 menu entry opens browser stub, no POST');
      // 📦 button on a collected row unmarks it (on:false)...
      let markReply = waitPost('mark');
      await cell('fixture-c').locator('button[data-xc-checkin]').click(); await markReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/xc/checkin-mark', query: '', body: { id: 'fixture-c', on: false } });
      await waitCell('fixture-c', '🎁');
      // ...and the menu 📦 entry marks it collected again (on:true).
      await openMenu('fixture-c'); markReply = waitPost('mark');
      await chooseMenu('📦'); await markReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/xc/checkin-mark', query: '', body: { id: 'fixture-c', on: true } });
      await waitCell('fixture-c', '📦');
      checks.push('📦 row button POSTs mark on:false; menu 📦 POSTs mark on:true');
      // Schedule + daily boundary travel as one POST, full body.
      await page.locator('#xc-checkin-hhmm').fill('05:30');
      await page.locator('#xc-checkin-time').fill('09:15');
      await page.locator('#xc-checkin-enabled').check();
      const cfgReply = waitPost('config');
      await page.locator('#xc-checkin button[onclick="xcCheckinSaveConfig()"]').first().click(); await cfgReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/xc/checkin-config', query: '', body: { enabled: true, time: '09:15', timezone: 'Asia/Shanghai', resetHhmmMsk: '05:30' } });
      assert.deepEqual(data.config, { enabled: true, time: '09:15', timezone: 'Asia/Shanghai', resetHhmmMsk: '05:30' });
      await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('✓ граница Claim 05:30 Asia/Shanghai'));
      await page.waitForFunction(() => document.querySelector('#xc-checkin-hhmm').value === '05:30' && document.querySelector('#xc-checkin-time').value === '09:15' && document.querySelector('#xc-checkin-enabled').checked);
      checks.push('save-config POSTs {enabled,time,timezone,resetHhmmMsk} and persists inputs');
      // Client-side format guards happen before any request.
      const posts = calls.filter(c => c.method === 'POST').length;
      await page.locator('#xc-checkin-hhmm').fill('abc');
      await page.locator('#xc-checkin button[onclick="xcCheckinSaveConfig()"]').first().click();
      await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('время границы в формате ЧЧ:ММ'));
      assert.equal(calls.filter(c => c.method === 'POST').length, posts);
      await page.locator('#xc-checkin-hhmm').fill('05:30');
      checks.push('malformed boundary blocked client-side, no POST');
      // Регресс на найденный приёмкой дефект: опрос статуса не имеет права стирать
      // набранное в поле «граница суток». Карточку перерисовывают и таймеры, и отметка,
      // а полный innerHTML уносил с собой фокус и текст.
      await page.locator('#xc-checkin-hhmm').click();
      await page.locator('#xc-checkin-hhmm').fill('12:34');
      const draft = await page.evaluate(async () => {
        await xcCheckinLoad(false);
        await xcCheckinLoad(false);
        return {
          value: document.querySelector('#xc-checkin-hhmm').value,
          focused: document.activeElement === document.querySelector('#xc-checkin-hhmm'),
          summary: !!document.querySelector('#xc-checkin-summary'),
        };
      });
      assert.equal(draft.value, '12:34', 'status poll must not reset a boundary being typed');
      assert.equal(draft.focused, true, 'status poll must not steal focus from the boundary field');
      assert.equal(draft.summary, true, 'summary still refreshes while typing');
      await page.locator('#xc-checkin-hhmm').fill('05:30');
      await page.locator('#xc-checkin-hhmm').blur();
      // Та же защита для второго поля: расписание тоже едет в карточке.
      await page.locator('#xc-checkin-time').fill('11:11');
      const draftTime = await page.evaluate(async () => {
        await xcCheckinLoad(false);
        return document.querySelector('#xc-checkin-time').value;
      });
      assert.equal(draftTime, '11:11', 'status poll must not reset a schedule being typed');
      await page.locator('#xc-checkin-time').fill('09:15');
      await page.locator('#xc-checkin-time').blur();
      await page.evaluate(() => xcRenderCheckinCard());
      checks.push('status poll never resets fields being edited (boundary and schedule)');
      // Journal must render server text as text.
      event('<img src=x onerror=window.__pwned=1>', 'claimed');
      await page.evaluate(() => xcJournalPoll());
      await page.waitForFunction(() => (document.getElementById('xc-checkin-journal') || {}).innerText?.includes('<img src=x onerror=window.__pwned=1>'));
      assert.equal(await journal.locator('img').count(), 0);
      assert.equal(await page.evaluate(() => window.__pwned), undefined);
      await shot('journal'); checks.push('journal escapes HTML, no element/pwned');
      // Batch: all -> Stop appears with progress; cancel hides it.
      const goReply = waitPost('all');
      await page.locator('#xc-batch-go').click(); await goReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/xc/checkin-all', query: '', body: {} });
      await page.waitForFunction(() => !document.querySelector('#xc-batch-stop').classList.contains('hidden'));
      assert.equal(await page.locator('#xc-batch-stop').isVisible(), true);
      assert.equal(await page.locator('#xc-batch-go').isDisabled(), true);
      assert.match(await page.locator('#xc-batch-progress').innerText(), /0\/2/);
      await shot('batch'); checks.push('checkin-all POST, Stop visible while queued, progress 0/2');
      const cancelReply = waitPost('cancel');
      await page.locator('#xc-batch-stop').click(); await cancelReply;
      assert.deepEqual(lastPost(), { method: 'POST', path: '/__switch/api/xc/checkin-cancel', query: '', body: {} });
      await page.waitForFunction(() => document.querySelector('#xc-batch-stop').classList.contains('hidden'));
      assert.equal(await page.locator('#xc-batch-go').isDisabled(), false);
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
        await openMenu('fixture-b');
        const r = waitPost('claim'); await chooseMenu('⚡'); await r;
      }, 'checkin-claim');
      await expectError('all', () => page.locator('#xc-batch-go').click(), 'checkin-all');
      await expectError('config', async () => {
        await page.locator('#xc-checkin button[onclick="xcCheckinSaveConfig()"]').first().click();
      }, 'checkin-config');
      await expectError('mark', async () => {
        const r = waitPost('mark');
        await cell('fixture-c').locator('button[data-xc-checkin]').click(); await r;
      }, 'checkin-mark');
      await expectError('cancel', async () => {
        // Make Stop visible with a real queue, then fail the cancel itself.
        failNext = null; const r = waitPost('all');
        await page.locator('#xc-batch-go').click(); await r;
        await page.waitForFunction(() => !document.querySelector('#xc-batch-stop').classList.contains('hidden'));
        failNext = 'cancel'; const c = waitPost('cancel');
        await page.locator('#xc-batch-stop').click(); await c;
      }, 'checkin-cancel');
      await waitToast('fixture failure <safe>'); assert.ok(String(await page.evaluate(() => window.fixtureToasts.at(-1).text)).includes('fixture failure <safe>'));
      // Status error paints the card as text and never injects markup.
      await clearToasts(); failNext = 'status';
      await page.evaluate(() => xcCheckinLoad(true));
      await waitCard('Claim: fixture failure <safe>');
      assert.equal(await page.locator('#xc-checkin safe').count(), 0);
      checks.push('claim/all/config/mark/cancel/status errors surface server text safely');
      // Empty pool after a successful reload.
      await page.evaluate(async () => { await xcCheckinLoad(false); state.xingchi = []; renderXc(); xcRenderCheckinCard(); xcSetNavCount(); });
      await waitCard('нет живых ключей');
      assert.equal(await page.locator('#xc-batch-go').isDisabled(), true);
      assert.equal(await page.locator('#xc-list tr[data-fixture-id]').count(), 0);
      checks.push('empty account list: no ready gifts, go disabled');
      // Layout: no horizontal page overflow, controls stay in the viewport.
      const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth, cardWidth: document.querySelector('#xc-checkin').scrollWidth }));
      assert.ok(layout.scrollWidth <= width, 'no page horizontal overflow: ' + JSON.stringify(layout));
      for (const selector of ['#xc-batch-go']) {
        const rect = await page.locator(selector).boundingBox();
        assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width, 'control within viewport: ' + selector);
      }
      await shot('empty'); checks.push('no horizontal overflow, controls fit ' + width + 'px');
      assert.equal(/lottery|blind.?box|лотере|слеп.{0,5}короб/i.test(code), false);
      assert.deepEqual(errors, []);
      checks.push('probe refresh, no console/page errors, no lottery/blind-box code');
      results.push({ name, viewport: { width, height }, checks, layout, screenshots, calls, errors });
      await context.close();
    }
    assert.deepEqual(blocked, []); assert.deepEqual(unexpected, []);
    const report = { status: 'PASS', scope: 'Exact extracted production Claim block (card, gift column, batch, journal) with local production Tailwind/fonts; fake API only, not full dashboard or provider integration', command: 'node tools/check-xingchi-checkin-ui-browser.js', headless: true, origin, browser: browser.version(), liveProviderCalls: 0, productionRestart: false, blocked, unexpected, results };
    fs.writeFileSync(path.join(out, 'receipt.json'), JSON.stringify(report, null, 2));
    console.log('PASS Xingchi Claim card/menu/batch/journal real headless Chromium desktop/mobile isolated HTTP UI acceptance');
    console.log(JSON.stringify({ artifactDirectory: out, receipt: path.join(out, 'receipt.json'), viewports: results.map(r => r.viewport), checks: results.map(r => ({ name: r.name, count: r.checks.length })), screenshots: results.flatMap(r => r.screenshots), requests: results.map(r => ({ name: r.name, count: r.calls.length })), liveProviderCalls: 0 }, null, 2));
  } catch (error) {
    fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify({ error: error.stack, results, calls, unexpected, blocked }, null, 2));
    console.error(error); console.error('Artifacts: ' + out); process.exitCode = 1;
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})();
