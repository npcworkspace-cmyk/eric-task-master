// Only install the portable Skill. No host settings, plugins, accounts or PATH changes.
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const name = 'eric-task-master';
const legacy = ['LICENSE', 'SKILL.md', 'scripts/find-launcher.ps1'];
const files = [...legacy, 'references/deploy.md', 'references/live.md', 'references/scripts.md'];
// Whole-tree SHA256 in legacy order, CRLF normalized. Do not accept a header as proof of origin.
const official = new Map([
  ['ef61c1576a014be81c3eb5d9925fec58d62e2481605dde7db8614b6fb6d52eb4', '3.1.11'],
  ['ba4f0f4b212bdfb7828401bc2d8c8b1dee3ee1852f530631c0ca58552c4a9c3d', '4.2.1'],
  ['cfd5c428c17c06bf68c8ef47cbd6256aa06f96a1f902ca65a6984b34e4480883', '5.0.0'],
  ['685c93b2f5f09ef723dba2bf5a4aa710e0696eed4588be6388c385fcab4d5cf5', '5.1.0'],
  ['cce8d57ff610f13513cfee23b06c0a8ddda3862c35e10d101734eda26c2b7746', '6.0.0']
]);

const optional = async file => lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
const same = (a, b) => path.relative(a, b) === '';
const inside = (root, dir) => {
  const rel = path.relative(root, dir);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};

async function readSkill(dir) {
  const entry = await optional(dir);
  if (!entry) return null;
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Linked or non-directory Skill');
  const rows = new Map();
  async function visit(sub = '') {
    for (const item of await readdir(path.join(dir, sub), { withFileTypes: true })) {
      const key = sub + item.name;
      if (item.isDirectory() && ['scripts', 'references'].includes(key)) {
        await visit(key + '/');
      } else if (item.isFile() && files.includes(key)) {
        const file = path.join(dir, key);
        if ((await lstat(file)).size > 512 * 1024) throw new Error('Oversized Skill file');
        rows.set(key, await readFile(file));
      } else throw new Error('Skill contains custom files or links');
    }
  }
  await visit();
  const list = await optional(path.join(dir, 'references')) ? files : legacy;
  if (rows.size !== list.length || !list.every(f => rows.has(f))) throw new Error('Incomplete Skill');
  const digest = createHash('sha256');
  for (const file of list) digest.update(file).update('\0').update(rows.get(file).toString().replaceAll('\r\n', '\n')).update('\0');
  return { rows, digest: digest.digest('hex') };
}

export async function planSkills({ root, parent, upgrade, sync, home = homedir(), discover = true }) {
  const source = path.join(root, 'skills', name);
  const candidate = await readSkill(source);
  if (candidate?.rows.size !== files.length) throw new Error('Missing source Skill files');
  if (parent !== undefined && (!path.isAbsolute(parent) || path.basename(path.resolve(parent)).toLowerCase() === name)) {
    throw new Error('--skill-dir requires an absolute Agent skills parent, not the Skill folder');
  }
  const plans = [], skills = [];
  const assess = async (base, explicit) => {
    const target = path.join(base, name);
    if (!explicit && !await optional(target)) return;
    if (inside(root, target)) throw new Error('Select an Agent skills directory outside the checkout');
    let ancestor = base;
    while (!await optional(ancestor)) {
      const next = path.dirname(ancestor);
      if (next === ancestor) throw new Error('Invalid Skill location');
      ancestor = next;
    }
    if (!same(ancestor, await realpath(ancestor))) throw new Error('Linked Skill parent');
    const prior = await readSkill(target);
    if (prior?.digest === candidate.digest) {
      skills.push({ target, action: 'current' });
      return;
    }
    const previousVersion = official.get(prior?.digest);
    if (prior && !previousVersion) throw new Error('Unknown or locally edited Skill');
    if (prior && !(sync || (explicit && upgrade))) {
      if (explicit) throw new Error('Existing Skill requires explicit --sync-existing-skills or --upgrade');
      skills.push({ target, action: 'available', previousVersion });
      return;
    }
    if (!explicit && !prior) return;
    const receipt = { target, action: 'pending', previousVersion };
    skills.push(receipt);
    plans.push({ target, base, receipt, prior });
  };
  if (parent) await assess(path.resolve(parent), true);
  if (discover) for (const rel of ['.codex/skills', '.gemini/config/skills', '.claude/skills', '.agents/skills', '.workbuddy/skills', '.hermes/skills']) {
    const base = path.join(home, rel);
    if (parent && same(parent, base)) continue;
    try { await assess(base, false); }
    catch (e) { skills.push({ target: path.join(base, name), action: 'skipped', reason: e.code || e.message }); }
  }
  const check = async plan => {
    if (!same(plan.base, await realpath(plan.base)) || (await readSkill(plan.target))?.digest !== plan.prior?.digest) {
      throw new Error('Skill changed during deployment; inspect it before retrying');
    }
  };
  let prepared = false;
  async function discard() {
    for (const { stage, receipt } of plans) {
      if (!stage) continue;
      if (!receipt.previousSkill && receipt.action !== 'inspect') await rm(stage, { recursive: true, force: true });
    }
  }
  return {
    skill: parent ? path.resolve(parent, name) : source, skills,
    discard,
    async prepare() {
      if (prepared) return;
      try {
        for (const plan of plans) {
          await mkdir(plan.base, { recursive: true });
          await check(plan);
          plan.stage = await mkdtemp(path.join(plan.base, '.etm-stage-'));
          plan.next = path.join(plan.stage, 'candidate');
          for (const [file, data] of candidate.rows) {
            const dst = path.join(plan.next, file);
            await mkdir(path.dirname(dst), { recursive: true });
            await writeFile(dst, data, { flag: 'wx' });
          }
          if ((await readSkill(plan.next)).digest !== candidate.digest) throw new Error('Skill verification failed');
          await rename(path.join(plan.next, 'SKILL.md'), path.join(plan.next, 'SKILL.md.bak'));
        }
        prepared = true;
      } catch (error) {
        await discard();
        throw error;
      }
    },
    async install() {
      const applied = [];
      try {
        await this.prepare();
        for (const plan of plans) {
          const { target, prior, receipt, stage, next } = plan;
          await check(plan);
          await rename(path.join(next, 'SKILL.md.bak'), path.join(next, 'SKILL.md'));
          if ((await readSkill(next)).digest !== candidate.digest) throw new Error('Staged Skill changed');
          if (prior) {
            const previous = path.join(stage, 'previous');
            await rename(target, previous);
            receipt.previousSkill = previous;
          }
          applied.push(plan);
          if (prior) {
            const guide = path.join(receipt.previousSkill, 'SKILL.md');
            await rename(guide, guide + '.bak');
          }
          await rename(next, target);
          receipt.action = prior ? 'updated' : 'installed';
        }
      } catch (error) {
        for (const { target, receipt, next } of applied.reverse()) {
          try {
            if (receipt.action !== 'pending') {
              if ((await readSkill(target))?.digest !== candidate.digest) throw new Error('Skill changed');
              await rename(target, next);
            }
            if (receipt.previousSkill) {
              if (await optional(target)) throw new Error('Skill location is occupied');
              const guide = path.join(receipt.previousSkill, 'SKILL.md');
              if (await optional(guide + '.bak')) await rename(guide + '.bak', guide);
              await rename(receipt.previousSkill, target);
              delete receipt.previousSkill;
            }
            receipt.action = 'rolled-back';
          } catch { receipt.action = 'inspect'; }
        }
        throw error;
      } finally {
        await discard();
      }
    }
  };
}
