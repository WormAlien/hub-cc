'use strict';

// Persistent Chromium fixture: no real profile, credentials, or provider requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createXingchiPanelSession } = require('../routing/lib/xingchi-panel-session');

const scratch = process.env.HERMES_TEST_SCRATCH;
if (!scratch) throw new Error('Set HERMES_TEST_SCRATCH to an isolated scratch directory');
fs.mkdirSync(scratch, { recursive: true });
const profile = fs.mkdtempSync(path.join(scratch, 'xc-browser-'));
const origin = 'https://xingchiapi.com';
const oldToken = 'fixture-expired-access-token';
const oldRefresh = 'fixture-refresh-one';
const newToken = 'fixture-renewed-access-token';
const newRefresh = 'fixture-refresh-two';
const account = { id: 'xc_fixture' };

async function readOrSeed(seed) {
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, serviceWorkers: 'block' });
  try {
    await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }));
    const page = await ctx.newPage();
    await page.goto(`${origin}/`);
    return await page.evaluate(seed => {
      if (seed) {
        localStorage.setItem('auth_token', seed.oldToken);
        localStorage.setItem('refresh_token', seed.oldRefresh);
        localStorage.setItem('auth_user', '{"id":123}');
      }
      return [localStorage.getItem('auth_token'), localStorage.getItem('refresh_token'), localStorage.getItem('auth_user'), Number(localStorage.getItem('token_expires_at'))];
    }, seed);
  } finally { await ctx.close(); }
}

