#!/usr/bin/env node
// tools/check-xingchi-cache-key.js
//
// Регресс на `prompt_cache_key` в конвертере Xingchi.
//
// Зачем. 14.12.2026 площадка начала отбивать аккаунты кодом 429 с текстом
// «当前账号近期 GPT 缓存命中率过低（低于 55%），已暂停调度» — «процент попаданий
// в кэш GPT ниже 55%, планирование приостановлено». Причина на нашей стороне:
// прокси не передавал `prompt_cache_key`, а по документации OpenAI именно он
// разводит запросы на одну машину кэша (для моделей до GPT-5.6). Без него
// каждый ход диалога мог уезжать на другой узел, и кэш не переиспользовался.
//
// Ключ обязан быть:
//   1) СТАБИЛЬНЫМ внутри диалога — иначе кэш не переиспользуется, и метрика та же;
//   2) РАЗНЫМ между диалогами — иначе чужие префиксы вытесняют друг друга.
// Проверяем оба свойства на настоящем конвертере, а не на копии логики.
//
// Запуск: node tools/check-xingchi-cache-key.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message}`); }
};

// Конвертер — внутренняя функция прокси, а require запустил бы сервер. Берём тело
// функции из исходника и исполняем в песочнице, как это делает check-waf-proof.
const SRC = fs.readFileSync(path.join(__dirname, '..', 'routing', 'xingchi-proxy.js'), 'utf8');

function cutFn(src, head) {
  const start = src.indexOf(head);
  assert.ok(start >= 0, `не найден ${head}`);
  let depth = 0, i = src.indexOf('{', start);
  const from = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}

const helpers = ['function cacheKeyOf(', 'function sessionKeyOf(', 'function convertClaudeToResponses(', 'function stripWindow(',
  'function systemToText(', 'function contentPartsFromClaude(', 'function toolToResponses(',
  'function responsesCallId(', 'function toolResultToText(', 'function reasoningEffortForResponses(',
  'function reqHasImages('].map(h => cutFn(SRC, h)).join('\n\n');

const sandbox = { crypto: require('crypto'), exports: {} };
// Константы модуля берём из исходника как есть — тест обязан видеть настоящие значения.
// Берём только те однострочные КАПСОВЫЕ объявления, что не тянут файловую систему:
// `path`/`os`/`fs` в песочнице нет и не нужны — конвертеру они не требуются.
const constants = (SRC.match(/^const [A-Z][A-Z0-9_]* = .*;$/gm) || [])
  .filter(line => !/\b(path|os|fs|require)\./.test(line))
  .join('\n');
assert.ok(/RESPONSES_MIN_OUTPUT_TOKENS/.test(constants), 'константы не собрались');
const run = new Function('crypto', `${constants}\n${helpers}\n; return { convertClaudeToResponses, sessionKeyOf };`);
const { convertClaudeToResponses, sessionKeyOf } = run(sandbox.crypto);

const claudeRequest = (text) => ({
  model: 'claude-sonnet-4',
  max_tokens: 1024,
  system: 'You are a coding assistant. This system prompt is long and stable.',
  messages: [{ role: 'user', content: [{ type: 'text', text }] }],
});

t('ключ кэша попадает в тело запроса к площадке', () => {
  const req = convertClaudeToResponses(claudeRequest('first question'));
  assert.ok('prompt_cache_key' in req, 'prompt_cache_key не выставлен');
  assert.strictEqual(typeof req.prompt_cache_key, 'string');
  assert.ok(req.prompt_cache_key.length > 0);
});

t('в одном диалоге ключ не меняется от хода к ходу', () => {
  const a = convertClaudeToResponses(claudeRequest('first question'));
  const b = convertClaudeToResponses(claudeRequest('first question'));
  assert.strictEqual(a.prompt_cache_key, b.prompt_cache_key);
});

t('два разных диалога получают разные ключи', () => {
  const a = convertClaudeToResponses(claudeRequest('про рефакторинг парсера'));
  const b = convertClaudeToResponses(claudeRequest('про кэш изображений'));
  assert.notStrictEqual(a.prompt_cache_key, b.prompt_cache_key,
    'одинаковый ключ на разные диалоги вытесняет чужой кэш');
});

t('ключ не зависит от модели — иначе смена тира рвёт кэш', () => {
  const a = convertClaudeToResponses({ ...claudeRequest('same'), model: 'claude-opus-4' });
  const b = convertClaudeToResponses({ ...claudeRequest('same'), model: 'claude-sonnet-4' });
  assert.strictEqual(a.prompt_cache_key, b.prompt_cache_key);
});

t('ключ укладывается в разумную длину и безопасен для заголовка', () => {
  const k = convertClaudeToResponses(claudeRequest('x'.repeat(5000))).prompt_cache_key;
  assert.ok(k.length <= 64, `слишком длинный ключ: ${k.length}`);
  assert.ok(/^[\w:-]+$/.test(k), `небезопасные символы: ${k}`);
});

t('сессия клиента главнее отпечатка текста', () => {
  const req = { headers: { 'x-session-id': 'sess-abc' } };
  const k1 = sessionKeyOf(req, { input: [], instructions: 'sys A' });
  const k2 = sessionKeyOf({ headers: {} }, { input: [], instructions: 'sys A' });
  assert.notStrictEqual(k1, k2);
});

console.log(`check-xingchi-cache-key: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
