import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const now = Date.UTC(2026, 0, 1);
const row = (operationId, commandId, mark) => ({ operationId, commandId, status:'confirmed',
  createdAt:new Date(now).toISOString(), envelope:{ kind:'observe', mark } });
async function fixture(t, options = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-command-index-'));
  t.after(() => removeTestTree(stateDir));
  const open = () => new OperationsStore({ stateDir, now:() => now, ...options }).init();
  const store = await open();
  await store.update(d => {
    d.operations = [{ id:'A', taskId:'first' }, { id:'B', taskId:'second' }];
    d.commands = [row('A','c',1), row('B','c',2), row('A','c',3), row('A','x:c',4), row('A:x','c',5)];
  });
  return { store, open };
}

test('hot command lookup preserves first-match semantics across operations, append and pending completion', async t => {
  const { store } = await fixture(t);
  const read = async (task, id) => (await store.readAuthorizationContext(task, id, {kind:'observe'})).commands[0];
  assert.equal((await read('first','c')).envelope.mark, 1);
  assert.equal((await read('second','c')).envelope.mark, 2);
  assert.equal(await read('first','absent'), undefined);
  const find = (op, id) => store.project(d => store.findCommand(d, op, id));
  assert.equal((await find('A','x:c')).envelope.mark, 4);
  assert.equal((await find('A:x','c')).envelope.mark, 5);
  let previous;
  await store.project(d => { previous = d; });
  const options = { activeCommandId:'next' };
  await store.update(d => {
    d.commands.push({ ...row('A','next',6), status:'pending' }, row('A','c',7));
  }, options);
  assert.equal(store.findCommand(previous,'A','next'), undefined);
  assert.equal((await read('first','next')).status,'pending');
  assert.equal((await read('first','c')).envelope.mark, 1);
  await store.update(d => {
    const active = store.findCommand(d,'A','next');
    active.status = 'confirmed';
    active.envelope.mark = 8;
  }, options);
  const selected = await read('first','next');
  assert.equal(selected.status,'confirmed');
  assert.equal(selected.envelope.mark,8);
  selected.envelope.mark = 9;
  assert.equal((await read('first','next')).envelope.mark,8);
});

test('mutable, reordered, edited, expired and restored records never inherit stale positions', async t => {
  let elapsed = 0;
  const { store, open } = await fixture(t, { now:() => now + elapsed, retentionMs:100 });
  const lookup = (db, id) => db.project(d => db.findCommand(d,'A',id)?.envelope.mark);
  assert.equal(await lookup(store,'c'),1);
  await store.update(d => {
    assert.equal(store.findCommand(d,'A','c'), d.commands[0]);
    d.commands.reverse();
    assert.equal(store.findCommand(d,'A','c'), d.commands[2]);
    d.commands.length = 4;
    d.commands[1].commandId = 'new';
    d.commands[1].updatedAt = new Date(now + 80).toISOString();
  });
  assert.equal(await lookup(store,'c'),3);
  assert.equal(await lookup(store,'new'),4);
  assert.equal(await lookup(store,'x:c'),undefined);
  const restored = await open();
  assert.equal(await lookup(restored,'c'),3);
  await restored.update(() => {});
  assert.equal(await lookup(restored,'new'),4);
  elapsed = 101;
  await restored.update(() => {});
  assert.equal(await lookup(restored,'c'),undefined);
  assert.equal(await lookup(restored,'new'),4);
  const fake = { commands:Object.freeze([row('A','c',10)]) };
  assert.equal(store.findCommand(fake,'A','c'), fake.commands[0]);
  fake.commands[0].commandId = 'different';
  assert.equal(store.findCommand(fake,'A','c'), undefined);
});

test('failed admission cannot poison the next index; hot projections still fence tampering', async t => {
  const { store } = await fixture(t, { maxBytes: 64 * 1024 });
  const read = id => store.readAuthorizationContext('first', id, {kind:'observe'});
  await read('c');
  await assert.rejects(store.update(d => { d.commands.push({ ...row('A','bad',6), status:'pending' }); },
    { activeCommandId:'bad' }), {code:'COMMAND_CAPACITY_REQUIRED'});
  await store.update(d => { d.commands.push(row('A','replacement',7)); }, { activeCommandId:'replacement' });
  assert.equal((await read('bad')).commands.length,0);
  assert.equal((await read('replacement')).commands[0].envelope.mark,7);
  await appendFile(store.store.journalPath, 'tamper');
  await assert.rejects(read('replacement'), {code:'STATE_STORE_EXTERNALLY_MODIFIED'});
});

test('an indexed command is hot metadata only; a changed cold reply still fails verification', async t => {
  const { store } = await fixture(t);
  await store.update(d => { d.commands[0].reply = { text:'large'.repeat(1000) }; });
  const receipt = await store.project(d => store.findCommand(d,'A','c'));
  assert.equal(receipt.reply, undefined);
  assert.equal((await store.hydrateCommand(receipt)).reply.text.length,5000);
  await writeFile(store.evidence.filePath(receipt.replyRef), Buffer.alloc(receipt.replyRef.bytes));
  await assert.rejects(store.hydrateCommand(receipt), { code:'OPERATIONS_EVIDENCE_INVALID' });
  await assert.rejects(store.readAuthorizationContext('first','c'), { code:'STATE_STORE_EXTERNALLY_MODIFIED' });
});
