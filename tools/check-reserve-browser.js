'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {chromium} = require('playwright');
const {ORIGIN,snapshotSource,installFixture} = require('./tabs-manager-preview');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reserve-ui-'));
async function run(browser,mobile) {
    const ctx=await browser.newContext({viewport:mobile?{width:393,height:852}:{width:1440,height:920},isMobile:mobile,hasTouch:mobile});
    const record={requests:[],forbidden:[],blockedExternal:[],inputEvents:[],storageWrites:[],unimplemented:[]};
    await installFixture(ctx,snapshotSource(),record,{native:false,initialActive:'fin'});
    const page=await ctx.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const shot=tag=>page.screenshot({path:path.join(dir,(mobile?'phone':'desktop')+'-'+tag+'.png')});
    const init=async()=>{
        await page.goto(ORIGIN+'/');
        await page.waitForFunction(()=>typeof renderGlobalGauge==='function'&&!document.documentElement.classList.contains('tw-boot'));
        await page.evaluate(async mobile=>{
            // The ranking tab enables the dashboard's phone layout.
            if (mobile) showTab('ranking');
            window.reserveFixture = ['agentrouter','freegg','malibu','inferway','kktoken','xingchi'];
            moneySessions=async id=>window.reserveFixture.includes(id)?[{status:'live',balance:60,granted:100}]:[];
            await renderGlobalGauge();
        }, mobile);
        await page.waitForFunction(()=>document.querySelector('#global-energy-toggle')?.textContent.includes('(6)'));
        await page.evaluate(()=>document.getElementById('global-energy').parentElement.scrollIntoView({block:'start'}));
    };
    try {
        await init();
        const toggle=page.locator('#global-energy-toggle'), list=page.locator('#global-energy-list');
        assert.ok(await list.isHidden());
        assert.match(await page.locator('#global-energy').innerText(),/360\.00/);
        await shot('closed');
        await toggle.click();
        assert.ok(await list.isVisible());
        assert.equal(await list.locator(':scope > div').count(),6);
        await shot('open');
        await page.evaluate(async()=>{window.reserveFixture.pop(); await renderGlobalGauge();});
        assert.ok(await list.isVisible());
        assert.equal(await list.locator(':scope > div').count(),5);
        assert.equal(await toggle.getAttribute('aria-expanded'),'true');
        await init();
        assert.ok(await list.isVisible());
        await toggle.click();
        assert.ok(await list.isHidden());
        await page.evaluate(async()=>{window.reserveFixture=[]; await renderGlobalGauge();});
        assert.equal(await toggle.count(),0);
        assert.deepEqual(errors,[]);
        console.log('PASS reserve: collapse, refresh, reload and empty state',mobile?'phone':'desktop');
    } finally {await ctx.close();}
}
(async()=>{
    console.log(dir);
    const browser=await chromium.launch({headless:true});
    try {for (const mobile of [false,true]) await run(browser,mobile);}
    finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
