import assert from 'node:assert/strict';
import test from 'node:test';
import { createApproachTracker } from '../src/lib/agent-approach.mjs';
import { hashSiteSkillName as hash } from '../src/lib/agent-site-skills.mjs';

const source='https://catalog.example.org/', goal='Find the university history';
const link={ref:'r8',name:'Chronology',role:'link',pointer:'offscreen',sameOriginLink:true};
const context={autoLearn:true,goal,version:1,profileId:'local'};

function session(review='accepted'){
  const track=createApproachTracker();
  let n=0;
  const send=(kind,payload,result,version='1:first:1',arrival=false,extra={})=>{
    const base={pageId:'p',pageVersion:version};
    return track('op',context,{previousStep:String(n),commandId:String(++n),learningTask:'task',
      envelope:{kind,payload,authorizationVersion:1,...base}},
      {...base,status:'confirmed',url:arrival?source+'history':source,...(arrival && {pageVersion:'2:last:1'}),result,...extra},
      {approaches:async()=>[{ruleId:'known',status:'active',nameHash:hash(link.name),review}]});
  };
  const scan=(items=[link],patch={},extra={})=>send('find',{role:'link',directory:true},
    {items,search:{from:0,to:8,total:8},partialSearch:false,...patch},'1:first:1',false,extra);
  const finish=async()=>{
    await send('batch',{browse:true,actions:[{type:'click',target:{ref:link.ref},guardLink:true,effect:false}]},{},'1:first:1',true);
    await send('extract',{mode:'article',publicOnly:true},{records:[{type:'heading',level:1,text:'History'}]},'2:last:1',true);
    return send('batch',{browse:true,actions:[{type:'read',target:{role:'heading',name:'History'}}]},{},'2:last:1',true);
  };
  return {scan,finish};
}

test('only an explicitly endorsed unique offscreen item offers scroll, never a learned click source',async()=>{
  const {scan,finish}=session();
  const {hint}=await scan();
  assert.equal(hint.operation,'scroll');
  assert.equal(hint.currentTarget.pointer,'offscreen');
  assert.equal(hint.currentTarget.ref,link.ref);
  assert.ok(!hint.verified && hint.requiresVerification && hint.review==='accepted');
  assert.equal(await finish(),undefined);
  assert.equal(await session(null).scan(),undefined);
  assert.equal((await session('rejected').scan()).hint,undefined);
  for(const item of [{pointer:'covered'},{pointer:'hidden'},{sameOriginLink:false},{disabled:true},{private:true},{dataPrivate:true},{warned:true},{nameExact:false}])
    assert.equal(await scan([{...link,...item}]),undefined);
  assert.equal(await scan([link,{...link,ref:'r9',name:' CHRONOLOGY ',pointer:null}]),undefined);
  assert.equal(await scan([link,{...link,name:'Other'}]),undefined);
  for(const patch of [{partialSearch:true},{accessBarrier:{}},{blockerPanel:{}},{ambiguous:true},
    {blockers:['dialog']},{continuation:{offset:1}},{search:{from:0,to:7,total:8}}])
    assert.equal(await scan([link],patch),undefined);
  assert.equal(await scan([link],{},{siteWarnings:[{ref:link.ref}]}),undefined);
});

test('same-scan footer copy is not a second action; any uncertainty still blocks learning',async()=>{
  const header={...link,pointer:undefined,linkKey:3}, footer={...link,ref:'r9',linkKey:3};
  for(const patch of [null,{pointer:undefined},{pointer:'hidden'},{private:true},{linkKey:4},{window:1},{ref:'r8'},{sameOriginLink:false}]){
    const {scan,finish}=session();
    const response=await scan([{...footer,...patch},header]);
    assert.equal(response?.hint?.currentTarget.ref,patch?undefined:header.ref);
    assert.equal(!!(await finish())?.approach,!patch);
  }
});

test('offscreen refs remain ineligible even alongside visible links until a complete visible rescan',async()=>{
  const visible={...link,pointer:undefined};
  for(const state of ['none','partial','complete']){
    const {scan,finish}=session();
    assert.equal((await scan([link,{...visible,name:'Other',ref:'r3'}])).hint.operation,'scroll');
    if(state==='partial') assert.equal(await scan([visible],{partialSearch:true}),undefined);
    if(state==='complete') assert.equal((await scan([visible])).hint.operation,'inspect-link');
    const proof=await finish();
    if(state==='complete') assert.equal(proof.approach.nameHash,hash(link.name));
    else assert.equal(proof,undefined);
  }
});
