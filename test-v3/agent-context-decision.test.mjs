import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, selectors } from 'playwright';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { normalizeGoalPlan, planGoal } from '../src/runtime/agent-goal.mjs';
import { confirmOutcome } from '../src/runtime/browse-outcome.mjs';
import { validateProbe, entrySearch } from '../src/runtime/agent-probe.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { createFastSession, validateFastCommand } from '../src/runtime/fast-session.mjs';

const origin = 'https://decision.test';
const outcome = { id:'details', origin, checks:[{selector:'#result',text:'Changed'}] };
const request = { queries:['Open'], outcome };

test('goal inspection and final delivery proof reject the same missing, contradictory or foreign samples', async () => {
  const state={url:origin+'/demo',pageId:'tab',pageVersion:'1:doc:7'};
  const good={pageId:state.pageId,url:state.url,document:'doc',checks:[{matched:true,text:'Changed'}]};
  const goal=normalizeGoalPlan(request).outcome;
  for(const patch of [{reason:'missing-scope'},{checks:[]},{document:'other'},{url:origin+'/other'},{pageId:'other'}]) {
    const browser={readOutcome:async()=>({...good,...patch}),meta:async()=>state,
      probe:async()=>({...state,matches:[]})};
    const proof={...state,samples:2};
    await assert.rejects(confirmOutcome(goal,browser,proof,state),{code:'OUTCOME_UNVERIFIED'});
    assert.equal(proof.samples,2);
    const plan=await planGoal(request,browser,state).catch(error=>{
      assert.equal(error.code,'OUTCOME_SCOPE_CHANGED');
    });
    assert.ok(!plan?.proof?.existing);
  }
});
async function fixture(t, body) {
  await registerFastReferenceSelector({selectors});
  const chrome = await chromium.launch({channel:'chrome', headless:true});
  const context = await chrome.newContext();
  const page = await context.newPage();
  await page.route('**/*', route => route.fulfill({ contentType:'text/html;charset=utf-8', body:
    '<!doctype html><body><main>' + body + '</main><script>window.hits=0;onclick=()=>hits++</script>' }));
  await page.goto(origin+'/demo');
  const browser = createFastBrowser({ page, context:page.context() });
  t.after(async () => { await browser.dispose(); await chrome.close(); });
  const plan = async (context, options={}) => planGoal({...request,context,...options},browser,await browser.meta());
  return {browser,page,plan};
}

test('Chrome: exact public heading text is read independently of decorative icons, never as a click or ambiguous target',async t=>{
  const {page,browser}=await fixture(t,'<h2>Opening hours<a href="#hours" aria-label="Permalink"></a></h2>');
  const target={role:'heading',name:'Opening hours'};
  const guard={publicURL:(await browser.meta()).url};
  assert.equal(await browser.publicArticleAllowed(guard.publicURL),true);
  await assert.rejects(browser.read(target),{code:'TARGET_NOT_FOUND'});
  assert.equal(await browser.read(target,guard),'Opening hours');
  await assert.rejects(browser.locator(target),{code:'TARGET_NOT_FOUND'});
  await page.evaluate(()=>document.querySelector('main').append(document.querySelector('h2').cloneNode(true)));
  await assert.rejects(browser.read(target,guard),{code:'TARGET_NOT_FOUND'});
  await page.evaluate(()=>{document.querySelector('h2').remove();document.querySelector('h2').setAttribute('data-private','')});
  await assert.rejects(browser.read(target,guard),{code:'TARGET_NOT_FOUND'});
});

test('context is optional public text, never a broad or programmable fallback', () => {
  for (const context of [null, {}, ['Row'], '', ' ', 'x'.repeat(81), 'x@y', 'token=abc', '[REDACTED]', 'label…', '<b>hi</b>']) {
    assert.throws(() => validateProbe({queries:request.queries, context}), {code:'INVALID_COMMAND'});
    assert.throws(() => normalizeGoalPlan({...request, context}), {code:'INVALID_COMMAND'});
  }
  assert.throws(() => entrySearch({queries:request.queries, context:'Unused'}), {code:'INVALID_COMMAND'});
  assert.equal(normalizeGoalPlan({...request, context:'  Two  '}).context,'Two');
});

