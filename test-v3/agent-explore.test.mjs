import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseEntry, cleanInformationURL, exploreInformation, directoryCard } from '../src/lib/agent-explore.mjs';
import { createApproachTracker } from '../src/lib/agent-approach.mjs';
import { hashSiteSkillName as hash } from '../src/lib/agent-site-skills.mjs';
import { rankPassages } from '../src/lib/agent-intent.mjs';

const start='https://example.org/';
const goal='What are the opening hours?';
const link={name:'Hours',ref:'r1',role:'link',sameOriginLink:true,linkKey:1};
const hint={match:'approach',status:'candidate',requiresVerification:true,verified:false,currentTarget:link};
const title='Opening hours';
const paragraph='The opening hours are 9 AM to 5 PM on weekdays.';
const source={url:start,pageId:'p',pageVersion:'0:source:1',status:'confirmed'};
const arrival={url:start+'times',pageVersion:'0:destination:1'};
const found=(items=[link])=>({items,partialSearch:false,search:{from:0,to:items.length,total:items.length}});
const article={records:[{type:'heading',level:1,text:title},{type:'paragraph',text:paragraph}]};

test('rejects unsafe URLs, private links and ambiguous destinations regardless of advice',()=>{
  for(const request of ['Do not open the hours page','不要打开 Hours 页面','Avoid hours']) {
    assert.equal(chooseEntry(request,[link],[hint]).next,'inspect-goal');
  }
  for (const raw of [start+'?session',start+'#login',start+'%40foo','https://user@example.org/',
    'https://example.net/','javascript:alert(1)',start+'%00',start+'%256cogout',start+'sign-out',start+'%64elete',
    start+'account/password',start+'user/confirm']) assert.equal(cleanInformationURL(raw,'https://example.org'),false);
  assert.equal(cleanInformationURL(start),true);
  for (const change of [{sameOriginLink:false},{disabled:true},{pointer:'covered'},{private:true},{nameExact:false},
    {name:'Hours - Sign_Up'},{name:'删除 Hours'},{name:'Hours [REDACTED]'}])
    assert.equal(chooseEntry(goal,[{...link,...change}],[hint]).next,'inspect-navigation');
  const duplicate={...link,ref:'r2'};
  for(const change of [{linkKey:2},{sameOriginLink:false},{window:1}])
    assert.equal(chooseEntry(goal,[link,{...duplicate,...change}],[hint]).next,'disambiguate');
  assert.equal(chooseEntry(goal,[link,duplicate]).target.ref,'r1');
  assert.equal(chooseEntry(goal,[{...link,pointer:'offscreen'}]).next,'scroll');
});

test('question request returns the question; duplicate text does not consume more evidence slots',()=>{
  const question='What are your opening hours?';
  assert.deepEqual(rankPassages('Give one example question',[paragraph,question,question]),[question]);
  assert.deepEqual(rankPassages(goal,[paragraph,paragraph,'Intro '+paragraph]),[paragraph]);
});

async function attempt({learned=false,mutate=()=>{},...options}={}) {
  const calls=[];
  let scene=source;
  const out=await exploreInformation({goal,opened:source,...options,send:async cmd=>{
    const action=cmd.payload.actions?.[0];
    const label=action?.type||cmd.kind;
    calls.push({cmd,label});
    if(label==='click')scene={...source,...arrival};
    const receipt={...scene,commandId:'c'+calls.length};
    if(label==='find') {
      receipt.result=found();
      if(learned)receipt.siteSkills=[hint];
    } else if(label==='extract')receipt.result=article;
    else if(label==='read'){
      receipt.result={actions:[{text:title}]};
      receipt.readProof={outcome:'verified',pageId:scene.pageId,pageVersion:scene.pageVersion};
    } else receipt.result={};
    const patch=mutate(label,calls.length,receipt);
    if(receipt.readProof && patch?.pageVersion) receipt.readProof.pageVersion=patch.pageVersion;
    return {...receipt,...patch};
  }});
  return {calls,out};
}

