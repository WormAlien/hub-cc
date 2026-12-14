'use strict';
// nous/read-usage.js
//
// Читает ТОЧНЫЕ окна Nous из кабинета `/console/usage`: неделю и час.
// Часового окна в заголовках API НЕТ (`x-nous-weekly-*` + `x-nous-credit-usd` — это всё),
// и мы выводили его вычитанием своего ряда остатков. У аккаунта, который живёт меньше
// часа, ряд короче часа - и час пропадал, хотя в кабинете он есть всегда (13.12.2026:
// «да как нет, такие же лимиты»). Поэтому при явном чеке читаем кабинет.
//
//   node nous/read-usage.js <profileDir>
//
// Печатает JSON: {"ok":true,"week":{"spent":0.42,"limit":2},"hour":{"spent":0.42,"limit":0.5},
//                 "weekReset":"6d 23h","hourReset":"46m","readAt":"..."}
// Код возврата 0 = прочитали, 1 = нет.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { planToResult } = require('./parse-usage');

const CONSOLE_URL = 'https://nousai.site/console/usage';
const CACHE_EXCLUDES = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
    'GrShaderCache', 'ShaderCache', 'Crashpad', 'component_crx_cache', 'extensions_crx_cache',
    'GraphiteDawnCache', 'Service Worker'];

function log(...a) { console.error('[nous/read-usage]', ...a); }
function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

function profileBusy(profileDir) {
    try {
        return ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']
            .some(f => fs.existsSync(path.join(profileDir, f)));
    } catch { return false; }
}

// Копия профиля без кэшей. Cookies копируем отдельно: robocopy спотыкается на файле,
// который держит живой Chromium. `fs.copyFileSync` обычно читает его, но иногда получает
// EBUSY - тогда добираем через PowerShell с FileShare.ReadWrite|Delete (13.12.2026:
// у двух аккаунтов копия осталась без кук и кабинет уводил на /login).
function copyLockedFile(src, dst) {
    try { fs.copyFileSync(src, dst); return true; } catch { /* пробуем ниже */ }
    const ps = "try { $s=[System.IO.File]::Open($env:SRC,'Open','Read',([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)); $o=[System.IO.File]::Create($env:DST); $s.CopyTo($o); $o.Close(); $s.Close(); 'OK' } catch { 'FAIL ' + $_.Exception.Message }";
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        windowsHide: true, env: { ...process.env, SRC: src, DST: dst }, encoding: 'utf8',
    });
    return /^OK/m.test(String(r.stdout || ''));
}

function copyProfile(profileDir) {
    const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-usage-'));
    const xd = CACHE_EXCLUDES.flatMap(d => ['/XD', path.join(profileDir, d)]);
    spawnSync('robocopy', [profileDir, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:0', '/W:0', ...xd], { windowsHide: true });
    const src = path.join(profileDir, 'Default', 'Network', 'Cookies');
    const to = path.join(dst, 'Default', 'Network', 'Cookies');
    if (fs.existsSync(src)) {
        try { fs.mkdirSync(path.dirname(to), { recursive: true }); } catch { /* уже есть */ }
        if (!copyLockedFile(src, to)) log('cookies: копия не удалась');
    }
    return dst;
}

// Разбор PLAN-блока живёт в `./parse-usage` - им же пользуется open-session,
// когда профиль занят и снять куки для копии нельзя.

async function readFrom(dir) {
    const ctx = await chromium.launchPersistentContext(dir, {
        headless: true, viewport: { width: 1320, height: 1200 },
        args: ['--disable-blink-features=AutomationControlled'],
    });
    try {
        const page = ctx.pages()[0] || await ctx.newPage();
        await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
        // Клиентский рендер: ждём блок PLAN (максимум ~25 с). Увод на /login = нет сессии.
        const deadline = Date.now() + 25000;
        let text = '';
        while (Date.now() < deadline) {
            text = await page.evaluate(() => document.body.innerText).catch(() => '');
            if (/This week/i.test(text) || /Welcome back|Continue with GitHub/i.test(text)) break;
            await page.waitForTimeout(1000);
        }
        if (/Welcome back|Continue with GitHub/i.test(text) && !/This week/i.test(text)) {
            return { ok: false, error: 'профиль не авторизован: кабинет увёл на /login' };
        }
        return planToResult(text);
    } finally {
        await ctx.close().catch(() => {});
    }
}

async function main() {
    const profileDir = process.argv[2];
    if (!profileDir || !fs.existsSync(profileDir)) { out({ ok: false, error: 'нет каталога профиля: ' + (profileDir || '?') }); return 1; }
    let copy = null;
    try {
        let res = null;
        if (!profileBusy(profileDir)) {
            try { res = await readFrom(profileDir); }
            catch (e) {
                if (!/ProcessSingleton|profile|user data|already in use|locked/i.test(String(e && e.message))) throw e;
                log('профиль занят окном — читаю из копии');
            }
        } else log('профиль занят окном — читаю из копии');
        if (!res) { copy = copyProfile(profileDir); res = await readFrom(copy); }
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
