import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { createFastSession, validateFastCommand } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

const origin = 'http://test.example';
async function fixture(t, html) {
  await registerFastReferenceSelector({ selectors });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({contentType:'text/html',body:route.request().url() === origin+'/' ? html : '<h1>Child</h1>'}));
  const page = await context.newPage();
  await page.goto(origin);
  const authorization = { scope:'profile', accountId:'local', version:1, resourceIds:['*'], allowedActions:['*'], origins:[origin] };
  const session = createFastSession({ page, context, input: { operationId:'local', authorization, showCursor:false },
    durable: async type => type==='authorize' ? { authorization } : { acknowledged:true } });
  t.after(()=>session.dispose());
  let i = 0;
  const send = (kind, payload = {})=> session.execute({kind, commandId:'c'+i++, operationId:'local', authorizationVersion:1, payload});
  const initial = await send('observe');
  const act = (params={}, actions=[{type:'click',target:{selector:'button'}}]) => send('browse',{actions,...params});
  return {send,act,page,initial};
}

test('delayed search reads a typed result or explicit empty marker, never resubmits or exposes input',async t=>{
  const {act,page}=await fixture(t,`<input type=search><button>Find</button><main></main>
    <script>window.count=0;document.querySelector('button').onclick=()=>{
      const box=document.querySelector('main');box.innerHTML='<progress></progress>';
      const marker=++window.count===1?'hit':'nothing';
      setTimeout(()=>box.innerHTML='<p id="'+marker+'">Finished</p>',260)
    }</script>`);
  const readiness = {scope:'main',results:'#hit',empty:'#nothing',input:'input',timeoutMs:1800};
  for (const state of ['ready','empty']) {
    const r=await act({readiness},[{type:'fill',target:{selector:'input'},value:'sample'},{type:'click',target:{selector:'button'}}]);
    assert.equal(r.status,'confirmed',JSON.stringify(r.result));
    assert.deepEqual(r.result.readiness,{state,inputMatched:true});
    assert.equal(r.result.verification.businessResultVerified,false);
    assert.equal(compactOperationsReply(r).result.readiness.state,state);
  }
  assert.equal(await page.evaluate(()=>window.count),2);
});

test('a same-document article change with a temporarily blank title does not return the old story', async t => {
  const {act,page}=await fixture(t,`<title>Index</title><button onclick="go()">Read</button><main>Old story</main>
    <script>window.taps=0; function go(){
      window.taps++;
      history.pushState({}, '', '/new-story');
      document.title='';
      setTimeout(()=>{document.querySelector('main').textContent='New story';document.title='Article'},480)
    }</script>`);
  const r=await act();
  assert.equal(r.status,'confirmed');
  assert.equal(r.title,'Article');
  assert.match(JSON.stringify(r.result.observation),/New story/);
  assert.doesNotMatch(JSON.stringify(r.result.observation),/Old story/);
  assert.equal(await page.evaluate(()=>window.taps),1);
});

test('an SPA history move and a spinner cannot certify old rows as new results', async t => {
  const {act,page}=await fixture(t,`<button onclick="go()">Search</button><main><p>Old</p></main>
    <script>function go() {
      history.pushState({}, '', '?q=next');
      const root = document.querySelector('main');
      root.setAttribute('aria-busy', 'true');
      setTimeout(()=>root.removeAttribute('aria-busy'), 80);
      setTimeout(()=>root.querySelector('p').textContent='New', 650);
    }</script>`);
  const r=await act({readiness:{scope:'main',results:'p',timeoutMs:1800}});
  assert.deepEqual(r.result.readiness,{state:'ready'});
  assert.equal(await page.locator('p').innerText(),'New');
  assert.doesNotMatch(JSON.stringify(r),/"stamp":/);
});

test('stale results, conflicting markers and a busy deadline never become success',async t=>{
  const {act,page}=await fixture(t,'<button>Find</button><main><p>Old</p></main>');
  const check=async opts=>(await act({readiness:{timeoutMs:260,...opts}})).result.readiness;
  assert.equal((await check({results:'p'})).reason,'preexisting');
  assert.equal((await check({results:'p',empty:'p'})).reason,'conflicting-signals');
  await page.locator('main').evaluate(el=>el.setAttribute('aria-busy','true'));
  assert.equal((await check({results:'p'})).state,'loading');
  await page.locator('main').evaluate(el=>el.setAttribute('aria-busy','false'));
  assert.equal((await check({blocked:'main'})).state,'blocked');
});

test('new tab is discovered once, exact matching is opt-in, unauthorized tabs are omitted', async t=>{
  const {act,initial,page}=await fixture(t,'<button onclick="window.open(\'/child\')">Go</button>');
  const before=page.listenerCount('popup');
  const r=await act();
  assert.equal(r.result.transition,'new-tab',JSON.stringify(r.result));
  assert.equal(r.result.newTabs.length,1);
  assert.equal(r.result.newTabs[0].selected,false);
  assert.equal(r.result.newTabs[0].opener,true);
  assert.equal(r.pageId,initial.pageId);
  assert.equal(r.result.progress,undefined);
  await page.locator('button').evaluate(el=>el.onclick=()=>{ window.open('http://other.example/secret'); });
  const denied=await act();
  assert.equal(denied.result.omittedTabs,1);
  assert.doesNotMatch(JSON.stringify(denied),/other.example|secret/);
  await page.locator('button').evaluate(el=>el.onclick=()=>{window.open('/child')});
  const followed=await act({followTab:origin+'/child'});
  assert.equal(followed.status,'confirmed',JSON.stringify(followed.result));
  assert.equal(followed.url,origin+'/child');
  assert.equal(followed.pageId,followed.result.newTabs[0].pageId);
  assert.notEqual(followed.pageId,initial.pageId);
  assert.equal(page.listenerCount('popup'),before);
});

test('feedback contracts cannot change normal batches, accept arbitrary options or skip verification',()=>{
  const actions=[{type:'click',target:{selector:'button'}}];
  assert.throws(()=>validateFastCommand({kind:'browse',payload:{actions:[{type:'key',target:{selector:'button'},key:'Escape'}]}}),/value/);
  for (const config of [{followTab:true},{followTab:'file:///bad'},{readiness:{timeoutMs:10000}},
      {readiness:{input:'input'}},{readiness:{secret:'text'}},{readiness:{},verify:[{selector:'p',text:'test'}]}]) {
    assert.throws(()=>validateFastCommand({kind:'browse',payload:{actions,...config}}),{code:'INVALID_COMMAND'});
  }
  assert.throws(()=>validateFastCommand({kind:'batch',payload:{actions,readiness:{}}}),{code:'INVALID_COMMAND'});
});
