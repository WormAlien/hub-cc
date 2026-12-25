(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root) root.RankView = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const FILTERS = new Set(['all', 'ready', 'connect', 'issues']);
  const STATUSES = new Set(['stable', 'unstable', 'down', 'limited', 'unknown', 'sparse']);
  const ACCESS = new Set(['ready', 'empty', 'none', 'unknown']);
  const REGISTRATION = new Set(['open', 'closed', 'invite', 'paid', 'unknown']);
  const time = value => {
    const n = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(n) ? n : null;
  };
  const fresh = (value, now) => {
    const expires = time(value);
    return expires !== null && expires > now;
  };
  const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const count = value => Number.isFinite(value) ? Math.max(0, value) : 0;
  const modelList = value => Array.isArray(value) ? value.filter(x => typeof x === 'string' && x.length) : [];

  function rated(r) {
    return r.source==='league' && Number.isFinite(r.rate) && r.members>=3
      && r.status!=='sparse' && r.success+r.failure>=20;
  }
  function measuredHere(r) {
    return r.source==='local' && Number.isFinite(r.rate) && r.success+r.failure>=20;
  }
  function modelGroup(r) {
    if (rated(r)) return 0;
    if (measuredHere(r)) return 1;
    return r.source==='catalog' ? 3 : 2;
  }
  // Match the ACTIVE display cutoff, including aggregates from older hubs.
  const validSpeed = n => Number.isFinite(n) && n > 0 && n <= 500 ? n : null;
  function modelListForCard(row) {
    // A failed request is a measurement. Catalog-only names stay discoverable
    // under the disclosure, without padding the top five with empty charts.
    const first = row.pairs.findIndex(p=>p.model===row.model);
    const ordered = row.pairs.slice();
    if (first > 0) ordered.unshift(...ordered.splice(first,1));
    const visible=[], more=[];
    for (const p of ordered) {
      const measured = p.success>0 || p.failure>0 || p.limit>0 || p.history?.some(s=>s!=='unknown');
      (measured && visible.length<5 ? visible : more).push(p);
    }
    return {visible,more};
  }

  function comparePair(a, b) {
    // A confirmed outage must remain visible even if the provider also lists
    // unmeasured models. Otherwise the catalog entry hides the outage.
    const statusRank = { stable: 5, unstable: 4, limited: 3, down: 2, sparse: 1, unknown: 0 };
    const ar = statusRank[a.status] ?? 1;
    const br = statusRank[b.status] ?? 1;
    return br - ar || (b.rate ?? -1) - (a.rate ?? -1)
      || (count(b.success)+count(b.failure)) - (count(a.success)+count(a.failure))
      || (a.ttft ?? Infinity) - (b.ttft ?? Infinity)
      || (b.tps ?? -1) - (a.tps ?? -1)
      || a.model.localeCompare(b.model);
  }

  function reportFor(reports, provider, model) {
    return reports.find(x => x && x.provider === provider && x.model === model) || null;
  }

  function usableReportTime(report) {
    return report && (report.lastSuccess ?? report.updatedAt ?? report.lastSeen);
  }

  function build(data, options) {
    data = data && typeof data === 'object' ? data : {};
    options = options && typeof options === 'object' ? options : {};
    const now = numeric(options.now) ?? numeric(data.generatedAt) ?? Date.now();
    const query = String(options.query || '').trim().toLocaleLowerCase();
    const words = query.split(/\s+/);
    const matchesQuery = value => {
      const text = value.toLocaleLowerCase();
      return words.every(word => text.includes(word));
    };
    const selectedModel = String(options.model || '');
    const filter = FILTERS.has(options.filter) ? options.filter : 'all';
    const inventory = Array.isArray(data.inventory) ? data.inventory : [];
    const community = Array.isArray(data.pairs) ? data.pairs : [];
    const locals = Array.isArray(data.localPairs) ? data.localPairs : [];
    const marks = Array.isArray(data.marks) ? data.marks : [];
    const reports = Array.isArray(data.reports) ? data.reports : [];
    const confirmed = Array.isArray(data.confirmed) ? data.confirmed : [];
    const providerMap = new Map();
    const getProvider = id => {
      if (!providerMap.has(id)) providerMap.set(id, { id, inventory: null, pairs: new Map(), locals: new Map(), models: new Set() });
      return providerMap.get(id);
    };

    for (const item of inventory) {
      if (!item || typeof item.provider !== 'string' || !item.provider) continue;
      const provider = getProvider(item.provider);
      provider.inventory = item;
      modelList(item.models).forEach(model => provider.models.add(model));
    }
    for (const pair of community) {
      if (!pair || typeof pair.provider !== 'string' || typeof pair.model !== 'string' || !pair.model) continue;
      const provider = getProvider(pair.provider);
      provider.pairs.set(pair.model, pair);
      provider.models.add(pair.model);
    }
    for (const pair of locals) {
      if (!pair || typeof pair.provider !== 'string' || typeof pair.model !== 'string' || !pair.model) continue;
      const provider = getProvider(pair.provider);
      provider.locals.set(pair.model, pair);
      provider.models.add(pair.model);
    }

    const rows = [], alternatives = [];
    const modelSet = new Set();
    for (const provider of providerMap.values()) {
      const info = provider.inventory || {};
      const access = ACCESS.has(info.access) ? info.access : 'unknown';
      const label = typeof info.label === 'string' && info.label.trim() ? info.label : provider.id;
      const candidates = Array.from(provider.models).sort((a, b) => a.localeCompare(b));
      candidates.forEach(model => modelSet.add(model));
      if (selectedModel && !provider.models.has(selectedModel)) continue;
      const providerMatch = !query || [label, provider.id].some(matchesQuery);
      const eligible = (selectedModel ? [selectedModel] : candidates)
        .filter(model => providerMatch || matchesQuery(model));
      if (!eligible.length && (candidates.length || !providerMatch)) continue;
      const active = marks.filter(x => x && x.provider === provider.id && (fresh(x.expiresAt, now)
        || (typeof x.up === 'boolean' && x.expiresAt === null)));
      const general = active.filter(x => !x.model);
      const closed = general.find(x => typeof x.up !== 'boolean' && x.registration === 'closed');
      const providerMark = closed || general.find(x => typeof x.up !== 'boolean') || general[0] || null;
      // An inventory-only row has no pair to expose in the details or model picker.
      const ranked = (eligible.length ? eligible : ['']).map(model => {
        const pair = provider.pairs.get(model) || null;
        const local = provider.locals.get(model) || null;
        const mark = (model && active.find(x => x.model === model)) || providerMark;
        const report = model ? reportFor(reports, provider.id, model) : null;
        const metrics = pair || local || {
          provider: provider.id, model, success: 0, failure: 0, limit: 0,
          members: 0, rate: null, ttft: null, tps: null, lastSuccess: null, lastSeen: null,
          status: 'unknown', history: Array(24).fill('unknown')
        };
        const status = STATUSES.has(metrics.status) ? metrics.status : 'unknown';
        const view = { ...metrics, tps:validSpeed(metrics.tps), status, mark, report, source: pair ? 'league' : local ? 'local' : 'catalog' };
        return { view, local };
      }).sort((a, b) => modelGroup(a.view)-modelGroup(b.view) || comparePair(a.view, b.view));
      const pairs = eligible.length ? ranked.map(x => x.view) : [];
      const matches = ranked.map(({ view, local }) => {
        const { mark, report, model } = view;
        const last = usableReportTime(report);
        const connect = !closed && rated(view) && access === 'none' && view.status === 'stable' && count(report?.success) >= 3
          && fresh(last, now - 7 * 86400000) && last <= now && !report.closed
          && typeof mark?.up !== 'boolean' && REGISTRATION.has(mark?.registration)
          && ['open', 'invite', 'paid'].includes(mark.registration);
        const canReportSuccess = !!model && confirmed.some(x => x && x.provider === provider.id && x.model === model
          && (x.at === undefined || (fresh(x.at, now - 7 * 86400000) && x.at <= now)));
        return { ...view, label, access, pairs, local, connect, canReportSuccess };
      }).filter(row => filter === 'all' || (filter === 'ready' && access === 'ready')
        || (filter === 'connect' && row.connect)
        || (filter === 'issues' && ['unstable', 'down', 'limited'].includes(row.status)));
      if (matches.length) rows.push(matches[0]);
      for (const row of matches) alternatives.push(row);
    }

    rows.sort((a, b) => {
      const aReady = a.access === 'ready' && a.status === 'stable' ? 1 : 0;
      const bReady = b.access === 'ready' && b.status === 'stable' ? 1 : 0;
      return bReady - aReady || comparePair(a, b) || a.label.localeCompare(b.label);
    });
    const best = rows.find(row => rated(row) && row.access === 'ready' && row.status === 'stable') || null;
    const backup = best ? alternatives.filter(row => row.provider !== best.provider && row.model === best.model
      && rated(row) && row.access === 'ready' && row.status === 'stable').sort(comparePair)[0] || null : null;
    const connectRow = alternatives.filter(row => row.connect).sort(comparePair)[0] || null;
    return { rows, best, backup, connect: connectRow, models: Array.from(modelSet).sort((a, b) => a.localeCompare(b)) };
  }

  return { build, rated, measuredHere, modelListForCard };
});