test('Chrome: complete scan disambiguates late targets by exact preceding heading, without dispatch or any change to proof', async t => {
  const {plan,page,browser}=await fixture(t, ['One','Two','Three','目标'].map(x=>
    '<article><h2>'+x+'</h2><button>Open</button></article>').join(''));
  const wide=await plan();
  assert.equal(wide.next,'disambiguate');
  assert.deepEqual(wide.contextHints.map(x=>x.context),['One','Two']);
  assert.ok(wide.contextHints.every(x=>!x.ref));
  const scoped=await plan('目标');
  assert.equal(scoped.next,'inspect-candidate');
  assert.equal(scoped.candidate.context,'目标');
  assert.equal(scoped.proof.verified,false);
  const actual=await browser.probe({queries:['Open'],scope:'article:last-child'});
  assert.equal(scoped.candidate.ref,actual.matches[0].recommended);
  assert.equal((await plan('目')).next,'probe');
  assert.equal((await plan('目标',{routeScope:'article:first-child'})).next,'probe');
  await page.evaluate(()=>document.querySelector('main').insertAdjacentHTML('beforeend','<p>'.repeat(2050)));
  assert.equal((await plan('目标')).next,'probe');
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<p id="result">Changed</p>'));
  assert.equal((await plan('目标',{outcome:{...outcome,mode:'state'},routeScope:'article:first-child'})).next,'done');
  assert.equal(await page.evaluate(()=>window.hits),0);
});

test('Chrome: a visible sibling tab in the same list can follow the target, never substitute a hidden or blocked record',async t=>{
  const list = text => '<div role="tablist"><button role="tab">Open</button><button role="tab">'+text+'</button></div>';
  const {plan,page}=await fixture(t,list('Alpha')+list('Beta'));
  const wide=await plan();
  assert.deepEqual(wide.contextHints.map(h=>h.sibling),['Alpha','Beta']);
  const found=await plan('ＢＥＴＡ');
  assert.equal(found.next,'inspect-candidate');
  assert.equal(found.candidate.context,'Beta');
  await page.evaluate(()=>document.querySelector('main').insertAdjacentHTML('beforeend','<div role="tablist"><button disabled role="tab">Open</button><button role="tab">Beta</button></div>'));
  assert.equal((await plan('Beta')).next,'disambiguate');
  await page.evaluate(()=>document.querySelector('main').lastElementChild.remove());
  await page.evaluate(()=>document.querySelectorAll('button')[2].style.cssText='position:relative');
  await page.addStyleTag({content:'main > :last-child {position:relative} main > :last-child::after {position:absolute;content:"";inset:0;opacity:0}'});
  assert.notEqual((await plan('Beta')).next,'inspect-candidate');
  assert.equal((await plan('Alpha')).next,'inspect-candidate');
  assert.equal(await page.evaluate(()=>window.hits),0);
});

test('Chrome: no anchor spill across rows, no leaked private or hidden heading, no click behind modal',async t=>{
  const {plan,page}=await fixture(t,
    '<table><tr><th scope="row">North</th><td><button>Open</button></td></tr>'+
    '<tr><th scope="row">South</th><td><button>Open</button></td></tr></table>'+
    '<article><h2 data-private>Never show</h2><button>Open</button></article>'+
    '<article><h2>Hide<span style="display:none">me</span></h2><button>Open</button></article>'+
    '<article><h2>Neighbor</h2><section data-row-id="other"><button>Open</button></section></article>');
  assert.equal((await plan('South')).next,'inspect-candidate');
  assert.equal((await plan('Neighbor')).next,'probe');
  assert.equal((await plan('Hideme')).next,'probe');
  assert.equal((await plan('Never show')).next,'probe');
  assert.doesNotMatch(JSON.stringify(await plan()),/Never show/);
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Stop</div>'));
  assert.equal((await plan('North')).next,'inspect-blocker');
});

