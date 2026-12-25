'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const {EventEmitter} = require('events');
const {createRankReceiver} = require('../routing/lib/rank-receiver');
const {createRankService} = require('../routing/lib/rank-service');
const start = 1800000000000;
const row = {provider:'demo',model:'org/Model-v1',at:start,success:4,failure:1,limit:0,ttft:52,tps:null};
const report = {provider:row.provider,model:row.model,result:'success'};
const mark = {provider:'demo',model:'',note:'Проверено',registration:'open',recommended:true,expiresAt:start+60000};
function temp(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'rank-receiver-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    return dir;
}
function fixture(t) {
    const dir = temp(t);
    let now = start;
    const create = () => createRankReceiver(dir,() => now);
    let store = create();
    t.after(() => store.close());
    function call(id, route, body, admin = false) {
        return store.request(new URL(route,'http://fixture'),id.repeat(64),admin,body);
    }
    return {dir,call,get:() => call('a','/rank')[1],restart() { store.close(); store = create(); },
        advance(ms) { now += ms; store.sweep(); }};
}
test('same interval survives replay, distinct members, reload and expiry', t => {
    const f = fixture(t);
    for (const id of 'aab') assert.deepEqual(f.call(id,'/rank',{rows:[row]}),[200,{ok:true}]);
    assert.deepEqual(f.get().pairs,[]);
    f.call('a','/rank',{rows:[{...row,success:2}]});
    f.call('c','/rank',{rows:[row]});
    f.restart();
    for (const period of ['30m','24h','7d']) {
        const data = f.call('a','/rank?period='+period)[1];
        assert.equal(data.pairs[0].members,3);
        assert.equal(data.pairs[0].success,10);
        assert.doesNotMatch(JSON.stringify(data),/"member"|installId|[abc]{64}/);
    }
    f.advance(7*86400000+1);
    assert.deepEqual(fs.readdirSync(f.dir),[]);
});
test('report threshold per model, one latest per member/provider, independent of sharing', t => {
    const f = fixture(t);
    for (const id of 'aab') f.call(id,'/rank/report',report);
    f.call('c','/rank/report',{...report,model:'other'});
    assert.deepEqual(f.get().reports,[]);
    f.call('c','/rank/report',{...report,result:'paid'});
    assert.deepEqual(f.get().reports,[{provider:'demo',model:row.model,success:2,paid:1,failed:0,closed:0,lastSuccess:start}]);
    f.call('b','/rank/report',{...report,model:'',result:'closed'});
    assert.deepEqual(f.get().reports,[]);
    f.advance(7*86400000+1);
    assert.deepEqual(fs.readdirSync(f.dir),[]);
});
test('three dashboard bridges, opt-in, replay, snapshot cache, roles and expiry', async t => {
    const dir = temp(t);
    let now = start;
    const receiver = createRankReceiver(path.join(dir,'receiver'),()=>now);
    t.after(()=>receiver.close());
    const reads = [];
    function client(id) {
        const service = createRankService({now:()=>now,file:path.join(dir,id+'.json'),
            config:()=>({url:'https://fixture.invalid'}),guard:()=>true,readBody:req=>req.body,
            reply:(_,status,data)=>{assert.equal(status,200); return data;},
            local:{inventory:()=>[{provider:row.provider,models:[row.model]}],
                readBuckets:()=>[{...row,success:9,failure:0}]},
            async request(_,url,method,text) {
                if (method==='GET') reads.push(url);
                if (url==='/gateways') return {status:200,body:'{"ok":true,"items":[]}'};
                const [status,body]=receiver.request(new URL(url,'https://fixture.invalid'),id.repeat(64),id==='a',text?JSON.parse(text):undefined);
                return {status,body:JSON.stringify(body)};
            }});
        return {send:service.send, get:()=>service.handle({method:'GET',url:'/__switch/api/rank?period=7d'}),
            enable:()=>service.handle({method:'POST',url:'/__switch/api/rank/sharing',body:{enabled:true}})};
    }
    const [a,b,c]=['a','b','c'].map(client);
    await Promise.all([a.enable(),b.enable(),c.enable()]);
    now+=300000;
    await a.send(); await b.send();
    assert.deepEqual((await a.get()).pairs,[]);
    await c.send(); await a.send();
    const result=await b.get();
    assert.equal(result.pairs[0].success,27);
    assert.equal(result.currentPairs[0].status,'stable');
    assert.equal(result.admin,false); assert.equal((await a.get()).admin,true);
    assert.ok(!reads.includes('/rank?period=30m'));
    now+=3600000;
    const later=await b.get();
    assert.equal(later.pairs[0].success,27); assert.deepEqual(later.currentPairs,[]);
    fs.writeFileSync(path.join(dir,'receiver','d'.repeat(64)+'.json'),'{');
    now+=60000;
    assert.match((await b.get()).error,/Часть данных/);
});
test('mark admin, scope, server time and expiry', t => {
    const f = fixture(t);
    assert.equal(f.call('a','/rank/mark',mark)[0],403);
    for (const model of ['',row.model,'']) assert.equal(f.call('a','/rank/mark',{...mark,model,updatedAt:1},true)[0],200);
    assert.equal(f.get().marks.length,2);
    assert.equal(f.get().marks[0].updatedAt,start);
    f.advance(60000);
    assert.deepEqual(f.get().marks,[]);
});
test('invalid batch rejected atomically; sensitive and unexpected fields never stored', t => {
    const f = fixture(t);
    for (const extra of [{at:start+300000},{at:start-1},{at:start-8*86400000},{failure:-1},{ttft:Infinity},
        {member:'fake'},{prompt:'private'},{model:'https://private'},{model:'sk-test'},{provider:'custom'},{success:0,failure:0}]) {
        assert.equal(f.call('a','/rank',{rows:[row,{...row,...extra}]})[0],400);
    }
    assert.equal(f.call('a','/rank',{rows:Array(41).fill(row)})[0],413);
    assert.equal(f.call('a','/rank/mark',{...mark,note:'a@b.test'},true)[0],400);
    assert.equal(f.call('a','/rank/report',{...report,model:''})[0],400);
    assert.deepEqual(fs.readdirSync(f.dir),[]);
});
for (const bundled of [false,true]) test(`actual League dispatcher, temporary DATA, bundled=${bundled}`, t => {
    const dir = temp(t);
    const file = require.resolve('../routing/league-receiver');
    const src = (bundled ? require('./bundle-league-rank').bundleReceiver(file) : fs.readFileSync(file,'utf8')).replace(/^#!.*/, '');
    if (bundled) assert.doesNotMatch(src, /require\(['"]\.\/lib\/rank-receiver['"]\)/);
    let handler;
    const fakeRequire = name => {
        if (name === 'http') return {createServer(fn) { handler = fn; return {listen(){}}; }};
        if (name === './lib/rank-receiver') return require('../routing/lib/rank-receiver');
        return require(name);
    };
    const stop = new Function('require','process','__dirname','console',src+'\nreturn () => ranking?.close();')(
        fakeRequire,{env:{DATA:dir},argv:[],on(){}},dir,{log(){},warn(){},error(){}});
    t.after(stop);
    function call(url, token, raw, beforeEnd) {
        const req = Object.assign(new EventEmitter(),{url,method:raw == null?'GET':'PUT',headers:{'x-league-key':token},destroy(){}});
        const res = {writeHead(status){ this.status = status; },end(text){ this.body = JSON.parse(text); }};
        handler(req,res);
        if (raw != null) { req.emit('data',Buffer.from(raw)); beforeEnd?.(); req.emit('end'); }
        return res;
    }
    assert.equal(call('/rank','').status,401);
    function role(role) {
        const tokenHash = require('crypto').createHash('sha256').update('fixture').digest('hex');
        fs.writeFileSync(path.join(dir,'members.json'),JSON.stringify({aaaaaaaaaaaaaaaa:{tokenHash,status:'active',role}}));
    }
    role('member');
    assert.equal(call('/rank','').status,401);
    assert.equal(call('/gateways','fixture').status,200);
    assert.equal(call('/rank/mark','fixture','{"admin":true}').status,403);
    assert.equal(call('/rank','fixture','я'.repeat(13000)).status,413);
    assert.equal(call('/rank','fixture','{').status,400);
    assert.equal(call('/rank?period=x','fixture').status,400);
    role('admin');
    assert.equal(call('/rank','fixture').body.admin,true);
    const raw = JSON.stringify({...mark,expiresAt:Date.now()+60000});
    assert.equal(call('/rank/mark','fixture',raw,() => role('member')).status,403);
    role('admin');
    assert.equal(call('/rank/mark','fixture',raw).status,200);
    assert.equal(call('/rank','fixture').body.marks.length,1);
    assert.deepEqual(call('/gateways','fixture').body.items,[]);
});
