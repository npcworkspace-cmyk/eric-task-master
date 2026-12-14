import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';
import { createSiteWarnings } from '../src/lib/agent-site-warnings.mjs';
import { removeTestTree } from './test-fs.mjs';

test('only a bounded, current, profile-specific digest matches; unrelated checks perform no storage IO', async () => {
  let time = Date.now(), writes = 0, reads = 0;
  const state = {schemaVersion:1,rules:[]};
  const storage = {read:async () => { reads++; return state; },update:async fn => { writes++; fn(state); }};
  const warnings = createSiteWarnings(storage,()=>time);
  await warnings.load();
  const url = 'https://example.org/catalog', profileId = 'qa-profile';
  const data = {pageId:'p',pageVersion:'1:doc:2',url};
  const example = index => {
    const name = 'Book ' + index, role = 'button', commandId = 'cmd-' + index;
    return {operationId:'op',commandId,status:'stopped',delivered:true,
      envelope:{kind:'batch',payload:{browse:true,actions:[{type:'click',target:{role,name},effect:false}]}},
      reply:{commandId,status:'stopped',reason:'TARGET_NOT_ACTIONABLE',pageId:data.pageId,pageVersion:data.pageVersion,
        identityStatus:{scope:'profile'},result:{code:'TARGET_NOT_ACTIONABLE',details:{pointer:'covered',dispatched:false}},
        observation:{...data,items:[{ref:'old',name,role,pointer:'covered'}]}}};
  };
  const match = (index, owner=profileId, changes={}) => {
    const reply = {...data,status:'confirmed',result:{items:[{role:'button',name:'Book '+index,ref:'now'}]},...changes};
    warnings.apply(reply,owner,true);
    return reply.siteWarnings?.[0];
  };
  for (const edit of [c => {c.envelope.payload.browse=false;}, c => {c.delivered=false;},
    c => {c.envelope.payload.actions[0].effect=true;}, c => {c.reply.identityStatus.scope='identity';},
    c => {c.reply.result.details.dispatched=true;}, c => {c.reply.result.delivery={};},
    c => {c.reply.observation.pageVersion='2:new:3';}, c => {c.reply.observation.url+='?private';},
    c => {c.reply.observation.items[0].nameExact=false;}, c => {c.reply.observation.items[0].private=true;}]) {
    const command=example(0); edit(command);
    warnings.record({profileId}, command);
  }
  assert.equal(writes,0);
  for (let i=0; i<129; i++) warnings.record({profileId},example(i));
  warnings.record({profileId},example(128));
  await warnings.flush();
  assert.equal(state.warnings.length,128);
  assert.equal(writes,129);
  assert.equal(match(0),undefined);
  assert.equal(match(128).ref,'now');
  assert.equal(match(128,'other-profile'),undefined);
  assert.equal(match(1,profileId,{padding:'x'.repeat(4000)}),undefined);
  for (const location of [url + '?a',url + '#b',url + '/',url + '2',url.replace('https','http')]) {
    assert.equal(warnings.mayMatch(location),false);
    assert.equal(match(1,profileId,{url:location}),undefined);
  }
  time += 6*3600000;
  assert.equal(match(128),undefined);
  assert.equal(reads,1);
  assert.equal(writes,129);
});