test('Chrome find: hint only for clean native same-document-origin links; full heading retains tag',async t=>{
  const {browser,page}=await fixture(t,'<h1>Directory</h1><a href="/safe-path">Ready</a>'+
    '<a href="sub" target="_self">Also ready</a><a href="/file" download>Save</a>'+
    '<a href="/sub?foo=1">Query</a><a href="/sub#part">Hash</a><a href="https://other.test/">Outside</a>'+
    '<a href="https://a:b@decision.test/test">Credentials</a><a href="javascript:void(0)">Code</a>'+
    '<a href="/" target="_blank">Window</a><a href="/ping" ping="/tracking">Ping</a>'+
    '<a href="/event" onclick="return false">Scripted</a><a data-private href="/">Private</a>'+
    '<a href="/%3Ffoo">Encoded</a><a href="/%zz">Invalid</a><div role="link">Fake</div>'+
    '<a href="https://decision.test/safe-path">Ready again</a><a href="/secret=demo">Secret path</a>');
  const find=role=>browser.observe({maxItems:24,maxChars:36000},{role,exact:false});
  assert.equal((await find('heading')).items[0].tag,'h1');
  const links=await find('link');
  assert.deepEqual(links.items.filter(x=>x.sameOriginLink).map(x=>[x.name,x.linkKey]),[['Ready',1],['Also ready',2],['Ready again',1]]);
  assert.equal(links.items.some(x=>!x.sameOriginLink && x.linkKey),false);
  assert.equal((await browser.observe()).items.some(x=>x.linkKey || x.sameOriginLink),false);
  assert.doesNotMatch(JSON.stringify(links),/safe-path|a:b@|\/tracking/);
  await page.evaluate(()=>document.head.insertAdjacentHTML('beforeend','<base target="_blank">'));
  assert.deepEqual((await find('link')).items.filter(x=>x.sameOriginLink).map(x=>x.name),['Also ready']);
  await page.evaluate(()=>document.querySelector('base').setAttribute('href','https://elsewhere.test/'));
  assert.equal((await find('link')).items.filter(x=>x.sameOriginLink).length,0);
});

const directory = browser => browser.observe({maxChars:36000,maxItems:180},{role:'link',directory:true});
const click = ref => ({type:'click',target:{ref},effect:false,guardLink:true});
test('Chrome: directory excludes actions disguised as information links, credential pages and private content',async t=>{
  const risky=['/demo','/download','/logout','/sign-out','/SIGN_OUT','/account/intro','/co%6Efirm',
    '/foo/%2576erify','/download-pdf','/auth/token','/foo.tar.gz','/report.XLSX','/docs.pdf','/reset-password','/注册'];
  const {browser,page}=await fixture(t,risky.map(url=>'<a href="'+url+'">Documentation</a>').join('')+
    '<a href="/intro">Guide</a><a href="/hidden" data-private>Invisible content</a>');
  const found=await directory(browser);
  assert.deepEqual(found.items.filter(row=>row.sameOriginLink).map(row=>row.name),['Guide']);
  assert.doesNotMatch(JSON.stringify(found),/Invisible content/);
  for(const marker of ['<input type="password">','<span data-account-id="x">Current user</span>','<div role="dialog">Verify</div>']){
    await page.evaluate(markup=>document.body.insertAdjacentHTML('beforeend',markup),marker);
    assert.deepEqual((await directory(browser)).items,[]);
    await page.evaluate(()=>document.body.lastElementChild.remove());
  }
});

test('Chrome: a dormant drawer is not an entrance and cannot hide an active blocker',async t=>{
  const {browser,page}=await fixture(t,'<a href="/guide">Guide</a>'+
    '<aside role="dialog" style="position:fixed;left:-5000px"><a href="/old">Old</a></aside>');
  const first=await directory(browser);
  assert.deepEqual(first.items.map(i=>i.name),['Guide']);
  await page.locator('aside').evaluate(n=>n.style.left='0px');
  assert.equal((await directory(browser)).directoryGate,'dialog');
  await page.locator('aside').evaluate(n=>{n.style.left='-5000px';n.setAttribute('aria-modal','true');});
  assert.equal((await directory(browser)).directoryBlocked,true);
  await page.locator('aside').evaluate(n=>{n.removeAttribute('aria-modal');n.innerHTML='<input type=password>';});
  assert.equal((await directory(browser)).directoryBlocked,true);
});

