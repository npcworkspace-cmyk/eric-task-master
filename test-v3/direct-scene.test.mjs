import assert from 'node:assert/strict';
import test from 'node:test';
import { canStream, directCommand } from '../src/lib/direct-command.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';

const origin = 'https://catalog.example';
const item = origin + '/products/1';
const lookup = [['click','r1'], ['read','r2','changed']];

async function fixture(t, onHandoff) {
  const state = { pageId:'A', pageVersion:'1:doc:1', url:item, title:'Catalog' };
  const authorization = { version:1, scope:'profile', accountId:'profile:qa', origins:[origin],
    resourceIds:['*'], allowedActions:['click','read'] };
  const page = {}, tabs = [page], clicks = [];
  let serial = 0, sampled = false;
  const browserAdapter = {
    page, meta:async () => ({...state}), invalidate() {}, dispose:async () => {},
    observe:async () => {
      // Change the scene only after the post-click result was sampled.
      if (sampled) { sampled = false; onHandoff?.(state,tabs); }
      return {...state,items:[{ref:'r1',role:'button',name:'Check'}, {ref:'r2',tag:'output',text:'Price'}]};
    },
    act:async () => { clicks.push(state.url); },
    sampleResult:async () => {
      if (!clicks.length) return 'Before';
      sampled = true;
      return 'After';
    },
    waitForChange:async (_,ms) => new Promise(resolve => setTimeout(resolve,ms))
  };
  const session = createFastSession({page,context:{pages:() => tabs},browserAdapter,
    input:{operationId:'op_test',authorization,showCursor:false},
    durable:async type => type === 'authorize' ? {authorization} : {acknowledged:true}});
  t.after(() => session.dispose());
  const execute = steps => session.execute({commandId:'cmd' + ++serial,operationId:'op_test',
    authorizationVersion:1,...directCommand(steps)});
  assert.equal((await execute(['see'])).status,'confirmed');
  return {state,clicks,execute,browserAdapter};
}

test('same-document route switch after see stops before the direct gesture', async t => {
  const {state,clicks,execute} = await fixture(t);
  state.url = origin + '/products/2';
  state.pageVersion = '1:doc:2';
  const reply = await execute(lookup);
  assert.deepEqual(clicks,[]);
  assert.equal(reply.status,'stopped');
  assert.equal(reply.reason,'SCENE_CHANGED');
  assert.equal(canStream(reply),false);
});

test('same-document route switch during target validation stops before any click', async t => {
  const {state,clicks,execute,browserAdapter} = await fixture(t);
  browserAdapter.validateAction = async () => {
    state.url = origin + '/products/2';
    state.pageVersion = '1:doc:2';
  };
  const reply = await execute(['click','r1']);
  assert.deepEqual(clicks,[]);
  assert.equal(reply.status,'stopped');
  assert.equal(reply.reason,'SCENE_CHANGED');
  assert.equal(canStream(reply),false);
});

for (const [change, mutate] of [
  ['document replacement', state => { state.pageVersion = '2:newdoc:9'; state.url = origin + '/products/2'; }],
  ['popup', (_,tabs) => tabs.push({})]
]) {
  test('changed read rejects ' + change + ' during final observation without replay', async t => {
    const {clicks,execute} = await fixture(t,mutate);
    const reply = await execute(lookup);
    assert.deepEqual(clicks,[item]);
    assert.equal(reply.status,'stopped');
    assert.equal(reply.reason,'SCENE_CHANGED');
    assert.equal(reply.result.doNotReplay,true);
    assert.equal(reply.result.actions,undefined);
    assert.equal(canStream(reply),false);
  });
}
