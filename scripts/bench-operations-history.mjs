// Synthetic hot-ledger benchmark. No browser, external services or user data.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { removeTestTree } from '../test-v3/test-fs.mjs';

const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-history-'));
const n = Number(process.argv[2] || 1500);
assert.ok(Number.isSafeInteger(n) && n >= 0 && n <= 3000);
try {
  const store = await new OperationsStore({ stateDir }).init();
  const createdAt = new Date().toISOString();
  // The same preview deduplicates to a single cold file. It is counted at
  // its full logical size for every reference, as for distinct receipts.
  const reply = { status:'confirmed', preview:'Example '.repeat(300) };
  const action = (index, type) => ({
    kind:type, effect:false, localReceipt:true, createdAt, status:'confirmed',
    actionId: 'action_' + String(index).padStart(24, '0') + '_' + type, commandId:'cmd-' + index,
    operationId:'op-' + index % 3, verification:{ matched:true, method:'browser-action-completed' },
    before:{ pageId:'local', url:'https://example.test/list', pageVersion:'sample:document:1' },
    after:{ pageId:'local', url:'https://example.test/list', pageVersion:'sample:document:2' }
  });
  const push = (data, index) => {
    const op = data.operations[index % 3];
    const actions = [action(index,'fill'), action(index,'click')];
    data.actions.push(...actions);
    op.completedActionIds.push(...actions.map(a => a.actionId));
    op.currentStep = 'cmd-' + index;
    data.commands.push({ operationId:op.id, commandId:op.currentStep, createdAt, status:'confirmed', delivered:true,
      envelope:{ kind:'batch', payload:{ actions:actions.map(a => ({ type:a.kind, actionId:a.actionId, effect:false })) } }, reply });
  };
  await store.update(data => {
    data.operations = Array.from({length:3}, (_,i) => ({ id:'op-' + i, completedActionIds:[] }));
    for (let i=0; i<n; i++) push(data,i);
  });
  const times = [];
  for (let i=n; i<n+24; i++) {
    const t = performance.now();
    await store.update(data => push(data,i), { activeCommandId:'cmd-' + i });
    times.push(performance.now()-t);
  }
  const restored = await new OperationsStore({ stateDir }).init();
  assert.deepEqual(await restored.project(d=>d), await store.project(d=>d));
  assert.equal(await restored.project(d=>d.commands.length), n+24);
  const sorted = times.slice(3).sort((a,b)=>a-b);
  console.log(JSON.stringify({ history:n, samples:sorted.length, medianMs:+sorted[10].toFixed(2),
    p95Ms:+sorted[19].toFixed(2), maxMs:+sorted.at(-1).toFixed(2), reopened:true }));
} finally { await removeTestTree(stateDir); }
