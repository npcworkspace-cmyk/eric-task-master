import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentSiteSkills, hashSiteSkillName, matchingSiteSkillHints } from '../src/lib/agent-site-skills.mjs';
import { createApproachTracker } from '../src/lib/agent-approach.mjs';
import { createSiteLearning } from '../src/lib/agent-site-learning.mjs';
import { removeTestTree } from './test-fs.mjs';

const site = 'catalog.example.com', url = 'https://' + site + '/products';
const profileId = 'profile_private';
const item = { role:'link', name:'Product directory', ref:'fresh-ref' };
const recipe = { operation:'read-text', locator:{ role:item.role, nameHash:hashSiteSkillName(item.name) } };
const proof = (n, overrides) => ({ site, profileId, recipe, scope:'private', outcome:'verified',
  taskId:'operation_' + n, receiptId:'receipt_' + n, ...overrides });
const scene = (patch = {}) => ({ profileId, reply:{ status:'confirmed', pageId:'one', pageVersion:'0:doc:2',
  url, result:{ items:[item], total:1 }, ...patch } });

const heading={...item,role:'heading'};
const headingProof=(n,extra)=>proof(n,{recipe:{...recipe,locator:{...recipe.locator,role:'heading'}},...extra});
const goal='Which catalog lists product information?';
const approach={goalHash:hashSiteSkillName(goal),pageHash:hashSiteSkillName('https://'+site+'/'),
  nameHash:hashSiteSkillName('Collections')};
const lookup={profileId,site,goalHash:approach.goalHash,pageHash:approach.pageHash};

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(),'etm-learning-'));
  t.after(() => removeTestTree(dir));
  const file = path.join(dir,'rules.json');
  let time = Date.now();
  const restart = () => createAgentSiteSkills(file, { now:() => time });
  return { api:restart(), restart, read:() => readFile(file,'utf8'), expire:() => { time += 7 * 86400000; } };
}

test('a candidate rebinds in the same profile and page after restart; only independent fresh reads activate it', async t => {
  const { api, read, restart } = await fixture(t);
  const first = await api.evolve(proof(1), {url});
  assert.equal(first.status,'candidate');
  const saved = await read();
  assert.doesNotMatch(saved,/catalog|Product directory|products|profile_private|receipt_1|operation_1|fresh-ref/iu);
  assert.deepEqual(await api.list({ site,profileId,includeCandidates:true }),[]);
  assert.deepEqual(await api.list({ site,profileId,includeLearned:true }),[]);
  const list = await api.list({ site,profileId,includeLearned:true,includeCandidates:true });
  assert.equal(list.length,1);
  assert.equal(list[0].pageHash,hashSiteSkillName(url));
  assert.deepEqual(list[0].recipe,recipe);
  assert.deepEqual(await api.list({ site,profileId:'other',includeLearned:true,includeCandidates:true }),[]);
  assert.deepEqual(await api.hints({ ...scene(),profileId:'other' }),[]);
  for (const edited of [url+'/',url+'?x',url+'#x',url.replace('https','http'),url.replace(site,'mirror.'+site)]) {
    assert.deepEqual(await api.hints(scene({url:edited})),[]);
  }
  const next = restart();
  const suggestion = { status:'candidate', ruleId:first.ruleId, scope:'private', match:'learned-read',
    operation:'read-text', currentTarget:item, requiresVerification:true, verified:false };
  assert.deepEqual(await next.hints(scene()),[suggestion]);
  for (const data of [proof(1),proof(2,{receiptId:'receipt_1'}),proof(2,{taskId:'operation_1'})]) {
    assert.deepEqual(await next.evolve(data,{url}), { ...first,changed:false });
  }
  assert.equal(await read(),saved);
  const results = await Promise.all([2,2,3].map(i => next.evolve(proof(i),{url})));
  assert.equal(results.filter(r => r.changed).length,1);
  const active = restart();
  assert.deepEqual(await active.hints(scene()),[{...suggestion,status:'active'}]);
  const before = await read();
  assert.equal((await active.evolve(proof(4),{url})).changed,false);
  assert.equal(before,await read());
  assert.deepEqual(await active.list({site,profileId}),[]);
  const inspect = await active.list({site,profileId,includeLearned:true});
  assert.equal(inspect[0].status,'active');
  assert.deepEqual(matchingSiteSkillHints(inspect,[item]),[]);
});

test('withdraw on a genuine failed read or owner rollback; later positive receipts cannot revive a withdrawn target', async t => {
  const { api } = await fixture(t);
  const first = await api.evolve(proof(1), {url});
  await api.evolve(proof(2),{url});
  const failure = proof(3,{outcome:'failed'});
  assert.equal((await api.evolve(failure,{url:url+'/other'})).changed,false);
  assert.equal((await api.evolve(proof(1,{outcome:'failed'}),{url})).changed,false);
  assert.deepEqual(await api.evolve(failure,{url}),{ruleId:first.ruleId,status:'invalidated',changed:true});
  assert.equal((await api.evolve(proof(4),{url})).changed,false);
  assert.deepEqual(await api.hints(scene()),[]);
  const other = url+'/new';
  const { ruleId } = await api.evolve(proof(5),{url:other});
  await assert.rejects(api.rollback({ruleId,profileId:'wrong'}),{code:'SITE_SKILL_NOT_FOUND'});
  await assert.rejects(api.rollback({ruleId,profileId,scope:'public'}),{code:'SITE_SKILL_SCOPE_DENIED'});
  assert.equal((await api.rollback({ruleId,profileId})).rule.status,'rolled-back');
  assert.equal((await api.evolve(proof(6),{url:other})).changed,false);
  assert.deepEqual(await api.hints(scene({url:other})),[]);
});

