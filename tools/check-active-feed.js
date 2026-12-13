'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readActiveFeed, readCache, writeCache, CACHE_TTL_MS } = require('../routing/lib/active-feed');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + String.fromCharCode(10), 'utf8');
}

function writeJournal(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join(String.fromCharCode(10)) + (records.length ? String.fromCharCode(10) : ''), 'utf8');
}

function test(name, fn) {
  fn();
  console.log(`  ok   ${name}`);
}

const NOW = Date.parse('2026-12-12T18:35:00.000Z');
const iso = offsetMs => new Date(NOW + offsetMs).toISOString();

// 1. Multi-harness aggregation, live vs idle vs unknown vs 0 tok/s, and balances
test('groups recent requests across harnesses by gateway, aggregates shared balance, and distinguishes live/idle/unknown/0 tok/s', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'active-feed-'));
  try {
    const journalPath = path.join(tmp, 'token-usage.jsonl');
    const routingDir = path.join(tmp, 'routing');
    const secretDir = path.join(tmp, 'secrets');

    writeJson(path.join(routingDir, 'agentrouter-sessions.json'), [
      { id: 'ar-1', name: 'ar-one', api_key: 'sk-ar-111111111111', active: true, status: 'live', balance: 1.50 },
      { id: 'ar-2', name: 'ar-two', api_key: 'sk-ar-222222222222', active: false, status: 'live', balance: 50.00 },
    ]);
    writeJson(path.join(routingDir, 'premier-sessions.json'), [
      {
        id: 'pm-1', name: 'pm-one', api_key: 'sk-pm-111111111111', active: true, status: 'live',
        quota: { unit: 'percent', remainingPct: 71, checkedAt: iso(-30_000) },
      },
    ]);
    writeJson(path.join(routingDir, 'malibu-sessions.json'), [
      {
        id: 'mb-1', name: 'mb-one', api_key: 'sk-mb-111111111111', active: true, status: 'live', balance: 0,
        quota: { unit: 'tokens', remaining: 867_841, limit: 1_000_000, checkedAt: iso(-60_000) },
      },
    ]);
    writeJson(path.join(routingDir, 'xpeach-sessions.json'), [
      { id: 'xp-1', name: 'xp-dead', api_key: 'sk-xp-111111111111', active: true, status: 'dead', balance: 10 },
    ]);
    writeJson(path.join(secretDir, 'a6api-balance.json'), {
      balanceUsd: 24.8, spentUsd: 5.2, checkedAt: iso(-120_000),
    });

    writeJournal(journalPath, [
      // Expired (>30m ago): must be excluded
      { t: iso(-45 * 60_000), bk: 'gorouter', m: 'gpt-old', h: 'claude-code', st: 1, ms: 2000, out: 120 },
      // AgentRouter used from two harnesses (claude-code + hermes-agent) -> 1 gateway group, 2 models
      { t: iso(-12_000), bk: 'agentrouter', m: 'agentrouter/gpt-6.2-sol[1m]', h: 'claude-code', st: 1, ms: 2000, out: 136 }, // 68 tok/s, active (<45s)
      { t: iso(-8_000), bk: 'agentrouter', m: 'gemini-4-carbon', h: 'hermes-agent', st: 1, ms: 4000, out: 136 }, // 34 tok/s, active (<45s)
      // a6api used 4 minutes ago -> idle ('idle'), not 0
      { t: iso(-4 * 60_000), bk: 'a6api', m: 'a6api/gpt-6-sol', h: 'opencode', st: 1, ms: 3000, out: 180 },
      // Premier active with percentage quota
      { t: iso(-15_000), bk: 'premier', m: 'claude-opus-4-8', h: 'claude-code', st: 1, ms: 3000, out: 93 }, // 31 tok/s
      // Malibu non-stream response with ms=0 -> unknown measurement (null)
      { t: iso(-10_000), bk: 'malibu', m: 'gpt-5.4', h: 'hermes-agent', st: 0, ms: 0, out: 180 },
      // XPeach stream stalled with 0 output tokens over positive duration -> real 0 tok/s
      { t: iso(-5_000), bk: 'xpeach', m: 'claude-haiku-4-5-20251001', h: 'claude-code', st: 1, ms: 4200, out: 0 },
    ]);

    const feed = readActiveFeed({
      now: NOW,
      journalPath,
      routingDir,
      secretDir,
      windowMs: 30 * 60_000,
      liveMs: 45_000,
      cachePath: path.join(tmp, 'cache.json'),
    });

    assert.equal(feed.ok, true);
    assert.deepEqual(feed.providers.map(p => p.id), ['xpeach', 'agentrouter', 'malibu', 'premier', 'a6api']);

    const ar = feed.providers.find(p => p.id === 'agentrouter');
    assert.equal(ar.label, 'AgentRouter');
    // По умолчанию показывается ПУЛ (1.50 + 50.00), текущий аккаунт — по клику.
    assert.equal(ar.balance, '$51.50');
    assert.equal(ar.pool, '$51.50');
    assert.equal(ar.account, '$1.50');
    assert.equal(ar.accounts, 2);
    // Тон по текущему аккаунту: именно с него списывают, пул — резерв.
    assert.equal(ar.tone, 'low');
    assert.deepEqual(ar.models.map(m => [m.name, m.rate]), [
      ['gemini-4-carbon', 34],
      ['gpt-6.2-sol', 68],
    ]);
    // avg — среднее по окну, samples — сколько замеров легло в него
    assert.deepEqual(ar.models.map(m => [m.name, m.avg, m.samples]), [
      ['gemini-4-carbon', 34, 1],
      ['gpt-6.2-sol', 68, 1],
    ]);

    const a6 = feed.providers.find(p => p.id === 'a6api');
    assert.equal(a6.balance, '$24.80');
    assert.equal(a6.pool, '$24.80');
    assert.equal(a6.account, '$24.80');
    assert.equal(a6.tone, null);
    assert.deepEqual(a6.models.map(m => [m.name, m.rate]), [
      ['gpt-6-sol', 'idle'],
    ]);

    const pm = feed.providers.find(p => p.id === 'premier');
    // Пул Premier — СРЕДНИЙ процент по живым аккаунтам, а не их число: проценты складывать
    // нельзя (у каждого своя шкала дня), а число аккаунтов уходит в подпись.
    assert.equal(pm.balance, '71%');
    assert.match(pm.unit, /^квота/);
    assert.equal(pm.account, '71%');
    assert.deepEqual(pm.models.map(m => [m.name, m.rate]), [
      ['claude-opus-4-8', 31],
    ]);

    const mb = feed.providers.find(p => p.id === 'malibu');
    assert.equal(mb.balance, '868k');
    assert.equal(mb.account, '868k');
    assert.equal(mb.unit, 'ток');
    assert.deepEqual(mb.models.map(m => [m.name, m.rate]), [
      ['gpt-5.4', null],
    ]);

    // Мёртвый ключ в пуле даёт деньги в пул — это МОИ деньги, забрать их нельзя через
    // мёртвый ключ, но скрывать цифру хуже: владелец должен видеть, что осталось. Тон
    // остаётся 'low' только у аккаунта с низким остатком, а не у пула.
    const xp = feed.providers.find(p => p.id === 'xpeach');
    assert.equal(xp.account, '🍑10.00');
    assert.equal(xp.accounts, 0);
    assert.deepEqual(xp.models.map(m => [m.name, m.rate]), [
      ['claude-haiku-4-5-20251001', 0],
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 2. Artifact cap (>500 tok/s from truncated ms) does not fabricate impossible rates
test('drops >500 tok/s artifacts to null (no measurement) unless an earlier valid measurement in live window exists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'active-feed-cap-'));
  try {
    const journalPath = path.join(tmp, 'token-usage.jsonl');
    const routingDir = path.join(tmp, 'routing');
    writeJson(path.join(routingDir, 'kvotum-sessions.json'), [
      { id: 'kv-1', api_key: 'sk-kv-111111111111', active: true, status: 'live', balance: 12.4 },
    ]);
    writeJournal(journalPath, [
      { t: iso(-6_000), bk: 'kvotum', m: 'claude-sonnet-4-6', h: 'claude-code', st: 1, ms: 10, out: 900 }, // 90000 tok/s artifact
    ]);
    const feed = readActiveFeed({ now: NOW, journalPath, routingDir, secretDir: tmp, cachePath: path.join(tmp, 'cache.json') });
    assert.equal(feed.providers.length, 1);
    assert.equal(feed.providers[0].balance, '$12.40');
    assert.deepEqual(feed.providers[0].models.map(m => [m.name, m.rate]), [
      ['claude-sonnet-4-6', null],
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 3. Empty or missing journal returns empty provider list cleanly
test('returns empty providers list when journal is missing or has no recent traffic', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'active-feed-empty-'));
  try {
    const missing = readActiveFeed({
      now: NOW,
      journalPath: path.join(tmp, 'missing.jsonl'),
      routingDir: tmp,
      secretDir: tmp,
      cachePath: path.join(tmp, 'cache.json'),
    });
    assert.deepEqual(missing.providers, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 4. Кеш: пустой срез не должен стирать последний непустой, а старый кеш истекает
test('returns the last non-empty snapshot when the window has no traffic, and expires it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'active-feed-cache-'));
  try {
    const journalPath = path.join(tmp, 'token-usage.jsonl');
    const routingDir = path.join(tmp, 'routing');
    const cachePath = path.join(tmp, 'cache.json');
    writeJson(path.join(routingDir, 'gorouter-sessions.json'), [
      { id: 'go-1', api_key: 'sk-go-111111111111', active: true, status: 'live', balance: 12.4 },
    ]);
    writeJournal(journalPath, [
      { t: iso(-6_000), bk: 'gorouter', m: 'gpt-5.4', h: 'claude-code', st: 1, ms: 2000, out: 100 },
    ]);

    const fresh = readActiveFeed({ now: NOW, journalPath, routingDir, secretDir: tmp, cachePath });
    assert.equal(fresh.stale, false);
    assert.equal(fresh.providers.length, 1);

    // Трафика больше нет: окно пустое, но карточка не должна схлопнуться в «нет запросов».
    writeJournal(journalPath, []);
    const stale = readActiveFeed({ now: NOW + 40 * 60_000, journalPath, routingDir, secretDir: tmp, cachePath });
    assert.equal(stale.stale, true);
    assert.equal(stale.providers.length, 1);
    assert.equal(stale.providers[0].label, 'GoRouter');
    // Кеш хранит ТОЛЬКО модели: баланс в нём не лежит и пересчитывается с диска свежим.
    assert.equal(stale.providers[0].pool, '$12.40');
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.deepEqual(Object.keys(raw.providers[0]).sort(), ['id', 'models']);
    assert(stale.ageMs >= 40 * 60_000);

    // Кеш старше TTL не отдаётся: цифра из прошлого дня хуже честной пустоты.
    const expired = readActiveFeed({ now: NOW + CACHE_TTL_MS + 60_000, journalPath, routingDir, secretDir: tmp, cachePath });
    assert.equal(expired.providers.length, 0);
    assert.notEqual(expired.stale, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log('active-feed: all tests passed');
