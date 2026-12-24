// Путь до интерпретатора, в котором живёт Camoufox.
//
// 🔴 Зачем файл появился. `routing/transparent-proxy.js` с 14.12 делает
// `require('../tools/camoufox-python.js')` и в catch откатывается на системный
// `python`. Файла в репозитории НЕ БЫЛО, поэтому откат срабатывал всегда: ферма
// GAZAI запускалась системным питоном, где нет ни camoufox, ни playwright. Отсюда
// `ModuleNotFoundError: No module named 'camoufox'` на маке.
//
// Почему venv, а не `pip install --user`: установщик пробовал ставить пакет в
// системный python и упёрся. Свежий pip требует `--break-system-packages` (PEP 668),
// а старый такого флага не знает вовсе — `no such option`. Venv снимает вопрос
// целиком: свой site-packages, флаги не нужны, системный python не трогается.
//
// Порядок: виндовый layout, затем юниксовый; `python3` перед `python` — в venv на
// маке оба, но python3 надёжнее.
//
// Переопределение: env CAMOUFOX_PYTHON.
//
// Использование:
//   const camoufoxPython = require('../tools/camoufox-python.js');
//   const py = camoufoxPython();
//   node tools/camoufox-python.js        // печатает путь (для bash-скриптов)

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const VENV = path.join(__dirname, 'camoufox-venv');

const CANDIDATES = [
    path.join(VENV, 'Scripts', 'python.exe'),
    path.join(VENV, 'bin', 'python3'),
    path.join(VENV, 'bin', 'python'),
];

// 22.12.2026: одной проверки fs.existsSync мало. В PATH бывает несколько
// питонов (uv-managed `%LOCALAPPDATA%\Python\bin\python.exe` без camoufox,
// `C:\Python314\python.exe` с ним), и процесс, запущенный из другого окружения,
// первым находил пустой. Поэтому кандидата проверяем настоящим импортом.
function canImport(py) {
    try {
        const r = spawnSync(py, ['-c', 'import camoufox'], {
            stdio: 'ignore', timeout: 15000, windowsHide: true,
        });
        return r.status === 0;
    } catch { return false; }
}

function pathCandidates() {
    const out = [];
    const add = (p) => {
        const s = String(p || '').trim().replace(/^"|"$/g, '');
        // Заглушка Microsoft Store вместо питона: открывает магазин/висит.
        if (/Microsoft[\\/]WindowsApps/i.test(s)) return;
        if (s && !out.includes(s)) out.push(s);
    };
    add(process.env.PYTHON);
    add('python');
    add('python3');
    if (process.platform === 'win32') {
        for (const tool of ['python', 'python3']) {
            try {
                const r = spawnSync('where.exe', [tool], { encoding: 'utf8', timeout: 8000, windowsHide: true });
                for (const line of String(r.stdout || '').split(/\r?\n/)) add(line);
            } catch { /* where нет - не страшно */ }
        }
        for (const root of [process.env.SystemDrive ? process.env.SystemDrive + '\\' : 'C:\\',
            process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : null]) {
            if (!root) continue;
            try {
                for (const d of fs.readdirSync(root)) {
                    if (!/^(Python|python)/i.test(d)) continue;
                    const exe = path.join(root, d, 'python.exe');
                    if (fs.existsSync(exe)) add(exe);
                }
            } catch { /* каталога нет */ }
        }
    } else {
        for (const tool of ['python3', 'python']) {
            try {
                const r = spawnSync('which', ['-a', tool], { encoding: 'utf8', timeout: 8000 });
                for (const line of String(r.stdout || '').split(/\r?\n/)) add(line);
            } catch { /* which нет */ }
        }
    }
    return out;
}

let cached = null;
function camoufoxPython() {
    if (cached) return cached;
    if (process.env.CAMOUFOX_PYTHON) return (cached = process.env.CAMOUFOX_PYTHON);
    const all = [...CANDIDATES, ...pathCandidates()];
    // Сначала уже существующие и доступные по PATH; каждый проверяем импортом.
    for (const p of all) {
        const looksPath = /[\\/]/.test(p);
        if (looksPath && !fs.existsSync(p)) continue;
        if (canImport(p)) return (cached = p);
    }
    // Ни один не импортирует camoufox - отдаём хоть что-то, ошибка скажет своё.
    for (const p of CANDIDATES) {
        if (fs.existsSync(p)) return (cached = p);
    }
    return (cached = process.env.PYTHON || 'python');
}

module.exports = camoufoxPython;
module.exports.candidates = CANDIDATES;
module.exports.venvDir = VENV;

if (require.main === module) process.stdout.write(camoufoxPython());