test('only a complete unambiguous exact probe or find can stand in for a complete fresh scene', async t => {
  const { api } = await fixture(t);
  await api.evolve(proof(1),{url});
  const probe = () => ({ search:{from:0,to:21,total:21}, partialSearch:false, matches:[{
    count:1, recommended:item.ref, candidates:[{ role:item.role, label:item.name, ref:item.ref, match:'exact' }] }] });
  const find = { search:{from:0,to:21,total:21}, partialSearch:false, matchedInWindow:1, items:[item] };
  const preview = { ...probe(),items:[], continuation:{offset:2}, omitted:{after:19} };
  for (const result of [probe(),find,{observation:preview}]) {
    assert.equal((await api.hints(scene({result})))[0].currentTarget.ref,item.ref);
    for (const options of [{scope:'body'},{ref:'hidden'},{within:{ref:'subtree'}},{fields:['role']}]) {
      assert.deepEqual(await api.hints({...scene({result}),options}),[]);
    }
  }
  for (const mutate of [
    p=>{ p.matches[0].ambiguous = true; }, p=>{ p.matches[0].truncated = true; },
    p=>{ p.matches[0].count = 2; }, p=>{ p.matches[0].recommended = undefined; },
    p=>{ p.matches[0].candidates[0].match = 'related'; }, p=>{ p.matches[0].candidates[0].pointer = 'hidden'; },
    p=>{ p.partialSearch = true; }, p=>{ p.search.to = 11; }, p=>{ p.warning = 'PARTIAL_DOM'; },
    p=>{ p.continuation = {offset:13}; }, p=>{ p.matches[0].candidates[0].dataPrivate = true; },
    p=>{ p.url = url+'/changed'; }, p=>{ p.pageVersion = '0:doc:4'; }, p=>{ p.blockers = ['dialog']; }
  ]) {
    const result = probe();
    mutate(result);
    assert.deepEqual(await api.hints(scene({result})),[]);
  }
  for (const result of [{...find,continuation:{offset:1}}, {...find,ambiguous:true}, {...find,matchedInWindow:2},
    {items:[item,{...item,ref:'other',disabled:true}]}, {items:[item],continuation:{offset:1}},
    {items:[{...item,private:true}]}, {items:[item],total:20}]) assert.deepEqual(await api.hints(scene({result})),[]);
  assert.deepEqual(await api.hints(scene({siteWarnings:[{ref:item.ref}]})),[]);
});

test('a direct candidate or active heading can later learn an independently evidenced entrance',async t=>{
  for(const active of [false,true]) {
    const {api,read,restart}=await fixture(t);
    const direct=await api.evolve(headingProof(1),{url});
    if(active) await api.evolve(headingProof(2),{url});
    const before=await read(), input={url,approach,goal,verdict:'accepted'};
    const early=[headingProof(3,{taskId:'operation_1'}),headingProof(3,{receiptId:'receipt_1'})];
    if(active) early.push(headingProof(3,{taskId:'operation_2'}),headingProof(3,{receiptId:'receipt_2'}));
    for(const p of early) {
      const ignored=await api.evolve(p,input);
      assert.equal(ignored.changed,false);
      assert.ok(!ignored.bound);
    }
    assert.equal(await read(),before);
    const fresh=headingProof(4);
    const [entry,repeat]=await Promise.all([api.evolve(fresh,input),api.evolve(fresh,input)]);
    assert.equal(entry.status,'candidate');
    assert.equal(entry.bound,true);
    assert.equal(repeat.bound,true);
    assert.equal(repeat.changed,false);
    assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(entry)),'bound'),false);
    assert.notEqual(entry.ruleId,direct.ruleId);
    assert.deepEqual(JSON.parse(await read()).learned[0],JSON.parse(before).learned[0]);
    const after=restart();
    assert.equal((await after.approaches(lookup))[0].status,'candidate');
    await assert.rejects(after.review(headingProof(1),input),{code:'SITE_REVIEW_NOT_BOUND'});
    assert.equal((await after.review(fresh,input)).review,'accepted');
    assert.equal((await after.approaches(lookup))[0].titleHash,fresh.recipe.locator.nameHash);
    const hints=await after.hints(scene({result:{items:[heading],total:1}}));
    assert.equal(hints.length,1);
    if(active) assert.equal(hints[0].status,'active');
    await after.evolve(headingProof(5),{url});
    assert.equal((await after.approaches(lookup))[0].status,'candidate');
    assert.equal((await after.evolve(headingProof(6),input)).bound,true);
    assert.equal((await after.approaches(lookup))[0].status,'active');
    const settled=await read();
    assert.ok(!(await after.evolve(headingProof(7),input)).bound);
    assert.equal(await read(),settled);
  }
});

