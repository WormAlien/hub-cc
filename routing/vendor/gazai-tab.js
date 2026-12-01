/* ════════════════════════════════════════════════════════════════════════════
   gazai-tab.js — вкладка «GAZAI» дашборда ABUSE HUB (:8200)
   Неймспейс: window.GAZAI. Точка входа: GAZAI.load().

   gazai.ai — японская image-SaaS поверх Gemini «Nano Banana» и gpt-image. Публичного
   API нет: весь доступ - сессионная кука Auth.js. Ферма аккаунтов и OpenAI-совместимый
   шим (:20196) живут в routing/gazai/ и поднимаются отсюда кнопкой «Поднять шим».

   🪤 Вкладка НЕ хранит ключи: у площадки их нет вовсе. Единица пула - сессионная кука,
      поэтому здесь список аккаунтов, кредиты и генерация, а не «ключи/баланс New API».

   Стиль: только токены тем (bg/surface/elevated/line/ink/muted/dim + emerald/amber/
   azure/violet/crimson), никаких своих hex; статус - цвет + знак + слово.
   Классы `gz-*` — в /vendor/gazai-tab.css. Здесь только разметка и вызовы.
   ════════════════════════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  const API = '/__switch/api/gazai/';
  const S = { wired: false, loading: false, busy: false, autoBusy: false, autoTimer: null, proxyTimer: null, data: null, err: null, out: [] };

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function say(msg, tone) {
    if (typeof window.toast === 'function') window.toast(msg, tone);
    else console.log('[GAZAI]', msg);
  }

  async function api(path, body) {
    const r = await fetch(API + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    let d = null;
    try { d = await r.json(); } catch { /* не JSON */ }
    if (!r.ok || (d && d.ok === false)) throw new Error((d && d.error) || 'HTTP ' + r.status);
    return d;
  }

  function error(text) {
    const el = $('gz-error');
    if (el) { el.hidden = !text; el.textContent = text || ''; }
  }

  function shell() {
    if (S.wired) return;
    const root = $('gazai-root');
    if (!root) return;
    root.innerHTML = `
      <header class="gz-head">
        <div>
          <h1>GAZAI</h1>
          <p class="gz-muted">Nano Banana и gpt-image из пула аккаунтов gazai.ai</p>
        </div>
        <div class="gz-row">
          <span class="gz-chip" id="gz-shim-chip"><span>шим</span><strong id="gz-shim-state">—</strong></span>
          <button class="gz-btn gz-small" id="gz-start" data-gz="start">Поднять шим</button>
          <button class="gz-btn gz-small" id="gz-refresh" data-gz="refresh">Обновить</button>
          <a class="gz-btn gz-small" href="https://gazai.ai/en" target="_blank" rel="noopener">Площадка</a>
        </div>
      </header>
      <div class="gz-notice gz-error" id="gz-error" role="alert" hidden></div>
      <div class="gz-notice">
        Публичного API у gazai нет вовсе: доступ - <strong>сессионная кука Auth.js</strong>, ключей не бывает.
        Экономика: 100 кредитов за регистрацию плюс ~30/сутки за claim; картинка 20–100 кредитов,
        то есть <strong>3–5 генераций на аккаунт в день</strong>. Масштаб - только пулом.
        Шим отдаёт OpenAI-форму <code>/v1/images/generations</code> на <code>127.0.0.1:20196</code>.
      </div>
      <div class="gz-layout">
        <section class="gz-panel">
          <div class="gz-panel-head"><h2>Генерация</h2></div>
          <label class="gz-field"><span>Модель</span>
            <select class="gz-select" id="gz-model">
              <option value="gazai-banana-lite">banana-lite · 20cr</option>
              <option value="gazai-banana-2">banana-2 · 30cr</option>
              <option value="gazai-banana-2.1">banana-2.1 · 35cr</option>
              <option value="gazai-banana-pro">banana-pro · 60cr</option>
              <option value="gazai-gpt-2.5-flare">gpt-image-2.5-flare · 100cr</option>
              <option value="gazai-gpt-2.6-flare">gpt-image-2.6-flare · 100cr</option>
            </select>
          </label>
          <label class="gz-field"><span>Промпт</span>
            <textarea class="gz-input" id="gz-prompt" rows="5" placeholder="a manga fox on a torii road"></textarea>
          </label>
          <div class="gz-row">
            <label class="gz-field gz-grow"><span>Размер</span>
              <select class="gz-select" id="gz-size">
                <option value="1024x1024">1024×1024 (1:1)</option>
                <option value="1792x1024">16:9</option>
                <option value="1024x1792">9:16</option>
              </select>
            </label>
            <button class="gz-btn gz-primary" id="gz-go" data-gz="go">Сгенерировать</button>
          </div>
        </section>
        <section class="gz-panel">
          <div class="gz-panel-head"><h2>Результат</h2></div>
          <div id="gz-out" class="gz-out"><p class="gz-muted gz-empty">Пока пусто. Одна картинка ≈ 19 секунд.</p></div>
        </section>
      </div>
      <section class="gz-panel gz-pool">
        <div class="gz-panel-head">
          <h2>Авторега <span class="gz-muted" id="gz-auto-stage">—</span></h2>
          <button class="gz-btn gz-small gz-primary" id="gz-auto-go" data-gz="auto-go">Запустить</button>
          <button class="gz-btn gz-small" id="gz-auto-stop" data-gz="auto-stop">Стоп</button>
        </div>
        <div class="gz-settings" id="gz-settings">
          <label class="gz-field"><span>Сколько аккаунтов</span>
            <input class="gz-input gz-num" id="gz-auto-count" type="number" min="1" max="50" value="5">
          </label>
          <label class="gz-field"><span>С индекса</span>
            <input class="gz-input gz-num" id="gz-auto-start" type="number" min="0" value="10">
          </label>
          <label class="gz-field"><span>Прокси на аккаунт</span>
            <select class="gz-select" id="gz-auto-proxy">
              <option value="on">свой IP на каждую регу</option>
              <option value="off">напрямую (палево)</option>
            </select>
          </label>
          <label class="gz-field"><span>Адресов искать</span>
            <input class="gz-input gz-num" id="gz-auto-proxycount" type="number" min="1" max="60" value="10">
          </label>
          <label class="gz-field"><span>Окно браузера</span>
            <select class="gz-select" id="gz-auto-headless">
              <option value="on">скрытое (быстрее)</option>
              <option value="off">видимое (видно ход)</option>
            </select>
          </label>
          <label class="gz-field gz-wide"><span>Донор почты (IMAP)</span>
            <select class="gz-select" id="gz-auto-donor"><option value="">любой живой</option></select>
          </label>
        </div>
        <div class="gz-row gz-proxybar">
          <span class="gz-chip" id="gz-proxy-chip"><span>прокси</span><strong id="gz-proxy-state">—</strong></span>
          <button class="gz-btn gz-small" id="gz-proxy-find" data-gz="proxy-find">Найти прокси под gazai</button>
          <span class="gz-muted gz-hint" id="gz-proxy-note">проверка живым HTTPS до gazai.ai; список живёт минуты</span>
        </div>
        <p class="gz-muted gz-hint">Один адрес — одна регистрация, без повторов: второй аккаунт с того же
          выхода и есть палево. Рега без капчи, verify-письмо приходит на IMAP, ~50% попыток падают
          на флаках браузера — это не антифрод.</p>
        <pre class="gz-log gz-mono" id="gz-auto-log">—</pre>
      </section>
      <section class="gz-panel gz-pool">
        <div class="gz-panel-head">
          <h2>Пул аккаунтов <span class="gz-muted" id="gz-count">—</span></h2>
          <button class="gz-btn gz-small" id="gz-balance" data-gz="balance">Сверить кредиты</button>
        </div>
        <div id="gz-accounts" class="gz-accounts"></div>
        <div class="gz-add">
          <input class="gz-input" id="gz-add-email" placeholder="email (необязательно)" autocomplete="off">
          <input class="gz-input gz-mono" id="gz-add-session" placeholder="__Secure-authjs.session-token" autocomplete="off">
          <button class="gz-btn gz-small" id="gz-add" data-gz="add">Добавить вручную</button>
        </div>
      </section>`;
    S.wired = true;
    root.addEventListener('click', onClick);
  }

  function onClick(e) {
    const b = e.target.closest('[data-gz]');
    if (!b) return;
    const act = b.dataset.gz;
    if (act === 'refresh') return load();
    if (act === 'start') return startShim();
    if (act === 'balance') return syncBalance();
    if (act === 'add') return addAccount();
    if (act === 'go') return generate();
    if (act === 'del') return delAccount(Number(b.dataset.index));
    if (act === 'auto-go') return autoregStart();
    if (act === 'auto-stop') return autoregStop();
    if (act === 'proxy-find') return findProxies();
  }

  function render() {
    const d = S.data || { accounts: [], shim: {} };
    const cnt = $('gz-count'); if (cnt) cnt.textContent = d.count ? `· ${d.count}` : '· пусто';
    const nav = $('nav-count-gazai'); if (nav) nav.textContent = d.count ? String(d.count) : '0';
    $('gz-shim-state').textContent = d.shim && d.shim.alive ? 'жив :' + (d.shim.port || '') : 'лежит';
    $('gz-shim-chip').dataset.alive = d.shim && d.shim.alive ? 'true' : 'false';

    const box = $('gz-accounts');
    if (!d.accounts || !d.accounts.length) {
      box.innerHTML = '<p class="gz-muted gz-empty">Пул пуст — добавь сессию аккаунта ниже.</p>';
      return;
    }
    box.innerHTML = d.accounts.map(a => `
      <div class="gz-acc">
        <div class="gz-acc-main">
          <strong>${esc(a.email || 'без email')}</strong>
          <span class="gz-mono gz-muted">${esc(a.sessionTail || '')}</span>
        </div>
        <div class="gz-acc-facts">
          <span class="gz-mono" data-left="${a.credits == null ? 'na' : 'ok'}">${
            a.credits == null ? 'кредиты ?' : a.credits + 'cr · ~' + a.imagesLeft + ' карт.'
          }</span>
          <span class="gz-muted">${a.checkedAt ? new Date(a.checkedAt).toLocaleString('ru-RU') : 'не сверялся'}</span>
        </div>
        <button class="gz-btn gz-small gz-del" data-gz="del" data-index="${a.index}" title="убрать из пула">✕</button>
      </div>`).join('');
  }

  async function load() {
    if (S.loading) return;
    S.loading = true;
    try {
      shell();
      S.data = await api('sessions');
      error(null);
      render();
      autoregStatus();
      proxiesState();
      loadDonors();
      const chip = $('gz-shim-state');
      const alive = S.data.shim && S.data.shim.alive;
      chip.dataset.ok = alive ? 'true' : 'false';
      chip.textContent = alive ? 'жив :' + S.data.shim.port : 'лежит';
    } catch (e) {
      error(e.message);
    } finally {
      S.loading = false;
    }
  }

  async function startShim() {
    if (S.busy) return;
    S.busy = true;
    say('⏳ поднимаю шим…', 'info');
    try {
      const r = await api('start', {});
      say(r.already ? '✓ шим уже работал' : '✓ шим поднят на :' + r.port, 'success');
      await load();
    } catch (e) { say('шим: ' + e.message, 'error'); error(e.message); }
    finally { S.busy = false; }
  }

  async function syncBalance() {
    if (S.busy) return;
    S.busy = true;
    say('⏳ читаю кредиты…', 'info');
    try {
      const r = await api('balance', {});
      const bad = (r.results || []).filter(x => x.credits == null);
      say(bad.length ? `прочитано ${r.results.length - bad.length}, не вышло ${bad.length}` : '✓ кредиты обновлены',
        bad.length ? 'warn' : 'success');
      await load();
    } catch (e) { say('кредиты: ' + e.message, 'error'); }
    finally { S.busy = false; }
  }

  async function addAccount() {
    const session = $('gz-add-session').value.trim();
    if (!session) return say('нужна session-кука', 'warn');
    if (S.busy) return;
    S.busy = true;
    try {
      await api('add', { session, email: $('gz-add-email').value.trim() });
      $('gz-add-session').value = ''; $('gz-add-email').value = '';
      say('✓ аккаунт добавлен', 'success');
      await load();
    } catch (e) { say('добавить: ' + e.message, 'error'); }
    finally { S.busy = false; }
  }

  async function delAccount(index) {
    if (!Number.isInteger(index) || S.busy) return;
    S.busy = true;
    try {
      await api('delete', { index });
      say('✓ убран', 'success');
      await load();
    } catch (e) { say('удалить: ' + e.message, 'error'); }
    finally { S.busy = false; }
  }

  async function autoregStart() {
    const count = Number($('gz-auto-count').value) || 5;
    const start = Number($('gz-auto-start').value) || 10;
    const useProxy = $('gz-auto-proxy').value !== 'off';
    const proxyCount = Number($('gz-auto-proxycount').value) || count;
    const headless = $('gz-auto-headless').value !== 'off';
    const donor = $('gz-auto-donor').value || '';
    if (S.autoBusy) return;
    // 🪤 Выключенный прокси — это не «меньше настроек», а явное палево. Спрашиваем
    // подтверждение и передаём allowDirect: без него сервер откажет 409.
    let allowDirect = false;
    if (!useProxy) {
      if (!window.confirm('Прокси выключен: аккаунты пойдут с домашнего IP. Это палево. Точно?')) return;
      allowDirect = true;
    }
    S.autoBusy = true;
    try {
      const r = await api('autoreg/start', { count, start, proxy: useProxy, proxyCount, headless, donor, allowDirect });
      if (r.pending === 'proxies') {
        say('⏳ ' + (r.message || 'ищу прокси под gazai…'), 'info');
        pollProxies(true);
        return;
      }
      say('▶ авторега пошла, донор ' + r.donor, 'info');
      pollAutoreg();
    } catch (e) { say('авторега: ' + e.message, 'error'); error(e.message); }
    finally { S.autoBusy = false; }
  }

  async function findProxies() {
    const want = Number($('gz-auto-proxycount').value) || Number($('gz-auto-count').value) || 10;
    try {
      await api('proxies/find', { want });
      say('⏳ ищу прокси под gazai.ai…', 'info');
      pollProxies(false);
    } catch (e) { say('поиск прокси: ' + e.message, 'error'); }
  }

  function paintProxies(d) {
    const st = $('gz-proxy-state');
    const f = d.find || {};
    if (st) st.textContent = f.running ? 'ищу…' : (d.count ? d.count + ' живых' : 'нет');
    const chip = $('gz-proxy-chip');
    if (chip) chip.dataset.alive = f.running ? 'pending' : (d.count ? 'true' : 'false');
    const note = $('gz-proxy-note');
    if (note && f.running) note.textContent = f.phase || 'поиск…';
    else if (note && f.error) note.textContent = 'ошибка поиска: ' + f.error;
    else if (note) note.textContent = 'проверка живым HTTPS до gazai.ai; список живёт минуты';
    const btn = $('gz-proxy-find'); if (btn) btn.disabled = !!f.running;
    if (f.running && f.log && f.log.length) {
      const log = $('gz-auto-log'); if (log) { log.textContent = f.log.slice(-12).join('\n'); log.scrollTop = log.scrollHeight; }
    }
    return !f.running;
  }

  async function proxiesState() {
    try { const d = await api('proxies'); paintProxies(d); return d; } catch { return null; }
  }

  function pollProxies(autoStart) {
    clearTimeout(S.proxyTimer);
    const tick = async () => {
      let d = null;
      try { d = await api('proxies/status'); } catch { /* сеть */ }
      if (d) {
        paintProxies({ count: d.count, find: d });
        if (d.running) { S.proxyTimer = setTimeout(tick, 4000); return; }
        say(d.error ? 'прокси: ' + d.error : `✓ живых ${d.count}`, d.error ? 'error' : 'success');
      }
      // Список готов — если прогон просил прокси, стартуем сразу: владелец нажал
      // «Запустить», и второй раз жать ту же кнопку он не должен.
      if (autoStart) await autoregStart();
    };
    tick();
  }

  async function loadDonors() {
    try {
      const d = await api('donors');
      const sel = $('gz-auto-donor'); if (!sel) return;
      const cur = sel.value;
      sel.innerHTML = '<option value="">любой живой</option>' + (d.donors || []).map(x =>
        `<option value="${esc(x.email)}">${esc(x.email)}${x.personal ? ' · personal' : ''}</option>`).join('');
      if (cur) sel.value = cur;
    } catch { /* выпадашка не критична */ }
  }

  async function autoregStop() {
    try {
      await api('autoreg/stop', {});
      say('■ стоп отправлен', 'warn');
      pollAutoreg();
    } catch (e) { say('стоп: ' + e.message, 'error'); }
  }

  function paintAutoreg(st) {
    const stage = $('gz-auto-stage');
    if (stage) stage.textContent = st.running ? '▶ ' + (st.stage || 'идёт') : '■ ' + (st.stage || 'стоит');
    const log = $('gz-auto-log');
    if (log) {
      const lines = [...(st.stdout || []), ...(st.stderr || []).map(l => '! ' + l)];
      log.textContent = lines.length ? lines.slice(-25).join('\n') : '—';
      log.scrollTop = log.scrollHeight;
    }
    const go = $('gz-auto-go'); if (go) go.disabled = !!st.running;
    const stop = $('gz-auto-stop'); if (stop) stop.disabled = !st.running;
  }

  async function autoregStatus() {
    try {
      const st = await api('autoreg/status');
      paintAutoreg(st);
      return st.running;
    } catch { return false; }
  }

  function pollAutoreg() {
    clearTimeout(S.autoTimer);
    const tick = async () => {
      const running = await autoregStatus();
      if (running) { load(); S.autoTimer = setTimeout(tick, 4000); }
      else { load(); say('авторега завершена — пул обновлён', 'info'); }
    };
    tick();
  }

  async function generate() {
    const prompt = $('gz-prompt').value.trim();
    if (!prompt) return say('нужен промпт', 'warn');
    if (S.busy) return;
    S.busy = true;
    $('gz-go').disabled = true;
    const out = $('gz-out');
    out.innerHTML = '<p class="gz-muted">⏳ генерирую, ~19 секунд…</p>';
    try {
      const r = await api('generate', {
        model: $('gz-model').value, prompt, size: $('gz-size').value, n: 1,
      });
      const urls = ((r.upstream && r.upstream.data) || []).map(x => x.url).filter(Boolean);
      if (!urls.length) throw new Error('ответ без картинок');
      out.innerHTML = urls.map(u => `
        <figure class="gz-frame">
          <img src="${esc(u)}" alt="результат" loading="lazy">
          <figcaption><a href="${esc(u)}" target="_blank" rel="noopener">Открыть</a></figcaption>
        </figure>`).join('');
      say('✓ готово', 'success');
      setTimeout(load, 1200);
    } catch (e) {
      out.innerHTML = `<p class="gz-error-text">${esc(e.message)}</p>`;
      say('генерация: ' + e.message, 'error');
    } finally { S.busy = false; $('gz-go').disabled = false; }
  }

  // Опрос автореги переживает перезагрузку вкладки: статус тянем при каждой загрузке.
  window.GAZAI = { load, status: autoregStatus };
  const boot = () => { if (document.querySelector('[data-tab-content="gazai"].active')) load(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
