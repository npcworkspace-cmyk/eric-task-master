import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createOutputBudget } from '../src/lib/output-budget.mjs';
import { createOperationsDiagnostics } from '../src/lib/operations-diagnostics.mjs';
import { OperationsEvidenceStore } from '../src/lib/operations-evidence-store.mjs';
import { removeTestTree } from './test-fs.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'etm-storage-'));
  t.after(() => removeTestTree(root));
  return root;
}

test('forced budget checks share only a still queued scan and preserve the next safety boundary', async t => {
  const root = await fixture(t);
  const budget = await createOutputBudget({ root });
  const first = budget.assertWithinBudget();
  await Promise.resolve(); // first scan already started
  const burst = await Promise.all(Array.from({ length: 100 }, () => budget.assertWithinBudget()));
  assert.notEqual(await first, burst[0]);
  assert.ok(burst.every(snapshot => snapshot === burst[0]));
  await fs.writeFile(path.join(root, 'after.txt'), '123');
  assert.equal((await budget.assertWithinBudget()).bytes, 3);
});

test('trace wrap retains first failure, returns chronological snapshots and cannot retain arbitrary objects', () => {
  const trace = createOperationsDiagnostics({ limit: 4, clock: () => 12 });
  trace.mark('start', 'fail', { code: 'FIRST' });
  for (let i = 1; i <= 12; i++) trace.mark(String(i));
  trace.mark('last', { private: 'not allowed' });
  const snap = trace.snapshot({ private: 'not allowed' });
  assert.equal(snap.dropped, 10);
  assert.equal(snap.code, 'FIRST');
  assert.deepEqual(snap.stages.map(row => row.stage), ['10', '11', '12', 'last']);
  assert.doesNotMatch(JSON.stringify(snap), /not allowed/u);
  snap.stages[0].stage = 'foreign';
  assert.equal(trace.snapshot().stages[0].stage, '10');
});

test('evidence commit syncs the verified handle and rejects a corrupted existing file', async t => {
  const root = await fixture(t);
  const store = new OperationsEvidenceStore(root);
  const prepared = store.prepare({ value: '多字节' });
  const file = store.filePath(prepared.reference);
  const original = fs.open, calls = [];
  const mock = t.mock.method(fs, 'open', async (name, ...args) => {
    const handle = await original(name, ...args);
    if (name === file) {
      calls.push('open');
      for (const key of ['read', 'sync']) {
        const run = handle[key].bind(handle);
        handle[key] = (...params) => { calls.push(key); return run(...params); };
      }
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await store.put(prepared);
    assert.deepEqual(calls, ['open', 'read', 'sync']);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  await fs.writeFile(file, '{}'.padEnd(prepared.bytes.length));
  await assert.rejects(store.put(prepared), { code: 'OPERATIONS_EVIDENCE_INVALID' });
  assert.deepEqual(await fs.readdir(root), [path.basename(file)]);
});
