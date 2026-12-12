import { createHash, randomUUID } from 'node:crypto';
import { JsonStore } from './json-store.mjs';

const scopes = new Set(['public', 'private']);
const outcomes = new Set(['verified', 'failed']);
const operations = new Set(['read-text', 'read-count', 'read-table']);
const roles = new Set([
  'article', 'button', 'cell', 'columnheader', 'heading', 'link', 'list', 'listitem',
  'main', 'navigation', 'region', 'row', 'rowheader', 'status', 'table', 'tab', 'tabpanel'
]);
const technicalId = /^[a-zA-Z0-9_-]{1,96}$/u;
const sha256 = /^[a-f0-9]{64}$/u;

function fail(message, code = 'INVALID_SITE_SKILL', statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function shape(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !keys.includes(key))) {
    fail('Site Skills accept only structured rule and evidence fields.');
  }
}

function id(value) {
  if (typeof value !== 'string' || !technicalId.test(value)) fail('Invalid Site Skill identifier.');
  return value;
}

function digest(value) {
  if (typeof value !== 'string' || !sha256.test(value)) fail('Invalid Site Skill fingerprint.');
  return value;
}

function siteName(value, scope) {
  if (typeof value !== 'string' || value.length > 253) fail('A Site Skill requires an exact hostname.');
  const site = value.toLowerCase().replace(/\.$/u, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/u.test(site) ||
      site.endsWith('-')) {
    fail('A Site Skill requires an exact hostname (no URL, credentials, port, or wildcard).');
  }
  if (scope === 'public' && /\.(?:localhost|local|localdomain|internal|lan|home|test|invalid|onion)$/u.test(site)) {
    fail('Local or private hostnames cannot be shared as public Site Skills.');
  }
  return site;
}

export function hashSiteSkillName(name) {
  if (typeof name !== 'string') fail('A Site Skill accessible name must be text.');
  return createHash('sha256').update(name.normalize('NFKC').trim().replace(/\s+/gu, ' ')).digest('hex');
}

function normalizedRecipe(input) {
  shape(input, ['operation', 'locator', 'key']);
  shape(input.locator, ['role', 'nameHash']);
  if (!operations.has(input.operation) || !roles.has(input.locator.role)) {
    fail('Site Skills only support approved read operations and semantic locator roles.');
  }
  return {
    operation: input.operation,
    locator: { role: input.locator.role, nameHash: digest(input.locator.nameHash) },
    ...(input.key === undefined ? {} : { key: digest(input.key) })
  };
}

function normalizedEvidence(input, site, scope, recipe) {
  shape(input, ['taskId', 'profileId', 'receiptId', 'site', 'scope', 'outcome', 'recipe']);
  const read = normalizedRecipe(input.recipe);
  if (!outcomes.has(input.outcome) || input.scope !== scope || siteName(input.site, scope) !== site ||
      read.operation !== recipe.operation || read.locator.role !== recipe.locator.role ||
      read.locator.nameHash !== recipe.locator.nameHash) {
    fail('The receipt does not verify the same site, scope, and read recipe.', 'SITE_SKILL_EVIDENCE_MISMATCH');
  }
  return {
    taskId: id(input.taskId), profileId: id(input.profileId), receiptId: id(input.receiptId),
    outcome: input.outcome, recordedAt: new Date().toISOString()
  };
}

function slot(rule) {
  return rule.recipe.key || `${rule.recipe.operation}:${rule.recipe.locator.role}:${rule.recipe.locator.nameHash}`;
}

function sameSeries(a, b) {
  return a.site === b.site && a.scope === b.scope && a.owner === b.owner && slot(a) === slot(b);
}

function visible(rule, profileId) {
  return rule.scope === 'public' || (rule.scope === 'private' && rule.owner === profileId);
}

function view(rule) {
  return {
    ruleId: rule.ruleId, version: rule.version, site: rule.site, scope: rule.scope,
    recipe: normalizedRecipe(rule.recipe), status: rule.status,
    createdAt: rule.origin.recordedAt, verifiedAt: rule.replay?.recordedAt ?? null
  };
}