test('direct-read recovery does not reopen blocked or conflicting paths',async t=>{
  for(const mode of ['rollback','failed','rejected','conflict','direct-rollback','direct-failed']) {
    const {api,read,restart}=await fixture(t);
    const direct=await api.evolve(headingProof(1),{url});
    const path=mode.startsWith('direct-')?undefined:await api.evolve(headingProof(2),{url,approach});
    if(mode.endsWith('rollback')) await api.rollback({ruleId:(path||direct).ruleId,profileId});
    if(mode.endsWith('failed')) await api.evolve(headingProof(3,{outcome:'failed'}),{url});
    if(mode==='rejected') await api.review(headingProof(2),{url,approach,goal,verdict:'rejected'});
    if(mode==='conflict') await api.evolve(headingProof(3),{url,approach:{...approach,nameHash:hashSiteSkillName('Other')}});
    const before=await read(), next=restart();
    assert.equal((await next.evolve(headingProof(4),{url,approach})).changed,false,mode);
    assert.equal(await read(),before);
    const paths=await next.approaches(lookup);
    if(mode==='rejected') assert.equal(paths[0].review,'rejected');
    else assert.deepEqual(paths,[],mode);
  }
});

test('a destination replay alone does not upgrade an entrance; only a distinct task retracing the exact route can do that', async t => {
  const { api, read, restart } = await fixture(t);
  const goalHash = hashSiteSkillName('Find product information');
  const pageHash = hashSiteSkillName('https://catalog.example.com/');
  const nameHash = hashSiteSkillName('Open directory');
  const approach = {goalHash,pageHash,nameHash}, lookup = {profileId,site,goalHash,pageHash};
  const {ruleId} = await api.evolve(proof(1),{url,approach});
  const direct = await api.evolve(proof(2),{url});
  assert.equal(direct.status,'active');
  // This is also the legacy on-disk representation of an active destination.
  assert.deepEqual(JSON.parse(await read()).learned[0].approach,approach);
  const legacy = restart();
  assert.equal((await legacy.hints(scene()))[0].status,'active');
  for (const evidence of [proof(2),proof(3,{taskId:'operation_1'}),proof(4,{receiptId:'receipt_1'})]) {
    assert.equal((await legacy.evolve(evidence,{url,approach})).changed,false);
    assert.deepEqual(await legacy.approaches(lookup),[{nameHash,ruleId,status:'candidate'}]);
  }
  assert.equal((await legacy.evolve(proof(5),{url,approach})).changed,true);
  const fresh = restart();
  assert.deepEqual(await fresh.approaches(lookup),[{nameHash,ruleId,status:'active'}]);
  const other = {...approach,nameHash:hashSiteSkillName('Another entrance')};
  assert.equal((await fresh.evolve(proof(6,{receiptId:'receipt_5'}),{url,approach:other})).changed,false);
  assert.equal((await fresh.evolve(proof(7),{url,approach})).changed,false);
  assert.deepEqual(await fresh.approaches(lookup),[{nameHash,ruleId,status:'active'}]);
  assert.equal((await fresh.evolve(proof(8),{url,approach:other})).changed,true);
  assert.deepEqual(await fresh.approaches(lookup),[]);
  assert.equal((await fresh.hints(scene()))[0].status,'active');
});

test('a hashed approach is opt-in and scoped; conflicting independent routes withdraw only the approach', async t => {
  const { api, read, restart, expire } = await fixture(t);
  const goalHash = hashSiteSkillName('Locate trailhead'), pageHash = hashSiteSkillName('https://catalog.example.com/');
  const nameHash = hashSiteSkillName('First path'), approach = {goalHash,pageHash,nameHash};
  const lookup = {profileId,site,goalHash,pageHash};
  const { ruleId } = await api.evolve(proof(1),{url,approach});
  assert.deepEqual(await restart().approaches(lookup),[{nameHash,ruleId,status:'candidate'}]);
  assert.doesNotMatch(await read(),/First path|trailhead|catalog/iu);
  for (const patch of [{site:'other.example.com'},{profileId:'another'},{goalHash:pageHash},{pageHash:goalHash}]) {
    assert.deepEqual(await api.approaches({...lookup,...patch}),[]);
  }
  const alternate = {...approach,nameHash:hashSiteSkillName('Alternate')};
  await api.evolve(proof(2,{taskId:'operation_1'}),{url,approach:alternate});
  await api.evolve(proof(3),{url,approach});
  assert.deepEqual(await api.approaches(lookup),[{nameHash,ruleId,status:'active'}]);
  await api.evolve(proof(4),{url,approach:alternate});
  assert.deepEqual(await api.approaches(lookup),[]);
  assert.equal((await api.hints(scene()))[0].status,'active');
  await api.evolve(proof(5),{url,approach});
  assert.deepEqual(await api.approaches(lookup),[]);
  const record = async (n, extra) => api.evolve(proof(n),{url:url+n,approach:extra});
  await record(6);
  await api.evolve(proof(7),{url:url+6,approach});
  assert.deepEqual(await api.approaches(lookup),[]);
  await record(8,approach);
  await api.evolve(proof(9),{url:url+8,approach:alternate});
  assert.deepEqual(await api.approaches(lookup),[]);
  await record(10,approach);
  await api.evolve(proof(11,{outcome:'failed'}),{url:url+10});
  assert.deepEqual(await api.approaches(lookup),[]);
  const removable = await record(12,approach);
  await api.rollback({ruleId:removable.ruleId,profileId});
  assert.deepEqual(await api.approaches(lookup),[]);
  await record(13,approach);
  assert.equal((await api.approaches(lookup)).length,1);
  expire();
  assert.deepEqual(await api.approaches(lookup),[]);
  assert.deepEqual(await api.hints(scene()),[]);
});

