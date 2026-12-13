'use strict';
// statusline-xingchi-turns.js — сколько «ходов модели» израсходовано в этом диалоге.
//
// Зачем. У Xingchi лимит на диалог: 100-105 ответов модели, затем площадка отвечает
// 400 «当前会话模型已回复 N 轮，达到上限» и просит /compact или /new.
//
// 🔴 Источник цифры - конвертер (`routing/xingchi-turns.json`), а НЕ транскрипт сессии.
// Площадка считает ответы, вошедшие в ТЕКУЩИЙ запрос: после `/compact` история
// заменяется сводкой, и счёт падает. Транскрипт же хранит все прошлые ответы, включая
// выброшенные: на живой сессии он дал 361 против 100 у провайдера.
//
// 🔴 Файл общий на несколько клиентов (Claude Code, Hermes), поэтому цифры лежат картой
// по сессиям. Выбор записи:
//   1. `--key=<id>` - точная сессия (если caller знает свой id);
//   2. `--pick=<последний ответ модели>` - сравниваем `lastAnswer` записи с тем, что
//      клиент реально отправил последним: совпало - это наш диалог. Так статусбар не
//      показывает ходы соседнего клиента (жалоба 13.12.2026);
//   3. иначе `last` - последний записанный.
// Печать: `v1\t<ходы>\t<лимит>` — один split в bash.

const fs = require('node:fs');

const args = process.argv.slice(2);
const flag = name => {
    const hit = args.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : '';
};
const file = args.find(a => !a.startsWith('--')) || '';
const limitArg = Number(flag('limit')) || 105;
const wantKey = flag('key');
const pick = flag('pick');

function out(turns, limit) { process.stdout.write(`v1\t${turns}\t${limit}`); process.exit(0); }

if (!file) out(0, limitArg);
let data;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch { out(0, limitArg); }

const fresh = (row, limit) => {
    const turns = Number(row && row.turns);
    const ageMs = Date.now() - Date.parse((row && row.updatedAt) || '');
    // Запись старше 30 минут считается протухшей: конвертер перезапускали или диалог
    // сменили, и старая цифра ввела бы в заблуждение сильнее, чем её отсутствие.
    if (!Number.isFinite(turns) || turns < 0 || !(ageMs >= 0) || ageMs > 30 * 60_000) return null;
    return { turns, limit: Number(row.limit) || limit };
};

// Формат v1 (старые сборки конвертера): одна цифра на всех - читаем как раньше.
if (data && data.v !== 2) {
    const row = fresh(data, limitArg);
    return row ? out(row.turns, row.limit) : out(0, limitArg);
}

const sessions = (data && data.sessions) || {};
let chosen = null;
if (wantKey && sessions[wantKey]) chosen = sessions[wantKey];
if (!chosen && pick) {
    // Самая свежая запись, чей последний ответ модели совпадает с клиентским.
    let best = null;
    for (const [, row] of Object.entries(sessions)) {
        if (!row || row.lastAnswer !== pick) continue;
        if (!best || Date.parse(row.updatedAt || 0) > Date.parse(best.updatedAt || 0)) best = row;
    }
    chosen = best;
}
if (!chosen && data && data.last && sessions[data.last.key]) chosen = sessions[data.last.key];

const row = fresh(chosen, limitArg);
return row ? out(row.turns, row.limit) : out(0, limitArg);
