import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMapFixture } from './fixtures/map-cli.mjs';

const fixture = `<!doctype html><main><h1>Route calculator</h1>
<label>Town <input id="town"></label>
<label>Travel <select id="mode"><option value="bike">Bicycle</option><option value="rail">Rail</option></select></label>
<button type="button" id="preview">Preview</button>
<section id="view"></section>
<section><h2>North</h2><button type="button" onclick="display('Northern')">Details</button></section>
<section><h2>South</h2><button type="button" onclick="display('Southern')">Details</button></section>
<script>
function display(message){
 const item=document.createElement('h2');item.textContent=message;
 document.querySelector('#view').replaceChildren(item);
 fetch('/record/'+encodeURIComponent(message));
}
document.querySelector('#preview').onclick=()=>display(
 document.querySelector('#town').value+' '+document.querySelector('#mode').value);
</script></main>`;
const plan = {publicLocal:true,steps:[
  {type:'fill',target:'Town',value:'Bath'},
  {type:'select',target:'Travel',value:'rail'},
  {type:'click',target:'Preview',expect:'Bath rail'},
  {type:'read',target:'Bath rail',expect:'Bath rail'}
]};

test('live map: CLI → Manager → Chrome, single dispatch, fresh choices, no raw bypass', {timeout:120000},async t=>{
  const {url,records,call,ops} = await startMapFixture(t,fixture);
  const begin = ['ops','begin',url,'--profile','Map lab','--goal','Preview the rail route'];
  await call(begin,{plan:{publicLocal:true,steps:[{type:'click',target:'Submit',expect:'Success'}]}},'INVALID_MAP_PLAN');
  const first = await call(begin,{plan});
  assert.equal(first.verified,true,JSON.stringify(first).slice(0,1200));
  assert.equal(first.steps.at(-1).text,'Bath rail');
  const view = await ops('map');
  assert.equal(view.current.commandId,first.after);
  assert.ok(view.edges.length>0);
  assert.ok(view.metrics.verifiedReads>=1, JSON.stringify(view.metrics));
  assert.ok(view.metrics.verifiedChanges>=1, JSON.stringify(view.metrics));
  t.diagnostic(JSON.stringify({elapsedMs:first.elapsedMs,metrics:view.metrics}));
  await ops('execute',{after:'open-page',plan},'MAP_HEAD_CHANGED');
  await ops('command',{kind:'control',payload:{action:'resume'}},'MAP_PLAN_REQUIRED');
  await ops('command',{kind:'browse',payload:{actions:[{type:'click',target:{selector:'#preview'}}]}},'MAP_PLAN_REQUIRED');
  const pending = await ops('execute',{after:first.after,plan:{publicLocal:true,steps:[
    {type:'click',target:'Details',expect:'Southern'}
  ]}});
  assert.equal(pending.status,'choice-required',JSON.stringify(pending));
  const south = pending.choices.find(c=>c.context==='South');
  assert.ok(south,JSON.stringify(pending.choices));
  const choice = {after:pending.after,ref:south.ref};
  await ops('choose',{...choice,ref:'r9999'},'MAP_HEAD_CHANGED');
  const done = await ops('choose',choice);
  assert.equal(done.verified,true,JSON.stringify(done));
  await ops('choose',choice,'MAP_HEAD_CHANGED');
  assert.deepEqual(records,['Bath rail','Southern']);
  assert.equal((await ops('stop')).status,'stopped');
  await ops('map',undefined,'MAP_UNAVAILABLE');

  // A goal alone discovers a scene. Competing Agents cannot both advance it.
  const opened = await call(begin);
  assert.equal(opened.after,'open-page');
  const race = await Promise.all([1,2].map(()=>ops('execute',{after:opened.after,plan},null)));
  assert.equal(race.filter(r=>r.verified).length,1,JSON.stringify(race));
  assert.ok(race.some(r=>['MAP_HEAD_CHANGED','MAP_BUSY'].includes(r.error?.code)));
  assert.deepEqual(records,['Bath rail','Southern','Bath rail']);
  const last = race.find(r=>r.verified);
  const offered = await ops('execute',{after:last.after,plan:{publicLocal:true,steps:[
    {type:'click',target:'Details',expect:'Southern'}
  ]}});
  assert.equal(offered.status,'choice-required',JSON.stringify(offered));
  await ops('takeover');
  await ops('choose',{after:offered.after,ref:offered.choices[0].ref},'MAP_HEAD_CHANGED');
  assert.deepEqual(records,['Bath rail','Southern','Bath rail']);
  await ops('stop');
});
