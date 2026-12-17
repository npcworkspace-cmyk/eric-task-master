import { createHash, randomUUID } from 'node:crypto';
import { JsonStore } from './json-store.mjs';
import { createSiteWarnings } from './agent-site-warnings.mjs';
import { createStructuralLessons } from './agent-structural-lessons.mjs';
import { createMapLessons } from './site-operation-lessons.mjs';
import { createSiteLearning } from './agent-site-learning.mjs';
import { questionSketch, transferHint } from './agent-transfer.mjs';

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
  shape(input, ['operation', 'locator', 'key', 'steps']);
  shape(input.locator, ['role', 'nameHash']);
  if (!operations.has(input.operation) || !roles.has(input.locator.role)) {
    fail('Site Skills only support approved read operations and semantic locator roles.');
  }
  let steps;
  if (input.steps !== undefined) {
    if (!Array.isArray(input.steps) || input.steps.length < 2 || input.steps.length > 6 ||
        input.key !== undefined || input.operation !== 'read-text' || input.locator.role !== 'heading') fail('Invalid private read route.');
    steps = input.steps.map(step => {
      shape(step, ['pageHash', 'nameHash']);
      return { pageHash: digest(step.pageHash), nameHash: digest(step.nameHash) };
    });
    if (new Set(steps.map(s => s.pageHash)).size !== steps.length || steps.at(-1).nameHash !== input.locator.nameHash) {
      fail('A route requires distinct pages and the same final heading.');
    }
  }
  return {
    operation: input.operation, ...(steps && { steps }),
    locator: { role: input.locator.role, nameHash: digest(input.locator.nameHash) },
    ...(input.key === undefined ? {} : { key: digest(input.key) })
  };
}

function normalizedEvidence(input, site, scope, recipe, learnTemplate = false) {
  shape(input, ['taskId', 'profileId', 'receiptId', 'site', 'scope', 'outcome', 'recipe', 'templateHash']);
  const read = normalizedRecipe(input.recipe);
  if (!outcomes.has(input.outcome) || input.scope !== scope || siteName(input.site, scope) !== site ||
      read.operation !== recipe.operation || read.locator.role !== recipe.locator.role ||
      read.locator.nameHash !== recipe.locator.nameHash ||
      (read.steps && scope !== 'private') || !sameSteps(read, recipe)) {
    fail('The receipt does not verify the same site, scope, and read recipe.', 'SITE_SKILL_EVIDENCE_MISMATCH');
  }
  return {
    taskId: id(input.taskId), profileId: id(input.profileId), receiptId: id(input.receiptId),
    ...(learnTemplate && scope === 'private' && input.outcome === 'verified' && input.templateHash !== undefined
      ? { templateHash: digest(input.templateHash) } : {}),
    outcome: input.outcome, recordedAt: new Date().toISOString()
  };
}

function sameSteps(a, b) {
  return JSON.stringify(a.steps) === JSON.stringify(b.steps);
}

function slot(rule) {
  if (rule.recipe.steps) return 'route:' + rule.recipe.steps[0].pageHash + ':' + rule.recipe.steps.at(-1).nameHash;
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

// A cropped or scoped receipt cannot prove that a name is unique. Compact
// receipts lift matching page fields to the envelope and omit zero counts.
export function siteSkillScene(reply, options = {}) {
  const scene = reply.result?.items ? reply.result : reply.result?.observation;
  if (!Array.isArray(scene?.items) || !scene.items.length || !reply.pageId || !reply.pageVersion ||
      !['pageId', 'pageVersion', 'url'].every(key => scene[key] === undefined || scene[key] === reply[key]) ||
      scene.delta || scene.search || scene.warning || scene.offset || scene.continuation ||
      scene.omitted?.before || scene.omitted?.after ||
      scene.total !== undefined && scene.total !== scene.items.length + (scene.omitted?.redundant || 0) ||
      options.scope || options.scopes || options.ref || options.pageIds || options.fields || options.baselineId ||
      scene.items.some(item => !item.ref || item.nameExact === false || item.nameContinuation || item.nameRange) ||
      new Set(scene.items.map(item => item.ref)).size !== scene.items.length) return null;
  let url;
  try { url = new URL(reply.url); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol)) return null;
  return { items: scene.items, url };
}

