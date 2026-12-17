import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentSiteSkills, hashSiteSkillName, matchingSiteSkillHints } from '../src/lib/agent-site-skills.mjs';
import { JsonStore } from '../src/lib/json-store.mjs';
import { removeTestTree } from './test-fs.mjs';

const site = 'example.com';
const firstProfile = 'profile_one';
const secondProfile = 'profile_two';
const firstRecipe = { operation: 'read-text', locator: { role: 'heading', nameHash: hashSiteSkillName('Changes') } };

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-site-skills-'));
  t.after(() => removeTestTree(root));
  const filePath = path.join(root, 'site-skills.json');
  return { root, filePath, skills: createAgentSiteSkills(filePath) };
}

function receipt(sequence, profileId = firstProfile, edits = {}) {
  return {
    taskId: `operation_${sequence}`, profileId, receiptId: `command_${sequence}`,
    site, scope: 'public', outcome: 'verified', recipe: firstRecipe, ...edits
  };
}

async function addVerified(skills, recipe, origin, replay) {
  const proposed = await skills.propose({ site, scope: origin.scope, recipe, evidence: origin });
  await skills.replay({ ruleId: proposed.ruleId, evidence: replay });
  return skills.promote({ ruleId: proposed.ruleId, profileId: origin.profileId });
}

test('lesson caches share one projection; callers cannot mutate a stored rule or query another Profile', async t => {
  const { skills, filePath } = await fixture(t);
  for (const n of [1, 2]) await skills.learn(receipt(n, firstProfile, { scope: 'private' }));
  const restarted = createAgentSiteSkills(filePath);
  const projected = t.mock.method(JsonStore.prototype, 'project');
  t.mock.method(JsonStore.prototype, 'read', () => assert.fail('full sidecar read'));
  await restarted.load();
  assert.equal(projected.mock.callCount(), 1);
  const options = { site, profileId: firstProfile };
  const [rule] = await restarted.list(options);
  rule.recipe.locator.role = 'link';
  assert.deepEqual((await restarted.list(options))[0].recipe, firstRecipe);
  assert.deepEqual(await restarted.list({site, profileId: secondProfile}), []);
  await restarted.flush();
});

test('private learning requires independent evidence, invalidates failed reads and never publishes', async t => {
  const { skills } = await fixture(t);
  const proof = (id, edits) => receipt(id, firstProfile, { scope: 'private', ...edits });
  await assert.rejects(skills.learn(receipt(1)), { code: 'PRIVATE_SITE_SKILL_REQUIRED' });
  const first = await skills.learn(proof(1));
  assert.equal(first.rule.status, 'candidate');
  assert.equal((await skills.learn(proof(1))).rule.status, 'candidate');
  assert.equal((await skills.learn(proof(2))).rule.status, 'active');
  assert.deepEqual(await skills.list({ profileId: secondProfile, site }), []);
  assert.equal((await skills.learn(proof(3, { outcome: 'failed' }))).rule.status, 'invalidated');
  assert.deepEqual(await skills.list({ profileId: firstProfile, site }), []);
});

test('fresh private reads only activate explicitly learned candidates, never manual rules, unrelated tasks or rolled back lessons', async t => {
  const { skills, filePath } = await fixture(t);
  const proof = (n, edits) => receipt(n, firstProfile, { scope: 'private', ...edits });
  const verify = evidence => skills.learn(evidence, { verifyOnly: true });
  assert.equal((await verify(proof(1))).learned, false);
  assert.deepEqual(await skills.list({ site, profileId: firstProfile, includeCandidates: true }), []);
  const candidate = (await skills.learn(proof(1))).rule;
  const saved = await readFile(filePath, 'utf8');
  for (const edits of [{ taskId: 'operation_1' }, { site: 'sub.example.com' }, { profileId: secondProfile }, { outcome: 'failed' }]) {
    assert.equal((await verify(proof(2, edits))).learned, false);
  }
  assert.equal(await readFile(filePath, 'utf8'), saved);
  assert.equal((await verify(proof(2))).rule.status, 'active');
  assert.equal((await verify(proof(3))).learned, false);
  await skills.rollback({ ruleId: candidate.ruleId, profileId: firstProfile });
  assert.equal((await verify(proof(4))).learned, false);
  await skills.propose({ site, scope: 'private', recipe: firstRecipe, evidence: proof(5) });
  assert.equal((await verify(proof(6))).learned, false);
  assert.deepEqual(await skills.list({ site, profileId: firstProfile }), []);
  await assert.rejects(verify(proof(7, { site: 'catalog.localhost' })), { code: 'INVALID_SITE_SKILL' });
});

test('hints rebind to a unique current semantic match, deduplicate and skip hidden or disabled controls', () => {
  const rule = { recipe: firstRecipe, status: 'active' };
  const target = { role: 'heading', name: 'Changes', ref: 'r9' };
  const hints = matchingSiteSkillHints([rule, rule], [target]);
  assert.deepEqual(hints, [{ ...rule, currentTarget: target }]);
  for (const items of [[target, { ...target, ref: 'r8' }], [{ ...target, pointer: 'hidden' }],
    [{ ...target, disabled: true }], [{ ...target, role: 'link' }]]) {
    assert.deepEqual(matchingSiteSkillHints([rule], items), []);
  }
  assert.deepEqual(matchingSiteSkillHints([{ ...rule, status: 'candidate' }], [target]), []);
});

