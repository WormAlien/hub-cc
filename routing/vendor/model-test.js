(() => {
  'use strict';
  // ── Универсальный «▶ Тест» модели для всех вкладок хаба ─────────────────────
  // Канон 23.12.2026: кнопка «▶ Тест» у каждой модели на каждой вкладке, тем же
  // поведением, что у Xingchi/JarvisAI: один запрос по кнопке, кеш 10 мин на сервере,
  // без автотестов, результат переживает F5 и рестарт. Кнопку в чип вставляет
  // modelPublicationChip() (HTML-дашборд), а здесь — состояние, выбор аккаунта,
  // отрисовка и вызовы ручки `/__switch/api/mt/<pfx>/model-tests`.
  // Xingchi и JarvisAI остаются на своих модулях (xingchi-model-test.js / jarvis-model-test.js)
  // и в этом реестре помечены SKIP.
  const REG = {
    agentrouter: ['ar', 'agentrouter'], gorouter: ['go', 'gorouter'], justwoker: ['jw', 'justwoker'],
    seekai: ['sk', 'seekai'], truesota: ['ts', 'truesota'], kktoken: ['kk', 'kktoken'],
    duduplus: ['du', 'duduplus'], openpool: ['op', 'openpool'],
    hollow: ['hl', 'hollow'], deepseek: ['ds', 'deepseek'], openmo: ['opm', 'openmo'],
    nous: ['ns', 'nous'], inferway: ['iw', 'inferway'], malibu: ['mb', 'malibu'],
    talos: ['tq', 'talos'], uncensoredlabs: ['uc', 'uncensoredlabs'], freegg: ['fg', 'freegg'],
    apinex: ['ax', 'apinex'], kvotum: ['kv', 'kvotum'], threerouter: ['tr', 'threerouter'],
    premier: ['pm', 'premier'], vani: ['vn', 'vani'], dacall: ['dc', 'dacall'],
    cleanapis: ['cp', 'cleanapis'], artbloom: ['ab', 'artbloom'], fxqidian: ['fx', 'fxqidian'],
    lsapi: ['ls', 'lsapi'], budsin: ['bd', 'budsin'], nova: ['nv', 'nova'], odyssey: ['od', 'odyssey'],
    bai: ['bai', 'bai'], getunikey: ['uk', 'getunikey'], aipm: ['ap', 'aipm'],
    hcnsec: ['hn', 'hcnsec'], aikeysapi: ['ak', 'aikeysapi'], rumeng: ['rm', 'rumeng'],
    tabi: ['tb', 'tabi'], xpeach: ['xp', 'xpeach'],
    cun: ['cun', 'cun'], ourtoken: ['ot', 'ourtoken'], conduit: ['cdt', 'conduit'],
    svrtr: ['sr', 'svrtr'], helpcoder: ['hc', 'helpcoder'], vyce_openai: ['vyceai', 'vyceaiKeys'],
    local: ['loc', 'localLlm'],
  };
  const SKIP = new Set(['xingchi', 'jarvis']);
  const S = { results: {}, accounts: {}, accountId: {}, pending: new Set(), sequence: {}, readError: {} };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const API = pfx => '/__switch/api/mt/' + pfx + '/model-tests';

  // Аккаунты вкладки из глобального state (id + подпись + ключ, если доступен).
  const stateOf = key => (typeof state !== 'undefined' && state) ? (state[key] || []) : [];
  function accountsFor(pfx) {
    const reg = Object.values(REG).find(r => r[0] === pfx);
    if (!reg) return [];
    const key = reg[1];
    const list = key === 'vyceaiKeys'
      ? stateOf('vyceaiKeys').map(k => ({ id: k.name, label: k.name, api_key: k.key }))
      : stateOf(key);
    return (list || []).map(row => {
      const id = row.id || row.name || row.email || '';
      const label = row.email || row.name || row.id || id;
      return { id: String(id), label: String(label), api_key: row.api_key || row.meta?.apiKey || row.apiKey || row.key || '', active: !!row.active };
    }).filter(a => a.id);
  }

  function button(provider, model) {
    if (!REG[provider] || SKIP.has(provider)) return '';
    const pfx = REG[provider][0];
    // 🪤 Клик обрабатывается inline-атрибутом, а не делегированием на document: у чипа
    // свой onclick выбора модели, и `event.stopPropagation()` в inline-атрибуте
    // ОСТАНАВЛИВАЕТ всплытие до document — делегированный слушатель тогда не срабатывает.
    // Аргумент — JSON-строка, а её кавычки HTML-экранируются (`&quot;`), иначе
    // двойная кавычка закрыла бы сам onclick-атрибут.
    const arg = esc(JSON.stringify(String(model)));
    return `<button type="button" data-mt-test data-mt-pfx="${esc(pfx)}" data-mt-provider="${esc(provider)}" data-mt-model="${esc(model)}"`
      + ` onclick="event.stopPropagation();window.ModelTest&&window.ModelTest.run('${esc(pfx)}',${arg})"`
      + ` class="px-2 py-1 rounded text-[11px]" aria-label="Тест: ${esc(model)}">▶ Тест</button>`;
  }

  function ensureControls(pfx) {
    const list = document.getElementById(pfx + '-models-list');
    if (!list) return null;
    let controls = document.getElementById('mt-controls-' + pfx);
    if (!controls) {
      controls = document.createElement('div');
      controls.id = 'mt-controls-' + pfx;
      controls.className = 'flex gap-2 items-center flex-wrap mb-2 text-[11px] text-muted';
      controls.innerHTML = '<label>Тест аккаунта: <select id="mt-account-' + pfx + '" class="bg-elevated rounded px-2 py-1"></select></label>'
        + '<span id="mt-note-' + pfx + '"></span>';
      list.parentNode && list.parentNode.insertBefore(controls, list);
    }
    return controls;
  }

  function paint(pfx) {
    const accounts = S.accounts[pfx] || [];
    const select = document.getElementById('mt-account-' + pfx);
    if (select) {
      if (!accounts.some(a => a.id === S.accountId[pfx])) S.accountId[pfx] = (accounts.find(a => a.active) || accounts[0] || {}).id || '';
      const html = accounts.map(a => `<option value="${esc(a.id)}">${esc(a.label)}${a.active ? ' (активный)' : ''}</option>`).join('') || '<option value="">Нет ключей</option>';
      if (select.innerHTML !== html) select.innerHTML = html;
      if (select.value !== (S.accountId[pfx] || '')) select.value = S.accountId[pfx] || '';
      select.onchange = () => { S.accountId[pfx] = select.value; read(pfx); };
    }
    const note = document.getElementById('mt-note-' + pfx);
    if (note) {
      const noteText = S.readError[pfx] || 'Один запрос по кнопке · кеш 10 мин · без автотестов';
      if (note.textContent !== noteText) note.textContent = noteText;
    }
    for (const btn of document.querySelectorAll('[data-mt-test][data-mt-pfx="' + pfx + '"]')) {
      const model = btn.getAttribute('data-mt-model');
      const accountId = S.accountId[pfx] || '';
      const result = (S.results[pfx] || {})[accountId] && S.results[pfx][accountId][model];
      const busy = S.pending.has(JSON.stringify([pfx, accountId, model]));
      const image = /^gpt-image-|^dall-e|^imagen-|^flux|^midjourney/i.test(model);
      const stale = result && Date.now() - result.checkedAt >= 600000;
      const wantText = image ? 'Нет теста' : busy ? '⏳ Тест' : result
        ? `${result.status === 'ok' ? '✓' : '✕'} ${stale ? 'Повторить · старый' : 'Тест'}` : '▶ Тест';
      const wantDisabled = !!(image || busy || !accountId);
      const wantColor = result ? (result.status === 'ok' ? '#86efac' : '#fca5a5') : '';
      const wantBg = result ? (result.status === 'ok' ? '#14532d' : '#7f1d1d') : '';
      const wantOpacity = stale || image ? '0.65' : '1';
      const wantTitle = image ? 'Генерация изображений не запускается' : busy ? 'Один запрос выполняется' : result
        ? `${result.status === 'ok' ? 'Ответ получен' : result.error} · HTTP ${result.httpStatus ?? '-'} · ${(result.latencyMs / 1000).toFixed(1)}с · ${new Date(result.checkedAt).toLocaleString()}${stale ? ' · результат устарел' : ''}`
        : S.readError[pfx] || 'Один короткий запрос; модель не переключается';
      // 🪤 Guard перед mutation: MutationObserver ниже зовёт refresh() на любое
      // изменение childList, а безусловный textContent= менял бы его каждый раз и
      // зацикливал перерисовку.
      if (btn.textContent !== wantText) btn.textContent = wantText;
      if (btn.disabled !== wantDisabled) btn.disabled = wantDisabled;
      if (btn.style.color !== wantColor) btn.style.color = wantColor;
      if (btn.style.background !== wantBg) btn.style.background = wantBg;
      if (btn.style.opacity !== wantOpacity) btn.style.opacity = wantOpacity;
      if (btn.title !== wantTitle) btn.title = wantTitle;
    }
  }

  async function request(url, body) {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(195000),
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(response.status === 404 ? 'Серверу нужен restart для тестов' : data.error || `HTTP ${response.status}`);
    return data;
  }

  async function read(pfx) {
    const id = S.accountId[pfx];
    const seq = (S.sequence[pfx] = (S.sequence[pfx] || 0) + 1);
    S.readError[pfx] = '';
    if (!id) { paint(pfx); return; }
    try {
      const data = await request(API(pfx) + '?accountId=' + encodeURIComponent(id));
      if (seq !== S.sequence[pfx]) return;
      S.results[pfx] = { ...(S.results[pfx] || {}), [id]: data.results || {} };
    } catch (e) { if (seq === S.sequence[pfx]) S.readError[pfx] = e.message; }
    paint(pfx);
  }

  async function run(pfx, model) {
    const id = S.accountId[pfx];
    const token = JSON.stringify([pfx, id, model]);
    if (!id || S.pending.has(token)) return;
    S.pending.add(token); paint(pfx);
    try {
      const data = await request(API(pfx), { accountId: id, model });
      S.results[pfx] = { ...(S.results[pfx] || {}), [id]: { ...((S.results[pfx] || {})[id] || {}), [model]: data.result } };
      S.readError[pfx] = '';
    } catch (e) {
      S.readError[pfx] = e.message;
      window.toast?.(e.message, 'error');
    } finally { S.pending.delete(token); paint(pfx); }
  }

  function refresh() {
    for (const [provider, reg] of Object.entries(REG)) {
      const pfx = reg[0];
      if (!document.getElementById(pfx + '-models-list')) continue;
      ensureControls(pfx);
      const accounts = accountsFor(pfx);
      const sig = JSON.stringify(accounts.map(a => [a.id, a.api_key, a.active]));
      if (!S.accounts[pfx] || S._sig[pfx] !== sig) {
        S.accounts[pfx] = accounts;
        S._sig = S._sig || {};
        S._sig[pfx] = sig;
        S.accountId[pfx] = S.accountId[pfx] && accounts.some(a => a.id === S.accountId[pfx]) ? S.accountId[pfx] : '';
        paint(pfx);
        if (S.accountId[pfx]) read(pfx);
      }
      paint(pfx);
    }
  }

  // Клик по кнопке теста (делегирование — страховка для кнопок без inline-обработчика).
  document.addEventListener('click', event => {
    const btn = event.target.closest && event.target.closest('[data-mt-test]');
    if (!btn) return;
    event.preventDefault(); event.stopPropagation();
    const pfx = btn.getAttribute('data-mt-pfx'), model = btn.getAttribute('data-mt-model');
    if (pfx && model && !btn.getAttribute('onclick')) run(pfx, model);
  });

  const style = document.createElement('style');
  style.textContent = '[data-mt-test]{min-height:28px;white-space:nowrap;cursor:pointer}[data-mt-test]:disabled{cursor:default}'
    + '[data-mt-test]:focus-visible{outline:2px solid var(--color-azure,#2997ff);outline-offset:2px}'
    + '@media(pointer:coarse){[data-mt-test]{min-height:44px;min-width:44px}}'
    + '[id^="mt-controls-"] select{max-width:100%}';
  document.head.append(style);
  // Перерисовка чипов/вкладок — обновляет кнопки; только перекраска, сеть не трогаем.
  let queued = false;
  const kick = () => { if (queued) return; queued = true; setTimeout(() => { queued = false; try { refresh(); } catch {} }, 0); };
  if (typeof MutationObserver !== 'undefined' && document.body) {
    new MutationObserver(kick).observe(document.body, { childList: true, subtree: true });
  }
  window.ModelTest = { button, refresh, run };
})();
