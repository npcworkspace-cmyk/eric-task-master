// The shared Site Skill sidecar stores only private, non-executable advice.
// No sentences, locators, permissions, or success decisions cross operations.
const lifetime = 7 * 86400000;
const limit = 64;
const methods = new Set(['read-exact-name', 'verify-link-arrival', 'verify-changed-record', 'verify-filter-result']);
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const cost = n => Number.isSafeInteger(n) && n >= 0 && n <= 120000;

function rows(state, now) {
  if (state.schemaVersion !== 1 || !Array.isArray(state.rules)) throw Error('Invalid Site Skill store');
  if (!Array.isArray(state.mapLessons)) return [];
  return state.mapLessons.slice(-limit).flatMap(row => {
    if (!row) return [];
    const { source, target, outcome, technique, sessions, elapsedMs, at } = row;
    if (![source, target, outcome].every(hash) || !methods.has(technique) ||
        !Number.isSafeInteger(at) || at > now || at <= now - lifetime || !cost(elapsedMs) ||
        !Array.isArray(sessions) || !sessions.length || sessions.length > 4 ||
        !sessions.every(hash) || new Set(sessions).size !== sessions.length) return [];
    return [{ source, target, outcome, technique, sessions, elapsedMs, at }];
  });
}

export function createMapLessons(store, now) {
  return {
    async recall(source) {
      const lessons = rows(await store.read(), now()).filter(r => r.source === source && r.sessions.length >= 2);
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
      const prior = rows(await store.read(), now()).find(match);
      if (full(prior)) return status(prior);
      let result;
      await store.update(state => {
        const at = now();
        const lessons = rows(state, at);
        const current = lessons.find(match);
        // Mutate the latest serialized state, even if other Site Skill writes
        // or a concurrent independent receipt landed after the fast check.
        if (current?.outcome !== outcome) {
          const replacement = { source, target, outcome, technique, sessions: [session], elapsedMs, at };
          state.mapLessons = [...lessons.filter(r => !match(r)).slice(1 - limit), replacement];
          result = 'candidate';
          return;
        }
        if (!full(current)) {
          current.sessions.push(session);
          current.elapsedMs = Math.min(current.elapsedMs, elapsedMs);
        }
        state.mapLessons = lessons;
        result = status(current);
      });
      return result;
    }
  };
}
