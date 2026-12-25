'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_WINDOW_MS = 30 * 60_000;
const DEFAULT_LIVE_MS = 45_000;
const TAIL_READ_MAX_BYTES = 1024 * 1024;
const TOKPS_CAP = 500;

const PROVIDERS = {
  a6api:          { label: 'a6api',          kind: 'a6api', minBal: 2 },
  agentrouter:    { label: 'AgentRouter',    file: 'agentrouter-sessions.json',    sym: '$',  minBal: 2 },
  gorouter:       { label: 'GoRouter',       file: 'gorouter-sessions.json',       sym: '$',  minBal: 2 },
  justwoker:      { label: 'JustWoker',      file: 'justwoker-sessions.json',      sym: '$',  minBal: 2 },
  seekai:         { label: 'SeekAi',         file: 'seekai-sessions.json',         sym: '$',  minBal: 2 },
  truesota:       { label: 'TrueSOTA',       file: 'truesota-sessions.json',       sym: '$',  minBal: 2 },
  kktoken:        { label: 'KKtoken',        file: 'kktoken-sessions.json',        sym: '$',  minBal: 2 },
  nous:           { label: 'Nous',           file: 'nous-sessions.json',           sym: '$',  minBal: 0.01 },
  inferway:       { label: 'Inferway',       file: 'inferway-sessions.json',       sym: '$',  minBal: 2, quotaTokens: true },
  malibu:         { label: 'Malibu',         file: 'malibu-sessions.json',         sym: '$',  minBal: 2, quotaTokens: true },
  talos:          { label: 'TalosAPI',       file: 'talos-sessions.json',          sym: '$',  minBal: 2 },
  uncensoredlabs: { label: 'UncensoredLabs', file: 'uncensoredlabs-sessions.json', sym: '$',  minBal: 0.01 },
  xingchi:        { label: 'Xingchi',        file: 'xingchi-sessions.json',        sym: '$',  minBal: 2 },
  freegg:         { label: 'FreeGG',         file: 'freegg-sessions.json',         sym: '$',  minBal: 2 },
  apinex:         { label: 'APINEX',         file: 'apinex-sessions.json',         sym: '$',  minBal: 2 },
  kvotum:         { label: 'KVOTUM',         file: 'kvotum-sessions.json',         sym: '$',  minBal: 2 },
  threerouter:    { label: 'ThreeRouter',    file: 'threerouter-sessions.json',    sym: '$',  minBal: 2 },
  premier:        { label: 'Premier',        file: 'premier-sessions.json',        kind: 'premier' },
  vani:           { label: 'Vani',           file: 'vani-sessions.json',           kind: 'vani' },
  dacall:         { label: 'dacall.AI',      file: 'dacall-sessions.json',         sym: '$',  minBal: 2 },
  cleanapis:      { label: 'Clean APIs',     file: 'cleanapis-sessions.json',      sym: '$',  minBal: 2 },
  artbloom:       { label: 'Artbloom',       file: 'artbloom-sessions.json',       sym: '$',  minBal: 2 },
  fxqidian:       { label: 'Fxqidian',       file: 'fxqidian-sessions.json',       sym: '$',  minBal: 2 },
  lsapi:          { label: 'Lingshu',        file: 'lsapi-sessions.json',          sym: '$',  minBal: 2 },
  budsin:         { label: 'BudsAI',         file: 'budsin-sessions.json',         sym: '$',  minBal: 2 },
  nova:           { label: 'Nova',           file: 'nova-sessions.json',           sym: '$',  minBal: 2 },
  odyssey:        { label: 'Odyssey',        file: 'odyssey-sessions.json',        sym: '$',  minBal: 2 },
  bai:            { label: 'B.AI',           file: 'bai-sessions.json',            sym: '$',  minBal: 2 },
  getunikey:      { label: 'UniKey',         file: 'getunikey-sessions.json',      sym: '$',  minBal: 2 },
  aipm:           { label: 'AIPM',           file: 'aipm-sessions.json',           sym: '$',  minBal: 0.10 },
  hcnsec:         { label: 'HCNsec',         file: 'hcnsec-sessions.json',         sym: '$',  minBal: 2 },
  aikeysapi:      { label: 'AIKeysAPI',      file: 'aikeysapi-sessions.json',      sym: '$',  minBal: 2 },
  rumeng:         { label: '如梦AI',          file: 'rumeng-sessions.json',         sym: '$',  minBal: 2 },
  tabi:           { label: 'Tabi Token',     file: 'tabi-sessions.json',           sym: '$',  minBal: 2 },
  xpeach:         { label: 'XPeach',         file: 'xpeach-sessions.json',         sym: '🍑', minBal: 2 },
  gazai:          { label: 'GAZAI' },
  apihelper:      { label: 'FreeModel' },
  freemodel:      { label: 'FreeModel' },
  freemodel_rotator: { label: 'FreeModel' },
  fm_openai:      { label: 'FreeModel GPT' },
  omniroute:      { label: 'OmniRoute',      file: 'omniroute-sessions.json' },
  notion:         { label: 'Notion (cheap)' },
  vyce_openai:    { label: 'VyceAI' },
  aerolink:       { label: 'Aerolink',       file: 'al-sessions.json' },
  cun:            { label: 'Cun',            file: 'cun-sessions.json' },
  evomap:         { label: 'Evomap',         file: 'evomap-sessions.json' },
  ourtoken:       { label: 'Ourtoken',       file: 'ourtoken-sessions.json' },
  conduit:        { label: 'Conduit' },
  gemini:         { label: 'Gemini' },
  local:          { label: 'Локальные LLM', kind: 'local' },
  custom:         { label: 'Custom' },
  official:       { label: 'Официальный Claude' },
};

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch {
    return null;
  }
}

