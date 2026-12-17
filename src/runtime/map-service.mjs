import { randomUUID } from 'node:crypto';
import { opsError } from '../lib/operations-contracts.mjs';
import { cleanInformationURL } from '../lib/agent-public-url.mjs';
import { validateMapPlan, only } from '../lib/map-plan.mjs';
import { runMapPlan } from '../lib/map-runner.mjs';

// The Manager, not an Agent prompt, owns the transaction head and the paused
// plan. The existing ledger still authorizes and journals every primitive.
export function createMapService(graph, now = Date.now) {
  const running = new Set(), choices = new Map();
  const stale = () => { throw opsError('MAP_HEAD_CHANGED', 'Inspect ops map and the latest receipt; do not replay', 409); };
  const forget = id => { choices.delete(id); graph.forget(id); };
  async function execute(service, id, body, signal) {
    const resume = body?.action === 'choose';
    if (!only(body, resume ? ['action','after','ref'] : ['action','after','plan']) ||
        !['choose','execute'].includes(body.action) || typeof body.after !== 'string' || !body.after ||
        resume && typeof body.ref !== 'string') throw opsError('INVALID_MAP_REQUEST', 'Use after and one plan or offered ref');
    if (running.has(id)) throw opsError('MAP_BUSY', 'A plan is already running in this session', 409);
    running.add(id);
    const start = now();
    let after = body.after;
    try {
      for (const [key,item] of choices) if (item.expires <= start) choices.delete(key);
      const saved = choices.get(id);
      if (resume && (!saved || saved.after !== after || !saved.refs.includes(body.ref))) stale();
      if (!resume && saved?.after === after) throw opsError('MAP_CHOICE_PENDING', 'Resolve the offered choice or stop', 409);
      const plan = resume ? saved.plan : validateMapPlan(body.plan);
      const readHead = () => service.store.project(data => {
        const op = data.operations.find(row => row.id === id);
        const auth = op?.authorization;
        if (!op?.mapManaged || !op.taskId || op.currentStep !== after || op.status !== 'running' || op.pending ||
            auth?.scope !== 'profile' || auth.revokedAt || !Number.isSafeInteger(auth.version) || auth.version < 1 ||
            !Array.isArray(auth.origins) || auth.origins.length !== 1 || !auth.origins[0] ||
            auth.expiresAt != null && !(Date.parse(auth.expiresAt) > now()) ||
            op.manualLock || op.verificationLock || data.storageFailure || op.storageFailure ||
            data.commands.findLast(c => c.operationId === id)?.commandId !== after) stale();
        return {taskId:op.taskId,origin:auth.origins[0],version:auth.version};
      });
      const head = await readHead();
      const initial = await service.waitCommand(id,after,0);
      let latest = initial;
      const current = () => graph.current(id);
      const owns = reply => reply?.operationId === id && reply.taskId === head.taskId && reply.commandId === after;
      if (!owns(initial) || current()?.commandId !== after || !cleanInformationURL(initial.url,head.origin) ||
          resume && (initial.pageVersion !== saved.pageVersion || initial.pageId !== saved.pageId ||
          head.taskId !== saved.taskId || head.version !== saved.version)) stale();
      choices.delete(id);
      const send = async command => {
        if (signal?.aborted || now()-start >= 30000) throw opsError('MAP_INTERRUPTED','Inspect latest receipt; do not replay',409);
        if (current()?.commandId !== after) stale();
        const commandId = 'map-'+randomUUID();
        const record = await service.mapCommand(id,{...command,commandId,
          authorizationVersion:head.version,sessionGuard:{taskId:head.taskId,after}});
        if (record?.commandId !== commandId) stale();
        after = commandId;
        const reply = await service.commandReply(id,record,{waitMs:Math.max(1,Math.min(10000,start+30000-now())),detail:'full'});
        if (!owns(reply) || reply.status === 'confirmed' && current()?.commandId !== after) stale();
        latest = reply;
        return reply;
      };
      const result = await runMapPlan({plan,initial,send,map:current,
        ...(resume && {startIndex:saved.index,choice:{after:body.after,ref:body.ref}})});
      if (resume) result.steps = [...saved.steps,...result.steps];
      if (result.status === 'choice-required') {
        const check = await readHead();
        if (check.taskId !== head.taskId || check.version !== head.version ||
            result.after !== after || current()?.commandId !== after || signal?.aborted) stale();
        const {pageId,pageVersion} = latest;
        if (choices.size >= 32) choices.delete(choices.keys().next().value);
        choices.set(id,{...head,after,plan,pageId,pageVersion,steps:structuredClone(result.steps),index:result.nextIndex,
          refs:result.choices.map(c=>c.ref),expires:now()+120000});
      }
      return {id,taskId:head.taskId,...result,after,elapsedMs:now()-start,
        next:result.verified ? 'review-evidence' : result.status === 'choice-required' ? 'choose' : 'inspect-do-not-replay'};
    } finally { running.delete(id); }
  }
  return {execute,forget};
}
