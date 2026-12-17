// Process-local measurements only. Never retain a task ID, URL, payload or error.
const limits = { journalQueue:30, taskQueue:30, snapshot:45, journalAppend:30, collectionStep:3000 };
const capacity = 64, staleMs = 15000;
export function createRuntimeMetrics(clock = () => performance.now()) {
  const stages = new Map(Object.keys(limits).concat(['admission','response','receipt','action']).map(name =>
    [name, { samples:[], total:0, hot:0, cool:0, constrained:false, last:-Infinity }]));
  function record(name, ms) {
    const stage = stages.get(name);
    if (!stage || !Number.isFinite(ms) || ms < 0) return;
    const now = clock();
    if (now - stage.last > staleMs) { stage.constrained = false; stage.hot = stage.cool = 0; }
    stage.last = now;
    // Quantiles sort a copy, so arrival order costs nothing to discard.
    stage.samples[stage.total++ % capacity] = ms;
    if (!Object.hasOwn(limits, name)) return;
    // One compaction or navigation spike should not throttle a healthy queue.
    if (ms >= limits[name]) {
      stage.cool = 0;
      if (++stage.hot >= 3) stage.constrained = true;
    } else {
      stage.hot = 0;
      if (++stage.cool >= 6) stage.constrained = false;
    }
  }
  function pressure() {
    const now = clock();
    const reasons = Object.keys(limits).filter(key => {
      const s = stages.get(key);
      return s.constrained && now - s.last <= staleMs;
    });
    // Only new background jobs. Never pause an owner, skip an ACK or
    // increase the queue's configured width. A single job can always start.
    const width = reasons.length === 0 ? 4 : reasons.length === 1 ? 2 : 1;
    return { width, reasons };
  }
  function snapshot() {
    const samples = {};
    for (const [key, stage] of stages) {
      if (!stage.total) continue;
      const values = stage.samples.slice().sort((a,b) => a-b);
      const pick = p => Math.round(values[Math.ceil(values.length * p) - 1] * 100) / 100;
      samples[key] = { total:stage.total, n:values.length, p50:pick(.5), p95:pick(.95), max:pick(1) };
    }
    return { scope:'manager', units:'ms', window:capacity, samples, collection:pressure() };
  }
  return { record, pressure, snapshot };
}
