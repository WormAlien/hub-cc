'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createUpdateCheck} = require('../routing/lib/dashboard-update-check');

test('concurrent checks, cache, refresh and invalidation; no pull', async () => {
    let now = 1, count = 0, counts = '0\t4';
    const updates = createUpdateCheck({hasGit:()=>true,now:()=>now,git:async (_,args)=>{
        if (args[0]==='fetch') { count++; return ''; }
        if (args[0]==='rev-list') return counts;
        assert.equal(args[0],'rev-parse');
        if (args[1]==='--abbrev-ref') return 'master';
        return (args[1]==='HEAD'?'a':'b').repeat(40);
    }});
    const [a,b] = await Promise.all([updates.check(),updates.check()]);
    assert.equal(a,b); assert.equal(a.data.behind,4); assert.equal(a.data.upToDate,false);
    await updates.check(); assert.equal(count,1);
    counts='3\t0'; assert.equal((await updates.check(true)).data.upToDate,true);
    counts='2\t1'; now+=16*60000;
    assert.equal((await updates.check()).data.diverged,true);
    updates.invalidate(); await updates.check(); assert.equal(count,4);
});
test('offline status contains no git output, invalid version cannot advertise an update',async()=>{
    const fail=createUpdateCheck({hasGit:()=>true,git:async()=>{throw Error('sensitive git error');}});
    const result=await fail.check(); assert.equal(result.status,503);
    assert.doesNotMatch(JSON.stringify(result),/sensitive/);
    let sha='(unknown)';
    const check=createUpdateCheck({hasGit:()=>false,httpUpdate:()=>({localVersion:()=>({sha}),remoteSha:async()=>'c'.repeat(40)})});
    assert.equal((await check.check()).status,503);
    sha='c'.repeat(40); assert.equal((await check.check(true)).data.upToDate,true);
    sha='d'.repeat(40); assert.equal((await check.check(true)).data.upToDate,false);
});

const {chromium} = require('playwright');
const {ORIGIN,snapshotSource,installFixture} = require('./tabs-manager-preview');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const out = fs.mkdtempSync(path.join(os.tmpdir(),'hub-update-ui-'));
console.log('Screenshots:',out);
for (const mobile of [false,true]) test(`dashboard update lifecycle ${mobile?'phone':'desktop'}`,async t=>{
    const browser=await chromium.launch({headless:true});
    t.after(()=>browser.close());
    const ctx=await browser.newContext({viewport:mobile?{width:393,height:852}:{width:1440,height:900},isMobile:mobile,hasTouch:mobile});
    const record={requests:[],forbidden:[],blockedExternal:[],inputEvents:[],storageWrites:[],unimplemented:[]};
    await installFixture(ctx,snapshotSource(),record,{native:false,initialActive:'fin'});
    let revision='bbbbbbbb',current=false;
    await ctx.route(ORIGIN+'/__switch/api/dashboard/update-check**',route=>route.fulfill({json:{method:'git',local:'aaaaaaaa',remote:revision,behind:3,upToDate:current}}));
    const page=await ctx.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(10000);
    const popup=page.locator('#hub-update-notice');
    const badge=page.locator('#hub-update-dot');
    const shot=name=>page.screenshot({path:path.join(out,(mobile?'phone':'desktop')+'-'+name+'.png')});
    await page.goto(ORIGIN+'/');
    await popup.waitFor();
    assert.match(await popup.innerText(),/bbbbbbbb/);
    await shot('notice');
    await page.locator('#hub-update-close').click();
    assert.ok(await popup.isHidden()); assert.ok(await badge.isVisible());
    await page.reload();
    await page.evaluate(()=>HubUpdates.check());
    await badge.waitFor();
    assert.ok(await popup.isHidden());
    revision='cccccccc';
    await page.reload();
    await page.evaluate(()=>HubUpdates.check());
    await page.locator('#hub-update-open').click();
    await page.waitForFunction(()=>document.activeElement.id==='dash-update-card');
    await shot('settings');
    assert.ok(await page.locator('#dash-update-btn').isEnabled());
    assert.ok(await popup.isHidden());
    current=true;
    await page.evaluate(()=>checkDashboardUpdate());
    assert.ok(await badge.isHidden());
    assert.ok(await page.locator('#dash-update-btn').isDisabled());
    assert.equal(record.forbidden.filter(r=>r.path.includes('update-pull')).length,0);
    assert.deepEqual(errors,[]);
});
