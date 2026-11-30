// Пины каталогов Bifrost должны совпадать с файлами В ЛЮБОЙ рабочей копии.
//
// Живой случай 16.11.2026: sidecar не стартовал ни у кого, кроме владельца, с
// безликим «OpenAI sidecar недоступен». Причина в переводе строк: пины в
// bifrost-lock.json посчитаны по CRLF-копии (Windows, core.autocrlf=true), а в git
// лежат LF-блобы. На Windows sha256 совпадал, на macOS — нет, и copyPinnedCatalog
// кидал bifrost_catalog_invalid.
//
// Корень — .gitattributes: `*.json text` + core.autocrlf=true даёт CRLF в рабочей
// копии, а каталожные файлы Bifrost не были помечены `eol=lf`, в отличие от
// bifrost-lock.json и bifrost-config.json. Поэтому проверяем два инварианта:
//   1) каталожные файлы закреплены на LF;
//   2) пин в lock равен sha256 файла, КАК ЕГО ВИДИТ GIT (LF), а не рабочей копии.
'use strict';
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs'), os = require('os'), path = require('path');

const REPO = path.resolve(__dirname, '..');
const ok = (n, c, extra) => {
    console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${extra && !c ? '  -> ' + extra : ''}`);
    if (!c) process.exitCode = 1;
};
const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// Проверка «это тот же файл, только с CRLF»: снимаем только пары CRLF, одиночный CR
// (если он есть в строках JSON) остаётся. Если после этого хэш равен пину - содержимое
// то же самое, а переводы строк пришли от checkout, а не от правки.
const crlfToLf = (buf) => {
    const out = Buffer.allocUnsafe(buf.length);
    let n = 0;
    for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
        out[n++] = buf[i];
    }
    return out.subarray(0, n);
};

const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'routing/bifrost-lock.json'), 'utf8'));
const catalogs = [
    ['pricing', 'routing/bifrost-pricing.json'],
    ['modelParameters', 'routing/bifrost-model-parameters.json'],
];

// ── 1. Каталожные файлы закреплены на LF ──────────────────────────────────────
const attrs = fs.readFileSync(path.join(REPO, '.gitattributes'), 'utf8');
for (const [, file] of catalogs) {
    const line = attrs.split(/\r?\n/).find(l => l.trim().startsWith(file));
    ok(`${file}: закреплён eol=lf`, Boolean(line) && /eol=lf/.test(line),
        line ? line.trim() : 'правила нет — значит действует `*.json text` (CRLF на Windows)');
}

// ── 2. Пин == sha256 блоба в git ──────────────────────────────────────────────
// Именно этот байт-в-байт файл приезжает на macOS, где core.autocrlf выключен.
for (const [key, file] of catalogs) {
    const pin = lock.catalogs[key].sha256;
    const blob = git('show', `HEAD:${file}`);
    // git show декодирует в utf8; для побайтового сравнения берём сырой blob.
    const raw = execFileSync('git', ['cat-file', 'blob', `HEAD:${file}`], { cwd: REPO, maxBuffer: 32 * 1024 * 1024 });
    ok(`${file}: пин совпадает с git-блобом`, sha256(raw) === pin,
        `pin=${pin.slice(0, 16)}… blob=${sha256(raw).slice(0, 16)}…`);
    ok(`${file}: блоб без CRLF`, !raw.includes(0x0d),
        'в git попал CRLF — пины разъедутся снова');
    void blob;
}

// ── 3. Рабочая копия тоже должна совпадать (после eol=lf она не переводится) ──
for (const [key, file] of catalogs) {
    const pin = lock.catalogs[key].sha256;
    const disk = fs.readFileSync(path.join(REPO, file));
    // 🔴 CRLF в рабочей копии НЕ поломка установки: `.gitattributes` его не допустит в git,
    // но checkout на ветку без правил (или перенаправление PowerShell) его кладёт, а
    // `git status` молчит - core.autocrlf нормализует при сравнении. Хаб с 30.11 сам
    // проецирует такой каталог как LF (sha256 после CRLF -> LF равен пину), поэтому
    // проверка обязана отличать «переводы строк» от «другое содержимое».
    const strictOk = sha256(disk) === pin;
    const lf = crlfToLf(disk);
    const lfOk = !strictOk && sha256(lf) === pin;
    ok(`${file}: файл на диске совпадает с пином`, strictOk || lfOk,
        `disk=${sha256(disk).slice(0, 16)}… (не CRLF-вариант пина - содержимое другое?)`);
    if (lfOk) console.log(`INFO  ${file}: на диске CRLF, хаб проецирует LF сам (повторный checkout вернёт LF)`);
}

// ── 3b. Лечение на реальном пути хабa: CRLF-копия проецируется как LF с пином ──
// Сторож выше говорит про репозиторий. Здесь проверяется то, что делает старт Bifrost:
// `writeRuntimeConfig` обязан принять CRLF-копию каталога и положить в runtime ровно пин.
// Живой случай 30.11.2026: у второго пользователя sidecar не поднимался с
// `bifrost_catalog_invalid`, и требование к нему «сам приведи файл к LF» было ручной работой.
{
    const sidecar = require(path.join(REPO, 'routing/lib/bifrost-sidecar.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-crlf-'));
    try {
        const crlfCopy = path.join(dir, 'pricing-crlf.json');
        const lfBytes = fs.readFileSync(path.join(REPO, 'routing/bifrost-pricing.json'));
        fs.writeFileSync(crlfCopy, Buffer.from(lfBytes.toString('utf8').replace(/\n/g, '\r\n'), 'utf8'));
        ok('фикстура: копия каталога действительно в CRLF', fs.readFileSync(crlfCopy).includes(0x0d));
        let projected = null;
        let failure = null;
        try {
            sidecar.writeRuntimeConfig({
                pricingPath: crlfCopy,
                modelParametersPath: path.join(REPO, 'routing/bifrost-model-parameters.json'),
                appDir: path.join(dir, 'app'),
            });
            projected = fs.readFileSync(path.join(dir, 'app', 'bifrost-pricing.json'));
        } catch (e) { failure = e && (e.code || e.message); }
        ok('CRLF-каталог проецируется в runtime, а не роняет старт', !failure, String(failure || ''));
        ok('спроецированный каталог - LF с хэшем пина',
            !!projected && sha256(projected) === lock.catalogs.pricing.sha256 && !projected.includes(0x0d),
            projected ? `projected=${sha256(projected).slice(0, 16)}…` : 'runtime-файла нет');
    } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* временный каталог */ }
    }
}

// ── 4. Причина не должна глотаться: ошибка обязана называть код ───────────────
const sidecar = fs.readFileSync(path.join(REPO, 'routing/lib/bifrost-sidecar.js'), 'utf8');
ok('bifrost_catalog_invalid назван в ошибке', /bifrost_catalog_invalid/.test(sidecar));
// optionalFailure живёт в lifecycle.js и обязан передать code в событие, а reporter
// в hub.js — напечатать его. Иначе снаружи остаётся безликое «sidecar недоступен»,
// ровно то, с чем пришёл пользователь.
const lifecycle = fs.readFileSync(path.join(REPO, 'routing/lifecycle.js'), 'utf8');
const optionalFn = lifecycle.slice(lifecycle.indexOf('const optionalFailure ='), lifecycle.indexOf('const optionalFailure =') + 500);
ok('optionalFailure передаёт code в событие', /code,/.test(optionalFn) || /code:/.test(optionalFn),
    optionalFn.split('\n').slice(0, 12).join(' | '));
const hub = fs.readFileSync(path.join(REPO, 'hub.js'), 'utf8');
const reporterCase = hub.slice(hub.indexOf("case 'start-optional-failed'"), hub.indexOf("case 'start-optional-failed'") + 900);
ok('reporter печатает code', /ev\.code/.test(reporterCase), reporterCase.split('\n').slice(0, 8).join(' | '));
ok('reporter печатает text', /ev\.text/.test(reporterCase));
