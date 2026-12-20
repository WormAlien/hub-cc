#!/usr/bin/env node
/*
 * git-pull-safe.js — обновление кода репо, которое не спотыкается о локальное
 * состояние.
 *
 * Проблема: часть трекаемых в git JSON'ов дашборд перезаписывает сам — маппинг
 * claude-тиров по вкладкам, активный бэкенд, маппинг claude→gpt. Стоит поменять
 * модель в UI, и `git pull --ff-only` навсегда упирается в
 *   error: Your local changes to the following files would be overwritten by merge:
 *     routing/ar-modelmap.json
 * У двух друзей обновление дашборда встало именно так.
 *
 * Здесь единственная реализация «безопасного pull» на весь репо: содержимое
 * файлов состояния сохраняем в память → `git checkout --` → pull → пишем назад.
 * Настройки пользователя выживают, даже если апстрим менял тот же файл.
 * Грязный настоящий код не трогаем: возвращаем список файлов, решает человек.
 *
 * Использование:
 *   node tools/git-pull-safe.js          # CLI (зовут hub.js и fix-скрипты)
 *   require('../tools/git-pull-safe')    # дашборд, ручка update-pull
 *
 * Коды выхода CLI: 0 - обновлено (или уже актуально), 3 - мешают правки кода,
 * 4 - история разошлась (свои коммиты), 5 - в репозитории незавершённая операция
 * (слияние, rebase, cherry-pick), 1 - прочая ошибка git (нет сети, не репо).
 *
 * 🔴 По 4 и 5 грубая починка (`reset --hard origin/master`) запрещена: по 4 она
 * выбросила бы свои коммиты, по 5 - не начиналась бы вовсе.
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const durableWrite = require('../routing/lib/durable-write');
const {
    acquireManifestLock,
    releaseManifestLock,
    beginManifestUpdateOverlayLocked,
    recoverManifestUpdateOverlayLocked,
} = require('../routing/lib/api-gateway');

const REPO = path.resolve(__dirname, '..');

// Пути от корня репо, ровно как их печатает `git diff --name-only`.
// ⚠️ Перечисление держим только для обратной совместимости и как «якорь» в тесте:
// решает isStateFile(), у него паттерн. Причина — живой случай 21.08: список знал
// ar/gorouter/tabi-modelmap.json, а `routing/xpeach-modelmap.json` в нём забыли,
// хотя дашборд его пишет ровно так же (XP_MODELMAP_FILE). Второй пользователь
// поправил тир-карту XPeach в UI, и обновление встало насмерть: кнопка в дашборде
// показывала сырое «Your local changes … would be overwritten by merge», а
// починка этой ошибки доезжает только через то же обновление.
const LOCAL_STATE_FILES = [
    'routing/ar-modelmap.json',
    'routing/gorouter-modelmap.json',
    'routing/tabi-modelmap.json',
    'routing/xpeach-modelmap.json',
    'routing/justwoker-modelmap.json',
    'routing/kktoken-modelmap.json',
    'routing/proxy-target.json',
    'routing/fm-openai-config.json',
    // Время сброса чек-ина AR и размер бонуса. Дашборд пишет файл сам
    // (`AR_CHECKIN_FILE`, transparent-proxy.js:8136 — тот же `JSON.stringify + '\n'`,
    // что и тир-карты), но под паттерн `*-modelmap.json` он не попадает, поэтому
    // здесь перечислением. Те же грабли, что были с `xpeach-modelmap.json`.
    'routing/ar-checkin.json',
    // Тумблер front-door: в репо лежит enabled:false, у владельца включён — иначе
    // каждый git pull упирался бы в «локальные правки» из-за одного булева.
    'routing/frontdoor.json',
    // API Gateway publication is owner-local state. The default seed remains code.
    'routing/api-gateway.json',
];

// Тир-карты заводятся вместе с провайдером, и строчку в списке забыть легко.
// Поэтому любой трекаемый `routing/<что-то>-modelmap.json` — файл состояния
// по определению: его единственный писатель — вкладка провайдера в дашборде.
const STATE_PATTERNS = [/^routing\/[A-Za-z0-9_-]+-modelmap\.json$/];

function isStateFile(f) {
    return LOCAL_STATE_FILES.includes(f) || STATE_PATTERNS.some(re => re.test(f));
}

// An ignored local file can be overwritten silently when an upstream revision starts
// tracking the same path. Git does not report that path as dirty or untracked because
// the current revision still ignores it. Snapshot these owner-local bytes before every
// pull/reset operation and put them back regardless of the git outcome.
const PROACTIVE_STATE_FILES = ['routing/api-gateway.json'];
const PROACTIVE_STATE_SET = new Set(PROACTIVE_STATE_FILES);

function snapshotProactiveState() {
    const snapshot = new Map();
    for (const rel of PROACTIVE_STATE_FILES) {
        const abs = path.join(REPO, rel);
        try {
            snapshot.set(rel, { existed: true, bytes: fs.readFileSync(abs) });
        } catch (error) {
            if (error && error.code === 'ENOENT') {
                snapshot.set(rel, { existed: false, bytes: null });
                continue;
            }
            const wrapped = new Error(`cannot snapshot local state: ${rel}`);
            wrapped.cause = error;
            wrapped.localStatePath = rel;
            throw wrapped;
        }
    }
    return snapshot;
}

function isTracked(rel) {
    // stderr здесь ОЖИДАЕМ: у неотслеживаемого пути ls-files --error-unmatch обязан
    // упасть, а его «pathspec … did not match any file(s) known to git» утекал в
    // консоль обновления и читался человеком как причина отказа. Глушим stderr:
    // ответ нам нужен из кода выхода, а не из текста.
    try {
        execFileSync('git', ['ls-files', '--error-unmatch', '--', rel],
            { cwd: REPO, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'ignore'] });
        return true;
    } catch { return false; }
}

function markSkipWorktree(rel) {
    try { git('update-index', '--skip-worktree', '--', rel); } catch { /* path is not tracked */ }
}

