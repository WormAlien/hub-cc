'use strict';

const fs = require('fs');
const path = require('path');
const {aggregate} = require('./rank-stats');
const STEP = 300000, WEEK = 7 * 86400000;
const fail = (code, error) => [code, {ok:false, error}];
const invalid = () => fail(400, 'invalid_payload');
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(k => names.includes(k));
const privateText = /(?:https?:|www\.|@|\b(?:sk-|ghp_|bearer\s)|[a-f0-9]{32,}|[\x00-\x1f\x7f<>])/i;
function pair(r, optional) {
    return typeof r.provider === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(r.provider)
        && !['local','custom','localhost'].includes(r.provider) && !privateText.test(r.provider)
        && (optional && r.model === '' || typeof r.model === 'string' && r.model.length <= 256
            && /^[a-z0-9][a-z0-9_.:+-]*(?:\/[a-z0-9][a-z0-9_.:+-]*)*$/i.test(r.model)
            && !privateText.test(r.model));
}
function bucket(r, now) {
    return fields(r, ['provider','model','at','success','failure','limit','ttft','tps']) && pair(r, false)
        && Number.isSafeInteger(r.at) && r.at % STEP === 0 && r.at >= now - WEEK && r.at <= now
        && [r.success,r.failure,r.limit].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000)
        && r.success + r.failure + r.limit > 0
        && [r.ttft,r.tps].every(n => n === null || Number.isFinite(n) && n >= 0 && n <= 3600000);
}