test('never persist untrusted instructions, local URLs or unrelated hostnames; the automatic pool is bounded', async t => {
  const { api, read } = await fixture(t);
  const invalid = {code:'INVALID_SITE_SKILL'};
  for (const patch of [{site:'local.test'},{site:'127.0.0.1'},{raw:'secret'},
    {recipe:{...recipe,key:hashSiteSkillName('example')}},{recipe:{...recipe,operation:'read-count'}}]) {
    await assert.rejects(api.evolve(proof(1,patch),{url}),invalid);
  }
  await assert.rejects(api.evolve(proof(1,{scope:'public'}),{url}),{code:'PRIVATE_SITE_SKILL_REQUIRED'});
  const value = hashSiteSkillName('valid');
  for (const approach of [{nameHash:'secret',goalHash:value,pageHash:value},{goalHash:value,pageHash:value},
    {goalHash:value,pageHash:value,nameHash:value,instruction:'secret'}]) {
    await assert.rejects(api.evolve(proof(1),{url,approach}),invalid);
  }
  for (const raw of [url+'#hidden',url+'?private',url+ '/%40account',url.replace(site,'another.com'),'not-a-url']) {
    assert.equal((await api.evolve(proof(1),{url:raw})).changed,false);
  }
  await api.learn(proof(0));
  for (let i=1;i<=129;i++) await api.evolve(proof(i),{url:url+i});
  const state = JSON.parse(await read());
  assert.equal(state.learned.length,128);
  assert.equal(state.rules.length,1);
  assert.deepEqual(await api.hints(scene({url:url+1})),[]);
  assert.equal((await api.hints(scene({url:url+129}))).length,1);
});

test('verdict is bound to the exact goal, owner, entrance and original receipt, not a technical promotion', async t => {
  const {api,restart,read,expire}=await fixture(t);
  const goal='Identify public collections', another='Determine the opening hours';
  const approach={goalHash:hashSiteSkillName(goal),nameHash:hashSiteSkillName('Library'),pageHash:hashSiteSkillName('https://'+site+'/')};
  const other={...approach,goalHash:hashSiteSkillName(another)};
  const heading={...recipe,locator:{role:'heading',nameHash:hashSiteSkillName('Books')}};
  const first=proof(1,{recipe:heading}), next=proof(2,{recipe:heading});
  const a=await api.evolve(first,{url,approach});
  const b=await api.evolve(next,{url,approach:other});
  assert.notEqual(a.ruleId,b.ruleId);
  const lookup={profileId,site,pageHash:approach.pageHash,goalHash:approach.goalHash};
  const input={url,approach,goal,verdict:'rejected'};
  for(const [e,extra] of [[next,{}],[{...first,profileId:'other'},{}],[{...first,receiptId:'other'},{}],
    [first,{url:url+'/different'}],[first,{goal:another}],[first,{approach:{...approach,nameHash:other.pageHash}}]]) {
    await assert.rejects(api.review(e,{...input,...extra}),{code:'SITE_REVIEW_NOT_BOUND'});
  }
  for(const e of [{...first,outcome:'failed'},proof(1),{...first,scope:'public'}]) await assert.rejects(api.review(e,input));
  const votes=await Promise.all([api.review(first,input),api.review(first,input)]);
  assert.equal(votes.filter(v=>v.changed).length,1);
  assert.deepEqual(votes[0].reviews,{accepted:0,rejected:1});
  const fresh=restart();
  const before=await read();
  assert.equal((await fresh.review(first,input)).changed,false);
  await assert.rejects(fresh.review(first,{...input,verdict:'accepted'}),{code:'SITE_REVIEW_CONFLICT'});
  assert.equal((await fresh.evolve(proof(3,{recipe:heading}),{url,approach})).changed,false);
  assert.equal(before,await read());
  assert.doesNotMatch(before,/Identify|opening hours|Books|Library|example|receipt_1|profile_private/iu);
  const [entry]=await fresh.approaches(lookup);
  assert.equal(entry.status,'candidate');
  assert.equal(entry.review,'rejected');
  assert.equal((await fresh.approaches({...lookup,goalHash:other.goalHash}))[0].review,undefined);
  assert.deepEqual(await fresh.approaches({...lookup,profileId:'other'}),[]);
  expire();
  assert.deepEqual(await fresh.approaches(lookup),[]);
  await assert.rejects(fresh.review(first,input),{code:'SITE_REVIEW_NOT_BOUND'});
});

