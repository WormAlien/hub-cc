#!/usr/bin/env node
// tools/check-xingchi-chat.js
//
// Регресс на chat-ветку конвертера Xingchi: `/v1/chat/completions` → `/v1/responses`.
//
// Зачем ветка появилась. Площадка принимает только Responses; клиенты вроде
// Hermes (chat_completions), OpenCode и curl получали 404, хотя квота на аккаунтах
// есть. Второй диалект добавлен 17.12.2026 по образцу публичного релея
// vlelyavin/xingchi-proxy, но на нашем конвертере и с нашими правилами:
//   • стрим у апстрима всегда (площадка режет не-стрим);
//   • `prompt_cache_key` стабилен в диалоге (площадка банит за низкий кэш);
//   • пары function_call/function_call_output чинятся до отправки.
//
// Запуск: node tools/check-xingchi-chat.js
//
// Сам прокси не запускается: как и check-xingchi-cache-key, берём функции из
// исходника и исполняем в песочнице. Никаких сетевых запросов и рестартов.

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message}`); }
};

const SRC = fs.readFileSync(path.join(__dirname, '..', 'routing', 'xingchi-proxy.js'), 'utf8');

function cutFn(src, head) {
  const start = src.indexOf(head);
  assert.ok(start >= 0, `не найден ${head}`);
  // Ищем тело функции после закрывающей `)` её параметров: у createChatEmitter
  // в параметрах есть деструктуризация `{ onTransientFail, onHardFail }`, и
  // наивный поиск первой `{` резал бы по ней.
  let p = src.indexOf('(', start);
  let paren = 0;
  for (; p < src.length; p++) {
    if (src[p] === '(') paren++;
    else if (src[p] === ')') { paren--; if (!paren) { p++; break; } }
  }
  let depth = 0, i = src.indexOf('{', p);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}

const fnHelpers = [
  'function stripWindow(', 'function applyModelMap(', 'function readModelMap(',
  'function responsesCallId(', 'function repairToolPairs(',
  'function chatTextOf(', 'function chatUserParts(', 'function chatToolToResponses(',
  'function chatToolChoiceToResponses(', 'function chatResponseFormatToText(',
  'function convertChatToResponses(', 'function chatCacheKeyOf(',
  'function reqHasImages(', 'function responsesUsageToChat(',
  'function chatFinishReason(', 'function convertResponsesToChat(',
  'function createChatEmitter(',
];
const helpers = fnHelpers.map(h => cutFn(SRC, h)).join('\n\n');
const constants = (SRC.match(/^const [A-Z][A-Z0-9_]* = .*;$/gm) || [])
  .filter(line => !/\b(path|os|fs|require|process)\./.test(line))
  .join('\n');

const sandbox = { crypto: require('crypto'), exports: {} };
const run = new Function('crypto', 'logLine',
  `${constants}\n${helpers}\n; return { convertChatToResponses, chatCacheKeyOf, convertResponsesToChat, createChatEmitter, repairToolPairs };`);
const { convertChatToResponses, chatCacheKeyOf, convertResponsesToChat, createChatEmitter, repairToolPairs } =
  run(sandbox.crypto, () => {});

// ── Конвертер запроса ──

t('system и developer складываются в instructions', () => {
  const { body } = convertChatToResponses({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'system', content: 'Ты — ассистент.' },
      { role: 'developer', content: [{ type: 'text', text: 'Отвечай коротко.' }] },
      { role: 'user', content: 'привет' },
    ],
  });
  assert.strictEqual(body.instructions, 'Ты — ассистент.\n\nОтвечай коротко.');
  assert.deepStrictEqual(body.input, [{ role: 'user', content: [{ type: 'input_text', text: 'привет' }] }]);
});

t('user с картинкой переводится в input_image с data-URL', () => {
  const { body } = convertChatToResponses({
    model: 'gpt-6.3-astra',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'что на фото?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
      ],
    }],
  });
  const content = body.input[0].content;
  assert.strictEqual(content[0].type, 'input_text');
  assert.strictEqual(content[1].type, 'input_image');
  assert.strictEqual(content[1].image_url, 'data:image/png;base64,AAAA');
  assert.strictEqual(content[1].detail, 'high');
});

t('tools чата становятся плоскими function-тулами Responses', () => {
  const { body } = convertChatToResponses({
    model: 'gpt-6.3-astra',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'читать файл',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }],
    tool_choice: { type: 'function', function: { name: 'read_file' } },
  });
  assert.strictEqual(body.tools[0].type, 'function');
  assert.strictEqual(body.tools[0].name, 'read_file');
  assert.strictEqual(body.tools[0].parameters.additionalProperties, false);
  assert.deepStrictEqual(body.tool_choice, { type: 'function', name: 'read_file' });
});

t('tool_calls ассистента и сообщение tool превращаются в пару call/output', () => {
  const { body } = convertChatToResponses({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'user', content: 'прочитай' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'hello' },
    ],
  });
  const call = body.input.find(i => i.type === 'function_call');
  const output = body.input.find(i => i.type === 'function_call_output');
  assert.ok(call && output);
  assert.strictEqual(call.call_id, 'call_1');
  assert.strictEqual(call.arguments, '{"path":"a.txt"}');
  assert.strictEqual(output.call_id, 'call_1');
  assert.strictEqual(output.output, 'hello');
});

t('парная починка: вызов без ответа получает заглушку', () => {
  const { body, changed } = convertChatToResponses({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_x', function: { name: 'shell', arguments: '{}' } }] },
    ],
  });
  assert.strictEqual(changed, true);
  const outputs = body.input.filter(i => i.type === 'function_call_output');
  assert.strictEqual(outputs.length, 1);
  assert.strictEqual(outputs[0].call_id, 'call_x');
  assert.ok(outputs[0].output.includes('cancelled'));
});

t('парная починка: осиротевший tool-вывод уходит текстом, а не 400', () => {
  const { body } = convertChatToResponses({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'user', content: 'go' },
      { role: 'tool', tool_call_id: 'call_gone', content: 'результат' },
    ],
  });
  assert.ok(!body.input.some(i => i.type === 'function_call_output'), 'сирота осталась как output');
  const text = body.input.find(i => i.role === 'user' && i.content.some(p => (p.text || '').includes('Tool output')));
  assert.ok(text, 'текстовая замена не появилась');
});

t('дубликат tool-вывода не пропускается дважды', () => {
  const { body } = convertChatToResponses({
    model: 'm',
    messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'one' },
      { role: 'tool', tool_call_id: 'c1', content: 'two' },
    ],
  });
  const outputs = body.input.filter(i => i.type === 'function_call_output');
  assert.strictEqual(outputs.length, 1);
  assert.strictEqual(outputs[0].output, 'one');
});

t('response_format json_schema переводится в text.format', () => {
  const { body } = convertChatToResponses({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    response_format: { type: 'json_schema', json_schema: { name: 'out', strict: true, schema: { type: 'object' } } },
  });
  assert.deepStrictEqual(body.text, {
    format: { type: 'json_schema', name: 'out', strict: true, schema: { type: 'object' } },
  });
});

t('апстриму всегда stream:true, наружу stream не навязывается', () => {
  const { body } = convertChatToResponses({ model: 'm', stream: false, messages: [{ role: 'user', content: 'x' }] });
  assert.strictEqual(body.stream, true);
});

t('max_completion_tokens уважается и зажат в потолок', () => {
  const a = convertChatToResponses({ model: 'm', max_completion_tokens: 512, messages: [{ role: 'user', content: 'x' }] }).body;
  assert.strictEqual(a.max_output_tokens, 512);
  const b = convertChatToResponses({ model: 'm', max_tokens: 999999, messages: [{ role: 'user', content: 'x' }] }).body;
  assert.strictEqual(b.max_output_tokens, 64000);
  const c = convertChatToResponses({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] }).body;
  assert.strictEqual(c.max_output_tokens, 16);
});

t('reasoning_effort пробрасывается, none/minimal снимаются', () => {
  const a = convertChatToResponses({ model: 'm', reasoning_effort: 'high', messages: [{ role: 'user', content: 'x' }] }).body;
  assert.deepStrictEqual(a.reasoning, { effort: 'high' });
  const b = convertChatToResponses({ model: 'm', reasoning_effort: 'none', messages: [{ role: 'user', content: 'x' }] }).body;
  assert.strictEqual(b.reasoning, undefined);
});

t('картинка поднимает effort до high', () => {
  const { body } = convertChatToResponses({
    model: 'm',
    reasoning_effort: 'low',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }],
  });
  assert.deepStrictEqual(body.reasoning, { effort: 'high' });
});

t('суффикс окна [1m] снят в имени модели', () => {
  const { body } = convertChatToResponses({ model: 'gpt-6.3-astra[1m]', messages: [{ role: 'user', content: 'x' }] });
  assert.strictEqual(body.model, 'gpt-6.3-astra');
});

// ── Ключ кэша ──

t('ключ кэша стабилен в диалоге и разный для разных сессий', () => {
  const req = { headers: { 'x-session-id': 'sess-1' } };
  const { body } = convertChatToResponses({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
  assert.strictEqual(chatCacheKeyOf(req, body), chatCacheKeyOf(req, body));
  assert.notStrictEqual(chatCacheKeyOf(req, body), chatCacheKeyOf({ headers: { 'x-session-id': 'sess-2' } }, body));
  const free = { headers: {} };
  assert.ok(chatCacheKeyOf(free, body).startsWith('xc-'));
  assert.ok(chatCacheKeyOf(req, body).length <= 64);
});

// ── Конвертер ответа ──

t('не-стрим ответ: текст, tool_calls и finish_reason', () => {
  const resp = {
    id: 'resp_1', model: 'gpt-6.3-astra', created_at: 1700000000,
    status: 'completed',
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'Готово' }] },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"a":1}' },
    ],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120,
      input_tokens_details: { cached_tokens: 40 } },
  };
  const chat = convertResponsesToChat(resp, 'fallback');
  assert.strictEqual(chat.object, 'chat.completion');
  assert.strictEqual(chat.choices[0].message.content, 'Готово');
  assert.strictEqual(chat.choices[0].message.tool_calls[0].function.name, 'f');
  assert.strictEqual(chat.choices[0].finish_reason, 'tool_calls');
  assert.strictEqual(chat.usage.prompt_tokens, 100);
  assert.strictEqual(chat.usage.prompt_tokens_details.cached_tokens, 40);
});

t('incomplete по max_output_tokens -> finish_reason length', () => {
  const chat = convertResponsesToChat({
    id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'кусок' }] }],
    usage: { input_tokens: 1, output_tokens: 2 },
  }, 'm');
  assert.strictEqual(chat.choices[0].finish_reason, 'length');
});

// ── Стрим-эмиттер ──

function fakeRes() {
  const out = { status: 0, headers: null, body: '', ended: false, destroyed: false, writableEnded: false };
  return {
    out,
    res: {
      writeHead(status, headers) { out.status = status; out.headers = headers; },
      write(chunk) { out.body += chunk; },
      end() { out.ended = true; out.writableEnded = true; },
      get destroyed() { return out.destroyed; },
      get writableEnded() { return out.writableEnded; },
    },
  };
}

function parseChunks(body) {
  const chunks = [];
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') continue;
    chunks.push(JSON.parse(raw));
  }
  return chunks;
}

function feed(events) {
  const { res, out } = fakeRes();
  const failures = [];
  const emitter = createChatEmitter(res, 'fallback', {
    onTransientFail: info => failures.push(['transient', info]),
    onHardFail: info => failures.push(['hard', info]),
  });
  for (const ev of events) emitter.push(`data: ${JSON.stringify(ev)}\n\n`);
  emitter.finish();
  return { out, failures, chunks: parseChunks(out.body) };
}

t('стрим текста: role в первом чанке, finish_reason stop, [DONE]', () => {
  const { out, chunks } = feed([
    { type: 'response.created', response: { id: 'resp_9', model: 'gpt-6.3-astra', created_at: 1700000000, status: 'in_progress' } },
    { type: 'response.output_text.delta', delta: 'При' },
    { type: 'response.output_text.delta', delta: 'вет' },
    { type: 'response.output_text.done', text: 'Привет' },
    { type: 'response.completed', response: { id: 'resp_9', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5 } } },
  ]);
  assert.strictEqual(out.status, 200);
  assert.ok(out.body.trimEnd().endsWith('data: [DONE]'));
  assert.strictEqual(chunks[0].choices[0].delta.role, 'assistant');
  const text = chunks.map(c => c.choices[0].delta.content || '').join('');
  assert.strictEqual(text, 'Привет', 'хвост продублировался или потерялся');
  const last = chunks[chunks.length - 1];
  assert.strictEqual(last.choices[0].finish_reason, 'stop');
  assert.strictEqual(last.usage.completion_tokens, 5);
});

t('стрим без дельт (только done) всё равно отдаёт полный текст один раз', () => {
  const { chunks } = feed([
    { type: 'response.output_text.done', text: 'целиком' },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  const text = chunks.map(c => c.choices[0].delta.content || '').join('');
  assert.strictEqual(text, 'целиком');
});

t('стрим с tool_call: announce, args-дельты без дублей, finish_reason tool_calls', () => {
  const { chunks } = feed([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"a.txt"}' },
    { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"path":"a.txt"}' },
    { type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '{"path":"a.txt"}' }] } },
  ]);
  const calls = chunks.flatMap(c => c.choices[0].delta.tool_calls || []);
  const announce = calls.find(tc => tc.id);
  assert.ok(announce, 'анонса tool_call нет');
  assert.strictEqual(announce.function.name, 'read_file');
  const args = calls.filter(tc => tc.function && tc.function.arguments).map(tc => tc.function.arguments).join('');
  assert.strictEqual(args, '{"path":"a.txt"}', 'аргументы продублированы или потеряны');
  const last = chunks[chunks.length - 1];
  assert.strictEqual(last.choices[0].finish_reason, 'tool_calls');
});

t('tool_call без дельт добирается из response.completed', () => {
  const { chunks } = feed([
    { type: 'response.completed', response: { status: 'completed', output: [
      { type: 'function_call', call_id: 'call_b', name: 'f', arguments: '{"x":1}' },
    ] } },
  ]);
  const calls = chunks.flatMap(c => c.choices[0].delta.tool_calls || []);
  const args = calls.filter(tc => tc.function && tc.function.arguments).map(tc => tc.function.arguments).join('');
  assert.strictEqual(args, '{"x":1}');
});

t('отказ до контента уходит в onTransientFail/onHardFail, а не в 200', () => {
  const { out, failures } = feed([
    { type: 'response.failed', response: { status: 'failed', error: { code: 'rate_limit_exceeded', message: 'slow down' } } },
  ]);
  assert.strictEqual(out.status, 0, 'заголовки уехали раньше времени');
  assert.strictEqual(failures[0][0], 'transient');
  const second = feed([
    { type: 'response.failed', response: { status: 'failed', error: { code: 'bad_request', message: 'нет' } } },
  ]);
  assert.strictEqual(second.failures[0][0], 'hard');
});

t('обрыв потока без терминала после текста закрывается корректно', () => {
  const { out, chunks } = feed([
    { type: 'response.output_text.delta', delta: 'начало' },
  ]);
  assert.strictEqual(out.status, 200);
  assert.ok(out.ended, 'поток не закрыли');
  assert.strictEqual(chunks[chunks.length - 1].choices[0].finish_reason, 'stop');
});

t('пустой поток без терминала и без контента - честный hard-fail', () => {
  const { out, failures } = feed([
    { type: 'response.created', response: { status: 'in_progress' } },
  ]);
  assert.strictEqual(out.status, 0);
  assert.strictEqual(failures[0][0], 'hard');
});

t('refusal идёт в delta.refusal', () => {
  const { chunks } = feed([
    { type: 'response.refusal.delta', delta: 'не могу' },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  const refusal = chunks.map(c => c.choices[0].delta.refusal || '').join('');
  assert.strictEqual(refusal, 'не могу');
});

console.log(`check-xingchi-chat: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
