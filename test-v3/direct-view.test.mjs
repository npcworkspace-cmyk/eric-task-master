import test from 'node:test';
import assert from 'node:assert/strict';
import { directView } from '../src/lib/direct-view.mjs';
import { directReceipt } from '../src/lib/direct-command.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

const page = { pageId: 'p1', pageVersion: 'v1' };
const receipt = items => ({ ...page, commandId: 'cmd1', status: 'confirmed', result: { ...page, items } });
const button = { ref: 'r1', role: 'button', kind: 'button', name: 'Preview' };
const field = { ref: 'r2', role: 'textbox', kind: 'text', name: 'City', editable: true };

test('successful read-only probe ambiguity is advisory without weakening other stop states', () => {
  const result = { search: { from: 0, to: 11, total: 11 },
    matches: [{ count: 11, ambiguous: true, truncated: true, candidates: [{ ref: 'r1' }] }] };
  const reply = { ...page, status: 'confirmed', readOnlyProbe: true, result };
  const present = value => directReceipt(value, 'compact', 'op_probe');
  assert.equal(present(reply).state, 'ready');
  assert.equal(present(reply).result.matches[0].ambiguous, true);
  assert.equal(present(reply).result.matches[0].recommended, undefined);
  assert.equal(present({ ...reply, result: { ...result, loading: true } }).state, 'waiting');
  for (const delta of [{ blockers: ['dialog'] }, { accessBarrier: 'sign-in' }, { warning: 'PARTIAL_DOM' },
    { partialSearch: true }, { verificationHandoff: { locked: true } }]) {
    assert.equal(present({ ...reply, result: { ...result, ...delta } }).state, 'blocked');
  }
  assert.equal(present({ ...reply, readOnlyProbe: undefined }).state, 'blocked');
  assert.equal(present({ ...reply, result: { ...result, matches: [{ truncated: true }] } }).state, 'blocked');
  assert.equal(present({ ...reply, unresolvedActionCount: 1 }).state, 'uncertain');
});

test('one direct scene without copies, including diagnostic observations and stop states', () => {
  const scene = { ...page, items:[field], continuation:{offset:1} };
  for (const [partial, state] of [
    [{status:'confirmed', result:{observation:scene}},'ready'],
    [{status:'confirmed', result:{...scene,loading:true}},'waiting'],
    [{status:'stopped', observation:scene, reason:'STALE_OBSERVATION'},'blocked'],
    [{status:'confirmed', result:{...scene,ambiguous:true}},'blocked'],
    [{status:'confirmed', result:{observation:scene,doNotReplay:true}},'uncertain'],
    [{status:'unknown',observation:scene},'uncertain']
  ]) {
    const raw = { ...page, ...partial };
    const original = structuredClone(raw);
    const r = directReceipt(raw, 'compact', 'op_x');
    assert.equal(r.id,'op_x');
    assert.equal(r.state,state);
    assert.deepEqual(r.items,scene.items);
    assert.equal(JSON.stringify(r).match(/"items":/gu).length,1);
    assert.deepEqual((r.result?.observation ?? r.observation ?? r.result).continuation, scene.continuation);
    if (state !== 'ready') assert.equal(r.hints,undefined);
    assert.deepEqual(raw,original);
  }
  assert.equal(directReceipt({status:'stopped',unresolvedActionCount:1},'compact','op_x',true).state,'uncertain');
});

test('a requested close is small, never hides failed or unconfirmed cleanup', () => {
  const task = {state:'stopped',error:{code:'TASK_STOPPED'}};
  const raw = {ok:true,id:'op_x',taskId:'t',task,status:'stopped',cleanup:{status:'confirmed'}};
  const close = data => directReceipt(data,'compact',raw.id,true);
  assert.deepEqual(close(raw), {ok:true,id:'op_x',state:'closed',items:[],taskId:'t',status:'stopped',cleanup:raw.cleanup});
  assert.equal(directReceipt(raw,'full',raw.id,true),raw);
  for (const changed of [{cleanup:{status:'unconfirmed'}},{task:{...task,cleanup:{status:'pending'}}},
    {task:{...task,error:{code:'TASK_PROCESS_STILL_ALIVE'}}},{task:{state:'running'}}]) {
    const r = close({...raw,...changed});
    assert.notEqual(r.state,'closed');
    assert.deepEqual(r.task,changed.task ?? raw.task);
  }
});

test('open, see and action observation hints index only the displayed compact controls', () => {
  const raw = receipt([
    { ref:'r1', tag:'button', name:'Preview', control:{kind:'button'} },
    { ref:'r2', tag:'input', name:'City', editable:true, control:{kind:'text'} },
    { ref:'r3', tag:'select', name:'Sort', control:{kind:'select'} },
    { ref:'r4', tag:'output', text:'Waiting' },
    { ref:'r5', tag:'input', name:'From', editable:true, control:{kind:'text',readonly:true} },
    { ref:'r6', tag:'button', name:'Check', control:{kind:'button',disabled:true} },
    { ref:'r7', tag:'select', name:'Cities', control:{kind:'select',multiple:true} },
    { ref:'r8', tag:'button', name:'Search', control:{kind:'submit'} },
    { ref:'r9', tag:'a', name:'Catalog', sameOriginLink:true }
  ]);
  const expected = { click:['r1','r9'], fill:['r2'], select:['r3'], read:['r4'], blocked:['r5','r6'] };
  const see = compactOperationsReply(raw, { direct:true });
  assert.deepEqual(directView(see).hints, expected);
  const normal = compactOperationsReply(raw);
  assert.equal(normal.result.items[0].kind, undefined);
  assert.equal(directView(normal).hints.fill, undefined);
  const nested = compactOperationsReply({ ...raw, result:{ observation:raw.result,
    actions:[{ actionId:'a1', status:'confirmed', text:'Waiting' }] } }, { direct:true });
  const before = structuredClone(nested);
  const { hints, ...rest } = directView(nested);
  assert.deepEqual(hints, expected);
  assert.deepEqual(nested, before);
  assert.deepEqual(rest, before);
});

