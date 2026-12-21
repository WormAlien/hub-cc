'use strict';
// Контракт интеграции Hollow (вкладка + трекер суточного сброса) в хаб: ручки,
// маркеры, отсутствие GitHub-привязок. Без сети и без запуска :8200.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const proxy = fs.readFileSync(path.join(ROOT, 'routing', 'transparent-proxy.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'routing', 'proxy-dashboard.html'), 'utf8');
const requiredBackend = [
  '/__switch/api/hl/sessions', '/__switch/api/hl/checkin-status',
  '/__switch/api/hl/checkin-claim', '/__switch/api/hl/checkin-all',
  '/__switch/api/hl/checkin-cancel', '/__switch/api/hl/checkin-config',
  '/__switch/api/hl/checkin-mark', '/__switch/api/hl/checkin-events',
  'createHollowCheckin', 'createHollowCheckinRunner', 'hollow-checkin.json',
  'hollow-checkin-runner.json', 'hollowUtcToday', 'utcWindowStart',
  'handleHlCheckinStatus', 'handleHlCheckinClaim', 'handleHlCheckinAll',
  'handleHlCheckinCancel', 'handleHlCheckinConfig', 'handleHlCheckinMark',
  'handleHlCheckinEvents',
  'https://hollow.kz.ci/api/usage/token/',
];
const requiredUi = [
  'id="hl-checkin"', 'id="hl-checkin-journal"', 'hlCheckinClaim',
  'hlCheckinAll', 'hlCheckinCancel', 'hlCheckinSaveConfig', 'hlCheckinMark',
  'hlCheckinLoad', 'hlSetNavCount', 'hlRenderCheckinCard', 'hlJournalPoll',
  'data-hl-checkin', 'UTC', '🎁 $500',
];
for (const marker of requiredBackend) {
  assert.ok(proxy.includes(marker), `backend marker: ${marker}`);
}
for (const marker of requiredUi) {
  assert.ok(html.includes(marker), `UI marker: ${marker}`);
}
// Вкладка Hollow не имеет GitHub-входа: строки и кнопки менеджера не должны остаться.
assert.equal(html.includes("newapiGhBadge(s, 'hl')"), false, 'hl must not render GitHub badge');
assert.equal(html.includes("ghCredBtn(s, 'hl'"), false, 'hl must not render GitHub creds button');
assert.equal(html.includes("newapiAddPickGithub('hl')"), false, 'hl must not offer GitHub manager button');
assert.equal(html.includes('https://hollow.kz.ci/sign-up?aff='), false, 'no ref link for hollow');
assert.match(html, /if \(prov === 'hl'\) return !!hlAccountCheckinState\(s\)\.ready/, 'gift sort includes Hollow');
assert.match(html, /prov === 'jv' \|\| prov === 'hl'/, 'footer gift count includes Hollow');
// Баланс: ключевая ручка /api/usage/token/, а не billing/usage
assert.equal(proxy.includes("hollow.kz.ci/v1/dashboard/billing/usage"), false, 'hollow balance must not use billing/usage');
assert.match(proxy, /user_quota/, 'hollow balance parses user_quota');
console.log('PASS Hollow check-in integration contract');
