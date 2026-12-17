import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { OperationsStore, safeOperationsValue } from '../src/lib/operations-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const active = { activeCommandId:'hot' };
async function fixture(t, options = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-completed-'));
  t.after(() => removeTestTree(stateDir));
  const open = () => new OperationsStore({ stateDir, ...options }).init();
  const store = await open();
  const ids = Array.from({ length:500 }, (_,i)=>'old-' + i);
  await store.update(d => { d.operations.push({ id:'op', completedActionIds:ids }); });
  return { store, open, ids };
}

test('long replay guards append only a bound tail and refuse an inconsistent prefix after restart', async t => {
  const { store, open, ids } = await fixture(t);
  await store.update(d => { d.operations[0].completedActionIds.push('new'); }, active);
  await store.update(d => { d.operations[0].note = 'ready'; }, active);
  const lines = (await readFile(store.store.journalPath, 'utf8')).trimEnd().split('\n');
  for (const line of lines.slice(-2)) {
    assert.ok(Buffer.byteLength(line) < 1024);
    assert.ok(!line.includes('old-'));
  }
  assert.deepEqual((await (await open()).read()).operations[0], {
    id: 'op', completedActionIds: [...ids, 'new'], note: 'ready'
  });
  const { checksum, ...entry } = JSON.parse(lines.pop());
  entry.patch.collections.operations.set[0][2]--;
  entry.checksum = createHash('sha256').update(JSON.stringify(entry)).digest('hex');
  await writeFile(store.store.journalPath, [...lines, JSON.stringify(entry), ''].join('\n'));
  await assert.rejects(open(), /replay guard prefix/);
});

test('action ID history shares only a sanitized prefix, preserving old snapshots and detaching all drafts', async t => {
  const { store, open, ids } = await fixture(t, {journalOptions:{ compactBytes:1024 }});
  let first, escaped;
  await store.project(d => { first = d.operations[0].completedActionIds; });
  assert.ok(Object.isFrozen(first));
  await store.update(d => {
    escaped = d.operations[0].completedActionIds;
    d.operations[0].currentStep = 'admitted';
  }, active);
  escaped[0]='late';
  await store.project(d => { assert.equal(d.operations[0].completedActionIds,first); });
  await Promise.all(['one','two','token=private','中文'].map(id=>store.update(d=>{
    d.operations[0].completedActionIds.push(id);
    d.operations[0].note='password=private';
  }, active)));
  const saved = await store.read();
  assert.deepEqual(first,ids);
  assert.deepEqual(saved.operations[0].completedActionIds,[...ids,'one','two','token=[REDACTED]','中文']);
  assert.equal(saved.operations[0].note,'password=[REDACTED]');
  assert.deepEqual(await (await open()).read(),saved);
  assert.equal((await store.capacity()).hotBytes,Buffer.byteLength(JSON.stringify(saved)));
});

test('ID mutation, deletion and truncation still require complete redaction and replay', async t => {
  const { store, open } = await fixture(t);
  for (const change of [
    ids=>{ ids[4]='token=private'; },
    ids=>{ ids.reverse(); },
    ids=>{ ids.length=6; },
    ids=>{ delete ids[2]; },
    ids=>{ ids.push({ note:'password=secret', otp:'sensitive' }); }
  ]) {
    const source=(await store.read()).operations[0];
    change(source.completedActionIds);
    await store.update(d=>{change(d.operations[0].completedActionIds);},active);
    assert.deepEqual((await store.read()).operations[0],JSON.parse(JSON.stringify(safeOperationsValue(source))));
  }
  assert.deepEqual(await (await open()).read(),await store.read());
});

test('an appended tail cannot hide aggregate structural limits', async t => {
  const { store, open, ids } = await fixture(t);
  for(const tail of [['[truncated]'], Array(10002 - ids.length).fill('x')]){
    await assert.rejects(store.update(d=>{d.operations[0].completedActionIds.push(...tail);},active),
      {code:'RECORD_TOO_DEEP'});
  }
  assert.deepEqual((await (await open()).read()).operations[0].completedActionIds,ids);
});

test('append capacity checks still account for the complete ID prefix', async t => {
  const { store, open, ids } = await fixture(t, { maxBytes: 8192 });
  await assert.rejects(store.update(d=>{
    d.operations[0].completedActionIds.push('x'.repeat(3500));
  },active),{code:'OPERATIONS_STORAGE_LIMIT'});
  const recovered = await (await open()).read();
  assert.equal(recovered.storageFailure.code,'OPERATIONS_STORAGE_LIMIT');
  assert.deepEqual(recovered.operations[0].completedActionIds,ids);
});