function prepareProactiveState(snapshot) {
    const prepared = [];
    const failed = [];
    for (const [rel, before] of snapshot) {
        const abs = path.join(REPO, rel);
        try {
            if (isTracked(rel)) {
                try { git('update-index', '--no-skip-worktree', '--', rel); } catch { }
                git('checkout', '--', rel);
            } else if (before.existed) {
                fs.unlinkSync(abs);
                durableWrite.fsyncDir(path.dirname(abs));
            }
            prepared.push(rel);
        } catch {
            failed.push(rel);
        }
    }
    return { prepared, failed };
}

function worktreeMatchesHead(rel) {
    try {
        const expected = git('rev-parse', `HEAD:${rel}`);
        const actual = execFileSync('git', [
            'hash-object', `--path=${rel}`, path.join(REPO, rel),
        ], { cwd: REPO, encoding: 'utf8', env: GIT_ENV }).trim();
        return actual === expected;
    } catch {
        return false;
    }
}

function restoreProactiveState(snapshot) {
    const restored = [];
    const failed = [];
    for (const [rel, before] of snapshot) {
        const abs = path.join(REPO, rel);
        let current = null;
        try { current = fs.readFileSync(abs); }
        catch (error) {
            if (!error || error.code !== 'ENOENT') { failed.push(rel); continue; }
        }
        if (before.existed && current && current.equals(before.bytes)) continue;
        if (!before.existed && current === null) continue;

        const currentIsGitResult = current === null || worktreeMatchesHead(rel);
        if (!currentIsGitResult) {
            // A manual or future writer changed the owner state while git was running.
            // Never put the older snapshot on top of bytes we cannot attribute to git.
            failed.push(rel);
            continue;
        }
        try {
            if (before.existed) {
                durableWrite.writeAtomic(abs, before.bytes);
                try {
                    if (isTracked(rel)) markSkipWorktree(rel);
                } catch { /* path is not tracked in this revision */ }
                restored.push(rel);
            } else if (current !== null) {
                fs.unlinkSync(abs);
                durableWrite.fsyncDir(path.dirname(abs));
                try { git('update-index', '--skip-worktree', '--', rel); } catch { /* path may not be tracked */ }
                restored.push(rel);
            }
        } catch {
            failed.push(rel);
        }
    }
    return { restored, failed };
}

function protectedOperation(operation) {
    const manifestPath = path.join(REPO, 'routing', 'api-gateway.json');
    const lockPath = `${manifestPath}.lock`;
    let lockFd = null;
    let snapshot;
    try {
        lockFd = acquireManifestLock(lockPath);
        const overlayJournal = `${manifestPath}.update-txn`;
        if (fs.existsSync(overlayJournal)) {
            const currentIsGitResult = !fs.existsSync(manifestPath) || worktreeMatchesHead('routing/api-gateway.json');
            recoverManifestUpdateOverlayLocked({
                manifestPath,
                allowCurrentReplacement: currentIsGitResult,
            });
        }
        snapshot = snapshotProactiveState();
        beginManifestUpdateOverlayLocked({ manifestPath });
        const prepared = prepareProactiveState(snapshot);
        if (prepared.failed.length) {
            const restore = restoreProactiveState(snapshot);
            if (!restore.failed.length) {
                try { recoverManifestUpdateOverlayLocked({ manifestPath }); }
                catch { restore.failed.push(...prepared.failed); }
            }
            const error = new Error(`cannot prepare local state: ${prepared.failed.join(', ')}`);
            error.localStatePath = prepared.failed[0];
            error.restoreFailed = restore.failed;
            throw error;
        }
    } catch (error) {
        if (lockFd !== null) releaseManifestLock(lockPath, lockFd);
        return {
            ok: false,
            output: '',
            preserved: [],
            blocking: [],
            stashed: [],
            error: error && error.code === 'api_gateway_busy'
                ? 'API Gateway state is busy: another writer holds routing/api-gateway.json.lock'
                : error && error.localStatePath
                    ? `локальное состояние не удалось прочитать: ${error.localStatePath}`
                    : (error && error.message) || 'локальное состояние не удалось прочитать',
        };
    }

    let result;
    let thrown;
    let restore;
    try {
        try { result = operation(); } catch (error) { thrown = error; }
        restore = restoreProactiveState(snapshot);
        if (!restore.failed.length) {
            try { recoverManifestUpdateOverlayLocked({ manifestPath }); }
            catch { restore.failed.push('routing/api-gateway.json'); }
        }
    } finally {
        releaseManifestLock(lockPath, lockFd);
    }
    const prior = result && Array.isArray(result.preserved) ? result.preserved : [];
    const preserved = [...new Set(prior.concat(restore.restored))];
    if (restore.failed.length) {
        return {
            ...(result || {}),
            ok: false,
            output: result && result.output ? result.output : '',
            blocking: result && Array.isArray(result.blocking) ? result.blocking : [],
            stashed: result && Array.isArray(result.stashed) ? result.stashed : [],
            preserved,
            error: `локальное состояние изменилось параллельно или не восстановилось: ${restore.failed.join(', ')}`,
        };
    }
    if (thrown) {
        return {
            ok: false,
            output: '',
            blocking: [],
            stashed: [],
            preserved,
            error: (thrown.stderr || thrown.stdout || thrown.message || '').toString().trim(),
        };
    }
    return { ...result, preserved };
}

// 🔴 Локаль ОБЯЗАТЕЛЬНА и форсируется здесь, а не в каждом вызывающем.
//
// Разбор отказов ниже — регексы на английском тексте git («would be overwritten»,
// «local changes», маркер списка untracked). У пользователя с ru_RU git печатает
// «Ваши локальные изменения … будут перезаписаны при слиянии», регекс не срабатывал,
// и `pullSafe` выходил ДО разбора: код 1 вместо авто-stash, настройки не сохранялись.
// Живой случай 16.11.2026 (второй пользователь, macOS): обновление встало намертво
// на 19 неотслеживаемых файлах, которые --stash умеет прятать, и чинилось только руками.
//
// LC_ALL=C делает текст git стабильным независимо от локали машины. Проверять надо
// именно окружение дочернего процесса: на Windows подменить git шимом нельзя, поэтому
// тест читает эту обёртку и живой вызов, а не подставной бинарь.
const GIT_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' };

