import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { removeTestTree } from './test-fs.mjs';

async function fixture(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-evidence-scan-'));
  t.after(() => removeTestTree(stateDir));
  const open = () => new OperationsStore({ stateDir });
  const first = await open().init();
  const commands = Array.from({ length: 13 }, (_, i) => ({
    commandId: 'command-' + i, createdAt: new Date().toISOString(), status: 'confirmed',
    reply: { text: 'proof-' + (i % 12) + '-中文'.repeat(600) }
  }));
  await first.update(d => { d.commands = commands; });
  return { open, commands, refs: await first.project(d => d.commands.map(c => c.replyRef)) };
}

test('startup verifies each distinct hash once with bounded parallel reads; hydration preserves order', async t => {
  const { open, commands, refs } = await fixture(t);
  const store = open();
  const read = store.evidence.read.bind(store.evidence);
  const seen = [];
  let count = 0, peak = 0;
  store.evidence.read = async ref => {
    peak = Math.max(peak, ++count);
    seen.push(ref.sha256);
    try { await turn(); return await read(ref); } finally { count--; }
  };
  await Promise.all([store.init(), store.init()]);
  assert.equal(peak, 4);
  assert.equal(count, 0);
  assert.equal(seen.length, 12);
  assert.deepEqual(new Set(seen), new Set(refs.map(ref => ref.sha256)));
  const saved = await store.read();
  assert.deepEqual(saved.commands, commands);
  assert.equal(seen.length, 25);
  assert.notEqual(saved.commands[0].reply, saved.commands[12].reply);
});

test('failed startup drains in-flight reads, stops new reads and fences the journal', async t => {
  const { open } = await fixture(t);
  const store = open();
  const read = store.evidence.read.bind(store.evidence);
  let started = 0, finished = 0;
  const failure = new Error('read failed');
  store.evidence.read = async ref => {
    if (++started === 1) throw failure;
    await turn();
    await read(ref);
    finished++;
  };
  await assert.rejects(store.init(), e => e === failure);
  assert.equal(started, 4);
  assert.equal(finished, 3);
  await assert.rejects(store.read(), e => e === failure);
  await assert.rejects(store.store.read(), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
});

test('same-length tampering with a late file blocks startup and a subsequent bulk read', async t => {
  const { open, refs } = await fixture(t);
  const live = await open().init();
  const ref = refs.at(-2);
  // A valid JSON document with the right length must still fail its hash.
  await writeFile(live.evidence.filePath(ref), '{}'.padEnd(ref.bytes, ' '));
  await assert.rejects(open().init(), { code: 'OPERATIONS_EVIDENCE_INVALID' });
  await assert.rejects(live.read(), { code: 'OPERATIONS_EVIDENCE_INVALID' });
});
