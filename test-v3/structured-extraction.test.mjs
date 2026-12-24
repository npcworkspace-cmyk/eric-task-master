import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { validateRowSpec, validateRowTool } from '../src/lib/structured-extract.mjs';
import { removeTestTree } from './test-fs.mjs';

const spec = {
  rows: '.card', fields: { title: { selector:'a', attribute:'title' }, link: { selector:'a', attribute:'href' }, price: '.price' },
  uniqueBy: 'link', expectedRowsPerPage: 2
};

test('row schemas reject arbitrary properties, attributes and path-based artifacts', () => {
  assert.equal(validateRowSpec(spec), spec);
  for (const bad of [
    {...spec, js:'return document.cookie'}, {...spec, fields:{ link:{selector:'input', attribute:'value'} }},
    {...spec, fields:{ link:{selector:'a', attribute:'onclick'} }}, {...spec, uniqueBy:'id'},
    {...spec, expectedRowsPerPage:501}, {...spec, fields:{...spec.fields, password:'.price'}},
    {...spec, fields:{...spec.fields, constructor:'.price'}}
  ]) assert.throws(() => validateRowSpec(bad), {code:'INVALID_ROW_EXTRACTION'});
  assert.throws(() => validateRowTool({mode:'rows-finalize', spec, parts:[{file:'../../books.jsonl', count:2, bytes:20}]}),
    {code:'INVALID_ROW_EXTRACTION'});
});

test('Chrome CLI previews, preserves its confirmed prefix, and exports only a complete unique dataset', { timeout:90_000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'etm-structured-'));
  const hits = [];
  let repair = false;
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    hits.push(req.url);
    const n = req.url === '/a' ? 1 : req.url === '/overlap' ? 2 : req.url === '/b' ? 3 : 5;
    const count = req.url === '/b' && !repair ? 1 : 2;
    const cards = Array.from({length:count}, (_, i) =>
      '<article class="card"><a href="/record-' + (n+i) + '" title="' + 'Full title '.repeat(34) + (n+i) +
      '">Short</a><span class="price">£12.34</span></article>').join('');
    const barrier = req.url === '/login-wall' ? '<input type="password">' : '';
    res.writeHead(req.url === '/denied' ? 429 : 200, {'content-type':'text/html; charset=utf-8', 'cache-control':'no-store'});
    res.end('<!doctype html><title>Books fixture</title><h1>Catalog</h1>' + barrier +
      '<main ' + (req.url === '/virtual' ? 'aria-rowcount="500"' : '') + '>' + cards + '</main>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await removeTestTree(state);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  manager = await startManager({dataDir:state, port:0, scope:'project'});
  const profile = await manager.profileStore.create({name:'Isolated'});
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const call = async (args, input) => {
    const child = spawn(process.execPath, [cli, ...args, '--state-dir', state, '--port', String(manager.address.port),
      ...(input ? ['--input', '-'] : []), '--json'], {windowsHide:true});
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.stdin.end(input ? JSON.stringify(input) : '');
    const [code] = await once(child, 'close');
    assert.equal(code, 0, out + err);
    return JSON.parse(out);
  };
  const start = pathname => call(['open',base+pathname,'--profile',profile.id]);
  const opened = await start('/a');
  const {id, taskId} = opened;
  const preview = await call(['do',id], ['extract',spec]);
  assert.equal(preview.status, 'confirmed', JSON.stringify(preview));
  assert.equal(preview.result.complete, true);
  assert.equal(preview.result.sample.length, 2);
  assert.ok(preview.result.sample[0].title.endsWith('…'));
  assert.deepEqual(await readdir(join(state,'tasks',taskId,'output')), []);

  const plan = {key:'books', pages:['/a','/b','/c'].map(p => base+p), extract:spec};
  const partial = await call(['do',id], plan);
  assert.equal(partial.status, 'partial', JSON.stringify(partial));
  assert.equal(partial.reason, 'EXTRACTION_INCOMPLETE');
  assert.equal(partial.checkpoint.nextIndex, 1);
  assert.equal(hits.includes('/c'), false);
  repair = true;
  assert.equal((await call(['do',id], ['read',{target:{selector:'h1'}}])).status, 'confirmed');
  const before = hits.filter(x => x === '/a').length;
  const { commands, failedCommandId } = partial.checkpoint;
  const resumed = await call(['do',id], {...plan,resume:{commands,failedCommandId}});
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
  assert.equal(resumed.state, 'ready');
  assert.equal(resumed.pages, 3);
  assert.equal(resumed.count, 6);
  assert.equal(hits.filter(x => x === '/a').length, before);
  const output = JSON.parse('[' + (await readFile(join(state,'tasks',taskId,'output',resumed.file),'utf8')).trim().split('\n').join(',') + ']');
  assert.equal(new Set(output.map(row => row.link)).size, 6);
  assert.ok(output.every(row => row.title.length > 350));
  assert.equal((await call(['close',id])).state, 'closed');

  const overlap = await start('/a');
  const overlapResult = await call(['do',overlap.id], {...plan, pages:[base+'/a',base+'/overlap']});
  assert.equal(overlapResult.status, 'partial', JSON.stringify(overlapResult));
  assert.equal(overlapResult.reason, 'EXTRACTION_DUPLICATE_KEY');
  assert.equal(overlapResult.file, undefined);
  assert.equal((await call(['close',overlap.id])).state, 'closed');

  const virtual = await start('/virtual');
  const observed = await call(['do',virtual.id], ['extract',spec]);
  assert.equal(observed.result.count, 2);
  assert.equal(observed.result.declaredRows, 500);
  assert.equal(observed.result.complete, false);
  const blocked = await call(['do',virtual.id], {...plan,pages:[base+'/virtual']});
  assert.equal(blocked.reason, 'EXTRACTION_INCOMPLETE');
  assert.equal(blocked.checkpoint.nextIndex, 0);
  assert.equal((await call(['close',virtual.id])).state, 'closed');

  const wall = await start('/login-wall');
  const restricted = await call(['do',wall.id], ['extract',spec]);
  assert.equal(restricted.reason, 'ROW_EXTRACTION_RESTRICTED');
  assert.equal((await call(['close',wall.id])).state, 'closed');

  const denied = await start('/a');
  const throttled = await call(['do',denied.id], {...plan,pages:[base+'/denied']});
  assert.equal(throttled.reason, 'EXTRACTION_HTTP_BLOCKED');
  assert.equal(throttled.checkpoint.nextIndex, 0);
  assert.equal((await call(['close',denied.id])).state, 'closed');
});