function usable(item) {
  return item && !item.disabled && !item.pointer && !item.editable && !item.private && !item.sensitive &&
    item.nameExact !== false && !item.nameContinuation && !item.nameRange;
}

// A template is a single digest, not a selector or an action. Both adjacent
// semantic anchors must be stable, distinct and unique in the current scene.
function indexScene(items, origin) {
  const matches = new Map();
  const named = [];
  for (const item of items) {
    if (!roles.has(item.role) || typeof item.name !== 'string' || !item.name.trim()) continue;
    if (item.name.includes('[REDACTED]')) { named.push(null); continue; }
    const key = item.role + ':' + hashSiteSkillName(item.name);
    matches.set(key, matches.has(key) ? null : item);
    named.push(key);
  }
  const templates = new Map();
  for (let i = 1; origin && i + 1 < named.length; i++) {
    const [before, target, after] = [named[i - 1], named[i], named[i + 1]].map(key => matches.get(key));
    if (target?.role !== 'heading' || target.name.length > 160 || ![before, target, after].every(usable)) continue;
    const signature = hashSiteSkillName(JSON.stringify([origin, named[i - 1], target.role, named[i + 1]]));
    templates.set(signature, { target, anchorRefs: [before.ref, after.ref] });
  }
  return { matches, templates };
}

export function siteSkillReadTemplate(reply, options, target, text) {
  const proof = reply.readProof;
  if (target.role !== 'heading' || target.name.length > 160 || proof.pageId !== reply.pageId ||
      proof.pageVersion !== reply.pageVersion || hashSiteSkillName(text) !== hashSiteSkillName(target.name)) return;
  const scene = siteSkillScene(reply, options);
  if (!scene || scene.url.origin !== proof.origin) return;
  for (const [signature, entry] of indexScene(scene.items, proof.origin).templates) {
    if (entry.target.name === target.name) return signature;
  }
}

function cleanRouteUrl(url) {
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
    url.href === url.origin + url.pathname && !/redacted|%40|@/iu.test(url.pathname);
}

