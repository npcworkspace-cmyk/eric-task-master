// Reproducible Chrome/BitBrowser (and QA Edge) benchmark through the public CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startManager } from '../src/manager.mjs';
import { resolveBitBrowserConnection } from '../src/runtime/bitbrowser-agent.mjs';
import { removeTestTree } from '../test-v3/test-fs.mjs';

const seconds = Number(process.argv[2] ?? 0);
const timing = process.argv.includes('--timing');
const direct = process.argv.includes('--direct');
const mixed = process.argv.includes('--mixed');
const both = process.argv.includes('--both');
const saturated = process.argv.includes('--saturated');
const one = process.argv.includes('--one');
const keepEvidence = process.argv.includes('--keep-evidence');
const synchronized = process.env.ETM_QA_START_AT;
const startAt = synchronized === undefined ? null : Date.parse(synchronized);
const soak = seconds > 3600;
assert.ok(Number.isInteger(seconds) && seconds >= 0 && seconds <= 10800);
assert.ok(!mixed || direct && seconds > 0);
assert.ok(!both || mixed && process.argv.includes('--bit'));
assert.ok(!one || mixed && !both);
assert.ok(startAt === null || saturated && seconds > 0 && Number.isFinite(startAt) &&
  new Date(startAt).toISOString() === synchronized && startAt > Date.now() && startAt - Date.now() < 300000,
  'ETM_QA_START_AT must be a future UTC ISO timestamp less than five minutes away for a timed saturated run');
