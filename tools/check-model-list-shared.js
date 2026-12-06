'use strict';
// Регресс: список моделей вкладки обязан показывать ОПУБЛИКОВАННУЮ модель,
// даже если её нет в живом каталоге провайдера. Иначе чип исчезает вместе с
// тумблером OFF, и выключить модель нечем (AgentRouter/gpt-6.2-astra, 01.12).
//
// Два уровня:
//  1) чистые функции MODEL_PUBLICATION.modelRows/modelBadge/renderModelList
//     в песочнице с подставным document;
//  2) структурная проверка dashboard: ни одна вкладка не держит свою копию
//     цикла по моделям - все идут через общий helper.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const VENDOR = fs.readFileSync(path.join(ROOT, 'routing/vendor/model-publication.js'), 'utf8');
const DASH = path.join(ROOT, 'routing/proxy-dashboard.html');

// Поднимаем vendor-файл в песочнице: DOM минимальный, сеть запрещена.
function sandbox({ publication } = {}) {
    const containers = new Map();
    const makeEl = () => ({
        dataset: {}, innerHTML: '', textContent: '', hidden: false,
        querySelector: () => null, querySelectorAll: () => [], append() {}, appendChild() {},
        addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {},
    });
    const host = makeEl();
    const document = {
        readyState: 'complete',
        body: makeEl(),
        addEventListener() {},
        getElementById: id => (id === 'fixture-list' ? host : null),
        querySelector: selector => (selector === '#fixture-list' ? host : null),
        querySelectorAll: () => [],
        createElement: () => makeEl(),
        createTextNode: text => ({ text }),
    };
    const state = { publication };
    const context = {
        document, window: {}, console,
        MutationObserver: class { observe() {} disconnect() {} },
        fetch: () => Promise.reject(new Error('no network in fixture')),
        queueMicrotask, setTimeout, clearTimeout, AbortSignal, URL, JSON, Object, Array, Math, Date, String, Number, Set, Map,
    };
    context.window = context;
    context.window.addEventListener = () => {};
    context.window.document = document;
    vm.runInNewContext(VENDOR, context);
    return { api: context.window.MODEL_PUBLICATION, host, state };
}

const PUB = {
    providers: ['agentrouter', 'premier'],
    canWrite: true,
    models: [
        { id: 'agentrouter/gpt-6.2-sol', provider: 'agentrouter', model: 'gpt-6.2-sol', published: true },
        { id: 'agentrouter/gpt-6.2-astra', provider: 'agentrouter', model: 'gpt-6.2-astra', published: true },
        { id: 'premier/glm-5.3-flash', provider: 'premier', model: 'glm-5.3-flash', published: true },
    ],
};

test('пропавшая модель остаётся строкой со статусом missing', () => {
    const { api } = sandbox({ publication: PUB });
    const { rows } = api.modelRows({
        provider: 'agentrouter',
        models: [{ id: 'gpt-6.2-sol' }],
        catalog: { ids: new Set(['gpt-6.2-sol']), complete: true },
        published: PUB.models.filter(row => row.provider === 'agentrouter'),
    });
    const ids = rows.map(row => row.id);
    assert.deepEqual(ids, ['gpt-6.2-sol', 'gpt-6.2-astra'], 'astra обязана остаться в списке');
    assert.equal(rows.find(row => row.id === 'gpt-6.2-sol').availability, 'listed');
    assert.equal(rows.find(row => row.id === 'gpt-6.2-astra').availability, 'missing');
});

test('без свежего каталога статус unknown, а не missing', () => {
    const { api } = sandbox({ publication: PUB });
    for (const catalog of [undefined, null, { ids: new Set(['gpt-6.2-sol']), complete: false }, { ids: null, complete: true }]) {
        const { rows } = api.modelRows({ provider: 'agentrouter', models: [{ id: 'gpt-6.2-sol' }], catalog,
            published: PUB.models.filter(row => row.provider === 'agentrouter') });
        assert.equal(rows.find(row => row.id === 'gpt-6.2-astra').availability, 'unknown',
            'недоказанная пропажа не объявляется отсутствием: ' + JSON.stringify(catalog));
    }
});

test('чужие и неопубликованные модели в список не попадают', () => {
    const { api } = sandbox({ publication: { ...PUB, models: PUB.models.map(row =>
        row.id === 'premier/glm-5.3-flash' ? { ...row, published: false } : row) } });
    const { rows } = api.modelRows({
        provider: 'agentrouter', models: [], catalog: { ids: new Set(), complete: true },
        // явный список: publishedFor читает живой снимок Gateway, которого в песочнице нет
        published: [{ id: 'agentrouter/gpt-6.2-sol', provider: 'agentrouter', model: 'gpt-6.2-sol', published: true },
            { id: 'agentrouter/gpt-6.2-astra', provider: 'agentrouter', model: 'gpt-6.2-astra', published: true }],
    });
    assert.deepEqual(rows.map(row => row.id).sort(), ['gpt-6.2-astra', 'gpt-6.2-sol'],
        'в строку идёт bare-id модели провайдера, как и в живой каталог');
});