test('Chrome: only a visible public menu owner can be hovered; hidden children need fresh find before a guarded click',async t=>{
  const {browser,page}=await fixture(t,'<style>.sub{display:none}li:hover>.sub{display:block}</style>'+
    '<nav><ul><li><button>Explore</button><ul class="sub">'+
    '<li><a href="/articles">Articles</a></li><li data-private><a href="/private">Private content</a></li>'+
    '<li><a href="/hidden" aria-hidden="true">Hidden content</a></li></ul></li>'+
    '<li><button disabled>Unavailable</button><ul class="sub"><li><a href="/more">No trigger</a></li></ul></li></ul></nav>');
  const initial=await directory(browser);
  assert.deepEqual(initial.items.map(row=>[row.name,row.pointer,row.revealLabel]),[['Articles','hidden','Explore']]);
  assert.doesNotMatch(JSON.stringify(initial),/Private content|Hidden content|No trigger/);
  const {revealRef,ref}=initial.items[0];
  await assert.rejects(browser.validateAction(click(ref),3000,{browse:true}),{code:'INVALID_TARGET'});
  await browser.act({type:'hover',target:{ref:revealRef},effect:false},3000,{...await browser.meta(),browse:true});
  assert.equal(await page.evaluate(()=>window.hits),0);
  await assert.rejects(browser.validateAction(click(ref),3000,{browse:true}),{code:'INVALID_TARGET'});
  const current=await browser.observe({maxItems:24},{role:'link',query:'articles',exact:true});
  assert.equal(current.items[0].ref,ref);
  assert.equal(current.items[0].pointer,undefined);
  await browser.validateAction(click(ref),3000,{browse:true});
  await browser.act(click(ref),3000,{...await browser.meta(),browse:true});
  assert.equal(page.url(),origin+'/articles');
});

test('Chrome: guarded discovery refuses rebinding the same node, including a hover-time destination change',async t=>{
  const {browser,page}=await fixture(t,'<a href="/help">Help</a>');
  for(const [name,value] of [['href','/different'],['target','_blank'],['aria-label','Changed'],['data-private','true']]){
    const initial=await directory(browser);
    const {ref}=initial.items[0];
    await page.evaluate(([k,v])=>document.querySelector('a').setAttribute(k,v),[name,value]);
    await assert.rejects(browser.validateAction(click(ref),3000,{browse:true}),{code:'STALE_OBSERVATION'});
    await page.evaluate(k=>{const a=document.querySelector('a');a.removeAttribute(k);a.href='/help';},name);
  }
  // Establish a stable first frame without hovering the link. Even a
  // Playwright trial hover can consume the mouseenter being tested.
  await page.mouse.move(400,300);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
  assert.equal(await page.locator('a').evaluate(el=>el.matches(':hover')),false);
  await page.evaluate(()=>document.querySelector('a').addEventListener('mouseenter',e=>{e.target.href='/changed';}));
  const {ref}=(await directory(browser)).items[0];
  await browser.validateAction(click(ref),3000,{browse:true});
  await assert.rejects(browser.act(click(ref),3000,{...await browser.meta(),browse:true}),{code:'STALE_OBSERVATION'});
  assert.equal(await page.locator('a').getAttribute('href'),'/changed');
  assert.equal(await page.evaluate(()=>window.hits),0);
  assert.equal(page.url(),origin+'/demo');
});

test('Chrome: directory and exact find rotate discovery refs when a reused anchor changes identity',async t=>{
  const {browser,page}=await fixture(t,'<a href="/guide">Guide</a>');
  const exact=async name=>(await browser.observe({maxItems:24},{role:'link',query:name.toLowerCase(),exact:true})).items[0];
  let row=(await directory(browser)).items[0];
  assert.equal((await exact('Guide')).ref,row.ref);
  for(const [attribute,value] of [['href','/other'],['title','Another document'],['target','_self'],
    ['aria-label','New guide'],['target','_blank']]){
    await page.evaluate(([k,v])=>document.querySelector('a').setAttribute(k,v),[attribute,value]);
    await browser.observe(); // regular post-action observations must not erase the discovery binding
    const next=attribute==='href' ? await exact('Guide') : (await directory(browser)).items[0];
    assert.notEqual(next.ref,row.ref,attribute);
    assert.equal((await directory(browser)).items[0].ref,next.ref);
    assert.doesNotMatch(JSON.stringify(next),/\/other|Another document/);
    row=next;
  }
  assert.equal(row.sameOriginLink,undefined);
  assert.equal(await page.evaluate(()=>hits),0);
});

