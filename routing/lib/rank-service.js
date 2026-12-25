'use strict';

// Dashboard bridge. The front door writes local measurements independently of
// this service. Only completed public intervals after opt-in may leave the hub.
const fs = require('fs');
const path = require('path');
const STEP = 300000;
const WEEK = 7 * 86400000;
const floor = t => Math.floor(t / STEP) * STEP;
const periodOf = s => ['30m', '24h', '7d'].includes(s) ? s : '30m';
function publicModels(inventory) {
    return new Map(inventory.filter(p => !['local','custom'].includes(p.provider))
        .map(p => [p.provider, new Set(p.models)]));
}
function publicRows(rows, known) {
    // Keep the outbound schema explicit even if local counters gain new fields.
    return rows.filter(r => known.get(r.provider)?.has(r.model)).map(r => ({
        provider:r.provider, model:r.model, at:r.at, success:r.success, failure:r.failure,
        limit:r.limit, ttft:r.ttft ?? null, tps:r.tps ?? null,
    }));
}
function legacyMarks(gateways, marks) {
    const seen = new Set(marks.filter(m => !m.model).map(m => m.provider));
    return (Array.isArray(gateways?.items) ? gateways.items : []).filter(g => g?.id && !seen.has(g.id))
        .map(g => ({provider:g.id, model:'', note:String(g.note || ''), up:g.up === true,
            registration:'unknown', recommended:false, updatedAt:Date.parse(gateways.updated) || null, expiresAt:null}));
}
function problem(status, message) { return Object.assign(new Error(message), {httpStatus:status}); }