function git(...args) {
    return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', env: GIT_ENV }).trim();
}

// ─── Незавершённая операция в репозитории ────────────────────────────────────
//
// 🔴 Спрашиваем СОСТОЯНИЕ репозитория, а не текст ошибки git. Замер на живом git
// 30.09.2026: одна и та же причина - брошенное слияние или rebase - приезжает наружу
// РАЗНЫМИ словами, смотря по тому, разошлась ли история:
//
//   конфликт от `git stash pop`                  -> «Pulling is not possible because you have unmerged files»
//   брошенный `git rebase -i` с конфликтом       -> та же строка
//   слияние с конфликтом на разошедшихся ветках  -> «fatal: Not possible to fast-forward»
//
// Первые две фразы не подходили ни под один наш регекс и уходили сырым текстом git'а,
// третью ловил isDiverged - и человеку объясняли расхождение истории, хотя чинится она
// совсем иначе. Живой случай: второй пользователь две недели не мог обновиться, а хаб
// на его экране писал «нужен интернет и доступ к GitHub».
//
// Файл-маркер в .git отвечает на вопрос прямо и одинаково во всех трёх случаях. Путь к
// .git берём у самого git (`rev-parse --git-path`): так верно и когда .git - каталог, и
// когда это файл (worktree, сабмодуль).
const OP_MARKS = [
    ['MERGE_HEAD', 'незавершённое слияние (git merge)'],
    ['rebase-merge', 'незавершённый rebase'],
    ['rebase-apply', 'незавершённый rebase (git am)'],
    ['CHERRY_PICK_HEAD', 'незавершённый cherry-pick'],
    ['REVERT_HEAD', 'незавершённый revert'],
];

function pendingOperation() {
    const marks = [];
    for (const [name, label] of OP_MARKS) {
        let p = '';
        try { p = git('rev-parse', '--git-path', name); } catch { continue; }
        if (p && fs.existsSync(path.resolve(REPO, p))) marks.push({ name, label });
    }
    // Пути в конфликте спрашиваем отдельно: при конфликте от `git stash pop` маркеров в
    // .git НЕТ вовсе - операция не идёт, а индекс уже разъехался, и pull отказывает.
    let unmerged = [];
    try {
        unmerged = git('diff', '--name-only', '--diff-filter=U')
            .split('\n').map(s => s.trim()).filter(Boolean);
    } catch { }
    return { marks, unmerged, any: marks.length > 0 || unmerged.length > 0 };
}

// Что человеку делать. Решения за него НЕ принимаем: `--abort` вернул бы состояние до
// операции, а в ней могли быть свои коммиты (у второго пользователя в брошенном rebase
// их как раз двое). Поэтому называем факты и оба выхода, а выбор оставляем ему.
function unfinishedMessage(op) {
    const has = (n) => op.marks.some(m => m.name === n);
    const abortCmd = has('rebase-merge') || has('rebase-apply') ? 'git rebase --abort'
        : has('MERGE_HEAD') ? 'git merge --abort'
        : has('CHERRY_PICK_HEAD') ? 'git cherry-pick --abort'
        : has('REVERT_HEAD') ? 'git revert --abort'
        : null;
    const what = op.marks.length
        ? op.marks.map(m => m.label).join(', ')
        : 'конфликт в рабочем дереве (неразрешённый stash pop или слияние)';
    const list = op.unmerged.slice(0, 6).join(', ')
        + (op.unmerged.length > 6 ? ` и ещё ${op.unmerged.length - 6}` : '');
    return [
        `Обновление не начато: репозиторий стоит посреди незавершённой операции - ${what}.`,
        op.unmerged.length ? `Файлы в конфликте (${op.unmerged.length}): ${list}` : '',
        'Это не сеть и не права доступа: git отказывает локально, пока операцию не закончат или не отменят.',
        '',
        'Как выпутаться, ничего не потеряв:',
        '  1) git status                                     - что именно происходит',
        '  2) git branch backup/update-$(date +%Y%m%d) HEAD   - закрепить текущее состояние веткой',
        abortCmd
            ? `  3) ${abortCmd}   - вернуться к состоянию до операции (свои коммиты останутся в ветке из шага 2)`
            : '  3) разрешить конфликт: правишь файл, затем `git add <файл>` на каждый',
        '  4) запустить обновление снова',
    ].filter(Boolean).join('\n');
}

// Грязь спрашиваем ДВУМЯ командами, потому что одна врёт.
//
// `git diff --name-only HEAD` сравнивает HEAD с рабочим деревом ПОСЛЕ нормализации
// переводов строк, поэтому файл, отличающийся от индекса только CRLF/LF, для него
// чистый — а `git pull` в него всё равно упирается. Живой случай: дашборд
// перезаписывает тир-карту из Node (`JSON.stringify(...) + '\n'`, то есть LF), а
// `.gitattributes` (`*.json text`) с `core.autocrlf=true` требуют в рабочей копии
// CRLF. Итог для человека — тупик без выхода: `git diff` по файлу ПУСТ (откатывать
// нечего), `git pull` встаёт на «local changes would be overwritten», наш dirty
// оказывался пустым, `resettable` тоже, и наружу уходил сырой текст git'а. Починка
// же доезжает только тем самым обновлением, которое и встало.
//
// `git diff-files` сравнивает индекс с деревом и такое расхождение видит. Берём
// объединение: diff-files не покажет то, что уже добавлено в индекс (`git add`),
// diff HEAD — покажет.
function dirtyFiles() {
    const out = new Set();
    for (const args of [['diff', '--name-only', 'HEAD'], ['diff-files', '--name-only']]) {
        let raw = '';
        try { raw = git(...args); } catch { continue; }
        for (const line of raw.split('\n')) {
            const f = line.trim();
            if (f) out.add(f);
        }
    }
    return [...out];
}