test('bounded decision cards and negative feedback apply even to a new duplicate ref',()=>{
  const rejected={...hint,match:'avoid-approach',review:'rejected'};
  const items=[link,{...link,ref:'r2'},{...link,ref:'r3',name:'Sign up'}];
  assert.deepEqual(directoryCard(goal,items,[rejected]).entries,[]);
  assert.equal(chooseEntry(goal,items,[rejected]).next,'inspect-navigation');
  const many=Array.from({length:100},(_,i)=>({...link,ref:'r'+i,name:'Visit '+i,context:'X'.repeat(60),url:start}));
  const brief=directoryCard(goal,many).entries;
  assert.equal(brief.length,16);
  assert(!JSON.stringify(brief).includes(start));
});

test('consult unverified requires a fresh Agent decision unless explicitly endorsed',async()=>{
  const weak={...link,name:'Visitor center'};
  for (const review of [undefined,'accepted']) {
    const {calls,out}=await attempt({consult:'unverified',mutate:label=>label==='find'?{
      result:found([weak]),siteSkills:[{...hint,currentTarget:weak,review}]}:{}});
    if(!review) {
      assert.equal(calls.length,1);
      assert.equal(out.decision.entries[0].ref,weak.ref);
    } else {
      assert.equal(out.route.review,'accepted');
      assert.equal(out.next,'review-evidence');
      assert.deepEqual(calls.map(c=>c.label),['find','click','extract','read']);
    }
  }
});

test('explicit semantic selection rechecks the live node; drift never clicks',async()=>{
  for(const change of [{name:'Other'},{context:'changed'},{ref:'r3'},{pointer:'covered'}]) {
    const {calls,out}=await attempt({selected:link,mutate:()=>({result:found([{...link,...change}])})});
    assert.equal(out.next,'inspect-link');
    assert.equal(calls.length,1);
  }
  const {calls,out}=await attempt({consult:'unverified',goal:'Do not open unrelated links',learned:true});
  assert.equal(calls.length,1);
  assert.equal(out.decision.entries[0].ref,link.ref);
});

test('endorsed offscreen navigation must independently rebind after scrolling',async()=>{
  for(const changed of [true,false]){
    const {calls,out}=await attempt({consult:'unverified',mutate:(label,n)=>{
      if(label!=='find')return {};
      const target=n===1?{...link,pointer:'offscreen'}:link;
      return {result:found([target]),siteSkills:[{...hint,review:'accepted',ruleId:n!==1 && changed?'new':'original',
        currentTarget:target}]};
    }});
    assert.equal(calls.some(c=>c.label==='click'),!changed);
    assert.equal(out.next,changed?'inspect-link':'review-evidence');
    if(!changed)assert.equal(out.route.learned,true);
  }
});

test('a navigation-heavy page cannot crowd out the main section',()=>{
  const nav=Array.from({length:28},(_,i)=>({...link,name:'Company '+i,region:'navigation',ref:'r'+i}));
  const article={...link,ref:'r110',region:'main',name:'Explore our collection'};
  assert(directoryCard(goal,[...nav,article]).entries.some(item=>item.ref===article.ref));
});

test('fresh specific advice saves one lookup, never the protected click or the final proof',async()=>{
  for(const learned of [false,true]) {
    const {calls,out}=await attempt({learned});
    assert.equal(out.next,'review-evidence');
    assert.equal(out.route.learned,learned);
    assert.deepEqual(out.passages,[paragraph]);
    assert.equal(calls.length,learned?4:5);
    const [click,extract,read]=calls.slice(-3).map(c=>c.cmd);
    assert.equal(click.payload.actions[0].guardLink,true);
    assert.equal(click.pageVersion,source.pageVersion);
    assert.equal(extract.payload.publicOnly,true);
    assert.equal(read.pageVersion,arrival.pageVersion);
    assert.equal(out.readId,out.trace.at(-1).id);
  }
});