test('two-hop approval is atomic on a late error, idempotent across restart and withdrawn as a unit',async t=>{
  const {api,read,restart}=await fixture(t);
  const goal='Locate the public catalog', goalHash=hashSiteSkillName(goal);
  const pages=[url,url+'/books',url+'/books/rare'];
  const parts=[1,2].map(i=>({
    evidence:proof(i,{taskId:'same_task',recipe:{operation:'read-text',locator:{role:'heading',nameHash:hashSiteSkillName('Books '+i)}}}),
    url:pages[i],goal,approach:{goalHash,pageHash:hashSiteSkillName(pages[i-1]),nameHash:hashSiteSkillName('Directory '+i)}
  }));
  const [a,b]=parts;
  const lookup={site,profileId,goalHash,pageHash:a.approach.pageHash};
  for (const p of parts) await api.evolve(p.evidence,p);
  const before=await read();
  for (const patch of [{receiptId:'wrong'},{receiptId:a.evidence.receiptId},{taskId:'other'},{profileId:'other'}]) {
    await assert.rejects(api.reviewChain([a,{...b,evidence:{...b.evidence,...patch}}]),{code:'SITE_REVIEW_NOT_BOUND'});
    assert.equal(await read(),before);
  }
  await assert.rejects(api.reviewChain([b,a]),{code:'SITE_REVIEW_NOT_BOUND'});
  assert.equal(await read(),before);
  const results=await Promise.all([api.reviewChain(parts),api.reviewChain(parts)]);
  assert.equal(results.filter(r=>r.changed).length,1);
  const fresh=restart(), saved=await read();
  assert.equal((await fresh.reviewChain(parts)).changed,false);
  assert.equal(await read(),saved);
  assert.deepEqual((await fresh.approaches(lookup))[0].chain,
    {...results[0].chain,index:0,destinationHash:b.approach.pageHash});
  for (const patch of [{profileId:'other'},{goalHash:hashSiteSkillName('Other task')},{pageHash:hashSiteSkillName(b.url)}])
    assert.deepEqual(await fresh.approaches({...lookup,...patch}),[]);
  await fresh.rollback({ruleId:results[0].rules[1].ruleId,profileId});
  assert.deepEqual(await fresh.approaches(lookup),[]);
  await assert.rejects(fresh.reviewChain(parts),{code:'SITE_REVIEW_NOT_BOUND'});
});

test('neighbor transfer only exposes bounded digests from an accepted, intact and unambiguous path',async t=>{
  const {api,read}=await fixture(t);
  const pages=['https://'+site+'/',url,url+'/list'];
  const parts=[1,2].map(n=>({
    evidence:headingProof(n,{taskId:'same_task'}),
    url:pages[n],goal,approach:{...approach,pageHash:hashSiteSkillName(pages[n-1])}
  }));
  for (const p of parts) await api.evolve(p.evidence,p);
  await api.reviewChain(parts);
  const state=JSON.parse(await read());
  const tokens=[hashSiteSkillName('catalog')];
  const learning=createSiteLearning(null,{now:Date.now,hashSiteSkillName,roles:new Set(['heading'])});
  const neighbors=(s,p=profileId,h=site,k=approach.pageHash)=>learning.neighbors(p,h,k,s);
  state.learned[0].approach.concepts=tokens;
  assert.deepEqual(neighbors(state),[{goalHash:approach.goalHash,nameHash:approach.nameHash,concepts:tokens}]);
  assert.deepEqual(neighbors(state,'other'),[]);
  assert.deepEqual(neighbors(state,profileId,'another.'+site),[]);
  assert.deepEqual(neighbors(state,profileId,site,hashSiteSkillName('other page')),[]);
  for(const mutate of [
    a=>{a[0].approach.concepts=['raw goal']},
    a=>{a[0].approach.concepts=Array(25).fill(tokens[0])},
    a=>{delete a[0].approach.concepts},
    a=>{a[1].status='rolled-back'},
    a=>{a[1].approach.reviews[0].verdict='rejected'},
    a=>{a[0].approach.reviews[0].verdict='unknown'},
    a=>{a[1].approach.reviews[0].receipt=hashSiteSkillName('unrelated receipt')},
    a=>{a[0].approach.reviews=[]},
    a=>{a.push({...a[0],ruleId:'site_auto_'+'0'.repeat(32)})},
    a=>{a.pop()}
  ]) {
    const invalid=structuredClone(state);
    mutate(invalid.learned);
    assert.deepEqual(neighbors(invalid),[]);
  }
});

test('only a fresh route review stores bounded goal digests',async t=>{
  const {api,read}=await fixture(t);
  const evidence=headingProof(1);
  await api.evolve(evidence,{url,approach});
  const initial=JSON.parse(await read());
  const digests=[hashSiteSkillName('catalog')];
  for(const tokens of [digests,['raw text'],Array(25).fill(digests[0])]) {
    const saved=structuredClone(initial);
    const store={update:async fn=>{fn(saved)}};
    const learning=createSiteLearning(store,{now:Date.now,hashSiteSkillName,roles:new Set(['heading']),
      cleanRouteUrl:()=>true,fail:assert.fail});
    const input={proof:evidence,site,locator:evidence.recipe.locator,raw:url,approach,tokens};
    await learning.review(input,'accepted');
    const before=JSON.stringify(saved);
    assert.deepEqual(saved.learned[0].approach.concepts,tokens===digests?digests:undefined);
    assert.equal((await learning.review({...input,tokens:[hashSiteSkillName('different')]},'accepted')).changed,false);
    assert.equal(JSON.stringify(saved),before);
  }
});

