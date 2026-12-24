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
  ['cce8d57ff610f13513cfee23b06c0a8ddda3862c35e10d101734eda26c2b7746', '6.0.0'],
  ['0da9aba0ef2eaea26140acaacc7cab92a8ef2b5dca4c98cc65a9e0a630b1cdda', '7.0.0'],
  ['4a4f2db5218fb8412725d075358a394028ca2f92ba8ba376c9649bf07ef42748', '7.1.0'],
  ['661adf5e6a209af956608fee75e3fc73612562031d11c0ade940b162e6e94589', '7.1.0'],
  ['0f6d21200a3ff0598e635e9f09dc5cfd55432d6d35ef11b7e1295703bba73727', '7.1.0'],
  ['0b9b1fa10615a0ec97a7665029a14f860d578428e9942cec5f95d7fbf41da276', '7.1.1'],
  ['4be9a36a0d904d2d9806f89b40b8cc30195ea89bce0e1a8b3366bb34a61c0a79', '7.1.2'],
  ['95cb7960df9ef4491d6ab26f0de003de24429388b8dd00adc7838e59d105fb3b', '7.2.0'],
  ['4fde7e1d418e0329bde7f54ddc31f8894d0f8add52f208f4bf065998192a8914', '7.3.0']
]);

// User-level locations only. A settings file's presence can identify a host
// before its first Skill. Never read settings or walk projects and backups.
const hosts = [
  ['Codex', '.codex', 'config.toml'],
  ['Antigravity', '.gemini/config'],
  ['Antigravity', '.gemini/antigravity'],
  ['Claude Code', '.claude', 'settings.json'],
  ['DeepSeek Harness', '.dsh', 'settings.yaml'],
  ['WorkBuddy', '.workbuddy-ai', 'settings.json'],
  ['WorkBuddy', '.workbuddy', 'settings.json'],
  ['Hermes', '.hermes', 'config.yaml'],
  ['Pi', '.pi/agent', 'settings.json'],
  ['Shared Agents', '.agents'],
  ['Gemini CLI', '.gemini', 'settings.json'],
  ['GitHub Copilot', '.copilot', 'config.json'],
  ['Cursor', '.cursor'],
  ['OpenCode', '.config/opencode', 'opencode.json']
];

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

export async function planSkills({ root, parent, mode = 'auto', home = homedir() }) {
  if (!['auto', 'existing', 'only'].includes(mode)) throw new Error('Invalid Skill sync mode');
  const source = path.join(root, 'skills', name);
  const candidate = await readSkill(source);
  if (candidate?.rows.size !== files.length) throw new Error('Missing source Skill files');
  if (parent !== undefined && (!path.isAbsolute(parent) || path.basename(path.resolve(parent)).toLowerCase() === name)) {
    throw new Error('--skill-dir requires an absolute Agent skills parent, not the Skill folder');
  }
  const plans = [], skills = [];
  const assess = async (base, agent) => {
    const target = path.join(base, name);
    if (inside(root, target)) throw new Error('Select an Agent skills directory outside the checkout');
    let ancestor = base;
    let entry;
    while (!(entry = await optional(ancestor))) {
      const next = path.dirname(ancestor);
      if (next === ancestor) throw new Error('Invalid Skill location');
      ancestor = next;
    }
    if (!same(ancestor, await realpath(ancestor))) throw new Error('Linked Skill parent');
    if (!entry.isDirectory()) throw new Error('Invalid Skill parent');
    const prior = await readSkill(target);
    if (prior?.digest === candidate.digest) {
      skills.push({ agent, target, action: 'current' });
      return;
    }
    const previousVersion = official.get(prior?.digest);
    if (prior && !previousVersion) throw new Error('Unknown or locally edited Skill');
    const receipt = { agent, target, action: 'pending', previousVersion };
    skills.push(receipt);
    plans.push({ target, base, ancestor, receipt, prior });
  };
  if (parent) {
    const match = hosts.find(([, dir]) => same(parent, path.join(home, dir, 'skills')));
    await assess(path.resolve(parent), match?.[0] ?? 'Explicit');
  }
  const missing = new Map();
  if (mode !== 'only') for (const [agent, dir, marker] of hosts) {
    const base = path.join(home, dir, 'skills');
    if (parent && same(parent, base)) continue;
    const target = path.join(base, name);
    try {
      if (await optional(target)) await assess(base, agent);
      else if (mode === 'auto' && !missing.has(agent) &&
          (await optional(base) || marker && (await optional(path.join(home, dir, marker)))?.isFile())) {
        missing.set(agent, base);
      }
    } catch (e) { skills.push({ agent, target, action: 'skipped', reason: e.code || e.message }); }
  }
  // Evaluate existing copies first, including legacy locations and custom edits.
  for (const [agent, base] of missing) {
    if (skills.some(s => s.agent === agent)) continue;
    // Gemini gives the shared path precedence, even over a locally edited Skill.
    if (agent === 'Shared Agents' && skills.some(s => s.agent === 'Gemini CLI' && s.action === 'skipped')) {
      skills.push({ agent, target: path.join(base, name), action: 'skipped', reason: 'Would shadow a protected Gemini CLI Skill' });
      continue;
    }
    if (['Gemini CLI', 'GitHub Copilot'].includes(agent) && skills.some(s => s.agent === 'Shared Agents')) continue;
    try { await assess(base, agent); }
    catch (e) { skills.push({ agent, target: path.join(base, name), action: 'skipped', reason: e.code || e.message }); }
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
          if (!same(plan.ancestor, await realpath(plan.ancestor))) throw new Error('Skill parent changed during deployment');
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
