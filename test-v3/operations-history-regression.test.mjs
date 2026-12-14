import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const time = Date.UTC(2026, 0, 1);
const stamp = ms => new Date(time + ms).toISOString();
const command = commandId => ({ commandId, createdAt: stamp(0), status: 'confirmed',
  envelope: { payload: { queries: [commandId, 'original'] } }, reply: { text: commandId } });

async function fixture(t, options = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-history-'));
  t.after(() => removeTestTree(stateDir));
  const open = () => new OperationsStore({ stateDir, now: () => time, ...options }).init();
  return { store: await open(), open };
}

test('generic history edits follow records across replacement, sorting and truncation, not old positions', async t => {
  const { store, open } = await fixture(t);
  await store.update(d => {
    d.commands = ['c', 'b', 'a'].map(command);
    d.actions = ['c', 'b', 'a'].map(commandId => ({ commandId, localReceipt: true, effect: false,
      createdAt: stamp(0), status: 'confirmed', verification: { values: [1, 2] } }));
  });
  await store.update(d => {
    const a = d.commands.at(-1);
    d.commands.sort((x, y) => x.commandId.localeCompare(y.commandId));
    d.commands.splice(1, 1, command('d'));
    a.envelope.payload.queries.splice(1, 1, 'changed');
    delete a.reply.text;
    d.actions = d.actions.slice(1).reverse();
    d.actions[0].verification.values.push(3);
  });
  await store.update(d => {
    d.commands.length = 2;
    d.commands[1].reply.text = 'new receipt';
  }, { activeCommandId: 'd' });
  const replay = await (await open()).read();
  assert.deepEqual(replay, await store.read());
  const expected = command('a');
  expected.envelope.payload.queries = ['a', 'changed'];
  expected.reply = {};
  assert.deepEqual(replay.commands, [expected, { ...command('d'), reply: { text: 'new receipt' } }]);
  assert.deepEqual(replay.actions.map(a => [a.commandId, a.verification.values]), [['a', [1, 2, 3]], ['b', [1, 2]]]);
});

test('a rejected async draft cannot contaminate later generic or single-command updates', async t => {
  const { store, open } = await fixture(t);
  await store.update(d => { d.commands = ['a', 'b'].map(command); });
  for (const opts of [{}, { activeCommandId: 'a' }]) {
    await assert.rejects(store.update(async d => {
      d.commands[0].envelope.payload.queries.push('failed');
      d.commands[0].reply.text = 'failed';
      await Promise.resolve();
      d.commands.pop();
      throw new Error('abort draft');
    }, opts), /abort draft/);
    assert.deepEqual((await store.read()).commands, ['a', 'b'].map(command));
  }
  await store.update(d => { d.commands[1].reply.text = 'committed'; }, { activeCommandId: 'b' });
  assert.deepEqual((await (await open()).read()).commands,
    [command('a'), { ...command('b'), reply: { text: 'committed' } }]);
});

test('after restart an unchanged lookup seals the next draft without appending a journal entry', async t => {
  const { store, open } = await fixture(t);
  await store.update(d => { d.commands.push(command('first')); });
  const restored = await open();
  const journal = restored.store.journalPath;
  const bytes = await readFile(journal);
  await restored.update(d => d.commands[0].commandId, { activeCommandId: 'lookup' });
  await restored.update(d => {
    assert.ok(Object.isFrozen(d.commands[0].envelope.payload));
  }, { activeCommandId: 'lookup' });
  assert.deepEqual(await readFile(journal), bytes);
  assert.deepEqual(await restored.read(), await store.read());
});

test('retaining an unread draft cannot mutate live or future history', async t => {
  const { store, open } = await fixture(t);
  await store.update(d => { d.commands = [command('first')]; });
  let escaped;
  await store.update(d => { escaped = d; d.eventSequence = 1; });
  await store.update(d => { d.commands.push(command('second')); }, { activeCommandId: 'second' });
  assert.equal(escaped.commands.length, 1);
  escaped.commands[0].reply.text = 'late edit';
  await store.update(d => { d.eventSequence = 2; });
  assert.deepEqual((await store.read()).commands, [command('first'), command('second')]);
  assert.deepEqual(await store.read(), await (await open()).read());
});

test('replacing cold evidence frees its logical bytes without losing other receipts', async t => {
  const { store, open } = await fixture(t, { maxBytes: 275 * 1024 });
  const first = { ...command('first'), reply: { text: 'a'.repeat(60 * 1024) } };
  const second = { ...command('second'), reply: { text: 'b'.repeat(60 * 1024) } };
  for (const record of [first, second]) {
    await store.update(d => { d.commands.push(record); }, { activeCommandId: record.commandId });
  }
  const reserve = () => store.update(d => {
    d.commands.push({ commandId: 'pending', status: 'pending', createdAt: stamp(0) });
  }, { activeCommandId: 'pending' });
  await assert.rejects(reserve(), { code: 'COMMAND_CAPACITY_REQUIRED' });
  await store.update(d => { d.commands[0].reply = { text: 'small' }; }, { activeCommandId: 'first' });
  await reserve();
  const saved = await (await open()).read();
  assert.deepEqual(saved.commands[0].reply, { text: 'small' });
  assert.deepEqual(saved.commands[1], second);
  assert.equal(saved.commands[2].status, 'pending');
});

test('retention releases only expired terminal history, accounting for each copy of a shared receipt', async t => {
  let elapsed = 0;
  const { store, open } = await fixture(t, { now: () => time + elapsed, retentionMs: 100, maxBytes: 275 * 1024 });
  const reply = { text: 'x'.repeat(60 * 1024) };
  await store.update(d => {
    d.commands = [{ ...command('a'), reply }, { ...command('b'), reply, updatedAt: stamp(20) }];
    d.events = ['handled', 'pending'].map(state => ({ state, createdAt: stamp(0) }));
    d.actions = ['failed', 'unknown'].map(status => ({ status, createdAt: stamp(0) }));
  });
  const refs = await store.project(d => d.commands.map(c => c.replyRef));
  assert.ok(refs[0]?.sha256);
  assert.deepEqual(refs[1], refs[0]);
  const reserve = () => store.update(d => {
    d.commands.push({ commandId: 'next', status: 'pending', createdAt: stamp(elapsed) });
  }, { activeCommandId: 'next' });
  elapsed = 100;
  // One blob, two logical receipts. At the boundary both still count toward headroom.
  await assert.rejects(reserve(), { code: 'COMMAND_CAPACITY_REQUIRED' });
  elapsed++;
  await reserve();
  const reopened = await open();
  const saved = await reopened.read();
  assert.deepEqual(saved.commands.map(c => c.commandId), ['b', 'next']);
  assert.deepEqual(saved.commands[0].reply, reply);
  assert.deepEqual(saved.events.map(e => e.state), ['pending']);
  assert.deepEqual(saved.actions.map(a => a.status), ['unknown']);
  elapsed = 121;
  await reopened.update(() => {});
  assert.deepEqual((await (await open()).read()).commands.map(c => c.commandId), ['next']);
});
