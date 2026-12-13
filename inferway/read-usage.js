'use strict';
// inferway/read-usage.js
//
// Читает ТОЧНУЮ дневную квоту Inferway из кабинета `/console/usage` и печатает JSON.
// Ключом она не читается вообще: `/v1/usage`, `/v1/billing`, `/v1/keys` под API-ключом
// отвечают 401/403. Кабинет ходит в те же ручки СЕССИЕЙ Clerk (Authorization: Bearer <JWT>),
// поэтому нужен браузер с профилем аккаунта.
//
//   node inferway/read-usage.js <profileDir> [--json]
//
// Почему копия профиля, а не сам профиль: окно аккаунта обычно уже открыто владельцем
// (кнопка 🌐), и Chromium второй раз тот же user-data-dir не отдаст. Тогда копируем
// профиль без кэшей во временную папку и читаем из копии. Cookies копируем отдельно:
// robocopy спотыкается на заблокированном файле, а `fs.copyFileSync` его читает.
//
// Что читаем: страницу `/console/usage`, блок «Model tokens · Free daily» - две карточки
// `<модель> · N used today · M left`. Это ровно те цифры, что видит владелец в кабинете.
// Дополнительно берём `Wallet $X` (там же в сайдбаре).
//
// Печатает: {"ok":true,"models":[{"id":"...","used":28,"limit":600000,"remaining":599972}],
//            "walletUsd":0.1979,"readAt":"..."}  |  {"ok":false,"error":"..."}
// Код возврата 0 = прочитали, 1 = нет.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const CONSOLE_URL = 'https://inferway.ai/console/usage';
const CACHE_EXCLUDES = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
    'GrShaderCache', 'ShaderCache', 'Crashpad', 'component_crx_cache', 'extensions_crx_cache',
    'GraphiteDawnCache', 'Service Worker'];

function log(...a) { console.error('[inferway/read-usage]', ...a); }

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

function profileBusy(profileDir) {
    // Признак занятости - lock-файлы Chromium. На Windows надёжнее всего попробовать
    // открыть профиль и поймать отказ (см. main): lock-файлов там может не быть вовсе,
    // а окно владельца при этом открыто.
    try {
        return ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']
            .some(f => fs.existsSync(path.join(profileDir, f)));
    } catch { return false; }
}

function copyProfile(profileDir) {
    const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'iw-usage-'));
    const xd = CACHE_EXCLUDES.flatMap(d => ['/XD', path.join(profileDir, d)]);
    const r = spawnSync('robocopy', [profileDir, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:0', '/W:0', ...xd], { windowsHide: true });
    if (r.status != null && r.status > 7) { log('robocopy код', r.status); }
    // Cookies блокируются живым Chromium: robocopy их пропускает, а node читает.
    const src = path.join(profileDir, 'Default', 'Network', 'Cookies');
    const to = path.join(dst, 'Default', 'Network', 'Cookies');
    if (fs.existsSync(src)) {
        try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(src, to); }
        catch (e) { log('cookies:', e.message); }
    }
    return dst;
}

function parseUsageText(text) {
    const t = String(text || '').replace(/ /g, ' ');
    const models = [];
    const num = s => Number(String(s).replace(/[^0-9.]/g, ''));
    // Карточки идут парами: «<модель> ... <N> used today · <M> tokens ... in all ... <K> left».
    // Точнее: в DOM текст карточки - модель, потом «N left», потом «N used today · M tokens».
    // Порядок в innerText: «Qwen3.8 27B Uncensored ! 599,972 left 28 used today · 600,000 tokens (input plus output) in all».
    const re = /([A-Za-z0-9 .\-]{3,40}?)\s*!?\s*([\d,]+)\s+left\s+([\d,]+)\s+used today\s+·\s+([\d,]+)\s+tokens/gi;
    let m;
    while ((m = re.exec(t))) {
        const label = m[1].trim();
        const remaining = num(m[2]);
        const used = num(m[3]);
        const limit = num(m[4]);
        if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) continue;
        // id модели выводим по названию: кабинет печатает человеческое имя, а нам нужен id.
        const id = /qwen3\.8/i.test(label) ? 'inferway/qwen3.8-27b-uncensored'
            : /qwen4/i.test(label) ? 'qwen/qwen4-35b-a3b-uncensored'
                : null;
        models.push({ id, label, used, limit, remaining });
    }
    const w = /Wallet\s*\$([0-9]+(?:\.[0-9]+)?)/i.exec(t);
    return { models, walletUsd: w ? Number(w[1]) : null };
}

async function readFrom(dir) {
    const ctx = await chromium.launchPersistentContext(dir, {
        headless: true,
        viewport: { width: 1320, height: 1200 },
        args: ['--disable-blink-features=AutomationControlled'],
    });
    try {
        const page = ctx.pages()[0] || await ctx.newPage();
        await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
        // Клиентский рендер: ждём, пока в тексте появится блок квот (максимум ~25 с).
        const deadline = Date.now() + 25000;
        let text = '';
        while (Date.now() < deadline) {
            text = await page.evaluate(() => document.body.innerText).catch(() => '');
            if (/used today/i.test(text) || /sign-in|Sign in to manage/i.test(text)) break;
            await page.waitForTimeout(1000);
        }
        if (/sign-in|Sign in to manage API keys/i.test(text) && !/used today/i.test(text)) {
            return { ok: false, error: 'профиль не авторизован: кабинет увёл на /sign-in' };
        }
        const parsed = parseUsageText(text);
        if (!parsed.models.length) {
            return { ok: false, error: 'на странице не нашёл блок «Model tokens» (вёрстка изменилась?)' };
        }
        return { ok: true, models: parsed.models, walletUsd: parsed.walletUsd, readAt: new Date().toISOString() };
    } finally {
        await ctx.close().catch(() => {});
    }
}

async function main() {
    const profileDir = process.argv[2];
    if (!profileDir || !fs.existsSync(profileDir)) { out({ ok: false, error: 'нет каталога профиля: ' + (profileDir || '?') }); return 1; }
    let copy = null;
    try {
        let dir = profileDir;
        let res = null;
        // Сначала пробуем профиль напрямую: если окно закрыто, это быстрее и без копии.
        // Profile-in-use на Windows приходит как ошибка запуска Chromium - тогда копия.
        if (!profileBusy(profileDir)) {
            try { res = await readFrom(dir); }
            catch (e) {
                if (!/ProcessSingleton|profile|user data|already in use|locked/i.test(String(e && e.message))) throw e;
                log('профиль занят окном — читаю из копии');
            }
        } else log('профиль занят окном — читаю из копии');
        if (!res) {
            copy = copyProfile(profileDir);
            dir = copy;
            res = await readFrom(dir);
        }
        out(res);
        return res.ok ? 0 : 1;
    } catch (e) {
        out({ ok: false, error: e.message });
        return 1;
    } finally {
        if (copy) { try { fs.rmSync(copy, { recursive: true, force: true }); } catch { /* temp */ } }
    }
}

main().then(c => process.exit(c)).catch(e => { out({ ok: false, error: e.message }); process.exit(1); });