function fmtTokCompact(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return 'н/д';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return String(Math.round(v));
}

function isLowMoney(value, minBal) {
  const floor = typeof minBal === 'number' && minBal > 0 ? minBal : 2;
  return value < floor * 5;
}

// Где лежит файл пула. Порядок важен: `~/.secrets` — основной дом для ключей
// (так их пишут premier-api, newapi-*), `routing/` — историческое место, а папка
// провайдера нужна тем, кто держит пул рядом со своими скриптами.
// Сколько в пуле аккаунтов, годных к работе (та же проверка, что в resolveBalance).
function liveCount(sessions, usable) {
  return (sessions || []).filter(s => usable(s)).length;
}

function readPool(file, { routingDir, secretDir }) {
  const roots = [
    secretDir,
    routingDir,
    path.join(routingDir, '..', file.split('-')[0]),
  ];
  for (const root of roots) {
    if (!root) continue;
    const data = readJsonSafe(path.join(root, file));
    if (Array.isArray(data) && data.length) return data;
  }
  return null;
}

// Баланс — ДВЕ цифры на шлюз. `pool` — сумма по всем годным аккаунтам пула, `account` —
// на том, который сейчас в работе. Владелец видит пул по умолчанию (одна цифра, как раньше),
// а клик по ней раскрывает текущий аккаунт; поэтому обе считаются всегда и отдаются в данных.
// Правды про «активный» ключ, кроме флага `active` в файле пула, нет: файл пишет бэкенд.
function resolveBalance(bk, { routingDir, secretDir }) {
  const meta = PROVIDERS[bk] || { label: bk };
  const unknown = {
    label: meta.label || bk,
    balance: 'н/д', unit: null, tone: 'unknown',
    pool: null, account: null, accounts: 0,
  };

  if (meta.kind === 'local') {
    return {
      label: meta.label,
      balance: '∞', unit: 'локально', tone: null,
      pool: '∞', account: '∞', accounts: 1,
    };
  }

  if (meta.kind === 'a6api') {
    const j = readJsonSafe(path.join(secretDir, 'a6api-balance.json'));
    const bal = j && Number(j.balanceUsd);
    if (!j || j.balanceUsd == null || !Number.isFinite(bal)) return unknown;
    const shown = `$${bal.toFixed(2)}`;
    // У a6api один ключ: пул и аккаунт — одна и та же цифра, раздваивать нечего.
    return {
      label: meta.label,
      balance: shown,
      unit: null,
      tone: isLowMoney(bal, meta.minBal) ? 'low' : null,
      pool: shown, account: shown, accounts: 1,
    };
  }

  if (!meta.file) return unknown;
  // Файл пула лежит НЕ в routing/: у части провайдеров это `~/.secrets`, у других —
  // своя папка провайдера. Перебираем известные корни, первый существующий побеждает.
  const sessions = readPool(meta.file, { routingDir, secretDir });
  if (!Array.isArray(sessions) || !sessions.length) return unknown;

  // Годный аккаунт: не помечен мёртвым и не без ключа. Ключ бывает не у всех:
  // Premier и подобные входят куками (`premierUserId`/`cookies`) и `api_key` не имеют —
  // требовать его значило бы объявить живой пул Premier пустым (отсюда и было «н/д»).
  const usable = s => {
    if (!s || s.status === 'dead' || s.status === 'no_key') return false;
    if (typeof s.api_key === 'string' && s.api_key.length > 8 && !/^sk-\.\.\.$/.test(s.api_key)) return true;
    // Куки-пул: живой, если есть кто-то в сессии.
    return Boolean(s.premierUserId || s.cookies || s.userId || s.email);
  };
  const act = sessions.find(s => s && s.active);

  // ── квота токенов (Malibu, Inferway): «деньги» — дневной остаток лимита ──
  const q = act && act.quota;
  if (q && q.unit === 'tokens' && Number.isFinite(Number(q.remaining))) {
    const rem = Number(q.remaining);
    const lim = Number(q.limit);
    const low = Number.isFinite(lim) && lim > 0 ? (rem / lim) <= 0.15 : rem <= 0;
    let poolRem = 0, n = 0;
    for (const s of sessions) {
      const r = s && usable(s) && s.quota && s.quota.unit === 'tokens' ? Number(s.quota.remaining) : NaN;
      if (Number.isFinite(r)) { poolRem += r; n++; }
    }
    const acc = fmtTokCompact(rem);
    return {
      label: meta.label,
      balance: n > 1 ? fmtTokCompact(poolRem) : acc,
      unit: 'ток',
      tone: low ? 'low' : null,
      pool: fmtTokCompact(poolRem), account: acc, accounts: n || 1,
    };
  }

  // ── Premier: квота в процентах, денег на аккаунте нет ──
  // Проценты складывать нельзя: у каждого аккаунта своя шкала дня, и «100% + 100%» не 200%.
  // Поэтому пул = СРЕДНИЙ остаток по живым аккаунтам в процентах, а не их число: именно
  // это отвечает на вопрос «сколько ещё влезет». Число аккаунтов уезжает в подпись.
  if (meta.kind === 'premier') {
    if (!q || act.quotaError) return unknown;
    if (q.unlimited) {
      return { label: meta.label, balance: '∞', unit: 'квота', tone: null,
        pool: '∞', account: '∞', accounts: liveCount(sessions, usable) };
    }
    const liveList = sessions.filter(s => usable(s) && s.quota && !s.quotaError);
    const pctOf = s => {
      const ss = s.quota || {};
      if (Number.isFinite(Number(ss.remainingPct))) return Number(ss.remainingPct);
      if (ss.unit === 'messages' && Number.isFinite(Number(ss.remaining)) && Number(ss.limit) > 0) {
        return Number(ss.remaining) / Number(ss.limit) * 100;
      }
      return null;
    };
    const pcts = liveList.map(pctOf).filter(v => v !== null);
    const accPct = pctOf(act);
    const poolPct = pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null;
    const shown = poolPct === null ? 'н/д' : `${poolPct}%`;
    const acc = accPct === null ? 'н/д' : `${Math.round(accPct)}%`;
    return {
      label: meta.label,
      balance: shown,
      unit: pcts.length > 1 ? `квота · ${pcts.length} акк` : 'квота',
      tone: (accPct !== null && accPct <= 15) ? 'low' : null,
      pool: shown, account: acc, accounts: pcts.length,
    };
  }

  if (meta.kind === 'vani') {
    if (q && Number.isFinite(Number(q.wpct))) {
      const pct = Math.round(Number(q.wpct));
      return { label: meta.label, balance: `${pct}%`, unit: 'нед', tone: pct <= 15 ? 'low' : null, pool: `${pct}%`, account: `${pct}%`, accounts: 1 };
    }
    return unknown;
  }

  // ── Денежные шлюзы: пул = сумма годныхаккаунтов, аккаунт = текущий ──
  const sym = meta.sym || '$';
  if (!act) return unknown;
  let sum = 0, n = 0;
  for (const s of sessions) {
    if (!usable(s)) continue;
    const b = Number(s.balance);
    if (Number.isFinite(b) && b >= 0) { sum += b; n++; }
  }
  const accBal = typeof act.balance === 'number' && Number.isFinite(act.balance) ? act.balance : null;
  if (accBal === null && !n) return unknown;
  const acc = accBal === null ? 'н/д' : `${sym}${accBal.toFixed(2)}`;
  const pool = n ? `${sym}${sum.toFixed(2)}` : acc;
  return {
    label: meta.label,
    balance: pool,
    unit: null,
    tone: accBal !== null && isLowMoney(accBal, meta.minBal) ? 'low' : null,
    pool, account: acc, accounts: n,
  };
}

