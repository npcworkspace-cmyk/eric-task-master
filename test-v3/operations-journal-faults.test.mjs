import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, appendFile, readdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsJournalStore } from '../src/lib/operations-journal-store.mjs';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { removeTestTree } from './test-fs.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const signed = value => { const { checksum: _old, ...body } = value; return { ...body, checksum: digest(body) }; };
const defaults = () => ({ version: 1, operations: [], actions: [], commands: [], events: [], records: [] });
async function directory(t) { const value = await mkdtemp(path.join(os.tmpdir(), 'etm-journal-faults-')); t.after(() => removeTestTree(value)); return value; }
const open = async (root, options) => { const store = new OperationsJournalStore(path.join(root, 'operations.json'), defaults(), options); await store.init(); return store; };

test('local projection retains the replay guard and shares only frozen confirmed local history', async t => {
  const stateDir = await directory(t), store = await new OperationsStore({ stateDir }).init();
  const createdAt = new Date().toISOString();
  await store.update(data => {
    data.operations.push({ id: 'op', taskId: 'task', completedActionIds: ['old', 'other'] });
    data.actions = ['old','live','external','unknown'].map((actionId, i) => ({
      operationId: 'op', commandId: actionId, actionId, createdAt,
      status: i === 3 ? 'unknown' : 'confirmed', localReceipt: i !== 2, effect: i === 2,
      verification: { memo: 'original' }
    }));
  });
  const payload = { actionId:'old', kind:'click', effect:false, localReceipt:true };
  const read = opts => store.readAuthorizationContext('task','live', { ...payload, ...opts });
  assert.deepEqual((await read()).actions.map(a => a.actionId), ['old']);
  assert.deepEqual((await read()).operations[0].completedActionIds, ['old']);
  assert.deepEqual((await read({actionId:'missing'})).operations[0].completedActionIds, []);
  assert.deepEqual((await store.read()).operations[0].completedActionIds, ['old', 'other']);
  assert.equal((await read({actionId:'missing'})).actions.length, 0);
  for (const opts of [{kind:'social.reply'}, {kind:'ads.adjust'}, {effect:true}, {localReceipt:false}]) {
    assert.equal((await read(opts)).actions.length, 4);
  }
  await store.update(data => {
    const [old, ...mutable] = data.actions;
    assert.throws(() => { old.verification.memo = 'changed'; }, TypeError);
    for (const record of mutable) record.verification.memo = 'new';
  }, {activeCommandId:'live'});
  const restored = await (await new OperationsStore({stateDir}).init()).read();
  assert.deepEqual(restored.actions.map(a=>a.verification.memo), ['original','new','new','new']);
});

test('effect transitions share only settled foreign history and preserve rollback and reconciliation', async t => {
  const stateDir = await directory(t), store = await new OperationsStore({ stateDir }).init();
  const createdAt = new Date().toISOString();
  const options = { activeCommandId: 'live', shareConfirmedActions: true };
  await store.update(data => {
    data.actions = ['confirmed','confirmed','prepared','initiated','unknown','failed'].map((status, i) => ({
      operationId: 'op', commandId: i === 1 ? 'live' : 'other', actionId: 'a' + i,
      createdAt, status, effect: true, verification: { memo: 'original' }
    }));
  });
  let prior;
  await assert.rejects(store.update(({ actions }) => {
    prior = actions[0];
    assert.throws(() => { prior.verification.memo = 'overwrite'; }, TypeError);
    for (const item of actions.slice(1)) item.verification.memo = 'discard';
    throw new Error('abort transition');
  }, options), /abort transition/);
  await store.update(({ actions }) => {
    assert.equal(actions[0], prior);
    assert.ok(actions.every(item => item.verification.memo === 'original'));
    actions[1].verification.memo = 'live';
    actions[3].status = 'confirmed';
  }, options);
  await store.update(({ actions }) => { actions[0].verification.memo = 'reconciled'; });
  const { actions } = await (await new OperationsStore({ stateDir }).init()).read();
  assert.deepEqual(actions.map(a => a.verification.memo), ['reconciled','live','original','original','original','original']);
  assert.equal(actions[3].status, 'confirmed');
});