// Untracked-файлы `git diff --name-only HEAD` не видит В ПРИНЦИПЕ: он сравнивает
// индекс и дерево с коммитом, а неотслеживаемого файла ни там, ни там нет. Поэтому
// когда апстрим завёл файл, который у человека уже лежит своей копией, pull падает
// на «The following untracked working tree files would be overwritten by merge»,
// наш dirty оказывается пустым и наружу уходил сырой текст git'а.
// Список путей забираем из самого сообщения — git печатает их построчно с отступом.
function parseUntracked(msg) {
    const out = [];
    let inside = false;
    for (const raw of msg.split(/\r?\n/)) {
        if (/untracked working tree files would be overwritten/i.test(raw)) { inside = true; continue; }
        if (!inside) continue;
        if (/^\s+\S/.test(raw)) { out.push(raw.trim()); continue; }
        break;  // первая строка без отступа = конец списка («Please move or remove them…»)
    }
    return out;
}

// «fatal: Not possible to fast-forward» — у человека свои коммиты, разошедшиеся с
// master. Починить это автоматически нельзя: `reset --hard` выбросил бы именно их.
// Но и сырая строчка git'а не говорит человеку ни что случилось, ни что делать.
function divergedMessage(raw) {
    let ahead = '?', behind = '?';
    try {
        const c = git('rev-list', '--left-right', '--count', 'HEAD...@{u}').split(/\s+/);
        if (c.length >= 2) { ahead = c[0]; behind = c[1]; }
    } catch { }
    return [
        `История разошлась: у тебя ${ahead} своих коммит(ов), в апстриме ${behind} новых — fast-forward невозможен.`,
        'Сами не сливаем: это решение человека, а reset --hard выбросил бы твои коммиты.',
        'Разрулить:  git pull --rebase     (посмотреть своё:  git log --oneline @{u}..HEAD)',
        raw.trim(),
    ].filter(Boolean).join('\n');
}

function isDiverged(msg) {
    return /not possible to fast-forward|divergent branches/i.test(msg);
}

// ─── Свои коммиты: переезд наверх апстрима вместо тупика ─────────────────────
//
// До 16.12.2026 разошедшаяся история означала «обновление не пройдёт»: `--ff-only`
// падает, `reset --hard` выбросил бы свои коммиты, и кнопка честно останавливалась с
// вопросом «продолжить на старом коде?». Пока коммит живёт только локально, каждый
// следующий pull упирается в него снова: локальная правка чек-ина против десятков
// коммитов апстрима — живой пример.
//
// Запушить её из этой копии может быть нельзя: у рабочей учётки нет прав на запись
// в апстрим, а GitHub отвечает 403. Поэтому решение от 16.12.2026: свои коммиты
// МОЛЧА переезжают наверх апстрима rebase'ом. Это не слияние и не reset: работа
// сохраняется, история линейная, а на конфликте всё откатывается целиком
// (`rebase --abort`) и наружу уходит понятная причина — тогда кнопка по-прежнему
// останавливается.
//
// Файлы состояния (тир-карты, front-door) rebase не пропустит: он требует чистое
// дерево. Поэтому их, как и в основном пути, снимаем в память, откатываем к HEAD и
// вписываем назад после операции. Грязный КОД без `--stash` по-прежнему блокер.
function untrackedFiles() {
    try {
        return git('ls-files', '--others', '--exclude-standard').split('\n').map(s => s.trim()).filter(Boolean);
    } catch { return []; }
}

function rebaseOntoUpstream(msg, opts = {}) {
    const stashBlocking = !!opts.stashBlocking;
    const empty = { ok: false, output: '', preserved: [], blocking: [], stashed: [] };
    let ahead = '?', behind = '?';
    try {
        const c = git('rev-list', '--left-right', '--count', 'HEAD...@{u}').split(/\s+/);
        if (c.length >= 2) { ahead = c[0]; behind = c[1]; }
    } catch { }

    // Грязь делим так же, как в основном пути: состояние спасаем, код — блокер
    // (или stash, если вызывающий разрешил).
    const dirty = dirtyFiles();
    const untracked = untrackedFiles();
    const hidden = skipWorktreeStateFiles();
    const stateDirty = [...new Set(dirty.filter(f => isStateFile(f) && !PROACTIVE_STATE_SET.has(f)).concat(hidden))];
    const untrackedState = untracked.filter(isStateFile);
    const dirtyBlocking = dirty.filter(f => !isStateFile(f));
    const untrackedBlocking = untracked.filter(f => !isStateFile(f));
    const blocking = dirtyBlocking.concat(untrackedBlocking);

    let stashed = [], stashRef = '';
    if (blocking.length) {
        if (!stashBlocking) {
            return { ...empty, diverged: true, blocking, untracked: untrackedBlocking, error: divergedMessage(msg) };
        }
        const label = `git-pull-safe pre-rebase stash ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}`;
        const st = stashPaths(blocking, label, untrackedBlocking.length > 0);
        if (!st.ok) return { ...empty, diverged: true, blocking, error: st.error || 'git stash не удался' };
        stashed = blocking.slice();
        stashRef = st.ref;
    }

    // Страховка до операции: свои коммиты существуют в единственной копии, а rebase
    // их переписывает (новые SHA). Тег — то, что переживёт и чистку reflog.
    let backupRef = '';
    try {
        const headSha = git('rev-parse', 'HEAD');
        for (const tag of git('tag', '-l', 'backup/pre-update-*').split('\n').map(s => s.trim()).filter(Boolean)) {
            try { if (git('rev-parse', `${tag}^{commit}`) === headSha) { backupRef = tag; break; } } catch { }
        }
        if (!backupRef) {
            const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
            backupRef = `backup/pre-update-${ts}`;
            git('tag', '-f', backupRef, 'HEAD');
        }
    } catch { /* тег — страховка, без него операция не отменяется */ }

    const backup = new Map();
    for (const f of stateDirty.concat(untrackedState)) {
        try { backup.set(f, fs.readFileSync(path.join(REPO, f), 'utf8')); } catch { }
    }
    const restoreState = () => {
        const restored = [];
        for (const [f, content] of backup) {
            try { fs.writeFileSync(path.join(REPO, f), content, 'utf8'); restored.push(f); } catch { }
        }
        return restored;
    };

    let output = '';
    try {
        if (stateDirty.length) { clearSkipWorktree(stateDirty); checkoutFiles(stateDirty); }
        for (const f of untrackedState) {
            if (backup.has(f)) { try { fs.unlinkSync(path.join(REPO, f)); } catch { } }
        }
        output = git('rebase', '@{u}');
    } catch (e) {
        // Конфликт: откат целиком — свои коммиты и файлы возвращаются к состоянию
        // до операции. Файлы конфликта читаем ДО abort, после него их уже нет.
        let conflicted = [];
        try {
            conflicted = git('diff', '--name-only', '--diff-filter=U').split('\n').map(s => s.trim()).filter(Boolean);
        } catch { }
        try { git('rebase', '--abort'); } catch { }
        const preserved = restoreState();
        const restoredUntracked = restoreStashedUntracked(stashRef, untrackedBlocking);
        const leftStashed = stashed.filter(f => !restoredUntracked.includes(f));
        if (restoredUntracked.length && !leftStashed.length) dropStash(stashRef);
        const m = (e.stderr || e.stdout || e.message || '').toString().trim();
        const what = conflicted.slice(0, 6).join(', ') + (conflicted.length > 6 ? ` и ещё ${conflicted.length - 6}` : '');
        return {
            ...empty, diverged: true, rebaseConflict: true, backupRef, stashed: leftStashed,
            stashRef: leftStashed.length ? stashRef : '', preserved, restoredUntracked,
            error: [
                `История разошлась: у тебя ${ahead} своих коммит(ов), в апстриме ${behind} новых.`,
                'Переезд своих коммитов наверх апстрима упёрся в конфликт — откатил целиком, ничего не потеряно.',
                what ? `Файлы в конфликте (${conflicted.length}): ${what}` : '',
                backupRef ? `Свои коммиты закреплены тегом: ${backupRef}` : '',
                'Разрешить руками:  git pull --rebase   (конфликт правится в этих файлах, затем git rebase --continue)',
                m,
            ].filter(Boolean).join('\n'),
        };
    }
    const preserved = restoreState();
    const restoredUntracked = restoreStashedUntracked(stashRef, untrackedBlocking);
    const leftStashed = stashed.filter(f => !restoredUntracked.includes(f));
    if (restoredUntracked.length && !leftStashed.length) dropStash(stashRef);
    return {
        ok: true, preserved, blocking: [], stashed: leftStashed,
        stashRef: leftStashed.length ? stashRef : '', backupRef, rebased: true, restoredUntracked,
        output: [
            output,
            `свои коммиты (${ahead}) переехали наверх апстрима${backupRef ? `, страховка: ${backupRef}` : ''}`,
            restoredUntracked.length ? `локальные новые файлы возвращены на место: ${restoredUntracked.join(', ')}` : '',
        ].filter(Boolean).join('\n'),
    };
}

