// Reproducible local Chrome benchmark: all traffic goes through the public CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from '../test-v3/test-fs.mjs';

const seconds = Number(process.argv[2] ?? 0);
const timing = process.argv.includes('--timing');
const direct = process.argv.includes('--direct');
assert.ok(Number.isInteger(seconds) && seconds >= 0 && seconds <= 3600);
const dir = await mkdtemp(path.join(os.tmpdir(), 'etm-stream-bench-'));
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const http = createServer((req, res) => {
  if (!/^\/[0-2]-[0-2]$/.test(req.url)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><h1>Lane ${req.url}</h1><input aria-label="Search">
    <button onclick="document.querySelector('p').textContent=document.querySelector('input').value${direct ? '+String(++window.clicks)' : ''}">Apply</button>
    <p>Waiting</p>${direct ? '<script>window.clicks=0</script>' : ''}`);
});
const stats = ms => {
  const ordered = [...ms].sort((a,b) => a-b);
  const at = q => Math.round(ordered[Math.ceil(q * ms.length) - 1]);
  return { count: ms.length, p50: at(.5), p95: at(.95), max: at(1) };
};
const size = async () => {
  const base = path.join(dir, 'operations');
  let count = 0, bytes = 0;
  for (const f of await readdir(base, { recursive: true })) {
    const s = await stat(path.join(base, f)).catch(() => null);
    if (s?.isFile()) { count++; bytes += s.size; }
  }
  return { count, bytes };
};
let manager;
const operations = [], streams = [];
function start(args) {
  const child = spawn(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port), '--json'], { windowsHide: true });
  child.stderr.pipe(process.stderr);
  const closed = once(child, 'close');
  return { child, closed };
}
async function call(args, input) {
  const { child, closed } = start([...args, ...(input ? ['--input', '-'] : [])]);
  child.stdin.end(input ? JSON.stringify(input) : '');
  let output = '';
  child.stdout.setEncoding('utf8');
  for await (const chunk of child.stdout) output += chunk;
  assert.equal((await closed)[0], 0, output.slice(0, 400));
  return JSON.parse(output);
}
function stream(id) {
  const { child, closed } = start(direct ? ['do', id, '--stream'] : ['ops', 'stream', id]);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  streams.push(async () => { child.stdin.end(); assert.equal((await closed)[0], 0); });
  return async body => {
    child.stdin.write(JSON.stringify(body) + '\n');
    let timer;
    try {
      const line = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('No reply for ' + body.commandId)), 45000);
      })]);
      assert.ok(!line.done, 'Stream closed');
      const r = JSON.parse(line.value);
      if (body.commandId) assert.equal(r.commandId, body.commandId, line.value.slice(0, 300));
      else assert.ok(r.commandId);
      assert.equal(r.status, 'confirmed', line.value.slice(0, 300));
      return r;
    } finally { clearTimeout(timer); }
  };
}
try {
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const origin = 'http://127.0.0.1:' + http.address().port;
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  for (let i=0; i<(seconds ? 3 : 1); i++) {
    const { profile } = await call(['profiles','create','Bench'+i]);
    const op = await call([...(direct ? [] : ['ops']),'open',origin+'/'+i+'-0','--profile',profile.id], {
      goal: 'Local CLI benchmark', authorization: { origins: [origin], allowedActions: ['navigate','new-tab','fill','click','read'] }
    });
    operations.push(op);
    assert.equal(op.status, 'confirmed');
  }
  const lookup = commandId => ({ commandId, kind: 'find', payload: { role: 'button', query: 'Apply', exact: true } });
  const cold = [], warm = [];
  for (let i=0; i<8; i++) {
    const t = performance.now();
    const r = await call([...(direct ? ['do'] : ['ops','command']),operations[0].id], lookup('cli-'+i));
    cold.push(performance.now()-t);
    assert.equal((direct ? r.items : r.result.items)[0].name, 'Apply');
  }
  const send = operations.map(op => stream(op.id));
  for (let i=0; i<31; i++) {
    const t = performance.now();
    const r = await send[0](lookup('stream-'+i));
    if (i) warm.push(performance.now()-t);
    assert.equal((direct ? r.items : r.result.items)[0].name, 'Apply');
  }
  console.log(JSON.stringify({cli:stats(cold),stream:stats(warm),version:operations[0].engineVersion}));
  if (direct && !seconds) {
    const {id} = operations[0];
    const scene = await call(['see',id]);
    const ref = name => scene.items.find(item => item.name === name || item.text === name).ref;
    const city = ref('Search'), button = ref('Apply'), result = ref('Waiting');
    const samples = { split:[], grouped:[], streamed:[] };
    let clicks = 0;
    for (let i=0; i<6; i++) {
      const methods = Object.keys(samples);
      for (let j=0; j<methods.length; j++) {
        const method = methods[(i+j)%methods.length], value = method + '-' + i + ':';
        const steps = [['fill',city,value],['click',button],['read',result]];
        const start = performance.now();
        let receipt;
        if (method === 'split') for (const step of steps) {
          receipt = await call(['do',id,...step]);
          assert.equal(receipt.status, 'confirmed');
        }
        else receipt = await (method === 'grouped' ? call(['do',id],steps) : send[0](steps));
        samples[method].push(performance.now() - start);
        assert.equal(receipt.result.actions.at(-1).text, value + ++clicks);
      }
    }
    console.log(JSON.stringify({clicks,...Object.fromEntries(Object.entries(samples).map(([k,v]) => [k,stats(v)]))}));
  }
  if (seconds) {
    const tabs = operations.map(op => [op.pageId]);
    for (const [i, issue] of send.entries()) for (let j=1; j<=2; j++) {
      const r = await issue({ commandId:'tab-'+j,kind:'browse',payload:{actions:[{type:'new-tab',value:origin+'/'+i+'-'+j}]} });
      tabs[i].push(r.pageId);
    }
    assert.equal(new Set(tabs.flat()).size, 9);
    const started = performance.now();
    const samples = send.map(()=>[]);
    const traces = [];
    let tick = 0, nextReport = 0;
    while (performance.now()-started < seconds*1000) {
      const j = tick%3;
      const results = await Promise.allSettled(send.map(async (issue,i) => {
        const pageId = tabs[i][j], value = i+'-'+j+'-'+tick+(direct ? ':' : '');
        const expectedText = direct ? value + (Math.floor(tick / 3) + 1) : value;
        const t = performance.now();
        const sample = timing && tick < 12;
        const r = await issue({commandId:'step-'+tick,kind:'browse',payload:{...(sample && {diagnostics:true}), actions:[
          {pageId,type:'fill',target:{selector:'input'},value},
          {type:'click',target:{selector:'button'},expected:{selector:'p',text:expectedText}}
        ]}});
        assert.equal(r.pageId,pageId);
        assert.equal(r.url,origin+'/'+i+'-'+j);
        assert.ok((direct ? r.items : r.result.observation.items).some(item=>item.text===expectedText));
        samples[i].push(performance.now()-t);
        if (sample) traces.push({ lane:i, tab:j, tick, file:r.diagnostics.receiptTimingRef });
      }));
      for (const res of results) if (res.status==='rejected') throw res.reason;
      tick++;
      const elapsed = performance.now()-started;
      if (elapsed>=nextReport) {
        console.log(JSON.stringify({tick,elapsed:Math.round(elapsed),latency:samples.map(stats),store:await size(),rss:process.memoryUsage().rss}));
        nextReport+=60000;
      }
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.min(seconds*1000,3000*tick)-elapsed)));
    }
    console.log(JSON.stringify({done:true,tick,ms:Math.round(performance.now()-started),latency:samples.map(stats),store:await size()}));
    for (const {lane, tab, tick, file} of traces) {
      assert.match(file, /^operations-receipt-timing-[a-f0-9-]+\.json$/);
      const trace = JSON.parse(await readFile(path.join(dir, 'tasks', operations[lane].taskId, 'output', file), 'utf8'));
      const totals = {};
      for (const stage of trace.stages) if (stage.event === 'end' && stage.elapsedMs !== undefined) {
        const name = stage.actionType ? stage.stage + ':' + stage.actionType : stage.stage;
        totals[name] = (totals[name] || 0) + Math.round(stage.elapsedMs);
      }
      console.log(JSON.stringify({lane,tab,tick,totals}));
    }
  }
} finally {
  try {
    const closed = await Promise.allSettled(streams.map(end => end()));
    const stopped = await Promise.allSettled(operations.map(op=>call(direct ? ['close',op.id] : ['ops','stop',op.id])));
    for (const r of [...closed,...stopped]) if (r.status==='rejected') throw r.reason;
    if (operations.length) assert.ok((await call(['profiles','list'])).profiles.every(p=>p.state==='idle'));
  } finally {
    await manager?.stop();
    http.close();
    await removeTestTree(dir);
  }
}