function pair() {
  const origin='https://example.org', url=origin+'/private-catalog';
  const profileId='private-profile', goal='Find a unique book title';
  const pageId='p', pageVersion='1:doc:2', auth=1, operationId='op-1', identityStatus={scope:'profile'};
  const bad={ref:'old-ref',role:'button',name:'Covered',pointer:'covered'};
  const good={ref:'old-other',role:'link',name:'Bookcase'};
  const observation={url,pageId,pageVersion,items:[bad,good]};
  const common={operationId,autoLearn:true,learningTask:'private-task',delivered:true};
  const action={effect:false,type:'click',actionId:'failed',target:{ref:bad.ref}};
  const failure={...common,commandId:'miss',status:'stopped',
    envelope:{kind:'batch',authorizationVersion:auth,payload:{browse:true,actions:[action]}},
    reply:{pageId,pageVersion,identityStatus,commandId:'miss',status:'stopped',observation,reason:'TARGET_NOT_ACTIONABLE',
      result:{code:'TARGET_NOT_ACTIONABLE',details:{pointer:'covered',dispatched:false}}}};
  const after={pageId,pageVersion:'2:new:1',url:origin+'/books'};
  const check={selector:'h1',text:'A private title'};
  const commandId='ok', actionId='arrive', status='confirmed';
  const outcome={id:'check',origin,mode:'change',checks:[check]};
  const success={...common,commandId,status,previousStep:'miss',
    envelope:{kind:'batch',authorizationVersion:auth,pageId,pageVersion,payload:{browse:true,
      actions:[{...action,actionId,target:{ref:good.ref}}],outcome}},
    reply:{...after,commandId,status,identityStatus,result:{actions:[{actionId,status}],
      outcome:{...after,id:outcome.id,mode:'change',checks:[{text:check.text,matched:true}],samples:3,resultMatchedBefore:false,verified:true}}}};
  const receipt={origin,resourceId:url,pageId,pageVersion,authorizationVersion:auth,operationId,commandId,actionId,
    status,kind:'click',effect:false,localReceipt:true,after};
  const context={profileId,goal};
  let time=1000000,writes=0;
  const state={schemaVersion:1,rules:[]};
  const make=()=>createSiteWarnings({read:async()=>state,update:async fn=>{writes++;fn(state);}},()=>time);
  const warnings=make();
  const current={url,pageId:'next',pageVersion:'3:new:4',status,result:{items:[
    {...bad,ref:'new-ref'},{...good,ref:'new-other'}]}};
  const match=(api=warnings,intent=goal,scene=current,options)=> {
    const r=structuredClone(scene);
    api.apply(r,profileId,true,intent,options);
    return r.siteWarnings?.[0];
  };
  return {failure,success,receipt,context,make,warnings,current,match,state,writes:()=>writes,
    advance:ms=>{time+=ms;}};
}

