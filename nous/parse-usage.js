'use strict';
// nous/parse-usage.js
//
// Разбор страницы кабинета `/console/usage`: неделя, час и сроки сброса.
//
// Вынесено отдельно, потому что числа нужны в ДВУХ местах:
//   1) `nous/read-usage.js` - разовый чек по запросу из дашборда;
//   2) `nous/open-session.js` - пока окно аккаунта открыто, страница сама может отдать
//      те же цифры, и это единственный способ достать их, когда профиль занят живым
//      Chromium: файл Cookies в этот момент не читается вообще (Permission denied),
//      так что копия профиля остаётся без сессии и кабинет уводит на /login.
//
// Формат кабинета (замер 14.12.2026):
//   This week   $0.50 / $2       Rolling · fully free again in 5d 5h
//   This hour   $0.50 / $0.50    Rolling · fully free again in 24m
// В HTML-разметке те же числа лежат в `aria-valuenow` (микродоллары) и в тексте
// `$0.50<!-- --> <span>/ <!-- -->$2</span>`, поэтому разбираем innerText, а не HTML.

// «This week · $0.42 / $2» + «fully free again in 6d 23h». Суммы в кабинете - ПОТРАЧЕНО
// (в заголовках API наоборот, там remaining).
function parsePlanText(text) {
    const t = String(text || '').replace(/[   ]/g, ' ');
    const money = s => Number(String(s).replace(/[^0-9.]/g, ''));
    // Блок идёт до СЛЕДУЮЩЕЙ подписи «This …», а не «первые 120 символов»: иначе
    // у недели подхватывался срок сброса часа (замер 14.12.2026 на HTML-разметке -
    // неделя получала `46m` от часа).
    const block = (label, nextLabels) => {
        const re = new RegExp(label + '([\\s\\S]*?)(?=' + nextLabels + '|$)');
        const m = re.exec(t);
        if (!m) return null;
        const body = m[1];
        const pair = /\$([0-9]+(?:\.[0-9]+)?)[\s\S]{0,40}?\/[\s\S]{0,20}?\$([0-9]+(?:\.[0-9]+)?)/.exec(body);
        if (!pair) return null;
        const reset = /fully free again in ([^\n]+)/i.exec(body);
        return { spent: money(pair[1]), limit: money(pair[2]), reset: reset ? reset[1].trim() : null };
    };
    return {
        week: block('This week', 'This hour|This day|This month'),
        hour: block('This hour', 'This week|This day|This month'),
    };
}

// Готовый ответ для бэкенда: та же форма, что у `nous/read-usage.js`.
function planToResult(text, readAt) {
    const p = parsePlanText(text);
    if (!p.week || !p.hour) return { ok: false, error: 'на странице не нашёл блок PLAN (вёрстка изменилась?)' };
    return {
        ok: true,
        week: { spent: p.week.spent, limit: p.week.limit },
        hour: { spent: p.hour.spent, limit: p.hour.limit },
        weekReset: p.week.reset,
        hourReset: p.hour.reset,
        readAt: readAt || new Date().toISOString(),
    };
}

module.exports = { parsePlanText, planToResult };
