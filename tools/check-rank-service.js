'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createRankService} = require('../routing/lib/rank-service');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'rank-bridge-'));
const file = path.join(dir,'opt-in.json');
async function test() {
    const step = 300000;
    let now = step * 5000000 + 1;
    const row = {provider:'alpha', model:'open', success:2, failure:0, limit:1, ttft:150, tps:42, at:now-1};
    const rows = [row];
    const puts = [];
    let c = {url:'https://fixture.invalid'};
    let failures = false;
    const opts = {file, config:()=>c, now:()=>now, readBody:req=>req.body, reply:(_,status,data)=>({status,data}), guard:req=>!req.forbidden,
        local:{inventory:()=>[{provider:'alpha',label:'Alpha',models:['open','unused'],access:'ready'}],readBuckets:since=>rows.filter(r=>r.at>=since)},
        async request(_,url,verb,text) {
            if (failures) throw new Error('private details');
            if (verb === 'PUT') puts.push([url,JSON.parse(text)]);
            if (url === '/rank/mark') return {status:403};
            return {status:200,body:JSON.stringify(url === '/gateways' ? {ok:true,items:[{id:'alpha',up:true}]} : {ok:true,pairs:[],marks:[],reports:[]})};
        }};
    let s = createRankService(opts);
    const get = () => s.handle({url:'/__switch/api/rank?period=bad',method:'GET'});
    const post = (kind,body,forbidden) => s.handle({url:'/__switch/api/rank/'+kind,method:'POST',body,forbidden});
    const a = (await get()).data;
    assert.equal(a.period,'30m'); assert.equal(a.sharing,false); assert.equal(a.localPairs[0].success,2);
    assert.equal(a.marks[0].up,true); assert.deepEqual(a.confirmed,[{provider:'alpha',model:'open'}]);
    await s.send(); assert.equal(puts.length,0);
    assert.equal(await post('sharing',{enabled:true},true),undefined);
    assert.equal((await post('sharing',{enabled:1})).status,400);
    assert.equal((await post('sharing',{enabled:true})).status,200);
    s = createRankService(opts);
    now += step;
    await s.send(); assert.equal(puts.length,0,'pre-consent data stays local');
    rows.push({...row,at:now-1,internal:'private details'}, {...row,at:now-1,model:'alias'}, {...row,at:now-1,provider:'custom'});
    now += step;
    await s.send(); assert.deepEqual(puts,[['/rank',{rows:[{...row,at:now-step-1}]}]]);
    assert.equal((await get()).data.lastSent,now);
    c = {url:'https://changed.invalid'}; await s.send(); assert.equal(puts.length,1);
    await post('sharing',{enabled:false}); s = createRankService(opts);
    await s.send(); assert.equal(puts.length,1);
    assert.equal((await post('report',{provider:'alpha',model:'unused',result:'success'})).status,400);
    assert.equal((await post('report',{provider:'alpha',model:'alias',result:'success'})).status,400);
    const report = {provider:'alpha',model:'open',result:'success'};
    assert.equal((await post('report',{...report,other:'secret'})).status,200);
    assert.deepEqual(puts[1],['/rank/report',report]);
    assert.equal((await post('mark',{provider:'alpha'})).status,403);
    failures = true;
    const b = (await get()).data;
    assert.equal(b.online,false); assert.ok(b.localPairs.length); assert.ok(!JSON.stringify(b).includes('private details'));
    c = null; assert.equal((await post('sharing',{enabled:true})).status,503);
    console.log('PASS rank-service: offline fallback, consent, persistence, privacy, reports and access');
}
test().finally(()=>{fs.rmSync(file,{force:true}); fs.rmdirSync(dir);});
