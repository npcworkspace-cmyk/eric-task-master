import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentCli } from '../src/lib/agent-cli.mjs';

function dependencies(input, send) {
  return {
    assertAllowedOptions() {}, emit() {}, parseIntegerOption: Number,
    cliError: (code, message) => Object.assign(Error(message), { code }),
    apiContext: async () => ({ manager: { capabilities: ['agent.direct', 'operations.durable', 'agent.live-workflow'] } }),
    parseJsonInput: async () => input,
    requestJson: async (_, path, { body }) => send(path, body)
  };
}

test('ops start respects explicit session settings while retaining the CLI defaults', async () => {
  for (const input of [{}, { mode:'batch', commandLimit:2, showCursor:true }]) {
    const sent = [];
    await runAgentCli('ops', 'start', [], {}, dependencies(input, (_, body) => {
      sent.push(body);
      return {ok:true, operation:{id:'op_lab'}};
    }));
    assert.deepEqual(sent, [{mode:'operations', showCursor:false, ...input}]);
  }
});

test('short open stays live while ops open honors explicit Manager settings', async () => {
  for (const group of ['ops','direct']) {
    const input = {mode:'batch', showCursor:true};
    const deps = dependencies(input, (path, body) => {
      if (path.startsWith('/v1/operations?')) {
        assert.deepEqual(body, group === 'direct' ? {mode:'operations', showCursor:false, direct:true, allowTemporary:true} : input);
        return {ok:true, operation:{id:'op_lab',taskId:'task'}};
      }
      assert.equal(new URL(path, 'http://localhost').searchParams.get('view'), group === 'direct' ? 'direct' : null);
      assert.equal(body.commandId, 'open-page');
      return {ok:true, command:{commandId:body.commandId, status:'confirmed'}};
    });
    await runAgentCli(group, 'open', ['https://example.test/'], {}, deps);
  }
});

for (const [group, action] of [['direct','do'], ['ops','command']]) {
  test(group + ' validates explicit IDs before dispatch and accepts old Manager receipts without retrying', async () => {
    const input = {kind:'observe'}, sent = [], output = [];
    const deps = dependencies(input, (path, body) => {
      sent.push({view:new URL(path, 'http://localhost').searchParams.get('view'), body});
      return {ok:true, command:{commandId:body.commandId, status:'confirmed', map:{commandId:body.commandId}}};
    });
    deps.emit = reply => output.push(reply);
    const send = detail => runAgentCli(group, action, ['op_lab'], {input:'-',detail}, deps);
    for (const id of [null, '', 1, ['id'], {}]) {
      input.commandId = id;
      await assert.rejects(send('compact'), {code:'INVALID_COMMAND_ID'});
    }
    assert.equal(sent.length, 0);
    delete input.commandId;
    await send('compact');
    assert.match(sent[0].body.commandId, /^cmd_[a-f0-9]{32}$/u);
    assert.equal(Boolean(output[0].map), group !== 'direct');
    input.commandId = 'explicit';
    await send('full');
    assert.deepEqual(sent.map(r => r.view), [group === 'direct' ? 'direct' : null, null]);
    assert.deepEqual(sent[1].body, input);
    assert.equal(output[1].map.commandId, 'explicit');
  });

  test(group + ' foreground rejects the wrong receipt without losing its original ID', async () => {
    const input = {kind:'observe', commandId:'keep-id', sessionGuard:{taskId:'task', after:'prior'}};
    const sent = [];
    const deps = dependencies(input, (_, body) => {
      sent.push(body);
      return { ok:true, command:{commandId:'other', status:'confirmed'} };
    });
    await assert.rejects(runAgentCli(group, action, ['op_lab'], {input:'-'}, deps), {
      code:'INVALID_MANAGER_RESPONSE', details:{operationId:'op_lab',commandId:'keep-id',doNotReplay:true}
    });
    assert.deepEqual(sent, [input]);
  });
}

test('lost first navigation stays bound to the opening receipt, never relaunches', async () => {
  const sent = [];
  const deps = dependencies({}, (path, body) => {
    sent.push(body);
    if (path.startsWith('/v1/operations?')) return {ok:true, operation:{id:'op_lab',taskId:'task'}};
    throw Object.assign(Error('lost'), {code:'MANAGER_UNREACHABLE'});
  });
  await assert.rejects(runAgentCli('ops', 'open', ['https://example.test/'], {}, deps), {
    code:'MANAGER_UNREACHABLE', details:{operationId:'op_lab', taskId:'task', commandId:'open-page',doNotReplay:true}
  });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].sessionGuard, {taskId:'task', after:null});
});
