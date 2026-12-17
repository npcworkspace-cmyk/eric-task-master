import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, selectors } from 'playwright';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';

async function fixture(t, provider = 'chrome', owned = false) {
  await registerFastReferenceSelector({ selectors });
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  t.after(() => browser.close());
  const origin = 'http://safe.test';
  const context = await browser.newContext();
  const page = await context.newPage();
  if (owned) context.isTaskCreatedPage = candidate => candidate === page;
  await context.route('**/*', route => route.fulfill({ contentType:'text/html', body:
    '<!doctype html><div><button>Apply</button></div><div></div><p>Before</p>' }));
  await page.goto(origin);
  await context.newPage();
  // Deterministically delay page-world frames, not Playwright's actionability checks.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
    window.hits = [];
    document.addEventListener('click', e => {
      hits.push([e.target.tagName, e.isTrusted]);
      document.querySelector('p').textContent = 'After';
    });
  });
  const authorization = { scope:'profile', version:1, accountId:'qa', resourceIds:['*'], allowedActions:['*'], origins:[origin] };
  const session = createFastSession({ page, context, input:{ operationId:'qa', authorization, showCursor:false,
    browserSelection:{kind:'profile',provider} },
    durable: async type => type === 'authorize' ? {authorization} : {acknowledged:true} });
  t.after(() => session.dispose());
  let next = 0;
  const send = (kind,payload={}) => session.execute({kind,payload,operationId:'qa',commandId:'c'+next++,authorizationVersion:1});
  await send('observe');
  const click = (expected={selector:'p',text:'After'}) => send('browse',{actions:[{type:'click',target:{selector:'button'},expected}]});
  return {page,click,send,origin};
}

async function tabFixture(t, provider) {
  const {page,send,origin} = await fixture(t, provider);
  await page.evaluate(() => {
    const b = document.querySelector('button');
    b.parentElement.setAttribute('role','tablist');
    b.id = 'apply';
    b.setAttribute('role','tab');
    b.setAttribute('aria-selected','false');
    b.setAttribute('aria-controls','content');
    b.onclick = () => b.setAttribute('aria-selected','true');
  });
  const click = (override={}) => send('browse', {
    actions:[{ type:'click', target:{selector:'#apply'},
      expected:{selector:'#apply',attribute:'aria-selected',equals:'true'} }],
    outcome:{id:'tab',origin,mode:'state',checks:[{selector:'#apply[aria-selected="true"]',text:'Apply'}]},
    ...override
  });
  return {page,click};
}

test('throttled tab button uses one trusted click and all three independent readbacks', async t => {
  const {page,click} = await tabFixture(t);
  const r = await click();
  assert.equal(r.status,'confirmed',JSON.stringify(r.result));
  assert.equal(r.result.actions[0].result?.method,'verified-button-point');
  assert.equal(r.result.actions[0].expectedMatched,true);
  assert.equal(r.result.outcome.verified,true);
  assert.equal(r.result.outcome.samples,3);
  assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
  const again = await click();
  assert.equal(again.status,'confirmed');
  assert.notEqual(again.result.actions[0].result?.method,'verified-button-point');
});

test('tabs without matching outcome or on another provider keep ordinary actionability checks', async t => {
  for (const provider of ['chrome','bitbrowser']) {
    const {page,click} = await tabFixture(t, provider);
    const r = await click(provider === 'chrome' ? {outcome:undefined} : {});
    assert.equal(r.status,'confirmed',r.reason);
    assert.notEqual(r.result.actions[0].result?.method,'verified-button-point');
    assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
  }
});

test('a hover color transition on a stable tab does not block a verified click', async t => {
  const { page, click } = await tabFixture(t);
  await page.addStyleTag({ content:'button{color:black;background-color:white;border:1px solid black} button:hover{color:red;background-color:blue;border-color:green;transition:color 2s, background-color 2s, border-color 2s}' });
  const result = await click();
  assert.equal(result.status,'confirmed',result.reason);
  assert.equal(result.result.actions[0].result?.method,'verified-button-point');
  assert.equal(result.result.outcome.samples,3);
  assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
});

test('decorated tab controls use native actionability instead of a coordinate press', async t => {
  const { page, click } = await tabFixture(t);
  await page.evaluate(() => document.querySelector('button').append(document.createElement('span')));
  const r = await click();
  assert.equal(r.status,'confirmed',r.reason);
  assert.notEqual(r.result.actions[0].result?.method,'verified-button-point');
  assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
});

