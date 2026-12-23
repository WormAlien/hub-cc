'use strict';
// ─────────────────────────────────────────────────────────────────────────────
//  python-cmd.js — каким именем звать Python в этом окружении.
//
//  Зачем отдельным модулем (2026-12-07). На Linux и macOS интерпретатор зовут
//  `python3`: в Ubuntu/Debian симлинка `python` нет вовсе, и `spawn('python')`
//  отдаёт ENOENT. Шим GAZAI и валидатор прокси поднимались ровно так
//  (`process.env.PYTHON || 'python'`), то есть на чистой Linux-машине генерация
//  картинок и добор прокси падали молча на отсутствующем бинарнике.
//
//  Порядок: PYTHON из окружения (ручное переопределение, его ставят venv-обёртки)
//  → python3 → python. Существование проверяем пробой, а не догадкой по ОС:
//  pyenv/homebrew/nix ставят `python3` и на Windows-пути тоже.
//
//  pythonDetachedCmd (2026-12-23) — для отсоединённых сервисов на Windows.
//  Шим GAZAI запускается с `detached: true` (DETACHED_PROCESS, консоли нет). Если
//  `python` в PATH оказался venv-заглушкой (`...\venv\Scripts\python.exe`), та на
//  Windows при отсутствии консоли создаёт НОВУЮ, и Windows 11 делегирует её
//  вкладкой в Windows Terminal с заголовком-путём к python.exe. У владельца это
//  выглядело как «при перезагрузке дашборда появляется вкладка с python из venv
//  Hermes» (23.12.2026). `pythonw.exe` — GUI-подсистема, консоль не создаёт вовсе;
//  stdout/stderr при этом пишутся в переданные файлы. На Linux/macOS — без изменений.
// ─────────────────────────────────────────────────────────────────────────────

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// ОС только задаёт порядок кандидатов: на Windows `python`, на остальных `python3`.
const candidates = platform => (platform === 'win32' ? ['python'] : ['python3', 'python']);

function hasBinary(name) {
    try {
        // `-c pass` — минимальный запуск: не создаёт файлов и не трогает sys.path.
        const r = spawnSync(name, ['-c', 'pass'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
        return !r.error && r.status === 0;
    } catch {
        return false;
    }
}

function whereList(name) {
    try {
        const r = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        return String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    } catch { return []; }
}

function pickPython({ platform = process.platform, env = process.env, has = hasBinary } = {}) {
    const names = candidates(platform);
    if (env && env.PYTHON) return env.PYTHON;
    for (const name of names) if (has(name)) return name;
    // Ни один не ответил: возвращаем первый кандидат — ошибку покажет сам запуск,
    // и в ней будет имя, которое человек пойдёт искать.
    return names[0];
}

let cached = null;
// Один и тот же ответ на весь процесс: проба — это spawn, а шим зовут на каждом
// рестарте и каждой генерации.
function pythonCmd() {
    if (!cached) cached = pickPython();
    return cached;
}

// Тот же интерпретатор, но без консоли на Windows: pythonw.exe рядом с python.exe.
// Нужен только отсоединённым сервисам (detached: true); обычный python оставляем
// для всего, что читает stdout (валидатор прокси, пробы).
let cachedDetached = null;
function pythonDetachedCmd({
    platform = process.platform, env = process.env, has = hasBinary,
    where = whereList, exists = p => fs.existsSync(p),
} = {}) {
    const base = pickPython({ platform, env, has });
    if (platform !== 'win32') return base;
    if (/pythonw(\.exe)?$/i.test(base)) return base;
    const dirs = [];
    if (/[\\/]/.test(base)) dirs.push(path.dirname(base));
    else dirs.push(...where('python').map(p => path.dirname(p)));
    for (const dir of dirs) {
        const w = path.join(dir, 'pythonw.exe');
        if (exists(w)) return w;
    }
    return base;
}

function pythonDetached() {
    if (!cachedDetached) cachedDetached = pythonDetachedCmd();
    return cachedDetached;
}

function resetCache() {
    cached = null;
    cachedDetached = null;
}

module.exports = { pickPython, pythonCmd, pythonDetachedCmd, pythonDetached, resetCache };
