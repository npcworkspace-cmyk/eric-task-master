import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const at = '2026-01-01T00:00:00.000Z';
const command = (key, status = 'confirmed', effect = false) => ({
  operationId:'op_A', commandId:key, fingerprint:'a'.repeat(64), status, delivered:true, createdAt:at,
  envelope:{operationId:'op_A',commandId:key,kind:'batch',payload:{browse:!effect,actions:[{type:'click',actionId:'act_'+key,effect}]}},
  ...(status !== 'pending' && {reply:{status,result:{text:key}}})
});
const action = (key, status = 'confirmed', effect = false) => ({
  operationId:'op_A', commandId:key, actionId:'act_'+key, kind:'click', localReceipt:!effect, effect, status, createdAt:at
});

async function seeded(t, { fault = async () => {} } = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(),'etm-archive-'));
  t.after(() => removeTestTree(stateDir));
  const open = options => new OperationsStore({maxRecords:12,stateDir,now:() => Date.parse(at),...options}).init();
  const store = await open({journalOptions:{fault}, evidenceOptions:{fault}});
  await store.update(d => {
    d.operations = [{id:'op_A',taskId:'task_A',completedActionIds:['act_old','act_effect','act_latest'],currentStep:'latest'}];
    d.commands = [command('old'),command('uncertain','unknown'),command('effect','confirmed',true),
      command('old2'),command('old3'),command('old4'),command('latest'),command('last-seen','stopped')];
    d.actions = [action('old'),action('uncertain','unknown'),action('effect','confirmed',true),action('latest')];
  });
  const peek = (db,key) => db.project(d => db.findCommand(d,'op_A',key));
  const reserve = db => db.update(d => {
    const row = command('next','pending');
    d.operations[0].pending = row.commandId;
    d.commands.push(row);
    return row;
  },{activeCommandId:'next'});
  return { store, open, stateDir, peek, reserve };
}

test('archive frees hot history and IDs but preserves original receipt, exact scope and latest checkpoint', async t => {
  const { store, open, peek, reserve } = await seeded(t);
  await reserve(store);
  const capacity = await store.capacity();
  assert.ok(capacity.archivedBytes > 0);
  assert.equal(capacity.archivedSegments,1);
  const hot = await store.read();
  assert.equal(hot.version,2);
  assert.equal(hot.operations[0].currentStep,'latest');
  assert.deepEqual(hot.operations[0].completedActionIds,['act_effect','act_latest']);
  assert.deepEqual(hot.actions.map(a => a.commandId),['uncertain','effect','latest']);
  assert.equal((await peek(store,'uncertain')).status,'unknown');
  assert.equal((await peek(store,'latest')).status,'confirmed');
  assert.equal((await peek(store,'effect')).archiveRef,undefined);
  assert.equal(await store.project(d => store.findCommand(d,'op_OTHER','old')),undefined);
  const restarted = await open();
  assert.equal(restarted.hasArchivedAction('op_A','act_old'),true);
  assert.equal(restarted.hasArchivedAction('op_OTHER','act_old'),false);
  assert.deepEqual(await restarted.hydrateCommand(await peek(restarted,'old')),command('old'));
  await restarted.recover();
  assert.equal((await peek(restarted,'next')).status,'unknown');
  assert.equal((await peek(restarted,'uncertain')).status,'unknown');
  assert.equal((await peek(restarted,'latest')).status,'confirmed');
});

for (const [stage, committed] of [['beforeEvidenceLink',false],['beforeArchiveCheckpoint',false],['afterArchiveCheckpoint',true]]) {
  test(`archive survives failure at ${stage} without a replay hole`, async t => {
    const { store, open, peek, reserve } = await seeded(t, {fault:async event => {
      if (event === stage) throw new Error('injected-'+stage);
    }});
    await assert.rejects(reserve(store),new RegExp('injected-'+stage));
    const restarted = await open();
    assert.equal((await restarted.capacity()).archivedSegments,Number(committed));
    assert.deepEqual(await restarted.hydrateCommand(await peek(restarted,'old')),command('old'));
    assert.equal((await peek(restarted,'uncertain')).status,'unknown');
    if (committed) {
      await restarted.recover();
      assert.equal((await peek(restarted,'next')).status,'unknown');
    } else assert.equal(await peek(restarted,'next'),undefined);
  });
}

test('a corrupt archive cannot be treated as missing command evidence', async t => {
  const { store, open, peek, reserve, stateDir } = await seeded(t);
  await reserve(store);
  const [name] = await readdir(path.join(stateDir,'archive'));
  await writeFile(path.join(stateDir,'archive',name),'corrupt');
  await assert.rejects(store.hydrateCommand(await peek(store,'old')),{code:'OPERATIONS_ARCHIVE_INVALID'});
  await assert.rejects(open(),{code:'OPERATIONS_ARCHIVE_INVALID'});
});
