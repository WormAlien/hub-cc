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
// ─────────────────────────────────────────────────────────────────────────────

const { spawnSync } = require('node:child_process');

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

function resetCache() {
    cached = null;
}

module.exports = { pickPython, pythonCmd, resetCache };