function readJournalTailLines(journalPath, maxBytes = TAIL_READ_MAX_BYTES) {
  let fd;
  try {
    fd = fs.openSync(journalPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.size) return [];
    const readLen = Math.min(st.size, maxBytes);
    const offset = st.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const got = fs.readSync(fd, buf, 0, readLen, offset);
    let text = buf.subarray(0, got).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text.split('\n');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function normalizeModelName(rawModel, bk) {
  let m = String(rawModel || '').trim();
  if (!m) return '';
  m = m.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  const prefix = `${bk}/`;
  if (m.toLowerCase().startsWith(prefix)) {
    m = m.slice(prefix.length).trim();
  }
  return m.toLowerCase();
}

// Скорость gemini-4-carbon на AgentRouter: вендор отдаёт ответ не-стримом, поэтому
// `ms` — это префилл промпта (сотни тысяч входных токенов) + генерация. Считаем
// префилл по замеренной скорости ~15000 ток/с и вычитаем из `ms`; остаток — время
// генерации. Если остаток < 300мс — оценка ненадёжна, падаем на обычную формулу.
const GEMINI_PREFILL_TOK_S = 15000;
const GEMINI_MIN_GEN_MS = 300;
function geminiDenomMs(entry) {
  const model = String(entry.am || entry.m || '').toLowerCase();
  if (!model.includes('gemini')) return null;
  const ms = Number(entry.ms);
  const inTok = Number(entry.in) || 0;
  const genMs = ms - (inTok / GEMINI_PREFILL_TOK_S) * 1000;
  return genMs >= GEMINI_MIN_GEN_MS ? genMs : null;
}

function measureRate(entry) {
  const ms = Number(entry.ms);
  const out = Number(entry.out);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (!Number.isFinite(out) || out < 0) return null;
  const denom = geminiDenomMs(entry) ?? ms;
  const rate = out / (denom / 1000);
  if (!Number.isFinite(rate) || rate > TOKPS_CAP) return null;
  return Math.round(rate);
}

// ── Кеш ИСПОЛЬЗОВАННЫХ МОДЕЛЕЙ ──────────────────────────────────────────────
// Хранит только id шлюза и имена его моделей. Балансы сюда не пишутся: они меняются от
// запросов и от времени, поэтому при выдаче из кеша пересчитываются с диска заново.
// Список моделей живёт дольше окна трафика: он и нужен, чтобы «что я вообще использую»
// не исчезало через полчаса. Неделя — компромисс между памятью и свежестью набора.
const CACHE_TTL_MS = 7 * 24 * 60 * 60_000;

function readCache(cachePath, now) {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const data = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    if (!data || !Array.isArray(data.providers) || !data.providers.length) return null;
    const at = Number(data.at);
    if (!Number.isFinite(at) || now - at > CACHE_TTL_MS) return null;
    return { at, providers: data.providers };
  } catch {
    return null;
  }
}

function writeCache(cachePath, payload) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch {
    // Кеш — удобство, а не источник правды: не смогли записать — молча живём без него.
  }
}

