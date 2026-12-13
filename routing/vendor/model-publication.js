/* One publication control for provider model chips and the API Gateway list. */
(() => {
  'use strict';
  const API = '/__switch/api/api-gateway';
  const S = { data: null, ready: false, busy: false, reading: null, sequence: 0, lastRead: 0, messages: new Map() };
  const validId = id => typeof id === 'string' && id.trim() === id && !/\s|[\x00-\x1f\x7f]/u.test(id)
    && id.indexOf('/') > 0 && id.indexOf('/') < id.length - 1;
  const current = id => !!S.data?.models?.some(model => model.id === id && model.published);
  const publishedFor = provider => (S.data?.models || []).filter(model => model.published && model.provider === provider);
  const catalogStatus = status => status === 'missing'
    ? { label: 'Сейчас недоступна', detail: 'Нет в свежем каталоге' }
    : status === 'unknown' ? { label: 'Доступность не проверена', detail: 'Нет подтверждения из свежего каталога' } : null;
  // Свой escape: файл грузится раньше вкладок и не должен зависеть от window.esc.
  const escHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  // Один список моделей на все вкладки. Раньше каждый провайдер держал свою копию
  // этого цикла, поэтому исчезнувшая из каталога модель пропадала вместе с тумблером
  // OFF, и выключить её было нечем (AgentRouter/astra, 01.12). Теперь сюда приходит
  // живой каталог, helper сам добавляет опубликованные ID, которых в каталоге нет.
  // catalog: { ids: Set|null, complete: bool } - null означает "каталог не получен";
  // без свежего полного каталога статус только unknown, missing не выдумывается.
  const normalizeCatalog = catalog => {
    if (!catalog) return { ids: null, complete: false };
    const ids = catalog.ids instanceof Set ? catalog.ids
      : Array.isArray(catalog.models) ? new Set(catalog.models.map(row => row?.id).filter(Boolean))
      : Array.isArray(catalog.ids) ? new Set(catalog.ids) : null;
    return { ids, complete: catalog.complete === true && ids !== null };
  };

  // Возвращает строки для рендера: живые модели в порядке каталога, затем пропавшие
  // опубликованные. missing ставится только при свежем полном каталоге.
  // published: явный список опубликованных строк. Без него берём живой снимок
  // Gateway. Явный список нужен и вызывающему, у которого строки уже есть, и
  // регрессу, который не должен зависеть от сетевого чтения.
  // Confirmed-missing rows never clutter a provider's main catalog: they move into
  // one initially-collapsed group. Copy and OFF stay available there, and a row
  // that returns to the catalog comes back to the main list on the next render.
  // One shared group per list. Both renderers (HTML based and hand-built chips)
  // use the same <details>, so a provider tab never invents its own variant.
  const foldLabel = { missing: 'Сейчас недоступны', unknown: 'Доступность не проверена' };
  function ensureGroup(container, state) {
    let group = document.querySelector(`[data-unavailable-for="${container.id}"][data-fold-state="${state}"]`);
    if (!group && container.id) {
      group = document.createElement('details');
      group.className = 'mp-unavailable mt-3 border-t border-line-soft pt-1';
      group.dataset.unavailableFor = container.id;
      group.dataset.foldState = state;
      const summary = document.createElement('summary');
      summary.className = 'cursor-pointer select-none py-2 text-xs font-semibold text-muted hover:text-ink';
      const list = document.createElement('div');
      list.className = 'mp-unavailable-list flex flex-wrap gap-1.5';
      group.append(summary, list);
      // Keep the checked groups in a stable order regardless of which appears first.
      const anchor = document.querySelector(`[data-unavailable-for="${container.id}"][data-fold-state="missing"]`);
      if (state === 'unknown' && anchor) anchor.insertAdjacentElement('afterend', group);
      else container.insertAdjacentElement('afterend', group);
    }
    return group;
  }

  function paintGroup(group, count) {
    if (!group) return;
    const summary = group.querySelector('summary');
    const label = `${foldLabel[group.dataset.foldState] || foldLabel.missing} (${count})`;
    if (summary && summary.textContent !== label) summary.textContent = label;
    group.hidden = !count;
    if (!count) group.open = false;
  }

  // Rows whose availability is not proven stay out of the main list too, but in
  // their own group with honest wording: a partial or failed check must never
  // look like a removed model. Both groups are the same control, one per state.
  const foldStates = ['missing', 'unknown'];

  // Tabs that build their own chips never call renderModelList. Fold their DOM
  // after the fact: any chip carrying a missing or unverified badge moves out of
  // the main list. The container stays authoritative -- when the tab redraws a
  // model that came back, its chip exists in the container again and the stale
  // copy is dropped from the group. Running twice must not duplicate or clear.
  function foldDom(root = document) {
    let folded = 0;
    for (const container of root.querySelectorAll('[id$="-models-list"]')) {
      if (!container.id || container.dataset.foldManaged === '1') continue;
      const chips = [...container.querySelectorAll('[data-publication-chip]')];
      if (!chips.length) continue;
      const live = new Set(chips.map(chip => chip.dataset.publicationChip));
      for (const state of foldStates) {
        const moved = chips.filter(chip => chip.querySelector(`[data-availability="${state}"]`));
        const existing = document.querySelector(`[data-unavailable-for="${container.id}"][data-fold-state="${state}"]`);
        if (!moved.length && !existing) continue;
        const group = ensureGroup(container, state);
        const list = group?.querySelector('.mp-unavailable-list');
        if (!list) continue;
        for (const chip of [...list.querySelectorAll('[data-publication-chip]')]) {
          if (live.has(chip.dataset.publicationChip)) chip.remove();
        }
        for (const chip of moved) list.append(chip);
        // A tab that re-renders its whole list recreates the chip; the node moved
        // here in the previous render is then stale. Keep only the newest copy of
        // each ID so repeated renders cannot pile up duplicates.
        const newest = new Map();
        for (const chip of list.querySelectorAll('[data-publication-chip]')) newest.set(chip.dataset.publicationChip, chip);
        for (const chip of [...list.querySelectorAll('[data-publication-chip]')]) {
          if (newest.get(chip.dataset.publicationChip) !== chip) chip.remove();
        }
        paintGroup(group, list.childElementCount);
        folded += moved.length;
      }
    }
    return folded;
  }

  function fold(host, entries, empty) {
    const container = typeof host === 'string' ? document.getElementById(host.replace(/^#/, '')) : host;
    if (!container) return null;
    const shown = entries.filter(entry => entry.availability !== 'missing' && entry.availability !== 'unknown');
    const hidden = { missing: entries.filter(entry => entry.availability === 'missing'),
      unknown: entries.filter(entry => entry.availability === 'unknown') };
    container.dataset.foldManaged = '1';
    container.innerHTML = shown.map(entry => entry.html).join('')
      || (typeof empty === 'string' ? empty : '');
    for (const state of foldStates) {
      const existing = document.querySelector(`[data-unavailable-for="${container.id}"][data-fold-state="${state}"]`);
      if (!hidden[state].length && !existing) continue;
      const group = ensureGroup(container, state);
      if (!group) continue;
      group.querySelector('.mp-unavailable-list').innerHTML = hidden[state].map(entry => entry.html).join('');
      paintGroup(group, hidden[state].length);
    }
    return { shown: shown.length, unavailable: hidden.missing.length, unverified: hidden.unknown.length };
  }

  function modelRows({ provider, models = [], catalog, rowOf, published } = {}) {
    const { ids, complete } = normalizeCatalog(catalog);
    const shape = row => (typeof rowOf === 'function' ? rowOf(row) || {} : {});
    const list = (Array.isArray(models) ? models : []).filter(row => row && row.id);
    const rows = list.map(row => ({ ...shape(row), id: row.id, source: row, availability: 'listed' }));
    const seen = new Set(rows.map(row => row.id));
    const known = Array.isArray(published) ? published : publishedFor(provider);
    for (const model of known) {
      if (seen.has(model.model)) continue;
      rows.push({ ...shape(model), id: model.model, source: model, model,
        availability: complete && ids && !ids.has(model.model) ? 'missing' : 'unknown' });
    }
    return { rows, complete, catalogIds: ids };
  }

  // Бейдж статуса: пусто для живой модели, иначе причина.
  function modelBadge(availability) {
    const status = catalogStatus(availability);
    if (!status) return '';
    return `<span class="mp-catalog-badge" data-availability="${availability}" title="${escHtml(status.detail)}">${status.label}</span>`;
  }

  // Обёртка одного чипа: ставит бейдж и гасит выбор у недоступной модели.
  // Отдельная функция, потому что вкладка может строить список своим циклом
  // (свои бейджи FREE/PAID, проба живости, кнопка теста) и всё равно обязана
  // получить метку. Без неё xingchi/apinex/fxqidian/... показывали пропавшую
  // модель как живую (02.12).
  function decorateChip(chip, availability) {
    if (typeof chip !== 'string' || !chip) return '';
    const badge = modelBadge(availability);
    if (availability === 'listed' || !badge) return chip;
    // An absent model must not be applied. The click can live on the chip span
    // (AgentRouter) as well as on a button, so every inline handler is checked,
    // not just <button>. Copying the exact ID or /model command stays enabled:
    // that text is how the model is reused once the provider lists it again.
    const disabled = chip.replace(/<([a-z]+)\b([^>]*\bonclick=)[^>]*>/gi, tag => {
      if (/onclick\s*=\s*(["'])[^"']*copy/i.test(tag)) return tag;
      return tag
        .replace(/\s+onclick=(?:'[^']*'|"[^"]*")/i, '')
        .replace(/^<([a-z]+)/i, '<$1 data-model-unavailable="1"');
    });
    // Бейдж ставим ВНУТРЬ .mp-choice, перед его закрывающим </span>: как у
    // uncensoredlabs. Снаружи .mp-choice он становится отдельным flex-элементом
    // чипа, ломает перенос на узкой ширине и съезжает с базовой линии.
    // Якорь - слот публикации: он есть в разметке всегда (modelPublicationChip),
    // а кнопки выбора может не быть вовсе (платная apinex гасится своим правилом).
    const slotAt = disabled.indexOf('<span data-publication-slot');
    const closeAt = slotAt > 0 ? disabled.lastIndexOf('</span>', slotAt) : -1;
    if (closeAt > 0) return disabled.slice(0, closeAt) + badge + disabled.slice(closeAt);
    return disabled.replace('<span data-publication-slot', `${badge}<span data-publication-slot`);
  }

  // Общий рендер: chipOf(id, row) возвращает разметку выбранной модели.
  // Для missing кнопка выбора гасится, OFF и копирование остаются.
  function renderModelList({ provider, container, models, catalog, active, chipOf, rowOf, empty, published } = {}) {
    const host = typeof container === 'string'
      ? (document.getElementById(container.replace(/^#/, '')) || document.querySelector(container))
      : container;
    if (!host) return null;
    const { rows, complete, catalogIds } = modelRows({ provider, models, catalog, rowOf, published });
    const entries = rows.map(row => {
      if (typeof chipOf !== 'function') return null;
      const chip = chipOf(row.id, row, { listed: row.availability === 'listed', active: row.id === active });
      return { availability: row.availability, html: decorateChip(chip, row.availability) };
    }).filter(Boolean);
    const fallback = typeof empty === 'string' ? empty : (complete ? 'Каталог пуст' : 'Доступность не проверена');
    const folded = fold(host, entries, fallback);
    return { count: rows.length, shown: folded ? folded.shown : rows.length,
      unavailable: folded ? folded.unavailable : 0, unverified: folded ? folded.unverified : 0,
      complete, catalogIds };
  }

  const known = id => Array.isArray(S.data?.providers) && S.data.providers.includes(id.slice(0, id.indexOf('/')));
  const slots = () => [...document.querySelectorAll('[data-publication-slot]')];
  const blocked = (id, source) => source ? source.dataset.publicationBlocked || '' :
    slots().filter(slot => slot.dataset.publicationSlot === id).every(slot => !!slot.dataset.publicationBlocked);
  const notify = (text, kind) => window.toast?.(text, kind);
  const hasControls = '[data-publication-slot], [data-auto-add-slot]';
  const autoAddLabel = 'Автодобавление новых моделей в пикер';
  const autoAddHelp = 'При выключении уже добавленные модели остаются в пикере. Скрытые вручную не добавляются снова.';
  const autoAddErrors = new Map();
  let savingPolicy = '';
  const validPolicy = value => value && Number.isSafeInteger(value.revision) && value.revision >= 0
    && Array.isArray(value.supported) && Array.isArray(value.enabled);

  // These slots belong to catalogs, never to chips or the account/route settings.
  // The tab normally is the canonical provider. Multi-route catalogs name it explicitly.
  function paintAutoAdd(root = document) {
    const policy = S.data?.autoAdd;
    for (const slot of root.querySelectorAll('[data-auto-add-slot]')) {
      const provider = slot.dataset.autoAddSlot || slot.closest('[data-tab-content]')?.dataset.tabContent;
      if (!provider) continue;
      let input = slot.querySelector('input[data-auto-add-provider]');
      if (!input) {
        slot.closest('[id$="-models"]')?.classList.add('mp-model-panel');
        slot.classList.add('mp-auto-add');
        const label = document.createElement('label'); label.className = 'mp-toggle mp-auto-toggle';
        input = document.createElement('input'); input.type = 'checkbox'; input.setAttribute('role', 'switch');
        input.dataset.autoAddProvider = provider;
        const track = document.createElement('span'); track.className = 'mp-track'; track.setAttribute('aria-hidden', 'true');
        const caption = document.createElement('span');
        caption.textContent = autoAddLabel + (slot.dataset.autoAddLabel ? ' · ' + slot.dataset.autoAddLabel : '');
        const note = document.createElement('span'); note.className = 'mp-auto-note'; note.id = 'mp-auto-note-' + provider;
        note.setAttribute('role', 'status'); input.setAttribute('aria-describedby', note.id);
        input.addEventListener('change', () => changeAutoAdd(provider, input.checked));
        label.append(input, track, caption); slot.append(label, note);
      }
      const supported = validPolicy(policy) && policy.supported.includes(provider);
      input.checked = !!supported && policy.enabled.includes(provider);
      input.indeterminate = !S.ready || !supported;
      input.disabled = S.busy || !S.ready || !supported || !S.data.canWrite;
      input.parentElement.classList.toggle('mp-readonly', input.disabled && !S.busy);
      const note = slot.querySelector('.mp-auto-note');
      const error = autoAddErrors.get(provider);
      const text = savingPolicy === provider ? 'Сохраняем настройку…' : error || (!S.ready ? 'Настройка не прочитана. Откройте вкладку ещё раз или обновите страницу.'
        : !validPolicy(policy) ? 'Автодобавление недоступно в этой версии хаба.'
        : !supported ? 'Автодобавление недоступно для этого провайдера.'
        : !S.data.canWrite ? 'Только просмотр: изменения доступны через localhost на машине хаба.' : autoAddHelp);
      note.classList.toggle('mp-auto-error', !!error);
      if (note.textContent !== text) note.textContent = text;
    }
  }

  async function changeAutoAdd(provider, enabled) {
    const before = S.data?.autoAdd;
    if (S.busy || !S.ready || !S.data?.canWrite || !validPolicy(before) || !before.supported.includes(provider)
      || before.enabled.includes(provider) === enabled) return paintAutoAdd();
    S.busy = true; savingPolicy = provider; autoAddErrors.delete(provider); paint();
    let receipt, error;
    try {
      const result = await request(API + '/auto-add', { expectedRevision: before.revision, provider, enabled });
      receipt = result.autoAdd;
      if (result.ok !== true || !validPolicy(receipt) || receipt.revision <= before.revision || !receipt.supported.includes(provider)
        || receipt.enabled.includes(provider) !== enabled) throw new Error('auto_add_receipt_invalid');
    } catch (err) { error = err; }
    // Also reconcile a lost response or a stale revision. Never repaint from a POST receipt.
    try {
      const after = (await read(true))?.autoAdd;
      if (!validPolicy(after) || !after.supported.includes(provider)) throw new Error('auto_add_readback_invalid');
      if (error) throw error;
      if (after.revision < receipt.revision || after.enabled.includes(provider) !== enabled) {
        throw Object.assign(new Error('auto_add_conflict'), { status: 409 });
      }
      notify(enabled ? 'Автодобавление включено.' : 'Автодобавление выключено. Уже добавленные модели остаются в пикере.', 'success');
    } catch (err) {
      const text = err.status === 409 ? 'Настройка уже изменилась. Показано состояние сервера; при необходимости повторите.'
        : err.status === 403 ? 'Изменение доступно только через localhost на машине хаба.'
        : err.status === 404 ? 'Автодобавление недоступно в этой версии хаба.'
        : 'Не удалось подтвердить изменение. Обновите страницу и проверьте настройку.';
      autoAddErrors.set(provider, text); notify(text, 'error');
    } finally { S.busy = false; savingPolicy = ''; paint(); }
  }

  function readableError(error) {
    const a6api = {
      a6api_key_not_selected: 'Сначала выберите и подготовьте ключ a6api кнопкой «Использовать ключ».',
      a6api_token_expired: 'Срок выбранного ключа a6api истёк. Измените срок в кабинете или используйте другой ключ.',
      a6api_token_disabled: 'Выбранный ключ a6api выключен или недоступен. Используйте рабочий ключ.',
      a6api_token_quota: 'Лимит выбранного ключа a6api исчерпан. Измените лимит в кабинете или используйте другой ключ.',
      a6api_token_missing: 'Выбранный ключ a6api больше не найден в кабинете. Используйте другой ключ.',
      a6api_model_unavailable: 'Модель не разрешена выбранному ключу a6api или отсутствует в текстовом каталоге.',
      a6api_catalog_unavailable: 'Не удалось проверить каталог a6api. Публикации сохранены; повторите позже.',
    };
    if (Object.hasOwn(a6api, error.code)) return a6api[error.code];
    if (error.status === 409) return 'Список уже изменился. Состояние обновлено; повторите переключение.';
    if (error.status === 403) return 'Изменение доступно только через localhost на машине хаба.';
    if (error.status === 404) return 'Публикация недоступна. Серверу хаба требуется обновление.';
    if (error.status === 400) return 'Не удалось сохранить: проверьте точный ID модели и настройки Gateway.';
    return 'Не удалось подтвердить сохранение. Проверьте соединение и повторите.';
  }

  async function request(url, body) {
    const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin',
      signal: AbortSignal.timeout(20000), ...(body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }) });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      const error = new Error('publication_request_failed');
      error.status = response.status; error.code = data?.code;
      throw error;
    }
    return data;
  }

  function accept(data) {
    if (!data?.manifest || !Number.isSafeInteger(data.manifest.revision) || data.manifest.revision < 1
      || !Array.isArray(data.models) || typeof data.canWrite !== 'boolean') throw new Error('publication_state_invalid');
    S.data = data; S.ready = true; S.lastRead = Date.now();
    paint();
    document.dispatchEvent(new CustomEvent('abuse-hub:model-publications', { detail: data }));
    return data;
  }

  async function read(force = false) {
    if (!force && S.reading) return S.reading;
    const sequence = ++S.sequence;
    const pending = request(API).then(data => sequence === S.sequence ? accept(data) : S.data);
    S.reading = pending;
    try { return await pending; }
    catch (error) { if (sequence === S.sequence) { S.ready = false; paint(); } throw error; }
    finally { if (S.reading === pending) S.reading = null; }
  }

  function refresh(force = false) {
    // Passive renders share the current GET. An explicit readback after a
    // catalog/metadata write must not reuse a request started before the write.
    if (!force && S.reading) return S.reading.catch(() => null);
    if (!force && S.ready && Date.now() - S.lastRead < 3000) return Promise.resolve(S.data);
    return read(force).catch(() => null);
  }

  function build(slot) {
    const id = slot.dataset.publicationSlot;
    const panel = slot.closest('[id$="-models"]');
    if (panel && !panel.classList.contains('mp-model-panel')) panel.classList.add('mp-model-panel');
    if (!validId(id) || slot.querySelector('input[data-publication-id]')) return;
    slot.classList.add('mp-slot');
    const label = document.createElement('label'); label.className = 'mp-toggle';
    const input = document.createElement('input');
    input.type = 'checkbox'; input.setAttribute('role', 'switch'); input.disabled = true;
    input.dataset.publicationId = id; input.dataset.field = 'published';
    input.setAttribute('aria-label', 'В API Gateway: ' + id);
    const track = document.createElement('span'); track.className = 'mp-track'; track.setAttribute('aria-hidden', 'true');
    const caption = document.createElement('span'); caption.className = 'mp-caption'; caption.textContent = 'В API Gateway';
    label.append(input, track, caption);
    label.addEventListener('click', event => event.stopPropagation());
    label.addEventListener('keydown', event => event.stopPropagation());
    input.addEventListener('change', event => {
      event.stopPropagation();
      const wanted = input.checked;
      input.checked = current(id);
      change(id, wanted, slot);
    });
    const message = document.createElement('span'); message.className = 'mp-message';
    message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite'); message.hidden = true;
    slot.append(label, message);
  }

  function paint() {
    paintAutoAdd();
    for (const slot of slots()) {
      build(slot);
      const id = slot.dataset.publicationSlot, input = slot.querySelector('input[data-publication-id]');
      if (!input) continue;
      const supported = known(id), message = S.messages.get(id), prerequisite = !current(id) && slot.dataset.publicationBlocked;
      input.checked = current(id);
      input.disabled = S.busy || !S.ready || !S.data?.canWrite || !supported || !!prerequisite;
      input.setAttribute('aria-busy', String(S.busy));
      const label = slot.querySelector('.mp-toggle');
      const title = !S.ready ? 'Статус публикации не прочитан. Откройте вкладку повторно или обновите страницу.'
        : !S.data.canWrite ? 'Только просмотр: изменения доступны через localhost на машине хаба.'
        : !supported ? 'У провайдера нет зарегистрированного точного маршрута API Gateway.'
        : prerequisite ? prerequisite
        : 'Показать модель в picker Claude Code, OpenCode и Hermes. Текущая модель не меняется.';
      if (label.title !== title) label.title = title;
      label.classList.toggle('mp-readonly', input.disabled && !S.busy);
      slot.classList.toggle('mp-saving', S.busy);
      const output = slot.querySelector('.mp-message');
      const signature = message ? message.kind + ':' + message.text + ':' + !!message.retry : '';
      if (output.dataset.signature === signature) continue;
      output.dataset.signature = signature;
      output.replaceChildren(); output.hidden = !message;
      if (!message) continue;
      output.dataset.kind = message.kind;
      output.append(document.createTextNode(message.text));
      if (message.retry) {
        const retry = document.createElement('button'); retry.type = 'button';
        retry.dataset.publicationRetry = id; retry.className = 'mp-retry'; retry.textContent = 'Повторить Sync';
        retry.disabled = S.busy || !S.ready || !S.data?.canWrite;
        retry.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); retrySync(id); });
        output.append(retry);
      }
    }
    foldDom();
  }

  async function change(id, published, source) {
    if (S.busy || !validId(id) || !S.ready || !S.data?.canWrite || !known(id) || published && !current(id) && blocked(id, source)) return paint();
    S.busy = true; S.messages.delete(id); paint();
    try {
      const before = await read(true);
      if (!before?.canWrite || !known(id)) throw Object.assign(new Error('local_only'), { status: 403 });
      const result = await request(API + '/publication', { expectedRevision: before.manifest.revision, id, published });
      if (result.model?.id !== id || result.model.published !== published || !result.manifest) throw new Error('publication_receipt_invalid');
      const after = await read(true);
      if (!after || current(id) !== published || after.manifest.revision < result.manifest.revision) {
        throw Object.assign(new Error('publication_readback_conflict'), { status: 409 });
      }
      if (result.opencode?.ok !== true) {
        S.messages.set(id, { kind: 'warning', text: (published ? 'Опубликована.' : 'Скрыта.') + ' OpenCode не обновлён.', retry: true });
        notify('Публикация сохранена, но OpenCode не обновлён.', 'warn');
      } else notify(published ? 'Модель добавлена в picker. Текущая модель не изменена.' : 'Модель скрыта из picker. Текущая модель не изменена.', 'success');
    } catch (error) {
      // A lost response can follow a committed transaction. Reconcile before
      // drawing either state; never substitute the old checkbox for readback.
      await refresh(true);
      const text = readableError(error);
      S.messages.set(id, { kind: 'error', text, retry: false }); notify(text, 'error');
    } finally { S.busy = false; paint(); }
  }

  async function retrySync(id) {
    if (S.busy || !S.ready || !S.data?.canWrite) return;
    S.busy = true; paint();
    try {
      const result = await request(API + '/opencode/sync', {});
      if (result.ok !== true) throw new Error('opencode_sync_failed');
      const before = S.data.manifest.revision;
      const after = await read(true);
      if (!after || after.manifest.revision !== before) throw new Error('opencode_sync_drift');
      S.messages.clear(); notify('OpenCode обновлён. Текущая модель не изменена.', 'success');
    } catch {
      S.messages.set(id, { kind: 'warning', text: 'OpenCode не обновлён. Проверьте настройки клиента.', retry: true });
      notify('OpenCode не обновлён.', 'warn');
    } finally { S.busy = false; paint(); }
  }

  function enhance() {
    if (!document.querySelector('[data-publication-slot]') && !document.querySelector('[data-tab-content].active')?.querySelector(hasControls)) return;
    paint(); foldDom(); refresh();
  }

  let queued = false;
  const observer = new MutationObserver(records => {
    const addedSlot = records.some(record => [...record.addedNodes].some(node => node.nodeType === 1
      && (node.matches('[data-publication-slot]') || node.querySelector('[data-publication-slot]'))));
    if (!addedSlot || queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; enhance(); });
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.MODEL_PUBLICATION = Object.freeze({ refresh, enhance, change, retrySync, publishedFor, catalogStatus, paintAutoAdd, fold, foldDom,
    modelRows, modelBadge, decorateChip, renderModelList });
  if (typeof window.showTab === 'function') {
    const show = window.showTab;
    window.showTab = function (...args) {
      const result = show.apply(this, args);
      const panel = [...document.querySelectorAll('[data-tab-content]')].find(node => node.dataset.tabContent === args[0]);
      if (panel?.querySelector(hasControls)) { paint(); refresh(); }
      return result;
    };
  }
  window.addEventListener('focus', () => { if (document.querySelector('[data-tab-content].active')?.querySelector(hasControls)) refresh(true); });
  enhance();
})();