test('cannot continue on partial, changed, blocked, off-origin or unconfirmed evidence',async()=>{
  for(const [at,override,expected] of [
    [1,{result:{...found(),partialSearch:true}},'inspect-navigation'],
    [1,{result:{...found(),warning:'busy'}},'inspect-navigation'],
    [2,{result:found([{...link,ref:'r2'}])},'inspect-link'],
    [2,{pageVersion:'changed'},'inspect-link'],
    [1,{siteWarnings:[{ref:'r1',next:'change-route'}]},'inspect-navigation'],
    [3,{status:'pending'},'inspect-page'],
    [3,{url:'https://other.example/'},'inspect-page'],
    [3,{result:{newTabs:[{}]}},'inspect-page'],
    [4,{result:{restricted:true,records:[]}},'inspect-arrival'],
    [4,{result:{records:[{type:'heading',text:'Careers'},{text:'We are hiring staff worldwide.'}]}},'inspect-content'],
    [5,{pageVersion:'changed'},'inspect-read'],
    [5,{readProof:{}},'inspect-read']
  ]){
    const {out,calls}=await attempt({mutate:(kind,i)=>i===at?override:null});
    assert.equal(out.next,expected);
    assert.equal(calls.length,at);
    assert.ok(calls.filter(c=>c.label==='click').length<=1);
  }
});

test('a mixed-version first inventory is discarded at most once without repeating a gesture',async()=>{
  const stale = {result:{...found(),pageId:'p',url:start,pageVersion:'0:source:0'}};
  const fresh = await attempt({mutate:(kind,i)=>i===1?stale:null});
  assert.equal(fresh.out.next,'review-evidence');
  assert.deepEqual(fresh.calls.map(c=>c.label),['find','find','find','click','extract','read']);
  const changing = await attempt({mutate:()=>stale});
  assert.equal(changing.out.next,'inspect-navigation');
  assert.deepEqual(changing.calls.map(c=>c.label),['find','find']);
});

test('a heading-only arrival permits one locked read, never a second gesture',async()=>{
  for (const replaced of [true,false]) {
    const {calls,out}=await attempt({mutate:(_,i)=>i===4?{result:{records:article.records.slice(0,1)}}:
      i===5 && replaced?{pageVersion:'0:replacement:1'}:null});
    assert.equal(calls.filter(c=>c.label==='click').length,1);
    assert.equal(calls.filter(c=>c.label==='extract').length,2);
    assert.equal(calls[4].cmd.pageVersion,arrival.pageVersion);
    assert.equal(out.next,replaced?'inspect-arrival':'review-evidence');
    assert.equal(out.articleId,replaced?undefined:'c5');
  }
});

test('a continually changing document provides a reviewable snapshot, never an endorsement',async()=>{
  const {out}=await attempt({mutate:(_,i)=>i>=5?{pageVersion:'0:destination:'+i}:null});
  assert.equal(out.next,'review-snapshot');
  assert.equal(out.readId,undefined);
  assert.equal(out.learnable,false);
  assert.deepEqual(out.comparison,{before:'c4',read:'c5',after:'c6',sameDocument:true,versionChanged:true});
});

test('same-document drift requires identical fresh evidence; never substitute changed content',async()=>{
  for(const changed of [true,false]) {
    const {out,calls}=await attempt({mutate:(kind,i)=>i>=5?{pageVersion:'0:destination:2',
      ...(changed && i===6 && {result:{records:article.records.slice(0,1)}})}:null});
    assert.equal(out.next,changed?'inspect-read':'review-evidence');
    assert.equal(calls.at(-1).label,'extract');
    assert.equal(out.revalidated,!changed||undefined);
  }
});

