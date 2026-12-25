'use strict';

const assert = require('node:assert/strict');
const RankView = require('../routing/vendor/rank-view');

const now = 1_800_000_000_000;
const fresh = now - 60_000;
const stale = now - 8 * 86400000;
const pair = (provider, model, status, rate, members = 4) => ({
  provider, model, success: 40, failure: 1, limit: 0, members, rate, ttft: 300, tps: 40,
  lastSuccess: fresh, lastSeen: fresh, status, history: Array(24).fill(status)
});

function testRankingAndBackupUseSameModel() {
  const data = {
    generatedAt: now,
    inventory: [
      { provider: 'alpha', label: 'Alpha', models: ['m1', 'm2'], access: 'ready' },
      { provider: 'beta', label: 'Beta', models: ['m1'], access: 'ready' }
    ],
    pairs: [pair('alpha', 'm1', 'unstable', 80), pair('alpha', 'm2', 'stable', 99), pair('beta', 'm1', 'stable', 97)]
  };
  assert.equal(RankView.build(data).backup, null);
  data.pairs.push(pair('beta', 'm2', 'stable', 96));
  const result = RankView.build(data);
  assert.equal(result.best.provider, 'alpha');
  assert.equal(result.best.model, 'm2');
  assert.equal(result.backup.provider, 'beta');
  assert.equal(result.backup.model, 'm2');
  assert.deepEqual(result.best.pairs.map(x => x.model), ['m2', 'm1']);
}

function testCatalogAndLocalEnrichment() {
  const result = RankView.build({
    generatedAt: now,
    inventory: [{ provider: 'alpha', label: 'Alpha', models: ['catalog-only'], access: 'empty' }],
    localPairs: [pair('alpha', 'locally-used', 'sparse', null, 1)]
  }, { now });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].source, 'local');
  assert.equal(result.rows[0].pairs.find(x => x.model === 'catalog-only').source, 'catalog');
  assert.deepEqual(result.models, ['catalog-only', 'locally-used']);
}

function testLocalAndCommunitySourcesStaySeparate() {
  const result = RankView.build({
    generatedAt: now,
    inventory: [{ provider: 'alpha', label: 'Alpha', models: ['m'], access: 'ready' }],
    pairs: [pair('alpha', 'm', 'stable', 98)],
    localPairs: [pair('alpha', 'm', 'sparse', null, 1)]
  }, { now });
  assert.equal(result.rows[0].source, 'league');
  assert.equal(result.rows[0].pairs[0].source, 'league');
  assert.equal(result.rows[0].local.status, 'sparse');
}

function testSelectedModelAndSearch() {
  const data = {
    generatedAt: now,
    inventory: [
      { provider: 'alpha', label: 'First service', models: ['model-a'], access: 'ready' },
      { provider: 'beta', label: 'Second service', models: ['model-b'], access: 'ready' }
    ],
    pairs: [pair('alpha', 'model-a', 'stable', 99), pair('beta', 'model-b', 'stable', 99)]
  };
  assert.deepEqual(RankView.build(data, { model: 'model-b', now }).rows.map(x => x.provider), ['beta']);
  assert.deepEqual(RankView.build(data, { query: 'second', now }).rows.map(x => x.provider), ['beta']);
  data.inventory[0].models.push('claude-opus-4-6','claude-opus-4-5');
  data.pairs.push(pair('alpha','claude-opus-4-6','down',0));
  const filtered = RankView.build(data,{query:'OPUS 4',now}).rows;
  assert.equal(filtered.length,1);
  assert.equal(filtered[0].model,'claude-opus-4-6');
  assert.equal(filtered[0].status,'down');
  assert.equal(filtered[0].pairs.length,2);
}