// Спрятать ИМЕННО мешающие файлы, а не всё дерево: `git stash push -- <пути>`.
// Без ограничения путями stash уносит и то, что pull'у не мешало (в т.ч. файлы
// состояния, которые мы бережём отдельно) — человек потом ищет, куда делись
// настройки. Возвращает { ok, ref, error }: ref нужен, чтобы сказать «лежит вот тут».
//
// includeUntracked → добавляем -u: без него `stash push` неотслеживаемые файлы не
// заберёт, они останутся в дереве и pull упрётся в них повторно.
// Снять с путей флаг skip-worktree перед `git checkout`.
//
// 🔴 Живой случай 14.12.2026 (второй пользователь, macOS): обновление падало с
//   error: pathspec 'routing/api-gateway.json' did not match any file(s) known to git
// на файлах, которые мы сами же и спрятали в прошлый pull (`restoreProactiveState`
// ставит этот флаг, чтобы git не считал владельческую правку локальной грязью).
// Воспроизведено в песочнице: файл с `S` в `git ls-files -v` checkout НЕ обновляет и
// отвечает ровно этой ошибкой, независимо от локали и версии git.
// Поэтому перед любым `git checkout -- <пути>` флаг снимаем: пусть git вернёт файл к
// HEAD, а свои байты мы и так сохраняем в память и вписываем назад.
function clearSkipWorktree(paths) {
    for (const rel of paths || []) {
        try { git('update-index', '--no-skip-worktree', '--', rel); } catch { /* не трекается */ }
    }
}

// `git checkout` по путям, которых в этом ревизии нет (api-gateway.json у части
// установок не трекается вовсе - он в .gitignore), заваливает ВЕСЬ вызов: git
// разбирает pathspec целиком и не обновляет ни одного файла, даже валидного.
// Поэтому спрашиваем по одному и собираем то, что реально сбросилось.
function checkoutFiles(paths) {
    const done = [], failed = [];
    for (const rel of paths || []) {
        try { git('checkout', '--', rel); done.push(rel); }
        catch (e) { failed.push({ path: rel, error: (e.stderr || e.message || '').toString().trim() }); }
    }
    return { done, failed };
}

// Файлы состояния, помеченные skip-worktree.
//
// 🔴 Зачем отдельно. `skip-worktree` прячет файл от `git diff`/`diff-files`: git
// считает, что изменений нет, и такой файл НЕ попадает в dirtyFiles(). При этом
// настоящие байты на диске могут отличаться от HEAD (владелец правил тир-карту в
// дашборде). Дальше `git pull` видит уже не «грязный файл», а «обновление перезапишет
// локальные изменения» - и падает, а наш сброс его не трогал, потому что его не было
// в списке. Живой случай 14.12.2026 (второй пользователь, macOS).
//
// Спрашиваем состояние индекса, а не догадываемся по тексту ошибки: `git ls-files -v`
// печатает по букве на путь, `S` - как раз skip-worktree.
const LF_CODE = String.fromCharCode(10);

function skipWorktreeStateFiles() {
    let raw = '';
    try { raw = git('ls-files', '-v'); } catch { return []; }
    const out = [];
    for (const line of raw.split(LF_CODE)) {
        if (!line.startsWith('S ')) continue;
        const rel = line.slice(2).trim();
        if (rel && isStateFile(rel)) out.push(rel);
    }
    return out;
}

