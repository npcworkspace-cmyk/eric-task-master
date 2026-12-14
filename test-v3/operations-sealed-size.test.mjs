import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { prepareOperationsJournalValue, replyByteDelta } from '../src/lib/operations-journal-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const blank = () => ({ version:1, operations:[], commands:[], actions:[], events:[], records:[] });

test('sealed size equals exact UTF-8 JSON after edits, repetition and retention', () => {
  const row = { id:'a', text:'中文 🔍 \uD800 \u0000 " \n', extra:undefined };
  const first = { ...blank(), actions:[row], custom:{ a:1 }, ignored:undefined };
  const next = { ...first, commands:[{...row,id:'b'}], actions:[row,row], records:[null, 1, true, undefined] };
  for (const value of [blank(), first, next, { ...next, actions:[], commands:[] }]) {
    const proof = prepareOperationsJournalValue(value);
    assert.equal(proof.bytes, bytes(value));
    assert.equal(proof.serialized, JSON.stringify(value));
    assert.ok(Object.isFrozen(proof));
  }
  assert.throws(() => { row.text='edit'; }, TypeError);
});

test('a custom iterator cannot hide bytes or holes in a sealed array', () => {
  const records = [,{text:'hidden'}];
  records[Symbol.iterator] = function* () {};
  const value = {...blank(), records};
  assert.equal(prepareOperationsJournalValue(value).bytes, bytes(value));
});

test('cached reference size cannot cross byte limits and mutable references must validate again', () => {
  const ref = { version:1, sha256:'a'.repeat(64), bytes:500 };
  prepareOperationsJournalValue({ ...blank(), commands:[{ replyRef:ref }] });
  const expected = bytes({reply:'x'.repeat(498)}) - bytes({replyRef:ref});
  assert.equal(replyByteDelta(ref, 500), expected);
  assert.throws(() => replyByteDelta(ref, 499), {code:'OPERATIONS_EVIDENCE_INVALID'});
  const mutable = {...ref};
  assert.equal(replyByteDelta(mutable, 500), expected);
  mutable.sha256 = 'bad';
  assert.throws(() => replyByteDelta(mutable, 500), {code:'OPERATIONS_EVIDENCE_INVALID'});
});

test('cached admission preserves structural checks and never vouches for evidence bytes', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-sealed-test-'));
  t.after(()=>removeTestTree(stateDir));
  const store = await new OperationsStore({stateDir}).init();
  await store.update(data => {
    data.commands.push({commandId:'older',status:'confirmed',createdAt:new Date().toISOString(),
      reply:{text:'数据'.repeat(500)}});
  });
  const options = {activeCommandId:'next'};
  for (const edit of [d=>{ d.extra='[truncated]'; }, d=>{ d.records.push({note:'__taskMasterTruncated'}); }]) {
    await assert.rejects(store.update(edit,options), {code:'RECORD_TOO_DEEP'});
  }
  await store.update(d=>{d.records.push({note:'safe'});},options);
  const [command] = await store.project(data=>data.commands);
  await writeFile(store.evidence.filePath(command.replyRef), Buffer.alloc(command.replyRef.bytes));
  await assert.rejects(store.hydrateCommand(command), {code:'OPERATIONS_EVIDENCE_INVALID'});
});