// This is a trace of previously observed public navigation, not an executable
// script. Only the exact current page and unique semantic target can rebind.
export function siteSkillRoute(route, read, target, text) {
  // Only emit fixed categories and the one-based scene index. URLs, labels,
  // command IDs and receipt contents stay inside the private evidence store.
  let step = 0;
  const reject = reason => fail(`Route evidence rejected ${step ? `at step ${step}` : 'before navigation'}: ${reason}.`, 'INVALID_SITE_ROUTE');
  const { readProof: proof } = read.reply;
  if (target.role !== 'heading' || target.name.length > 160 || !proof || !Array.isArray(route) ||
      route.length < 2 || route.length > 6 || Object.keys(target).some(key => !['role', 'name'].includes(key))) reject('invalid-heading-proof');
  const steps = [];
  let previous;
  for (const { command, receipt } of route) {
    step++;
    const { kind, payload } = command.envelope;
    const reply = command.reply;
    const action = kind === 'batch' && payload.actions?.length === 1 && payload.actions[0];
    const scene = reply && siteSkillScene(reply, kind === 'observe' ? payload : payload.observation);
    if (!scene) reject('incomplete-scene');
    if (!cleanRouteUrl(scene.url) || scene.url.origin !== proof.origin || reply.pageId !== proof.pageId) reject('wrong-page');
    if (command.status !== 'confirmed' || reply.status !== 'confirmed' || reply.identityStatus?.warning ||
        reply.needsDecision || reply.commandId !== command.commandId || reply.fullReceiptRequired) reject('unconfirmed-command');
    if (reply.result.progress || reply.result.newTabs?.length || reply.result.omittedTabs) reject('interrupted-route');
    if (reply.result.readiness && reply.result.readiness.state !== 'ready') reject('not-ready');
    if (!previous) {
      if (kind !== 'observe' && !(action?.type === 'navigate' && action.effect === false)) reject('invalid-entry');
    } else {
      const locator = action?.target;
      if (payload.browse !== true || action?.type !== 'click' || action.effect !== false || !locator ||
          action.pageId || action.modifiers || action.button && action.button !== 'left' ||
          action.clickCount && action.clickCount !== 1) reject('invalid-gesture');
      if (receipt?.status !== 'confirmed' || receipt.effect !== false || receipt.kind !== 'click' ||
          receipt.actionId !== action.actionId || receipt.origin !== proof.origin) reject('unconfirmed-click');
      if (receipt.pageId !== proof.pageId || receipt.resourceId !== previous.url.href) reject('wrong-source');
      if (receipt.pageVersion !== previous.version) reject('source-version-changed');
      if (receipt.after?.pageId !== proof.pageId || receipt.after.url !== scene.url.href) reject('wrong-destination');
      if (receipt.after.pageVersion !== reply.pageVersion) reject('destination-version-changed');
      const item = locator.ref && Object.keys(locator).length === 1
        ? previous.items.find(i => i.ref === locator.ref)
        : locator.role === 'link' && typeof locator.name === 'string' && Object.keys(locator).length === 2
          ? previous.items.find(i => i.role === 'link' && i.name === locator.name) : null;
      if (item?.pointer) reject('link-not-actionable');
      if (!usable(item) || item.role !== 'link' || item.tag !== 'a' || !item.name || item.name.length > 160 ||
          item !== indexScene(previous.items).matches.get('link:' + hashSiteSkillName(item.name))) reject('unverified-link');
      steps.push({ pageHash: hashSiteSkillName(previous.url.href), nameHash: hashSiteSkillName(item.name) });
    }
    previous = { ...scene, version: reply.pageVersion };
  }
  const nameHash = hashSiteSkillName(target.name);
  if (previous.version !== proof.pageVersion || proof.pageId !== read.reply.pageId ||
      proof.pageVersion !== read.reply.pageVersion) reject('heading-version-changed');
  if (proof.outcome === 'verified') {
    const scene = siteSkillScene(read.reply, read.envelope.payload.observation);
    const heading = items => indexScene(items).matches.get('heading:' + nameHash);
    const before = heading(previous.items), after = scene && heading(scene.items);
    if (!scene || read.reply.needsDecision || read.reply.identityStatus?.warning ||
        scene.url.href !== previous.url.href) reject('incomplete-heading-scene');
    if (!usable(before) || !usable(after) || before.ref !== after.ref ||
        hashSiteSkillName(text) !== nameHash) reject('heading-mismatch');
  } else if (proof.outcome !== 'failed' ||
      !['AMBIGUOUS_TARGET', 'TARGET_NOT_FOUND'].includes(proof.reason)) reject('unverified-read');
  steps.push({ pageHash: hashSiteSkillName(previous.url.href), nameHash });
  if (new Set(steps.map(s => s.pageHash)).size !== steps.length) reject('repeated-page');
  return steps;
}

// Link optional advice to an independently verified, predeclared arrival.
// Never issue a readProof or promote an action to training evidence here.
function arrivalMatches(ruleId, target, pageUrl, { payload, reply, original = reply } = {}) {
  const action = payload?.actions?.length === 1 && payload.actions[0];
  const goal = payload?.outcome;
  const proof = reply?.result?.outcome;
  return payload?.browse === true && action?.type === 'click' && action.effect === false && !action.pageId &&
    !action.modifiers && (!action.button || action.button === 'left') && (!action.clickCount || action.clickCount === 1) &&
    goal?.id === ruleId && goal.origin === pageUrl.origin && goal.mode === 'change' && !goal.scope &&
    goal.checks?.length === 1 && goal.checks[0].selector === 'h1' && goal.checks[0].text === target.name &&
    reply?.url === pageUrl.href && !reply.fullReceiptRequired &&
    proof?.id === ruleId && proof.verified === true && proof.mode === 'change' && proof.resultMatchedBefore === false &&
    reply.status === 'confirmed' && !reply.result.newTabs?.length && !reply.result.omittedTabs &&
    !reply.result.progress && (!reply.result.readiness || reply.result.readiness.state === 'ready') &&
    proof.samples === 3 && proof.pageId === reply.pageId && proof.pageVersion === reply.pageVersion && proof.url === reply.url &&
    proof.checks?.length === 1 && proof.checks[0].matched === true && proof.checks[0].text === target.name &&
    original.commandId === reply.commandId && original.url === reply.url && original.pageVersion === reply.pageVersion &&
    original.pageId === reply.pageId && siteSkillScene(original, payload.observation)?.items.some(item =>
      item.ref === target.ref && item.role === 'heading' && item.tag === 'h1' && item.name === target.name && usable(item));
}

