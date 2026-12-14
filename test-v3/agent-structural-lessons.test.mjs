import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentSiteSkills, siteSkillScene } from '../src/lib/agent-site-skills.mjs';
import { createStructuralLessons } from '../src/lib/agent-structural-lessons.mjs';
import { normalizeOperationsCommand } from '../src/lib/operations-actions.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';
import { compactObservation } from '../src/runtime/fast-browser.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { removeTestTree } from './test-fs.mjs';

const origin='https://catalog.example.org', profileId='local-user';
const page={url:origin+'/products',pageId:'main',pageVersion:'1:doc:2'};
const targets={
  click:{role:'button',name:'Next page'}, fill:{role:'searchbox',name:'Search'},
  select:{role:'combobox',name:'Filter'}, scroll:{role:'grid',name:'Published books'}
};
function observe(page,kind,first='Book One') {
  const role=kind==='list'?'listitem':'row';
  const items=[{role:kind,name:'Published books'}, {role,name:first,text:first},
    {role,name:'Book Two',text:'Book Two'},targets.click,targets.fill];
  return compactObservation({...page,items:items.map((item,i)=>({...item,ref:'ref-'+i})),total:items.length},{maxChars:6000});
}

async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'etm-structural-'));
  t.after(()=>removeTestTree(dir));
  const file=path.join(dir,'rules.json');
  let time=Date.now();
  const start=()=>createAgentSiteSkills(file,{now:()=>time}).techniques;
  const api=start();
  await api.load();
  return {api,start,read:()=>readFile(file,'utf8'),expire:()=>{time+=7*86400000;}};
}

// Run the real Worker normalizer, proof sampler and command-result path.
// The adapter models only the DOM. No live site or browser is required.
async function committed(t, type='read', kind='table') {
  const state={...page}, operationId='original-task', commandId='confirmed-'+type;
  const authorization={version:1, scope:'profile',resourceIds:['*'],origins:[origin],allowedActions:['*'],accountId:'a'};
  let delivered, changed=false;
  const pageObject={};
  const adapter={
    page:pageObject,meta:async()=>({...state}),
    observe:async()=>{
      const scene=observe(state,kind,changed || type==='read'?'Book One':'Before');
      if(type==='select') Object.assign(scene.items.at(-1),targets.select);
      return scene;
    },
    read:async()=> 'Book One',
    readOutcome:async()=>({pageId:state.pageId,url:state.url,document:'doc',
      checks:[changed?{matched:true,text:'Book One'}:{reason:'different'}]}),
    act:async()=>{ changed=true; state.pageVersion='2:doc:3'; if(type==='scroll') return {moved:true}; },
    dispose:async()=>{}
  };
  const session=createFastSession({page:pageObject,browserAdapter:adapter,input:{operationId,authorization},
    onControl:()=>()=>{}, signal:new AbortController().signal,
    durable:async(event,payload)=>{
      if(event==='command-result') delivered=payload;
      return {authorization,mode:'operations'};
    }});
  t.after(()=>session.dispose());
  const scope={operationId,authorizationVersion:1,pageId:page.pageId,pageVersion:page.pageVersion};
  await session.execute(normalizeOperationsCommand({...scope,kind:'observe',payload:{}}));
  const target=targets[type] || {role:kind==='list'?'listitem':'row',name:'Book One'};
  const value={fill:'my-search-text',select:'my-filter-value',scroll:{y:180}}[type];
  const envelope=normalizeOperationsCommand({...scope,commandId,kind:'browse',payload:{
    actions:[{type,target,...(value && {value})}],
    ...(type!=='read' && {outcome:{id:'expected-result',origin,checks:[{selector:'#record',text:'Book One'}]}})
  }});
  await session.execute(envelope);
  const {localActions,...reply}=delivered;
  assert.equal(reply.status,'confirmed',JSON.stringify(reply));
  return {context:{profileId,...(localActions && {receipt:{...localActions[0],localReceipt:true}})},
    command:{operationId,commandId,envelope,autoLearn:true,learningTask:'task',delivered:true,status:'confirmed',reply}};
}

function landing(kind='table') {
  const other={...page,url:'https://library.example.com/a',pageVersion:'9:other:1'};
  return compactOperationsReply({...other,commandId:'new',status:'confirmed',result:observe(other,kind,'Different title')});
}
function recall(api,r=landing(),owner=profileId,options) {
  api.apply(r,owner,true,options);
  return r.siteTechniques;
}