test('public rules require same-recipe receipts from a different task and Profile, then survive Manager restart', async (t) => {
  const { filePath, skills } = await fixture(t);
  const candidate = await skills.propose({ site: 'Example.COM.', scope: 'public', recipe: firstRecipe, evidence: receipt(1) });
  assert.equal(candidate.status, 'candidate');
  assert.equal(candidate.version, 1);
  assert.deepEqual(await skills.list({ site, profileId: secondProfile }), []);
  assert.deepEqual(await skills.list({ site, profileId: secondProfile, includeCandidates: true }), [candidate]);
  await assert.rejects(
    skills.promote({ ruleId: candidate.ruleId, profileId: firstProfile }),
    { code: 'SITE_SKILL_REPLAY_REQUIRED' }
  );
  await assert.rejects(
    skills.replay({ ruleId: candidate.ruleId, evidence: receipt(2) }),
    { code: 'SITE_SKILL_REPLAY_NOT_INDEPENDENT' }
  );
  await assert.rejects(
    skills.replay({ ruleId: candidate.ruleId, evidence: receipt(1, secondProfile, { receiptId: 'different_command' }) }),
    { code: 'SITE_SKILL_REPLAY_NOT_INDEPENDENT' }
  );
  await assert.rejects(
    skills.replay({ ruleId: candidate.ruleId, evidence: receipt(2, secondProfile, { site: 'www.example.com' }) }),
    { code: 'SITE_SKILL_EVIDENCE_MISMATCH' }
  );
  await assert.rejects(
    skills.replay({ ruleId: candidate.ruleId, evidence: receipt(2, secondProfile, {
      recipe: { ...firstRecipe, locator: { ...firstRecipe.locator, nameHash: hashSiteSkillName('Another heading') } }
    }) }),
    { code: 'SITE_SKILL_EVIDENCE_MISMATCH' }
  );
  const replayed = await skills.replay({ ruleId: candidate.ruleId, evidence: receipt(2, secondProfile) });
  assert.equal(replayed.rule.status, 'candidate', 'a replay does not itself publish the candidate');
  assert.ok(replayed.rule.verifiedAt);
  const restarted = createAgentSiteSkills(filePath);
  const active = await restarted.promote({ ruleId: candidate.ruleId, profileId: firstProfile });
  assert.equal(active.status, 'active');
  assert.deepEqual(await restarted.list({ site, profileId: secondProfile }), [active]);
  assert.deepEqual(await restarted.list({ site: 'www.example.com', profileId: secondProfile }), []);
  assert.equal(Object.hasOwn(active, 'origin'), false, 'a shared suggestion never exposes account or task provenance');
  const saved = JSON.parse(await readFile(filePath, 'utf8')).rules[0];
  assert.equal(saved.origin.receiptId, 'command_1');
  assert.equal(saved.replay.profileId, secondProfile);
});

test('private rules are reused in a new task of the same Profile and are not visible to another Profile', async (t) => {
  const { skills } = await fixture(t);
  const owner = (n) => receipt(n, firstProfile, { scope: 'private' });
  const candidate = await skills.propose({ site, scope: 'private', recipe: firstRecipe, evidence: owner(1) });
  await assert.rejects(
    skills.propose({ site, scope: 'public', recipe: firstRecipe, evidence: owner(1) }),
    { code: 'SITE_SKILL_EVIDENCE_MISMATCH' }
  );
  await assert.rejects(
    skills.replay({ ruleId: candidate.ruleId, evidence: receipt(2, secondProfile, { scope: 'private' }) }),
    { code: 'SITE_SKILL_NOT_FOUND' }
  );
  await skills.replay({ ruleId: candidate.ruleId, evidence: owner(2) });
  await assert.rejects(
    skills.promote({ ruleId: candidate.ruleId, profileId: secondProfile }),
    { code: 'SITE_SKILL_NOT_FOUND' }
  );
  const active = await skills.promote({ ruleId: candidate.ruleId, profileId: firstProfile });
  assert.deepEqual(await skills.list({ site, profileId: firstProfile }), [active]);
  assert.deepEqual(await skills.list({ site, profileId: secondProfile, includeCandidates: true }), []);
  await assert.rejects(
    skills.rollback({ ruleId: candidate.ruleId, profileId: secondProfile }),
    { code: 'SITE_SKILL_NOT_FOUND' }
  );
});

