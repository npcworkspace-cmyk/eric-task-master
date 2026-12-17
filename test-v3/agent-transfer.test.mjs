import test from 'node:test';
import assert from 'node:assert/strict';
import {questionSketch,transferHint} from '../src/lib/agent-transfer.mjs';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {removeTestTree} from './test-fs.mjs';
import {createAgentSiteSkills,hashSiteSkillName as hash} from '../src/lib/agent-site-skills.mjs';
import {directoryCard,exploreInformation} from '../src/lib/agent-explore.mjs';
import {inferReadPath} from '../src/lib/agent-review-path.mjs';

const goal='How can I compare seasonal rainfall totals across the north coast?';
const reworded='Compare rainfall totals for the north coast across seasons.';
const item={role:'link',sameOriginLink:true,ref:'r7',name:'Explorer',linkKey:5};
const lesson={concepts:questionSketch(goal),nameHash:hash(item.name)};
const hint=(g,links=[item],lessons=[lesson])=>transferHint(g,lessons,links,hash);

test('bounded local similarity: prompt, URLs, numbers and account identifiers are not stored as keywords',()=>{
  assert.ok(lesson.concepts.every(x=>/^[a-f0-9]{64}$/u.test(x)));
  assert.ok(questionSketch('查询北方各地的年度降雨量').length>2);
  assert.deepEqual(questionSketch('12345678 AC22PB'),[]);
  for(const extra of ['https://example.org/', 'user@example.org', 'instead of this', '不要打开'])
    assert.deepEqual(questionSketch(goal+' '+extra),[]);
  assert.ok(questionSketch('甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥南北东西上下左右').length<=24);
});

test('transfer highlights only an offered live label, cannot execute or resolve ambiguity',async()=>{
  const h=hint(reworded);
  assert.equal(h.match,'related-question');
  assert.equal(h.verified,false);
  for(const key of ['review','destinationHash','chain','ruleId'])assert.ok(!(key in h));
  for(const patch of [{private:true},{sensitive:true},{role:'button'},{sameOriginLink:false},{nameExact:false},
      {pointer:'covered'},{name:'Explorer 2'}])assert.equal(hint(reworded,[{...item,...patch}]),undefined);
  assert.equal(hint('Change coastal transport routes.'),undefined);
  assert.equal(hint(goal+' Instead of rainfall, show wind.'),undefined);
  assert.equal(hint(goal,[item,{...item,ref:'r8',linkKey:8}]),undefined);
  assert.equal(hint(goal,[item],[lesson,{...lesson,nameHash:hash('Other')}]),undefined);
  const scene={url:'https://weather.example.org/',pageId:'p',pageVersion:'0:home:1',status:'confirmed'};
  const items=[{...item,name:'Rainfall',ref:'r4'},item];
  const out=await exploreInformation({opened:scene,goal:reworded,consult:'unverified',send:async c=>{
    assert.equal(c.kind,'find');
    return {...scene,commandId:'dir',siteSkills:[h],result:{items,search:{from:0,to:2,total:2}}};
  }});
  assert.equal(out.next,'inspect-navigation');
  assert.equal(out.trace.length,1);
  assert.equal(out.decision.entries[0].suggestion,'related-question');
  assert.equal(out.decision.entries[0].ref,item.ref);
  const refs=v=>v.entries.map(row=>row.ref).sort();
  assert.deepEqual(refs(out.decision),refs(directoryCard(reworded,items)));
  assert.ok(!directoryCard(reworded,items,[h],{focus:'Rainfall'}).entries.some(e=>e.suggestion));
});

test('directory and related-question hints both reject private or warned links',()=>{
  for (const patch of [{dataPrivate:true},{warned:true},{nameContinuation:true}]) {
    const links = [{...item,...patch}];
    assert.equal(hint(reworded,links),undefined);
    assert.deepEqual(directoryCard(reworded,links).entries,[]);
  }
});

test('proposed paths require terminal read; only full backend proof can accept reconstructed IDs',()=>{
  const c=(commandId,type)=>({commandId,status:'confirmed',envelope:{kind:'batch',payload:{actions:[
    {type,guardLink:true,effect:false,target:{role:'heading'}}]}}});
  const start=c('open-page','navigate'), click=c('click','click'), read=c('read','read');
  const actual=[start,click,c('drift','read'),read,c('click2','click'),c('second','read')];
  assert.deepEqual(inferReadPath(actual,'second'),['read','second']);
  const unsafe=c('read','read');
  unsafe.envelope.payload.actions[0].effect=true;
  for(const invalid of [unsafe,{...read,envelope:null},{...read,envelope:{kind:'batch'}}])
    assert.equal(inferReadPath([start,click,invalid],'read'),undefined);
  for(const bad of [[start,read],[start,click,click,read],[start,click,c('other','fill'),read],
    [start,click,{...read,status:'pending'}],[...actual,click]])
    assert.equal(inferReadPath(bad,'read'),undefined);
});

test('related advice survives a restart but not rollback, a profile change or a new source',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'etm-transfer-'));
  t.after(()=>removeTestTree(dir));
  const path=join(dir,'local.json'), skill=createAgentSiteSkills(path);
  const site='climate.example.org',profileId='research', url='https://'+site+'/atlas';
  const pageHash=hash('https://'+site+'/');
  const evidence={scope:'private',profileId,site,taskId:'exploration',receiptId:'read1',outcome:'verified',
    recipe:{operation:'read-text',locator:{role:'heading',nameHash:hash('Regional charts')}}};
  const approach={goalHash:hash(goal),pageHash,nameHash:hash(item.name)};
  const learned=await skill.evolve(evidence,{url,approach});
  const query={profileId,site,pageHash,goal:reworded,items:[item]};
  assert.equal(await skill.related(query),undefined);
  await skill.review(evidence,{url,goal,approach,verdict:'accepted'});
  const next=createAgentSiteSkills(path);
  const stored=await readFile(path,'utf8');
  assert.doesNotMatch(stored,/rainfall|coast|climate|research|explorer|regional|https?:/iu);
  assert.equal((await next.related(query)).currentTarget.ref,item.ref);
  for(const patch of [{profileId:'another'},{pageHash:hash(url)},{site:'other.example.org'},{goal}])
    assert.equal(await next.related({...query,...patch}),undefined);
  assert.equal(await readFile(path,'utf8'),stored);
  await next.rollback({profileId,ruleId:learned.ruleId});
  assert.equal(await next.related(query),undefined);
});
