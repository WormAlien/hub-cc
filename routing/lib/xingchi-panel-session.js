'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PANEL_API, loginRequired } = require('./xingchi-checkin');

const STORAGE_URL = `${new URL(PANEL_API).origin}/__hub_xingchi_storage__`;
const TIMEOUT_MS = 15_000;


function refreshUnavailable(statusCode = 502) {
  return Object.assign(new Error('Не удалось обновить сессию Xingchi; попробуй позже'), {
    reason: 'XINGCHI_REFRESH_UNAVAILABLE', statusCode,
  });
}

function createXingchiPanelSession({ profileDir, refreshRequest = fetch, onTokens = null, relogin = null } = {}) {
  const pending = new Map();

  // 🔴 ПУТЬ БЕЗ ПРОФИЛЯ: токены, добытые авторегой. Зачем он нужен.
  // Авторега (`xingchi/auto-add.py`) регистрирует аккаунт в Camoufox - это Firefox, и его
  // профиль нечитаем Chromium-путём ниже. При этом сам ответ `/api/v1/auth/register`
  // отдаёт пару `access_token` + `refresh_token` (замер 14.12), а чек-ин ежедневный:
  // без этого пути свежий аккаунт мог бы забрать $300 ровно один раз и умер бы через
  // сутки. Поэтому пара приезжает в запись пула, а обновляем её тем же `/auth/refresh`,
  // которым пользуется профильный путь, - второй механики не заводим.
  //
  // 🪤 Кук у панели НЕТ ВООБЩЕ (замер 14.12: ни регистрация, ни refresh, ни Claim не
  // отдают `Set-Cookie`; без `Authorization` панель пишет `Authorization header is
  // required`). Сессия - это пара и только она, а `refresh` ОДНОРАЗОВЫЙ. Отсюда два
  // следствия, оба в коде ниже: каждый обмен обязан вернуться в пул через `onTokens`, а
  // когда пара мертва, единственный оставшийся вход - пароль (`relogin`), потому что
  // `/auth/login` требует Turnstile и без браузера не проходит.
  function storedPair(account) {
    const panel = (account && account.panel) || null;
    if (!panel || typeof panel.refresh !== 'string' || panel.refresh.length < 20) return null;
    return { access: typeof panel.access === 'string' ? panel.access : null, refresh: panel.refresh };
  }

  async function openStored(account, pair, use) {
    const refresh = async () => {
      let response;
      try {
        response = await refreshRequest(`${PANEL_API}/auth/refresh`, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ refresh_token: pair.refresh }), signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch { throw refreshUnavailable(); }
      if ([400, 401, 403].includes(response.status)) {
        // Пара израсходована или отозвана - пробуем поднять сессию паролем.
        const renewed = await reloginOnce(account);
        if (renewed) return renewed;
        throw loginRequired();
      }
      if (!response.ok) throw refreshUnavailable(response.status === 429 ? 429 : 502);
      const envelope = await response.json().catch(() => null);
      const next = envelope?.data;
      if (envelope?.code !== 0 || typeof next?.access_token !== 'string' || next.access_token.length < 20 ||
          typeof next.refresh_token !== 'string' || !next.refresh_token) {
        throw refreshUnavailable();
      }
      pair.access = next.access_token;
      pair.refresh = next.refresh_token;
      // Ротация refresh-токена: старый после обмена недействителен, поэтому новая пара
      // обязана лечь в запись пула - иначе следующий Claim останется без сессии.
      try {
        onTokens?.(account, {
          access: pair.access, refresh: pair.refresh,
          expiresAt: Number.isFinite(next.expires_in) ? Date.now() + next.expires_in * 1000 : null,
        });
      } catch { /* запись пула не должна ронять уже полученный токен */ }
      return pair.access;
    };

    // Перелогин паролем - ОДИН раз на вызов, и результат кешируется в pending, чтобы
    // пачка параллельных Claim'ов не поднимала три браузера. null означает «не вышло».
    let reloginPending;
    async function reloginOnce(acc) {
      if (!relogin) return null;
      if (reloginPending === undefined) {
        reloginPending = (async () => {
          try {
            const fresh = await relogin(acc);
            if (!fresh || typeof fresh.access !== 'string' || typeof fresh.refresh !== 'string') return null;
            pair.access = fresh.access;
            pair.refresh = fresh.refresh;
            return pair.access;
          } catch { return null; }
        })();
      }
      return reloginPending;
    }

    return use({ token: pair.access, refresh });
  }

  async function open(dir, use) {
    let context;
    try {
      const { chromium } = require('playwright');
      context = await chromium.launchPersistentContext(dir, { headless: true, serviceWorkers: 'block', timeout: TIMEOUT_MS });
    } catch {
      // Do not close another process to take the profile or include browser diagnostics in the journal.
      throw Object.assign(new Error('Не удалось открыть профиль Xingchi: если окно 🌐 открыто, закрой его и повтори'), {
        reason: 'XINGCHI_PROFILE_UNAVAILABLE', statusCode: 409,
      });
    }
    try {
      // Use a blank document at the panel origin. The SPA must not rotate the same
      // refresh token in parallel, and no browser request should reach the provider.
      await context.route('**/*', route => route.request().url() === STORAGE_URL
        ? route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' })
        : route.abort());
      const page = await context.newPage();
      await page.goto(STORAGE_URL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
      const stored = await page.evaluate(() => ({
        access: localStorage.getItem('auth_token'),
        refresh: localStorage.getItem('refresh_token'),
      }));
      // 🔴 ПУСТОЙ ПРОФИЛЬ НЕ ПЕРЕБИВАЕТ СОХРАНЁННУЮ ПАРУ. Профиль создаётся первым же
      // кликом по 🌐, и до засева он пуст: уровень Local Storage есть, токена нет. Старый
      // порядок в этом случае отдавал «сессия недоступна», хотя пара `panel` в пуле живая
      // (замер 15.12: четыре авторег-аккаунта разом перестали собирать подарок именно так).
      // Сигналим наверх отдельным кодом - решение принимает withSession, у него есть запись.
      if (!stored.access && !stored.refresh) {
        const empty = new Error('в профиле нет сессии');
        empty.code = 'XINGCHI_PROFILE_NO_SESSION';
        throw empty;
      }
      let refresh;
      if (stored.refresh) {
        let attempt;
        refresh = () => attempt ??= renew(page, stored.refresh);
      }
      return await use({ token: stored.access, refresh });
    } finally {
      await context.close();
    }
  }

  async function renew(page, previous) {
    let response;
    try {
      response = await refreshRequest(`${PANEL_API}/auth/refresh`, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ refresh_token: previous }), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch { throw refreshUnavailable(); }
    if ([400, 401, 403].includes(response.status)) throw loginRequired();
    if (!response.ok) throw refreshUnavailable(response.status === 429 ? 429 : 502);
    const envelope = await response.json().catch(() => null);
    const pair = envelope?.data;
    if (envelope?.code !== 0 || typeof pair?.access_token !== 'string' || pair.access_token.length < 20 ||
        typeof pair.refresh_token !== 'string' || !pair.refresh_token || !Number.isFinite(pair.expires_in) || pair.expires_in <= 0) {
      throw refreshUnavailable();
    }
    await page.evaluate(({ access, refresh, expiresAt }) => {
      localStorage.setItem('auth_token', access);
      localStorage.setItem('refresh_token', refresh);
      localStorage.setItem('token_expires_at', String(expiresAt));
    }, { access: pair.access_token, refresh: pair.refresh_token, expiresAt: Date.now() + pair.expires_in * 1000 });
    return pair.access_token;
  }

  return async function withSession(account, use) {
    const dir = profileDir(account);
    // Профиль есть - идём браузерным путём (он и пароль/2FA учитывает). Профиля нет, но
    // авторега оставила пару токенов - работаем по ней. Порядок именно такой: живой
    // профиль свежее токенов, которые могли протухнуть молча.
    if (!dir || !fs.existsSync(path.join(dir, 'Default', 'Local Storage', 'leveldb'))) {
      const pair = storedPair(account);
      if (pair) return openStored(account, pair, use);
      throw loginRequired();
    }
    const absolute = path.resolve(dir);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    const prev = pending.get(key) || Promise.resolve();
    const current = prev.catch(() => {}).then(() => open(absolute, use));
    pending.set(key, current);
    try { return await current; }
    catch (e) {
      // Профиль без сессии - не приговор: у авторег-аккаунта есть пара в пуле.
      if (e && e.code === 'XINGCHI_PROFILE_NO_SESSION') {
        const pair = storedPair(account);
        if (pair) return openStored(account, pair, use);
      }
      throw e;
    }
    finally { if (pending.get(key) === current) pending.delete(key); }
  };
}

module.exports = { createXingchiPanelSession };