function createRankService({config, request, guard, readBody, reply, pickerSnapshot, now = Date.now,
    file = path.join(__dirname,'..','rank-data','sharing.json'),
    local = require('./rank-local'), aggregate = require('./rank-stats').aggregate}) {
    let consent = null, sending = false, sendError = '', timer;
    try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (s?.version === 1 && Number.isSafeInteger(s.since) && s.since > 0 && typeof s.destination === 'string') consent = s;
    } catch { /* New installation or unreadable preferences: stay local. */ }
    function save(next) {
        fs.mkdirSync(path.dirname(file), {recursive:true});
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(next), {mode:0o600});
        fs.renameSync(tmp, file);
        consent = next;
    }
    function active(c) { return !!(c && consent && consent.destination === c.url); }
    function setSharing(enabled) {
        if (typeof enabled !== 'boolean') throw problem(400,'Нужно подтвердить выбор.');
        const c = config();
        if (enabled && !c) throw problem(503,'Для отправки сводок подключите Лигу.');
        if (!enabled) { consent = null; save(null); }
        else if (!active(c)) save({version:1, destination:c.url, since:Math.ceil(now()/STEP)*STEP, lastSent:null});
        sendError = '';
        return {ok:true,sharing:enabled};
    }
    async function remote(c, resource, payload) {
        if (!c) throw problem(503,'Лига не подключена.');
        let result;
        try { result = await request(c, resource, payload ? 'PUT' : 'GET', payload ? JSON.stringify(payload) : null, {timeoutMs:4500}); }
        catch { throw problem(503,'Нет связи с Лигой.'); }
        if (result.status === 403 || result.status === 401) throw problem(result.status,'Лига отклонила запрос. Проверьте подключение и права.');
        if (result.status === 404) throw problem(503,'На сервере Лиги пока нет рейтинга провайдеров.');
        let data;
        try { data = JSON.parse(result.body); } catch { /* No raw upstream errors in the dashboard. */ }
        if (result.status !== 200 || data?.ok !== true) throw problem(502,'Лига не приняла запрос. Проверьте данные и повторите.');
        return data;
    }
    async function send() {
        if (!consent || sending) return;
        sending = true;
        const token = consent;
        try {
            const c = config();
            if (!active(c)) return;
            const end = floor(now());
            // Short bounded replay covers delayed front door flushes. Receiver
            // replaces intervals by member + provider + model + timestamp.
            const since = Math.max(token.since, end - 3 * STEP);
            if (since >= end) return;
            const rows = local.readBuckets(since).filter(r => r.at >= since && r.at < end);
            if (!rows.length) return;
            const packet = publicRows(rows, publicModels(local.inventory({publicOnly:true,pickerSnapshot})));
            if (!packet.length) return;
            for (let i = 0; i < packet.length; i += 40) {
                if (token !== consent) return;
                await remote(c, '/rank', {rows:packet.slice(i,i+40)});
            }
            if (token === consent) { save({...token,lastSent:now()}); sendError = ''; }
        } catch { if (token === consent) sendError = 'Не удалось отправить сводку. Повтор через 5 минут.'; }
        finally { sending = false; }
    }
    async function snapshot(period) {
        period = periodOf(period);
        const c = config();
        const [community, legacy] = await Promise.allSettled([
            remote(c, '/rank?period=' + period), remote(c, '/gateways'),
        ]);
        const data = community.value;
        let recent = data?.currentPairs;
        if (data && period !== '30m' && !Array.isArray(recent)) {
            // Compatible with receivers predating the combined snapshot.
            recent = await remote(c,'/rank?period=30m').then(r => r.pairs, () => []);
        }
        const generatedAt = now();
        const inventory = local.inventory({pickerSnapshot});
        const rows = local.readBuckets(generatedAt-WEEK);
        const known = publicModels(inventory);
        const approved = publicRows(rows, known);
        const confirmed = new Map();
        for (const r of approved) if (r.success > 0) confirmed.set(`${r.provider}:${r.model}`, {provider:r.provider,model:r.model});
        const marks = (data?.marks || []).filter(m => m.expiresAt > generatedAt);
        const localRows = rows.map(r => ({...r,member:'local'}));
        const currentStats = period === '30m' ? {} : {
            currentPairs:(recent || []).filter(p => known.has(p.provider)),
            currentLocalPairs:aggregate(localRows,'30m',generatedAt,true),
        };
        return {ok:true, generatedAt, period, inventory, pairs:(data?.pairs || []).filter(p => known.has(p.provider)),
            localPairs:aggregate(localRows, period, generatedAt, true), ...currentStats,
            reports:data?.reports || [], marks:marks.concat(legacyMarks(legacy.value,marks)),
            confirmed:[...confirmed.values()], admin:data?.admin === true, online:!!data,
            sharing:active(c), lastSent:active(c) ? consent.lastSent : null,
            preview:approved.sort((a,b) => b.at-a.at).slice(0,3),
            error:community.reason?.message || sendError || (data?.partial ? 'Часть данных Лиги временно недоступна.' : undefined)};
    }
    async function publish(kind, body) {
        const {provider, model = ''} = body;
        const known = publicModels(local.inventory({publicOnly:true,pickerSnapshot}));
        if (!known.has(provider) || (model !== '' && !known.get(provider).has(model))) throw problem(400,'Выберите провайдера и модель из публичного каталога.');
        let payload;
        if (kind === 'report') {
            const {result} = body;
            if (!['success','closed','paid','failed'].includes(result)) throw problem(400,'Неизвестный результат.');
            if (result === 'success' && (!model || !local.readBuckets(now()-WEEK).some(r => r.provider === provider && r.model === model && r.success > 0))) {
                throw problem(400,'За последние 7 дней нет успешного ответа этой модели.');
            }
            payload = {provider,model,result};
        } else {
            const {note,registration,recommended,expiresAt} = body;
            payload = {provider,model,note,registration,recommended,expiresAt};
        }
        await remote(config(), '/rank/'+kind, payload);
        return {ok:true};
    }
    async function handle(req,res) {
        try {
            const url = new URL(req.url,'http://localhost');
            const kind = url.pathname.slice('/__switch/api/rank'.length);
            if (req.method === 'GET' && !kind) return reply(res,200,await snapshot(url.searchParams.get('period')));
            if (req.method !== 'POST' || !['/sharing','/report','/mark'].includes(kind)) throw problem(404,'Нет такой операции рейтинга.');
            if (!guard(req,res)) return;
            const body = await readBody(req,8192);
            if (!body || typeof body !== 'object') throw problem(400,'Нужен JSON.');
            return reply(res,200,kind === '/sharing' ? setSharing(body.enabled) : await publish(kind.slice(1),body));
        } catch (e) {
            const status = e.httpStatus || (e instanceof SyntaxError ? 400 : 500);
            return reply(res,status,{ok:false,error:e.httpStatus ? e.message : 'Не удалось обработать данные рейтинга.'});
        }
    }
    function start() {
        if (!timer) timer = setInterval(send,STEP).unref();
    }
    return {start,handle,send};
}
module.exports = {createRankService};
