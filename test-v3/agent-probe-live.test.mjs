import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

test('compact CLI returns the same choices in one probe as six finds, preserving ambiguous and blocked groups', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eric-probe-live-'));
  const queries = ['Search', 'Filter', 'Sort', '组合条件', 'Help', 'Preferences'];
  const controls = queries.map((term, index) => '<article><h2>Catalogue ' + index + '</h2>' +
    '<button disabled>' + term + '</button><button style="opacity:0">' + term + '</button>' +
    (index === 3 ? '' : '<button>' + term + '</button>') +
    (index === 4 ? '<button>' + term + '</button>' : '') + '</article>').join('');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><main><h4>Index only</h4><pre>Sample</pre>' + controls +
      '<input value="draft-not-a-query"><p data-private>hidden-record</p>' +
      '<p>Unrelated</p>'.repeat(80) +
      '<button style="position:fixed;bottom:5px;right:10px" onclick="this.textContent=\'Finished\'">Inspect</button></main>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await removeTestTree(dir);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const exec = promisify(execFile);
  const call = async (args, input) => {
    const { stdout } = await exec(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port),
      ...(input ? ['--input', JSON.stringify(input)] : []), '--json'], { windowsHide: true, timeout: 45000 });
    return { reply: JSON.parse(stdout), bytes: Buffer.byteLength(stdout) };
  };
  await call(['profiles', 'create', 'Probe QA']);
  const open = ['ops', 'open', 'http://127.0.0.1:' + server.address().port];
  const { reply: op, bytes: openingBytes } = await call(open);
  assert.equal(op.status, 'confirmed');
  const command = (kind, payload) => call(['ops', 'command', op.id, '--detail', 'compact'], { kind, payload });
  const { reply, bytes } = await command('probe', { queries, maxItems: 4, includeBlockers: true });
  assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
  assert.equal(reply.result.partialSearch, false);
  assert.equal(reply.result.matches.length, queries.length);
  let separate = 0;
  for (const [i, query] of queries.entries()) {
    const { reply: single, bytes: cost } = await command('find', { query, exact: true });
    assert.equal(single.status, 'confirmed');
    separate += cost;
    const hit = reply.result.matches[i];
    assert.equal(hit.queryIndex, i);
    assert.equal(hit.count, single.result.matchedInWindow);
    assert.equal(hit.recommended, single.result.recommended);
    assert.equal(hit.ambiguous, single.result.ambiguous);
    if (i === 3 || i === 4) assert.equal(hit.recommended, undefined);
    else assert.equal(hit.recommended, hit.candidates[0].ref);
    assert.equal(Boolean(hit.ambiguous), i === 4);
    for (const candidate of hit.candidates) {
      const actual = single.result.items.find(item => item.ref === candidate.ref);
      assert.equal(candidate.label, actual.name);
      assert.equal(candidate.pointer, actual.pointer);
    }
  }
  t.diagnostic(JSON.stringify({ separateFindBytes: separate, combinedProbeBytes: bytes, contexts: queries.length,
    candidateCount: reply.result.matches.reduce((count, hit) => count + hit.candidates.length, 0) }));
  assert.ok(bytes < separate);
  await call(['ops', 'stop', op.id]);
  const { reply: combined, bytes: mergedBytes } = await call(open, {openProbe:{queries}});
  assert.equal(combined.status, 'confirmed', JSON.stringify(combined));
  const scene = combined.result.observation;
  assert.ok(scene.items.length);
  assert.equal(scene.partialSearch,false);
  assert.equal(scene.matches.length, queries.length);
  for (const [i, hit] of scene.matches.entries()) {
    const previous = reply.result.matches[i];
    assert.equal(hit.count, previous.count);
    assert.equal(hit.ambiguous, previous.ambiguous);
    assert.equal(Boolean(hit.recommended), Boolean(previous.recommended));
    assert.equal(hit.candidates[0].label,previous.candidates[0].label);
  }
  assert.ok(mergedBytes < openingBytes + bytes);
  t.diagnostic(JSON.stringify({openingBytes,probeBytes:bytes,mergedBytes}));
  await call(['ops','stop',combined.id]);
  const third = (await call(open,{openProbe:{queries:['Inspect','draft-not-a-query','hidden-record']}})).reply;
  const first = third.result.observation;
  assert.equal(first.partialSearch,false);
  assert.ok(first.omitted.after > 0 && first.continuation.offset > 0);
  assert.ok(first.search.total > first.total);
  assert.equal(first.search.total, first.total+2);
  const follow = (await call(['ops','command',third.id], {kind:'observe',payload:{
    offset:first.continuation.offset,maxItems:1,detail:'full'}})).reply;
  const full = (await call(['ops','command',third.id,'--detail','full'], {kind:'observe',payload:{
    maxItems:120,maxChars:64000}})).reply;
  const index = first.continuation.offset;
  assert.equal(follow.result.items[0].ref,full.result.items[index].ref);
  assert.equal(first.items.at(-1).ref,full.result.items[index-1].ref);
  assert.equal(first.matches[1].count + first.matches[2].count,0);
  assert.doesNotMatch(JSON.stringify(first),/draft-not-a-query|hidden-record/);
  const ref = first.matches[0].recommended;
  assert.ok(ref && !first.items.some(item => item.ref === ref));
  const {reply: done} = await call(['ops','command',third.id], {
    kind:'browse',payload:{actions:[{type:'click',target:{ref},expected:{selector:'button[style*="fixed"]',text:'Finished'}}]}
  });
  assert.equal(done.status,'confirmed',JSON.stringify(done));
  await call(['ops','stop',third.id]);
  const { reply: list } = await call(['profiles', 'list']);
  assert.equal(list.profiles[0].state, 'idle');
});