test('multiple retired entrances block every matching visible or offscreen ref without authorizing an alternative', async () => {
  const track=createApproachTracker();
  const context={goal:'Compare the museums',autoLearn:true,version:1,profileId};
  const cmd={commandId:'dir',envelope:{kind:'find',authorizationVersion:1,payload:{role:'link',directory:true}}};
  const links=['Museum A','Museum B','Museum A','Museum C'].map((name,i)=>({
    role:'link',name,ref:'r'+i,sameOriginLink:true,...(i===2&&{pointer:'offscreen'})
  }));
  const blocked=['Museum A','Museum B'].map((name,i)=>({
    ruleId:'r'+i,status:i?'active':'candidate',nameHash:hashSiteSkillName(name),review:'rejected'
  }));
  const skills={approaches:async()=>blocked};
  const reply=scene({result:{search:{from:0,to:4,total:5},partialSearch:true,items:links}}).reply;
  const result=await track('one',context,cmd,reply,skills);
  assert.equal(result.hint,undefined);
  assert.deepEqual(result.avoid.map(h=>h.currentTarget.ref),['r0','r1','r2']);
  assert.ok(result.avoid.every(h=>h.match==='avoid-approach' && h.requiresVerification && !h.verified));
});

function routePart(task,index,from,to,name,elapsedMs=120,checks=2) {
  return {
    evidence:headingProof(task+'_'+index,{taskId:'op_'+task}),url:to,goal,metrics:{elapsedMs,checks},
    approach:{...approach,pageHash:hashSiteSkillName(from),nameHash:hashSiteSkillName(name)}
  };
}

const start='https://'+site+'/';
async function learn(api,...parts) {
  for (const p of parts) await api.evolve(p.evidence,p);
  if (parts.length>1) return api.reviewChain(parts);
  const [p]=parts;
  return api.review(p.evidence,{...p,verdict:'accepted'});
}

test('confirmed misrouting suspends only the bound path; older evidence cannot clear it and failure cost survives recovery',async t=>{
  const {api,read,restart}=await fixture(t);
  const a=n=>routePart(n,0,start,url,'First',90,1);
  const b=n=>routePart(n,0,start,url+'/alternative','Second',100,1);
  await learn(api,a(1));
  await learn(api,b(2));
  const [winner]=await api.approaches(lookup);
  assert.equal(winner.nameHash,a(1).approach.nameHash);
  const source={...a(1).approach,ruleId:winner.ruleId,destinationHash:winner.destinationHash};
  const before=await read();
  await api.miss({profileId:'other',taskId:'other'},source);
  await api.miss({profileId,taskId:'other'},{...source,goalHash:hashSiteSkillName('unrelated')});
  assert.equal(await read(),before);
  await api.miss({profileId,taskId:'misrouted'},source);
  const blocked=await read();
  await api.miss({profileId,taskId:'misrouted'},source);
  assert.equal(await read(),blocked);
  assert.equal((await restart().approaches(lookup))[0].nameHash,b(2).approach.nameHash);
  const old={...a(3),observedAt:1};
  await api.evolve(old.evidence,old);
  await assert.rejects(api.review(old.evidence,{...old,verdict:'accepted'}),{code:'SITE_REVIEW_NOT_BOUND'});
  assert.equal((await api.approaches(lookup))[0].competition,undefined);
  await learn(api,{...a(4),observedAt:Date.now()+1});
  const [closer]=await restart().approaches(lookup);
  // Without the miss A would win: 190*4/3 vs 200*3/2. With it,
  // A costs 190*5/3, making B cheaper despite A's extra endorsement.
  assert.equal(closer.nameHash,b(2).approach.nameHash);
  assert.equal(closer.competition.routes,2);
  assert.doesNotMatch(await read(),/misrouted|First|Second|catalog|alternative/u);
});

test('only independently endorsed, measured routes compete; compare complete time, proof cost and support',async t=>{
  const {api,read,restart,expire}=await fixture(t);
  const a=n=>routePart(n,0,start,url,'Directory',190,1);
  const b=n=>routePart(n,0,start,url,'Alternative',100,2);
  await learn(api,a(1));
  const other=b(2);
  await api.evolve(other.evidence,other);
  assert.equal((await api.approaches(lookup))[0].nameHash,a(1).approach.nameHash); // Pending alias cannot steer.
  await learn(api,other);
  const [first]=await restart().approaches(lookup);
  assert.equal(first.nameHash,a(1).approach.nameHash);
  assert.deepEqual(first.competition,{routes:2,accepted:1,checks:1,elapsedMs:190});
  await learn(api,b(3));
  const [next]=await restart().approaches(lookup);
  assert.equal(next.nameHash,other.approach.nameHash);
  assert.deepEqual(next.competition,{routes:2,accepted:2,checks:2,elapsedMs:100});
  assert.deepEqual(await api.approaches({...lookup,profileId:'wrong'}),[]);
  const before=await read();
  assert.equal((await learn(api,{...b(3),metrics:{elapsedMs:1,checks:1}})).changed,false);
  assert.equal(await read(),before);
  for(let n=4;n<14;n++) await learn(api,b(n));
  const [mature]=await restart().approaches(lookup);
  assert.equal(mature.competition.accepted,8);
  const recent=JSON.parse(await read()).learned.find(r=>r.ruleId===mature.ruleId);
  assert.equal(recent.approach.additional.length,6);
  assert.doesNotMatch(await read(),/Alternative|Directory|receipt_|op_\d+|profile_private|catalog/iu);
  await learn(api,b(14));
  await assert.rejects(api.review(b(14).evidence,{...b(14),verdict:'rejected'}),{code:'SITE_REVIEW_CONFLICT'});
  const no=b(15);
  const late=b(16);
  await api.evolve(late.evidence,late);
  await api.evolve(no.evidence,no);
  await api.review(no.evidence,{...no,verdict:'rejected'});
  await assert.rejects(api.review(late.evidence,{...late,verdict:'accepted'}),{code:'SITE_REVIEW_NOT_BOUND'});
  await assert.rejects(api.review(b(4).evidence,{...b(4),verdict:'accepted'}),{code:'SITE_REVIEW_NOT_BOUND'});
  assert.equal((await api.evolve(b(17).evidence,b(17))).changed,false);
  const blocked=await api.approaches(lookup);
  assert.equal(blocked.find(r=>r.review==='accepted').nameHash,first.nameHash);
  assert.equal(blocked.find(r=>r.review==='rejected').nameHash,mature.nameHash);
  await api.evolve(headingProof(21,{outcome:'failed'}),{url});
  assert.deepEqual(await api.approaches(lookup),[]);
  expire();
  assert.deepEqual(await api.approaches(lookup),[]);
});