function testFiltersAndExpiredMarks() {
  const data = {
    generatedAt: now,
    inventory: [
      { provider: 'ready', label: 'Ready', models: ['m'], access: 'ready' },
      { provider: 'bad', label: 'Bad', models: ['m'], access: 'ready' }
    ],
    pairs: [pair('ready', 'm', 'stable', 99), pair('bad', 'm', 'down', 0)],
    marks: [{ provider: 'bad', model: 'm', registration: 'open', recommended: true, expiresAt: stale }]
  };
  assert.deepEqual(RankView.build(data, { filter: 'issues', now }).rows.map(x => x.provider), ['bad']);
  assert.deepEqual(RankView.build(data, { filter: 'ready', now }).rows.map(x => x.provider), ['ready', 'bad']);
  assert.equal(RankView.build(data, { now }).rows.find(x => x.provider === 'bad').mark, null);
}

function testConnectionEligibilityNeedsFreshProofMarkAndHealthyPair() {
  const base = {
    generatedAt: now,
    inventory: [
      { provider: 'open', label: 'Open', models: ['m'], access: 'none' },
      { provider: 'few', label: 'Few', models: ['m'], access: 'none' },
      { provider: 'closed', label: 'Closed', models: ['m'], access: 'none' },
      { provider: 'down', label: 'Down', models: ['m'], access: 'none' }
    ],
    pairs: [pair('open', 'm', 'stable', 99), pair('few', 'm', 'stable', 99), pair('closed', 'm', 'stable', 99), pair('down', 'm', 'down', 0)],
    reports: [
      { provider: 'open', model: 'm', success: 3, lastSuccess: fresh },
      { provider: 'few', model: 'm', success: 2, lastSuccess: fresh },
      { provider: 'closed', model: 'm', success: 4, lastSuccess: fresh },
      { provider: 'down', model: 'm', success: 4, lastSuccess: fresh }
    ],
    marks: [
      { provider: 'open', model: 'm', registration: 'invite', expiresAt: now + 10000 },
      { provider: 'few', model: 'm', registration: 'open', expiresAt: now + 10000 },
      { provider: 'closed', model: 'm', registration: 'closed', expiresAt: now + 10000 },
      { provider: 'down', model: 'm', registration: 'open', expiresAt: now + 10000 }
    ]
  };
  const result = RankView.build(base, { now });
  assert.equal(result.rows.find(x => x.provider === 'open').connect, true);
  assert.equal(result.rows.find(x => x.provider === 'few').connect, false);
  assert.equal(result.rows.find(x => x.provider === 'closed').connect, false);
  assert.equal(result.rows.find(x => x.provider === 'down').connect, false);
  assert.deepEqual(RankView.build(base, { filter: 'connect', now }).rows.map(x => x.provider), ['open']);
}

function testSuccessReportEligibilityUsesConfirmedLocalSuccess() {
  const data = {
    generatedAt: now,
    inventory: [{ provider: 'alpha', label: 'Alpha', models: ['m'], access: 'ready' }],
    localPairs: [pair('alpha', 'm', 'sparse', null, 1)],
    confirmed: [{ provider: 'alpha', model: 'm' }]
  };
  assert.equal(RankView.build(data, { now }).rows[0].canReportSuccess, true);
  data.confirmed[0].at = stale;
  assert.equal(RankView.build(data, { now }).rows[0].canReportSuccess, false);
}

function testMalformedAndUnknownOptionsAreSafe() {
  assert.deepEqual(RankView.build(null, { filter: 'oops' }), {
    rows: [], best: null, backup: null, connect: null, models: []
  });
  assert.equal(RankView.build({
    generatedAt: now,
    inventory: [{ provider: 'alpha', label: '<Alpha>', models: ['m'], access: 'alien' }]
  }, { filter: 'oops', now }).rows[0].access, 'unknown');
}

function testQueryAndDetails() {
  const mark = { provider: 'alpha', model: 'mini-b', registration: 'open', expiresAt: now + 1000 };
  const report = { provider: 'alpha', model: 'mini-b', success: 3, lastSuccess: fresh };
  const data = { generatedAt: now, inventory: [{ provider: 'alpha', label: 'First', access: 'ready' }],
    pairs: [pair('alpha', 'max', 'stable', 99), pair('alpha', 'mini-a', 'stable', 95),
      pair('alpha', 'mini-b', 'stable', 90)], marks: [mark], reports: [report] };
  const result = RankView.build(data, { query: ' MINI ' });
  assert.equal(result.best.model, 'mini-a');
  assert.deepEqual(result.best.pairs.map(x => x.model), ['mini-a', 'mini-b']);
  assert.equal(result.best.pairs[0].mark, null);
  assert.equal(result.best.pairs[0].report, null);
  assert.deepEqual(result.best.pairs[1].mark, mark);
  assert.deepEqual(result.best.pairs[1].report, report);
  assert.equal(RankView.build(data, { query: 'first' }).best.model, 'max');
  assert.equal(RankView.build(data, { query: 'mini', model: 'max' }).rows.length, 0);
}