for (const change of ['panel','selected','role','list','cover','motion']) {
  test('late tab change cancels press: '+change, async t => {
    const {page,click} = await tabFixture(t);
    await page.evaluate(change => {
      const b = document.querySelector('button');
      b.onpointerover = () => {
        if (change === 'panel') b.setAttribute('aria-controls','other');
        if (change === 'motion') b.animate([{transform:'none'},{transform:'translateX(5px)'}], {duration:1000,delay:200});
        if (change === 'selected') b.setAttribute('aria-selected','true');
        if (change === 'role') b.removeAttribute('role');
        if (change === 'list') b.parentElement.removeAttribute('role');
        if (change === 'cover') document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;opacity:0"></div>');
      };
    }, change);
    const r = await click();
    assert.equal(r.reason,'STALE_OBSERVATION');
    assert.equal(r.result.details.pressSent,false);
    assert.equal(r.result.details.targetCheck,change === 'motion' ? 'animation' : change === 'cover' ? 'hit-test' : 'tab');
    assert.deepEqual(await page.evaluate(() => hits),[]);
  });
}

test('BitBrowser slow frame needs a task-created tab and an exact new result', async t => {
  const {page,click} = await fixture(t, 'bitbrowser', true);
  const locator = page.locator.bind(page);
  let evals = 0;
  page.locator = (selector, options) => {
    const target = locator(selector, options);
    if (selector === 'button') {
      const evaluate = target.evaluate.bind(target);
      target.evaluate = (...args) => { evals++; return evaluate(...args); };
    }
    return target;
  };
  await page.evaluate(() => {
    window.frameRequests = 0;
    window.requestAnimationFrame = () => { ++frameRequests; return 0; };
  });
  const result = await click();
  assert.equal(result.result.actions[0].result?.method, 'verified-button-point');
  assert.equal(result.result.actions[0].expectedMatched, true);
  assert.deepEqual(await page.evaluate(() => hits), [['BUTTON',true]]);
  assert.equal(await page.evaluate(() => frameRequests), 0, 'owned background hit checks must not wait for page frames');
  // Inspect the surface, then recheck after the pointer move. The initial
  // node binding uses evaluateHandle and does not need the portal probe.
  assert.equal(evals, 2);
});

test('a portal option still uses its own hit check when the verified button path declines', async t => {
  const {page,send} = await fixture(t, 'bitbrowser', true);
  await page.evaluate(() => {
    document.querySelector('button').outerHTML = '<div id="choice" role="option" style="width:100px;padding:20px">Apply</div>';
  });
  const result = await send('browse',{actions:[{
    type:'click',target:{selector:'#choice'},expected:{selector:'p',text:'After'}
  }]});
  assert.equal(result.status,'confirmed',result.reason);
  assert.equal(result.result.actions[0].result?.method,'verified-option-point');
  assert.equal(result.result.actions[0].expectedMatched,true);
  assert.deepEqual(await page.evaluate(() => hits),[['DIV',true]]);
});

test('verified slow frame follows an open shadow host and still refuses an outside overlay', async t => {
  const {page,send} = await fixture(t, 'bitbrowser', true);
  await page.evaluate(() => {
    const b = document.querySelector('button');
    const root = b.parentElement.attachShadow({mode:'open'});
    root.append(b);
    b.onpointerover = () => {
      if (window.coverOnMove) document.body.insertAdjacentHTML('beforeend',
        '<div style="position:fixed;inset:0;opacity:0"></div>');
    };
  });
  const click = () => send('browse',{actions:[{type:'click',target:{selector:'button'},expected:{selector:'p',text:'After'}}]});
  const first = await click();
  assert.equal(first.result.actions[0].result?.method,'verified-button-point',first.reason);
  assert.deepEqual(await page.evaluate(() => hits),[['DIV',true]]);
  await page.mouse.move(300,300);
  await page.evaluate(() => { document.querySelector('p').textContent='Before'; window.coverOnMove=true; });
  assert.equal((await click()).reason,'STALE_OBSERVATION');
  assert.deepEqual(await page.evaluate(() => hits),[['DIV',true]]);
});

test('slow modal open and plain action each dispatch once with independently verified results', async t => {
  const {page,send} = await fixture(t, 'bitbrowser', true);
  await page.evaluate(() => {
    const open = document.querySelector('button');
    open.id = 'show';
    document.body.insertAdjacentHTML('beforeend','<dialog><button id="apply">Apply filter</button></dialog>');
    const dialog = document.querySelector('dialog');
    open.onclick = () => dialog.showModal();
    document.querySelector('#apply').onclick = () => {
      dialog.close();
      setTimeout(() => { document.querySelector('p').textContent = 'After modal'; }, 0);
    };
  });
  const r = await send('browse',{actions:[
    {type:'click',target:{selector:'#show'},expected:{selector:'dialog',state:'visible'}},
    {type:'click',target:{selector:'#apply'},expected:{selector:'p',text:'After modal'}}
  ]});
  assert.equal(r.status,'confirmed',r.reason);
  assert.equal(r.result.actions[0].expectedMatched,true);
  assert.equal(r.result.actions[0].result?.method,'verified-button-point');
  assert.equal(r.result.actions[1].result?.method,'verified-button-point');
  assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true],['BUTTON',true]]);
});

