'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const proxy = fs.readFileSync(path.join(ROOT, 'routing', 'transparent-proxy.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'routing', 'proxy-dashboard.html'), 'utf8');
const requiredBackend = [
  '/__switch/api/jv/checkin-status', '/__switch/api/jv/checkin-claim',
  '/__switch/api/jv/checkin-all', '/__switch/api/jv/checkin-cancel',
  '/__switch/api/jv/checkin-config', '/__switch/api/jv/checkin-mark',
  '/__switch/api/jv/checkin-events',
  'createJarvisCheckin', 'createJarvisCheckinRunner', 'jarvis-checkin.json',
  'jarvis-checkin-runner.json', 'jarvisBeijingToday', 'jarvisCheckinWindowStartMs',
  'handleJvCheckinStatus', 'handleJvCheckinClaim', 'handleJvCheckinAll',
  'handleJvCheckinCancel', 'handleJvCheckinConfig', 'handleJvCheckinMark',
  'handleJvCheckinEvents',
];
const requiredUi = [
  'id="jv-checkin"', 'id="jv-checkin-journal"', 'jvCheckinClaim',
  'jvCheckinAll', 'jvCheckinCancel', 'jvCheckinSaveConfig', 'jvCheckinMark',
  'jvCheckinLoad', 'jvSetNavCount', 'jvRenderCheckinCard', 'jvJournalPoll',
  'data-jv-checkin', 'Asia/Shanghai', '300→420, кап 1500',
];
for (const marker of requiredBackend) {
  assert.match(proxy, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `backend marker: ${marker}`);
}
for (const marker of requiredUi) {
  assert.match(html, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `UI marker: ${marker}`);
}
for (const dead of ['jvClaimAll', 'jvGiftCell', 'jvRefreshPerks', 'jvClaimOne', 'id="jv-claim-btn"']) {
  assert.equal(html.includes(dead), false, `old Jarvis UI removed: ${dead}`);
}
assert.doesNotMatch(html, /jvClaimAll|jvGiftCell|jvRefreshPerks/, 'old Jarvis gift handlers are gone');
assert.match(html, /if \(prov === 'jv'\) return !!jvAccountCheckinState\(s\)\.ready/, 'gift sort includes Jarvis');
console.log('PASS Jarvis check-in integration contract');
