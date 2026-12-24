'use strict';
// Регресс распознавания исчерпанной квоты (keepalive-proxy.js, rotateReason).
// Живой случай 25.10: Premier отвечает 429 «Сообщения на сегодня закончились (50 на тарифе
// Free…) / Daily message limit reached», формулировки не было ни в одной метке, и ротация
// пула не срабатывала при четырёх живых аккаунтах из шести.
// Проверяем обе стороны: новые фразы ловятся, обычный rate-limit - нет.

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const SRC = path.join(__dirname, '..', 'routing', 'keepalive-proxy.js');
const code = fs.readFileSync(SRC, 'utf8');
const m = code.match(/const OUT_OF_BALANCE_RE = (\/.+\/i);/);
assert.ok(m, 'OUT_OF_BALANCE_RE не найден');
const RE = new Function('return ' + m[1])();
const dead = new Function('return ' + code.match(/const DEAD_KEY_RE = (\/.+\/i);/)[1])();

const live = '{"type":"error","error":{"type":"rate_limit_error","message":"Сообщения на сегодня закончились (50 на тарифе Free; лимит общий с чатом). Обновится в 00:00 по Москве - через 12 ч 32 мин. Больше сообщений - на https://eide.pro/chat. / Daily message limit reached; it resets at 00:00 Moscow time."}}';
assert.ok(RE.test(live), 'живой 429 Premier обязан распознаваться как исчерпанная квота');
assert.ok(!dead.test(live), 'исчерпанная квота не делает аккаунт мёртвым');

// Английская половина той же ошибки по отдельности и русская по отдельности.
assert.ok(RE.test('Daily message limit reached; it resets at 00:00 Moscow time.'), 'английская фраза');
assert.ok(RE.test('Сообщения на сегодня закончились'), 'русская фраза');
assert.ok(RE.test('Сообщения закончились'), 'короткая русская фраза');
assert.ok(RE.test('Your daily free limit (5M tokens) is used up. It resets at 00:00 (UTC+3).'), 'Premier 5M daily free limit');
assert.ok(RE.test('You have used this week\'s allowance'), 'прежняя метка не сломана');

// 23.12.2026: Inferway отвечает 402 billing_error «Payment required. Add credit ..., or switch
// to qwen/qwen4-35b-a3b-uncensored, which has a free daily allowance.» Ни одна прежняя
// формулировка не ловила (ни `daily allowance` без апострофа, ни `Payment required`),
// rotateReason возвращал null, и 402 уезжал клиенту вместо ротации.
const INF_402 = '{"type":"error","error":{"type":"billing_error","message":"Payment required. Add credit at https://inferway.ai/console/billing, or switch to qwen/qwen4-35b-a3b-uncensored, which has a free daily allowance."}}';
assert.ok(RE.test(INF_402), '402 Inferway Payment required / free daily allowance = конец квоты');
assert.ok(!dead.test(INF_402), '402 Inferway - не мёртвый ключ');
assert.ok(!RE.test('Budget pool quota has been exhausted'), 'пул agentrouter по-прежнему не ротируется');

// Обычный rate-limit аккаунт не меняет: иначе ротация зациклится на живом пуле.
for (const s of ['429 Too Many Requests', 'rate limit exceeded, retry after 30s',
    '{"error":{"message":"Too many requests, please slow down"}}']) {
    assert.ok(!RE.test(s), 'рядовой rate-limit не должен считаться исчерпанной квотой: ' + s);
}

// rotateReason обязан продолжать отбирать по статусу: 200 с эхом этой фразы не ротирует.
const rr = code.match(/function rotateReason\(status, buf(?:, headers)?\) \{[\s\S]+?\n\}/);
assert.ok(rr, 'rotateReason не найден');
assert.ok(/if \(status !== 401 && status !== 402 && status !== 403 && status !== 429\) return null;/.test(rr[0]),
    'гейт по статусу на месте');

// 23.12.2026: 402 с подсказкой «switch to <model>, which has a free daily allowance» - это
// отказ ПЛАТНОЙ/исчерпанной модели (нет депозита или кончилась квота этой модели), а не
// конец квоты аккаунта. Ротировать аккаунты нельзя. Подсказка платформы называет то
// qwen4, то qwen3.8 - матчим оборот целиком.
const INF_PAID_MODEL = '{"type":"error","error":{"type":"billing_error","message":"Payment required. Add credit at https://inferway.ai/console/billing, or switch to qwen/qwen4-35b-a3b-uncensored, which has a free daily allowance."}}';
const INF_PAID_MODEL2 = '{"type":"error","error":{"type":"billing_error","message":"Payment required. Add credit at https://inferway.ai/console/billing, or switch to inferway/qwen3.8-27b-uncensored, which has a free daily allowance."}}';
assert.ok(RE.test(INF_PAID_MODEL), '402 формально совпадает с меткой - отвечает rotateReason');
const rrPaid = code.match(/function rotateReason\(status, buf(?:, headers)?\) \{[\s\S]+?\n\}/);
// Проверяем функцию: оба варианта подсказки дают null.
{
    const fn = new Function('RE', 'DEAD', `${rrPaid[0]}; return rotateReason;`)(
        RE, new Function('return ' + code.match(/const DEAD_KEY_RE = (\/.+\/i);/)[1])());
    assert.strictEqual(fn(402, Buffer.from(INF_PAID_MODEL)), null, '402 qwen4-подсказка -> null');
    assert.strictEqual(fn(402, Buffer.from(INF_PAID_MODEL2)), null, '402 qwen3.8-подсказка -> null');
}
console.log(JSON.stringify({ ok: true, tests: 16 }));
