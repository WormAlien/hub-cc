'use strict';
// Очередь подарка JarvisAI. Семантика повторяет пачку подарков AgentRouter и Xingchi:
// пачка по 6, предохранитель на двух отказах шлюза подряд, добор до конца и очередь,
// которая переживает рестарт, но сама не стартует - её поднимает кнопка ▶.
const fs = require('node:fs');
const path = require('node:path');

const MAX_EVENTS = 300;
const MAX_RUNS = 300;
const SHANGHAI = 'Asia/Shanghai';
const DEFAULT_RESET_HHMM_MSK = '00:00';
const BATCH_LIMIT_DEFAULT = 6;
const BATCH_FUSE = 2;               // столько отказов шлюза подряд - стоп
const COLLECT_MAX_BATCHES = 20;     // потолок добора: 20 пачек за один заход
const RATE_RETRY_MAX = 3;           // сколько раз повторяем 429 на том же аккаунте
const RATE_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const QUEUE_MAX_AGE_MS = 6 * 3600_000;
const ALREADY_CLAIMED = 'CHECKIN_ALREADY_CLAIMED';
const BEIJING_OFFSET_MS = 8 * 3600_000;

// Начало текущего суточного окна в Asia/Shanghai. Смещение +8 постоянное (в Пекине
// нет перехода на летнее время), поэтому считаем арифметикой UTC, а не таймзоной машины.
function jarvisCheckinWindowStartMs(hhmm, nowMs) {
  const parts = String(hhmm || DEFAULT_RESET_HHMM_MSK).split(':');
  const H = Number(parts[0]), M = Number(parts[1]);
  const at = nowMs == null ? Date.now() : nowMs;
  const local = new Date(at + BEIJING_OFFSET_MS);
  let b = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(),
    (isFinite(H) ? H : 0) - 8, isFinite(M) ? M : 0);
  if (b > at) b -= 86400_000;
  return b;
}
// Сегодняшняя дата площадки в формате YYYYMMDD: именно так её отдаёт `checkin.today`.
function jarvisBeijingToday(nowMs) {
  const at = nowMs == null ? Date.now() : nowMs;
  return new Date(at + BEIJING_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, '');
}

