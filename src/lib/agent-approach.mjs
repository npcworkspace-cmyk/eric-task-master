import { createHash } from 'node:crypto';
import { hashSiteSkillName as hash } from './agent-site-skills.mjs';
import { cleanInformationURL, uniqueEntrance } from './agent-public-url.mjs';
import { articleHeading } from './agent-intent.mjs';
import { sameDocument } from './operations-actions.mjs';

// In addition to each independently validated entrance, verify the whole
// prefix. Never stitch two valid reads across a detour or a tab replacement.
export function contiguousApproaches(commands,path,parts) {
  const start=commands[0]?.reply;
  if (!cleanInformationURL(start?.url)) return false;
  const origin=new URL(parts[0]?.url || start.url).origin;
  let previous, index=0, arrived=false;
  for (const {commandId,envelope,reply:r} of commands) {
    const scene=r?.result;
    if (!scene || !cleanInformationURL(r.url,origin) || !r.pageId || r.pageId!==start.pageId || !r.pageVersion ||
        r.commandId!==commandId || r.status!=='confirmed' || r.fullReceiptRequired || r.needsDecision ||
        r.identityStatus?.warning || r.manualLock || r.unresolvedActionCount || r.storageFailure ||
        scene.newTabs?.length || scene.omittedTabs || scene.readiness?.state==='blocked' ||
        [scene,scene.observation].some(s=>s && (s.accessBarrier || s.blockerPanel || s.restricted ||
          s.warning || s.blockers?.includes('dialog')))) return false;
    const {kind,payload}=envelope;
    const action=kind==='batch' && payload.actions?.length===1 && payload.actions[0];
    if (kind==='batch' && (!action || action.effect!==false || action.pageId || action.transport || action.interaction))
      return false;
    if (!previous) {
      if (commandId!=='open-page' || action?.type!=='navigate' || !cleanInformationURL(action.value,origin)) return false;
    } else if (action?.type==='click') {
      const hop=parts[index];
      if (arrived || !hop || hop.url!==r.url || hop.approach.pageHash!==hash(previous.url)) return false;
      arrived=true;
    } else {
      if (r.url!==previous.url || !sameDocument(previous.pageVersion,r.pageVersion)) return false;
      if (arrived && action?.type==='read' && commandId===path[index]) {
        arrived=false;
        index++;
      } else if (arrived) {
        // Only a read already proven by the single-hop audit may precede
        // a re-extraction. Never whitelist arbitrary intervening reads.
        if (action?.type==='read' && commandId===parts[index].recheckedRead) {
          previous=r;
          continue;
        }
        if (kind!=='extract' || payload.mode!=='article' || payload.publicOnly!==true) return false;
      } else if (kind!=='find' || payload.role!=='link') {
        if (!payload.browse || !['scroll','hover'].includes(action?.type) || !action.target?.ref ||
            envelope.pageId!==previous.pageId || envelope.pageVersion!==previous.pageVersion) return false;
      }
    }
    previous=r;
  }
  return !arrived && index===path.length;
}

const named = item => item.role === 'link' && item.name && item.name.length <= 160 &&
  item.ref && !item.disabled && !item.private && !item.sensitive && !item.dataPrivate &&
  (!item.pointer || item.pointer==='offscreen') && item.sameOriginLink===true && item.nameExact !== false &&
  !item.nameRange && !item.nameContinuation && !/…|redacted|@|[\p{Cc}\p{Cf}]/iu.test(item.name.replace(/[\n\r\t]/gu,' '));

// Keep only a short-lived byte-exact fingerprint, not normalized labels or
// actual page content. Partial pages cannot prove cross-revision stability.
function articleDigest(payload,reply) {
  const s=reply.result;
  if (payload.mode!=='article' || payload.publicOnly!==true || (payload.selector??'body')!=='body' ||
      payload.offset || s.offset || s.nextOffset || s.truncated || !Array.isArray(s.records) ||
      !s.records.some(r=>r.type==='text' && r.text?.trim()) ||
      s.records.some(r=>/redacted|text omitted/iu.test(r.text))) return;
  return createHash('sha256').update(JSON.stringify([reply.url,reply.title,payload,s])).digest('hex');
}