// Rebind to the current scene, never to an old ref. Treat duplicate names as
// ambiguous even if only one of the controls is currently clickable.
export function matchingSiteSkillHints(rules, items, origin, pageUrl, arrival) {
  // The opt-in learned list is for inspection only. Those entries must go
  // through hints(), which also checks the exact URL and complete coverage.
  if (rules.some(rule => rule.autoLearn)) rules = rules.filter(rule => !rule.autoLearn);
  if (!rules.length) return [];
  const { matches, templates } = indexScene(items, origin);
  const pageHash = pageUrl && pageUrl.origin === origin && cleanRouteUrl(pageUrl) ? hashSiteSkillName(pageUrl.href) : null;
  const hints = [];
  const used = new Set();
  const occupied = new Set();
  // If any previously learned object is present, that template may only
  // offer the exact match in its original context, never another object.
  for (const { status, templateHash, recipe } of rules) {
    if (templateHash && status === 'active' && matches.has(recipe.locator.role + ':' + recipe.locator.nameHash)) {
      occupied.add(templateHash);
    }
  }
  for (const rule of rules) {
    if (rule.status !== 'active') continue;
    if (rule.recipe.steps) {
      const steps = rule.recipe.steps;
      if (rule.scope !== 'private' || !pageHash) continue;
      const index = steps.findIndex(step => step.pageHash === pageHash);
      if (index < 0) continue;
      const last = index === steps.length - 1;
      const role = last ? 'heading' : 'link';
      const target = matches.get(role + ':' + steps[index].nameHash);
      if (!usable(target) || used.has(target) || !target.ref) continue;
      hints.push({ ruleId: rule.ruleId, scope: 'private', match: 'route', step: index + 1, steps: steps.length,
        operation: last ? 'read-text' : 'inspect-link', currentTarget: { role, name: target.name, ref: target.ref },
        ...(index === steps.length - 2 && { verifyOnArrival: 'browse.outcome' }),
        ...(last && arrivalMatches(rule.ruleId, target, pageUrl, arrival) && { matchedOutcomeId: rule.ruleId }),
        requiresVerification: true, verified: false });
      used.add(target);
      if (hints.length >= 8) break;
      continue;
    }
    const { role, nameHash } = rule.recipe.locator;
    const key = role + ':' + nameHash;
    const { templateHash, ...exact } = rule;
    const template = templateHash && templates.get(templateHash);
    const target = templateHash ? template?.target : matches.get(key);
    if (!usable(target) || used.has(target)) continue;
    const { name, ref } = target;
    const currentTarget = { role, name, ...(ref ? { ref } : {}) };
    if (template && !occupied.has(templateHash)) {
      // A new object is a suggestion only. Do not pass along the old recipe,
      // its verified timestamp, or anything that looks like read evidence.
      hints.push({ ruleId: rule.ruleId, scope: 'private', match: 'template', operation: 'read-text',
        currentTarget, anchorRefs: template.anchorRefs, requiresVerification: true, verified: false });
    } else if (matches.get(key) === target) {
      hints.push({ ...exact, currentTarget });
    } else continue; // The old name still exists elsewhere on this page.
    used.add(target);
    if (hints.length >= 8) break;
  }
  return hints;
}

function reviewInput({evidence,url,goal,approach,metrics,sourceNames,observedAt},verdict) {
  const site=siteName(evidence?.site,'public');
  const recipe=normalizedRecipe(evidence.recipe);
  const proof=normalizedEvidence(evidence,site,'private',recipe);
  if (proof.outcome!=='verified' || recipe.operation!=='read-text' || recipe.locator.role!=='heading' ||
      recipe.steps || recipe.key || !goal?.trim() || !url || !['accepted','rejected'].includes(verdict))
    fail('Expected a verified private heading and a verdict.', 'INVALID_SITE_REVIEW');
  shape(approach,['goalHash','pageHash','nameHash']);
  if (digest(approach.goalHash)!==hashSiteSkillName(goal)) fail('Unexpected goal.', 'SITE_REVIEW_NOT_BOUND',409);
  return {proof,site,locator:recipe.locator,raw:url,tokens:questionSketch(goal),metrics,sourceNames,observedAt,
    approach:{goalHash:approach.goalHash,pageHash:digest(approach.pageHash),nameHash:digest(approach.nameHash)}};
}