test('missing data, exact ties, same-label alternatives and unapproved paths cannot win',async t=>{
  for (const mode of ['same-label','tie','missing','unapproved','malformed']) {
    const {api}=await fixture(t);
    const a=routePart(1,0,start,url,'A');
    const b=routePart(2,0,start,url+'/b',mode==='same-label'?'A':'B',mode==='tie'?120:80);
    await learn(api,a);
    if(mode==='unapproved') await api.evolve(b.evidence,b);
    else {
      if(mode==='missing') delete b.metrics;
      if(mode==='malformed') b.metrics.checks=-1;
      await learn(api,b);
    }
    const tied=await api.approaches(lookup);
    assert.equal(tied.length,2,mode);
    assert.ok(tied.every(r=>!r.competition),mode);
    const items=['A','B'].map((name,i)=>({...item,name,ref:'r'+i,sameOriginLink:true}));
    const reply=scene({url:start,result:{search:{from:0,to:2,total:2},partialSearch:false,items}}).reply;
    const cmd={commandId:'dir',envelope:{kind:'find',authorizationVersion:1,payload:{role:'link',directory:true}}};
    assert.equal(await createApproachTracker()('id',{goal,autoLearn:true,version:1,profileId},cmd,reply,api),undefined,mode);
  }
});

test('three-hop shortcut discovery stays scoped across restart and evicts older failed trials',async t=>{
  const {api,restart,read,expire}=await fixture(t);
  const via=url+'/via', middle=url+'/middle', destinationHash=hashSiteSkillName(url);
  const accepted=await learn(api,routePart(1,0,start,via,'Via'),routePart(1,1,via,middle,'Middle'),
    routePart(1,2,middle,url,'Final'));
  const next=restart();
  assert.deepEqual(await next.shortcutTarget(profileId,goal,start),{pageHash:lookup.pageHash,destinationHash});
  for (const args of [['another',goal,start],[profileId,'different',start],[profileId,goal,via]])
    assert.equal(await next.shortcutTarget(...args),undefined);
  const cmd={commandId:'dir',envelope:{kind:'find',authorizationVersion:1,payload:{role:'link',directory:true}}};
  const discover=async (service,name)=>{
    const items=[{...item,ref:'r1',name:'Via',sameOriginLink:true},
      {...item,ref:'r2',name,sameOriginLink:true,destinationHash}];
    return createApproachTracker()('id',{goal,autoLearn:true,version:1,profileId},cmd,
      scene({url:start,result:{search:{from:0,to:2,total:2},partialSearch:false,items}}).reply,service);
  };
  const {hint,shortcut}=await discover(next,'Faster');
  assert.equal(hint.currentTarget.ref,'r1');
  assert.equal(shortcut.saves,2);
  assert.equal(shortcut.ref,'r2');
  const source={...approach,ruleId:hint.ruleId,shortcutChain:accepted.chain.id,destinationHash};
  for (let n=0;n<10;n++) await next.miss({profileId,taskId:'miss'+n},
    {...source,nameHash:hashSiteSkillName('Trap '+n)});
  const current=restart();
  assert.equal((await discover(current,'Trap 9')).shortcut,undefined);
  assert.equal((await discover(current,'Trap 2')).shortcut,undefined);
  assert.equal((await discover(current,'Trap 1')).shortcut.ref,'r2');
  assert.equal((await discover(current,'Faster')).hint.chain.id,accepted.chain.id);
  assert.doesNotMatch(await read(),/Trap|Faster|catalog|middle/iu);
  expire();
  assert.equal(await current.shortcutTarget(profileId,goal,start),undefined);
});

test('compare total costs of a reviewed path and a shortcut; rolling back one hop excludes whole path',async t=>{
  const {api}=await fixture(t);
  const via=url+'/via';
  const a=routePart(1,0,start,via,'Via',10,1);
  const b=routePart(1,1,via,url,'Arrival',400,1);
  const chain=await learn(api,a,b);
  const direct=routePart(2,0,start,url,'Direct',250,2);
  await learn(api,direct);
  const [winner]=await api.approaches(lookup);
  assert.equal(winner.nameHash,direct.approach.nameHash);
  assert.deepEqual(winner.competition,{routes:2,accepted:1,checks:2,elapsedMs:250});
  await api.rollback({ruleId:chain.rules[1].ruleId,profileId});
  const [remaining]=await api.approaches(lookup);
  assert.equal(remaining.ruleId,winner.ruleId);
  assert.equal(remaining.competition,undefined);
});

