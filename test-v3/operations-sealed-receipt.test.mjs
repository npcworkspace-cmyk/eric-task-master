import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { runFastSession } from '../src/runtime/fast-session.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { removeTestTree } from './test-fs.mjs';

async function fixture(t, resume = async () => {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-sealed-result-'));
  const task = { id:'worker', state:'waiting', waiting:{ id:'wait', reason:'operations-command' } };
  const taskService = {
    createOperation: async () => task, get: async () => task, resume,
    setOperationDurableHandler() {}
  };
  const profileStore = { getDefault: async () => ({ id:'test' }) };
  const service = await createOperationsService({ stateDir, taskService, profileStore });
  t.after(async () => { await service.close(); await removeTestTree(stateDir); });
  const commit = payload => service.durable(task.id, 'command-result', payload);
  return { stateDir, service, task, commit };
}

test('validate batch limits before Profile allocation and before starting an older Worker', async t => {
  const { service } = await fixture(t);
  for (const commandLimit of [0, 101, 1.5, '1', null]) {
    const input = { commandLimit, mode:'batch' };
    await assert.rejects(service.start({ ...input, profilePool:['test'] }), { code:'INVALID_COMMAND' });
    await assert.rejects(runFastSession({ input }), { code:'INVALID_COMMAND' });
  }
  assert.deepEqual((await service.store.read()).operations, []);
});

test('a second Worker result cannot rewrite hot or cold evidence, create events, or reinstate local actions', async t => {
  const { service, stateDir, commit } = await fixture(t);
  const op = await service.start();
  for (const status of ['confirmed','failed','stopped','unknown']) {
    const commandId = 'cmd-' + status, body = { commandId, kind:'observe' };
    await service.command(op.id, body);
    const reply = { commandId, status, result:{ text:status === 'confirmed' ? '原始'.repeat(1000) : 'first' } };
    await commit(reply);
    const first = await service.store.project(d => d);
    assert.equal(Object.hasOwn(first.commands.at(-1), 'replyRef'), status === 'confirmed');
    for (const duplicate of [reply, {commandId, status:'stopped', needsDecision:true}, {commandId, status:'confirmed', localActions:[{}]}]) {
      await assert.rejects(commit(duplicate), {code:'COMMAND_RESULT_SEALED', statusCode:409});
    }
    assert.deepEqual(await service.store.project(d => d), first);
    assert.deepEqual((await service.command(op.id, body)).reply, reply);
  }
  const restored = await new OperationsStore({stateDir:path.join(stateDir, 'operations')}).init();
  assert.deepEqual(await restored.read(), await service.store.read());
});

test('a lost delivery ACK permits one late original result and never resends', async t => {
  let sends = 0;
  const { service, commit } = await fixture(t, async () => { sends++; throw Error('lost delivery ACK'); });
  const op = await service.start();
  const body = {commandId:'late', kind:'observe'};
  await service.command(op.id, body);
  const reserved = (await service.store.read()).commands[0];
  assert.equal(reserved.status, 'unknown');
  assert.equal(reserved.delivered, true);
  assert.equal(Object.hasOwn(reserved, 'reply'), false);
  const reply = {commandId:body.commandId, status:'confirmed', result:{text:'actual'}};
  await commit(reply);
  await assert.rejects(commit({...reply,status:'failed'}), {code:'COMMAND_RESULT_SEALED'});
  assert.deepEqual((await service.command(op.id, body)).reply, reply);
  assert.equal((await service.get(op.id)).status, 'reconcile-required');
  assert.equal(sends, 1);
});

test('an undelivered reservation cancelled before dispatch is closed even without a reply', async t => {
  const { service, task, commit } = await fixture(t);
  const op = await service.start();
  task.state = 'running';
  const commandId = 'never-sent';
  const reservation = await service.command(op.id, {commandId,kind:'observe'});
  assert.equal(reservation.delivered, false);
  await service.action(op.id, {action:'takeover'});
  await assert.rejects(commit({commandId,status:'confirmed'}), {code:'COMMAND_RESULT_SEALED'});
  assert.equal((await service.store.read()).commands[0].status, 'stopped');
});

test('Worker does not submit a fallback stopped result if the commit ACK is lost', async t => {
  const { service, commit } = await fixture(t);
  const op = await service.start({ mode:'batch', commandLimit:1 });
  const body = {commandId:'committed',kind:'observe'};
  const reservation = await service.command(op.id, body);
  const page = {}, meta = {pageId:'p', pageVersion:'1:doc:0', url:'https://example.test/'};
  let attempts = 0, reads = 0;
  const runtime = {
    page, input:{operationId:op.id, mode:'batch', commandLimit:1, authorization:op.authorization},
    signal:new AbortController().signal,
    browserAdapter:{page, meta:async () => meta, observe:async () => ({...meta,items:[],total:0}), dispose:async () => {}},
    wait:async () => { assert.equal(++reads, 1); return reservation.envelope; },
    durable:async (type, payload) => {
      if (type !== 'command-result') return service.durable(op.taskId, type, payload);
      attempts++;
      await commit(payload);
      throw Error('lost commit ACK');
    }
  };
  await assert.rejects(runFastSession(runtime), {code:'COMMAND_RESULT_UNKNOWN'});
  assert.equal(attempts, 1);
  const saved = await service.command(op.id, body);
  assert.equal(saved.status, 'confirmed', saved.reply.reason);
  assert.equal(saved.reply.result.pageId, meta.pageId);
});
