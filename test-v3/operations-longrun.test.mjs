import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { OperationsJournalStore, sealedRows } from '../src/lib/operations-journal-store.mjs';
import { removeTestTree } from './test-fs.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'etm-longrun-'));
  t.after(() => removeTestTree(dir));
  return dir;
}

test('eviction bounds comparison strings without losing, trusting or modifying old receipts', async t => {
  const stateDir = await fixture(t);
  let now = Date.UTC(2026, 0, 1);
  const open = () => new OperationsStore({ stateDir, now: () => now, retentionMs: 1000 }).init();
  const store = await open();
  const row = i => ({ commandId: String(i), status:'confirmed', createdAt:new Date(now).toISOString(),
    reply: { text:i + '文'.repeat(i < 300 ? 2 : 490) } });
  for (let n = 0; n < 700; n += 100) {
    await store.update(d => {
      for (let i = n; i < n + 100; i++) d.commands.push(row(i));
    }, { activeCommandId:'seed' });
    const cache = store.comparisonCacheStats();
    assert.ok(cache.entries > 0 && cache.entries <= 256 && cache.textBytes <= 256 * 1024);
    if (n === 200) assert.equal(cache.entries, 256);
    if (n === 600) assert.ok(cache.entries < 256);
  }
  assert.deepEqual((await store.read()).commands[0], row(0));
  await store.update(d => { d.commands[0].reply = { text:'changed', otp:'private' }; });
  await store.update(d => { d.commands[1].reply.text = 'rewritten'; }, { activeCommandId:'1' });
  const replay = await (await open()).read();
  assert.equal(replay.commands.length, 700);
  assert.deepEqual(replay.commands[0].reply, { text:'changed' });
  assert.equal(replay.commands[1].reply.text, 'rewritten');
  assert.deepEqual(replay, await store.read());
  now += 999;
  const last = row(700);
  await store.update(d => { d.commands.push(last); }, { activeCommandId:'700' });
  now += 2;
  await store.update(d => { d.commands.push(row(701)); }, { activeCommandId:'701' });
  assert.deepEqual((await (await open()).read()).commands, [last, row(701)]);
});

test('replay checks every intermediate UTF-8 and logical size, including changes then deletion', async t => {
  for (const cold of [true, false]) {
    const file = path.join(await fixture(t), 'operations.json');
    const blank = { version:1, actions:[], commands:[], operations:[], records:[], events:[] };
    const open = maxBytes => new OperationsJournalStore(file, blank, { maxBytes }).init();
    const journal = await open(16000);
    await journal.update(d => { d.settings = { locale:'新' }; d.records.push({}, { value:'文😀' }); });
    await journal.update(d => {
      d.commands.push({ commandId:'a', status:'confirmed', ...(cold ?
        { replyRef:{ version:1, bytes:1900, sha256:'f'.repeat(64) } } : { reply:'文'.repeat(1100) }) });
      d.records[1].value = 'new';
      d.records.push({ value:'\n' });
    });
    await journal.update(d => {
      d.commands[0] = { commandId:'new', status:'pending' };
      d.records.length = 1;
      delete d.settings;
    });
    await journal.update(d => { d.commands.length = 0; d.records.length = 0; });
    await assert.rejects(open(2000), { code:'OPERATIONS_STORAGE_LIMIT' });
    assert.deepEqual(await (await open(16000)).read(), blank);
  }
});

test('fast history sealing refuses untrusted prefixes, cycles, getters and functions', () => {
  const cycle = {};
  cycle.nested = cycle;
  for (const bad of [cycle, () => 1, { get text() { throw Error('must never execute'); } }, { f() {} }]) {
    assert.throws(() => sealedRows(1, () => bad), TypeError);
  }
  assert.throws(() => sealedRows(1, () => ({}), Object.freeze([{}]), 1), { code:'OPERATIONS_JOURNAL_INVALID' });
  const frozen = sealedRows(1, () => ({ ok:true }));
  const copy = sealedRows(2, i => ({ index:i }), frozen, 1);
  assert.equal(copy[0], frozen[0]);
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy[1]));
});
