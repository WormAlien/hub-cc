'use strict';
const assert = require('node:assert/strict');
const { prepareFreeggVision } = require('../routing/lib/freegg-vision.js');
const image = {type:'image_url', image_url:{url:'data:image/png;base64,aGVsbG8='}};
const make = () => ({model:'freegg/gpt-6.1-sol', messages:[{role:'user',content:[image]}], reasoning_effort:'none', stream:false});
const identity = {provider:'freegg',model:'gpt-6.1-sol'};
const before = make();
const result = prepareFreeggVision(before,identity);
assert.equal(result.reasoning_effort,undefined,'FreeGG Sol vision must omit incompatible none');
assert.equal(before.reasoning_effort,'none','caller payload must not be mutated');
assert.deepEqual(result.messages,before.messages);
for (const provider of ['xingchi','agentrouter','openrouter']) {
 const b=make();assert.equal(prepareFreeggVision(b,{provider,model:'gpt-6.1-sol'}),b);
}
for (const model of ['gpt-6.3-astra','gpt-6.2-sol','gpt-6.1-sol-other']) {
 const b=make();assert.equal(prepareFreeggVision(b,{provider:'freegg',model}),b);
}
for (const effort of ['low','high','minimal',undefined]) {
 const b=make();b.reasoning_effort=effort;assert.equal(prepareFreeggVision(b,identity),b);
}
const text=make();text.messages=[{role:'user',content:'text only'}];assert.equal(prepareFreeggVision(text,identity),text);
const astra=make();astra.model='xingchi/gpt-6.3-astra';astra.reasoning_effort='high';assert.equal(prepareFreeggVision(astra,{provider:'xingchi',model:'gpt-6.3-astra'}),astra);
console.log('PASS FreeGG vision none omitted; other providers/models/efforts/text unchanged; input immutable');
