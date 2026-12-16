import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { canStream, directCommand, directSee } from '../src/lib/direct-command.mjs';
import { runAgentCli } from '../src/lib/agent-cli.mjs';
import { startMapFixture } from './fixtures/map-cli.mjs';

test('one bounded gesture vocabulary for arguments, arrays and stream; guarded input stays intact', () => {
  const fill = ['fill', 'r2', 'Bristol'];
  assert.deepEqual(directCommand(fill), directCommand([fill]));
  assert.deepEqual(directCommand(['read','r2',3]),directCommand([['read','r2'],['read','r3']]));
  assert.throws(() => directCommand(['read',...Array(17).fill(1)]), {code:'INVALID_GESTURE'});
  assert.throws(() => directCommand(['read',1,'changed']), {code:'INVALID_GESTURE'});
  assert.deepEqual(directCommand([fill, ['click', 3]]), { kind: 'browse', payload: { direct:true, actions: [
    { type:'fill', target:{ref:'r2'}, value:'Bristol' }, { type:'click', target:{ref:'r3'} }
  ] } });
  const guarded = { kind:'batch', commandId:'only-once', payload:{ actions:[{type:'click',preflightId:'p'}] } };
  assert.equal(directCommand(guarded), guarded);
  for (const bad of [[], ['click', 'button'], ['click', -1], ['click','r1','ignored'], ['key','r1',''],
    [fill,['fill','r1']], [fill, ['see']], Array(17).fill(fill), { type:'click' }, null]) {
    assert.throws(() => directCommand(bad), {code:'INVALID_GESTURE'});
  }
  assert.throws(() => directSee(['r3'], { image:true }, {}), {code:'INVALID_OBSERVATION'});
  for (const result of [{readiness:{state:'blocked'}}, {readiness:{state:'loading'}}, {readiness:{state:'unknown'}},
    {observation:{blockers:['dialog']}}, {observation:{stability:{state:'unstable'}}}, {newTabs:[{}]}]) {
    assert.equal(canStream({status:'confirmed', result}), false);
  }
  assert.equal(canStream({status:'confirmed', result:{readiness:{state:'ready'}}}), true);
  for (const fields of [{fullReceiptRequired:true}, {pending:'cmd'}, {verificationLock:true}, {unresolvedActions:['id']},
    {result:{observation:{restricted:true}}}, {result:{priorDelivery:{doNotReplay:true}}}, {result:{humanOwned:true}}]) {
    assert.equal(canStream({status:'confirmed', ...fields}),false);
  }
});

test('a dropped response preserves its preassigned receipt key and never resends', async () => {
  const sent = [];
  const dependencies = {
    assertAllowedOptions() {}, parseIntegerOption:Number,
    apiContext:async () => ({manager:{capabilities:['agent.direct','operations.durable']}}),
    requestJson:async (_, path, {body}) => {
      sent.push(body);
      throw Object.assign(Error('connection lost'), {code:'MANAGER_UNREACHABLE'});
    }
  };
  await assert.rejects(runAgentCli('direct','do',['op_lab','click','r5'],{},dependencies), error => {
    assert.match(sent[0].commandId, /^cmd_[a-f0-9]{32}$/u);
    assert.deepEqual(error.details, {operationId:'op_lab', commandId:sent[0].commandId, doNotReplay:true});
    return true;
  });
  assert.equal(sent.length, 1);
});

const fixture = `<!doctype html><h1>Fare desk</h1><input aria-label="City">
  <button onclick="document.querySelector('output').textContent=document.querySelector('input').value;fetch('/record/check')">Check</button>
  <output>Waiting</output><button disabled>Blocked</button>`;