(async () => {
  await readOrSeed({ oldToken, oldRefresh });
  let refreshCalls = 0;
  const withSession = createXingchiPanelSession({
    profileDir: () => profile,
    refreshRequest: async (url, init) => {
      refreshCalls++;
      assert.equal(url, `${origin}/api/v1/auth/refresh`);
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { refresh_token: oldRefresh });
      return Response.json({ code: 0, data: { access_token: newToken, refresh_token: newRefresh, expires_in: 3600 } });
    },
  });
  await Promise.all([
    withSession(account, async session => {
      assert.equal(session.token, oldToken);
      assert.equal(await session.refresh(), newToken);
    }),
    withSession(account, async session => { assert.equal(session.token, newToken); }),
  ]);
  assert.equal(refreshCalls, 1);
  const [access, refresh, identity, expiresAt] = await readOrSeed();
  assert.deepEqual([access, refresh, identity], [newToken, newRefresh, '{"id":123}']);
  assert.ok(expiresAt > Date.now());
  console.log('PASS persisted rotated Xingchi credentials in the same Chromium profile; concurrent access serialized');

  const invalid = createXingchiPanelSession({ profileDir: () => profile, refreshRequest: async () => Response.json({ message: 'fixture-sensitive-message' }, { status: 401 }) });
  await assert.rejects(invalid(account, session => session.refresh()), e => e.reason === 'XINGCHI_LOGIN_REQUIRED' && !e.message.includes('fixture-sensitive-message'));
  assert.deepEqual(await readOrSeed(), [newToken, newRefresh, '{"id":123}', expiresAt]);
  console.log('PASS rejected refresh did not modify the profile or expose the provider response');

  // ── Путь без профиля: токены от автореги ──────────────────────────────────────
  // Авторега регистрирует в Camoufox (Firefox), профиль нечитаем Chromium-путём, а
  // чек-ин ежедневный. Проверяем, что сохранённая пара даёт сессию, что refresh
  // ротирует её и отдаётся наружу через onTokens, и что без пары путь закрыт.
  const missingProfile = path.join(scratch, `no-profile-${process.pid}`);
  const freshest = { access: 'fixture-stored-access', refresh: 'fixture-stored-refresh' };
  let tokenCalls = 0;
  const storedSession = createXingchiPanelSession({
    profileDir: () => missingProfile,
    onTokens: (_account, pair) => { tokenCalls++; assert.deepEqual(pair.access, 'fixture-rotated-access'); assert.ok(pair.expiresAt > Date.now()); },
    refreshRequest: async (url, init) => {
      assert.equal(url, `${origin}/api/v1/auth/refresh`);
      assert.deepEqual(JSON.parse(init.body), { refresh_token: 'fixture-stored-refresh' });
      return Response.json({ code: 0, data: { access_token: 'fixture-rotated-access', refresh_token: 'fixture-rotated-refresh', expires_in: 3600 } });
    },
  });
  const storedAccount = { id: 'xc_autoreg', panel: { ...freshest } };
  await storedSession(storedAccount, async session => {
    assert.equal(session.token, 'fixture-stored-access');
    assert.equal(typeof session.refresh, 'function');
    assert.equal(await session.refresh(), 'fixture-rotated-access');
  });
  assert.equal(tokenCalls, 1, 'ротация уходит в пул ровно один раз');
  assert.equal(storedAccount.panel.refresh, 'fixture-stored-refresh', 'запись пула обновляет сам вызывающий');
  console.log('PASS stored panel tokens work without a profile and rotated pair is handed back');

  const noTokens = createXingchiPanelSession({ profileDir: () => missingProfile });
  await assert.rejects(noTokens({ id: 'xc_bare' }, () => {}), e => e.reason === 'XINGCHI_LOGIN_REQUIRED');
  await assert.rejects(noTokens({ id: 'xc_short', panel: { access: 'short' } }, () => {}), e => e.reason === 'XINGCHI_LOGIN_REQUIRED');
  console.log('PASS missing or truncated stored tokens fail closed without a browser');

  // ── Перелогин паролем, когда пара токенов израсходована ───────────────────────
  // `refresh` ОДНОРАЗОВЫЙ (замер 14.12: повтор даёт REFRESH_TOKEN_INVALID), поэтому
  // мёртвая пара - штатное состояние, а не авария. Проверяем: 401 на refresh зовёт
  // relogin ровно один раз, свежая пара уходит в пул через onTokens, Claim продолжается.
  let reloginCalls = 0;
  let pushed = null;
  const revived = createXingchiPanelSession({
    profileDir: () => missingProfile,
    refreshRequest: async () => Response.json({ message: 'invalid refresh token', reason: 'REFRESH_TOKEN_INVALID' }, { status: 401 }),
    onTokens: (_a, pair) => { pushed = pair; },
    relogin: async account => {
      reloginCalls++;
      assert.equal(account.id, 'xc_revive');
      return { access: 'fixture-relogin-access', refresh: 'fixture-relogin-refresh', expiresAt: Date.now() + 3600_000 };
    },
  });
  const reviveAccount = { id: 'xc_revive', panel: { access: 'fixture-dead-access', refresh: 'fixture-dead-refresh' }, login: { email: 'x@y.z', password: 'pw' } };
  const seen = await revived(reviveAccount, async session => {
    // Первый вызов refresh упрётся в 401 и должен вернуть уже перелогиненный токен.
    return await session.refresh();
  });
  assert.equal(seen, 'fixture-relogin-access', 'после перелогина сессия отдаёт свежий access');
  assert.equal(reloginCalls, 1, 'перелогин ровно один раз на вызов');
  console.log('PASS expired refresh triggers one password relogin and yields a live token');

  // Без пароля путь закрыт: молчаливое «продолжим со старым токеном» здесь хуже отказа,
  // потому что Claim упал бы 401 уже внутри чек-ина.
  const noRelogin = createXingchiPanelSession({
    profileDir: () => missingProfile,
    refreshRequest: async () => Response.json({ message: 'invalid refresh token' }, { status: 401 }),
    relogin: async () => null,
  });
  await assert.rejects(noRelogin({ id: 'xc_dead', panel: { access: 'a'.repeat(30), refresh: 'r'.repeat(40) } },
    session => session.refresh()), e => e.reason === 'XINGCHI_LOGIN_REQUIRED');
  console.log('PASS dead pair without a working relogin fails closed');

  // ── Пустой профиль не перебивает сохранённую пару ─────────────────────────────
  // 🔴 Замер 15.12: первым кликом по 🌐 создаётся ПУСТОЙ профиль (уровень Local Storage
  // есть, токена нет), и Claim отдавал «сессия недоступна» при живой паре в пуле -
  // четыре авторег-аккаунта разом перестали собирать подарок. Профиль без сессии обязан
  // молча уступать паре из записи.
  const emptyProfile = fs.mkdtempSync(path.join(scratch, 'xc-empty-'));
  {
    const ctx = await chromium.launchPersistentContext(emptyProfile, { headless: true });
    await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }));
    const page = await ctx.newPage();
    await page.goto(`${origin}/`);
    await page.evaluate(() => { localStorage.removeItem('auth_token'); localStorage.removeItem('refresh_token'); });
    await ctx.close();
  }
  const fallback = createXingchiPanelSession({ profileDir: () => emptyProfile });
  const viaFallback = await fallback(
    { id: 'xc_empty_profile', panel: { access: 'fixture-fallback-access', refresh: 'r'.repeat(40) } },
    async session => session.token);
  assert.equal(viaFallback, 'fixture-fallback-access', 'пустой профиль обязан уступить паре из пула');
  console.log('PASS пустой профиль уступает сохранённой паре вместо отказа сессии');
})().catch(error => { console.error(error); process.exitCode = 1; });
