import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsJournalStore, prepareOperationsJournalValue, sealedRows } from '../src/lib/operations-journal-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const state = commands => ({version:1, operations:[], actions:[], commands, events:[], records:[]});
const cold = (commandId,bytes) => ({commandId,status:'confirmed',replyRef:{version:1,sha256:'a'.repeat(64),bytes}});
const append = (rows,...tail) => sealedRows(rows.length+tail.length,i=>tail[i-rows.length],rows,rows.length);
const check = value => {
  const proof=prepareOperationsJournalValue(value);
  assert.equal(proof.bytes,Buffer.byteLength(JSON.stringify(value)));
  assert.ok(Object.isFrozen(value.commands));
};

test('sealed append sizes include old records, UTF-8 tails and separators; partial copies are not appends',()=>{
  let rows=sealedRows(0,()=>{throw Error('unexpected');});
  for(const parts of [[],[{text:'首条'}],[{text:'emoji 🎈'},undefined,null],[],[{text:'\n"\\'}]]){
    rows=append(rows,...parts);
    check(state(rows));
  }
  const edited=sealedRows(3,i=>({changed:i}),rows,1);
  check(state(edited));
  check(state(append(edited,{text:'new'})));
  const unmeasured=sealedRows(1,()=>({text:'not yet accounted'}));
  check(state(append(unmeasured,{text:'next'})));
});

async function fixture(t) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'etm-prefix-'));
  t.after(()=>removeTestTree(dir));
  return async (name,maxBytes=8192)=>new OperationsJournalStore(path.join(dir,name,'operations.json'),
    state([]),{maxBytes}).init();
}
async function commit(store,commands) {
  const next=state(commands);
  check(next);
  return store.update(()=>next,{detachedResult:true,returnValue:false});
}

test('append diff binds the exact prior array, never another same-length sealed history',async t=>{
  const open=await fixture(t),journal=await open('primary');
  const original=sealedRows(1,()=>cold('original',1000));
  await commit(journal,original);
  const other=sealedRows(1,()=>cold('alternative',1100));
  check(state(other));
  const next=append(other,{commandId:'tail'});
  await commit(journal,next);
  const more=append(next,{commandId:'last'});
  await commit(journal,more);
  assert.deepEqual(await (await open('primary')).read(),state(more));
  assert.equal(original[0].commandId,'original');
});

test('appends charge each cold reference, recheck changed limits and reject malformed new evidence',async t=>{
  const open=await fixture(t),journal=await open('primary',4096);
  const rows=sealedRows(1,()=>cold('first',2500));
  await commit(journal,rows);
  await assert.rejects(commit(journal,append(rows,cold('second',2500))),{code:'OPERATIONS_STORAGE_LIMIT'});
  await assert.rejects(commit(journal,append(rows,{...cold('wrong',500),status:'pending'})),
    {code:'OPERATIONS_JOURNAL_INVALID'});
  const small=await open('small',1024);
  await assert.rejects(commit(small,append(rows,{commandId:'next'})),{code:'OPERATIONS_EVIDENCE_INVALID'});
  assert.deepEqual(await small.read(),state([]));
  assert.deepEqual(await (await open('primary',4096)).read(),state(rows));
});
