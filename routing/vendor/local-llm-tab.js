/* ════════════════════════════════════════════════════════════════════════════
   local-llm-tab.js - вкладка «Локальные LLM» (Strata :20333 / шлюз :20332)
   Неймспейс: window.LOCAL_LLM. Точки входа: LOCAL_LLM.load(), LOCAL_LLM.refresh().
   ════════════════════════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  const API = '/__switch/api/local-llm/';
  const CTX_OPTIONS = [
    { tokens: 32768, label: '32K' },
    { tokens: 65536, label: '64K' },
    { tokens: 131072, label: '128K' },
  ];

  const S = {
    wired: false,
    loading: false,
    busy: false,
    dirty: false,
    data: null,
    draft: null,
    err: '',
  };

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function toast(msg, kind = 'info') {
    if (typeof window.toast === 'function') window.toast(msg, kind);
    else console.log('[LOCAL_LLM]', kind, msg);
  }

  async function api(sub, body) {
    const res = await fetch(API + sub, body === undefined ? { cache: 'no-store' } : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok || (data && data.ok === false)) {
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    return data || {};
  }

  function fmtUptime(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
    if (sec < 60) return `${sec}с`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m}м ${sec % 60}с`;
    const h = Math.floor(m / 60);
    return `${h}ч ${m % 60}м`;
  }

  function fmtCtx(tokens) {
    const n = Number(tokens) || 0;
    if (!n) return '—';
    if (n >= 1048576) return `${Math.round((n / 1048576) * 10) / 10}M`;
    return `${Math.round(n / 1024)}K`;
  }

  const LF = String.fromCharCode(10);
  function isLoopbackDefaultV1(raw) {
    try {
      const u = new URL(raw);
      return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.pathname === '/v1' || u.pathname === '/v1/');
    } catch { return false; }
  }
  function stripHttpScheme(raw) {
    const s = String(raw || '');
    if (s.startsWith('http://')) return s.slice(7);
    if (s.startsWith('https://')) return s.slice(8);
    return s;
  }

  function activeEndpointOf(data) {
    const list = (data && data.endpoints) || [];
    return list.find(e => e.id === (data && data.activeId)) || list[0] || null;
  }

  function syncGlobalModelTestPool(data) {
    if (typeof window.state !== 'undefined' && window.state && data && Array.isArray(data.endpoints)) {
      window.state.localLlm = data.endpoints.map(ep => ({
        id: ep.id,
        name: `${ep.displayName} (:${ep.port})`,
        email: `${ep.displayName} · :${ep.port}`,
        api_key: 'local-no-key',
        status: 'live',
        active: ep.id === data.activeId,
      }));
    }
    window.ModelTest?.refresh?.();
  }

  function setError(msg) {
    S.err = msg ? String(msg) : '';
    const el = $('ll-error');
    if (el) {
      el.hidden = !S.err;
      const txt = $('ll-error-text');
      if (txt) txt.textContent = S.err;
    }
  }

  function shell() {
    if (S.wired) return;
    const root = $('local-llm-root');
    if (!root) return;

    root.innerHTML = `
      <section class="ll-hero" id="ll-hero" data-state="stopped">
        <div>
          <p class="ll-kicker ll-mono">LOCAL INFERENCE · STRATA ENGINE</p>
          <div class="ll-title-row">
            <h1 class="ll-title">Локальные LLM</h1>
            <span class="ll-status-pill ll-mono" id="ll-status-pill" data-state="stopped">
              <span class="ll-dot" aria-hidden="true"></span>
              <span id="ll-status-text">Остановлен</span>
            </span>
          </div>
          <p class="ll-sub" id="ll-hero-sub">
            Локальный стенд на твоей машине (шлюз хаба <code class="ll-mono">:20332</code> → Strata <code class="ll-mono">:20333</code>).
            Рестарт хаба не роняет загруженную модель; кнопка «Пауза» мгновенно освобождает RAM и VRAM под игры.
          </p>
        </div>
        <div class="ll-controls" id="ll-hero-controls"></div>
      </section>

      <div class="ll-banner ll-banner-error" id="ll-error" role="alert" hidden>
        <span id="ll-error-text"></span>
        <button type="button" class="ll-btn ll-btn-small" data-ll="clear-error">Скрыть</button>
      </div>

      <div class="ll-banner ll-banner-pause" id="ll-pause-banner" hidden>
        <div>
          <strong>Режим жёсткой паузы активен (память свободна для игр).</strong>
          <div class="ll-muted">Все запросы к <code class="ll-mono">local/*</code> сразу получают <code class="ll-mono">503 Локальная LLM на паузе</code> и не будят видеокарту, пока ты сам не нажмёшь «Вернуть модель».</div>
        </div>
      </div>

      <div class="ll-hw-grid" aria-label="Мониторинг памяти">
        <article class="ll-card">
          <div class="ll-hw-top">
            <span class="ll-hw-label">Видеопамять · VRAM</span>
            <span class="ll-hw-device ll-mono" id="ll-vram-name">GPU</span>
          </div>
          <div class="ll-hw-reading">
            <div class="ll-hw-big ll-mono" id="ll-vram-free">—<small>свободно</small></div>
            <span class="ll-hw-used ll-mono" id="ll-vram-used">—</span>
          </div>
          <div class="ll-meter" aria-hidden="true"><div class="ll-meter-fill" id="ll-vram-bar" style="width:0%"></div></div>
          <div class="ll-hw-foot">
            <span id="ll-vram-guard" class="ll-muted">—</span>
            <span class="ll-mono ll-muted" id="ll-vram-reserve">резерв WDDM: 1024 МБ</span>
          </div>
        </article>

        <article class="ll-card">
          <div class="ll-hw-top">
            <span class="ll-hw-label">Оперативная память · RAM</span>
            <span class="ll-hw-device ll-mono" id="ll-ram-budget">бюджет профиля: —</span>
          </div>
          <div class="ll-hw-reading">
            <div class="ll-hw-big ll-mono" id="ll-ram-free">—<small>свободно</small></div>
            <span class="ll-hw-used ll-mono" id="ll-ram-used">—</span>
          </div>
          <div class="ll-meter" aria-hidden="true"><div class="ll-meter-fill" id="ll-ram-bar" style="width:0%"></div></div>
          <div class="ll-hw-foot">
            <span class="ll-verdict" id="ll-mem-verdict" data-verdict="ok">—</span>
          </div>
        </article>
      </div>

      <section class="ll-tele-grid" id="ll-telemetry" aria-label="Живая статистика движка">
        <div class="ll-tele-tile">
          <div class="ll-tele-cap">Скорость генерации</div>
          <div class="ll-tele-val ll-mono" id="ll-tele-speed">—</div>
          <div class="ll-tele-sub ll-mono" id="ll-tele-prompt">prompt: —</div>
        </div>
        <div class="ll-tele-tile">
          <div class="ll-tele-cap">Кэш экспертов в VRAM</div>
          <div class="ll-tele-val ll-mono" id="ll-tele-hit">—</div>
          <div class="ll-tele-sub ll-mono" id="ll-tele-pcie">PCIe доля: —</div>
        </div>
        <div class="ll-tele-tile">
          <div class="ll-tele-cap">Нагрузка сейчас</div>
          <div class="ll-tele-val ll-mono" id="ll-tele-slot">—</div>
          <div class="ll-tele-sub ll-mono" id="ll-tele-reqs">запросов за сеанс: 0</div>
        </div>
        <div class="ll-tele-tile">
          <div class="ll-tele-cap">Сеанс и адрес</div>
          <div class="ll-tele-val ll-mono" id="ll-tele-uptime">—</div>
          <div class="ll-tele-sub ll-mono" id="ll-tele-addr">127.0.0.1:20333</div>
        </div>
      </section>

      <section class="ll-card ll-models-card" aria-labelledby="ll-models-heading">
        <div class="ll-section-head">
          <div>
            <h2 id="ll-models-heading">Модели в пикере (/model)</h2>
            <p class="ll-muted" style="margin:4px 0 0;font-size:12px">
              Включи тумблер «В API Gateway» - модель появится в общем каталоге <code class="ll-mono">/models</code> для Claude Code, OpenCode и Hermes.
            </p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="ll-btn ll-btn-small" data-ll="open-gateway">Открыть API Gateway</button>
          </div>
        </div>
        <div id="loc-models-list" class="ll-model-list"></div>
      </section>

      <section class="ll-card" aria-labelledby="ll-quick-heading">
        <div class="ll-section-head">
          <div>
            <h2 id="ll-quick-heading">Быстрые настройки профиля</h2>
            <p class="ll-muted" style="margin:4px 0 0;font-size:12px" id="ll-preset-hint">
              Минимум для старта; тонкие параметры памяти и пути лежат ниже под спойлером.
            </p>
          </div>
          <span class="ll-muted ll-mono" id="ll-save-hint" style="font-size:11.5px"></span>
        </div>

        <form id="ll-quick-form" class="ll-quick-grid" autocomplete="off">
          <label class="ll-field">
            <span>Профиль модели</span>
            <select class="ll-select" id="ll-f-preset"></select>
          </label>
          <label class="ll-field">
            <span>Имя в пикере</span>
            <input class="ll-input" id="ll-f-display" type="text" maxlength="120" placeholder="Qwen4 35B Local">
          </label>
          <div class="ll-field">
            <span>Контекст</span>
            <div class="ll-ctx-pills" id="ll-ctx-pills" role="group" aria-label="Размер контекста"></div>
          </div>
          <label class="ll-field">
            <span>Порт Strata</span>
            <input class="ll-input ll-mono" id="ll-f-port" type="number" min="1025" max="65535" step="1">
          </label>
          <button type="submit" class="ll-btn ll-btn-primary" id="ll-save-btn">Сохранить</button>
        </form>
      </section>

      <div class="ll-spoilers">
        <details class="ll-spoiler" id="ll-adv-spoiler">
          <summary>
            <span>⚙ Расширенные настройки (путь к Strata, протокол, KV-кэш, флаги, доп. профили)</span>
            <span class="ll-spoiler-chev" aria-hidden="true">▶</span>
          </summary>
          <div class="ll-spoiler-body">
            <div class="ll-adv-grid">
              <label class="ll-field">
                <span>Тип движка (адаптер)</span>
                <select class="ll-select" id="ll-f-engine">
                  <option value="strata">Strata (гибрид VRAM+RAM, /unload)</option>
                  <option value="openai-compat">Внешний OpenAI / Anthropic сервер</option>
                </select>
              </label>
              <label class="ll-field">
                <span>ID модели (после <code class="ll-mono">local/</code>)</span>
                <input class="ll-input ll-mono" id="ll-f-model-id" type="text" maxlength="120" placeholder="qwen4-35b-sc117-iq3-xxs">
              </label>
              <label class="ll-field">
                <span>Протокол общения</span>
                <select class="ll-select" id="ll-f-protocol">
                  <option value="messages">Anthropic Messages (/v1/messages - родной Strata)</option>
                  <option value="chat">OpenAI Chat Completions (/v1/chat/completions)</option>
                </select>
              </label>

              <label class="ll-field ll-span-2">
                <span>Base URL локального сервера</span>
                <input class="ll-input ll-mono" id="ll-f-baseurl" type="url" placeholder="http://127.0.0.1:20333/v1">
              </label>
              <label class="ll-field">
                <span>API-ключ (необязательно)</span>
                <input class="ll-input ll-mono" id="ll-f-apikey" type="password" autocomplete="new-password" placeholder="пусто = без ключа">
              </label>

              <label class="ll-field">
                <span>KV-кэш Strata</span>
                <select class="ll-select ll-mono" id="ll-f-kv">
                  <option value="int8">int8 (по умолчанию, точнее)</option>
                  <option value="k8v4">k8v4 (-23% памяти KV)</option>
                  <option value="q4_0">q4_0 (-50% памяти KV, длинный контекст)</option>
                </select>
              </label>
              <label class="ll-field">
                <span>Бюджет ОЗУ профиля (ГБ)</span>
                <input class="ll-input ll-mono" id="ll-f-ram-budget" type="number" min="1" max="512" step="0.5">
              </label>
              <label class="ll-field">
                <span>Резерв VRAM под Windows WDDM (МБ)</span>
                <input class="ll-input ll-mono" id="ll-f-vram-reserve" type="number" min="0" max="16384" step="64">
              </label>

              <label class="ll-field">
                <span>Авто-выгрузка при простое (сек, 0 = выкл)</span>
                <input class="ll-input ll-mono" id="ll-f-idle" type="number" min="0" max="86400" step="60">
              </label>
              <label class="ll-field ll-span-2">
                <span>Путь к бинарнику Strata (пусто = автопоиск)</span>
                <input class="ll-input ll-mono" id="ll-f-exe" type="text" placeholder="автопоиск strata.exe / START-HERE.bat">
              </label>

              <label class="ll-field">
                <span>Папка моделей (--gguf-dir, необязательно)</span>
                <input class="ll-input ll-mono" id="ll-f-gguf" type="text" placeholder="например E:\StrataModels">
              </label>
              <label class="ll-field">
                <span>Конфиг strata-&lt;model&gt;.json (необязательно)</span>
                <input class="ll-input ll-mono" id="ll-f-cfg" type="text" placeholder="пусто = авто">
              </label>
              <label class="ll-field">
                <span>Имя модели на проводе (пусто = как ID)</span>
                <input class="ll-input ll-mono" id="ll-f-wire" type="text" placeholder="например strata">
              </label>

              <label class="ll-field ll-span-full">
                <span>Дополнительные флаги запуска</span>
                <input class="ll-input ll-mono" id="ll-f-extra" type="text" placeholder="например --draft-vocab cyrillic --adapt-async 1">
              </label>
            </div>

            <div class="ll-adv-actions">
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <button type="button" class="ll-btn ll-btn-small" data-ll="add-endpoint">➕ Добавить ещё профиль</button>
                <button type="button" class="ll-btn ll-btn-small ll-btn-stop" id="ll-del-endpoint" data-ll="del-endpoint" hidden>Удалить текущий профиль</button>
                <button type="button" class="ll-btn ll-btn-small" id="ll-clear-key" data-ll="clear-key" hidden>Стереть сохранённый ключ</button>
              </div>
              <button type="button" class="ll-btn ll-btn-primary" data-ll="save-form">Сохранить все настройки</button>
            </div>
          </div>
        </details>

        <details class="ll-spoiler" id="ll-logs-spoiler">
          <summary>
            <span>▤ Логи движка Strata <span class="ll-muted ll-mono" id="ll-logs-meta" style="font-weight:400;font-size:11.5px"></span></span>
            <span class="ll-spoiler-chev" aria-hidden="true">▶</span>
          </summary>
          <div class="ll-spoiler-body">
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-bottom:10px">
              <button type="button" class="ll-btn ll-btn-small" data-ll="refresh-logs">↻ Обновить лог</button>
              <button type="button" class="ll-btn ll-btn-small" data-ll="copy-logs">📋 Копировать</button>
            </div>
            <pre class="ll-log-box ll-mono" id="ll-log-box">Логов запуска пока нет.</pre>
          </div>
        </details>
      </div>
    `;

    root.addEventListener('click', onClick);
    $('ll-quick-form').addEventListener('submit', e => {
      e.preventDefault();
      saveSettings();
    });

    for (const id of [
      'll-f-display', 'll-f-port', 'll-f-engine', 'll-f-model-id', 'll-f-protocol',
      'll-f-baseurl', 'll-f-apikey', 'll-f-kv', 'll-f-ram-budget', 'll-f-vram-reserve',
      'll-f-idle', 'll-f-exe', 'll-f-gguf', 'll-f-cfg', 'll-f-wire', 'll-f-extra',
    ]) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener('input', () => {
        if (id === 'll-f-port' && S.draft) {
          const p = Number($('ll-f-port').value);
          if (Number.isInteger(p) && p >= 1024 && p <= 65535) {
            const curBase = $('ll-f-baseurl').value.trim();
            if (!curBase || isLoopbackDefaultV1(curBase)) {
              $('ll-f-baseurl').value = `http://127.0.0.1:${p}/v1`;
            }
          }
        }
        markDirty();
      });
      el.addEventListener('change', () => markDirty());
    }

    $('ll-f-preset').addEventListener('change', onPresetChange);
    S.wired = true;
  }

  function markDirty() {
    S.dirty = true;
    const hint = $('ll-save-hint');
    if (hint) hint.textContent = 'есть несохранённые изменения';
  }

  function onPresetChange() {
    const presetId = $('ll-f-preset').value;
    const presets = (S.data && S.data.presets) || [];
    const p = presets.find(x => x.id === presetId);
    if (!p || !S.draft) return;
    S.draft.presetId = p.id;
    if (p.id !== 'custom') {
      $('ll-f-display').value = p.displayName;
      $('ll-f-model-id').value = p.modelId;
      $('ll-f-ram-budget').value = String(p.ramBudgetGb);
      $('ll-f-vram-reserve').value = String(p.vramReserveMib);
      $('ll-f-kv').value = p.kvMode;
      S.draft.contextTokens = p.contextTokens;
      paintCtxPills(S.draft.contextTokens);
    }
    const hintEl = $('ll-preset-hint');
    if (hintEl && p.hint) hintEl.textContent = p.hint;
    markDirty();
  }

  function paintCtxPills(selectedTokens) {
    const box = $('ll-ctx-pills');
    if (!box) return;
    const current = Number(selectedTokens) || 65536;
    const hasExact = CTX_OPTIONS.some(o => o.tokens === current);
    const items = hasExact ? CTX_OPTIONS : [...CTX_OPTIONS, { tokens: current, label: fmtCtx(current) }];
    box.innerHTML = items.map(opt => (
      `<button type="button" class="ll-ctx-pill ll-mono" data-ll="set-ctx" data-tokens="${opt.tokens}" data-selected="${opt.tokens === current}">${esc(opt.label)}</button>`
    )).join('');
  }

  function populateFormFromActive(ep) {
    if (!ep) return;
    S.draft = { ...ep };
    S.dirty = false;
    const presets = (S.data && S.data.presets) || [];
    const presetSel = $('ll-f-preset');
    presetSel.innerHTML = presets.map(p => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
    presetSel.value = presets.some(p => p.id === ep.presetId) ? ep.presetId : 'custom';

    const matchedPreset = presets.find(p => p.id === presetSel.value);
    if (matchedPreset && matchedPreset.hint) {
      $('ll-preset-hint').textContent = matchedPreset.hint;
    }

    $('ll-f-display').value = ep.displayName || '';
    $('ll-f-port').value = String(ep.port || 20333);
    paintCtxPills(ep.contextTokens || 65536);

    $('ll-f-engine').value = ep.engine || 'strata';
    $('ll-f-model-id').value = ep.modelId || '';
    $('ll-f-protocol').value = ep.protocol || 'messages';
    $('ll-f-baseurl').value = ep.baseUrl || '';
    $('ll-f-apikey').value = '';
    $('ll-f-apikey').placeholder = ep.hasApiKey ? `сохранён (${ep.apiKeyMask}) · введи новый для замены` : 'пусто = без ключа';
    $('ll-f-kv').value = ep.kvMode || 'int8';
    $('ll-f-ram-budget').value = String(ep.ramBudgetGb ?? 18);
    $('ll-f-vram-reserve').value = String(ep.vramReserveMib ?? 1024);
    $('ll-f-idle').value = String(ep.idleUnloadSec ?? 0);
    $('ll-f-exe').value = ep.executable || '';
    const inst = S.data && S.data.installation;
    $('ll-f-exe').placeholder = inst && inst.detectedExecutable
      ? `найден: ${inst.detectedExecutable}`
      : 'Strata ещё не найдена · укажи путь или установи Strata';
    $('ll-f-gguf').value = ep.ggufDir || '';
    $('ll-f-cfg').value = ep.configPath || '';
    $('ll-f-wire').value = ep.wireModel || '';
    $('ll-f-extra').value = ep.extraArgs || '';

    $('ll-del-endpoint').hidden = !S.data || (S.data.endpoints || []).length <= 1;
    $('ll-clear-key').hidden = !ep.hasApiKey;
    $('ll-save-hint').textContent = '';
  }

  function collectFormPayload(extra = {}) {
    const port = Number($('ll-f-port').value) || 20333;
    return {
      id: S.draft && S.draft.id ? S.draft.id : undefined,
      presetId: $('ll-f-preset').value,
      displayName: $('ll-f-display').value.trim(),
      contextTokens: (S.draft && Number(S.draft.contextTokens)) || 65536,
      port,
      engine: $('ll-f-engine').value,
      modelId: $('ll-f-model-id').value.trim(),
      protocol: $('ll-f-protocol').value,
      baseUrl: $('ll-f-baseurl').value.trim(),
      apiKey: $('ll-f-apikey').value,
      kvMode: $('ll-f-kv').value,
      ramBudgetGb: Number($('ll-f-ram-budget').value) || 18,
      vramReserveMib: Number($('ll-f-vram-reserve').value) || 0,
      idleUnloadSec: Number($('ll-f-idle').value) || 0,
      executable: $('ll-f-exe').value.trim(),
      ggufDir: $('ll-f-gguf').value.trim(),
      configPath: $('ll-f-cfg').value.trim(),
      wireModel: $('ll-f-wire').value.trim(),
      extraArgs: $('ll-f-extra').value.trim(),
      ...extra,
    };
  }

  function render() {
    const d = S.data;
    if (!d) return;
    const active = activeEndpointOf(d);
    const st = d.status || 'stopped';
    const eng = d.engine || {};
    const hw = d.hardware || {};
    const ram = hw.ram || {};
    const vram = hw.vram || {};
    const budget = hw.budget || {};
    const tele = eng.telemetry || {};

    // Бейдж в сайдбаре
    const navBadge = $('nav-count-local');
    if (navBadge) {
      navBadge.textContent = st === 'running' ? 'ON' : st === 'paused' ? 'PAUSE' : 'OFF';
    }

    // 1. Hero
    $('ll-hero').dataset.state = st;
    const pill = $('ll-status-pill');
    pill.dataset.state = st;
    const statusLabels = {
      running: `Работает · :${eng.port || (active && active.port) || 20333}`,
      paused: 'На паузе (память свободна)',
      starting: 'Запускается…',
      unloaded: `Сервер жив · модель выгружена`,
      stopped: 'Остановлен',
    };
    $('ll-status-text').textContent = statusLabels[st] || 'Остановлен';
    $('ll-pause-banner').hidden = st !== 'paused';

    const inst = d.installation || {};
    const subEl = $('ll-hero-sub');
    if (st === 'running') {
      subEl.innerHTML = `Движок <strong>${esc(eng.label || 'Strata')}</strong> отвечает на <code class="ll-mono">${esc(eng.baseUrl || '')}</code> (шлюз хаба <code class="ll-mono">:${d.proxy?.port || 20332}</code>). Рестарт хаба модель не сбрасывает.`;
    } else if (st === 'paused') {
      subEl.innerHTML = `Модель выгружена из памяти. Харнесы получают честный <code class="ll-mono">503 Локальная LLM на паузе</code>.`;
    } else if (!inst.strataInstalled && !(active && active.executable) && (active && active.engine === 'strata')) {
      subEl.innerHTML = `Strata пока не установлена на этой машине (шлюз и вкладка уже готовы). Установи Strata или укажи путь к бинарнику в «Расширенных настройках».`;
    } else {
      subEl.innerHTML = `Холодный старт выключен намеренно - запускай кнопкой справа, когда нужна локальная модель. Остановка всего стека из <code class="ll-mono">HUB.bat</code> погасит движок штатно.`;
    }

    const dis = S.busy || !d.canWrite ? 'disabled' : '';
    const controls = $('ll-hero-controls');
    if (st === 'running') {
      controls.innerHTML = `
        <button type="button" class="ll-btn ll-btn-hero ll-btn-pause" data-ll="pause" ${dis} title="Выгрузить модель из VRAM/RAM (POST /unload) и отбивать запросы 503">⏸ Пауза (освободить память)</button>
        <button type="button" class="ll-btn ll-btn-stop" data-ll="stop" ${dis} title="Полностью остановить процесс Strata">⏹ Остановить</button>
        <button type="button" class="ll-btn" data-ll="refresh" ${S.loading ? 'disabled' : ''} title="Обновить показатели">↻</button>`;
    } else if (st === 'paused' || st === 'unloaded') {
      controls.innerHTML = `
        <button type="button" class="ll-btn ll-btn-hero ll-btn-go" data-ll="resume" ${dis} title="Загрузить модель обратно в память и снять блок 503">▶ Вернуть модель</button>
        ${eng.reachable || eng.managedPid ? `<button type="button" class="ll-btn ll-btn-stop" data-ll="stop" ${dis}>⏹ Остановить</button>` : ''}
        <button type="button" class="ll-btn" data-ll="refresh" ${S.loading ? 'disabled' : ''}>↻</button>`;
    } else {
      controls.innerHTML = `
        <button type="button" class="ll-btn ll-btn-hero ll-btn-go" data-ll="start" ${dis}>▶ Запустить Strata</button>
        ${st === 'starting' ? `<button type="button" class="ll-btn ll-btn-stop" data-ll="stop" ${dis}>⏹ Отменить</button>` : ''}
        <button type="button" class="ll-btn" data-ll="refresh" ${S.loading ? 'disabled' : ''}>↻</button>`;
    }

    // 2. VRAM + RAM
    $('ll-vram-name').textContent = vram.available ? vram.name : 'nvidia-smi недоступен';
    $('ll-vram-free').innerHTML = vram.available
      ? `${vram.freeGb} ГБ<small>свободно из ${vram.totalGb} ГБ</small>`
      : `—<small>нет данных GPU</small>`;
    $('ll-vram-used').textContent = vram.available ? `занято ${vram.usedGb} ГБ (${vram.usedPct}%)` : '';
    const vramBar = $('ll-vram-bar');
    vramBar.style.width = `${vram.available ? vram.usedPct : 0}%`;
    vramBar.dataset.tone = budget.vramLowGuard ? 'warn' : 'ok';
    $('ll-vram-guard').textContent = !vram.available
      ? 'Видеокарта не опрошена'
      : budget.vramLowGuard
        ? `⚠ Свободно ${vram.freeMib} МБ (< 1 ГБ - риск просадки WDDM)`
        : `✓ Запас WDDM в норме (${vram.freeMib} МБ свободно)`;
    $('ll-vram-reserve').textContent = `резерв: ${budget.vramReserveMib ?? 1024} МБ`;

    $('ll-ram-budget').textContent = `нужно профилю: ~${budget.ramBudgetGb ?? 18} ГБ`;
    $('ll-ram-free').innerHTML = `${ram.freeGb ?? '—'} ГБ<small>свободно из ${ram.totalGb ?? '—'} ГБ</small>`;
    $('ll-ram-used').textContent = ram.totalGb ? `занято ${ram.usedGb} ГБ (${ram.usedPct}%)` : '';
    const ramBar = $('ll-ram-bar');
    ramBar.style.width = `${ram.usedPct || 0}%`;
    ramBar.dataset.tone = budget.verdict === 'bad' ? 'bad' : budget.verdict === 'warn' ? 'warn' : 'ok';

    const verdictEl = $('ll-mem-verdict');
    verdictEl.dataset.verdict = budget.verdict || 'ok';
    const vIcon = budget.verdict === 'bad' ? '✕' : budget.verdict === 'warn' ? '⚠' : '✓';
    verdictEl.textContent = `${vIcon} ${budget.verdictLabel || ''}`;

    // 3. Телеметрия
    $('ll-tele-speed').textContent = tele.outputTokPerSec != null ? `${tele.outputTokPerSec} tok/s` : (st === 'running' ? 'ждёт запрос' : '—');
    $('ll-tele-prompt').textContent = tele.promptTokPerSec != null ? `prompt: ${tele.promptTokPerSec} tok/s` : 'prompt: —';
    $('ll-tele-hit').textContent = tele.vramHitRatePct != null ? `${tele.vramHitRatePct}%` : '—';
    $('ll-tele-pcie').textContent = tele.pcieSharePct != null ? `PCIe эксперты: ${tele.pcieSharePct}%` : 'кэш горячих экспертов';
    $('ll-tele-slot').textContent = st !== 'running'
      ? (st === 'paused' ? 'На паузе' : 'Выключена')
      : tele.busySlots > 0
        ? `Генерирует (${tele.busySlots})${tele.activeContextTokens ? ' · ' + fmtCtx(tele.activeContextTokens) : ''}`
        : 'Свободна';
    $('ll-tele-reqs').textContent = `запросов за сеанс: ${tele.requestsTotal || 0}`;
    $('ll-tele-uptime').textContent = eng.uptimeSec != null ? fmtUptime(eng.uptimeSec) : (st === 'running' ? 'внешний запуск' : '—');
    $('ll-tele-addr').textContent = `${stripHttpScheme(eng.baseUrl) || ('127.0.0.1:' + (eng.port || 20333))}${eng.pid ? ' · PID ' + eng.pid : ''}`;

    // 4. Список моделей с кнопкой «▶ Тест» и тумблером «В API Gateway»
    renderModelsList(d);

    // 5. Форма (не затираем ручной ввод при фоновом автообновлении)
    if (!S.dirty && (!S.draft || (active && S.draft.id !== active.id))) {
      populateFormFromActive(active);
    } else if (!S.dirty && active) {
      populateFormFromActive(active);
    }

    // 6. Логи
    const lines = Array.isArray(d.logs) ? d.logs : [];
    $('ll-logs-meta').textContent = lines.length ? `(${lines.length} стр.)` : '(пусто)';
    $('ll-log-box').textContent = lines.length ? lines.join(LF) : 'Логов запуска пока нет.';
  }

  function renderModelsList(d) {
    const box = $('loc-models-list');
    if (!box) return;
    const endpoints = d.endpoints || [];
    const sig = JSON.stringify(endpoints.map(ep => [ep.id, ep.modelId, ep.displayName, ep.contextTokens, ep.port, ep.protocol, ep.id === d.activeId]));
    if (box.dataset.sig !== sig) {
      box.dataset.sig = sig;
      box.innerHTML = endpoints.map(ep => {
        const isActive = ep.id === d.activeId;
        const canonical = `local/${ep.modelId}`;
        const cmd = `/model ${canonical}`;
        const inner = `<div class="ll-model-info" onclick="window.LOCAL_LLM&&window.LOCAL_LLM.select('${esc(ep.id)}')">
            <div class="ll-model-title">
              <strong>${esc(ep.displayName)}</strong>
              <span class="ll-badge ll-badge-accent ll-mono">${esc(fmtCtx(ep.contextTokens))} ctx</span>
              <span class="ll-badge ll-mono">:${ep.port} · ${esc(ep.protocol === 'chat' ? 'OpenAI' : 'Anthropic')}</span>
              ${endpoints.length > 1 && isActive ? '<span class="ll-badge" style="color:var(--color-emerald)">активный профиль</span>' : ''}
            </div>
            <div class="ll-model-meta">
              <code class="ll-mono">${esc(canonical)}</code>
              <button type="button" class="ll-copy-pill ll-mono" data-ll="copy" data-copy="${esc(canonical)}" onclick="event.stopPropagation();window.LOCAL_LLM&&window.LOCAL_LLM.copy('${esc(canonical)}')" title="Скопировать ID модели">📋 ID</button>
              <button type="button" class="ll-copy-pill ll-mono" data-ll="copy" data-copy="${esc(cmd)}" onclick="event.stopPropagation();window.LOCAL_LLM&&window.LOCAL_LLM.copy('${esc(cmd)}')" title="Скопировать команду для Claude Code">📋 /model</button>
            </div>
          </div>`;
        const wrapped = typeof window.modelPublicationChip === 'function'
          ? window.modelPublicationChip('local', ep.modelId, inner)
          : inner;
        return `<div class="ll-model-item" data-active="${isActive}" data-local-model="${esc(canonical)}">${wrapped}</div>`;
      }).join('');
    }
    syncGlobalModelTestPool(d);
    const mtControls = $('mt-controls-loc');
    if (mtControls) mtControls.style.display = endpoints.length > 1 ? '' : 'none';
    window.MODEL_PUBLICATION?.enhance?.();
  }

  async function load({ quiet = false, force = false } = {}) {
    if (S.loading) return;
    S.loading = true;
    try {
      shell();
      S.data = await api(force ? 'state?force=1' : 'state');
      if (!quiet) setError('');
      render();
    } catch (e) {
      if (!quiet) setError(e.message);
    } finally {
      S.loading = false;
    }
  }

  async function runAction(sub, payload, okToast) {
    if (S.busy) return;
    S.busy = true;
    render();
    try {
      const next = await api(sub, payload || {});
      S.data = next;
      setError('');
      if (okToast) toast(okToast, 'success');
      render();
    } catch (e) {
      setError(e.message);
      toast(e.message, 'error');
    } finally {
      S.busy = false;
      render();
    }
  }

  async function saveSettings(extra = {}) {
    if (S.busy) return;
    S.busy = true;
    try {
      const payload = collectFormPayload(extra);
      const next = await api('endpoint', payload);
      S.data = next;
      S.dirty = false;
      populateFormFromActive(activeEndpointOf(next));
      setError('');
      toast('✓ Настройки локальной LLM сохранены', 'success');
      render();
    } catch (e) {
      setError(e.message);
      toast(e.message, 'error');
    } finally {
      S.busy = false;
    }
  }

  async function addNewEndpoint() {
    if (S.busy) return;
    S.busy = true;
    try {
      const count = ((S.data && S.data.endpoints) || []).length + 1;
      const next = await api('endpoint', {
        id: `ep_local_${Date.now().toString(36)}`,
        presetId: 'custom',
        displayName: `Local LLM #${count}`,
        modelId: `local-model-${count}`,
        port: 20333 + count - 1,
        makeActive: true,
      });
      S.data = next;
      S.dirty = false;
      populateFormFromActive(activeEndpointOf(next));
      toast('✓ Добавлен новый профиль', 'success');
      render();
    } catch (e) {
      setError(e.message);
      toast(e.message, 'error');
    } finally {
      S.busy = false;
    }
  }

  async function deleteCurrentEndpoint() {
    const active = activeEndpointOf(S.data);
    if (!active || S.busy) return;
    if (!confirm(`Удалить профиль «${active.displayName}»?`)) return;
    await runAction('endpoint/del', { id: active.id }, 'Профиль удалён');
    S.dirty = false;
    populateFormFromActive(activeEndpointOf(S.data));
  }

  async function select(id) {
    if (!id || (S.data && S.data.activeId === id) || S.busy) return;
    if (S.dirty && !confirm('Есть несохранённые изменения формы. Переключить профиль без сохранения?')) return;
    S.dirty = false;
    await runAction('select', { id });
    populateFormFromActive(activeEndpointOf(S.data));
  }

  async function copy(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(`📋 ${text}`, 'success');
    } catch {
      setError(`Скопируй вручную: ${text}`);
    }
  }

  async function onClick(e) {
    const btn = e.target.closest('[data-ll]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.ll;
    if (act === 'clear-error') return setError('');
    if (act === 'refresh') return load({ force: true });
    if (act === 'start') return runAction('start', {}, '▶ Движок Strata запускается');
    if (act === 'pause') return runAction('pause', {}, '⏸ Локальная LLM поставлена на паузу (память освобождена)');
    if (act === 'resume') return runAction('resume', {}, '▶ Модель возвращена в работу');
    if (act === 'stop') return runAction('stop', {}, '⏹ Локальный сервер остановлен');
    if (act === 'save-form') return saveSettings();
    if (act === 'add-endpoint') return addNewEndpoint();
    if (act === 'del-endpoint') return deleteCurrentEndpoint();
    if (act === 'clear-key') return saveSettings({ clearApiKey: true });
    if (act === 'set-ctx') {
      const tok = Number(btn.dataset.tokens);
      if (tok && S.draft) {
        S.draft.contextTokens = tok;
        paintCtxPills(tok);
        markDirty();
      }
      return;
    }
    if (act === 'open-gateway') {
      if (typeof window.showTab === 'function') window.showTab('api-gateway');
      return;
    }
    if (act === 'refresh-logs') {
      try {
        const r = await api('logs');
        const lines = r.lines || [];
        $('ll-logs-meta').textContent = lines.length ? `(${lines.length} стр.)` : '(пусто)';
        $('ll-log-box').textContent = lines.length ? lines.join(LF) : 'Логов запуска пока нет.';
      } catch (err) { setError(err.message); }
      return;
    }
    if (act === 'copy-logs') {
      return copy($('ll-log-box')?.textContent || '');
    }
  }

  window.LOCAL_LLM = {
    load: opts => load(opts),
    refresh: () => load({ quiet: true }),
    select,
    copy,
  };
})();
