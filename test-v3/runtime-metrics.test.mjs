import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRuntimeMetrics } from '../src/runtime/runtime-metrics.mjs';
import { createAgentCollectionQueue } from '../src/runtime/agent-collection-queue.mjs';
import { pageReceipt } from './fixtures/collection-receipt.mjs';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

test('only repeated pressure limits new jobs and a quiet or stale signal recovers', () => {
  let time = 500;
  const m = createRuntimeMetrics(() => time);
  for (const invalid of ['password', Infinity, -1, undefined]) m.record('snapshot',invalid);
  m.record('user text',42);
  assert.deepEqual(m.snapshot().samples,{});
  for (let i = 0; i < 128; i++) m.record('action',i);
  assert.deepEqual(m.snapshot().samples.action,{ total:128,n:64,p50:95,p95:124,max:127 });
  for (const x of [50,50,4,50,50]) m.record('snapshot',x);
  assert.equal(m.pressure().width,4);
  m.record('snapshot',80);
  assert.deepEqual(m.pressure(),{ width:2,reasons:['snapshot'] });
  for (let i=0;i<3;i++) m.record('collectionStep',3500);
  assert.equal(m.pressure().width,1);
  for (let i=0;i<6;i++) m.record('snapshot',10);
  assert.equal(m.pressure().width,2);
  time+=16000;
  assert.equal(m.pressure().width,4);
  m.record('collectionStep',3500);
  assert.equal(m.pressure().width,4);
});

test('dispatch narrows under pressure and fills vacant lanes after recovery without cancelling live work', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(),'etm-pressure-'));
  const m=createRuntimeMetrics();
  let unlock;
  const release=new Promise(r=>{unlock=r;});
  const started=[],stopped=[];
  const operations={
    start:async ({profileId})=>{ started.push(profileId); return { id:profileId, taskId:profileId }; },
    command:async ()=>release,
    waitCommand:async (id, commandId)=>pageReceipt(commandId, 'http://localhost/read'),
    action:async id=>{ stopped.push(id); return { status:'stopped',task:{state:'stopped'} }; }
  };
  const queue=await createAgentCollectionQueue({ stateDir, runtimeMetrics:m, operations,
    profileStore:{get:async id=>({id})}, tickMs:10000 });
  t.after(async()=>{ unlock(); await queue.close(); await removeTestTree(stateDir); });
  for (let i=0;i<3;i++) { m.record('snapshot',60); m.record('collectionStep',4000); }
  const jobs=Array.from({length:4},(_,i)=>({id:'job'+i,profileId:'profile_'+i,pages:[{url:'http://localhost/read',selector:'h1'}]}));
  await queue.create({queueId:'pressure',concurrency:4,jobs});
  const waitCount=async n=>{
    await queue.tick();
    for(let i=0;i<100 && started.length<n;i++) await delay(10);
    assert.equal(started.length,n);
    assert.equal((await queue.get('pressure')).counts.running,n);
    assert.deepEqual(stopped,[]);
  };
  await waitCount(1);
  for(let i=0;i<6;i++) m.record('snapshot',1);
  await waitCount(2);
  for(let i=0;i<6;i++) m.record('collectionStep',2);
  await waitCount(4);
  assert.equal(new Set(started).size,4);
  const before = m.snapshot().samples.collectionStep.total;
  unlock();
  for(let i=0;i<200 && (await queue.get('pressure')).counts.completed!==4;i++) await delay(10);
  assert.equal((await queue.get('pressure')).counts.completed,4);
  assert.deepEqual(stopped.sort(),started.sort());
  assert.equal(m.snapshot().samples.collectionStep.total, before + jobs.length);
});

test('performance CLI is authenticated and returns only counters, not history',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'etm-perf-cli-'));
  const manager=await startManager({dataDir,port:0,scope:'project'});
  t.after(async()=>{await manager.stop();await removeTestTree(dataDir);});
  const port=String(manager.address.port);
  const url='http://127.0.0.1:'+port+'/v1/agent/performance';
  assert.equal((await fetch(url)).status,401);
  const report=async()=>JSON.parse((await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../src/cli.mjs',import.meta.url)),'ops','performance','--state-dir',dataDir,'--port',port,'--json'],{windowsHide:true})).stdout);
  const initial=await report();
  assert.equal(initial.scope,'manager');
  assert.equal(initial.capacity.records.commands,0);
  assert.equal(initial.collection.width,4);
  const { store }=manager.operationsService;
  await store.update(d=>{ d.commands.push({ operationId:'test-account',commandId:'test-secret',status:'confirmed',
    createdAt:new Date().toISOString(),reply:{text:'private-data'.repeat(300)} }); });
  const current=await report();
  assert.equal(current.capacity.records.commands,1);
  assert.ok(current.capacity.hotBytes < current.capacity.logicalBytes);
  assert.equal(current.capacity.logicalBytes,Buffer.byteLength(JSON.stringify(await store.read())));
  assert.equal(current.capacity.nearLimit,false);
  assert.equal(current.waiting,0);
  assert.ok(current.samples.journalAppend.n>0);
  assert.doesNotMatch(JSON.stringify(current),/test-account|test-secret|private-data/);
});
