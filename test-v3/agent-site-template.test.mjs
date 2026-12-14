import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';
import { createAgentSiteSkills, hashSiteSkillName, matchingSiteSkillHints, siteSkillReadTemplate, siteSkillScene } from '../src/lib/agent-site-skills.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';
import { removeTestTree } from './test-fs.mjs';

const origin = 'https://catalog.example.org';
const first = { role: 'heading', name: 'First exhibit' };
const second = { role: 'heading', name: 'Second exhibit' };
function scene(target, version) {
  const page = { pageId: 'main', pageVersion: version };
  const items = ['Exhibitions', target.name, 'Dimensions'].map((name, i) => ({ role: 'heading', name, ref: version + '_' + i }));
  return { ...page, commandId: 'test', status: 'confirmed', url: origin + '/item/' + version,
    readProof: { ...page, origin }, result: { observation: { ...page, items, total: items.length } } };
}

test('template evidence is complete, version-bound and consistent in compact and full receipts', () => {
  const reply = scene(first, 'v1');
  const signature = siteSkillReadTemplate(reply, {}, first, first.name);
  assert.match(signature, /^[0-9a-f]{64}$/u);
  assert.equal(siteSkillReadTemplate(compactOperationsReply(reply), {}, first, first.name), signature);
  for (const options of [{ scope: 'main' }, { fields: ['name'] }, { ref: 'x' }, { baselineId: 'previous' }]) {
    assert.equal(siteSkillReadTemplate(reply, options, first, first.name), undefined);
  }
  for (const override of [{ pageVersion: 'old' }, { pageId: 'other' }, { delta: true }, { total: 4 },
    { omitted: { before: 1 } }, { omitted: { after: 1 } }, { continuation: { offset: 3 } }]) {
    assert.equal(siteSkillScene({ ...reply, result: { ...reply.result.observation, ...override } }), null);
  }
  assert.equal(siteSkillReadTemplate(reply, {}, first, second.name), undefined);
  assert.equal(siteSkillReadTemplate({ ...reply, readProof: { ...reply.readProof, pageVersion: 'old' } }, {}, first, first.name), undefined);
  for (const override of [{ nameExact: false }, { ref: 'v1_2' }, { ref: '' }, { disabled: true },
    { pointer: 'hidden' }, { name: '[REDACTED]' }, { name: 'Dimensions' }, { editable: true }]) {
    const changed = scene(first, 'v1');
    Object.assign(changed.result.observation.items[0], override);
    assert.equal(siteSkillReadTemplate(changed, {}, first, first.name), undefined);
  }
});

test('new objects require two independent private template receipts; labels and refs never persist', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eric-template-'));
  t.after(() => removeTestTree(root));
  const file = path.join(root, 'site.json');
  const skills = createAgentSiteSkills(file);
  const templateHash = siteSkillReadTemplate(scene(first, 'v1'), {}, first, first.name);
  const site = new URL(origin).hostname;
  const proof = (i, edits = {}) => ({
    site, profileId: 'profile', scope: 'private', taskId: 'task' + i, receiptId: 'read' + i,
    outcome: 'verified', templateHash, recipe: { operation: 'read-text', locator: {
      role: 'heading', nameHash: hashSiteSkillName(first.name)
    } }, ...edits
  });
  const list = (profileId = 'profile') => skills.list({ site, profileId, includeTemplates: true });
  const { rule } = await skills.learn(proof(1));
  await skills.learn(proof(1), { verifyOnly: true });
  assert.deepEqual(await list(), []);
  await skills.learn(proof(2), { verifyOnly: true });
  assert.deepEqual(await list('other'), []);
  const rules = await list();
  const items = scene(second, 'v2').result.observation.items;
  const hints = matchingSiteSkillHints(rules, items, origin);
  assert.deepEqual(hints, [{ ruleId: rule.ruleId, scope: 'private', match: 'template', operation: 'read-text',
    currentTarget: items[1], anchorRefs: ['v2_0', 'v2_2'], requiresVerification: true, verified: false }]);
  assert.deepEqual(matchingSiteSkillHints(rules, items, origin + ':8888'), []);
  assert.deepEqual(matchingSiteSkillHints(rules, [...items, { ...first, ref: 'elsewhere' }], origin), []);
  assert.deepEqual(matchingSiteSkillHints(rules, [...items, { ...second, ref: 'duplicate' }], origin), []);
  const other = { ...rules[0], ruleId: 'other', recipe: { operation: 'read-text',
    locator: { role: 'heading', nameHash: hashSiteSkillName(second.name) } } };
  assert.equal(matchingSiteSkillHints([...rules, other], items, origin)[0].ruleId, other.ruleId);
  const third = scene({ name: 'Third exhibit' }, 'v7').result.observation.items;
  assert.deepEqual(matchingSiteSkillHints([...rules, other], [...third, { ...first, ref: 'moved' }], origin), []);
  assert.equal(matchingSiteSkillHints([...rules, other], third, origin).length, 1);
  assert.deepEqual(matchingSiteSkillHints(rules, items.slice().reverse(), origin), []);
  assert.deepEqual(matchingSiteSkillHints(rules, scene(first, 'v3').result.observation.items.reverse(), origin), []);
  assert.equal(matchingSiteSkillHints(rules, scene(first, 'v3').result.observation.items, origin)[0].currentTarget.ref, 'v3_1');
  assert.doesNotMatch(await readFile(file, 'utf8'), /Exhibitions|Dimensions|exhibit|v[12]_|https:|\/item\//u);
  await skills.rollback({ ruleId: rule.ruleId, profileId: 'profile', scope: 'private' });
  assert.deepEqual(await list(), []);
  await skills.learn(proof(3));
  await skills.learn(proof(4, { templateHash: hashSiteSkillName('other') }));
  assert.deepEqual(matchingSiteSkillHints(await list(), items, origin), []);
  assert.equal(matchingSiteSkillHints(await list(), scene(first, 'v4').result.observation.items, origin).length, 1);
});