function stashRefToken(ref) {
    return String(ref || '').trim().split(/\s+/)[0] || '';
}

// Вернуть на место НЕОТСЛЕЖИВАЕМЫЕ файлы, которые `--stash` спрятал перед операцией.
// Они лежат в третьем родителе стэша (`-u`), поэтому `git show <ref>^3:<путь>` достаёт
// ровно байты владельца. Существующий файл не перезаписываем: если апстрим завёл свой
// файл с тем же путём, копия владельца остаётся в стэше.
function restoreStashedUntracked(ref, paths) {
    const restored = [];
    const token = stashRefToken(ref);
    if (!token || !Array.isArray(paths) || !paths.length) return restored;
    for (const rel of paths) {
        const abs = path.join(REPO, rel);
        if (fs.existsSync(abs)) continue;
        try {
            const bytes = execFileSync('git', ['show', `${token}^3:${rel}`],
                { cwd: REPO, maxBuffer: 16 * 1024 * 1024 });
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, bytes);
            restored.push(rel);
        } catch { /* в этом стэше пути нет — оставляем как есть */ }
    }
    return restored;
}

function dropStash(ref) {
    const token = stashRefToken(ref);
    if (!token) return false;
    try { git('stash', 'drop', token); return true; } catch { return false; }
}

function stashPaths(paths, label, includeUntracked) {
    try {
        const args = ['stash', 'push', '-m', label];
        if (includeUntracked) args.push('-u');
        git(...args, '--', ...paths);
        // Ссылка на только что созданную запись. Пусто = git решил, что прятать
        // нечего (например файл вернулся к HEAD между проверкой и стэшем).
        let ref = '';
        try { ref = git('stash', 'list', '--format=%gd %gs', '-1'); } catch { }
        return { ok: true, ref };
    } catch (e) {
        return { ok: false, ref: '', error: (e.stderr || e.stdout || e.message || '').toString().trim() };
    }
}

// Возвращает { ok, output, preserved, blocking, stashed, stashRef, error }.
// blocking непустой → pull не делали, мешают правки кода.
//
// opts.stashBlocking = true → правки кода не блокируют обновление: они уходят в
// `git stash` (по путям), pull проходит, в ответе стоят `stashed` и `stashRef`.
// Это то, что раньше умел ТОЛЬКО update.sh, из-за чего кнопка в дашборде
// оказывалась глупее батника и запирала человека (21.08, разбор в
// docs/ + Debug Reference). Теперь умеет один код на всех вызывающих.
//
// Почему stash, а НЕ `reset --hard`: stash обратим и мы про него говорим, а reset
// выбрасывает и незапушенные коммиты. Автоматически такое делать нельзя — остаётся
// последним средством в CLI (update.sh), из UI не предлагается.
function pullSafe(opts = {}) {
    return protectedOperation(() => pullSafeInner(opts));
}

function pullSafeInner(opts = {}) {
    const stashBlocking = !!opts.stashBlocking;
    const pull = () => git('pull', '--ff-only', '--no-edit');
    const empty = { ok: false, output: '', preserved: [], blocking: [], stashed: [] };
    // 🔴 Незавершённую операцию проверяем ДО pull, а не по его ошибке. Иначе причина
    // приезжает чужими словами (сырой текст git'а или «история разошлась») и человек
    // чинит не то. Замер и разбор - у `pendingOperation`.
    const op = pendingOperation();
    if (op.any) {
        return { ...empty, unfinished: true, unmerged: op.unmerged, error: unfinishedMessage(op) };
    }
    try {
        return { ok: true, output: pull(), preserved: [], blocking: [], stashed: [] };
    } catch (e1) {
        const msg = (e1.stderr || e1.stdout || e1.message || '').toString();
        // Свои коммиты — не «грязное дерево»: переезжают наверх апстрима, см.
        // rebaseOntoUpstream. Конфликт откатывается целиком и уходит кодом 4.
        if (isDiverged(msg)) return rebaseOntoUpstream(msg, opts);
        if (!/would be overwritten|local changes/i.test(msg)) {
            return { ...empty, error: msg.trim() };
        }
        const dirty = dirtyFiles();
        const untracked = parseUntracked(msg);
        // Скрытые skip-worktree файлы состояния добавляем вручную: git их не показывает
        // в diff, но pull на них спотыкается (см. skipWorktreeStateFiles).
        const hidden = skipWorktreeStateFiles();
        const stateDirty = [...new Set(dirty.filter(f => isStateFile(f) && !PROACTIVE_STATE_SET.has(f)).concat(hidden))];
        const resettable = stateDirty;
        // Апстрим завёл тир-карту, а у человека уже лежит своя (её создал дашборд, пока
        // файла не было в репо). Это ровно тот же случай, что грязная трекаемая карта:
        // содержимое в память → убрать с пути → pull → вписать назад.
        const untrackedState = untracked.filter(isStateFile);
        const blockingDirty = dirty.filter(f => !isStateFile(f));
        const blockingUntracked = untracked.filter(f => !isStateFile(f));
        const blocking = blockingDirty.concat(blockingUntracked);

        let stashed = [], stashRef = '';
        if (blocking.length) {
            if (!stashBlocking) {
                return { ...empty, blocking, untracked: blockingUntracked, error: msg.trim() };
            }
            const label = `git-pull-safe auto-stash ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}`;
            const st = stashPaths(blocking, label, blockingUntracked.length > 0);
            if (!st.ok) {
                return { ...empty, blocking, error: st.error || 'git stash не удался' };
            }
            stashed = blocking.slice();
            stashRef = st.ref;
        }
        if (!resettable.length && !untrackedState.length && !stashed.length) {
            return { ...empty, error: msg.trim() };
        }

        const backup = new Map();
        for (const f of resettable.concat(untrackedState)) {
            try { backup.set(f, fs.readFileSync(path.join(REPO, f), 'utf8')); } catch { }
        }
        let output;
        try {
            if (resettable.length) { clearSkipWorktree(resettable); checkoutFiles(resettable); }
            // Untracked git'у не откатить — файла нет ни в индексе, ни в HEAD. Убираем
            // сами, только уже сняв копию в память (строчкой выше), иначе это потеря.
            for (const f of untrackedState) {
                if (backup.has(f)) { try { fs.unlinkSync(path.join(REPO, f)); } catch { } }
            }
            output = pull();
        } catch (e2) {
            const m2 = (e2.stderr || e2.stdout || e2.message || '').toString().trim();
            // Грязь уже снята — если под ней была разошедшаяся история, переезд
            // своих коммитов пойдёт по чистой ветке (состояние вернём ниже).
            const rebased = isDiverged(m2) ? rebaseOntoUpstream(m2, opts) : null;
            const restored = [];
            for (const [f, content] of backup) {
                try { fs.writeFileSync(path.join(REPO, f), content, 'utf8'); restored.push(f); } catch { }
            }
            // Правки уже в стэше — обязаны сказать, где они, иначе выглядит как потеря.
            if (rebased) {
                const outerRestored = (rebased.ok || rebased.rebaseConflict) && stashRef
                    ? restoreStashedUntracked(stashRef, blockingUntracked) : [];
                const rebasedStashed = Array.isArray(rebased.stashed) && rebased.stashed.length
                    ? rebased.stashed : stashed;
                const leftStashed = rebasedStashed.filter(f => !outerRestored.includes(f));
                if (outerRestored.length && !leftStashed.length) dropStash(stashRef);
                return {
                    ...rebased,
                    preserved: [...new Set(restored.concat(rebased.preserved || []))],
                    stashed: leftStashed,
                    stashRef: leftStashed.length ? (rebased.stashRef || stashRef) : '',
                    restoredUntracked: [...new Set((rebased.restoredUntracked || []).concat(outerRestored))],
                };
            }
            return {
                ...empty, preserved: restored, stashed, stashRef,
                diverged: isDiverged(m2) || undefined,
                error: m2,
            };
        }
        const preserved = [];
        for (const [f, content] of backup) {
            try { fs.writeFileSync(path.join(REPO, f), content, 'utf8'); preserved.push(f); } catch { }
        }
        const restoredUntracked = restoreStashedUntracked(stashRef, blockingUntracked);
        const leftStashed = stashed.filter(f => !restoredUntracked.includes(f));
        if (restoredUntracked.length && !leftStashed.length) dropStash(stashRef);
        return {
            ok: true, output, preserved, blocking: [], stashed: leftStashed,
            stashRef: leftStashed.length ? stashRef : '', restoredUntracked,
        };
    }
}