function testEmptyInventoryRow() {
  const mark = { provider: 'alpha', model: '', registration: 'closed', expiresAt: now + 1000 };
  const data = { generatedAt: now, inventory: [{ provider: 'alpha', models: [] }], marks: [mark] };
  const { rows, models } = RankView.build(data);
  assert.deepEqual(models, []);
  assert.equal(rows[0].model, '');
  assert.deepEqual(rows[0].pairs, []);
  assert.equal(rows[0].status, 'unknown');
  assert.deepEqual(rows[0].mark, mark);
  assert.equal(RankView.build(data, { query: 'alpha' }).rows.length, 1);
  assert.equal(RankView.build(data, { query: 'missing' }).rows.length, 0);
  assert.equal(RankView.build(data, { model: 'm' }).rows.length, 0);
}

function testProviderClosure() {
  const closed = { provider: 'alpha', model: '', registration: 'closed', expiresAt: now + 1000 };
  const open = { ...closed, model: 'm', registration: 'open' };
  const data = { generatedAt: now, inventory: [{ provider: 'alpha', access: 'none' }],
    pairs: [pair('alpha', 'm', 'stable', 99)], marks: [open, closed],
    reports: [{ provider: 'alpha', model: 'm', success: 3, lastSuccess: fresh }] };
  const result = RankView.build(data);
  assert.equal(result.connect, null);
  assert.equal(result.rows[0].connect, false);
  assert.deepEqual(result.rows[0].pairs[0].mark, open);
  assert.deepEqual(RankView.build(data, { filter: 'connect' }).rows, []);
  closed.expiresAt = stale;
  assert.equal(RankView.build(data).connect.model, 'm');
}

function testModelUptimeOrder() {
  const input = [pair('a','short','stable',99), {...pair('a','large','stable',99),success:150,tps:583000},
    pair('a','slow','unstable',75),pair('a','down','down',0),pair('a','mid','stable',95),pair('a','best','stable',100)];
  const data = {pairs:input,inventory:[{provider:'a',models:['catalog']}]};
  const row = RankView.build(data).rows[0];
  const {visible,more} = RankView.modelListForCard(row);
  assert.deepEqual(visible.map(p=>p.model),['best','large','short','mid','slow']);
  assert.equal(visible[1].tps,null);
  assert.deepEqual(more.map(p=>p.model),['down','catalog']);
  assert.equal(more[0].history[0],'down');
  assert.equal(more[1].history[0],'unknown');
  assert.deepEqual(RankView.modelListForCard(RankView.build(data,{model:'down'}).rows[0]).more,[]);
  const sampled = RankView.build({inventory:data.inventory,localPairs:[pair('a','active','sparse',100,1),
    {...pair('a','failed','sparse',0,1),success:0,failure:15}]}).rows[0];
  assert.deepEqual(RankView.modelListForCard(sampled).visible.map(p=>p.model),['active','failed']);
  assert.deepEqual(RankView.modelListForCard(sampled).more.map(p=>p.model),['catalog']);
}
testModelUptimeOrder();
testQueryAndDetails();
testEmptyInventoryRow();
testProviderClosure();
testRankingAndBackupUseSameModel();
testCatalogAndLocalEnrichment();
testLocalAndCommunitySourcesStaySeparate();
testSelectedModelAndSearch();
testFiltersAndExpiredMarks();
testConnectionEligibilityNeedsFreshProofMarkAndHealthyPair();
testSuccessReportEligibilityUsesConfirmedLocalSuccess();
testMalformedAndUnknownOptionsAreSafe();
console.log('rank-view tests passed');
