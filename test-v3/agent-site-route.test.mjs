import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startManager } from '../src/manager.mjs';
import { createAgentSiteSkills, hashSiteSkillName, matchingSiteSkillHints, siteSkillRoute } from '../src/lib/agent-site-skills.mjs';
import { removeTestTree } from './test-fs.mjs';

const heading = { role: 'heading', name: 'Moon gallery' };
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const run = promisify(execFile);

const origin = 'https://museum.example.org';
const link = { role: 'link', tag: 'a', name: 'Exhibitions', ref: 'entry' };
const page = (commandId, pathname, item) => ({
  commandId, status: 'confirmed', pageId: 'tab', pageVersion: '1:' + pathname + ':0', url: origin + pathname,
  result: { observation: { items: [item] } }
});

function trace() {
  const entry = page('open', '/', { ...link });
  const detail = page('go', '/item', { ...heading, ref: 'item' });
  const step = { type: 'click', actionId: 'step', effect: false, target: { ref: link.ref } };
  const route = [
    { command: { commandId: 'open', status: 'confirmed', envelope: { kind: 'observe', payload: {} }, reply: entry } },
    { command: { commandId: 'go', status: 'confirmed', envelope: { kind: 'batch', payload: { browse: true, actions: [step] } }, reply: detail },
      receipt: { actionId: 'step', kind: 'click', status: 'confirmed', effect: false, pageId: 'tab', pageVersion: entry.pageVersion,
        resourceId: entry.url, origin, after: { pageId: 'tab', pageVersion: detail.pageVersion, url: detail.url } } }
  ];
  const read = { envelope: { payload: {} }, reply: { ...structuredClone(detail), commandId: 'inspect',
    readProof: { origin, outcome: 'verified', pageId: 'tab', pageVersion: detail.pageVersion } } };
  return { route, read, entry, detail, step, receipt: route[1].receipt };
}

test('route extraction fails closed on partial scenes, ambiguous controls, stale receipts or an unverified destination', () => {
  for (const corrupt of [
    t => { t.entry.result.observation.warning = 'PARTIAL_DOM'; },
    t => { t.entry.result.observation.omitted = { after: 1 }; },
    t => { t.entry.result.observation.items.push({ ...link, ref: 'other' }); },
    t => { t.entry.result.observation.items[0].pointer = 'covered'; },
    t => { t.entry.url += '?secret=abc'; t.receipt.resourceId = t.entry.url; },
    t => { t.step.effect = true; },
    t => { t.step.target.selector = 'a'; },
    t => { t.receipt.after.url += '/changed'; },
    t => { t.receipt.pageVersion = 'old'; },
    t => { t.detail.result.newTabs = [{}]; },
    t => { t.detail.result.omittedTabs = 1; },
    t => { t.detail.result.readiness = { state: 'blocked' }; },
    t => { t.detail.pageId = 'popup'; },
    t => { t.read.reply.readProof.origin = 'https://other.example.org'; },
    t => { t.read.reply.readProof.pageVersion = 'other'; },
    t => { t.read.reply.result.observation.items[0].ref = 'wrong'; }
  ]) {
    const t = trace();
    corrupt(t);
    assert.throws(() => siteSkillRoute(t.route, t.read, heading, heading.name), { code: 'INVALID_SITE_ROUTE' });
  }
});

test('route diagnostics distinguish readiness from source, arrival and read drift without exposing page data', () => {
  for (const [reason, mutate] of [
    ['not-ready', t => { t.detail.result.readiness = { state: 'unknown', reason: 'private-value' }; }],
    ['source-version-changed', t => { t.receipt.pageVersion = 'private-value'; }],
    ['destination-version-changed', t => { t.receipt.after.pageVersion = 'private-value'; }],
    ['heading-version-changed', t => { t.read.reply.readProof.pageVersion = 'private-value'; }],
    ['heading-mismatch', t => { t.read.reply.result.observation.items[0].ref = 'private-value'; }]
  ]) {
    const sample = trace();
    mutate(sample);
    assert.throws(() => siteSkillRoute(sample.route, sample.read, heading, heading.name), {
      code: 'INVALID_SITE_ROUTE', message: 'Route evidence rejected at step 2: ' + reason + '.'
    });
  }
});