test('бейдж есть только у недоступной строки', () => {
    const { api } = sandbox({ publication: PUB });
    assert.equal(api.modelBadge('listed'), '');
    assert.match(api.modelBadge('missing'), /Сейчас недоступна/);
    assert.match(api.modelBadge('unknown'), /Доступность не проверена/);
});

test('renderModelList рисует пропавшую строку и гасит выбор, оставляя OFF', () => {
    const { api, host } = sandbox({ publication: PUB });
    const out = api.renderModelList({
        provider: 'agentrouter',
        container: '#fixture-list',
        models: [{ id: 'gpt-6.2-sol' }],
        catalog: { ids: new Set(['gpt-6.2-sol']), complete: true },
        published: PUB.models.filter(row => row.provider === 'agentrouter'),
        active: 'gpt-6.2-sol',
        chipOf: (id, row) => `<span class="mp-chip" data-publication-chip="agentrouter/${id}">`
            + `<span class="mp-choice" data-id="${id}">${id}`
            + `<span data-publication-slot="agentrouter/${id}"></span></span></span>`,
    });
    assert.equal(out.count, 2);
    assert.match(host.innerHTML, /gpt-6\.2-sol/);
    assert.match(host.innerHTML, /gpt-6\.2-astra/);
    assert.match(host.innerHTML, /Сейчас недоступна/);
    assert.match(host.innerHTML, /Сейчас недоступна/);
    assert.match(host.innerHTML, /data-publication-slot="agentrouter\/gpt-6\.2-astra"/,
        'OFF-слот обязан остаться у пропавшей модели');
});

test('decorateChip ставит бейдж и гасит выбор, не трогая живую строку', () => {
    const { api } = sandbox({ publication: PUB });
    const chip = '<span class="mp-chip" data-publication-chip="xingchi/m1">'
        + '<span class="mp-choice">m1<button onclick="pick(1)">📋</button></span>'
        + '<span data-publication-slot="xingchi/m1"></span></span>';

    // Живую строку не трогаем побайтово: лишние обёртки ломают вкладки с своими бейджами.
    assert.equal(api.decorateChip(chip, 'listed'), chip);

    const missing = api.decorateChip(chip, 'missing');
    assert.match(missing, /Сейчас недоступна/);
    assert.match(missing, /<button disabled onclick="pick\(1\)"/, 'выбор погашен');
    assert.match(missing, /data-publication-slot="xingchi\/m1"/, 'OFF-слот остался');
    const choice = missing.slice(missing.indexOf('mp-choice'), missing.indexOf('data-publication-slot'));
    assert.match(choice, /Сейчас недоступна/, 'бейдж внутри .mp-choice, иначе ломается перенос');

    // Пустой ввод не должен доходить до innerHTML как "undefined".
    assert.equal(api.decorateChip('', 'missing'), '');
    assert.equal(api.decorateChip(undefined, 'missing'), '');
});

test('ни одна вкладка не рисует чипы мимо decorateChip', () => {
    const html = fs.readFileSync(DASH, 'utf8');
    const renderers = [...html.matchAll(/async function (render[A-Za-z]*Models)\(/g)].map(m => m[1]);
    assert.ok(renderers.length >= 20, 'ожидались все вкладки, найдено ' + renderers.length);
    const own = [];
    for (const name of renderers) {
        const start = html.indexOf('async function ' + name);
        const slice = html.slice(start, start + 4000);
        // Своя копия цикла допустима (бейджи FREE/PAID, проба живости, кнопка
        // теста), но статус каталога обязан приходить из общего helper'а.
        // Раньше проверялось только `innerHTML = list.map(` - и восемь вкладок
        // с `rows.map` показывали пропавшую модель как живую (xingchi, 02.12).
        if (/modelPublicationChip\(|innerHTML\s*=/.test(slice) && !/decorateChip|renderModelList/.test(slice)) {
            own.push(name);
        }
    }
    assert.deepEqual(own, [], 'вкладки без статуса каталога: ' + own.join(', '));
});

test('helper подключён раньше вкладок и версия URL учитывает кеш', () => {
    const html = fs.readFileSync(DASH, 'utf8');
    assert.match(html, /model-publication\.js\?v=\w+/, 'ассет версионирован, иначе старый immutable-кеш');
    const helper = html.indexOf('/vendor/model-publication.js?v=');
    const firstTab = html.indexOf('/vendor/api-gateway-tab.js');
    assert.ok(helper > 0 && (firstTab === -1 || helper < firstTab), 'helper обязан грузиться первым');
});