function createJarvisCheckinRunner(options = {}) {
  const checkin = options.checkin;
  const accounts = options.accounts || (() => []);
  const gapMs = Math.max(0, Number(options.gapMs ?? 2500));
  const limit = Math.max(1, Math.floor(Number(options.limit ?? BATCH_LIMIT_DEFAULT)));
  const rateCooldownMs = Math.max(0, Number(options.rateRetryCooldownMs ?? RATE_RETRY_COOLDOWN_MS));
  const stateFile = options.stateFile || path.join(__dirname, '..', 'runtime', 'jarvis-checkin-runner.json');
  const now = options.now || (() => new Date());
  const getConfig = options.getConfig || (() => state.config);
  const log = options.log || (() => {});
  const onEnqueue = options.onEnqueue || (() => {});
  const setTimeoutFn = options.setTimeout || setTimeout;
  let timer = null, running = false, nextStart = 0;
  const idleWaiters = [];

  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  if (!Array.isArray(state.events)) state.events = [];
  if (!Array.isArray(state.runs)) state.runs = [];
  if (!Array.isArray(state.queue)) state.queue = [];
  if (!state.config) state.config = { enabled: false, time: '09:00', timezone: SHANGHAI, resetHhmmMsk: DEFAULT_RESET_HHMM_MSK };
  if (!/^\d{1,2}:\d{2}$/.test(String(state.config.resetHhmmMsk || ''))) state.config.resetHhmmMsk = DEFAULT_RESET_HHMM_MSK;
  let sequence = state.events.reduce((max, e) => Math.max(max, Number(e && e.seq) || 0), 0);

  // ───── Состояние пачки ──────────────────────────────────────────────────
  // Счётчики живут в памяти: очередь на диске - единственная правда о том, кто
  // ещё не отработал, а сохранённый счётчик разъехался бы с ней на первом
  // «Стоп». На диск пачка уходит только ради подъёма после рестарта.
  const batch = { total: 0, done: 0, ok: 0, failed: 0, cancelled: 0, consecFail: 0, reason: null };
  let collectAll = false;
  let collectBatches = 0;
  let restored = null;              // { jobs, interrupted, taken, settled, wasDone }
  const takenThisDay = new Set();   // кого уже брали в этом заходе
  const cooldownHandles = new Set();

  function waitCooldown(ms) {
    if (!(ms > 0)) return Promise.resolve();
    return new Promise(resolve => {
      const handle = setTimeoutFn(() => { cooldownHandles.delete(handle); resolve(); }, ms);
      if (handle && handle.unref) handle.unref();
      cooldownHandles.add(handle);
    });
  }

  function save() {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const doc = {
      ...state,
      batch: {
        total: batch.total, done: batch.done, ok: batch.ok, failed: batch.failed,
        cancelled: batch.cancelled, reason: batch.reason, at: now().toISOString(),
      },
      collectAll, batches: collectBatches,
    };
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }
  function event(kind, text, id = null) {
    const row = { seq: ++sequence, at: now().toISOString(), kind, text: String(text).slice(0, 400), id };
    state.events.push(row); state.events = state.events.slice(-MAX_EVENTS); save(); log(row); return row;
  }
  const accountFor = id => (accounts() || []).find(a => String(a.id) === String(id));
  const isEligible = account => !!account && /^sk-/.test(String(account.api_key || ''))
    && account.status !== 'dead' && account.status !== 'no_key';

  // Начало текущего суточного окна в Asia/Shanghai. Та же арифметика, что у
  // jarvisCheckinWindowStartMs: +8 от UTC, а не таймзона машины.
  function windowStartMs(hhmm, nowMs) {
    return jarvisCheckinWindowStartMs(hhmm, nowMs == null ? now().getTime() : nowMs);
  }
  function resetHhmm() {
    const config = (getConfig && getConfig()) || state.config || {};
    return /^\d{1,2}:\d{2}$/.test(String(config.resetHhmmMsk || ''))
      ? String(config.resetHhmmMsk) : DEFAULT_RESET_HHMM_MSK;
  }
  function alreadyTaken(account) {
    if (!account) return false;
    const at = account.checkinAt ? Date.parse(account.checkinAt) : 0;
    // Ручная отметка внутри окна - явное «я уже забрал вне дашборда»: даже если
    // площадка ответила `done:false` до ручного забора, второй раз не идём.
    if (account.checkinFrom === 'manual' && at && at >= windowStartMs(resetHhmm())) return true;
    // Ответ площадки главнее локальной отметки - но только когда он про текущие сутки
    // площадки (`today` в формате YYYYMMDD, пекинские). Вчерашний `done:true` не прячет
    // сегодняшний подарок.
    const status = account.checkinStatus;
    const today = jarvisBeijingToday(now().getTime());
    const fresh = !!status && (!status.today || String(status.today) === today);
    if (fresh && typeof status.done === 'boolean') return status.done === true;
    return !!at && at >= windowStartMs(resetHhmm());
  }

  function schedulePump(delay = 0) {
    // Пустая очередь при включённом доборе - это ещё не «всё»: насос должен
    // проснуться и набрать следующую пачку.
    if (timer || running || (!state.queue.length && !collectAll)) return;
    timer = setTimeoutFn(() => { timer = null; void pump(); }, delay);
    if (timer && timer.unref) timer.unref();
  }
  function notifyIdle() {
    if (!running && !state.queue.length && !collectAll) {
      for (const resolve of idleWaiters.splice(0)) resolve();
    }
  }

  // ───── Насос ────────────────────────────────────────────────────────────
  // Один прогон - один аккаунт. 429 повторяется на том же аккаунте до
  // RATE_RETRY_MAX раз с кулдауном, уже полученный сегодня - не отказ вовсе.
  async function attempt(run) {
    for (;;) {
      try {
        const result = await checkin.claim(run.id);
        finishOk(run, result);
        return;
      } catch (error) {
        if (error && error.reason === ALREADY_CLAIMED) {
          // Шлюз сам сказал «сегодня уже зачтено»: аккаунт закрыт на сутки, а
          // предохранитель такой прогон двигать не должен.
          run.state = 'done'; run.checkedIn = false; run.amount = null;
          run.finishedAt = now().toISOString(); run.status = error.status || null;
          run.failureKind = null;
          run.message = 'уже получен сегодня';
          event('already', `${run.name}: уже получен сегодня`, run.id);
          batch.done++; batch.ok++;
          return;
        }
        if (error && error.status === 429) {
          run.failureKind = 'rate_limit';
          if ((run.retryCount || 0) < RATE_RETRY_MAX) {
            run.retryCount = (run.retryCount || 0) + 1;
            run.retryAt = now().getTime() + rateCooldownMs;
            run.state = 'running'; run.finishedAt = null;
            run.message = `рейт-лимит - повтор ${run.retryCount}/${RATE_RETRY_MAX}`
              + ` через ${Math.round(rateCooldownMs / 60000)} мин`;
            save();
            event('retry', `${run.name}: рейт-лимит, повтор ${run.retryCount}/${RATE_RETRY_MAX}`, run.id);
            await waitCooldown(rateCooldownMs);
            continue;
          }
          run.retryAt = now().getTime() + rateCooldownMs;
          finishError(run, Object.assign(new Error((error && error.message) || 'HTTP 429'), { reason: 'RATE_LIMITED', failureKind: 'rate_limit' }));
          return;
        }
        finishError(run, error);
        return;
      }
    }
  }

  async function pump() {
    if (running) return;
    if (!state.queue.length) {
      // Добор до конца: пачка отработала - поднимаем следующую сама, пока
      // человек просил «всё». Останавливают стоп-кран, потолок и предохранитель.
      if (collectAll && collectBatches < COLLECT_MAX_BATCHES && batch.reason == null) {
        const next = takeReady(limit);
        if (next.jobs.length) {
          collectBatches++;
          enqueueJobs(next.jobs, 'collect');
          batch.total += next.jobs.length;
          event('batch', `добор, пачка ${collectBatches}: ${next.jobs.length} аккаунт(ов)`);
        } else {
          collectAll = false;
          event('stop', 'добор закончен - готовых подарков больше нет');
          save();
          notifyIdle();
          return;
        }
      } else {
        if (collectAll && collectBatches >= COLLECT_MAX_BATCHES) collectAll = false;
        notifyIdle();
        return;
      }
    }
    const delay = Math.max(0, nextStart - Date.now());
    if (delay > 0) return schedulePump(delay);
    const job = state.queue.shift();
    const run = state.runs.find(item => item.id === job.id && item.state === 'queued');
    if (!run) { save(); void pump(); return; }
    if (job.restored && run.message) run.message = 'пачка прервана перезапуском - прогон продолжен';
    running = true;
    run.state = 'running'; run.label = String(run.id); run.startedAt = now().toISOString();
    run.message = 'Claim выполняется'; run.retryAt = null;
    nextStart = Date.now() + gapMs; save();
    event('started', `${run.name}: запрос Claim`, run.id);
    await attempt(run);
    running = false; save();
    if (batch.reason != null && state.queue.length) {
      // Предохранитель сработал - очередь гасим целиком, как стоп-кран.
      cancelQueue(`пачка ${batch.reason}`);
      save();
    }
    notifyIdle();
    schedulePump(Math.max(0, nextStart - Date.now()));
  }

  function finishOk(run, result) {
    run.state = 'done'; run.finishedAt = now().toISOString();
    run.amount = Number(result && result.amount);
    run.status = (result && result.status) || null; run.checkedIn = true;
    run.failureKind = null; run.retryAt = null; run.retryCount = 0;
    run.message = `Claim принят${Number.isFinite(run.amount) ? ` (+${run.amount})` : ''}`;
    const account = accountFor(run.id);
    if (account) {
      account.checkinStatus = run.status;
      account.checkinCheckedAt = run.finishedAt;
    }
    batch.done++; batch.ok++; batch.consecFail = 0;
    event('claimed', `${run.name}: ${run.message}`, run.id);
  }
  function finishError(run, error) {
    run.state = 'error'; run.finishedAt = now().toISOString();
    run.reason = (error && error.reason) || null;
    run.failureKind = (error && error.failureKind) || 'checkin';
    run.message = (error && error.message) || 'Claim failed';
    batch.done++; batch.failed++; batch.consecFail++;
    event('failed', `${run.name}: ${run.message}`, run.id);
    if (batch.consecFail >= BATCH_FUSE) {
      batch.reason = `остановлена: ${batch.consecFail} отказа шлюза подряд`;
      collectAll = false;
      event('stop', `пачка ${batch.reason}`);
    }
  }

  // ───── Отбор и постановка ───────────────────────────────────────────────
  function busySet() {
    return new Set([
      ...state.queue.map(job => String(job.id)),
      ...state.runs.filter(run => run.state === 'running').map(run => String(run.id)),
    ]);
  }
  // Отбор пачки: только то, что готово и не бралось в этом заходе. Второй раз за
  // один добор не берём никого, иначе отказ вернул бы аккаунт в готовые.
  function takeReady(max) {
    const busy = busySet();
    const jobs = [], skipped = [];
    for (const account of (accounts() || [])) {
      if (jobs.length >= max) break;
      if (!isEligible(account)) continue;
      const id = String(account.id);
      if (busy.has(id)) { skipped.push({ id, reason: 'уже в очереди/выполняется' }); continue; }
      if (takenThisDay.has(id)) { skipped.push({ id, reason: 'уже брали в этом заходе' }); continue; }
      if (alreadyTaken(account)) { skipped.push({ id, reason: 'уже получен сегодня' }); continue; }
      busy.add(id);
      jobs.push(account);
    }
    return { jobs, skipped };
  }
  function enqueueJobs(accountsIn, source) {
    for (const account of accountsIn) {
      const id = String(account.id);
      const run = {
        id, label: id, name: account.name || account.email || id,
        state: 'queued', message: 'в очереди', amount: null, status: null,
        source, queuedAt: now().toISOString(), startedAt: null, finishedAt: null,
        retryAt: null, failureKind: null, checkedIn: false,
      };
      state.runs.push(run);
      state.queue.push({ id, source });
      takenThisDay.add(id);
    }
    state.runs = state.runs.slice(-MAX_RUNS);
  }

  function enqueue(ids, source = 'manual', opts = {}) {
    const collect = opts.collectAll === true;
    const selected = Array.isArray(ids) ? ids : (accounts() || []).map(a => a.id);
    // Поднятая с диска очередь не начинается заново - её продолжают.
    if (restored && state.queue.length) {
      collectAll = collect;
      if (collect) collectBatches = 0;
      restored = null;
      const n = state.queue.length;
      // Уже стоящие в очереди не считаем пропусками: они и есть продолжение.
      save();
      event('batch', `продолжаю пачку - ${n} заданий ждут${collect ? ', добор включён' : ''}`);
      schedulePump(0);
      return { queued: n, ready: n, skipped: [], skippedWhy: [], resumed: true };
    }

    const busy = busySet();
    const eligible = [];
    const skipped = [], skippedWhy = [];
    const ready = [];
    for (const id of selected) {
      const account = accountFor(id);
      if (!account) { skipped.push({ id, reason: 'аккаунт не найден' }); skippedWhy.push(`${id}: аккаунт не найден`); continue; }
      if (!isEligible(account)) { skipped.push({ id, reason: 'нет действующего ключа' }); skippedWhy.push(`${account.name || id}: нет действующего ключа`); continue; }
      // «Забрать всё» и расписание берут только тех, у кого подарок ещё лежит:
      // ручной одиночный клик оставляем как есть, чтобы он честно показал «уже получен».
      if ((collect || source === 'schedule') && alreadyTaken(account)) {
        skipped.push({ id, reason: 'уже получен сегодня' });
        skippedWhy.push(`${account.name || id}: уже получен сегодня`);
        continue;
      }
      ready.push(account);
      if (busy.has(String(id))) { skipped.push({ id, reason: 'уже в очереди/выполняется' }); skippedWhy.push(`${account.name || id}: уже в очереди`); continue; }
      eligible.push(account); busy.add(String(id));
    }

    if (collect && !state.queue.length && !running) {
      // Новый заход «забрать всё»: свои счётчики, свой предел пачки.
      batch.total = 0; batch.done = 0; batch.ok = 0; batch.failed = 0;
      batch.cancelled = 0; batch.consecFail = 0; batch.reason = null;
      collectBatches = 0; takenThisDay.clear();
    }
    const take = eligible.slice(0, collect ? limit : eligible.length);
    for (const account of eligible.slice(take.length)) {
      skipped.push({ id: account.id, reason: `сверх предела пачки (${limit})` });
      skippedWhy.push(`${account.name || account.id}: сверх предела пачки (${limit})`);
    }
    // Ручная постановка посреди добора его не гасит: человек просил «всё», и
    // стоп-краном считается только cancel(). Гасим флаг, лишь когда заход
    // закончен и новых «забрать всё» не просили.
    const keepCollect = collectAll && (running || state.queue.length > 0);
    enqueueJobs(take, source);
    batch.total += take.length;
    collectAll = collect || keepCollect;
    save();
    if (take.length) {
      event('queued', `${take.length} аккаунтов добавлено в очередь${source === 'schedule' ? ' по расписанию' : ''}`, null);
      onEnqueue({ source, ids: take.map(a => String(a.id)), queued: take.length });
    }
    // Пустая постановка при включённом доборе - не повод стоять: насос сам
    // доберёт готовых и честно закроет заход.
    schedulePump(Math.max(0, nextStart - Date.now()));
    if (!take.length && !state.queue.length && !collectAll) notifyIdle();
    return { queued: take.length, ready: ready.length, skipped, skippedWhy, resumed: false };
  }

  // ───── Подъём очереди после рестарта ────────────────────────────────────
  // Читает снимок, отбрасывает протухшее и уже забранное, ставит задания в
  // очередь в состоянии queued - но насос НЕ запускает. Решение владельца:
  // прерванная пачка ждёт кнопки ▶.
  function restore() {
    // Снимок читаем С ДИСКА, а не из памяти: подъём зовут один раз на старте,
    // и файл - единственная правда о том, что успело лечь до падения.
    let doc = state;
    try {
      if (fs.existsSync(stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (parsed && typeof parsed === 'object') doc = parsed;
      }
    } catch {}
    const rawQueue = Array.isArray(doc.queue) ? doc.queue : [];
    const at = Date.parse((doc.batch && doc.batch.at) || doc.savedAt || doc.at || '') || 0;
    // Прогон, который был в полёте в момент падения, лежит в runs со state
    // running: в очередь он не вернулся, поэтому добавляем его к снимку сам.
    const runningRuns = (Array.isArray(doc.runs) ? doc.runs : []).filter(run => run && run.state === 'running');
    const seen = new Set(rawQueue.map(job => String(job.id)));
    const jobs = rawQueue.map(job => ({ ...job, restored: true, wasRunning: false }));
    for (const run of runningRuns) {
      if (seen.has(String(run.id))) continue;
      seen.add(String(run.id));
      jobs.push({ id: String(run.id), source: run.source || 'restored', restored: true, wasRunning: true });
    }
    const wasDone = Number(doc.batch && doc.batch.done) || 0;
    if (!jobs.length) {
      state.queue = [];
      restored = null;
      return { jobs: 0, interrupted: 0, taken: 0, settled: 0, wasDone };
    }
    if (!at || now().getTime() - at > QUEUE_MAX_AGE_MS) {
      state.queue = [];
      save();
      restored = null;
      event('restore', `снимок очереди старше ${Math.round(QUEUE_MAX_AGE_MS / 3600_000)} ч - не восстанавливаю`);
      return { jobs: 0, interrupted: 0, taken: 0, settled: 0, wasDone };
    }
    let interrupted = 0, taken = 0, settled = 0;
    const kept = [];
    for (const job of jobs) {
      const account = accountFor(job.id);
      if (!account) { settled++; continue; }              // аккаунт удалён - задание мертво
      if (alreadyTaken(account)) { taken++; continue; }    // отметка внутри текущего окна
      if (job.wasRunning) interrupted++;
      job.interrupted = !!job.wasRunning;
      kept.push(job);
    }
    state.queue = kept;
    state.runs = state.runs.filter(run => run.state !== 'running' && run.state !== 'queued');
    batch.total = kept.length; batch.done = 0; batch.ok = 0; batch.failed = 0;
    batch.cancelled = 0; batch.consecFail = 0; batch.reason = null;
    kept.forEach((job, index) => {
      const account = accountFor(job.id) || {};
      state.runs.push({
        id: String(job.id), label: String(job.id), name: account.name || account.email || String(job.id),
        state: 'queued', message: job.wasRunning
          ? 'пачка прервана перезапуском - прогон стоял на середине, жми ▶ Продолжить'
          : 'пачка прервана перезапуском - ждёт ▶ Продолжить',
        amount: null, status: null, source: job.source || 'restored', queuedAt: now().toISOString(),
        startedAt: null, finishedAt: null, retryAt: null, failureKind: null, checkedIn: false,
      });
    });
    restored = { jobs: kept.length, interrupted, taken, settled, wasDone };
    save();
    event('restore', `пачка прервана перезапуском: ждут ${kept.length}`
      + (interrupted ? `, из них ${interrupted} стояли на середине` : '')
      + (taken ? `, ${taken} уже забраны пока нас не было` : '')
      + (settled ? `, ${settled} без аккаунта` : '')
      + ` · прошлый заход отработал ${wasDone}/${Number(state.batch && state.batch.total) || 0}`);
    return { ...restored };
  }

  // ───── Стоп-кран ────────────────────────────────────────────────────────
  function cancelQueue(reason) {
    for (const job of state.queue.splice(0)) {
      const run = state.runs.find(item => item.id === job.id && item.state === 'queued');
      if (run) {
        run.state = 'cancelled'; run.finishedAt = now().toISOString();
        run.message = reason ? `снято: ${reason}` : 'снято с очереди';
        batch.cancelled++;
      }
    }
  }
  function cancel() {
    collectAll = false;
    const before = state.queue.length;
    cancelQueue(null);
    save();
    if (before) event('cancelled', `снято заданий: ${before}`);
    notifyIdle();
    return { cancelled: before, killed: 0 };
  }

  // ───── Расписание ───────────────────────────────────────────────────────
  function localDateTime(date) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: SHANGHAI, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return { date: `${values.year}-${values.month}-${values.day}`, time: `${values.hour}:${values.minute}` };
  }
  function configure(config) {
    const time = String(config && config.time || '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Object.assign(new Error('время должно быть в формате ЧЧ:ММ'), { statusCode: 400 });
    if (config.timezone !== SHANGHAI) throw Object.assign(new Error('Jarvis поддерживает Asia/Shanghai'), { statusCode: 400 });
    const rawHhmm = String((config && config.resetHhmmMsk) || '').trim();
    if (rawHhmm && !/^\d{1,2}:\d{2}$/.test(rawHhmm)) throw Object.assign(new Error('граница суток должна быть в формате ЧЧ:ММ'), { statusCode: 400 });
    let reset = rawHhmm || state.config.resetHhmmMsk || DEFAULT_RESET_HHMM_MSK;
    const [H, M] = reset.split(':').map(Number);
    if (isFinite(H) && isFinite(M)) reset = `${String(H).padStart(2, '0')}:${String(M).padStart(2, '0')}`;
    state.config = { enabled: config.enabled === true, time, timezone: SHANGHAI, resetHhmmMsk: reset };
    save();
    event('config', state.config.enabled ? `расписание включено: ${time} ${SHANGHAI}, граница ${reset} Asia/Shanghai` : 'расписание выключено');
    return { ...state.config };
  }
  function scheduleTick() {
    const config = getConfig() || state.config || {};
    if (config.enabled !== true || config.timezone !== SHANGHAI) return { scheduled: false, reason: 'disabled' };
    const local = localDateTime(now());
    if (local.time !== config.time || state.scheduleLastRunDate === local.date) return { scheduled: false };
    const result = enqueue((accounts() || []).map(a => a.id), 'schedule');
    state.scheduleLastRunDate = local.date; state.scheduleLastRunAt = now().toISOString(); save();
    event('scheduled', `суточный запуск ${local.date}: ${result.queued} аккаунтов поставлено`);
    return { scheduled: true, ...result };
  }

  // ───── Снимок ───────────────────────────────────────────────────────────
  function runView(run) {
    return {
      id: run.id, label: String(run.id), name: run.name || run.id, state: run.state,
      message: run.message || '', amount: run.amount === undefined ? null : run.amount,
      status: run.status === undefined ? null : run.status, source: run.source || 'manual',
      queuedAt: run.queuedAt || null, startedAt: run.startedAt || null,
      finishedAt: run.finishedAt || null,
      retryAt: run.retryAt == null ? null : (typeof run.retryAt === 'number' ? new Date(run.retryAt).toISOString() : run.retryAt),
      failureKind: run.failureKind || null, checkedIn: run.checkedIn === true,
    };
  }
  function snapshot() {
    return {
      config: {
        enabled: state.config.enabled === true,
        time: state.config.time || '09:00',
        timezone: state.config.timezone || SHANGHAI,
        resetHhmmMsk: state.config.resetHhmmMsk || DEFAULT_RESET_HHMM_MSK,
      },
      runs: state.runs.slice(-100).map(runView),
      batch: {
        total: batch.total, done: batch.done, ok: batch.ok, failed: batch.failed,
        cancelled: batch.cancelled,
        // Активна, пока хоть один прогон стоит в очереди или выполняется.
        active: running || state.queue.length > 0
          || state.runs.some(run => run.state === 'queued' || run.state === 'running'),
        collectAll, batches: collectBatches, reason: batch.reason,
        restored: restored ? { ...restored } : null,
      },
      limit, gapSec: Math.round(gapMs / 1000),
      events: state.events.slice(-100).map(row => ({ ...row })),
      scheduleLastRun: state.scheduleLastRunAt || null,
    };
  }
  async function waitForIdle(timeoutMs = 10000) {
    if (!running && !state.queue.length && !collectAll) return;
    await Promise.race([
      new Promise(resolve => idleWaiters.push(resolve)),
      new Promise((_, reject) => setTimeoutFn(() => reject(new Error('check-in runner did not become idle')), timeoutMs)),
    ]);
  }
  function close() {
    if (timer) { clearTimeout(timer); timer = null; }
    for (const handle of cooldownHandles) { try { clearTimeout(handle); } catch {} }
    cooldownHandles.clear();
  }

  return Object.freeze({ enqueue, cancel, configure, restore, scheduleTick, snapshot, waitForIdle, close, note: event });
}
module.exports = {
  createJarvisCheckinRunner, BATCH_LIMIT_DEFAULT, BATCH_FUSE, COLLECT_MAX_BATCHES, RATE_RETRY_MAX,
  jarvisCheckinWindowStartMs, jarvisBeijingToday,
};