test('fresh discovery binds only the winning path and never silently substitutes its runner-up',async t=>{
  const {api}=await fixture(t);
  const via=url+'/via';
  const direct=routePart(1,0,start,url,'Direct',700,2);
  const a=routePart(2,0,start,via,'Via',100,1);
  const b=routePart(2,1,via,url,'Arrival',100,1);
  await learn(api,direct);
  const accepted=await learn(api,a,b);
  const items=['Direct','Via'].map((name,i)=>({...item,name,ref:'r'+i,sameOriginLink:true}));
  const cmd={commandId:'dir',envelope:{kind:'find',authorizationVersion:1,payload:{role:'link',directory:true}}};
  const discover=items=>createApproachTracker()('id',{goal,autoLearn:true,version:1,profileId},cmd,
    scene({url:start,result:{search:{from:0,to:items.length,total:items.length},partialSearch:false,items}}).reply,api);
  const {hint}=await discover(items);
  assert.equal(hint.chain.id,accepted.chain.id);
  assert.deepEqual(hint.competition,{routes:2,accepted:1,checks:2,elapsedMs:200});
  assert.equal(hint.currentTarget.ref,'r1');
  assert.equal(hint.verified,false);
  assert.equal(hint.requiresVerification,true);
  assert.equal((await discover([items[0]]))?.hint,undefined);
  assert.equal((await discover([...items,{...items[1],ref:'r3'}]))?.hint,undefined);
});

test('a shared route with a different first or middle choice is not evidence of a rename',async t=>{
  for(const index of [0,1]) {
    const {api,read,restart}=await fixture(t);
    const pages=[start,url+'/main',url+'/section',url];
    const path=task=>['First','Middle','Hours'].map((name,i)=>routePart(task,i,pages[i],pages[i+1],
      i===index ? task===1?'Quick':'Full' : name,task===1?30:3000));
    const a=path(1), b=path(2);
    const original=await learn(api,...a);
    for (const p of b) await api.evolve(p.evidence,p);
    const before=await read();
    const old=a[index].approach.nameHash, replacement=b[index].approach.nameHash;
    for(const names of [undefined,[],[old],[old,replacement],[replacement,'untrusted text']]) {
      b[index].sourceNames=names;
      await assert.rejects(api.reviewChain(b),{code:'SITE_REVIEW_CONFLICT'});
      assert.equal(await read(),before);
    }
    const [hint]=await restart().approaches({...lookup,pageHash:a[index].approach.pageHash});
    assert.equal(hint.chain.id,original.chain.id);
    assert.equal(hint.nameHash,old);
  }
});

test('one changed label repairs a whole chain atomically, after repeated traversals; no stale or partial review',async t=>{
  const {api,restart,read}=await fixture(t);
  const a=url+'/a', b=url+'/b';
  const path=(task,middle='Old')=>[
    routePart(task,0,start,a,'First'),routePart(task,1,a,b,middle),routePart(task,2,b,url,'Last')];
  const original=await learn(api,...path(1));
  await learn(api,...path(2));
  const before=await read();
  const change=path(3,'New');
  const [first,alias,last]=change;
  const unrelated=hashSiteSkillName('Unrelated');
  alias.sourceNames=[alias.approach.nameHash,unrelated];
  const replay=await api.evolve(first.evidence,first);
  assert.equal(replay.changed,false);
  assert.equal(replay.bound,true);
  assert.equal(await read(),before);
  await api.evolve(alias.evidence,alias);
  const old=await api.approaches({...lookup,pageHash:alias.approach.pageHash});
  assert.equal(old[0].nameHash,path(1)[1].approach.nameHash);
  const [suffix]=await api.approaches({...lookup,pageHash:last.approach.pageHash});
  assert.equal(suffix.chain.id,original.chain.id);
  await api.evolve(last.evidence,last);
  const pending=await read();
  await assert.rejects(restart().reviewChain(change),{code:'SITE_REVIEW_NOT_BOUND'});
  await assert.rejects(api.reviewChain([first,alias]),{code:'SITE_REVIEW_CONFLICT'});
  assert.equal(await read(),pending);
  const repaired=await api.reviewChain(change);
  assert.ok(!(await read()).includes(unrelated));
  assert.notEqual(repaired.chain.id,original.chain.id);
  assert.equal((await restart().reviewChain(change)).changed,false);
  await assert.rejects(restart().reviewChain(path(1)),{code:'SITE_REVIEW_NOT_BOUND'});
  const oldAgain=path(4)[1];
  assert.equal((await api.evolve(oldAgain.evidence,oldAgain)).changed,false);
  const conflicting=path(5,'Different');
  conflicting[0].approach.nameHash=hashSiteSkillName('New first');
  for(const p of conflicting) await api.evolve(p.evidence,p);
  const state=await read();
  await assert.rejects(api.reviewChain(conflicting),{code:'SITE_REVIEW_CONFLICT'});
  assert.equal(await read(),state);
  for(const [index,p] of change.entries()) {
    const [hint]=await restart().approaches({...lookup,pageHash:p.approach.pageHash});
    assert.equal(hint.chain.id,repaired.chain.id);
    assert.equal(hint.chain.index,index);
    assert.equal(hint.nameHash,p.approach.nameHash);
  }
});
