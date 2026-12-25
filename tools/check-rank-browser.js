'use strict';
// Full dashboard, ephemeral Chromium contexts. Block all live network, including
// indirect provider requests, and send rank requests through the real bridge.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {ORIGIN,snapshotSource,installFixture} = require('./tabs-manager-preview');
const {aggregate} = require('../routing/lib/rank-stats');
const {createRankService} = require('../routing/lib/rank-service');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'rank-ui-'));
const model = 'gpt-5.5';
const now = Math.floor(Date.now()/300000)*300000;
const inventory = [
    ['agentrouter','AgentRouter','ready'], ['freegg','FreeGG','ready'], ['demo','Demo','none'],
    ['hollow','Hollow','empty'], ['inferway','Inferway','unknown'], ['malibu','Malibu','ready'],
    ['xpeach','XPeach','ready'], ['openpool','OpenPool','unknown'],
].map(([provider,label,access],index)=>({provider,label,access,models:index===7?[]:[model,'gemini-3-pro','claude-opus-4-6']}));
const rows = inventory.slice(0,6).flatMap(({provider},i)=>[1,2,3,4,5].map(member=>({
    provider,model,at:now-300000,success:i===4?0:12,failure:i===4?8:i===5?3:i===1&&member===1?1:0,
    limit:0,ttft:1100+i*260,tps:58-i*4,member:String(member)
})));
const recent = rows.slice();
for (let h=1;h<24;h++) {
    for (const [i,r] of recent.entries()) {
        const x=(h+Math.floor(i/5)*3)%19;
        if (x!==16) rows.push({...r,at:now-h*3600000,success:x===8?0:8,failure:x===8?7:x===2?2:0});
    }
}
for (const r of recent.slice(0,5)) rows.push({...r,model:'claude-opus-4-6',success:6,failure:2});
for (const r of recent.slice(0,5)) {
    rows.push({...r,model:'gemini-3-pro',success:9,failure:1},{...r,model:'deepseek-v3',success:7,failure:3},
        {...r,model:'mistral-large',success:8,failure:2},{...r,model:'qwen-coder',success:17,failure:3});
    rows.push({...r,model:'deepseek-v3',at:now-7200000,success:0,failure:8});
    rows.push({...r,model:'gemini-3-pro',at:now-10800000,success:8,failure:0});
}
const marks = [{provider:'demo',model:'',registration:'open',recommended:true,note:'Условия проверены сегодня',updatedAt:now,expiresAt:now+86400000}];
const reports = [{provider:'demo',model,success:8,closed:0,failed:0,paid:0,lastSuccess:now-3600000}];
async function run(browser, mobile) {
    const name = mobile?'phone':'desktop';
    const ctx = await browser.newContext({viewport:mobile?{width:393,height:852}:{width:1440,height:920},isMobile:mobile,hasTouch:mobile});
    const record = {requests:[],forbidden:[],blockedExternal:[],inputEvents:[],storageWrites:[],unimplemented:[]};
    await installFixture(ctx,snapshotSource(),record,{native:false,initialActive:'fin'});
    const events = [], errors = [];
    let online = true;
    const service = createRankService({file:path.join(dir,name+'.json'),now:()=>now,
        config:()=>online?{url:'https://mock.invalid'}:null,guard:()=>true,readBody:req=>req.body,
        reply:(_,status,json)=>({status,json}),local:{inventory:()=>inventory,readBuckets:()=>[
            {...rows[0],success:26,tps:583000},{...rows[0],model:'gemini-3-pro',success:15,failure:9},
            {...rows[0],model:'failed-model',success:0,failure:15,tps:null},
            {...rows[0],provider:'freegg',success:32,tps:114000}]},
        request:async(_,url,method,body)=>{
            if (method==='PUT') events.push({url,body:JSON.parse(body)});
            const period = new URL(url,ORIGIN).searchParams.get('period');
            return {status:200,body:JSON.stringify({ok:true,pairs:aggregate(rows,period,now),marks,reports,admin:true})};
        }});
    await ctx.route(ORIGIN+'/__switch/api/rank**',async route=>{
        const r = route.request(); const url = new URL(r.url());
        const result = await service.handle({url:url.pathname+url.search,method:r.method(),body:r.postDataJSON()});
        await route.fulfill(result);
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(6500);
    page.on('pageerror',e=>errors.push(e.message));
    const root = page.locator('#provider-rank');
    const shot = async tag=>page.screenshot({path:path.join(dir,name+'-'+tag+'.png')});
    try {
        await page.goto(ORIGIN+'/');
        await page.waitForFunction(()=>typeof showTab==='function'&&!document.documentElement.classList.contains('tw-boot'));
        await page.locator('.nav-btn[data-tab="ranking"]').click();
        await root.getByText('AgentRouter',{exact:false}).first().waitFor();
        await page.evaluate(()=>document.fonts.ready);
        await page.waitForFunction(()=>{
            const r=document.querySelector('.pr-cards .pr-row').getBoundingClientRect();
            return r.top >= 0 && r.bottom <= innerHeight;
        });
        await shot('overview');
        assert.deepEqual(events,[]);
        assert.ok(await root.evaluate(el=>el.scrollWidth<=el.clientWidth+2),'panel must fit the viewport');
        assert.ok(!(await root.innerText()).includes('XPeach'));
        const first=root.locator('article[data-provider="agentrouter"]');
        assert.deepEqual(await first.locator('.pr-top button').evaluateAll(list=>list.map(b=>b.dataset.model)),[model,'gemini-3-pro','qwen-coder','mistral-large','claude-opus-4-6']);
        const histories = await first.locator('.pr-top .pr-history').evaluateAll(list=>list.map(el=>Array.from(el.children,c=>c.className)));
        assert.equal(histories.length,5);
        assert.ok(histories.every(h=>h.length===24));
        assert.notDeepEqual(histories[0],histories[1]);
        const equalCards = async selector=>{
            const boxes=await root.locator(selector).evaluateAll(cards=>cards.map(card=>({
                height:card.offsetHeight,width:card.offsetWidth,
                inset:Math.round(card.getBoundingClientRect().bottom-card.querySelector('.pr-actions').getBoundingClientRect().bottom)
            })));
            assert.ok(boxes.length>1);
            for (const key of ['height','width','inset']) assert.ok(Math.max(...boxes.map(b=>b[key]))-Math.min(...boxes.map(b=>b[key]))<=1,JSON.stringify(boxes));
        };
        if(!mobile) await equalCards('.pr-cards .pr-row');
        assert.equal(await first.locator('.pr-rest button').count(),0);
        await first.locator('.pr-rest summary').click();
        const sixth = first.locator('.pr-rest [data-model="deepseek-v3"] .pr-history');
        await sixth.waitFor();
        assert.equal(await sixth.locator('span').count(),24);
        assert.ok(await sixth.locator('.pr-down').count()>0);
        await shot('expanded');
        await first.getByText('deepseek-v3').click();
        assert.equal(await root.locator('.pr-query').inputValue(),'deepseek-v3');
        await root.locator('.pr-query').fill('');
        assert.equal(await root.locator('.pr-cards .pr-row').count(),6);
        assert.equal(await root.locator('.pr-other .pr-row').count(),0);
        const unrated=root.locator('.pr-unrated > summary');
        assert.match(await unrated.innerText(),/Без рейтинга \(2\)/);
        const bar=root.locator('.pr-history').first();
        assert.equal(await bar.locator('span').count(),24);
        assert.equal(await bar.textContent(),'');
        assert.equal(await bar.evaluate(el=>new Set(Array.from(el.children,n=>getComputedStyle(n).backgroundColor)).size),4);
        await unrated.click();
        await root.locator('.pr-other [data-provider="openpool"]').first().waitFor();
        const xp=root.locator('.pr-other article[data-provider="xpeach"]');
        assert.match(await xp.innerText(),/Только в каталоге/);
        assert.doesNotMatch(await xp.innerText(),/Есть доступ|Для подключения|100%/);
        await unrated.click();
        await page.waitForFunction(()=>!document.querySelector('.pr-other .pr-row'));
        const search = root.locator('input[type="search"]').first();
        await search.fill('Inferway');
        await root.getByText('Inferway',{exact:false}).first().waitFor();
        assert.equal(await root.locator('.pr-row').count(),1);
        await search.fill('OPUS 4');
        assert.equal(await root.locator('.pr-row').count(),1);
        assert.match(await root.locator('.pr-row').innerText(),/claude-opus-4-6/);
        await shot('search');
        await root.locator('.pr-suggest .pr-chip').first().click();
        assert.equal(await search.inputValue(),'claude-opus-4-6');
        assert.equal(await root.locator('.pr-suggest .pr-chip').count(),0);
        await search.fill('gpt');
        await root.locator('.pr-suggest .pr-chip').first().click();
        assert.equal(await search.inputValue(),model);
        assert.equal(await root.locator('.pr-row').count(),6);
        await root.locator('.pr-toggle').click();
        await root.locator('.pr-filter').selectOption('connect');
        assert.equal(await root.locator('.pr-row').count(),1);
        await root.locator('.pr-filter').selectOption('all');
        await root.locator('.pr-sort').selectOption('tps');
        await root.locator('.pr-direction').click();
        await root.locator('.pr-row[data-provider="agentrouter"] .pr-more').click();
        await root.locator('.pr-detail').waitFor();
        await shot('detail');
        await root.locator('.pr-report').click();
        await root.locator('[name=result]').selectOption('success');
        await root.locator('[name=fresh]').check();
        const submit = async () => {
            await root.locator('dialog [type=submit]').click();
            await root.locator('dialog').waitFor({state:'hidden'});
            await page.waitForFunction(()=>!document.querySelector('.pr-live').textContent.includes('Обновляем'));
        };
        await submit();
        assert.equal(events[0].body.result,'success');
        await root.locator('.pr-admin').click();
        await root.locator('[name=note]').fill('Только для теста');
        await submit();
        assert.equal(events[1].body.note,'Только для теста');
        await root.locator('.pr-sharing').click();
        await root.locator('dialog pre').waitFor();
        await submit();
        await root.getByText('Выключить отправку').click();
        await root.getByText('Настроить отправку').waitFor();
        await root.locator('.pr-period').selectOption('24h');
        await page.waitForFunction(()=>!document.querySelector('.pr-live').textContent.includes('Обновляем'));
        await root.locator('.pr-cards .pr-row[data-provider="agentrouter"] .pr-open').click();
        await page.locator('[data-tab-content="agentrouter"].active').waitFor();
        assert.equal(await page.locator('#ranking-viewport').count(),0);
        assert.equal(record.forbidden.filter(r=>r.path.includes('model-tests')).length,0);
        online = false;
        await page.evaluate(()=>showTab('ranking'));
        await root.getByText(/Лига не подключена|локальн|Мои данные|свои данные/i).first().waitFor();
        assert.equal(await root.locator('.pr-cards .pr-row').count(),0);
        assert.equal(await root.locator('.pr-local .pr-row').count(),2);
        await root.locator('.pr-query').fill('');
        await root.locator('.pr-toggle').click();
        if (!mobile) {
            await equalCards('.pr-local .pr-row');
            assert.ok(await root.locator('.pr-local').evaluate(grid=>grid.clientWidth-grid.lastElementChild.getBoundingClientRect().right+grid.getBoundingClientRect().left<2));
        }
        const local=root.locator('.pr-local');
        const breakdown=local.locator('article[data-provider="freegg"] .pr-breakdown');
        assert.equal(await breakdown.isVisible(),!mobile);
        assert.match(await breakdown.textContent(),/Успешно32/);
        assert.match(await breakdown.textContent(),/Первый токен/);
        assert.equal(await local.locator('[data-provider="agentrouter"] .pr-top button').count(),3);
        assert.equal(await local.locator('[data-provider="freegg"] .pr-top button').count(),1);
        assert.match(await local.innerText(),/0\/15/);
        assert.doesNotMatch(await local.innerText(),/Каталог/);
        assert.doesNotMatch(await root.locator('.pr-local').innerText(),/583|114/);
        assert.match(await root.locator('.pr-local').innerText(),/У меня/);
        assert.ok(await root.locator('.pr-unrated').isVisible());
        await shot('offline');
        if (!mobile) {
            await page.setViewportSize({width:1248,height:960});
            await equalCards('.pr-local .pr-row');
            await shot('two-providers');
        }
        const rest=local.locator('article[data-provider="freegg"] .pr-rest');
        await rest.locator('summary').click();
        await rest.getByText('claude-opus-4-6').click();
        assert.equal(await search.inputValue(),'claude-opus-4-6');
        assert.deepEqual(errors,[]);
        console.log(`PASS ${name}: navigation, overview, search, offline, ${events.length} explicit actions`);
    } catch(e) { await shot('error'); console.error(errors,(await root.innerText()).slice(0,540)); throw e; }
    finally { await ctx.close(); }
}
(async()=>{
    console.log('Screenshots:',dir);
    const browser = await chromium.launch({headless:true});
    try {for (const mobile of [false,true]) await run(browser,mobile);}
    finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
