import { setImmediate } from 'node:timers/promises';

// The shared Site Skill sidecar stores only private, non-executable advice.
// No sentences, locators, permissions, or success decisions cross operations.
const lifetime = 7 * 86400000;
const limit = 64;
const methods = new Set(['read-exact-name', 'verify-link-arrival', 'verify-changed-record', 'verify-filter-result']);
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const cost = n => Number.isSafeInteger(n) && n >= 0 && n <= 120000;
const fresh = (at, now) => Number.isSafeInteger(at) && at <= now && at > now - lifetime;

function rows(state, now) {
  if (state.schemaVersion !== 1 || !Array.isArray(state.rules)) throw Error('Invalid Site Skill store');
  if (!Array.isArray(state.mapLessons)) return [];
  return state.mapLessons.slice(-limit).flatMap(row => {
    if (!row) return [];
    const { source, target, outcome, technique, sessions, elapsedMs, at } = row;
    if (![source, target, outcome].every(hash) || !methods.has(technique) ||
        !fresh(at, now) || !cost(elapsedMs) ||
        !Array.isArray(sessions) || !sessions.length || sessions.length > 4 ||
        !sessions.every(hash) || new Set(sessions).size !== sessions.length) return [];
    return [{ source, target, outcome, technique, sessions, elapsedMs, at }];
  });
}

export function createMapLessons(store, now) {
  // One Manager owns the sidecar. Fold verified evidence immediately, not
  // whole receipts. One in-flight write and one bounded latest state suffice.
  let cache, saving;
  async function save() {
    try {
      let snapshot;
      do {
        snapshot = cache;
        await store.update(state => {
          if (state.schemaVersion !== 1 || !Array.isArray(state.rules)) throw Error('Invalid Site Skill store');
          state.mapLessons = snapshot;
        });
      } while (cache !== snapshot);
    } catch {
      // No stale advice, retry loop or command failure after a store conflict.
      cache = null;
    } finally {
      saving = undefined;
    }
  }
  return {
    async load(snapshot) {
      if (cache !== undefined) return;
      cache = null;
      cache = rows(await (snapshot ?? store.read()), now());
    },
    flush: () => saving,
    async recall(source) {
      if (cache === null || saving) return;
      const available = cache ?? rows(await store.read(), now());
      const at = now();
      const lessons = available.filter(r => fresh(r.at, at) && r.source === source && r.sessions.length >= 2);
      // Competing, equally bound routes require a fresh decision.
      if (lessons.length !== 1) return;
      const { target, technique, elapsedMs, sessions } = lessons[0];
      return { target, technique, elapsedMs, observations: sessions.length };
    },
    async remember({ source, target, outcome, technique, session, elapsedMs }) {
      if (![source, target, outcome, session].every(hash) || !methods.has(technique) || !cost(elapsedMs)) return;
      const match = r => r.source === source && r.target === target && r.technique === technique;
      const full = r => r?.outcome === outcome && (r.sessions.length === 4 || r.sessions.includes(session));
      const status = r => r.sessions.length >= 2 ? 'confirmed' : 'candidate';
      if (cache === null) return;
      const prior = (cache ?? rows(await store.read(), now())).find(r => match(r) && fresh(r.at, now()));
      if (full(prior)) return saving ? 'queued' : status(prior);
      let result;
      const merge = (lessons, at) => {
        const current = lessons.find(match);
        if (current?.outcome !== outcome) {
          const replacement = { source, target, outcome, technique, sessions: [session], elapsedMs, at };
          result = 'candidate';
          return [...lessons.filter(r => !match(r)).slice(1 - limit), replacement];
        }
        const updated = full(current) ? current : { ...current, sessions: [...current.sessions, session],
          elapsedMs: Math.min(current.elapsedMs, elapsedMs) };
        result = status(updated);
        return lessons.map(r => r === current ? updated : r);
      };
      if (cache) {
        const at = now();
        cache = merge(cache.filter(r => fresh(r.at, at)), at);
        saving ??= setImmediate().then(save);
        return 'queued';
      }
      // Standalone callers without a Manager lifecycle await durability.
      await store.update(state => {
        const at = now();
        state.mapLessons = merge(rows(state, at), at);
      });
      return result;
    }
  };
}