test('compressed misses require fresh, unique alternatives and an adjacent sealed change proof', async()=>{
  const t=pair(), {failure,success,receipt,context,warnings}=t;
  warnings.record(context,failure);
  for(let i=0;i<8;i++){
    const failed=structuredClone(failure);
    failed.commandId=failed.reply.commandId=success.previousStep='failure-'+i;
    warnings.record(context,failed);
  }
  assert.equal(t.writes(),4);
  assert.equal(t.match().misses,4);
  warnings.record({...context,receipt},success);
  await warnings.flush();
  const loaded=t.make();
  await loaded.load();
  assert.equal(t.writes(),5);
  assert.equal(t.state.warnings.length,1);
  assert.doesNotMatch(JSON.stringify(t.state),/old-|private|Bookcase|Covered|Failure-|unique|example\.org|actionId|pageId|resourceId|ref"/iu);
  assert.deepEqual(t.match(loaded).alternative,{ref:'new-other',next:'inspect-candidate',requiresVerification:true});
  assert.equal(t.match(loaded,'other goal').alternative,undefined);
  assert.equal(t.match(loaded,null).alternative,undefined);
  assert.equal(t.match(loaded,context.goal,t.current,{scope:'main'}).alternative,undefined);
  for(const change of [s=>{s.items[1].disabled=true;},s=>{s.items[1].pointer='covered';},
    s=>{s.items.push({...s.items[1],ref:'extra'});},s=>{s.items[1].name='Renamed';},
    s=>{s.omitted={after:1};},s=>{s.search={};},s=>{s.items[1].dataPrivate=true;}]){
    const scene=structuredClone(t.current);
    change(scene.result);
    assert.equal(t.match(loaded,context.goal,scene).alternative,undefined);
  }
  const blocked=structuredClone(failure);
  blocked.commandId=blocked.reply.commandId='second-miss';
  blocked.reply.observation.items[0].role='link';
  blocked.reply.observation.items[0].name='Bookcase';
  blocked.reply.observation.items.pop();
  loaded.record(context,blocked);
  assert.equal(t.match(loaded).alternative,undefined);
  t.advance(6*3600000);
  assert.equal(t.match(loaded),undefined);
});

test('never associate another task, tab, stale page, incomplete verification or uncertain dispatch',()=>{
  for(const edit of [t=>{t.context.goal='new';},t=>{t.context.profileId='other';},t=>{t.success.autoLearn=false;},
    t=>{t.success.operationId='other';},t=>{t.success.learningTask='new';},t=>{t.success.previousStep='detour';},
    t=>{t.success.envelope.authorizationVersion++;},t=>{t.success.reply.identityStatus.warning=true;},
    t=>{t.success.envelope.payload.actions[0].effect=true;},t=>{t.success.reply.result.newTabs=[{}];},
    t=>{t.success.reply.result.delivery={};},t=>{t.success.reply.manualLock=true;},t=>{t.advance(60000);},
    t=>{t.success.reply.result.outcome.samples--;},t=>{t.success.reply.result.outcome.verified=false;},
    t=>{t.success.reply.result.outcome.checks[0].text='Other';},t=>{t.success.reply.result.outcome.resultMatchedBefore=true;},
    t=>{t.receipt.pageVersion='1:old:2';},t=>{t.receipt.pageId='tab';},t=>{t.receipt.after.url+='/other';},
    t=>{t.receipt.resourceId+='/other';},t=>{t.receipt.localReceipt=false;},t=>{t.receipt.status='unknown';},
    t=>{t.success.reply.result.outcome.url+='?private';},t=>{delete t.success.reply.result.outcome;},
    t=>{t.success.reply.result.outcome.mode='state';},t=>{t.success.reply.result.outcome.pageId='other';}]){
    const t=pair();
    t.warnings.record(t.context,t.failure);
    edit(t);
    t.warnings.record({...t.context,receipt:t.receipt},t.success);
    assert.equal(t.writes(),1,String(edit));
    assert.equal(t.match().alternative,undefined);
  }
});

test('an ambiguous read can suggest an independently read heading but never a changed or partial one',()=>{
  for(const drift of ['none','version','text','origin','action','unverified']){
    const t=pair();
    const {failure,success,context,warnings,current}=t;
    const {pageId,pageVersion,url}=failure.reply.observation;
    const origin=new URL(url).origin, target={role:'heading',name:'Two books'}, other={role:'heading',name:'Book Three'};
    failure.envelope.payload.actions=[{type:'read',target,actionId:'failed',effect:false}];
    failure.reply.reason=failure.reply.result.code='AMBIGUOUS_TARGET';
    failure.reply.readProof={outcome:'failed',origin,actionId:'failed',pageId,pageVersion,reason:failure.reply.reason};
    failure.reply.observation.items=[{...target,ref:'old'},{...target,ref:'double'},{...other,ref:'good'}];
    current.result.items=failure.reply.observation.items.map((i,n)=>({...i,ref:'new-'+n}));
    const actionId='read-ok';
    success.envelope.payload={browse:true,actions:[{type:'read',target:other,effect:false,actionId}]};
    const proof={origin,pageId,pageVersion,actionId,outcome:'verified'};
    const result={actions:[{actionId,text:other.name}]};
    Object.assign(success.reply,{pageId,pageVersion,url,readProof:proof,result});
    if(drift==='version')proof.pageVersion='1:doc:3';
    if(drift==='text')result.actions[0].text+=' extra';
    if(drift==='origin')proof.origin='https://other.example';
    if(drift==='action')proof.actionId='wrong';
    if(drift==='unverified')proof.outcome='failed';
    warnings.record(context,failure);
    warnings.record(context,success);
    assert.equal(t.match().alternative?.ref,drift==='none'?'new-2':undefined,drift);
  }
});

test('Chrome: sealed browse warnings follow only current refs; CLI plan and probe stop recommending a known miss', { timeout:90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'etm-warning-test-'));
  const server = http.createServer((req,res) => {
    res.writeHead(200, {'content-type':'text/html; charset=utf-8'});
    if (req.url==='/opening') return res.end('<!doctype html><main><h1>Archive hours</h1></main>');
    res.end('<!doctype html><main><button>Archives</button><button>Library</button><a href="/opening">Opening times</a>' +
      '<h2>Catalog</h2><h2>Catalog</h2>' +
      '<div style="position:relative;width:max-content"><button>Details</button><div style="position:absolute;inset:0;background:#888"></div></div></main>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await removeTestTree(dir);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const start = () => startManager({dataDir:dir,port:0,scope:'project'});
  manager = await start();
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const call = async (args,input) => {
    const {stdout} = await promisify(execFile)(process.execPath,[cli,...args,'--state-dir',dir,'--port',String(manager.address.port),
      ...(input ? ['--input',JSON.stringify(input)] : []),'--json'],{windowsHide:true,timeout:30000});
    return JSON.parse(stdout);
  };
  await call(['profiles','create','WarningsQA']);
  const queries = ['Archives','Library'];
  const open = ['ops','open',origin+'/catalog'];
  const options={autoLearn:true,goal:'Find the archive opening time'};
  const op = await call(open,options);
  assert.equal(op.siteWarnings,undefined);
  const send = (id,kind,payload) => call(['ops','command',id,'--detail','compact'],{kind,payload});
  const browse = (type,target) => send(op.id,'browse',{actions:[{type,target}]});
  const idle = await browse('click',{ref:op.result.observation.items.find(i=>i.name==='Archives').ref});
  assert.equal(idle.result.progress?.reason,'no-visible-transition',JSON.stringify(idle));
  const dup = await browse('read',{role:'heading',name:'Catalog'});
  assert.equal(dup.reason,'AMBIGUOUS_TARGET',JSON.stringify(dup));
  const covered = await browse('click',{role:'button',name:'Details'});
  assert.equal(covered.reason,'TARGET_NOT_ACTIONABLE',JSON.stringify(covered));
  const alternative=await send(op.id,'browse',{actions:[{type:'click',target:{role:'link',name:'Opening times'}}],
    outcome:{id:'arrival',origin,mode:'change',checks:[{selector:'h1',text:'Archive hours'}]}});
  assert.equal(alternative.result?.outcome?.verified,true,JSON.stringify(alternative));
  await call(['ops','stop',op.id]);
  await manager.stop();
  const raw = await readFile(path.join(dir,'agent-site-skills.json'),'utf8');
  assert.doesNotMatch(raw,/Archives|Details|Catalog|WarningsQA|127\.0\.0|\/catalog|opening|commandId|profileId|ref"/iu);
  assert.deepEqual(JSON.parse(raw).warnings.map(w=>w.reason),['no-visible-transition','AMBIGUOUS_TARGET','TARGET_NOT_ACTIONABLE']);
  assert.match(JSON.parse(raw).warnings.at(-1).alternative ?? '',/^[a-f0-9]{64}$/u);
  manager = await start();
  const learned=await call(open,options);
  const suggestion=learned.siteWarnings?.find(w=>w.reason==='TARGET_NOT_ACTIONABLE')?.alternative;
  assert.ok(suggestion?.requiresVerification,JSON.stringify(learned));
  assert.equal(suggestion.ref,learned.result.observation.items.find(i=>i.name==='Opening times').ref);
  await call(['ops','stop',learned.id]);
  const next = await call(open,{openProbe:{queries}});
  assert.equal(next.siteWarnings?.[0].next,'change-route',JSON.stringify(next));
  assert.equal(next.result.observation.matches[0].recommended,undefined);
  const found = await send(next.id,'probe',{queries});
  assert.equal(found.siteWarnings[0].ref,found.result.matches[0].candidates[0].ref);
  assert.equal(found.result.matches[0].recommended,undefined);
  assert.ok(found.result.matches[1].recommended);
  assert.ok(JSON.stringify(found).length <= 4000);
  const plan = await send(next.id,'plan',{queries,outcome:{id:'arrival',origin,checks:[{selector:'h1',text:'Arrival'}]}});
  assert.equal(plan.result.next,'change-route',JSON.stringify(plan));
  assert.equal(plan.result.proof.verified,false);
  assert.equal(plan.siteWarnings[0].ref,plan.result.candidate.ref);
  for (const [query,reason] of [['Catalog','AMBIGUOUS_TARGET'],['Details','TARGET_NOT_ACTIONABLE']]) {
    const result = await send(next.id,'find',{query,exact:true});
    assert.equal(result.siteWarnings?.[0].reason,reason,JSON.stringify(result));
  }
  const other = await send(next.id,'browse',{actions:[{type:'navigate',value:origin+'/other'}]});
  assert.equal(other.siteWarnings,undefined);
  await call(['ops','stop',next.id]);
});