test('slow-frame public button: one trusted click with exact readback, never business proof', async t => {
  const {page,click} = await fixture(t);
  const r = await click();
  assert.equal(r.status,'confirmed',r.reason);
  assert.equal(r.result.actions[0].result?.method,'verified-button-point');
  assert.equal(r.result.actions[0].expectedMatched,true);
  assert.equal(r.result.verification.businessResultVerified,false);
  assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
  // Already true, so must use the normal Playwright path.
  const again = await click();
  assert.equal(again.status,'confirmed');
  assert.notEqual(again.result.actions[0].result?.method,'verified-button-point');
});

for (const change of ['replace','cover','disable','rename','move','reparent']) {
  test('no stale input on hover: ' + change, async t => {
    const {page,click} = await fixture(t);
    await page.evaluate(change => {
      const b = document.querySelector('button');
      b.onpointerover = () => {
        if (change === 'replace') b.replaceWith(b.cloneNode(true));
        if (change === 'cover') document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;opacity:0"></div>');
        if (change === 'disable') b.disabled = true;
        if (change === 'rename') b.textContent = 'Other';
        if (change === 'move') b.style.marginLeft = '12px';
        if (change === 'reparent') document.querySelector('div+div').append(b);
      };
    }, change);
    const r = await click();
    assert.equal(r.reason,'STALE_OBSERVATION', JSON.stringify([r.status,r.reason,r.result?.details]));
    assert.deepEqual(await page.evaluate(() => hits),[]);
  });
}

test('same stationary button reuses only the pointer; a replacement needs its own move', async t => {
  const {page,click} = await fixture(t);
  await page.evaluate(() => {
    window.moves = 0;
    addEventListener('mousemove', () => ++moves);
  });
  const apply = async () => {
    await page.evaluate(() => { document.querySelector('p').textContent = 'Before'; });
    const r = await click();
    assert.equal(r.result?.actions?.[0]?.result?.method,'verified-button-point',r.reason);
    return page.evaluate(() => moves);
  };
  assert.equal(await apply(),1);
  assert.equal(await apply(),1);
  await page.evaluate(() => {
    const b = document.querySelector('button');
    b.replaceWith(b.cloneNode(true));
  });
  assert.equal(await apply(),2);
  assert.deepEqual(await page.evaluate(() => hits),Array(3).fill(['BUTTON',true]));
});

test('an embedded document cannot inherit a top button click, with or without fast-path eligibility', async t => {
  const {page,click} = await fixture(t);
  await page.evaluate(() => {
    document.querySelector('button').innerHTML += '<iframe style="inset:0;position:absolute;width:100%;height:100%" srcdoc="Child"></iframe>';
  });
  for (const expected of [undefined,{selector:'p',text:'After',state:'visible'}]) {
    const r = await click(expected);
    assert.equal(r.reason,'TARGET_NOT_ACTIONABLE');
    assert.equal(r.result.details.dispatched,false);
  }
  assert.deepEqual(await page.evaluate(() => hits),[]);
});

test('lost up acknowledgement leaves one trusted click, unknown delivery, and no replay', async t => {
  const {page,click} = await fixture(t);
  const up = page.mouse.up.bind(page.mouse);
  page.mouse.up = async () => { await up(); throw Error('lost up'); };
  const r = await click();
  assert.equal(r.status,'stopped');
  assert.equal(r.result.delivery.doNotReplay,true);
  assert.equal(r.result.delivery.uncertain,true);
  assert.equal(r.result.delivery.dispatched,undefined);
  assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
});

test('ordinary clicks stay native for forms, compound predicates and other providers', async t => {
  for (const scenario of ['form','compound','other']) {
    const {page,click} = await fixture(t, scenario === 'other' ? 'bitbrowser' : 'chrome');
    if (scenario === 'form') await page.evaluate(() => {
      document.querySelector('div').innerHTML = '<form><button type="button">Apply</button></form>';
    });
    const r = await click(scenario === 'compound' ? {selector:'p',text:'After',state:'visible'} : undefined);
    assert.equal(r.status,'confirmed',r.reason);
    assert.notEqual(r.result.actions[0].result?.method,'verified-button-point');
    assert.deepEqual(await page.evaluate(() => hits),[['BUTTON',true]]);
  }
});
