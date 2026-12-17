import { redactSensitiveText, redactSensitiveValue } from '../lib/redaction.mjs';

export const MAX_EVENTS = 1_000;
const LIVE_TASK_EVENTS = 128;

export function taskEvents({ now, liveTasks, serialize, persist, progressFlushMs, background }) {
  const dirty = new Set();
  let timer;
  let closed = false;

  function append(task, type, data) {
    if (dirty.delete(task) && type !== 'progress') append(task, 'progress', task.progress);
    const sequence = ++task.eventSequence;
    task.updatedAt = new Date(now()).toISOString();
    const event = { sequence, type, at: task.updatedAt };
    if (data !== undefined) event.data = redactSensitiveValue(data);
    task.events.push(event);
    const limit = liveTasks.has(task) && task.waiting?.reason !== 'verification' ? LIVE_TASK_EVENTS : MAX_EVENTS;
    if (task.events.length > limit) task.events.splice(0, task.events.length - limit);
    return event;
  }

  async function flush() {
    if (!dirty.size) return;
    for (const task of dirty) append(task, 'progress', task.progress);
    await persist();
  }

  function progress(task, value) {
    task.progress = {
      current: Number.isFinite(value?.current) ? Math.max(0, value.current) : 0,
      total: Number.isFinite(value?.total) ? Math.max(0, value.total) : null,
      message: redactSensitiveText(String(value?.message ?? '')).slice(0, 1_000),
      ...(typeof value?.phase === 'string' && { phase: redactSensitiveText(value.phase).slice(0, 64) })
    };
    dirty.add(task);
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = null;
      if (dirty.size) background(serialize(flush));
    }, progressFlushMs);
    timer.unref?.();
  }

  function finish(task, state, error = null) {
    task.state = state;
    task.error = error;
    task.waiting = null;
    task.finishedAt ||= new Date(now()).toISOString();
    append(task, 'task.' + state, state === 'error' ? error : { outputAvailable: true });
  }

  function report(task, message) {
    const probe = append(task, 'task.event', message).data;
    const waiting = task.waiting;
    if (!probe || !waiting || task.state !== 'waiting' || waiting.id !== probe?.waitId) return;
    if (probe.type === 'verification.paused') {
      Object.assign(waiting, {
        automaticPaused: true, pausedAt: probe.pausedAt ?? task.updatedAt,
        needsAgentDecision: false, automaticProbesComplete: true, nextProbeAt: null
      });
    } else if (probe.type === 'verification.probe' && !waiting.automaticPaused) {
      Object.assign(waiting, {
        probeId: probe.probeId, probe: probe.probe, maximumProbes: probe.maximumProbes,
        screenshot: probe.screenshot ?? null, screenshotPath: probe.screenshotPath ?? null,
        needsAgentDecision: probe.needsAgentDecision !== false,
        automaticProbesComplete: probe.automaticProbesComplete === true,
        nextProbeAt: probe.nextProbeAt ?? null
      });
    }
  }

  return {
    append, finish, progress, report, flush,
    forget(task) { dirty.delete(task); },
    close() { closed = true; clearTimeout(timer); }
  };
}

// Restored history can contain gaps. Locate the first sequence after the
// supplied cursor without rescanning the full tail on every follow poll.
export function eventPage(task, after, limit) {
  const first = task.events[0]?.sequence ?? task.eventSequence + 1;
  let start = 0;
  let end = task.events.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (task.events[middle].sequence > after) end = middle;
    else start = middle + 1;
  }
  const events = task.events.slice(start, start + limit).map(({ sequence, type, at, data }) => ({
    sequence, type, at, ...(data === undefined ? {} : { data: redactSensitiveValue(data) })
  }));
  return { events, truncated: after < first - 1, nextAfter: events.at(-1)?.sequence ?? after };
}
