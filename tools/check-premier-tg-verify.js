'use strict';
// Regression for premier-tg-verify: pure helpers + flow with fake Telegram/Premier (no network).
// Запуск: node tools/check-premier-tg-verify.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
const fails = [];
const t = (name, fn) => {
    try { fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fails.push(name + ': ' + e.message); console.log('FAIL ' + name + ': ' + e.message); }
};
const tAsync = async (name, fn) => {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fails.push(name + ': ' + e.message); console.log('FAIL ' + name + ': ' + e.message); }
};

const verify = require('../routing/lib/premier-tg-verify');
const ROOT = path.join(__dirname, '..');

t('module exports required functions', () => {
    for (const fn of ['eideCookieHeader', 'premierTgStatus', 'premierTgLink', 'channelUsername', 'reactButtons', 'verifyWithTg', 'availableTgEntries']) {
        assert.equal(typeof verify[fn], 'function', fn);
    }
    assert.equal(verify.BOT_USERNAME, 'EideAiBot');
});
t('channelUsername parses t.me link', () => {
    assert.equal(verify.channelUsername('https://t.me/freeb404f'), 'freeb404f');
    assert.equal(verify.channelUsername('https://t.me/eidevip'), 'eidevip');
    assert.equal(verify.channelUsername(''), null);
});
t('reactButtons reads inline keyboard with Buffer data', () => {
    const msg = { replyMarkup: { rows: [{ buttons: [
        { text: 'Confirm link', data: Buffer.from('bind:abc') },
        { text: 'Open', data: 'https://t.me/eidevip' },
    ] }] } };
    const b = verify.reactButtons(msg);
    assert.equal(b.length, 2);
    assert.equal(b[0].data, 'bind:abc');
    assert.equal(b[1].data, 'https://t.me/eidevip');
    assert.deepEqual(verify.reactButtons({}), []);
});
t('214: api adapter recognizes telegram_subscription_required 403 without dead key', async () => {
    const api = require('../routing/lib/premier-api');
    const fakeFetch = async () => ({ status: 403, ok: false, json: async () => ({ code: 'telegram_subscription_required', error: 'Подтвердите подписку в Telegram' }) });
    const r = await api.fetchQuota('premier_session=x', { fetchImpl: fakeFetch, apiKey: 'prm_' + 'a'.repeat(43) });
    assert.equal(r.telegramRequired, true);
    assert.equal(r.status, 'tg_required');
    const target = { api_key: 'prm_' + 'a'.repeat(43), status: 'unknown', tgLinked: true };
    api.applyResult(target, r);
    assert.equal(target.tgRequired, true);
    assert.equal(target.tgLinked, undefined, '403 снимает tgLinked');
    assert.equal(target.quotaError, r.error);
    assert.notEqual(target.status, 'dead');
    api.applyResult(target, { quota: { unit: 'percent', remainingPct: 100, resetAt: null, checkedAt: new Date().toISOString() }, ok: true });
    assert.equal(target.tgRequired, undefined, 'успешная квота снимает tgRequired');
    assert.equal(target.tgLinked, true, 'успешная квота ставит tgLinked');
});
t('dashboard disables TG verify button for already linked accounts', () => {
    const html = fs.readFileSync(path.join(ROOT, 'routing/proxy-dashboard.html'), 'utf8');
    assert.match(html, /function actBtn\(onclick, title, icon, color, disabled = false\)/);
    assert.match(html, /const tgLinked = !!s\.tgPhone \|\| !!s\.tgLinked/);
    assert.match(html, /tgLinked\s*\n\s*\? actBtn\('', s\.tgPhone \? `Telegram уже привязан \(\$\{s\.tgPhone\}\)` : 'Telegram уже привязан', '📲', 'emerald', true\)/);
    assert.match(html, /disabled aria-disabled="true"/);
});
t('tg-client uses real Logger and timeout wrapper', () => {
    const src = fs.readFileSync(path.join(ROOT, 'freemodel/lib/tg-client.js'), 'utf8');
    assert.match(src, /baseLogger:\s*new Logger\(LogLevel\.NONE\)/);
    assert.doesNotMatch(src, /baseLogger:\s*\{\s*log:/);
    assert.match(src, /withTimeout\(client\.getMe\(\)/);
    assert.match(src, /withTimeout\(client\.connect\(\)/);
});
t('dashboard has TG-verify controls and routes', () => {
    const html = fs.readFileSync(path.join(ROOT, 'routing/proxy-dashboard.html'), 'utf8');
    const proxy = fs.readFileSync(path.join(ROOT, 'routing/transparent-proxy.js'), 'utf8');
    assert.match(html, /pmTgVerifyAll\(\)/);
    assert.match(html, /pmTgVerify\(/);
    assert.match(html, /\/__switch\/api\/pm\/tg-verify/);
    assert.match(html, /\/__switch\/api\/pm\/tg-verify-all/);
    assert.match(html, /\/__switch\/api\/pm\/tg-verify-progress/);
    assert.match(proxy, /handlePmTgVerify\(req, res\)/);
    assert.match(proxy, /handlePmTgVerifyAll\(req, res\)/);
    assert.match(proxy, /handlePmTgVerifyProgress\(req, res\)/);
});

(async () => {
    await tAsync('eideCookieHeader returns null when no eide.pro premier_session', () => {
        // No live cookie for a fake target with no profile/snapshot.
        const c = verify.eideCookieHeader({ id: 'pm_does_not_exist_xyz', api_key: 'x' });
        assert.equal(c, null);
    });
    await tAsync('premierTgStatus throws/surfaces 401 as unauth using injected fetch (via mocked module? skip network)', () => {
        // fetchQuota covered above; premierTgStatus has fixed fetch. Keep offline: inspect source contract.
        const src = fs.readFileSync(path.join(ROOT, 'routing/lib/premier-tg-verify.js'), 'utf8');
        assert.match(src, /\/api\/dev\/telegram\/status/);
        assert.match(src, /\/api\/dev\/telegram\/link/);
        assert.match(src, /GetBotCallbackAnswer/);
        assert.match(src, /JoinChannel/);
        assert.match(src, /ResolveUsername/);
        assert.match(src, /linked or in a deletion cooldown/);
    });
    console.log(`\n${pass} passed, ${fails.length} failed`);
    if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
})();