function headingRead(envelope,reply,prev) {
  const {payload,pageId,pageVersion}=envelope, action=payload.actions?.[0], proof=reply.readProof;
  const read=reply.result.actions?.[0], name=action?.target?.name;
  return envelope.kind==='batch' && payload.browse && payload.actions?.length===1 && action?.type==='read' &&
    action.effect===false && action.target?.role==='heading' && Object.keys(action.target).length===2 &&
    !action.pageId && !action.interaction && !action.expected && !action.transport &&
    typeof name==='string' && hash(name)===prev.heading && pageId===prev.pageId && pageVersion===prev.version &&
    proof?.outcome==='verified' && proof.pageId===pageId && proof.pageVersion===pageVersion &&
    proof.origin===new URL(reply.url).origin && proof.actionId===action.actionId && action.actionId &&
    reply.result.actions?.length===1 && read?.actionId===action.actionId && read.text===name;
}

function laterRevision(before,after) {
  if (!sameDocument(before,after) || before.split(':')[0]!==after.split(':')[0]) return false;
  const a=Number(before.split(':').at(-1)), b=Number(after.split(':').at(-1));
  return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a>=0 && b>a;
}

// Bounded, per-Manager scratch space, never a replay queue. Sources are
// current-version native links; the read itself still needs a sealed proof.
export function createApproachTracker() {
  const recent = new Map();
  return async function track(id, context, command, reply, skills) {
    const prev = recent.get(id);
    recent.delete(id);
    const { kind, payload } = command.envelope;
    const url = cleanInformationURL(reply.url) && new URL(reply.url);
    if (!url || !context?.autoLearn || !context.goal?.trim() || reply.status !== 'confirmed' ||
        reply.fullReceiptRequired || reply.needsDecision || reply.identityStatus?.warning ||
        reply.manualLock || reply.storageFailure || reply.unresolvedActionCount ||
        !reply.pageId || !reply.pageVersion || command.envelope.authorizationVersion !== context.version) return;
    const goalHash = hash(context.goal), pageHash = hash(url.href);
    const save = fields => {
      if (recent.size >= 64) recent.delete(recent.keys().next().value);
      recent.set(id, {pageId:reply.pageId, version:reply.pageVersion, goalHash, pageHash,
        step:command.commandId,task:command.learningTask,
        at:Date.now(), auth:context.version, ...fields});
    };
    const same = prev && command.learningTask && prev.task===command.learningTask && prev.step===command.previousStep &&
      prev.auth === context.version && prev.pageId === reply.pageId && prev.goalHash === goalHash &&
      Date.now()>=prev.at && Date.now()-prev.at < 60000;
    const scene = reply.result;
    if (!scene || scene.restricted || scene.warning || scene.accessBarrier || scene.blockerPanel ||
        scene.observation?.accessBarrier || scene.observation?.blockerPanel || scene.observation?.warning ||
        scene.newTabs?.length || scene.omittedTabs || scene.loading || scene.readiness?.state==='blocked' ||
        scene.blockers?.includes('dialog') || scene.observation?.blockers?.includes('dialog')) return;
    if (kind === 'find' && payload.role === 'link') {
      if (['pageId','pageVersion','url'].some(k=>scene[k]!==undefined && scene[k]!==reply[k]) ||
          scene.warning || scene.accessBarrier || payload.within || payload.scope ||
          !scene.search || scene.unreadable || !scene.items?.length) return;
      const discover=payload.directory && !payload.query && !payload.offset && !reply.siteWarnings?.length &&
        scene.items.some(i=>i.destinationHash);
      const learned = await skills.approaches({profileId:context.profileId,site:url.hostname,goalHash,pageHash,discover});
      const denied = new Map(learned.filter(r=>r.review==='rejected').map(r=>[r.nameHash,r]));
      const avoid = [];
      for (const item of scene.items) {
        if (!denied.size || item.role!=='link' || !item.ref || !item.name || item.private || item.sensitive ||
            item.nameRange || item.nameContinuation || item.nameExact===false) continue;
        const entry=denied.get(hash(item.name));
        if (entry) avoid.push({ruleId:entry.ruleId,status:entry.status,review:'rejected',match:'avoid-approach',
          scope:'private',operation:'avoid-link',currentTarget:{role:'link',name:item.name,ref:item.ref},
          requiresVerification:true,verified:false});
      }
      const warnings=avoid.length ? {avoid} : undefined;
      const groups = new Map(), refs=new Set();
      const nameOf = item => item.name?.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');
      for (const row of scene.items) {
        if (row.ref && refs.has(row.ref)) return warnings;
        if (row.ref) refs.add(row.ref);
        const key=nameOf(row);
        if(!groups.has(key))groups.set(key,[]);
        groups.get(key).push(row);
      }
      if (scene.ambiguous || scene.partialSearch !== false || scene.continuation || scene.search.from !== 0 ||
          !Number.isSafeInteger(scene.search.total) || scene.search.total < 1 || scene.search.to !== scene.search.total ||
          scene.blockers?.includes('dialog') || scene.stability && scene.stability.state!=='stable') return warnings;
      const candidates=Array.from(groups.values(),peers=>uniqueEntrance(peers,item=>
        named(item) && !reply.siteWarnings?.some(w=>w.ref===item.ref))).filter(Boolean);
      // Only a visible discovery can supply the source for a learned click.
      // An endorsed offscreen label may guide scrolling, nothing more.
      const links=candidates.filter(item=>!item.pointer).map(item=>({ref:item.ref,nameHash:hash(item.name)}));
      if (links.length) save({links,origin:url.origin});
      if(!learned.length && payload.directory && skills.related && !reply.siteWarnings?.length){
        const hint=await skills.related({profileId:context.profileId,site:url.hostname,pageHash,
          goal:context.goal,items:scene.items});
        if(hint)return {hint};
      }
      const eligible = learned.filter(r=>!denied.has(r.nameHash));
      if (eligible.length !== 1) return warnings;
      const {ruleId,status,nameHash,review,chain,destinationHash,titleHash,competition} = eligible[0];
      const current=candidates.find(i=>(!i.pointer || review==='accepted') && hash(i.name)===nameHash);
      if (current && review==='accepted' && !current.pointer && destinationHash && payload.directory){
        const source=links.find(i=>i.ref===current.ref);
        if (source) source.reviewed={ruleId,destinationHash};
      }
      const end=eligible[0].shortcut;
      let shortcut;
      if (current && discover && end && chain?.index===0 && review==='accepted' && !avoid.length) {
        const matching=scene.items.filter(i=>i.destinationHash===end.destinationHash);
        const item=matching.length===1 && matching[0];
        if (item && !item.pointer && candidates.includes(item) && !end.excluded.includes(hash(item.name))) {
          shortcut={ref:item.ref,name:item.name,destinationHash:end.destinationHash,titleHash:end.titleHash,
            saves:chain.length-1,verified:false,requiresVerification:true};
          const link=links.find(i=>i.ref===item.ref);
          if (link) link.reviewed={ruleId,destinationHash:end.destinationHash,shortcutChain:chain.id};
        }
      }
      if (current) return { ...warnings,...(shortcut && {shortcut}),hint:{
        ruleId,status,...(review && {review}),...(chain && {chain}),...(destinationHash && {destinationHash}),
        ...(titleHash && {titleHash}),...(competition && {competition}),
        match:'approach',scope:'private',operation:current.pointer?'scroll':'inspect-link',
        currentTarget:{role:'link',name:current.name,ref:current.ref,...(current.pointer && {pointer:'offscreen'})},
        requiresVerification:true,verified:false } };
      // An absent label is a checkpoint, not a new target. Do not route
      // around a blocked or ambiguous copy of an entrance that still exists.
      if (chain && review==='accepted' && payload.directory && !payload.query && candidates.length && !avoid.length &&
          scene.items.every(i=>typeof i.name==='string' && !i.nameRange && !i.nameContinuation && i.nameExact!==false) &&
          !reply.siteWarnings?.length && !scene.items.some(i=>i.name && hash(i.name)===nameHash))
        return {gap:{...chain,titleHash}};
      return warnings;
    }
    if (!same) return;
    const action = kind === 'batch' && payload.browse && payload.actions?.length === 1 && payload.actions[0];
    if (prev.recheck) {
      if (prev.pageHash!==pageHash || prev.version!==reply.pageVersion) return;
      if (prev.recheck==='article') {
        if (kind==='extract' && articleDigest(payload,reply)===prev.digest)
          save({at:prev.at,approach:prev.approach,heading:prev.heading,recheck:'read',readId:prev.readId});
      } else if (headingRead(command.envelope,reply,prev)) {
        return {approach:prev.approach,recheckedRead:prev.readId};
      }
      return;
    }
    if (prev.digest && pageHash===prev.pageHash && laterRevision(prev.version,reply.pageVersion) &&
        headingRead(command.envelope,reply,prev)) {
      save({at:prev.at,approach:prev.approach,heading:prev.heading,digest:prev.digest,
        recheck:'article',readId:command.commandId});
      return;
    }
    if (action?.type === 'click' && action.guardLink === true && action.effect === false && action.target?.ref && !action.pageId &&
        !action.modifiers && !action.button && !action.clickCount && !scene.progress && !scene.newTabs?.length &&
        !scene.omittedTabs && command.envelope.pageId === prev.pageId && command.envelope.pageVersion === prev.version && pageHash !== prev.pageHash &&
        prev.origin === url.origin) {
      const link = prev.links?.find(l=>l.ref === action.target.ref);
      if (link?.reviewed && pageHash!==link.reviewed.destinationHash && !scene.delivery && !scene.priorDelivery &&
          !scene.observation?.loading && (!scene.readiness || scene.readiness.state==='ready'))
        return {miss:{...link.reviewed,goalHash,pageHash:prev.pageHash,nameHash:link.nameHash}};
      if (link) save({ at:prev.at,approach:{goalHash,pageHash:prev.pageHash,nameHash:link.nameHash} });
    } else if (prev.approach && pageHash === prev.pageHash && prev.shell &&
        kind==='extract' && payload.mode==='article' && payload.publicOnly===true && !payload.offset &&
        command.envelope.pageId===prev.pageId && command.envelope.pageVersion===prev.version &&
        (reply.pageVersion===prev.version || laterRevision(prev.version,reply.pageVersion)) &&
        scene.records?.some(r=>r.type==='text' && r.text?.trim())) {
      // One locked replacement of a heading-only shell. No old body text
      // travels across revisions. A fresh exact read is still required.
      const title=articleHeading(scene.records,reply.title,context.goal);
      if (title && hash(title.text)===prev.heading)
        save({at:prev.at,approach:prev.approach,heading:prev.heading,digest:articleDigest(payload,reply)});
    } else if (prev.approach && pageHash === prev.pageHash) {
      if (reply.pageVersion===prev.version && action?.type === 'read' && action.target?.role === 'heading' &&
          command.envelope.pageId===prev.pageId && command.envelope.pageVersion===prev.version &&
          prev.heading && hash(action.target.name)===prev.heading) return {approach:prev.approach};
      if (kind==='extract' && payload.mode==='article' && payload.publicOnly===true && scene.records?.length) {
        // Only the first extraction can settle after navigation. A previously
        // populated document must not be stitched to a later revision.
        if(reply.pageVersion!==prev.version && (prev.heading || payload.offset || !laterRevision(prev.version,reply.pageVersion))) return;
        const title=articleHeading(scene.records,reply.title,context.goal);
        const heading=prev.heading || (title && hash(title.text));
        const shell=!prev.heading && !payload.offset && !scene.nextOffset && scene.records.length===1 &&
          scene.records[0].type==='heading';
        if (heading) save({at:prev.at,approach:prev.approach,heading,shell,
          ...(!prev.heading && {digest:articleDigest(payload,reply)})});
      }
    }
  };
}
