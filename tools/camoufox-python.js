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

const VENV = path.join(__dirname, 'camoufox-venv');

const CANDIDATES = [
    path.join(VENV, 'Scripts', 'python.exe'),
    path.join(VENV, 'bin', 'python3'),
    path.join(VENV, 'bin', 'python'),
];

function camoufoxPython() {
    if (process.env.CAMOUFOX_PYTHON) return process.env.CAMOUFOX_PYTHON;
    for (const p of CANDIDATES) {
        if (fs.existsSync(p)) return p;
    }
    // venv нет — отдаём системный питон, как делал прежний catch. Это рабочее
    // поведение для машин, где camoufox стоит глобально (все Windows-установки).
    return process.env.PYTHON || 'python';
}

module.exports = camoufoxPython;
module.exports.candidates = CANDIDATES;
module.exports.venvDir = VENV;

if (require.main === module) process.stdout.write(camoufoxPython());