// The Manager authenticates task/profile lineage and constructs each receipt from an
// actual bounded read. This store validates the receipt binding, not the browser itself.
export function createAgentSiteSkills(filePath, { now = Date.now } = {}) {
  const store = new JsonStore(filePath, { schemaVersion: 1, rules: [] });
  const learning = createSiteLearning(store, { now, siteSkillScene, usable, cleanRouteUrl, hashSiteSkillName, roles, fail });
  const warnings = createSiteWarnings(store, now);
  const techniques = createStructuralLessons(store, now, { siteSkillScene, siteName });
  const mapLessons = createMapLessons(store, now);
  const caches = [warnings, techniques, mapLessons];
  return {
    warnings, techniques, mapLessons,
    async load() {
      const snapshot = store.project(({ schemaVersion, rules, warnings, structures, mapLessons }) =>
        ({ schemaVersion, rules: Array.isArray(rules) ? [] : null, warnings, structures, mapLessons }));
      await Promise.allSettled(caches.map(cache => cache.load(snapshot)));
    },
    flush: () => Promise.all(caches.map(cache => cache.flush())),
    // Only Manager-supplied, exact private reads on eligible sites. This
    // separate bounded pool cannot publish, revise or promote manual rules.
    async evolve(evidence, { url, approach } = {}) {
      if (evidence?.scope !== 'private') fail('Automatic learning requires a private read.', 'PRIVATE_SITE_SKILL_REQUIRED', 403);
      const site = siteName(evidence.site, 'public');
      const recipe = normalizedRecipe(evidence.recipe);
      if (recipe.operation !== 'read-text' || recipe.steps || recipe.key) fail('Automatic learning requires a single semantic read.');
      const proof = normalizedEvidence(evidence, site, 'private', recipe);
      if (approach !== undefined) {
        shape(approach, ['goalHash','pageHash','nameHash']);
        approach = { goalHash:digest(approach.goalHash), pageHash:digest(approach.pageHash), nameHash:digest(approach.nameHash) };
      }
      return learning.evolve(proof, site, recipe.locator, url, approach);
    },
    hints: learning.hints,
    miss: learning.miss,
    async review(evidence, {url,goal,approach,verdict,metrics,observedAt}={}) {
      return learning.review(reviewInput({evidence,url,goal,approach,metrics,observedAt},verdict),verdict);
    },
    async reviewChain(parts) {
      if (!Array.isArray(parts) || ![2,3].includes(parts.length))
        fail('A review path requires two or three ordered title reads.', 'INVALID_SITE_REVIEW');
      return learning.reviewChain(parts.map(part=>reviewInput(part,'accepted')));
    },
    shortcutTarget: learning.shortcutTarget,
    async approaches({ profileId, site, goalHash, pageHash, discover }) {
      return learning.approaches(id(profileId), siteName(site, 'public'), digest(goalHash), digest(pageHash),discover);
    },
    async related({profileId,site,pageHash,goal,items}){
      const rows = await store.project(state => learning.neighbors(id(profileId), siteName(site, 'public'), digest(pageHash), state));
      const current=hashSiteSkillName(goal);
      if(rows.length && !rows.some(r=>r.goalHash===current))
        return transferHint(goal,rows,items,hashSiteSkillName);
    },
    async list({ site, profileId, includeCandidates = false, includeTemplates = false, includeLearned = false }) {
      const exact = siteName(site);
      id(profileId);
      return store.project(state => {
        const rules = rulesOf(state).filter((rule) => rule.site === exact && visible(rule, profileId) &&
          (rule.status === 'active' || (includeCandidates && rule.status === 'candidate'))).map(rule => {
          const result = view(rule);
          if (includeTemplates && rule.scope === 'private' && rule.verifyOnRead && rule.status === 'active' &&
              rule.recipe.operation === 'read-text' && rule.recipe.locator.role === 'heading' &&
              rule.origin.templateHash && rule.origin.templateHash === rule.replay?.templateHash &&
              rule.origin.taskId !== rule.replay.taskId && rule.origin.receiptId !== rule.replay.receiptId &&
              rule.origin.outcome === 'verified' && rule.replay.outcome === 'verified') {
            result.templateHash = rule.origin.templateHash;
          }
          return result;
        });
        return includeLearned ? rules.concat(learning.list(state, exact, profileId, includeCandidates)) : rules;
      });
    },

    // A desktop Agent can submit just the Manager-issued read receipt. Match
    // only this Profile's private evidence, never a public rule or raw text.
    async learn(evidence, { verifyOnly = false } = {}) {
      if (evidence?.scope !== 'private') fail('Automatic learning requires a private read.', 'PRIVATE_SITE_SKILL_REQUIRED', 403);
      const { profileId, recipe } = evidence;
      const site = siteName(evidence.site, verifyOnly ? 'public' : 'private');
      const read = normalizedRecipe(recipe);
      const proof = normalizedEvidence(evidence, site, 'private', read);
      if (read.steps && verifyOnly) return { learned: false };
      const matches = await store.project(state => rulesOf(state).filter(rule => rule.owner === profileId && rule.scope === 'private' &&
        rule.site === site && ['active', 'candidate'].includes(rule.status) && rule.recipe.operation === read.operation &&
        rule.recipe.locator.role === read.locator.role && rule.recipe.locator.nameHash === read.locator.nameHash && sameSteps(read, rule.recipe)));
      if (matches.length > 1) fail('Select the intended revision by rule ID.', 'SITE_SKILL_STATE_CONFLICT', 409);
      const current = matches[0];
      // Only sites learn opts a private rule into independent verification.
      // Never create, invalidate or revise anything on the automatic path.
      if (verifyOnly && (proof.outcome !== 'verified' || current?.status !== 'candidate' ||
          current.verifyOnRead !== true || current.recipe.key || current.replay)) return { learned: false };
      if (!current) {
        if (proof.outcome !== 'verified') return { learned: false, reason: 'NO_MATCHING_RULE' };
        return { rule: await this.propose({ site, scope: 'private', recipe, evidence, verifyOnRead: true }) };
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

    async propose({ site, scope, recipe, evidence, replacesRuleId, verifyOnRead = false }) {
      if (!scopes.has(scope)) fail('Invalid Site Skill scope.');
      const exact = siteName(site, scope);
      const read = normalizedRecipe(recipe);
      const origin = normalizedEvidence(evidence, exact, scope, read, verifyOnRead);
      if (origin.outcome !== 'verified') fail('A Site Skill proposal requires a verified read receipt.');

      let result;
      await store.update((state) => {
        const rules = rulesOf(state);
        if (replacesRuleId !== undefined) {
          const current = findRule(rules, id(replacesRuleId), origin.profileId);
          requireStatus(current, 'active');
          if (current.site !== exact || current.scope !== scope || current.recipe.steps || read.steps) fail('A revision must belong to the same site and scope; revise routes via learn.');
          current.recipe.key ||= createHash('sha256').update(`site-skill-lineage:${current.ruleId}`).digest('hex');
          read.key = current.recipe.key;
        }
        const draft = {
          ruleId: 'site_rule_' + randomUUID().replaceAll('-', ''),
          site: exact, scope, owner: scope === 'private' ? origin.profileId : null,
          recipe: read, origin, status: 'candidate',
          ...(verifyOnRead && scope === 'private' && !read.key ? { verifyOnRead: true } : {})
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
          item.recipe.locator.nameHash === read.locator.nameHash && sameSteps(item.recipe, read));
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
        const replay = normalizedEvidence(evidence, rule.site, rule.scope, rule.recipe, rule.verifyOnRead);
        if (replay.receiptId === rule.origin.receiptId || replay.taskId === rule.origin.taskId ||
            rule.recipe.steps && replay.taskId === rule.replay?.taskId ||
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
      if (ruleId.startsWith('site_auto_')) {
        if (scope !== undefined && scope !== 'private') fail('Private rule required.', 'SITE_SKILL_SCOPE_DENIED', 403);
        const rule = await learning.rollback(ruleId, profileId);
        if (!rule) fail('Site Skill not found.', 'SITE_SKILL_NOT_FOUND', 404);
        return { rule, restored: null };
      }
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