// Грязь для moveTo (панель «Версии»): только `git diff --name-only HEAD`, без
// union с diff-files. Разница против dirtyFiles(): diff-files ловит фантомную
// CRLF-грязь свежего checkout'а (нормализация `.gitattributes`), и для `git pull`
// это честно — pull об неё ДЕЙСТВИТЕЛЬНО спотыкается. Для `reset --hard` фантом
// безвреден: реальных правок в файле нет, reset просто перепишет его. Считать
// такой файл «мешающими правками» = пугать человека списком файлов, которые он
// не трогал (живой случай — свежий клон, тест 04.09).
function dirtyRealFiles() {
    let raw = '';
    try { raw = git('diff', '--name-only', 'HEAD'); } catch { return []; }
    return raw.split('\n').map(f => f.trim()).filter(Boolean);
}

// ─── Панель «Версии» (04.09): список коммитов и перестановка на выбранный ────
//
// Кейс, из которого это выросло: владелец откатился руками (`git reset`), снёс два
// незапушенных коммита агента, «запушил» — push молча упал. Откат стал кнопкой в
// дашборде, и у кнопки те же гарантии, что у pullSafe: state-файлы спасены и
// вписаны назад, грязный код — блокер (или stash по подтверждению), untracked
// не трогаем. GitHub панель не трогает: люди с него скачивают, и плохая версия
// у них лечится коммитом-фиксом вперёд, а не стиранием истории.

// Список для UI. Референс origin/master — ЛОКАЛЬНЫЙ ref (обновляется fetch'ем):
// сеть здесь не трогаем, «Проверить обновление» обновляет ref само.
// Лог берём по ДВУМ точкам (HEAD + origin/master): после отката HEAD позади, и
// лог только по нему прятал бы от человека новые коммиты, которые он срезал.
function listCommits(n = 30) {
    n = Math.max(1, Math.min(100, parseInt(n, 10) || 30));
    const fmt = '%H%x1f%h%x1f%ad%x1f%an%x1f%s%x1e';
    const logArgs = ['log', '-n', String(n), '--date-order', '--date=short', `--pretty=format:${fmt}`];
    let raw = '';
    try { raw = git(...logArgs, 'HEAD', 'origin/master'); }
    catch { try { raw = git(...logArgs, 'HEAD'); } catch { } }
    const commits = raw.split('\x1e').map(r => r.replace(/^\s+/, '')).filter(Boolean).map(rec => {
        const [sha, short, date, author, subject] = rec.split('\x1f');
        return { sha, short, date, author, subject };
    });
    const refShort = (ref) => { try { return git('rev-parse', '--short', ref); } catch { return ''; } };
    return {
        commits,
        head: refShort('HEAD'),
        headFull: (() => { try { return git('rev-parse', 'HEAD'); } catch { return ''; } })(),
        origin: refShort('origin/master'),
        originFull: (() => { try { return git('rev-parse', 'origin/master'); } catch { return ''; } })(),
        dirty: dirtyRealFiles(),
    };
}

// Переставить рабочую копию на коммит — откат и «вперёд до origin/master» одна
// операция: reset --hard до sha. Возвращает { ok, output, preserved, blocking,
// stashed, stashRef, backupRef, already, error }.
//
// backupRef — страховка главного грабля 04.09: если reset срезает коммиты,
// которых нет на origin (существуют в единственной копии), перед операцией
// ставим тег backup/pre-rollback-<ts> (конвенция тега backup/pre-dashboard-dedup).
// Тег локальный: наружу не уезжает, но git reflog после чистки уже не спасает,
// а тег — да.
function moveTo(sha, opts = {}) {
    return protectedOperation(() => moveToInner(sha, opts));
}

