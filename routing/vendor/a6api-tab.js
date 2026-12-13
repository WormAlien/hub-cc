/* a6api: account/key, shared picker publications and optional native compatibility. */
(() => {
  'use strict';
  const API = '/__switch/api/a6api/';
  const COMMAND = '/model a6api[1m]';
  const SLOTS = ['default'];
  const TIERS = ['opus', 'sonnet', 'haiku'];
  const byId = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = v => v == null || !Number.isFinite(Number(v)) ? 'нет данных' : '$' + Number(v).toFixed(6).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
  const time = v => {
    if (v === -1 || v === 0) return 'Без срока';
    if (v == null || v === '') return 'нет данных';
    const d = new Date(typeof v === 'number' && v < 1e11 ? v * 1000 : v);
    return Number.isFinite(d.getTime()) ? d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'нет данных';
  };
  const S = { wired: false, loading: false, modelLoading: false, busy: false, setupEditing: false, sequence: 0,
    state: null, tokenId: null, models: [], modelsReady: false, publications: null, publicationsReady: false,
    query: '', visibleModels: 18, drafts: new Map(), routeObserver: null, routeTimer: null };
  const token = () => S.state?.tokens.find(t => t.id === S.tokenId);
  // 🪤 В выпадашке только рабочие ключи. Выключенный (`status !== 1`) выбрать нельзя -
  // кнопка «Использовать ключ» на нём остаётся серой, - но сама строка в списке читается
  // как предложение и путает: 25.10 владелец показал в селекте служебный `a6-probe-…`.
  // Оставляем ещё текущий и уже подготовленный ключ: если активный выключили в кабинете,
  // он обязан остаться видимым, иначе селект молча покажет чужой.
  function visibleTokens() {
    const all = S.state?.tokens || [];
    return all.filter(t => t.status === 1 || t.id === S.tokenId || t.id === S.state?.selectedTokenId);
  }
  const draft = () => S.drafts.get(S.tokenId);
  const dirty = () => !!draft()?.dirty.size;
  const locked = () => S.loading || S.modelLoading || S.busy;
  const prepared = () => !!(S.tokenId && S.state?.prepared && S.state.selectedTokenId === S.tokenId);
  const validMap = () => !!(draft() && S.modelsReady && SLOTS.every(slot => S.models.includes(draft().values[slot])));
  function usableKey() {
    const t = token();
    return !!(t && t.status === 1 && (t.unlimited || t.remainingUsd == null || Number(t.remainingUsd) > 0) &&
      (t.expires == null || Number(t.expires) <= 0 || Number(t.expires) * (Number(t.expires) < 1e11 ? 1000 : 1) > Date.now()));
  }
  const editable = () => !!(S.state?.canWrite && !locked() && S.modelsReady && S.models.length && usableKey());
  const canUseKey = () => !!(S.state?.canWrite && !locked() && usableKey() && S.modelsReady && S.models.length && !prepared());
  const canSave = () => editable() && prepared() && dirty() && validMap();
  const canActivate = () => !!(S.state?.canWrite && !locked() && usableKey() && prepared() && validMap() && !dirty() &&
    TIERS.every(tier => S.models.includes(S.state.modelMap?.[tier])));
  async function api(name, body) {
    const r = await fetch(API + name, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || 'a6api: HTTP ' + r.status);
    return d;
  }
  function error(text) { byId('a6-error').hidden = !text; byId('a6-error').textContent = text || ''; }
  function shell() {
    if (S.wired) return;
    const root = byId('a6api-root'); if (!root) return;
    root.innerHTML = `
      <header class="a6-head"><div><h1>a6api</h1><p class="a6-muted">Модели для Claude Code, Hermes и OpenCode</p></div>
        <div class="a6-row"><span id="a6-setup-chip" class="a6-setup-chip"><span>Аккаунт подключён</span><button id="a6-change-account" class="a6-btn a6-small" data-a6="change-account">Изменить данные</button></span><button id="a6-refresh" class="a6-btn" data-a6="refresh">Обновить</button><a class="a6-btn" href="https://a6api.vip/?auth=register&amp;aff=9eKT" target="_blank" rel="noopener">Кабинет</a></div></header>
      <div id="a6-error" class="a6-notice a6-error" role="alert" hidden></div>
      <div id="a6-local" class="a6-notice" hidden>Только просмотр. Чтобы изменить настройки, откройте дашборд через localhost на основной машине.</div>
      <section id="a6-connect-panel" class="a6-connect-panel a6-panel" aria-labelledby="a6-connect-title">
        <div class="a6-connect-head"><div><h2 id="a6-connect-title">Подключение аккаунта a6api</h2><p id="a6-connect-status" class="a6-muted"></p></div></div>
        <form id="a6-connect-form" class="a6-connect-form" autocomplete="off">
          <div class="a6-connect-help"><p>1. <a href="https://a6api.vip/?auth=register&amp;aff=9eKT" target="_blank" rel="noopener">Создать аккаунт / войти в a6api</a>.</p><p>2. В кабинете откройте «Настройки» → «Настройки безопасности» → «Системный токен доступа» и скопируйте токен. Если он скрыт, нажмите «Перегенерировать».</p><p>3. Там же в профиле скопируйте число после «ID:».</p><p class="a6-muted">Не вставляйте модельный <code>sk-...</code> из раздела API Keys: он не открывает кабинет.</p></div>
          <div class="a6-connect-fields"><label class="a6-field"><span>Системный токен кабинета</span><input id="a6-panel-token" class="a6-select a6-mono" type="password" autocomplete="new-password" spellcheck="false"></label><label class="a6-field"><span>ID пользователя</span><input id="a6-user-id" class="a6-select a6-mono" type="number" min="1" step="1" inputmode="numeric" autocomplete="off"></label></div>
          <div class="a6-connect-actions"><button id="a6-connect" class="a6-btn a6-primary" type="button" data-a6="connect-account">Проверить и сохранить</button><button id="a6-cancel-connect" class="a6-btn" type="button" data-a6="cancel-connect">Отмена</button></div>
        </form>
      </section>
      <div class="a6-layout">
        <div id="a6-controls" class="a6-provider-controls">
        <section class="a6-account" aria-label="Аккаунт a6api"><div><span class="a6-muted">Общий баланс</span><strong id="a6-balance" class="a6-balance a6-mono">нет данных</strong></div>
          <div class="a6-account-spend"><span class="a6-muted">Расход аккаунта</span><span id="a6-account-spent" class="a6-mono">нет данных</span></div></section>
        <section class="a6-panel a6-key-panel" aria-labelledby="a6-key-title"><div class="a6-key-head"><h2 id="a6-key-title">Ключ a6api</h2><span id="a6-connection" class="a6-status" role="status">Не подготовлен</span></div>
          <p id="a6-active-key" class="a6-muted"></p>
          <label class="a6-field a6-key-select"><span>Ключ из кабинета</span><select id="a6-token" class="a6-select"></select></label>
          <div id="a6-key-info"></div><button id="a6-use-key" class="a6-btn" data-a6="use-key">Использовать ключ</button>
          <p id="a6-key-note" class="a6-muted">Один ключ для всех запросов a6api. Модель выбирается в клиенте.</p></section>
        </div>
        <section class="a6-panel a6-model-panel" aria-labelledby="a6-models-title">
          <div class="a6-models-head"><h2 id="a6-models-title">Модели в API Gateway</h2><span id="a6-published-count" class="a6-muted" role="status"></span></div>
          <p class="a6-muted">Включите нужные модели. Они появятся в пикере клиента; текущая модель не изменится.</p>
          <div data-auto-add-slot></div>
          <label class="a6-field a6-model-search"><span>Найти модель</span><input id="a6-model-search" class="a6-select" type="search" placeholder="Название или ID модели" autocomplete="off"></label>
          <p id="a6-catalog-note" class="a6-muted" role="status"></p>
          <div id="a6-publication-list" class="a6-model-list"></div>
          <button id="a6-model-more" class="a6-btn a6-small" data-a6="more-models" hidden>Показать ещё</button>
          <div class="a6-gateway-link"><span class="a6-muted">Названия и лимиты моделей</span><button class="a6-btn a6-small" data-a6="gateway">Настройки API Gateway</button></div>
        </section>
      </div>
      <details id="a6-compatibility" class="a6-compatibility a6-panel"><summary>Совместимость Claude Code <span class="a6-muted">необязательно</span></summary>
        <p class="a6-muted">Для старого native-пути и команды /model a6api. Для выбора точной модели в общем пикере этот раздел не нужен.</p>
        <div class="a6-compatibility-body">
          <label class="a6-field"><span id="a6-main-title">Модель по умолчанию native-пути</span><select id="a6-model-default" class="a6-select a6-mono" aria-describedby="a6-model-note"></select></label>
          <div id="a6-cmd-default" class="a6-cmd-row"></div>
          <p id="a6-model-note" class="a6-muted"></p>
          <div class="a6-save-row"><span id="a6-draft-status" class="a6-muted" role="status"></span><button id="a6-save" class="a6-btn" data-a6="save">Сохранить default</button></div>
          <div class="a6-route-note"><p id="a6-routes-hint" class="a6-muted">Opus, Sonnet и Haiku настраиваются только во вкладке «Маршруты». Текущие назначения сохраняются.</p><button class="a6-btn a6-small" data-a6="routes">Маршруты</button></div>
          <section class="a6-activation" aria-label="Native-подключение Claude Code"><div><button id="a6-activate" class="a6-btn" data-a6="activate">Активировать native-путь</button><p id="a6-activation-note" class="a6-muted"></p></div>
            <div class="a6-command"><span class="a6-muted">Старый alias для отдельного окна</span><button class="a6-btn a6-mono" data-a6="copy-command" aria-label="Скопировать /model a6api[1m]">/model a6api[1m]</button></div></section>
        </div>
      </details>`;
    root.addEventListener('click', e => {
      const b = e.target.closest('[data-a6]'); if (!b || b.disabled) return;
      // Команда у конкретной модели: текст берём из её же data-cmd, чтобы бейдж и
      // буфер не могли разойтись.
      if (b.dataset.a6 === 'copy-cmd') return copyRendered(b);
      const actions = { refresh: load, 'connect-account': connectAccount, 'change-account': changeAccount, 'cancel-connect': cancelConnect, 'use-key': useKey, save: saveModels, activate, routes: openRoutes, gateway: openGateway, 'copy-command': copyCommand,
        'more-models': () => { S.visibleModels += 18; renderCatalog(); } };
      return Promise.resolve(actions[b.dataset.a6]?.()).catch(e => error(e.message));
    });
    byId('a6-connect-form').addEventListener('submit', e => { e.preventDefault(); connectAccount(); });
    byId('a6-token').addEventListener('change', () => selectToken(Number(byId('a6-token').value)));
    byId('a6-model-search').addEventListener('input', () => {
      S.query = byId('a6-model-search').value; S.visibleModels = 18; renderCatalog();
    });
    for (const slot of SLOTS) byId('a6-model-' + slot).addEventListener('change', () => selectModel(slot));
    S.wired = true;
  }
  function reconcileDraft() {
    if (!S.tokenId || !S.modelsReady) return;
    const saved = S.state?.modelMap || {};
    let d = draft();
    if (!d) {
      const values = Object.fromEntries(SLOTS.map(slot => {
        const value = typeof saved[slot] === 'string' ? saved[slot] : '';
        return [slot, S.tokenId === S.state.selectedTokenId || S.models.includes(value) ? value : ''];
      }));
      d = { values, base: { ...values }, dirty: new Set() }; S.drafts.set(S.tokenId, d);
    } else if (S.tokenId === S.state.selectedTokenId) {
      for (const slot of SLOTS) {
        const value = typeof saved[slot] === 'string' ? saved[slot] : '';
        if (!d.dirty.has(slot)) d.values[slot] = value;
        d.base[slot] = value;
        if (d.values[slot] === value) d.dirty.delete(slot);
      }
    }
  }
  // Exact-model commands work in a separate Claude window without native default changes.
  // Offer [1m] only when the shared manifest declares that context; never slash-tier IDs.
  let oneMIds = new Set();
  let oneMSeq = 0;
  function acceptPublications(data) {
    if (!data || data.ok === false || !Array.isArray(data.models)) throw new Error('Не удалось прочитать публикации');
    S.publications = data; S.publicationsReady = true;
    oneMIds = new Set(data.models.filter(m => m?.published && Number(m.contextTokens) >= 1000000).map(m => m.id));
    if (S.wired) { renderCatalog(); renderCmd('default', draft()?.values.default); }
  }
  async function refreshOneM() {
    // 🪤 Ответы могут прийти вразнобой (bootstrap-запрос и запрос из load): применяем
    // только последний. Иначе поздний пустой ответ затирал уже полученный список, и
    // строка `/model` снова оставалась без `[1m]`.
    const seq = ++oneMSeq;
    try {
      let data;
      if (window.MODEL_PUBLICATION?.refresh) data = await window.MODEL_PUBLICATION.refresh(true);
      else {
        const r = await fetch('/__switch/api/api-gateway', { headers: { accept: 'application/json' }, cache: 'no-store' });
        if (!r.ok) throw new Error('publication_read_failed');
        data = await r.json();
      }
      if (seq === oneMSeq) acceptPublications(data);
    } catch {
      if (seq !== oneMSeq) return;
      S.publicationsReady = false;
      if (S.wired) renderCatalog();
    }
  }

  function commandFor(slot, model) {
    if (!model) return '';
    if (slot !== 'default') return '/model a6api[' + slot + ']';
    // Канонический id в манифесте - `a6api/<модель>`; на вкладке селект хранит голое имя.
    const suffixed = oneMIds.has('a6api/' + model) ? model + '[1m]' : model;
    return '/model a6api/' + suffixed;
  }
  function cmdChip(cmd) {
    return `<code class="a6-cmd" data-a6="copy-cmd" data-cmd="${esc(cmd)}"
        title="Клик = скопировать ${esc(cmd)}" role="button" tabindex="0">${esc(cmd)}</code>`;
  }
  function renderCmd(slot, model) {
    const box = byId('a6-cmd-' + slot); if (!box) return;
    const cmd = commandFor(slot, model);
    box.innerHTML = cmd ? cmdChip(cmd) : '';
  }

  async function copyRendered(el) {
    const cmd = el?.dataset?.cmd;
    if (!cmd) return;
    try { await navigator.clipboard.writeText(cmd); window.toast?.('📋 ' + cmd, 'success', 2500); }
    catch { error('Буфер обмена недоступен. Скопируйте вручную: ' + cmd); }
  }

  function renderSetup() {
    const connected = S.state?.connected === true;
    const editing = !connected || S.setupEditing;
    byId('a6-connect-panel').hidden = connected && !editing;
    byId('a6-connect-form').hidden = !editing;
    byId('a6-controls').hidden = !connected;
    byId('a6-compatibility').hidden = !connected;
    byId('a6-setup-chip').hidden = !connected || editing;
    byId('a6-cancel-connect').hidden = !connected;
    byId('a6-connect-status').textContent = connected ? 'Аккаунт подключён. Системный токен хранится только локально.' :
      S.state?.configured ? (S.state.setupError || 'Сохранённые данные требуют повторной проверки.') : 'Введите данные своего кабинета. Они сохранятся только на этой машине.';
    byId('a6-connect').disabled = !S.state?.canWrite || locked();
    byId('a6-panel-token').disabled = !S.state?.canWrite || locked();
    byId('a6-user-id').disabled = !S.state?.canWrite || locked();
  }
  function changeAccount() {
    if (!S.state?.canWrite || locked()) return;
    S.setupEditing = true; byId('a6-panel-token').value = ''; byId('a6-user-id').value = ''; error(''); renderSetup();
  }
  function cancelConnect() {
    if (!S.state?.connected || locked()) return;
    S.setupEditing = false; byId('a6-panel-token').value = ''; byId('a6-user-id').value = ''; error(''); renderSetup();
  }
  async function connectAccount() {
    if (!S.state?.canWrite || locked()) return;
    const panelToken = byId('a6-panel-token').value;
    const userId = Number(byId('a6-user-id').value);
    if (!panelToken.trim()) return error('Введите системный токен кабинета a6api');
    if (!Number.isSafeInteger(userId) || userId < 1) { byId('a6-panel-token').value = ''; return error('Введите корректный ID пользователя'); }
    S.busy = true; error(''); render();
    let success = false;
    try {
      const d = await api('connect', { panelToken, userId });
      if (d.configured !== true) throw new Error('Сервер не подтвердил подключение аккаунта');
      S.setupEditing = false; S.tokenId = null; S.models = []; S.modelsReady = false; S.drafts.clear(); success = true;
      window.toast?.('Аккаунт a6api подключён', 'success');
    } catch (e) { error(e.message); }
    finally { byId('a6-panel-token').value = ''; S.busy = false; render(); }
    if (success) await load();
  }

  function renderModels() {
    const d = draft();
    for (const slot of SLOTS) {
      const select = byId('a6-model-' + slot), value = d?.values[slot] || '';
      const missing = value && !S.models.includes(value);
      select.innerHTML = '<option value="">Выберите модель</option>' +
        (missing ? `<option value="${esc(value)}" disabled>${esc(value)} (${S.modelsReady ? 'недоступна' : 'черновик'})</option>` : '') +
        S.models.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
      select.value = value; select.disabled = !editable();
      renderCmd(slot, value);
    }
    byId('a6-model-note').textContent = S.modelLoading || S.loading ? 'Загрузка разрешённых моделей...' : !S.tokenId ? 'Выберите ключ из кабинета.' :
      !S.modelsReady ? 'Модели недоступны. Обновите данные.' : !S.models.length ? 'У ключа нет разрешённых моделей. Настройте их в кабинете.' :
      SLOTS.some(slot => d?.values[slot] && !S.models.includes(d.values[slot])) ? 'В черновике есть недоступные модели. Выберите разрешённые.' : 'Только модели, разрешённые выбранному ключу.';
    byId('a6-draft-status').textContent = S.busy ? 'Сохранение...' : dirty() ? 'Не сохранено. Черновик переживёт обновление.' :
      !d || !validMap() ? 'Выберите разрешённые модели' : prepared() ? 'Модели сохранены' : 'Выбор моделей для этого ключа';
    byId('a6-activation-note').textContent = !prepared() ? 'Сначала нажмите «Использовать ключ».' : dirty() || !validMap() ?
      'Перед активацией сохраните разрешённые модели.' : 'Переключит текущий бэкенд Claude Code на a6api.';
    byId('a6-save').disabled = !canSave();
    byId('a6-activate').disabled = !canActivate();
    renderCatalog();
  }
  function renderCatalog() {
    const list = byId('a6-publication-list'); if (!list) return;
    const published = new Map((S.publications?.models || []).filter(row => row?.published && typeof row.id === 'string' && row.id.startsWith('a6api/')).map(row => [row.id.slice(6), row]));
    const query = S.query.toLocaleLowerCase('ru-RU').trim();
    const models = [...new Set([...S.models, ...published.keys()])].sort((a, b) =>
      Number(published.has(b)) - Number(published.has(a)) || a.localeCompare(b, 'ru-RU'));
    const filtered = models.filter(model => [model, 'a6api/' + model, published.get(model)?.displayName || ''].some(value => value.toLocaleLowerCase('ru-RU').includes(query)));
    const shown = filtered.slice(0, S.visibleModels);
    byId('a6-published-count').textContent = S.publicationsReady ? 'В пикере: ' + published.size : 'Публикации не прочитаны';
    byId('a6-catalog-note').textContent = !S.publicationsReady ? 'Не удалось прочитать публикации. Обновите данные.' :
      S.loading || S.modelLoading ? 'Загрузка разрешённых моделей...' : S.state?.connected !== true ? 'Подключите аккаунт, чтобы добавить модели. Опубликованные модели можно скрыть.' :
      !S.tokenId ? 'Выберите ключ из кабинета.' : !S.modelsReady ? 'Каталог недоступен. Публикации сохранены; их можно скрыть.' :
      !S.models.length ? 'У ключа нет разрешённых моделей. Публикации не удалены.' : !prepared() ? 'Нажмите «Использовать ключ», чтобы публиковать модели для этого ключа.' :
      'Разрешённые модели выбранного ключа. Публикация сохраняется сразу.';
    const unavailable = model => S.state?.connected !== true ? 'Аккаунт не подключён' :
      !usableKey() ? 'Ключ недоступен: проверьте срок и лимит' : !S.modelsReady ? 'Каталог не прочитан' :
      !S.models.includes(model) ? 'Модель не разрешена выбранному ключу' : !prepared() ? 'Сначала используйте выбранный ключ' : '';
    const signature = JSON.stringify({ shown: shown.map(model => [model, published.get(model) || null, unavailable(model)]), ready: S.publicationsReady });
    if (list.dataset.models !== signature) {
      list.dataset.models = signature;
      list.innerHTML = shown.map(model => {
        const id = 'a6api/' + model, metadata = published.get(model), reason = unavailable(model);
        const caption = !S.publicationsReady ? 'Статус не проверен' : metadata ? 'В пикере' : 'Не в пикере';
        const number = value => Number(value).toLocaleString('en-US').replaceAll(',', ' ');
        const limits = metadata ? 'Контекст: ' + number(metadata.contextTokens) + ' · Ответ: ' + number(metadata.outputTokens) : 'Лимиты задаются в API Gateway';
        const content = `<div class="a6-model-main"><div class="a6-model-title"><strong>${esc(metadata?.displayName || model)}</strong><span class="a6-model-state" data-published="${S.publicationsReady && !!metadata}">${caption}</span></div><code class="a6-model-id a6-mono">${esc(id)}</code><span class="a6-model-limits a6-muted">${esc(limits)}</span>${reason ? `<span class="a6-model-unavailable">${esc(reason)}${metadata ? '. Можно скрыть.' : '.'}</span>` : ''}</div><div class="a6-model-copy"><button class="a6-btn a6-small" data-a6="copy-cmd" data-cmd="${esc(id)}" title="Скопировать точный ID">ID</button><button class="a6-btn a6-small a6-mono" data-a6="copy-cmd" data-cmd="${esc(commandFor('default', model))}" title="Скопировать команду Claude Code">/model</button></div>`;
        const chip = typeof window.modelPublicationChip === 'function' ? window.modelPublicationChip('a6api', model, content)
          .replace('data-publication-slot=', `data-publication-blocked="${esc(reason)}" data-publication-slot=`) : content;
        return `<div class="a6-model-row" data-a6-model-id="${esc(id)}">${chip}</div>`;
      }).join('') || `<div class="a6-model-empty a6-muted">${query ? 'Модели не найдены. Измените поиск.' : 'Нет моделей для публикации.'}</div>`;
      window.MODEL_PUBLICATION?.enhance?.();
    }
    byId('a6-model-more').hidden = filtered.length <= shown.length;
    byId('a6-model-more').textContent = 'Показать ещё (' + (filtered.length - shown.length) + ')';
  }
  function render() {
    renderSetup();
    byId('a6-local').hidden = !S.state || !!S.state.canWrite;
    byId('a6-refresh').disabled = S.busy || S.loading;
    if (S.state?.connected !== true) { renderCatalog(); return; }
    byId('a6-balance').textContent = money(S.state?.account?.balanceUsd);
    byId('a6-account-spent').textContent = money(S.state?.account?.spentUsd);
    const connection = byId('a6-connection');
    const keyStates = {
      a6api_key_ready: ['Ключ подготовлен', 'Один ключ для всех запросов a6api. Модель выбирается в клиенте.'],
      a6api_token_expired: ['Ключ истёк', 'Измените срок в кабинете или используйте другой ключ. Публикации сохранены.'],
      a6api_token_disabled: ['Ключ выключен', 'Используйте рабочий ключ. Публикации сохранены.'],
      a6api_token_quota: ['Лимит исчерпан', 'Измените лимит в кабинете или используйте другой ключ. Публикации сохранены.'],
      a6api_token_missing: ['Ключ не найден', 'Выбранный ключ больше не найден в кабинете. Используйте другой ключ.'],
      a6api_key_unprepared: ['Не подготовлен', 'Подготовьте выбранный ключ кнопкой «Использовать ключ».'],
    };
    const keyState = keyStates[S.state?.keyStatus] || keyStates[S.state?.prepared ? 'a6api_key_ready' : 'a6api_key_unprepared'];
    connection.textContent = keyState[0];
    connection.dataset.active = String(!!S.state?.prepared);
    const savedToken = S.state?.tokens.find(t => t.id === S.state.selectedTokenId);
    byId('a6-active-key').textContent = savedToken ? 'Используется: ' + savedToken.name :
      S.state.selectedTokenId ? 'Выбранный ключ #' + S.state.selectedTokenId + ' не найден' : 'Ключ ещё не выбран';
    const shown = visibleTokens();
    byId('a6-token').innerHTML = shown.map(t => `<option value="${t.id}">${esc(t.name)} #${t.id}${t.status === 1 ? '' : ' - выключен'}</option>`).join('');
    byId('a6-token').value = S.tokenId ? String(S.tokenId) : '';
    byId('a6-token').disabled = S.busy || S.loading || !shown.length;
    const t = token();
    byId('a6-key-info').innerHTML = t ? `<div class="a6-key-identity"><code class="a6-mono">${esc(t.mask || 'ключ скрыт')}</code><span class="a6-muted">${t.status === 1 ? 'Включён' : 'Выключен'}</span></div>
      <dl class="a6-key-facts"><div><dt>Расход ключа</dt><dd class="a6-mono">${money(t.spentUsd)}</dd></div><div><dt>Остаток лимита</dt><dd>${t.unlimited ? 'В пределах баланса' : money(t.remainingUsd)}</dd></div><div><dt>Действует до</dt><dd>${time(t.expires)}</dd></div></dl>` : '<p class="a6-muted">Ключей нет. Создайте ключ в кабинете a6api.</p>';
    byId('a6-use-key').disabled = !canUseKey();
    byId('a6-key-note').textContent = S.tokenId !== S.state.selectedTokenId ? 'Это другой ключ. «Использовать ключ» заменит ключ для всех запросов a6api, не переключая текущую модель клиента.' : keyState[1];
    renderModels();
  }
  function acceptModels(models) {
    if (!Array.isArray(models) || models.some(m => typeof m !== 'string' || !m)) throw new Error('Не удалось прочитать разрешённые модели');
    S.models = [...new Set(models)]; S.modelsReady = true; reconcileDraft();
  }
  async function loadModels() {
    const sequence = ++S.sequence, tokenId = S.tokenId;
    S.models = []; S.modelsReady = false; S.modelLoading = !!tokenId; render();
    if (!tokenId) return;
    try {
      const d = await api('models?' + new URLSearchParams({ tokenId }));
      if (sequence !== S.sequence || tokenId !== S.tokenId) return;
      if (d.tokenId !== tokenId) throw new Error('Ответ моделей относится к другому ключу. Обновите данные.');
      acceptModels(d.models);
    } catch (e) { if (sequence === S.sequence) error(e.message); }
    finally { if (sequence === S.sequence) { S.modelLoading = false; render(); } }
  }
  async function selectToken(tokenId) {
    if (S.busy || S.loading) { render(); return; }
    if (!S.state?.tokens.some(t => t.id === tokenId)) { render(); error('Выберите ключ из списка'); return; }
    S.tokenId = tokenId; error(''); await loadModels();
  }
  function selectModel(slot) {
    if (!editable() || !draft()) { renderModels(); return; }
    const value = byId('a6-model-' + slot).value;
    if (!S.models.includes(value)) { renderModels(); error('Выберите разрешённую модель из списка'); return; }
    const d = draft(); d.values[slot] = value;
    if (value === d.base[slot]) d.dirty.delete(slot); else d.dirty.add(slot);
    error(''); renderModels();
  }
  // opts.quiet - фоновое обновление с тика дашборда (раз в 15 с).
  // 🪤 Обычная загрузка ставит `S.loading = true`, а `locked()` считает это занятостью,
  // и на время запроса (state идёт ~1 с, models ещё 0.4 с) гаснут ВСЕ кнопки и селекты.
  // Пока вкладка открыта, тик делал это каждые 15 секунд - со стороны выглядело как
  // «кнопки тухнут сами» (владелец показал 25.10). Тихий режим обновляет только цифры и
  // список ключей: управление не блокирует, модели не перечитывает, выбор ключа не меняет.
  // 🪤 Тихий прогон НЕ трогает `S.sequence`: этот счётчик обрывает чужую загрузку моделей,
  // а её `finally` при смене счётчика не снимает `modelLoading` - вкладка залипла бы
  // навсегда в состоянии «идёт загрузка», то есть ровно в том же «кнопки серые».
  async function load(opts = {}) {
    shell(); if (!S.wired || S.loading || S.busy) return;
    if (opts.quiet && S.state && !S.modelLoading && (S.state.connected !== true || S.modelsReady)) {
      try {
        const d = await api('state');
        if (!Array.isArray(d.tokens)) return;
        S.state = d;
        if (!S.busy) render();
      } catch (e) { /* сбой тихого прогона не рисуем: следующий тик повторит */ }
      return;
    }
    S.loading = true; S.modelLoading = false; S.modelsReady = false;
    const sequence = ++S.sequence; error(''); render();
    // Манифест спрашиваем и здесь: bootstrap-вызов мог прийти до готовности сервера
    // (или упасть), а строка `/model` обязана нести `[1m]` к моменту отрисовки команд.
    refreshOneM();
    try {
      const d = await api('state');
      if (sequence !== S.sequence) return;
      if (!Array.isArray(d.tokens)) throw new Error('Не удалось прочитать ключи a6api');
      S.state = d;
      if (d.connected !== true) {
        S.tokenId = null; S.models = []; S.modelsReady = false; S.modelLoading = false;
        return;
      }
      if (!d.tokens.some(t => t.id === S.tokenId)) S.tokenId = d.tokens.find(t => t.id === d.selectedTokenId)?.id || d.tokens.find(t => t.status === 1)?.id || d.tokens[0]?.id || null;
      if (S.tokenId && S.tokenId === d.selectedTokenId) acceptModels(d.models);
      else await loadModels();
    } catch (e) { error(e.message); }
    finally { S.loading = false; render(); }
  }
  async function useKey() {
    if (!canUseKey()) return;
    if (S.state.selectedTokenId && S.state.selectedTokenId !== S.tokenId &&
      !window.confirm(`Использовать ключ «${token().name}» для всех запросов a6api?\nТекущий ключ будет заменён. Бэкенд Claude Code не переключится.`)) return;
    const tokenId = S.tokenId; S.busy = true; error(''); render();
    let success = false;
    try {
      const d = await api('key', { tokenId });
      if (d.selectedTokenId !== tokenId) throw new Error('Сервер не подтвердил выбранный ключ. Обновите данные.');
      S.state.selectedTokenId = tokenId; S.state.prepared = false; success = true;
    } catch (e) { error(e.message); }
    finally { S.busy = false; render(); }
    if (success) await load();
  }
  async function saveModels() {
    if (!canSave()) return;
    const tokenId = S.tokenId, modelMap = { ...draft().values };
    const expectedMap = { ...S.state.modelMap, ...modelMap }, expectedRoutes = { ...S.state.routesMap };
    const sameMap = (actual, expected) => {
      if (actual === expected) return true;
      if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) return false;
      return Object.keys(actual).length === Object.keys(expected).length &&
        Object.keys(expected).every(key => Object.hasOwn(actual, key) && sameMap(actual[key], expected[key]));
    };
    S.busy = true; error(''); render();
    try {
      const d = await api('modelmap', { tokenId, modelMap });
      if (!sameMap(d.modelMap, expectedMap) || !sameMap(d.routesMap, expectedRoutes)) {
        throw new Error('Сервер не подтвердил модели. Черновик сохранён, обновите данные.');
      }
      S.state.modelMap = d.modelMap; S.state.routesMap = d.routesMap;
      const current = draft(); current.base = { ...modelMap }; current.dirty.clear();
      window.toast?.('Модели сохранены', 'success');
    } catch (e) { error(e.message); }
    finally { S.busy = false; render(); }
  }
  async function activate() {
    if (!canActivate()) return;
    if (!window.confirm(`Переключить Claude Code на a6api с ключом «${token().name}»?\nОсновное окно: ${draft().values.default}\nТекущий бэкенд будет заменён.`)) return;
    const tokenId = S.tokenId; S.busy = true; error(''); render();
    try {
      const d = await api('activate', { tokenId });
      if (d.active !== true) throw new Error('Сервер не подтвердил активацию');
      S.state.active = true; window.toast?.('a6api активирован для Claude Code', 'success');
    } catch (e) { error(e.message); }
    finally { S.busy = false; render(); }
  }
  async function copyCommand() {
    try { await navigator.clipboard.writeText(COMMAND); window.toast?.('Команда скопирована', 'success'); }
    catch { error('Буфер обмена недоступен. Скопируйте команду /model a6api[1m] вручную.'); }
  }
  function openRoutes() {
    if (typeof window.showTab !== 'function') return error('Вкладка «Маршруты» недоступна');
    S.routeObserver?.disconnect(); clearTimeout(S.routeTimer);
    window.showTab('routes');
    const highlight = () => {
      const row = byId('routes-row-a6api'); if (!row) return false;
      row.scrollIntoView({ block: 'center' }); row.classList.add('a6-route-focus');
      setTimeout(() => row.classList.remove('a6-route-focus'), 2200); return true;
    };
    highlight();
    const target = byId('routes-box');
    if (target && window.MutationObserver) {
      S.routeObserver = new window.MutationObserver(highlight);
      S.routeObserver.observe(target, { childList: true, subtree: true });
      S.routeTimer = setTimeout(() => S.routeObserver.disconnect(), 5000);
    }
  }
  function openGateway() {
    if (typeof window.showTab !== 'function') return error('Вкладка API Gateway недоступна');
    window.showTab('api-gateway');
  }
  document.addEventListener('abuse-hub:model-publications', event => { acceptPublications(event.detail); });
  window.A6API = { load };
  // Манифест 1M-моделей читаем один раз на загрузку вкладки: строка `/model` должна
  // нести `[1m]` уже при первом отображении, иначе владелец скопирует 200k-вариант.
  refreshOneM();
  const boot = () => { if (document.querySelector('[data-tab-content="a6api"].active')) load(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