function rulesOf(state) {
  if (state?.schemaVersion !== 1 || !Array.isArray(state.rules)) {
    fail('Site Skill sidecar format is unsupported.', 'SITE_SKILL_INVALID_STORE', 500);
  }
  return state.rules;
}

function findRule(rules, ruleId, profileId) {
  const rule = rules.find((item) => item.ruleId === ruleId && visible(item, profileId));
  if (!rule) fail('Site Skill not found.', 'SITE_SKILL_NOT_FOUND', 404);
  return rule;
}

function requireStatus(rule, ...statuses) {
  if (!statuses.includes(rule.status)) {
    fail('Site Skill is not in the required state.', 'SITE_SKILL_STATE_CONFLICT', 409);
  }
}

function restorePrevious(rules, rule) {
  const previous = rules.filter((item) => sameSeries(item, rule) &&
    item.status === 'superseded' && item.version < rule.version)
    .sort((a, b) => b.version - a.version)[0];
  if (!previous) return null;
  previous.status = 'active';
  return view(previous);
}

// The Manager authenticates task/profile lineage and constructs each receipt from an
// actual bounded read. This store validates the receipt binding, not the browser itself.
export function createAgentSiteSkills(filePath) {
  const store = new JsonStore(filePath, { schemaVersion: 1, rules: [] });
  return {
    async list({ site, profileId, includeCandidates = false }) {
      const exact = siteName(site);
      id(profileId);
      return rulesOf(await store.read()).filter((rule) => rule.site === exact && visible(rule, profileId) &&
        (rule.status === 'active' || (includeCandidates && rule.status === 'candidate'))).map(view);
    },

    // A desktop Agent can submit just the Manager-issued read receipt. Match
    // only this Profile's private evidence, never a public rule or raw text.
    async learn(evidence) {
      if (evidence?.scope !== 'private') fail('Automatic learning requires a private read.', 'PRIVATE_SITE_SKILL_REQUIRED', 403);
      const { site, profileId, recipe } = evidence;
      const read = normalizedRecipe(recipe);
      const proof = normalizedEvidence(evidence, siteName(site, 'private'), 'private', read);
      const matches = rulesOf(await store.read()).filter(rule => rule.owner === profileId && rule.scope === 'private' &&
        rule.site === site && ['active', 'candidate'].includes(rule.status) && rule.recipe.operation === read.operation &&
        rule.recipe.locator.role === read.locator.role && rule.recipe.locator.nameHash === read.locator.nameHash);
      if (matches.length > 1) fail('Select the intended revision by rule ID.', 'SITE_SKILL_STATE_CONFLICT', 409);
      const current = matches[0];
      if (!current) {
        if (proof.outcome !== 'verified') return { learned: false, reason: 'NO_MATCHING_RULE' };
        return { rule: await this.propose({ site, scope: 'private', recipe, evidence }) };
      }
      if (current.origin.taskId === proof.taskId || current.status === 'active' && proof.outcome === 'verified') {
        return { rule: view(current), learned: false };
      }
      const result = await this.replay({ ruleId: current.ruleId, evidence });
      if (result.rule.status === 'candidate' && proof.outcome === 'verified') {
        result.rule = await this.promote({ ruleId: current.ruleId, profileId, scope: 'private' });
      }
      return result;
    },

    async propose({ site, scope, recipe, evidence, replacesRuleId }) {
      if (!scopes.has(scope)) fail('Invalid Site Skill scope.');
      const exact = siteName(site, scope);
      const read = normalizedRecipe(recipe);
      const origin = normalizedEvidence(evidence, exact, scope, read);
      if (origin.outcome !== 'verified') fail('A Site Skill proposal requires a verified read receipt.');

      let result;
      await store.update((state) => {
        const rules = rulesOf(state);
        if (replacesRuleId !== undefined) {
          const current = findRule(rules, id(replacesRuleId), origin.profileId);
          requireStatus(current, 'active');
          if (current.site !== exact || current.scope !== scope) fail('A revision must belong to the same site and scope.');
          current.recipe.key ||= createHash('sha256').update(`site-skill-lineage:${current.ruleId}`).digest('hex');
          read.key = current.recipe.key;
        }
        const draft = {
          ruleId: 'site_rule_' + randomUUID().replaceAll('-', ''),
          site: exact, scope, owner: scope === 'private' ? origin.profileId : null,
          recipe: read, origin, status: 'candidate'
        };
        const series = rules.filter((item) => sameSeries(item, draft));
        const sameReceipt = series.find((item) => item.origin.receiptId === origin.receiptId);
        if (sameReceipt) {
          if (!['candidate', 'active'].includes(sameReceipt.status)) {
            fail('This Site Skill receipt has already been used.', 'SITE_SKILL_EVIDENCE_REUSED', 409);
          }
          result = view(sameReceipt);
          return;
        }
        const sameRecipe = series.find((item) => ['candidate', 'active'].includes(item.status) &&
          item.recipe.operation === read.operation && item.recipe.locator.role === read.locator.role &&
          item.recipe.locator.nameHash === read.locator.nameHash);
        if (sameRecipe) {
          result = view(sameRecipe);
          return;
        }
        draft.version = 1 + Math.max(0, ...series.map((item) => item.version));
        rules.push(draft);
        result = view(draft);
      });
      return result;
    },

    async replay({ ruleId, evidence }) {
      id(ruleId);
      let result;
      await store.update((state) => {
        const rules = rulesOf(state);
        const rule = findRule(rules, ruleId, id(evidence?.profileId));
        requireStatus(rule, 'candidate', 'active');
        const replay = normalizedEvidence(evidence, rule.site, rule.scope, rule.recipe);
        if (replay.receiptId === rule.origin.receiptId || replay.taskId === rule.origin.taskId ||
            (rule.status === 'candidate' && rule.scope === 'public' && replay.profileId === rule.origin.profileId)) {
          fail('Replay needs another task and, for a public candidate, another Profile.',
            'SITE_SKILL_REPLAY_NOT_INDEPENDENT', 409);
        }
        if (replay.outcome === 'failed') {
          const wasActive = rule.status === 'active';
          rule.status = 'invalidated';
          rule.failure = replay;
          result = { rule: view(rule), restored: wasActive ? restorePrevious(rules, rule) : null };
          return;
        }
        if (rule.status === 'candidate') rule.replay = replay;
        result = { rule: view(rule), restored: null };
      });
      return result;
    },

    async promote({ ruleId, profileId, scope }) {
      id(ruleId);
      id(profileId);
      let result;
      await store.update((state) => {
        const rules = rulesOf(state);
        const rule = findRule(rules, ruleId, profileId);
        if (scope !== undefined && rule.scope !== scope) fail('The operation does not manage this learning scope.', 'SITE_SKILL_SCOPE_DENIED', 403);
        requireStatus(rule, 'candidate');
        if (rule.replay?.outcome !== 'verified') {
          fail('A verified independent replay is required before promoting.', 'SITE_SKILL_REPLAY_REQUIRED', 409);
        }
        const previous = rules.find((item) => sameSeries(item, rule) && item.status === 'active');
        if (previous && previous.version >= rule.version) {
          fail('A newer Site Skill is already active.', 'SITE_SKILL_STATE_CONFLICT', 409);
        }
        if (previous) previous.status = 'superseded';
        rule.status = 'active';
        result = view(rule);
      });
      return result;
    },

    async rollback({ ruleId, profileId, scope }) {
      id(ruleId);
      id(profileId);
      let result;
      await store.update((state) => {
        const rules = rulesOf(state);
        const rule = findRule(rules, ruleId, profileId);
        if (scope !== undefined && rule.scope !== scope) fail('The operation does not manage this learning scope.', 'SITE_SKILL_SCOPE_DENIED', 403);
        requireStatus(rule, 'active');
        rule.status = 'rolled-back';
        result = { rule: view(rule), restored: restorePrevious(rules, rule) };
      });
      return result;
    }
  };
}