function moveToInner(sha, opts = {}) {
    const empty = { ok: false, output: '', preserved: [], blocking: [], stashed: [] };
    let full = '';
    try { full = git('rev-parse', '--verify', `${String(sha).trim()}^{commit}`); }
    catch { return { ...empty, error: `коммит не найден: ${sha}` }; }
    if (opts.fetch) {
        try { git('fetch', 'origin'); }
        catch (e) { return { ...empty, error: `git fetch не прошёл (сеть?): ${(e.stderr || e.message || '').toString().trim()}` }; }
    }
    let cur = '';
    try { cur = git('rev-parse', 'HEAD'); } catch { }
    if (full === cur) return { ...empty, ok: true, already: true };

    // Грязь та же, что у pullSafe, но меряем «честно» (dirtyRealFiles — без
    // CRLF-фантомов, см. комментарий там): state-файлы спасём, код — блокер или
    // stash. Untracked reset --hard не трогает в принципе, в списке блокеров их
    // быть не может — не как у pull, где merge спотыкается и о них.
    const dirty = dirtyRealFiles();
    const resettable = dirty.filter(f => isStateFile(f) && !PROACTIVE_STATE_SET.has(f));
    const blocking = dirty.filter(f => !isStateFile(f));
    let stashed = [], stashRef = '';
    if (blocking.length) {
        if (!opts.stashBlocking) {
            return { ...empty, blocking, can_stash: true };
        }
        const label = `git-pull-safe pre-checkout stash ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}`;
        const st = stashPaths(blocking, label, false);
        if (!st.ok) return { ...empty, blocking, error: st.error || 'git stash не удался' };
        stashed = blocking.slice();
        stashRef = st.ref;
    }

    // Незапушенные коммиты, которые срежет reset: пометить до операции.
    // Тег переиспользуем, если он уже смотрит на этот же коммит — иначе три клика
    // «откатить» подряд оставляют три тега на одну и ту же работу и список тегов
    // превращается в мусор.
    let backupRef = '';
    try {
        const doomed = git('log', '--oneline', `${full}..HEAD`, '--not', 'origin/master');
        if (doomed.trim()) {
            const headSha = git('rev-parse', 'HEAD');
            let existing = '';
            for (const tag of git('tag', '-l', 'backup/pre-rollback-*').split('\n').map(s => s.trim()).filter(Boolean)) {
                try { if (git('rev-parse', `${tag}^{commit}`) === headSha) { existing = tag; break; } } catch { }
            }
            if (existing) backupRef = existing;
            else {
                const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
                backupRef = `backup/pre-rollback-${ts}`;
                git('tag', '-f', backupRef, 'HEAD');
            }
        }
    } catch { /* origin/master нет — проверку пропускаем, reset всё равно пойдёт */ }

    const backup = new Map();
    for (const f of resettable) {
        try { backup.set(f, fs.readFileSync(path.join(REPO, f), 'utf8')); } catch { }
    }
    let output;
    try {
        if (resettable.length) { clearSkipWorktree(resettable); checkoutFiles(resettable); }
        output = git('reset', '--hard', full);
    } catch (e2) {
        const m2 = (e2.stderr || e2.stdout || e2.message || '').toString().trim();
        const restored = [];
        for (const [f, content] of backup) {
            try { fs.writeFileSync(path.join(REPO, f), content, 'utf8'); restored.push(f); } catch { }
        }
        return { ...empty, preserved: restored, stashed, stashRef, backupRef, error: m2 };
    }
    const preserved = [];
    for (const [f, content] of backup) {
        try { fs.writeFileSync(path.join(REPO, f), content, 'utf8'); preserved.push(f); } catch { }
    }
    return { ok: true, output, preserved, blocking: [], stashed, stashRef, backupRef };
}

module.exports = { REPO, LOCAL_STATE_FILES, isStateFile, pullSafe, pendingOperation, listCommits, moveTo };

if (require.main === module) {
    // --stash: правки кода не блокируют, а уходят в git stash. Тот же режим, что
    // жмёт кнопка в дашборде после подтверждения — одна реализация на всех.
    const wantStash = process.argv.includes('--stash');
    const r = pullSafe({ stashBlocking: wantStash });
    if (r.ok) {
        if (r.output) console.log(r.output);
        if (r.preserved.length) console.log(`локальные настройки сохранены: ${r.preserved.join(', ')}`);
        if (r.stashed.length) {
            console.log(`правки кода спрятаны в git stash: ${r.stashed.join(', ')}`);
            if (r.stashRef) console.log(`  ${r.stashRef}`);
            console.log('  вернуть: git stash pop  (если апстрим менял тот же файл — будет конфликт, разрешить руками)');
        }
        process.exit(0);
    }
    if (r.stashed && r.stashed.length) {
        console.error(`ВНИМАНИЕ: правки уже в git stash (${r.stashed.join(', ')}), но pull не прошёл.`);
        if (r.stashRef) console.error(`  ${r.stashRef}`);
        console.error('  вернуть: git stash pop');
    }
    if (r.preserved && r.preserved.length) {
        console.error(`локальные настройки возвращены на место: ${r.preserved.join(', ')}`);
    }
    if (r.blocking.length) {
        const newFiles = new Set(r.untracked || []);
        console.error('Обновлению мешает локальное состояние рабочей копии:');
        for (const f of r.blocking) console.error(`  ${f}${newFiles.has(f) ? '   (новый файл, не в git — апстрим завёл такой же)' : ''}`);
        console.error('Откати их (git checkout -- <файл>), сохрани (git stash)');
        console.error('или запусти с --stash, чтобы спрятать их автоматически.');
        process.exit(3);
    }
    console.error(r.error || 'git pull не удался');
    // Отдельные коды для вызывающих (hub.js, скрипты), которым нельзя доезжать до
    // `reset --hard origin/master`. По 4 он выбросил бы ровно те свои коммиты, из-за
    // которых pull и не прошёл; по 5 - не начинался бы вовсе, репозиторий стоит посреди
    // незавершённой операции. По 1 (нет сети, не репо) грубая починка допустима.
    process.exit(r.unfinished ? 5 : r.diverged ? 4 : 1);
}