test('a private arrival links only the exact independent result on this page and version', () => {
  const { route, read, detail: reply, step } = trace();
  const steps = siteSkillRoute(route, read, heading, heading.name);
  reply.result.observation.items[0].tag = 'h1';
  const rule = { status: 'active', scope: 'private', ruleId: 'museum', recipe: { steps } };
  const goal = { id: rule.ruleId, origin, mode: 'change', checks: [{ selector: 'h1', text: heading.name }] };
  const payload = { browse: true, actions: [step], outcome: goal };
  reply.result.outcome = { id: rule.ruleId, verified: true, mode: 'change', samples: 3, resultMatchedBefore: false,
    pageId: reply.pageId, pageVersion: reply.pageVersion, url: reply.url, checks: [{ matched: true, text: heading.name }] };
  const bind = arg => matchingSiteSkillHints([arg.rule], arg.reply.result.observation.items, origin, new URL(arg.reply.url), arg)[0];
  const good = { rule, payload, reply };
  assert.equal(bind(good).matchedOutcomeId, rule.ruleId);
  assert.equal(bind(good).verified, false);
  const compact = structuredClone(good);
  compact.original = structuredClone(reply);
  delete compact.reply.result.observation.items[0].tag;
  assert.equal(bind(compact).matchedOutcomeId, rule.ruleId);
  compact.original.result.observation.items[0].tag = 'h2';
  assert.equal(bind(compact).matchedOutcomeId, undefined);
  for (const change of [
    t => { t.rule.scope = 'public'; },
    t => { t.rule.status = 'candidate'; },
    t => { t.payload.actions[0].effect = true; },
    t => { t.payload.actions[0].clickCount = 2; },
    t => { t.payload.outcome.id = 'other'; },
    t => { t.payload.outcome.scope = 'main'; },
    t => { t.payload.outcome.mode = 'state'; },
    t => { t.payload.outcome.checks[0].selector = 'div'; },
    t => { t.payload.outcome.checks[0].text = 'Other'; },
    t => { t.reply.result.newTabs = [{}]; },
    t => { t.reply.result.readiness = { state: 'blocked' }; },
    t => { t.reply.result.observation.items.push({ ...heading, ref: 'duplicate' }); },
    t => { t.reply.result.observation.items[0].private = true; },
    t => { t.reply.result.observation.items[0].tag = 'h2'; },
    t => { t.original = structuredClone(t.reply); t.original.result.observation.items[0].ref = 'unrelated'; },
    t => { t.reply.result.outcome.id = 'other'; },
    t => { t.reply.result.outcome.resultMatchedBefore = true; },
    t => { t.reply.result.outcome.verified = false; },
    t => { t.reply.result.outcome.samples = 2; },
    t => { t.reply.result.outcome.pageId = 'popup'; },
    t => { t.reply.result.outcome.pageVersion = 'old'; },
    t => { t.reply.result.outcome.url += '/other'; },
    t => { t.reply.result.outcome.checks[0].text = 'Other'; }
  ]) {
    const arg = structuredClone(good);
    change(arg);
    assert.equal(bind(arg)?.matchedOutcomeId, undefined, String(change));
  }
});

test('route recipes cannot borrow ordinary or public evidence, stale hints or cross-Profile results; revisions roll back', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eric-route-store-'));
  t.after(() => removeTestTree(root));
  const store = createAgentSiteSkills(path.join(root, 'rules.json'));
  const fixture = trace();
  const steps = siteSkillRoute(fixture.route, fixture.read, heading, heading.name);
  const recipe = { operation: 'read-text', locator: { role: 'heading', nameHash: steps[1].nameHash } };
  const site = new URL(origin).hostname;
  const profileId = 'owner';
  const proof = (n, route = steps) => ({ scope: 'private', site, profileId, taskId: 't' + n, receiptId: 'r' + n,
    outcome: 'verified', recipe: { ...recipe, steps: route } });
  const draft = await store.learn(proof(1));
  assert.equal((await store.learn({ ...proof(2), recipe }, { verifyOnly: true })).learned, false);
  assert.deepEqual(await store.list({ site, profileId }), []);
  await assert.rejects(store.replay({ ruleId: draft.rule.ruleId, evidence: { ...proof(2), recipe } }),
    { code: 'SITE_SKILL_EVIDENCE_MISMATCH' });
  await assert.rejects(store.propose({ site, scope: 'public', recipe: proof(1).recipe, evidence: { ...proof(2), scope: 'public' } }),
    { code: 'SITE_SKILL_EVIDENCE_MISMATCH' });
  const first = (await store.learn(proof(2))).rule;
  assert.equal(first.status, 'active');
  assert.deepEqual(await store.list({ site, profileId: 'other' }), []);
  const fresh = { ...link, ref: 'fresh' };
  const hint = (items = [fresh], url = origin) => matchingSiteSkillHints([first], items, origin, new URL(url));
  assert.equal(hint()[0].currentTarget.ref, 'fresh');
  for (const items of [[], [{ ...fresh, pointer: 'covered' }], [{ ...fresh, disabled: true }], [fresh, link]]) {
    assert.deepEqual(hint(items), []);
  }
  for (const url of [origin + '?q=1', origin + '#other', origin + '/different', origin + ':8042']) assert.deepEqual(hint(undefined, url), []);
  const revision = [{ pageHash: steps[0].pageHash, nameHash: hashSiteSkillName('Visit') }, steps[1]];
  assert.equal((await store.learn(proof(3, revision))).rule.status, 'candidate');
  const second = (await store.learn(proof(4, revision))).rule;
  assert.equal(second.version, 2);
  assert.equal(second.status, 'active');
  assert.equal((await store.learn({ ...proof(5, revision), outcome: 'failed' })).restored.ruleId, first.ruleId);
  await store.rollback({ scope: 'private', ruleId: first.ruleId, profileId });
  assert.deepEqual(await store.list({ site, profileId }), []);
});