test('Chrome: menu and scroll reveal preserve unchanged refs, not new destinations under the old label',async t=>{
  const {browser,page}=await fixture(t,'<style>.sub{display:none}li:hover>.sub{display:block}</style>'+
    '<nav><ul><li><button>Explore</button><ul class="sub"><li><a href="/a">Guide</a></li></ul></li></ul></nav>'+
    '<div style="height:200vh"></div><a href="/b">More</a> <a href="/c">News</a>');
  const [hidden,steady,replaced]=(await directory(browser)).items;
  assert.equal(hidden.pointer,'hidden');
  assert.equal(replaced.pointer,'offscreen');
  await page.evaluate(()=>document.querySelector('button').addEventListener('mouseenter',()=>{
    document.querySelector('a').href='/change-on-hover';
  }));
  await browser.act({type:'hover',target:{ref:hidden.revealRef},effect:false},3000,{...await browser.meta(),browse:true});
  const now=(await directory(browser)).items[0];
  assert.equal(now.pointer,undefined);
  assert.notEqual(now.ref,hidden.ref);
  await page.evaluate(()=>{window.scrollTo(0,document.body.scrollHeight);document.querySelectorAll('a')[2].href='/change-on-scroll';});
  const exact=async query=>(await browser.observe({maxItems:24},{role:'link',query:query.toLowerCase(),exact:true})).items[0];
  const visible=await exact('More');
  assert.equal(visible.pointer,undefined);
  assert.equal(visible.ref,steady.ref);
  await browser.validateAction(click(visible.ref),3000,{browse:true});
  assert.notEqual((await exact('News')).ref,replaced.ref);
  assert.equal(await page.evaluate(()=>hits),0);
});

async function guardedFixture(t) {
  const {page,browser}=await fixture(t,'<a href="/delayed" style="display:block;width:200px;height:60px">Guide</a>');
  const authorization={version:1,scope:'profile',origins:[origin],resourceIds:['*'],accountId:'public',allowedActions:['read','click']};
  const session=createFastSession({page,context:page.context(),browserAdapter:browser,
    input:{operationId:'demo',authorization,showCursor:false},
    durable:async kind=>kind==='authorize'?{authorization}:{acknowledged:true}});
  t.after(()=>session.dispose());
  const issue=(kind,payload,scene)=>session.execute({schemaVersion:1,operationId:'demo',commandId:kind,
    kind,authorizationVersion:1,payload,...scene});
  const found=await issue('find',{role:'link',directory:true});
  assert.equal(found.status,'confirmed',found.reason);
  const {ref}=found.result.items[0];
  const perform=timeoutMs=>issue('browse',{actions:[{type:'click',guardLink:true,target:{ref}}],timeoutMs},
    {pageId:found.pageId,pageVersion:found.pageVersion});
  return {page,browser,perform};
}

test('Chrome: a link moving in a slow background tab settles before its only trusted click',async t=>{
  const {page,perform}=await guardedFixture(t);
  const other=await page.context().newPage();
  const front=await other.evaluate(()=>document.visibilityState);
  await page.evaluate(()=>{
    // Simulate a minimized Windows tab even on headless builds where every
    // page reports visible. Native layout, interception and clicks remain real.
    Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});
    window.trusted=0;
    const a=document.querySelector('a');
    a.addEventListener('click',e=>{e.preventDefault();if(e.isTrusted)window.trusted++});
    const started=performance.now();
    const move=setInterval(()=>{
      const ms=performance.now()-started;
      a.style.transform='translateX('+Math.min(400,ms/4)+'px)';
      if(ms>=1600)clearInterval(move);
    },10);
  });
  const reply=await perform(8000);
  assert.equal(reply.status,'confirmed',JSON.stringify(reply.result?.details||reply.reason));
  assert.deepEqual(await page.evaluate(()=>[hits,window.trusted]),[1,1]);
  assert.equal(await other.evaluate(()=>document.visibilityState),front);
});

test('Chrome: a partial transparent cover blocks guarded hover quickly, before any native click',async t=>{
  const {page,perform}=await guardedFixture(t);
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend',
    '<div style="position:fixed;top:10px;left:80px;width:60px;height:55px;opacity:0"></div>'));
  const start=performance.now();
  const reply=await perform(10000);
  assert.equal(reply.reason,'TARGET_NOT_ACTIONABLE',JSON.stringify(reply.result));
  assert.equal(reply.result.details.phase,'link-hover');
  assert.equal(reply.result.details.dispatched,false);
  assert.equal(reply.result.details.next,'inspect-blocker');
  assert.equal(reply.result.delivery,undefined);
  assert.ok(performance.now()-start<4000);
  assert.equal(await page.evaluate(()=>hits),0);
});