test('open → see → one Worker batch → repeated reads → close, no new session', {timeout:90000}, async t => {
  const { url, call, records } = await startMapFixture(t, fixture);
  await call(['open',url,'--profile='], null, 'INVALID_ARGUMENT');
  await call(['open',url,'--profile','A','--profile','B'], null, 'DUPLICATE_OPTION');
  await call(['open',url], {profileId:''}, 'INVALID_BROWSER_SELECTION');
  const opened = await call(['open',url]);
  const {id} = opened;
  assert.equal(opened.status, 'confirmed', JSON.stringify(opened));
  const {items} = opened;
  assert.equal(opened.state,'ready');
  assert.equal(opened.result.observation.items,undefined);
  const city = items.find(i => i.name === 'City').ref;
  const check = items.find(i => i.name === 'Check').ref;
  const output = items.find(i => i.text === 'Waiting' || i.name === 'Waiting').ref;
  assert.ok(opened.hints?.fill?.includes(city), JSON.stringify(opened));
  assert.ok(opened.hints.click?.includes(check), JSON.stringify(opened));
  assert.ok(opened.hints.read?.includes(output), JSON.stringify(opened));
  assert.ok(opened.hints.blocked?.includes(items.find(i => i.name === 'Blocked').ref));
  const seen = await call(['see', id, city]);
  assert.equal(seen.items[0].ref, city);
  const reply = await call(['do',id], [['fill',city,'Bath'],['click',check],['read',output]]);
  assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
  assert.equal(reply.result.actions.at(-1).text, 'Bath');
  assert.equal(reply.result.completed, 3);
  assert.deepEqual(records, ['check']);
  assert.equal(reply.id,id);
  const multi = await call(['do',id,'read',output,output]);
  assert.deepEqual(multi.result.actions.map(a => a.text), ['Bath','Bath']);
  const stored = await call(['ops','get',id,'--command',reply.commandId,'--detail','full']);
  assert.equal(stored.command.reply.result.actions.length, 3);
  assert.equal(stored.taskId, opened.taskId);
  const archived = await call(['see', id, 'receipt', reply.commandId]);
  assert.deepEqual(archived.command.reply,stored.command.reply);
  await call(['see',id,'receipt',reply.commandId,'--image'], null, 'INVALID_OBSERVATION');
  const one = await call(['do',id,'read',output.slice(1)]);
  assert.equal(one.result.actions[0].text, 'Bath');
  assert.equal(one.result.observation.metadataOnly, true);
  const capture = await call(['see', id, '--image']);
  assert.ok(capture.result.evidenceRef, JSON.stringify(capture));
  const collected = await call(['do',id], {key:'desk', pages:[{url,selector:'h1'}]});
  assert.equal(collected.records[0]?.text, 'Fare desk', JSON.stringify(collected));
  const current = await call(['see',id]);
  assert.notEqual(current.items.find(i => i.name === 'Check').ref, check);
  const stale = await call(['do',id,'click',check]);
  assert.equal(stale.status, 'stopped', JSON.stringify(stale));
  assert.equal(stale.result.completed, 0);
  const stopped = await call(['close',id]);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.state,'closed',JSON.stringify(stopped));
  assert.notEqual(stale.state, 'closed');
  assert.deepEqual(records, ['check']);
});

test('a changed same-node target blocks both direct clicks and Enter, not just a replaced ref', {timeout:90000}, async t => {
  const { url, call, records } = await startMapFixture(t, `<input aria-label="City"
    oninput="document.querySelector('button').textContent='Submit'">
    <button onclick="fetch('/record/submit')">Preview</button>`);
  const {id} = await call(['open',url]);
  for (const method of ['click','key']) {
    const { items } = await call(['do',id,'reload']);
    const ref = name => items.find(i => i.name === name).ref;
    const trigger = method === 'click' ? ['click',ref('Preview')] : ['key',ref('Preview'),'Enter'];
    const reply = await call(['do',id], [['fill',ref('City'),'Bath'],trigger]);
    assert.equal(reply.reason, 'STALE_OBSERVATION', JSON.stringify(reply));
    assert.equal(reply.result.completed, 1);
    assert.equal(reply.result.doNotReplay, true);
    const next = await call(['see',id]);
    assert.notEqual(next.items.find(i => i.name === 'Submit').ref, ref('Preview'));
  }
  assert.deepEqual(records, []);
});

test('direct stream stops at a blocker and never dispatches the next line; EOF leaves the session live', {timeout:90000}, async t => {
  const { url, call, records, state } = await startMapFixture(t, fixture);
  const {id,items} = await call(['open',url]);
  const ref = name => items.find(i => i.name === name).ref;
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli,'do',id,'--state-dir',state,'--stream'], {windowsHide:true});
  const done = once(child, 'close');
  let text = '';
  child.stdout.on('data', chunk => { text += chunk; });
  child.stdin.end([['see'],[['fill',ref('City'),'Bath'],['click',ref('Blocked')],['click',ref('Check')]],['click',ref('Check')]].map(a => JSON.stringify(a)).join('\n'));
  assert.equal((await done)[0], 0, text);
  const replies = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].status, 'confirmed');
  assert.equal(replies[1].reason, 'TARGET_NOT_ACTIONABLE');
  assert.equal(replies[1].result.completed, 1);
  assert.equal(replies[1].result.total, 3);
  assert.equal(replies[1].result.doNotReplay, true);
  assert.equal((await call(['see',id])).status, 'confirmed');
  assert.deepEqual(records, []);
});