function readActiveFeed({
  now = Date.now(),
  journalPath = path.join(__dirname, '..', 'token-usage.jsonl'),
  routingDir = path.join(__dirname, '..'),
  secretDir = path.join(os.homedir(), '.secrets'),
  windowMs = DEFAULT_WINDOW_MS,
  liveMs = DEFAULT_LIVE_MS,
  cachePath = path.join(__dirname, '..', 'logs', 'active-feed-cache.json'),
} = {}) {
  const cutoff = now - windowMs;
  const liveCutoff = now - liveMs;
  const futureCap = now + 60_000;
  const lines = readJournalTailLines(journalPath);
  const byProvider = new Map();

  for (const line of lines) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    const t = Date.parse(rec.t);
    if (!Number.isFinite(t) || t < cutoff || t > futureCap) continue;
    const bk = String(rec.bk || '').trim().toLowerCase();
    if (!bk) continue;
    const model = normalizeModelName(rec.am || rec.m, bk);
    if (!model) continue;

    let group = byProvider.get(bk);
    if (!group) {
      group = { id: bk, lastSeen: t, models: new Map() };
      byProvider.set(bk, group);
    } else if (t > group.lastSeen) {
      group.lastSeen = t;
    }

    let mEntry = group.models.get(model);
    if (!mEntry) {
      mEntry = { name: model, lastSeen: t, liveRate: null, liveRateAt: -Infinity, sumRate: 0, samples: 0 };
      group.models.set(model, mEntry);
    } else if (t > mEntry.lastSeen) {
      mEntry.lastSeen = t;
    }

    if (t >= liveCutoff) {
      const measured = measureRate(rec);
      if (measured !== null && t >= mEntry.liveRateAt) {
        mEntry.liveRate = measured;
        mEntry.liveRateAt = t;
      }
    }
    // Средняя за окно: копим все годные замеры, а не только живой. Два разных вопроса —
    // «как быстро сейчас» (живой замер, 45 с) и «сколько эта модель обычно выдаёт» (всё
    // окно 30 мин). Мерить по одному замеру нельзя: он шумит на коротких ответах.
    const sample = measureRate(rec);
    if (sample !== null) {
      mEntry.sumRate += sample;
      mEntry.samples += 1;
    }
  }

  const providers = [...byProvider.values()]
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .map(group => {
      const balInfo = resolveBalance(group.id, { routingDir, secretDir });
      const models = [...group.models.values()]
        .sort((a, b) => b.lastSeen - a.lastSeen)
        .map(m => ({
          name: m.name,
          rate: m.lastSeen >= liveCutoff ? m.liveRate : 'idle',
          // Средняя по окну и число замеров: карточка по клику показывает «Среднее»,
          // и без samples нельзя отличить «среднее по одному замеру» от «нет данных».
          avg: m.samples ? Math.round(m.sumRate / m.samples) : null,
          samples: m.samples,
          lastSeen: m.lastSeen,
        }));
      return {
        id: group.id,
        label: balInfo.label,
        balance: balInfo.balance,
        unit: balInfo.unit,
        tone: balInfo.tone,
        // Пул и текущий аккаунт: первая цифра показывается, вторая — по клику.
        pool: balInfo.pool,
        account: balInfo.account,
        accounts: balInfo.accounts,
        lastSeen: group.lastSeen,
        models,
      };
    });

  // Кеш хранит ТОЛЬКО то, какими моделями пользовались: «нет недавних запросов» не должно
  // стирать историю использования. Балансы в кеш НЕ попадают — они меняются от запросов и
  // от времени, поэтому для кешированного списка пересчитываются заново с диска.
  const snapshot = { ok: true, windowMs, liveMs, providers };
  if (providers.length) {
    snapshot.stale = false;
    writeCache(cachePath, {
      at: now,
      providers: providers.map(p => ({
        id: p.id,
        models: p.models.map(m => ({ name: m.name, rate: m.rate, avg: m.avg, samples: m.samples })),
      })),
    });
    return snapshot;
  }

  const cached = readCache(cachePath, now);
  if (cached) {
    snapshot.providers = cached.providers.map(entry => {
      const balInfo = resolveBalance(entry.id, { routingDir, secretDir });
      return {
        id: entry.id,
        label: balInfo.label,
        balance: balInfo.balance,
        unit: balInfo.unit,
        tone: balInfo.tone,
        pool: balInfo.pool,
        account: balInfo.account,
        accounts: balInfo.accounts,
        lastSeen: cached.at,
        models: entry.models,
      };
    });
    snapshot.stale = true;
    snapshot.cachedAt = cached.at;
    snapshot.ageMs = now - cached.at;
  }
  return snapshot;
}

module.exports = {
  CACHE_TTL_MS,
  readCache,
  writeCache,
  PROVIDERS,
  DEFAULT_WINDOW_MS,
  DEFAULT_LIVE_MS,
  TOKPS_CAP,
  fmtTokCompact,
  measureRate,
  normalizeModelName,
  resolveBalance,
  readActiveFeed,
};