test('private exact semantic read teaches only a structural method; durable, owner-bound, expiring, deduplicated', async t=>{
  const {api,start,read,expire}=await fixture(t);
  const {context,command}=await committed(t);
  api.record(context,command);
  api.record(context,command);
  await api.flush();
  const raw=await read();
  assert.equal(JSON.parse(raw).structures.length,1);
  assert.doesNotMatch(raw,/example|catalog|Book One|ref-|local-user|confirmed-read|original-task|products/iu);
  const restarted=start();
  await restarted.load();
  assert.deepEqual(recall(restarted),[{pattern:'table',technique:'read-by-row-name',requiresVerification:true,verified:false}]);
  assert.equal(recall(restarted,landing(),'another-user'),undefined);
  assert.equal(recall(restarted,landing('list')),undefined);
  assert.equal(recall(restarted,landing(),profileId,{scope:'main'}),undefined);
  for (const mutate of [
    r=>{r.url=page.url;}, r=>{r.url='http://localhost/a';}, r=>{r.url+='?private';},
    r=>{r.url='https://other.example.org/admin';}, r=>{r.result.loading=true;},
    r=>{r.result.accessBarrier={};}, r=>{r.result.items[1].name='Book Two';},
    r=>{r.result.stability={state:'unstable'};},r=>{r.result.omitted={textCharacters:8};},
    r=>{r.result.items[1].name='[REDACTED]';}, r=>{r.result.items[1].sensitive=true;},
    r=>{r.result.omitted={after:1};},r=>{r.padding='x'.repeat(4000);},r=>{r.siteWarnings=[{}];}
  ]) {
    const r=landing(); mutate(r);
    assert.equal(recall(restarted,r),undefined);
  }
  expire();
  assert.equal(recall(restarted),undefined);
});

test('bounded FIFO excludes malformed stored techniques and never imports foreign instructions',async t=>{
  const state={schemaVersion:1,rules:[]};
  const store={read:async()=>state,update:async change=>change(state)};
  const make=()=>createStructuralLessons(store,Date.now,{siteSkillScene,siteName:s=>s});
  const api=make();
  const {context,command}=await committed(t);
  for(let i=0;i<=64;i++){
    const operationId='op-'+i;
    api.record({...context,profileId:'user-'+i},{...command,operationId,envelope:{...command.envelope,operationId}});
  }
  await api.flush();
  assert.equal(state.structures.length,64);
  assert.equal(recall(api,landing(),'user-0'),undefined);
  state.structures.at(-1).pattern='click-secret-url';
  state.structures.at(-2).instruction='click-secret-url';
  const next=make();
  await next.load();
  assert.equal(recall(next,landing(),'user-64'),undefined);
  assert.deepEqual(recall(next,landing(),'user-63'),[{pattern:'table',technique:'read-by-row-name',requiresVerification:true,verified:false}]);
});

test('failed, ambiguous, unbound and mismatched reads cannot seed structural transfer',async t=>{
  const {api,read}=await fixture(t);
  const original=await committed(t,'read','list');
  for(const change of [
    c=>{c.autoLearn=false;},c=>{c.delivered=false;},c=>{c.collection=true;},
    c=>{c.reply.status='stopped';},c=>{c.reply.readProof.pageVersion='old';},
    c=>{c.reply.readProof.outcome='failed';},c=>{c.reply.readProof.origin='https://other.example.org';},
    c=>{c.reply.result.actions[0].text='Different';},c=>{c.reply.result.observation.items[2].name='Book One';},
    c=>{c.reply.result.observation.pageVersion='changed';},c=>{c.reply.identityStatus.warning=true;},
    c=>{c.envelope.payload.actions[0].effect=true;},c=>{c.reply.result.observation.continuation={offset:1};}
  ]) {
    const {context,command}=structuredClone(original); change(command); api.record(context,command);
  }
  await api.flush();
  assert.equal(JSON.parse(await read()).structures,undefined);
  api.record(original.context,original.command);
  await api.flush();
  assert.equal(recall(api,landing('list'))[0].technique,'read-by-item-name');
});

for (const [type,kind,pattern] of [
  ['click','list','pagination'],['fill','table','filter'],['select','list','filter'],['scroll','grid','scroll-grid']
]) test(type+' requires a new, visible, independently proven record; a similar control alone cannot teach', async t=>{
  const {api,read}=await fixture(t);
  const original=await committed(t,type,kind);
  const challenge=landing(kind);
  if(type==='select') Object.assign(challenge.result.items.at(-1),targets.select);
  for (const change of [
    c=>{c.context.receipt.localReceipt=false;},c=>{c.context.receipt.commandId='other';},
    c=>{c.command.reply.result.outcome.samples=2;},c=>{c.command.reply.result.outcome.resultMatchedBefore=true;},
    c=>{c.command.reply.result.outcome.pageVersion='different';},c=>{c.command.reply.result.outcome.verified=false;},
    c=>{c.command.reply.result.observation.items[1].text='Wrong';},c=>{c.command.envelope.payload.actions[0].effect=true;},
    c=>{c.command.reply.result.observation.items[1].textContinuation={};},
    ...(type==='scroll'?[c=>{c.command.reply.result.actions[0].result.moved=false;}]:[])
  ]) {
    const sample=structuredClone(original); change(sample); api.record(sample.context,sample.command);
  }
  await api.flush();
  assert.equal(JSON.parse(await read()).structures,undefined);
  api.record(original.context,original.command);
  await api.flush();
  assert.doesNotMatch(await read(),/my-search-text|my-filter-value|example|Book One|ref-|local-user|products|expected-result/iu);
  const decoy=structuredClone(challenge);
  decoy.result.items.find(i=>i.role===targets[type].role).disabled=true;
  assert.equal(recall(api,decoy),undefined);
  const [hint]=recall(api,challenge);
  assert.equal(hint.pattern,pattern);
  assert.equal(hint.verified,false);
  assert.equal(hint.requiresVerification,true);
  assert.equal(hint.currentTarget,undefined);
});