test('single-command drafts share sealed history only; active, pending and general updates remain isolated', async t => {
  const stateDir = await directory(t), store = await new OperationsStore({ stateDir }).init();
  const at = new Date().toISOString();
  await store.update(data => {
    data.commands = ['old', 'active', 'pending', 'unknown'].map((commandId, index) => ({
      commandId, createdAt: at, status: index < 2 ? 'confirmed' : commandId,
      envelope: { payload: { text: 'original' } }, ...(index === 0 && { reply: { text: 'long'.repeat(1000) } })
    }));
  });
  let retained;
  await store.update(data => {
    const [old, active, pending, unknown] = data.commands;
    assert.ok(Object.isFrozen(old.envelope.payload) && Object.isFrozen(old.replyRef));
    assert.throws(() => { old.envelope.payload.text = 'altered'; }, TypeError);
    for (const record of [active, pending, unknown]) record.envelope.payload.text = 'token=fixture';
    retained = active;
  }, { activeCommandId: 'active' });
  retained.envelope.payload.text = 'mutated after commit';
  const first = await store.read();
  assert.equal(first.commands[0].reply.text.length, 4000);
  assert.equal(first.commands[0].envelope.payload.text, 'original');
  for (const record of first.commands.slice(1)) assert.equal(record.envelope.payload.text, 'token=[REDACTED]');
  await store.update(data => { data.commands[0].envelope.payload.text = 'generic edit'; });
  const restored = await (await new OperationsStore({ stateDir }).init()).read();
  assert.equal(restored.commands[0].envelope.payload.text, 'generic edit');
  assert.equal(restored.commands[0].reply.text.length, 4000);
});

test('admission reserves each pending receipt without pausing work already in flight', async t => {
  const stateDir = await directory(t);
  const options = { stateDir, maxBytes: 300 * 1024 };
  const store = await new OperationsStore(options).init();
  const reserve = commandId => store.update(data => { data.commands.push({ commandId, status: 'pending', createdAt: new Date().toISOString() }); });
  await reserve('first');
  await assert.rejects(reserve('second'), { code: 'COMMAND_CAPACITY_REQUIRED' });
  const first = await store.read();
  assert.equal(first.storageFailure, undefined);
  assert.deepEqual(first.commands.map(c => c.commandId), ['first']);
  await store.update(data => Object.assign(data.commands[0], { status: 'confirmed', reply: { text: 'x'.repeat(120 * 1024) } }));
  await reserve('second');
  const replay = await (await new OperationsStore(options).init()).read();
  assert.equal(replay.commands[0].reply.text.length, 120 * 1024);
  assert.equal(replay.commands[1].status, 'pending');
});

test('a torn tail is retained as evidence while only the complete fsynced prefix is replayed', async t => {
  const root = await directory(t), store = await open(root);
  await store.update(value => { value.records.push({ id: 'durably-acknowledged' }); });
  const complete = await readFile(store.journalPath, 'utf8');
  const torn = '{"storeId":"unfinished-entry';
  await appendFile(store.journalPath, torn);
  const restored = await open(root);
  assert.deepEqual((await restored.read()).records, [{ id: 'durably-acknowledged' }]);
  const evidence = (await readdir(root)).filter(name => name.startsWith(path.basename(store.journalPath) + '.torn-'));
  assert.equal(evidence.length, 1);
  assert.ok((await readFile(path.join(root, evidence[0]), 'utf8')).includes(torn), 'torn bytes must remain recoverable');
  assert.equal(await readFile(store.journalPath, 'utf8'), complete);
  await restored.update(value => { value.records.push({ id: 'after-recovery' }); });
  assert.deepEqual((await (await open(root)).read()).records.map(r => r.id), ['durably-acknowledged', 'after-recovery']);
});

for (const corruption of ['sequence', 'previous-hash', 'checksum', 'complete-invalid-json']) {
  test(`fresh replay fails closed on ${corruption} corruption, including freshly recomputed checksums`, async t => {
    const root = await directory(t), store = await open(root);
    await store.update(value => { value.records.push({ id: 'one' }); });
    const original = await readFile(store.journalPath, 'utf8');
    const lines = original.trimEnd().split('\n');
    const entry = JSON.parse(lines[1]);
    if (corruption === 'sequence') lines[1] = JSON.stringify(signed({ ...entry, seq: entry.seq + 2 }));
    if (corruption === 'previous-hash') lines[1] = JSON.stringify(signed({ ...entry, previousHash: `${entry.previousHash[0] === '0' ? '1' : '0'}${entry.previousHash.slice(1)}` }));
    if (corruption === 'checksum') lines[1] = JSON.stringify({ ...entry, checksum: '0'.repeat(64) });
    if (corruption === 'complete-invalid-json') lines[1] = '{"storeId":\n';
    await writeFile(store.journalPath, lines.join('\n') + '\n');
    await assert.rejects(open(root), 'a damaged complete record must not be dropped as a harmless tail');
    assert.equal((await readdir(root)).some(name => name.includes('.torn-')), false);
  });
}