test('a revision can inherit a verified rule lineage without disclosing the original label', async (t) => {
  const { skills } = await fixture(t);
  const active = await addVerified(skills, firstRecipe, receipt(1), receipt(2, secondProfile));
  const recipe = { operation: 'read-text', locator: { role: 'heading', nameHash: hashSiteSkillName('Updated title') } };
  const candidate = await skills.propose({ site, scope: 'public', recipe, evidence: receipt(3, firstProfile, { recipe }), replacesRuleId: active.ruleId });
  assert.equal(candidate.version, 2);
  await skills.replay({ ruleId: candidate.ruleId, evidence: receipt(4, secondProfile, { recipe }) });
  await assert.rejects(skills.promote({ ruleId: candidate.ruleId, profileId: firstProfile, scope: 'private' }), { code: 'SITE_SKILL_SCOPE_DENIED' });
  const next = await skills.promote({ ruleId: candidate.ruleId, profileId: firstProfile, scope: 'public' });
  assert.equal(next.status, 'active');
  const reverted = await skills.rollback({ ruleId: next.ruleId, profileId: firstProfile, scope: 'public' });
  assert.equal(reverted.restored.ruleId, active.ruleId);
  assert.equal(reverted.restored.version, 1);
  assert.ok(!JSON.stringify(reverted).includes('Updated title'));
});

test('failed reuse withdraws only its version and restores the previous verified version', async (t) => {
  const { filePath, skills } = await fixture(t);
  const key = hashSiteSkillName('release-summary-read');
  const v1 = { ...firstRecipe, key };
  const v2 = { ...v1, locator: { ...v1.locator, nameHash: hashSiteSkillName('Release notes') } };
  const active1 = await addVerified(skills, v1, receipt(1, firstProfile, { recipe: v1 }), receipt(2, secondProfile, { recipe: v1 }));
  const active2 = await addVerified(skills, v2, receipt(3, firstProfile, { recipe: v2 }), receipt(4, secondProfile, { recipe: v2 }));
  assert.equal(active2.version, 2);
  assert.deepEqual(await skills.list({ site, profileId: firstProfile }), [active2]);
  const failure = await skills.replay({
    ruleId: active2.ruleId, evidence: receipt(5, firstProfile, { recipe: v2, outcome: 'failed' })
  });
  assert.equal(failure.rule.status, 'invalidated');
  assert.deepEqual(failure.restored, active1);
  const restarted = createAgentSiteSkills(filePath);
  assert.deepEqual(await restarted.list({ site, profileId: secondProfile }), [active1]);
  await assert.rejects(restarted.promote({ ruleId: active2.ruleId, profileId: firstProfile }), { code: 'SITE_SKILL_STATE_CONFLICT' });
  const manual = await restarted.rollback({ ruleId: active1.ruleId, profileId: secondProfile });
  assert.equal(manual.rule.status, 'rolled-back');
  assert.equal(manual.restored, null);
  assert.deepEqual(await restarted.list({ site, profileId: firstProfile }), []);
});

test('raw data, unapproved operations, mismatched receipts and local public sites are not persisted', async (t) => {
  const { filePath, skills } = await fixture(t);
  const supplied = { site, scope: 'public', recipe: firstRecipe, evidence: receipt(1) };
  await assert.rejects(skills.propose({ ...supplied, recipe: { ...firstRecipe, instructions: 'secret-auth-value' } }), { code: 'INVALID_SITE_SKILL' });
  await assert.rejects(skills.propose({ ...supplied, evidence: receipt(1, firstProfile, { rawPage: 'secret-content' }) }), { code: 'INVALID_SITE_SKILL' });
  await assert.rejects(skills.propose({ ...supplied, recipe: { ...firstRecipe, operation: 'click' } }), { code: 'INVALID_SITE_SKILL' });
  await assert.rejects(skills.propose({ ...supplied, site: 'https://example.com/?token=secret' }), { code: 'INVALID_SITE_SKILL' });
  await assert.rejects(skills.propose({ ...supplied, site: 'dev.local' }), { code: 'INVALID_SITE_SKILL' });
  await assert.rejects(skills.propose({ ...supplied, site: '127.0.0.1' }), { code: 'INVALID_SITE_SKILL' });
  await assert.rejects(skills.propose({ ...supplied, evidence: receipt(1, firstProfile, { outcome: 'failed' }) }), { code: 'INVALID_SITE_SKILL' });
  await skills.propose(supplied);
  const durable = await readFile(filePath, 'utf8');
  assert.doesNotMatch(durable, /secret|\bChanges\b|instructions|rawPage/iu);
  assert.match(durable, new RegExp(firstRecipe.locator.nameHash, 'u'));
  assert.equal(hashSiteSkillName('   Ｃhanges  '), firstRecipe.locator.nameHash);
});

test('concurrent local proposals serialize, deduplicate and do not leave staging files', async (t) => {
  const { root, filePath, skills } = await fixture(t);
  const jobs = Array.from({ length: 8 }, (_, index) => {
    const recipe = { ...firstRecipe, locator: { role: 'heading', nameHash: hashSiteSkillName(`heading-${index}`) } };
    const request = { site, scope: 'public', recipe, evidence: receipt(index, firstProfile, { recipe }) };
    return Promise.all([skills.propose(request), skills.propose(request)]);
  });
  const pairs = await Promise.all(jobs);
  for (const [first, duplicate] of pairs) assert.equal(first.ruleId, duplicate.ruleId);
  assert.equal(JSON.parse(await readFile(filePath, 'utf8')).rules.length, 8);
  assert.deepEqual(await readdir(root), ['site-skills.json']);
});