test('Chrome: a native guarded click waiting on a slow navigation reports uncertain delivery, never replay',{timeout:30000},async t=>{
  const {page,browser,perform}=await guardedFixture(t);
  const responseGate=Promise.withResolvers();
  t.signal.addEventListener('abort',responseGate.resolve,{once:true});
  let requests=0;
  const clicks=[],lateReads=[];
  for(const method of ['meta','observe']){
    const original=browser[method].bind(browser);
    browser[method]=(...args)=>{
      if(requests)lateReads.push(method);
      return original(...args);
    };
  }
  await page.exposeFunction('recordTrusted',trusted=>clicks.push(trusted));
  await page.route('**/delayed',async route=>{
    requests++;
    await responseGate.promise;
    await route.fulfill({body:'<h1>Arrived</h1>',contentType:'text/html'}).catch(()=>{});
  });
  // Separate first-frame readiness from dispatch. Trial checks actionability
  // without clicking; the guarded hover still has its foreground cap.
  await page.bringToFront();
  await page.evaluate(async ()=>{
    document.addEventListener('click',e=>window.recordTrusted(e.isTrusted),true);
    await document.fonts.ready;
  });
  await page.locator('a').hover({trial:true,timeout:10000});
  assert.equal(await page.evaluate(()=>document.visibilityState),'visible');
  assert.equal(requests,0);
  assert.deepEqual(clicks,[]);
  try {
    const reply=await perform(4000);
    assert.equal(reply.status,'stopped',JSON.stringify(reply.result));
    assert.equal(reply.result.details.phase,'link-click');
    assert.equal(reply.result.delivery.uncertain,true);
    assert.equal(reply.result.delivery.doNotReplay,true);
    assert.equal(reply.result.delivery.next,'inspect-current-page');
    assert.equal(reply.result.details.dispatched,undefined);
    assert.equal(reply.pageId,undefined);
    assert.equal(reply.diagnostics,undefined);
    assert.equal(reply.observation,undefined);
    assert.deepEqual(lateReads,[]);
    assert.equal(requests,1);
    assert.deepEqual(clicks,[true]);
  } finally {
    responseGate.resolve();
  }
  await page.waitForURL(origin+'/delayed',{timeout:5000});
  assert.equal(requests,1);
  assert.deepEqual(clicks,[true]);
});

test('Chrome: publicOnly article closes on a restricted arrival, late modal and extraction failure without diagnostic body',async t=>{
  const {page,browser}=await fixture(t,'<h1>Topic</h1><p>sample-content</p>');
  const authorization={version:1,scope:'profile',origins:[origin],resourceIds:['*'],accountId:'public',allowedActions:['read']};
  const session=createFastSession({page,context:page.context(),browserAdapter:browser,
    input:{operationId:'demo',authorization,showCursor:false},
    durable:async kind=>kind==='authorize'?{authorization}:{acknowledged:true}});
  t.after(()=>session.dispose());
  let n=0;
  const command=payload=>({schemaVersion:1,operationId:'demo',commandId:'article'+(++n),
    kind:'extract',authorizationVersion:1,payload:{mode:'article',selector:'body',publicOnly:true,...payload}});
  for(const change of [{publicOnly:'yes'},{mode:'pdf'}])assert.throws(()=>validateFastCommand(command(change)),{code:'INVALID_COMMAND'});
  const run=payload=>session.execute(command(payload));
  assert.match(JSON.stringify((await run()).result.records),/sample-content/);
  const blocked=reply=>{
    assert.deepEqual(reply.result,{mode:'article',restricted:true,records:[]});
    assert.equal(reply.title,undefined);
    assert.doesNotMatch(JSON.stringify(reply),/sample-content/);
  };
  for(const marker of ['<input type=password>','<dialog open>Modal</dialog>','<span data-private>Private</span>','<div data-account-id="owner">Record</div>']){
    await page.evaluate(html=>document.body.insertAdjacentHTML('beforeend',html),marker);
    blocked(await run());
    assert.match(JSON.stringify((await run({publicOnly:false})).result.records),/sample-content/);
    await page.evaluate(()=>document.body.lastElementChild.remove());
  }
  const bad=await run({selector:'[broken'});
  assert.equal(bad.status,'stopped');
  assert.equal(bad.observation,undefined);
  assert.doesNotMatch(JSON.stringify(bad),/sample-content/);
  const check=browser.publicArticleAllowed;
  let count=0;
  browser.publicArticleAllowed=async url=>{
    if(++count===2)await page.evaluate(()=>document.title='Verify you are human');
    return check(url);
  };
  blocked(await run());
  assert.equal(count,2);
});
