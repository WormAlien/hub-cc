'use strict';
// statusline-xingchi-turns.js — сколько «ходов модели» уже израсходовано в диалоге.
//
// Зачем. У Xingchi жёсткий лимит на диалог: 100-105 ответов модели, затем площадка
// отвечает 400 «当前会话模型已回复 N 轮，达到上限» и просит /compact или /new.
//
// 🔴 Источник цифры - конвертер (`routing/xingchi-turns.json`), а НЕ транскрипт сессии.
// Площадка считает ответы, вошедшие в ТЕКУЩИЙ запрос: после `/compact` история
// заменяется сводкой, и счёт падает. Транскрипт же хранит все прошлые ответы, включая
// выброшенные: на живой сессии он дал 361 против 100 у провайдера. Поэтому считает
// xingchi-proxy.js (он видит `input` запроса), а этот скрипт только читает готовое.
//
// Аргументы: <xingchi-turns.json> [limit]. Печать: `v1\t<ходы>\t<лимит>` — один split
// в bash, без JSON-парсера на стороне статусбара.

const fs = require('node:fs');

const file = String(process.argv[2] || '');
const fallbackLimit = Number(process.argv[3]) || 105;

function out(turns, limit) { process.stdout.write(`v1\t${turns}\t${limit}`); process.exit(0); }

if (!file) out(0, fallbackLimit);
let data;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch { out(0, fallbackLimit); }

const turns = Number(data && data.turns);
const limit = Number(data && data.limit) || fallbackLimit;
// Подсказка старше 30 минут считается протухшей: конвертер перезапускали или диалог
// сменили, и старая цифра ввела бы в заблуждение сильнее, чем отсутствие цифры.
const ageMs = Date.now() - Date.parse((data && data.updatedAt) || '');
if (!Number.isFinite(turns) || turns < 0 || !(ageMs >= 0) || ageMs > 30 * 60_000) out(0, limit);
out(turns, limit);