test('real Chrome rebinds a private read on arrival; old IDs and moved headings cannot refresh it', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eric-template-live-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
    res.end('<!doctype html><main><h2>Exhibitions</h2><h1>' + (req.url === '/' ? first.name : second.name) +
      '</h1><h2>Dimensions</h2>' + (req.url === '/moved' ? '<h2>' + first.name + '</h2>' : '') +
      '<a href="/second">Next</a></main>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    server.close();
    await removeTestTree(dir);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://catalog.localhost:' + server.address().port;
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const exec = promisify(execFile);
  const call = async (args, input) => {
    const { stdout } = await exec(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port),
      ...(input ? ['--input', JSON.stringify(input)] : []), '--json'], { windowsHide: true, timeout: 45000 });
    return JSON.parse(stdout);
  };
  await call(['profiles', 'create', 'Exhibits']);
  const command = (id, input) => call(['ops', 'command', id, '--detail', 'compact'], input);
  const batch = action => ({ kind: 'batch', payload: { actions: [action] } });
  const learn = async () => {
    const { id } = await call(['ops', 'open', url]);
    const read = await command(id, batch({ type: 'read', target: first }));
    const { rule } = await call(['sites', 'learn'], { operationId: id, commandId: read.commandId });
    return { id, rule };
  };
  const draft = await learn();
  assert.equal(draft.rule.status, 'candidate');
  await call(['ops', 'stop', draft.id]);
  const { id, rule } = await learn();
  assert.equal(rule.status, 'active');
  const next = await command(id, { kind: 'browse', payload: { actions: [{ type: 'click', target: { role: 'link', name: 'Next' } }] } });
  const hint = next.siteSkills?.[0];
  assert.equal(hint?.match, 'template', JSON.stringify(next));
  assert.equal(hint.ruleId, rule.ruleId);
  assert.equal(hint.verified, false);
  assert.equal(hint.currentTarget.name, second.name);
  assert.equal(hint.currentTarget.ref, next.result.observation.items.find(item => item.name === second.name).ref);
  assert.ok(JSON.stringify(next).length <= 4000);
  const { role, name } = hint.currentTarget;
  const fresh = await command(id, { ...batch({ type: 'read', target: { role, name } }), pageId: next.pageId, pageVersion: next.pageVersion });
  assert.equal(fresh.result.actions[0].text, second.name);
  const observe = { kind: 'observe', commandId: 'bound-scene' };
  assert.equal((await command(id, observe)).siteSkills[0].match, 'template');
  const tab = await command(id, batch({ type: 'new-tab', value: url + '/third' }));
  assert.equal(tab.siteSkills?.[0].match, 'template', JSON.stringify(tab));
  assert.notEqual(tab.pageId, next.pageId);
  const back = await command(id, { kind: 'select-tab', payload: { pageId: next.pageId } });
  assert.equal(back.pageId, next.pageId);
  assert.equal(back.siteSkills?.[0].currentTarget.ref, back.result.items.find(item => item.name === second.name).ref);
  const moved = await command(id, batch({ type: 'navigate', value: url + '/moved' }));
  assert.equal(moved.status, 'confirmed', JSON.stringify(moved));
  assert.equal(moved.siteSkills, undefined);
  assert.equal((await command(id, observe)).siteSkills, undefined);
  await call(['ops', 'stop', id]);
});