test('heading proof from an earlier revision cannot be promoted by a newer envelope',async()=>{
  for(const settled of [false,true]){
    const {out,calls}=await attempt({mutate:(kind,i)=>kind==='read' && (i===5 || !settled) ?
      {readProof:{pageId:'p',pageVersion:'0:destination:0',outcome:'verified'}}:null});
    assert.equal(out.next,settled?'review-evidence':'review-snapshot');
    assert.equal(out.readId,settled?'c7':undefined);
    assert.equal(out.learnable,false);
    if(settled)assert.equal(out.learningReason,'REVALIDATED_CONTENT_ONLY');
    assert.deepEqual(calls.slice(4).map(c=>c.label),['read','extract','read']);
  }
});

test('a menu can reveal a link but not substitute a new same-name target',async()=>{
  const {out,calls}=await attempt({mutate:(kind,i)=>i===1?
    {result:found([{...link,pointer:'hidden',revealRef:'r3',revealLabel:'Explore'}])}:
    i===3?{result:found([{...link,ref:'r2'}])}:null});
  assert.deepEqual(calls.map(c=>c.label),['find','hover','find']);
  assert.equal(out.next,'inspect-navigation');
});

test('a route requires unbroken operation, task, authorization and document lineage', async()=>{
  const batch=action=>({kind:'batch',payload:{browse:true,actions:[action]}});
  const steps=[
    [{kind:'find',payload:{role:'link'}},{...source,result:found()}],
    [{...batch({type:'click',target:{ref:'r1'},effect:false,guardLink:true}),pageId:'p',pageVersion:source.pageVersion},
      {...source,...arrival,result:{}}],
    [{kind:'extract',payload:{mode:'article',publicOnly:true}},{...source,...arrival,result:article}],
    [{...batch({type:'read',target:{role:'heading',name:title}}),pageId:'p',pageVersion:arrival.pageVersion},{...source,...arrival,result:{}}]
  ];
  for(const interruption of [null,{previousStep:'skipped'},{learningTask:'new'},{auth:2},{pageId:'q'},{pageVersion:'changed'},
    {result:{...article,restricted:true}},{result:{records:[{type:'heading',text:'Other'}]}},{result:{accessBarrier:{}}}]) {
    const track=createApproachTracker();
    let answer;
    for(const [i,[envelope,reply]] of steps.entries()){
      const change=i===2?interruption:null;
      answer=await track('op',{autoLearn:true,goal,version:1,profileId:'local'},{
        commandId:String(i),previousStep:String(i-1),learningTask:'task',...change,
        envelope:{authorizationVersion:change?.auth||1,...envelope}
      },{...reply,...change},{approaches:async()=>[]});
    }
    if(interruption)assert.equal(answer,undefined);
    else assert.deepEqual(answer.approach,{goalHash:hash(goal),pageHash:hash(start),nameHash:hash(link.name)});
  }
  for(const scenario of ['same','wrong-title','other-document','unlocked','nonempty','other-tab']) {
    const track=createApproachTracker(), version=scenario==='other-document'?'0:other:2':'0:destination:2';
    let answer;
    const [extract,scene]=steps[2];
    const before={...scene,result:{records:scenario==='nonempty'?article.records:[article.records[0]]}};
    const body=[{...article.records[0],text:scenario==='wrong-title'?'Other':title},{type:'text',text:paragraph}];
    const lineage=[...steps.slice(0,2),[extract,before],
      [{...extract,pageId:scenario==='other-tab'?'other':'p',pageVersion:scenario==='unlocked'?undefined:arrival.pageVersion},
       {...scene,pageVersion:version,result:{records:body}}],
      [{...steps[3][0],pageVersion:version},{...steps[3][1],pageVersion:version}]];
    for(const [i,[envelope,reply]] of lineage.entries())
      answer=await track('op',{autoLearn:true,goal,version:1,profileId:'local'},{
        commandId:String(i),previousStep:String(i-1),learningTask:'task',
        envelope:{authorizationVersion:1,...envelope}
      },reply,{approaches:async()=>[]});
    assert.equal(!!answer?.approach,scenario==='same',scenario);
  }
});
