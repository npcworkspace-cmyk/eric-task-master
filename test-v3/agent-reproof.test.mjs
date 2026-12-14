import assert from 'node:assert/strict';
import test from 'node:test';
import { createApproachTracker } from '../src/lib/agent-approach.mjs';

const site='https://museum.example.org', heading='Exhibitions';
const scene=(rev)=>({pageId:'p',pageVersion:'1:detail:'+rev,url:site+'/events'});
const root={pageId:'p',pageVersion:'0:home:1',url:site+'/'};
const info={goal:'Which events are open?',autoLearn:true,version:1,profileId:'qa'};
function sequence(){
  const item={ref:'r3',name:'Tickets',role:'link',sameOriginLink:true,linkKey:1};
  const article=rev=>[{kind:'extract',payload:{mode:'article',publicOnly:true,selector:'body'}},
    {...scene(rev),result:{records:[{type:'heading',level:1,text:heading},
      {type:'text',section:'Today',text:'The exhibition is open.'}]}}];
  const read=rev=>{
    const actionId='read'+rev, target={role:'heading',name:heading};
    return [{kind:'batch',...scene(rev),payload:{browse:true,actions:[{actionId,target,type:'read',effect:false}]}},
      {...scene(12),result:{actions:[{actionId,text:heading}]},
        readProof:{actionId,outcome:'verified',origin:site,pageId:'p',pageVersion:scene(rev).pageVersion}}];
  };
  return [
    [{kind:'find',payload:{role:'link'}},{...root,result:{items:[item],search:{from:0,to:1,total:1},partialSearch:false}}],
    [{kind:'batch',...root,payload:{browse:true,actions:[{type:'click',target:{ref:'r3'},guardLink:true,effect:false}]}},
      {...scene(0),result:{}}],
    article(11),read(11),article(12),read(12)
  ];
}

async function replay(steps){
  const track=createApproachTracker(), out=[];
  for(const [i,[envelope,reply]] of steps.entries()){
    const result=await track('op',info,{commandId:'c'+i,previousStep:'c'+(i-1),
      envelope:{authorizationVersion:1,...envelope},learningTask:'t'},
      {...reply,status:'confirmed'},{approaches:async()=>[]});
    if(result?.approach) out.push([i,result.recheckedRead]);
  }
  return out;
}

test('one stale verified read can bridge a settled revision, never an action, changed evidence or stale proof',async()=>{
  assert.deepEqual(await replay(sequence()),[[5,'c3']]);
  for(const [name,mutate] of Object.entries({
    'changed frame':s=>s[3][0].payload.actions[0].target.frame='ad',
    'changed title':s=>s[4][1].result.records[0].text='Tickets',
    'changed section':s=>s[4][1].result.records[1].section='Yesterday',
    'changed body':s=>s[4][1].result.records[1].text='The exhibition is closed.',
    'partial article':s=>s[2][1].result.truncated=true,
    'changed URL':s=>s[4][1].url=site+'/sale',
    'new tab':s=>s[4][1].pageId='new',
    'first article on new document':s=>s[1][1].pageVersion='1:other:0',
    'document replacement':s=>s[3][1].pageVersion='1:other:12',
    'epoch change':s=>s[3][1].pageVersion='2:detail:12',
    'rolled-back version':s=>s[3][1].pageVersion='1:detail:1',
    'read mismatch':s=>s[3][1].result.actions[0].text='Tickets',
    'incorrect proof':s=>s[3][1].readProof.pageVersion='1:detail:10',
    'stale second read':s=>s[5][1].readProof.pageVersion='1:detail:11',
    'wrong action receipt':s=>s[3][1].readProof.actionId='another',
    'missing proof':s=>delete s[3][1].readProof,
    'blocked':s=>s[3][1].result.blockers=['dialog'],
    'intervening gesture':s=>s[3][0].payload.actions[0].type='click',
    'multi-action':s=>s[3][0].payload.actions.push({type:'click'}),
    'additional read':s=>s.splice(4,0,structuredClone(s[3])),
    'additional extraction':s=>s.splice(4,0,structuredClone(s[4])),
    'missing extraction':s=>s.splice(4,1)
  })){
    const steps=sequence();
    mutate(steps);
    assert.deepEqual(await replay(steps),[],name);
  }
});