test('an external live WAL append fences both reads and later writes rather than acknowledging over it', async t => {
  const root = await directory(t), store = await open(root);
  await store.update(value => { value.records.push({ id: 'first' }); });
  await appendFile(store.journalPath, '{"untrusted":"external append"}\n');
  await assert.rejects(store.assertUnchanged());
  await assert.rejects(store.read());
  await assert.rejects(store.update(value => { value.records.push({ id: 'must-not-ack' }); }));
  assert.equal((await readFile(store.journalPath, 'utf8')).includes('must-not-ack'), false);
});

test('missing initialized WAL is not silently recreated when acknowledged commits exceed snapshot sequence zero', async t => {
  const root = await directory(t), store = await open(root);
  await store.update(value => { value.records.push({ id: 'acknowledged-only-in-WAL' }); });
  const snapshot = JSON.parse(await readFile(store.filePath, 'utf8'));
  assert.equal(snapshot.seq, 0);
  assert.equal(snapshot.journalReady, true);
  await unlink(store.journalPath);
  await assert.rejects(open(root), 'a snapshot at sequence zero does not prove that no WAL commits existed');
});

for (const stage of ['afterSnapshotCommit', 'beforeJournalReset']) {
  test(`snapshot/WAL handoff restart preserves committed effects after a ${stage} interruption`, async t => {
    const root = await directory(t); let armed = false;
    const store = await open(root, { fault: async current => { if (armed && current === stage) throw new Error(`fault:${stage}`); } });
    await store.update(value => { value.records.push({ id: 'effect-evidence', delivered: true }); });
    armed = true;
    await assert.rejects(store.compact(), new RegExp(`fault:${stage}`));
    const firstRestart = await open(root);
    assert.deepEqual((await firstRestart.read()).records, [{ id: 'effect-evidence', delivered: true }]);
    await firstRestart.update(value => { value.records.push({ id: 'next-record' }); });
    await firstRestart.compact();
    const secondRestart = await open(root);
    assert.deepEqual((await secondRestart.read()).records.map(r => r.id), ['effect-evidence', 'next-record']);
    const snapshot = JSON.parse(await readFile(secondRestart.filePath, 'utf8'));
    assert.equal(snapshot.seq, 2, 'old WAL entries must not be applied as new commits after snapshot handoff');
  });
}

for (const faultStage of ['beforeAppendSync', 'beforeAppendClose']) test(`failed WAL ${faultStage} yields no ACK; restart treats a physically complete initiation as unknown and refuses replay`, async t => {
  const root = await directory(t), stateDir = path.join(root, 'operations');
  const store = new OperationsStore({ stateDir, journalOptions: { fault: async stage => { if (stage === faultStage) throw new Error('injected WAL commit failure'); } } });
  await store.init();
  let effects = 0;
  await assert.rejects((async () => {
    await store.update(value => {
      value.operations.push({ id: 'op-uncertain', taskId: 'old-worker', status: 'running', pending: 'cmd-uncertain',
        authorization: { scope: 'profile', version: 1, accountId: 'profile:test', resourceIds: ['*'], origins: ['*'], allowedActions: ['*'], expiresAt: null, revokedAt: null },
        browserSelection: { kind: 'profile', profileId: 'test' }, counters: { runs: 0 }, budgets: {}, mode: 'operations', manualLock: false });
      value.commands.push({ operationId: 'op-uncertain', commandId: 'cmd-uncertain', status: 'pending', delivered: true });
      value.actions.push({ operationId: 'op-uncertain', commandId: 'cmd-uncertain', actionId: 'action-uncertain', status: 'initiated', effect: true });
    });
    effects++; // Actual effect code may run only after the persistence promise ACKs.
  })(), /injected WAL commit failure/u);
  assert.equal(effects, 0);
  await assert.rejects(store.update(() => {}), 'a failed append must fence the live instance');
  const fresh = await new OperationsStore({ stateDir }).init();
  await fresh.recover();
  const recovered = await fresh.read();
  assert.equal(recovered.actions[0].status, 'unknown');
  assert.equal(recovered.operations[0].status, 'reconcile-required');
  assert.equal(recovered.operations[0].pending, null);
  let launched = 0;
  const service = await createOperationsService({ stateDir: root, tickMs: 60000,
    profileStore: {}, taskService: { createOperation: async () => { launched++; throw new Error('must not launch'); }, setOperationDurableHandler() {}, setOperationSignalHandler() {} } });
  t.after(() => service.close());
  await assert.rejects(service.command('op-uncertain', { commandId: 'replacement-must-not-replay', kind: 'batch', payload: { actions: [{ type: 'click', target: { selector: '#submit' } }] } }),
    error => error.code === 'OPERATION_NOT_RUNNING' || error.code === 'RECONCILIATION_REQUIRED');
  assert.equal(launched, 0);
  assert.equal(effects, 0);
});
