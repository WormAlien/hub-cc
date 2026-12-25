'use strict';

const STEP = 300000;
const HOUR = 12 * STEP;
const PERIOD_MS = { '30m': 6 * STEP, '24h': 24 * HOUR, '7d': 168 * HOUR };
const MIN_MEMBERS = 3;
const MIN_SAMPLE = 20;
const MAX_WEIGHT = 20;

function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function validRow(row, now) {
  return row && [row.provider, row.model, row.member].every(s => typeof s === 'string' && s.trim()) &&
    Number.isSafeInteger(row.at) && row.at >= 0 && row.at <= now &&
    [row.success, row.failure, row.limit].every(n => Number.isSafeInteger(n) && n >= 0) &&
    row.success + row.failure + row.limit > 0;
}

// Apply the cap once per installation after combining all buckets in this window.
function summarize(rows, metricThreshold = 0) {
  const installs = new Map();
  for (const row of rows) {
    let m = installs.get(row.member);
    if (!m) {
      m = { success: 0, failure: 0, limit: 0, ttft: [], tps: [] };
      installs.set(row.member, m);
    }
    m.success += row.success;
    m.failure += row.failure;
    m.limit += row.limit;
    if (metricThreshold && row.success) {
      for (const key of ['ttft', 'tps']) {
        if (key === 'tps' && (row[key] <= 0 || row[key] > 500)) continue;
        if (Number.isFinite(row[key]) && row[key] >= 0) m[key].push(row[key]);
      }
    }
  }

  let success = 0, failure = 0, limit = 0, weight = 0, weightedSuccess = 0;
  let measuredMembers = 0, limitMembers = 0;
  const ttft = [], tps = [];
  for (const m of installs.values()) {
    success += m.success;
    failure += m.failure;
    limit += m.limit;
    if (m.limit) limitMembers++;
    const n = m.success + m.failure;
    if (!n) continue;
    measuredMembers++;
    const w = Math.min(MAX_WEIGHT, n);
    weight += w;
    weightedSuccess += m.success * w / n;
    if (m.ttft.length) ttft.push(median(m.ttft));
    if (m.tps.length) tps.push(median(m.tps));
  }
  return {
    members: installs.size, success, failure, limit, measuredMembers, limitMembers,
    rate: weight ? weightedSuccess / weight * 100 : null,
    ttft: ttft.length >= metricThreshold ? median(ttft) : null,
    tps: tps.length >= metricThreshold ? median(tps) : null
  };
}

function currentStatus(rows, boundary) {
  const fresh = summarize(rows);
  if (!fresh.members) return 'unknown';
  if (!fresh.success && !fresh.failure && fresh.limitMembers >= MIN_MEMBERS) return 'limited';
  if (fresh.measuredMembers < MIN_MEMBERS || fresh.success + fresh.failure < MIN_SAMPLE) return 'sparse';
  const recent = summarize(rows.filter(r => r.at >= boundary - 2 * STEP));
  if (!recent.success && recent.measuredMembers >= MIN_MEMBERS) return 'down';
  if (!recent.success) return 'unknown';
  return fresh.rate >= 95 ? 'stable' : 'unstable';
}

function hourlyStatus(rows, threshold) {
  const hour = summarize(rows);
  if (hour.measuredMembers < threshold) return 'unknown';
  if (!hour.success && hour.measuredMembers >= MIN_MEMBERS) return 'down';
  return hour.rate >= 95 ? 'stable' : 'unstable';
}

function aggregate(rows, period, now = Date.now(), local = false) {
  if (!Array.isArray(rows) || !Object.hasOwn(PERIOD_MS, period) || !Number.isFinite(now)) return [];
  // at is the start of the interval. Public uploads contain completed buckets;
  // keep the oldest overlapping bucket until the next five-minute boundary.
  const boundary = Math.floor(now / STEP) * STEP;
  const firstHour = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const threshold = local === true ? 1 : MIN_MEMBERS;
  const groups = new Map();
  for (const row of rows) {
    if (!validRow(row, now)) continue;
    const key = JSON.stringify([row.provider, row.model]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const result = [];
  for (const group of groups.values()) {
    const selected = group.filter(r => r.at >= boundary - PERIOD_MS[period]);
    const { success, failure, limit, members, rate, ttft, tps } = summarize(selected, threshold);
    if (members < threshold) continue;
    const bins = Array.from({ length: 24 }, () => []);
    let lastSuccess = null, lastSeen = null;
    for (const row of group) {
      if (row.at >= firstHour) bins[Math.floor((row.at - firstHour) / HOUR)].push(row);
      if (row.success && (lastSuccess === null || row.at > lastSuccess)) lastSuccess = row.at;
      if (lastSeen === null || row.at > lastSeen) lastSeen = row.at;
    }
    const fresh = group.filter(r => r.at >= boundary - PERIOD_MS['30m']);
    result.push({
      provider: group[0].provider, model: group[0].model,
      success, failure, limit, members, rate, ttft, tps, lastSuccess, lastSeen,
      status: members < MIN_MEMBERS ? 'sparse' : currentStatus(fresh, boundary),
      history: bins.map(bin => hourlyStatus(bin, threshold))
    });
  }
  return result;
}

module.exports = { aggregate };