test('uncertain, sensitive, truncated and consequential items get no interaction hints', () => {
  for (const props of [{kind:'submit'}, {kind:'reset'}, {kind:undefined}, {role:'link'}, {role:'textbox'},
    {name:'Submit'}, {name:'保存'}, {description:'Accept'}, {text:'Delete'}, {nameExact:false}, {nameRange:{}},
    {textContinuation:{}}, {private:true}, {value:'[REDACTED]'}, {warning:'UNREADABLE_ELEMENT'}, {error:'unknown'},
    {region:'dialog'}, {ambiguous:true}, {ref:'r0'}, {ref:'r1,click'}, {ref:undefined,selector:'#peer'}]) {
    const input = receipt([{...button, ...props}]);
    assert.equal(directView(input), input, JSON.stringify(props));
  }
  for (const props of [{kind:'email'}, {kind:'password'}, {name:'One-time password'}, {name:'验证码'},
    {name:'CVV'}, {name:'One time code'}, {name:'信用卡'}, {name:'Phone number'}, {sensitive:true},
    {kind:'select'}, {kind:'tel'}, {editable:false}]) {
    const input = receipt([{...field, ...props}]);
    assert.equal(directView(input), input, JSON.stringify(props));
  }
  for (const other of [{...button,name:'Another'}, {...button,ref:'r2',name:'ＰＲＥＶＩＥＷ'}]) {
    const input = receipt([button, other]);
    assert.equal(directView(input), input);
  }
});

test('directReceipt respects site-specific warnings, stream gates and explicit full detail', () => {
  const reply = {...receipt([button,field]),siteWarnings:[{ref:button.ref,action:'click',reason:'NO_CHANGE'}]};
  const {hints,...rest} = directReceipt(reply,'compact');
  assert.deepEqual(hints,{fill:['r2']});
  assert.deepEqual(rest,{...reply, id:undefined, state:'ready',items:reply.result.items,result:page});
  assert.equal(directReceipt(reply,'full'),reply);
  for (const props of [{identityStatus:{warning:'CHANGED'}}, {manualLock:true}, {operationStatus:'paused'},
    {storageFailure:true}, {unresolvedActionCount:1}, {result:{...reply.result,loading:true}},
    {result:{...reply.result,accessBarrier:true}}, {result:{...reply.result,blockers:['dialog']}},
    {result:{...reply.result,delivery:{doNotReplay:true}}}]) {
    assert.equal(directReceipt({...reply,...props},'compact').hints,undefined);
  }
});

test('obstructions never become gestures, and ambiguous or stale scenes stay untouched', () => {
  for (const props of [{disabled:true}, {readOnly:true}, {visible:false}, ...['covered','inert','hidden',
    'offscreen','clipped','no-pointer'].map(pointer => ({pointer}))]) {
    assert.deepEqual(directView(receipt([{...field, ...props}])).hints, {blocked:['r2']});
  }
  const input = receipt([field]);
  for (const props of [{warning:'PARTIAL_DOM'}, {ambiguous:true}, {pageId:'p2'}, {pageVersion:'v2'},
    {partialSearch:true}, {matches:[{truncated:true}]}, {matches:[{ambiguous:true}]}]) {
    const reply = {...input,result:{...input.result,...props}};
    assert.equal(directView(reply), reply);
  }
  for (const props of [{ok:false}, {status:'unknown'}, {needsDecision:true}, {fullReceiptRequired:true},
    {warnings:['warning']}, {pending:true}, {verificationLock:true}, {unresolvedActions:['a1']}]) {
    const reply = {...input,...props};
    assert.equal(directView(reply), reply);
  }
});

test('ASCII hint cap, compact envelope and continuation survive near-full receipts', () => {
  const input = receipt(Array.from({length:60}, (_,i) => (
    {ref:'r' + (100000000000 + i),tag:'output',text:'城市'+i}
  )));
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const view = directView(input);
  assert.ok(view.hints.read.length > 0 && view.hints.read.length < 60);
  assert.ok(bytes(view) - bytes(input) <= 384);
  const reply = receipt([button,field]);
  reply.result.continuation = {offset:2};
  reply.result.omitted = {after:10};
  for (let room = 0; room <= 90; room++) {
    const item = {...reply, ok:true, evidenceRef:''};
    item.evidenceRef = 'a'.repeat(4000 - room - JSON.stringify(item).length);
    const result = directView(item);
    const { hints, ...original } = result;
    assert.deepEqual(original,item);
    assert.ok(JSON.stringify(result).length <= 4000);
    if (room < 20) assert.equal(hints,undefined);
    if (room >= 60) assert.deepEqual(hints,{click:['r1'],fill:['r2']});
  }
});
