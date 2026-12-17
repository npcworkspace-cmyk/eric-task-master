import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JsonStore, replaceFileWithRetry } from '../src/lib/json-store.mjs';
import { removeTestTree } from './test-fs.mjs';

test('project is queued, read-only, returns detached values and fences replaced state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-project-'));
  t.after(() => removeTestTree(root));
  const file = path.join(root, 'rows.json');
  const store = new JsonStore(file, { rows: [{ name: 'first' }] });
  await store.init();
  const writing = store.update(data => { data.rows[0].name = 'second'; }, { returnValue: false });
  const row = await store.project(data => data.rows[0]);
  assert.equal(await writing, undefined);
  assert.equal(row.name, 'second');
  row.name = 'detached';
  await assert.rejects(store.project(data => { data.rows[0].name = 'illegal'; }), TypeError);
  await store.update(data => { data.rows.length = 0; return JsonStore.unchanged; });
  assert.deepEqual(await store.read(), { rows: [{ name: 'second' }] });
  await writeFile(file, '{}');
  await assert.rejects(store.project(data => data.rows), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
});

test('the launcher locator tolerates a 575 ms Windows sharing lock within its 620 ms budget', async () => {
  let elapsed = 0;
  await replaceFileWithRetry('a','b',{
    attempts:6, baseDelayMs:20, maxDelayMs:320,
    delay:async ms=>{elapsed+=ms;},
    replace:async()=>{if(elapsed<575) throw Object.assign(new Error('busy'),{code:'EBUSY'});}
  });
  assert.equal(elapsed,620);
});

test('locator replacement may finish on a verified concurrent winner only after a transient error', async () => {
  let checks=0;
  const replace = code => replaceFileWithRetry('a','b',{
    attempts:1,
    replace:async()=>{throw Object.assign(new Error(code),{code});},
    alreadyReplaced:async()=>{checks++;return true;}
  });
  await replace('EBUSY');
  await assert.rejects(replace('ENOENT'),{code:'ENOENT'});
  assert.equal(checks,1);
});

test('JSON store replacement retries bounded Windows sharing failures', async () => {
  let calls = 0;
  const delays = [];
  await replaceFileWithRetry('source.tmp', 'state.json', {
    attempts: 5,
    baseDelayMs: 2,
    replace: async () => {
      calls += 1;
      if (calls < 4) {
        const error = new Error('temporarily locked');
        error.code = 'EPERM';
        throw error;
      }
    },
    delay: async (milliseconds) => { delays.push(milliseconds); }
  });
  assert.equal(calls, 4);
  assert.deepEqual(delays, [2, 4, 8]);
});

test('JSON store replacement never retries permanent failures', async () => {
  let calls = 0;
  await assert.rejects(
    replaceFileWithRetry('source.tmp', 'state.json', {
      replace: async () => {
        calls += 1;
        const error = new Error('bad path');
        error.code = 'EINVAL';
        throw error;
      },
      delay: async () => { throw new Error('delay should not run'); }
    }),
    { code: 'EINVAL' }
  );
  assert.equal(calls, 1);
});

test('JSON store default retry budget survives a multi-second Windows sharing lock', async () => {
  let calls = 0;
  const delays = [];
  await replaceFileWithRetry('source.tmp', 'state.json', {
    replace: async () => {
      calls += 1;
      if (calls <= 12) {
        const error = new Error('virus scanner still holds the destination');
        error.code = 'EPERM';
        throw error;
      }
    },
    delay: async (milliseconds) => { delays.push(milliseconds); }
  });

  assert.equal(calls, 13);
  assert.deepEqual(delays, [25, 50, 100, 200, 250, 250, 250, 250, 250, 250, 250, 250]);
});

test('JSON store refuses to overwrite data replaced by another process', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-json-store-'));
  t.after(() => removeTestTree(root));
  const file = path.join(root, 'state.json');
  const store = new JsonStore(file, { value: 'initial' });
  await store.init();

  const external = { value: 'restored-backup' };
  await writeFile(file, `${JSON.stringify(external, null, 2)}\n`, 'utf8');

  await assert.rejects(store.update((draft) => {
    draft.value = 'stale-manager-write';
  }), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await assert.rejects(store.replace({ value: 'stale-manager-replace' }), {
    code: 'STATE_STORE_EXTERNALLY_MODIFIED'
  });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), external);
});

test('compact snapshot writes remain detached and fenced without a return copy', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-compact-store-'));
  t.after(() => removeTestTree(root));
  const file = path.join(root, 'state.json');
  const store = new JsonStore(file, {});
  const input = { nested: { text: '测试' } };
  const options = { compact: true, returnValue: false };
  assert.equal(await store.replace(input, options), undefined);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(input) + '\n');
  input.nested.text = 'changed';
  assert.equal((await store.read()).nested.text, '测试');
  const output = await store.replace(input);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(input, null, 2) + '\n');
  output.nested.text = 'caller';
  assert.deepEqual(await store.read(), input);
  await writeFile(file, '{"backup":true}\n');
  await assert.rejects(store.replace(input, options), { code:'STATE_STORE_EXTERNALLY_MODIFIED' });
  assert.equal(await readFile(file, 'utf8'), '{"backup":true}\n');
});

test('JSON store exposes an explicit external-change check', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-json-store-check-'));
  t.after(() => removeTestTree(root));
  const file = path.join(root, 'state.json');
  const store = new JsonStore(file, { count: 0 });
  await store.init();
  await store.assertUnchanged();
  await writeFile(file, '{"count":7}\n', 'utf8');
  await assert.rejects(store.assertUnchanged(), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await writeFile(file, '{"count":0}\n', 'utf8');
  await assert.rejects(store.read(), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await assert.rejects(store.update((draft) => { draft.count = 9; }), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { count: 0 }, 'conflict remains latched until a new store is opened');
});
