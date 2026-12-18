import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { MAX_DROP_BYTES, validateDropFilesAction } from '../src/lib/operations-actions.mjs';
import { createAgentActionProof } from '../src/runtime/agent-action-proof.mjs';
import { inspectDropFilePaths } from '../src/runtime/agent-file-drop.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';

async function temporary(t) {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'etm-drop-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

const drop = (value, selector = '#destination') => ({ type: 'drop-files', value, target: { selector },
  expected: { selector: '#receipt', state: 'visible' } });

test('drop files refuses directories, path aliases, symlink/junctions, duplicate or excessive files', async t => {
  const directory = await temporary(t);
  const real = path.join(directory, 'content');
  const throughLink = path.join(directory, 'linked');
  await mkdir(real);
  await symlink(real, throughLink, process.platform === 'win32' ? 'junction' : 'dir');
  const selected = path.join(real, 'test.txt');
  await writeFile(selected, 'fixture');
  assert.doesNotThrow(() => validateDropFilesAction(drop(selected)));
  for (const action of [{ ...drop(selected), kind: 'read' }, { ...drop(selected), effect: false }, { ...drop(selected), expected: undefined },
    { ...drop(selected), target: { selector: '#zone', frameId: 'non-primary' } }, drop('../relative.txt'),
    drop(directory + path.sep + '..' + path.sep + path.basename(directory) + path.sep + 'content' + path.sep + 'test.txt'),
    drop(process.platform === 'win32' ? '\\\\remote\\files\\fixture.txt' : '//remote/files/fixture.txt'), drop(Array(5).fill(selected))]) {
    assert.throws(() => validateDropFilesAction(action), { code: 'INVALID_FILE_DROP' });
  }
  await assert.rejects(inspectDropFilePaths(real), { code: 'DROP_FILE_UNSAFE' });
  await assert.rejects(inspectDropFilePaths(path.join(throughLink, 'test.txt')), { code: 'DROP_FILE_UNSAFE' });
  assert.throws(()=>validateDropFilesAction(drop([selected,selected])),{code:'INVALID_FILE_DROP'});
  await assert.rejects(inspectDropFilePaths([selected, selected]), { code: 'INVALID_FILE_DROP' });
  await truncate(selected, MAX_DROP_BYTES + 1);
  await assert.rejects(inspectDropFilePaths(selected), { code: 'DROP_FILE_TOO_LARGE' });
});

test('rehearsal invalidates a same-path, same-size file whose bytes changed', async t => {
  const directory = await temporary(t);
  const selected = path.join(directory, 'review.txt');
  await writeFile(selected, 'A');
  const action = drop(selected);
  const proof = createAgentActionProof();
  const context = { pageId: 'page_1', pageVersion: '1:fixed:1', url: 'https://fixture.test/',
    accountId: 'profile:test', resourceId: 'fixture', authorizationVersion: 1 };
  const prepared = await proof.prepare({ action, guards: [{ selector: '#destination', state: 'visible' }],
    context, refresh: async () => context, pin: async () => ({ ref: 'same-target' }), verify: async () => true });
  assert.ok(prepared.preflightId);
  await writeFile(selected, 'B');
  await assert.rejects(proof.consume({ action: { ...action, preflightId: prepared.preflightId }, context, verify: async () => true }), { code: 'DROP_FILE_CHANGED' });
  await assert.rejects(proof.consume({ action: { ...action, preflightId: prepared.preflightId }, context, verify: async () => true }), { code: 'PREFLIGHT_EXPIRED' });
});

test('real Chrome delivers exact file bytes only to the uniquely accepted page dropzone', { timeout: 20_000 }, async t => {
  const directory = await temporary(t);
  const selected = path.join(directory, 'review.csv'), binary = path.join(directory, 'data.bin'), large = path.join(directory, 'large.txt');
  const csv = Buffer.from('city,count\nOslo,4\n');
  const other = Buffer.from([0, 255, 128, 45, 0, 32]);
  await writeFile(selected, csv); await writeFile(binary, other); await writeFile(large, '');
  await truncate(large, MAX_DROP_BYTES + 1);
  const instance = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => instance.close());
  const context = await instance.newContext(), page = await context.newPage();
  const browser = createFastBrowser({ page, context });
  t.after(() => browser.dispose());
  await page.setContent('<!doctype html><style>.zone{height:65px;width:260px;border:1px solid gray;margin:8px;position:relative}#mask{position:absolute;inset:0;background:transparent}</style>' +
    '<section id="destination" class="zone">Approve drop</section><section id="declines" class="zone">Decline drop</section>' +
    '<div class="zone" data-private><button id="private-zone">Private</button></div><div class="zone"><div id="covered">Covered dropzone</div><div id="mask"></div></div>' +
    '<output id="preview"></output><output id="receipt"></output><output id="wrong">0</output>' +
    '<script>const $ = (id) => document.getElementById(id);' +
    'for(const id of ["declines","private-zone","covered"]) { $(id).addEventListener("drop", () => $("wrong").textContent = "1"); }' +
    '$("destination").addEventListener("dragover", event => {' +
    ' $("preview").textContent=JSON.stringify(Array.from(event.dataTransfer.files, f => [f.name, f.size, f.type])); event.preventDefault(); });' +
    '$("destination").addEventListener("drop", async event => {' +
    ' event.preventDefault(); const files=Array.from(event.dataTransfer.files); const bytes=await Promise.all(files.map(async f=>[f.name, ...new Uint8Array(await f.arrayBuffer())]));' +
    ' $("receipt").textContent=JSON.stringify({trusted:event.isTrusted,files:bytes}); });</script>');
  await assert.rejects(browser.validateAction(drop(large)), { code: 'DROP_FILE_TOO_LARGE' });
  for (const id of ['#private-zone', '#covered']) await assert.rejects(browser.validateAction(drop(selected, id)), { code: 'DROP_TARGET_UNSAFE' });
  await assert.rejects(browser.act(drop(selected, '#declines'), 5000, await browser.meta()), { code: 'DROP_TARGET_DECLINED' });
  const action = drop([selected, binary]);
  await browser.validateAction(action);
  const result = await browser.act(action, 5000, await browser.meta());
  assert.deepEqual(result, { droppedFiles: 2, bytes: csv.length + other.length, delivery: 'page-file-drop-event' });
  await page.waitForFunction(() => document.querySelector('#receipt').textContent.length > 0);
  assert.deepEqual(JSON.parse(await browser.read({ selector: '#receipt' })), { trusted: false,
    files: [['review.csv', ...csv], ['data.bin', ...other]] });
  assert.deepEqual(JSON.parse(await browser.read({ selector: '#preview' })), [['', 0, 'text/csv'], ['', 0, 'application/octet-stream']]);
  assert.equal(await browser.read({ selector: '#wrong' }), '0');
});