test('real local Chrome: private route hints advise on links and point to independent arrival proof, never authorize or teach', { timeout: 140000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eric-site-route-'));
  let changed = false;
  const pages = {
    '/': '<h1>City museum</h1><a href="/wrong">Visitor centre</a><a href="/catalog">Exhibitions</a>',
    '/catalog': '<h1>Current exhibitions</h1><a href="/wrong">History</a><a href="/item">Astronomy</a>',
    '/item': '<h1>Moon gallery</h1>'
  };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
    // Force commit with a real body but no links. A click receipt for this
    // shell cannot be stitched to the version supplying the next click.
    if (req.url === '/catalog') {
      res.write('<!doctype html><main>');
      setTimeout(() => res.end(pages['/catalog'] + '</main>'), 180);
      return;
    }
    res.end('<!doctype html><main>' + (changed && req.url === '/item' ? '<h1>Moved</h1>' : pages[req.url] || 'Not found') + '</main>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    server.close();
    await removeTestTree(root);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://catalog.localhost:' + server.address().port;
  manager = await startManager({ dataDir: root, port: 0, scope: 'project' });
  const call = async (args, input) => {
    const { stdout } = await run(process.execPath, [cli, ...args, '--state-dir', root, '--port', String(manager.address.port),
      ...(input ? ['--input', JSON.stringify(input)] : []), '--json'], { windowsHide: true, timeout: 35000 });
    return JSON.parse(stdout);
  };
  await call(['profiles', 'create', 'Local route']);
  const walk = async (mode) => {
    const guided = mode === 'guided' || mode === 'combined' || mode === 'decoy';
    const arrival = mode === 'baseline' || mode === 'combined' || mode === 'decoy';
    const start = performance.now();
    let scene = await call(['ops', 'open', url]);
    const id = scene.id;
    let commands = 1;
    const command = async (commandId, kind, payload) => {
      commands++;
      return call(['ops', 'command', id], { kind, commandId, payload });
    };
    const request = { operationId: id, routeCommandIds: ['open-page', 'to-catalog', 'to-item'], commandId: 'inspect' };
    try {
      for (const [i, name] of ['Exhibitions', 'Astronomy'].entries()) {
        let target, ruleId;
        if (guided) {
          const hint = scene.siteSkills?.find(h => h.match === 'route');
          assert.ok(hint, JSON.stringify(scene));
          assert.equal(hint.step, i + 1);
          assert.equal(hint.steps, 3);
          assert.equal(hint.operation, 'inspect-link');
          assert.equal(hint.requiresVerification, true);
          assert.equal(hint.verified, false);
          assert.equal(hint.verifyOnArrival, i === 1 ? 'browse.outcome' : undefined);
          ruleId = hint.ruleId;
          assert.equal(hint.currentTarget.name, name);
          assert.ok(scene.result.observation.items.some(x => x.ref === hint.currentTarget.ref && x.name === name));
          target = { ref: hint.currentTarget.ref };
        } else {
          if (mode !== 'changed') assert.equal(scene.siteSkills, undefined);
          // Compare a conventional explicit semantic lookup per hop with
          // hint reuse. A caller who knows this site can skip these probes.
          const found = await command('find-' + i, 'find', { role: 'link', query: name, exact: true });
          assert.equal(found.result.items.length, 1);
          target = { role: 'link', name: found.result.items[0].name };
        }
        const outcome = arrival && i === 1 && { id: ruleId || 'unguided', origin: url, mode: 'change',
          checks: [{ selector: 'h1', text: heading.name }] };
        scene = await command(request.routeCommandIds[i + 1], 'browse', { actions: [{ type: 'click', target }], ...(outcome && { outcome }) });
        assert.equal(scene.status, 'confirmed', JSON.stringify(scene.result));
        if (i === 0) assert.ok(scene.result.observation.items.some(item => item.name === 'Astronomy'),
          'The arrival scene must contain the parsed next link before a later find can look it up');
      }
      if (guided) {
        const hint = scene.siteSkills.find(h => h.match === 'route');
        assert.equal(hint.step, 3);
        assert.equal(hint.operation, 'read-text');
        assert.equal(hint.currentTarget.name, heading.name);
        assert.equal(hint.verified, false);
        assert.equal(hint.matchedOutcomeId, mode === 'combined' ? hint.ruleId : undefined, JSON.stringify(scene));
      }
      if (arrival) {
        const elapsed = Math.round(performance.now() - start);
        const proof = scene.result.outcome;
        assert.equal(proof.verified, true);
        assert.equal(proof.resultMatchedBefore, false);
        assert.equal(proof.samples, 3);
        assert.equal(proof.checks[0].text, heading.name);
        assert.equal(proof.url, url + '/item');
        assert.equal(proof.pageVersion, scene.pageVersion);
        const stored = await call(['ops', 'get', id, '--command', 'to-item', '--detail', 'full']);
        assert.deepEqual(stored.command.reply.result.outcome, proof);
        assert.equal(stored.command.reply.readProof, undefined);
        if (mode === 'decoy') {
          const ref = scene.siteSkills.find(h => h.match === 'route').currentTarget.ref;
          assert.equal(stored.command.reply.result.observation.items.find(item => item.ref === ref).tag, 'h2');
        }
        await assert.rejects(call(['sites', 'learn'], { operationId: id, commandId: 'to-item' }),
          error => /SITE_SKILL_READ_RECEIPT_REQUIRED/.test(error.stdout + error.stderr));
        return { commands, elapsed };
      }
      const read = await command('inspect', 'batch', { actions: [{ type: 'read', target: heading }] });
      const elapsed = Math.round(performance.now() - start);
      if (mode === 'changed') assert.equal(read.reason, 'TARGET_NOT_FOUND');
      else assert.equal(read.result.actions[0].text, heading.name);
      if (mode === 'cold') {
        for (const routeCommandIds of [['open-page', 'to-item'], ['open-page', 'to-item', 'to-catalog'], ['open-page', 'to-catalog', 'forged']]) {
          await assert.rejects(call(['sites', 'learn'], { ...request, routeCommandIds }), error => /INVALID_SITE_ROUTE/.test(error.stdout + error.stderr));
        }
      }
      const { rule } = await call(['sites', 'learn'], request);
      if (mode === 'cold') assert.equal((await call(['sites', 'learn'], request)).rule.status, 'candidate');
      return { commands, rule, elapsed };
    } finally { await call(['ops', 'stop', id]); }
  };
  const baseline = await walk('baseline');
  const draft = await walk('cold');
  assert.equal(draft.rule.status, 'candidate');
  assert.equal((await walk('independent')).rule.status, 'active');
  const warm = await walk('guided');
  assert.equal(warm.rule.ruleId, draft.rule.ruleId);
  assert.equal(warm.commands, 4);
  const combined = await walk('combined');
  assert.deepEqual([draft.commands, baseline.commands, combined.commands], [6, 5, 3]);
  t.diagnostic('Browser commands with identical predeclared arrival check (explicit lookup vs route hints): ' +
    baseline.commands + ' → ' + combined.commands + '; open through verified result: ' + baseline.elapsed + ' → ' + combined.elapsed + ' ms');
  t.diagnostic('Browser commands (explicit link lookup vs route hints): ' + draft.commands + ' → ' + warm.commands +
    '; wall time open through final read: ' + draft.elapsed + ' → ' + warm.elapsed + ' ms');
  // Compact headings look identical, but a verified h1 with a different
  // accessible name must not be attributed to this matching h2.
  pages['/item'] = '<h1 aria-label="Other">Moon gallery</h1><h2>Moon gallery</h2>';
  await walk('decoy');
  changed = true;
  assert.equal((await walk('changed')).rule.status, 'invalidated');
  assert.doesNotMatch(await readFile(path.join(root, 'agent-site-skills.json'), 'utf8'),
    /Exhibitions|Astronomy|Moon gallery|\/catalog|\/item|http:|\bref\b|open-page|to-item/u);
});