// One private file per server-derived pseudonym. Synchronous read/replace in the
// receiver's single event loop keeps a batch atomic, including after a replay.
function createRankReceiver(dir, clock = Date.now) {
    fs.mkdirSync(dir, {recursive:true, mode:0o700});
    // One shared, role-free snapshot per period. A successful write, a time
    // boundary or an expired annotation ends its lifetime, whichever comes first.
    const cache = new Map();
    function save(id, data) {
        const file = path.join(dir, id + '.json');
        const tmp = file + '.tmp';
        try {
            fs.writeFileSync(tmp, JSON.stringify(data), {mode:0o600});
            fs.renameSync(tmp, file);
            cache.clear();
        } catch (e) {
            try { fs.unlinkSync(tmp); } catch {}
            throw e;
        }
    }
    function load(id, now) {
        const file = path.join(dir, id + '.json');
        let data;
        try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (e) { if (e.code === 'ENOENT') return []; throw e; }
        if (!Array.isArray(data)) throw new Error('invalid rank store');
        const live = data.filter(r => id === 'marks' ? r.expiresAt > now : r.at >= now - WEEK);
        if (live.length !== data.length) {
            if (live.length) save(id, live);
            else { fs.unlinkSync(file); cache.clear(); }
        }
        return live;
    }
    function members() {
        return fs.readdirSync(dir).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).map(f => f.slice(0,-5));
    }
    function sweep() {
        const now = clock();
        for (const id of ['marks', ...members()]) {
            try { load(id, now); } catch { console.warn('rank: unreadable file during cleanup'); }
        }
    }
    const timer = setInterval(() => {
        try { sweep(); } catch { console.warn('rank cleanup failed'); }
    }, 3600000).unref();

    function snapshot(period, admin, now) {
        if (!['30m','24h','7d'].includes(period)) return fail(400, 'invalid_period');
        const hit = cache.get(period);
        if (hit && now >= hit.data.generatedAt && now < hit.until) return [200,{...hit.data,admin}];
        let until = Math.min(now + 60000, (Math.floor(now/STEP)+1)*STEP);
        let partial = false;
        const rows = [], groups = new Map();
        for (const member of members()) {
            let file;
            try { file = load(member,now); }
            catch { partial = true; continue; }
            for (const r of file) {
                until = Math.min(until,r.at+WEEK+1);
                if (!r.result) { rows.push({...r, member}); continue; }
                const {provider, model, result, at} = r;
                const key = provider + '/' + model;
                if (!groups.has(key)) groups.set(key, new Map());
                groups.get(key).set(member, {provider, model, result, at});
            }
        }
        const reports = [];
        for (const group of groups.values()) {
            if (group.size < 3) continue;
            const {provider,model} = group.values().next().value;
            const summary = {provider,model,success:0,closed:0,paid:0,failed:0,lastSuccess:null};
            for (const {result,at} of group.values()) {
                summary[result]++;
                if (result === 'success') summary.lastSuccess = Math.max(summary.lastSuccess || 0, at);
            }
            reports.push(summary);
        }
        const marks = load('marks',now);
        for (const m of marks) until = Math.min(until,m.expiresAt);
        const data = {ok:true,generatedAt:now,partial,pairs:aggregate(rows,period,now,false),reports,marks};
        if (period !== '30m') {
            const recent = cache.get('30m');
            if (recent && now >= recent.data.generatedAt && now < recent.until) {
                data.currentPairs = recent.data.pairs;
                until = Math.min(until,recent.until);
            } else {
                data.currentPairs = aggregate(rows,'30m',now,false);
                cache.set('30m',{until,data:{ok:true,generatedAt:now,partial,pairs:data.currentPairs,reports,marks}});
            }
        }
        cache.set(period,{until,data});
        return [200, {...data,admin}];
    }
    function request(url, member, admin, body) {
        if (typeof member !== 'string' || !/^[a-f0-9]{64}$/.test(member)) return fail(401, 'unauthorized');
        const now = clock();
        if (body === undefined) return snapshot(url.searchParams.get('period') ?? '30m', admin === true, now);
        if (url.pathname === '/rank/mark') {
            if (admin !== true) return fail(403, 'admin_required');
            if (!fields(body, ['provider','model','note','registration','recommended','expiresAt','updatedAt'])
                || !pair(body,true) || typeof body.note !== 'string' || body.note.length > 500 || privateText.test(body.note)
                || !['open','closed','invite','paid','unknown'].includes(body.registration)
                || typeof body.recommended !== 'boolean' || !Number.isSafeInteger(body.expiresAt)
                || body.expiresAt <= now || body.expiresAt > now + 365 * 86400000) return invalid();
            const marks = load('marks',now).filter(m => m.provider !== body.provider || m.model !== body.model);
            if (marks.length >= 512) return fail(413,'too_many_marks');
            save('marks', [...marks,{...body, updatedAt:now}]);
        } else if (url.pathname === '/rank/report') {
            if (!fields(body,['provider','model','result']) || !pair(body,body.result !== 'success')
                || !['success','closed','paid','failed'].includes(body.result)) return invalid();
            const data = load(member,now).filter(r => !r.result || r.provider !== body.provider);
            if (data.filter(r => r.result).length >= 128) return fail(413,'too_many_reports');
            save(member,[...data,{...body,at:now}]);
        } else {
            if (!fields(body,['rows']) || !Array.isArray(body.rows) || !body.rows.length) return invalid();
            if (body.rows.length > 40) return fail(413,'too_many_rows');
            if (!body.rows.every(r => bucket(r,now))) return invalid();
            const key = r => r.result ? 'report/' + r.provider : `${r.at}/${r.provider}/${r.model}`;
            const existing = load(member,now);
            const data = new Map(existing.map(r => [key(r),r]));
            for (const r of body.rows) data.set(key(r),r);
            // A busy member must still be able to send current data when the
            // week fills up. Preserve reports and retain the newest intervals.
            const reports = [], intervals = [];
            for (const r of data.values()) (r.result ? reports : intervals).push(r);
            if (intervals.length > 8192) intervals.sort((a,b)=>b.at-a.at).length = 8192;
            const next = [...reports,...intervals];
            if (next.length !== existing.length || next.some((r,i) => r !== existing[i] &&
                !Object.keys(r).every(k => r[k] === existing[i][k]))) save(member,next);
        }
        return [200,{ok:true}];
    }
    return {request, sweep, close:() => clearInterval(timer)};
}
module.exports = {createRankReceiver};