// Explicit opt-in only. Never discover or choose a user's profiles automatically.
const bitIds = process.argv.includes('--bit') ? (process.env.ETM_QA_BIT_IDS || '').split(',') : [];
async function bitQuery(route, body) {
  const {endpoint, apiKey} = resolveBitBrowserConnection();
  const response = await fetch(endpoint+'/browser/'+route, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(4000),
      headers:{'content-type':'application/json', ...(apiKey && {'x-api-key':apiKey})}, body:JSON.stringify(body)
  });
  assert.ok(response.ok);
  const result = await response.json();
  assert.equal(result.success, true);
  return result.data;
}
async function verifyInactive() {
  const opened = await bitQuery('opened/ids', {});
  assert.ok(Array.isArray(opened) && opened.every(id=>typeof id==='string' && !bitIds.includes(id)),
    'BitBrowser reports an open or unverified QA window');
  const pids = await bitQuery('pids', {ids:bitIds});
  assert.ok(pids && typeof pids === 'object' && !Array.isArray(pids) && Object.keys(pids).length === 0,
    'BitBrowser reports a running or unverified QA Profile');
}
if (bitIds.length) {
  assert.ok(direct && (both ? bitIds.length <= 3 : bitIds.length === (seconds && !one ? 3 : 1)) &&
    new Set(bitIds).size === bitIds.length &&
    bitIds.every(id => /^[A-Za-z0-9_-]{1,96}$/.test(id)), 'Specify distinct, dedicated QA Profiles via ETM_QA_BIT_IDS with --direct --bit');
  await verifyInactive();
}
const profileCount = both ? 3 + bitIds.length : seconds && !one ? 3 : 1;
const bitForLane = i => bitIds[both ? i - 3 : i];
const dir = await mkdtemp(path.join(os.tmpdir(), 'etm-stream-bench-'));
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const http = createServer((req, res) => {
  if (!/^\/[0-5]-[0-2]$/.test(req.url)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (mixed) return res.end('<!doctype html><h1>Lane '+req.url+'</h1>'+
    '<button id="open">Open settings</button><button id="quick">Apply</button>'+
    '<input id="search" aria-label="Search"><div id="shadow"></div>'+
    '<dialog><select id="team" aria-label="Team"><option>A</option><option>B</option></select>'+
    '<button id="save">Save settings</button></dialog><p>Waiting</p>'+
    '<script>'+
    'let n=0, t=0;const get=s=>document.querySelector(s), d=get("dialog"), out=get("p");'+
    'const shadow=get("#shadow").attachShadow({mode:"open"});'+
    'shadow.innerHTML="<button id=\\"inside\\">Apply from shadow</button>";'+
    'function commit(mode){const result=mode+"|"+get("#search").value+"|"+(++n);'+
    'setTimeout(()=>out.textContent=result, (n%4)*55)}'+
    'get("#quick").onclick=()=>commit("quick");'+
    'shadow.querySelector("button").onclick=()=>commit("shadow");'+
    'get("#open").onclick=()=>{t++;get("#team").selectedIndex=t%2;d.showModal();};'+
    'get("#save").onclick=()=>{const value=get("#team").value;d.close();commit("modal-"+value);};'+
    '</script>');
  res.end(`<!doctype html><h1>Lane ${req.url}</h1><input aria-label="Search">
    <button onclick="document.querySelector('p').textContent=document.querySelector('input').value${direct ? '+String(++window.clicks)' : ''}">Apply</button>
    <p>Waiting</p>${direct ? '<script>window.clicks=0</script>' : ''}`);
});
const stats = ms => {
  const ordered = [...ms].sort((a,b) => a-b);
  const at = q => Math.round(ordered[Math.ceil(q * ms.length) - 1]);
  return { count: ms.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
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
let manager, complete = false;
const operations = [], profiles = [], streams = [], traces = [];
const watch = new AbortController();
let windowWatch;
async function watchBitWindows() {
  let prior;
  while (!watch.signal.aborted) {
    let state;
    try {
      const pids = await bitQuery('pids',{ids:bitIds});
      state = bitIds.map(id => {
        const pid = pids?.[id];
        if (!Number.isSafeInteger(pid) || pid <= 0) return 'unlisted';
        try { process.kill(pid,0); return 'alive'; }
        catch (error) { return error.code==='ESRCH' ? 'exited' : 'unverified'; }
      });
    } catch { state = ['api-unavailable']; }
    const signature = JSON.stringify(state);
    if (signature !== prior) console.log(JSON.stringify({at:new Date().toISOString(),bitWindowState:state}));
    prior = signature;
    await delay(1000,null,{signal:watch.signal}).catch(() => {});
  }
}
function start(args) {
  const child = spawn(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port), '--json'], { windowsHide: true });
  child.stderr.on('data', chunk => process.stderr.write(chunk));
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
  let rejected = false;
  streams.push(async () => {
    child.stdin.end();
    const [code] = await closed;
    assert.ok(code === 0 || rejected && code === 1, 'Stream exited with code '+code);
  });
  return async body => {
    child.stdin.write(JSON.stringify(body) + '\n');
    let timer;
    try {
      const line = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('No reply for ' + body.commandId)), 45000);
      })]);
      assert.ok(!line.done, 'Stream closed');
      const r = JSON.parse(line.value);
      if (r.ok === false) {
        rejected = true;
        throw new Error(r.error?.message || 'Command rejected', { cause: r.error?.code || r.code });
      }
      if (body.commandId) assert.equal(r.commandId, body.commandId, line.value.slice(0, 300));
      else assert.ok(r.commandId);
      assert.equal(r.status, 'confirmed', line.value.slice(0, 300));
      if (direct) assert.equal(r.state, 'ready', line.value.slice(0, 300));
      return r;
    } finally { clearTimeout(timer); }
  };
}
try {
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const origin = 'http://127.0.0.1:' + http.address().port;
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  if (bitIds.length && process.argv.includes('--watch-bit')) windowWatch = watchBitWindows();
  for (let i=0; i<profileCount; i++) {
    const bitId = bitForLane(i);
    const { profile } = await call(bitId ? ['ops','bind-bit',bitId,'--name','Bench'+i] : ['profiles','create','Bench'+i]);
    profiles.push(profile.id);
    const selector = bitId ? 'bit:'+bitId : profile.id;
    const op = await call([...(direct ? [] : ['ops']),'open',origin+'/'+i+'-0','--profile',selector], {
      goal: 'Local CLI benchmark', authorization: { origins: [origin],
        allowedActions: ['navigate','new-tab','fill','click','read',...(mixed ? ['select'] : [])] }
    });
    operations.push(op);
    assert.equal(op.browserSelection?.profileId,profile.id,'Open resolved to the wrong dedicated QA Profile');
    assert.equal(op.browserSelection?.provider,bitId?'bitbrowser':'chrome','Open resolved to the wrong provider');
    if (op.status !== 'confirmed') {
      const task = op.taskId && await call(['status',op.taskId]);
      console.error({open:op.status,code:op.code,taskError:task?.error?.code ?? task?.task?.error?.code});
      assert.fail('Profile did not open');
    }
  }
  assert.equal(new Set(profiles).size, profileCount, 'QA lanes must not share Profiles');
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
    assert.ok(tabs.flat().every(id => typeof id === 'string' && id));
    assert.equal(new Set(tabs.flat()).size, profileCount*3);
    if (startAt !== null) {
      assert.ok(Date.now() < startAt, 'A lane was not ready by the shared start time');
      console.log(JSON.stringify({phase:'armed',at:new Date().toISOString(),startAt:synchronized,tabs:profileCount*3}));
      await delay(startAt - Date.now());
    }
    if (mixed) console.log(JSON.stringify({phase:'running',seconds,saturated,lanes:profileCount,tabs:profileCount*3,
      at:new Date().toISOString(),...(synchronized && {startAt:synchronized}),
      engines:operations.map((op,i)=>({lane:i,backend:bitForLane(i)?'bit':one && process.env.ETM_QA_EDGE==='1'?'edge':'chrome',version:op.engineVersion}))}));
    const started = performance.now();
    const samples = send.map(()=>[]);
    const groups = send.map(()=>[[],[],[]]);
    async function round(issue,i,tick) {
      const j = tick%3;
        const pageId = tabs[i][j], value = i+'-'+j+'-'+tick+(direct ? ':' : '');
        const visit = Math.floor(tick/3), mode = mixed ? (visit+i+j)%3 : -1;
        const team = Math.floor(visit/3)%2 ? 'B' : 'A';
        const prefix = ['quick','shadow','modal-'+team][mode];
        const expectedText = mixed ? prefix+'|'+value+'|'+(visit+1) : direct ? value + (visit + 1) : value;
        const t = performance.now();
        const sample = timing && tick < 12;
        const fill = {pageId,type:'fill',target:{selector:'input'},value};
        const click = (selector,expected) => ({type:'click',target:{selector},expected});
        const actions = mode === 2 ? [
          fill, click('#open',{selector:'dialog',state:'visible'}),
          {type:'select',target:{selector:'#team'},value:team,expected:{selector:'#team',value:team}},
          click('#save',{selector:'p',text:expectedText})
        ] : [fill,click(mixed ? (mode===1?'#inside':'#quick') : 'button',{selector:'p',text:expectedText})];
        const r = await issue({commandId:'step-'+tick,kind:'browse',payload:{...(sample && {diagnostics:true}), actions}});
        assert.equal(r.pageId,pageId);
        assert.equal(r.url,origin+'/'+i+'-'+j);
        assert.ok((direct ? r.items : r.result.observation.items).some(item=>item.text===expectedText));
        samples[i].push(performance.now()-t);
        if (mixed) groups[i][mode].push(samples[i].at(-1));
        if (sample) traces.push({ lane:i, tab:j, tick, file:r.diagnostics?.receiptTimingRef, elapsed:samples[i].at(-1) });
    }
    let nextReport = 0, reporting;
    const capacity = async () => {
      if (!soak) return undefined;
      try { return (await call(['ops','performance'])).capacity; }
      catch (error) {
        console.error(JSON.stringify({at:new Date().toISOString(),capacityUnavailable:error?.code ?? error?.name}));
      }
    };
    async function progress() {
      const elapsed = performance.now()-started;
      if (elapsed<nextReport) return;
      nextReport=elapsed+60000;
      const [store, usage] = await Promise.all([size(),capacity()]);
      console.log(JSON.stringify({at:new Date().toISOString(),elapsed:Math.round(elapsed),
        latency:samples.map(stats),recent:samples.map(x=>stats(x.slice(-20))),store,capacity:usage,rss:process.memoryUsage().rss}));
    }
    const deadline = started+seconds*1000;
    let tick = 0;
    if (saturated) {
      // One in-flight group per Profile; one failed lane never replays input.
      let failed = false;
      const results = await Promise.allSettled(send.map(async (issue,i) => {
        for (let n=0; !failed && performance.now()<deadline; n++) {
          try { await round(issue,i,n); }
          catch (error) {
            failed = true;
            console.error(JSON.stringify({at:new Date().toISOString(),phase:'lane-failed',lane:i,tick:n,
              elapsed:Math.round(performance.now()-started),verified:samples[i].length,
              ...(typeof error?.cause === 'string' && {code:error.cause}),
              message:String(error?.message || error).slice(0,500)}));
            throw error;
          }
          if (!reporting && performance.now()-started >= nextReport) {
            reporting = progress().catch(error => console.error(error)).finally(() => { reporting = undefined; });
          }
        }
        console.log(JSON.stringify({at:new Date().toISOString(),phase:failed?'lane-stopped':'lane-complete',lane:i,
          elapsed:Math.round(performance.now()-started),latency:stats(samples[i])}));
      }));
      await reporting;
      for (const [lane,res] of results.entries()) if (res.status==='rejected') throw new Error('Lane '+lane+' failed',{cause:res.reason});
    } else while (performance.now()<deadline) {
      const results = await Promise.allSettled(send.map((issue,i)=>round(issue,i,tick)));
      for (const [lane,res] of results.entries()) if (res.status==='rejected') throw new Error('Round '+tick+' on lane '+lane,{cause:res.reason});
      tick++;
      const elapsed = performance.now()-started;
      await progress();
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.min(seconds*1000,3000*tick)-elapsed)));
    }
    const ms=Math.round(performance.now()-started);
    if (soak) assert.ok(samples.every(lane => lane.length >= 3), 'Not all QA tabs completed a verified group');
    console.log(JSON.stringify({done:true,saturated,ms,lanes:profileCount,tabs:profileCount*3,
      groupsPerMinute:Math.round(samples.reduce((n,x)=>n+x.length,0)*60000/ms),latency:samples.map(stats),
      ...(mixed && {byAction:groups.map(([quick,shadow,modal])=>({quick:stats(quick),shadow:stats(shadow),modal:stats(modal)}))}),
      first:samples.map(x=>stats(x.slice(0,Math.ceil(x.length/6)))),
      last:samples.map(x=>stats(x.slice(-Math.ceil(x.length/6)))),store:await size(),capacity:await capacity(),rss:process.memoryUsage().rss}));
  }
  complete = true;
} catch (error) {
  console.error(new Date().toISOString(),error);
  if (bitIds.length && windowWatch) await Promise.allSettled(operations.map(async (op,lane) => {
    const response = await call(['status',op.taskId]);
    const status = response.task ?? response;
    console.error(JSON.stringify({at:new Date().toISOString(),lane,state:status.state,
      cleanup:status.cleanup?.status,code:status.error?.code}));
  }));
  throw error;
} finally {
  try {
    for (const {lane, tab, tick, file, elapsed} of traces) {
      const trace = typeof file === 'string' && /^operations-receipt-timing-[a-f0-9-]+\.json$/.test(file)
        ? JSON.parse(await readFile(path.join(dir, 'tasks', operations[lane].taskId, 'output', file), 'utf8').catch(()=> 'null')) : null;
      const totals = {};
      for (const stage of trace?.stages ?? []) if (stage.event === 'end' && stage.elapsedMs !== undefined) {
        const name = stage.actionType ? stage.stage + ':' + stage.actionType : stage.stage;
        totals[name] = (totals[name] || 0) + Math.round(stage.elapsedMs);
      }
      console.log(JSON.stringify({lane,tab,tick,elapsed:Math.round(elapsed),totals}));
    }
  } finally {
    let released = false;
    try {
      if (windowWatch) console.log(JSON.stringify({at:new Date().toISOString(),phase:'closing'}));
      const closed = await Promise.allSettled(streams.map(end => end()));
      const stopped = await Promise.allSettled(operations.map(async op => {
        const receipt = await call(direct ? ['close',op.id] : ['ops','stop',op.id]);
        assert.equal(receipt.status,'stopped','Task stop was not confirmed');
        if (direct) assert.equal(receipt.state,'closed','Task close was not confirmed');
      }));
      const errors = [...closed,...stopped].flatMap(r => r.status==='rejected' ? [r.reason] : []);
      if (bitIds.length) {
        await verifyInactive();
        console.log(JSON.stringify({bitWindowsReleased:operations.filter((_,i)=>bitForLane(i)).length}));
      }
      if (profiles.length) {
        const current = (await call(['profiles','list'])).profiles;
        const states = profiles.map(id => current.find(p => p.id === id));
        assert.ok(states.every(p => p?.state === 'idle' && !p.lease), 'Profile states: '+states.map(p=>p?.state).join(','));
        if (windowWatch) console.log(JSON.stringify({at:new Date().toISOString(),profileStates:states.map(p=>p.state)}));
      }
      if (errors.length) throw new AggregateError(errors,'QA operations did not all close cleanly');
      released = true;
    } finally {
      watch.abort();
      await windowWatch;
      try { await manager?.stop(); }
      catch (error) { released = false; throw error; }
      finally {
        http.close();
        if (complete && released && !keepEvidence) await removeTestTree(dir);
        else console[complete && released ? 'log' : 'error'](JSON.stringify({at:new Date().toISOString(),
          phase:'preserved-test-state',passed:complete && released,dir}));
      }
    }
  }
}
