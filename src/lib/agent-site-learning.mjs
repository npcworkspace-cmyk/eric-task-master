import { randomUUID } from 'node:crypto';
import { cleanInformationURL } from './agent-public-url.mjs';

const capacity = 128, lifetime = 7 * 24 * 60 * 60 * 1000;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const unchanged = Symbol('unchanged');
const maxAdditional = 6; // Original + first replay stay pinned.
function semantic(row) {
  const votes = row.approach?.reviews;
  if (!Array.isArray(votes) || !votes.length || votes.length>2+maxAdditional ||
    new Set(votes.map(v=>v?.task)).size!==votes.length || new Set(votes.map(v=>v?.receipt)).size!==votes.length ||
    !votes.every(v=>
    ['accepted','rejected'].includes(v?.verdict) && hash(v.task) && hash(v.receipt) &&
    boundEntrance(row,row.approach,v.task,v.receipt))) return {};
  const rejected = votes.filter(v => v.verdict === 'rejected').length;
  return { review:rejected ? 'rejected' : 'accepted', reviews:{accepted:votes.length-rejected,rejected} };
}

// A direct read can validate the destination without proving how it was reached.
// Legacy rows lacking an independent path receipt remain advisory candidates.
function replayedApproach(row) {
  return hash(row.approach?.replayTask) && hash(row.approach.replayReceipt) &&
    row.approach.replayTask !== row.task && row.approach.replayReceipt !== row.receipt;
}

function sameEntrance(row,approach) {
  return row.role==='heading' && row.approach && approach &&
    ['goalHash','pageHash','nameHash'].every(k=>row.approach[k]===approach[k]);
}

function boundEntrance(row,approach,task,receipt) {
  const extra=row.approach?.additional;
  return sameEntrance(row,approach) && (row.task===task && row.receipt===receipt ||
    row.approach.replayTask===task && row.approach.replayReceipt===receipt ||
    Array.isArray(extra) && extra.length<=maxAdditional && extra.some(p=>p?.task===task && p.receipt===receipt));
}

function measured(m) {
  return Number.isSafeInteger(m?.elapsedMs) && m.elapsedMs>=0 && m.elapsedMs<=300000 &&
    Number.isSafeInteger(m.checks) && m.checks>=1 && m.checks<=48;
}

// Only compare complete, independently reviewed traversals. A shared suffix
// from another operation must not make a repaired path look cheaper or safer.
function scorePath(members) {
  const samples=[];
  const chain=members[0].approach.chain?.id;
  for (const {task} of members[0].approach.reviews) {
    const parts=members.map(row=>row.approach.reviews.find(v=>v.task===task && v.chain===chain)?.metrics);
    if (parts.every(measured)) samples.push(parts);
  }
  const accepted=samples.length;
  if (!accepted) return;
  const sum=key=>samples.flat().reduce((total,p)=>total+p[key],0);
  const checks=sum('checks'), elapsedMs=sum('elapsedMs');
  // A rejection is a veto, never a small penalty. Smooth the endorsement
  // rate to avoid equating one positive result with a well-travelled route.
  const failures=new Set(members.flatMap(r=>r.approach.misses || []).filter(hash)).size;
  const cost=(elapsedMs+100*checks)*(accepted+failures+2)/(accepted*(accepted+1));
  return {accepted,failures,checks:Math.round(checks*100/accepted)/100,elapsedMs:Math.round(elapsedMs/accepted),cost};
}

// A complete probe can cover a large document even when the independent
// opening preview is cropped. Never infer uniqueness from that preview.
function currentItems(reply, options, siteSkillScene) {
  const scene = reply?.result?.observation || reply?.result;
  if (!scene || reply.status !== 'confirmed' || !reply.pageId || !reply.pageVersion || reply.fullReceiptRequired ||
      reply.needsDecision || reply.identityStatus?.warning || reply.identityStatus && reply.identityStatus.scope !== 'profile' ||
      ['url','pageId','pageVersion'].some(key => scene[key] !== undefined && scene[key] !== reply[key]) ||
      scene.warning || scene.loading || scene.delta || scene.accessBarrier || scene.blockerPanel ||
      scene.blockers?.includes('dialog') || scene.stability && scene.stability.state !== 'stable' ||
      scene.ambiguous || scene.containerRef || scene.diagnosticScope || scene.partialSearch || scene.probeContinuation ||
      options.scope || options.scopes || options.ref || options.offset || options.fields || options.within ||
      options.baselineId || options.pageIds) return [];
  if (!scene.search) return siteSkillScene(reply, options)?.items || [];
  const { from, to, total } = scene.search;
  if (from !== 0 || !Number.isSafeInteger(total) || total < 1 || to !== total || scene.partialSearch !== false) return [];
  if (!scene.matches) return !scene.continuation && scene.items?.length === 1 && scene.matchedInWindow === 1 ? scene.items : [];
  if (!scene.items && scene.continuation) return [];
  const unique = new Map();
  for (const group of scene.matches) {
    if (!group.recommended || group.ambiguous || group.truncated || group.candidates?.length !== group.count) continue;
    const target = group.candidates.find(item => item.ref === group.recommended);
    if (target?.match !== 'exact' || group.candidates.some(other => other !== target &&
        other.role === target.role && other.match === 'exact')) continue;
    unique.set(target.ref, { ...target, name: target.label });
  }
  return [...unique.values()];
}

export function createSiteLearning(store, { now, siteSkillScene, usable, cleanRouteUrl, hashSiteSkillName, roles, fail }) {
  const digest = (...values) => hashSiteSkillName(JSON.stringify(values));
  // No disk write for a healthy replay. Only an explicit later review can
  // attach one of these independently witnessed proof pairs to its rule.
  const pending=new Map();
  function page(raw) {
    try {
      const url = new URL(raw);
      if (raw.length <= 4096 && cleanInformationURL(raw) && cleanRouteUrl(url) &&
          !/@|redacted/iu.test(decodeURIComponent(url.pathname))) return url;
    } catch { /* Do not persist noncanonical or unreadable URLs. */ }
  }
  function recent(state) {
    if (state.schemaVersion !== 1 || !Array.isArray(state.rules)) throw Error('Invalid Site Skill store');
    const time = now();
    return (Array.isArray(state.learned) ? state.learned : []).slice(-capacity).filter(row =>
      Number.isSafeInteger(row?.at) && row.at <= time && row.at > time - lifetime &&
      /^site_auto_[a-f0-9]{32}$/u.test(row.ruleId) && roles.has(row.role) &&
      [row.site, row.owner, row.pageHash, row.nameHash, row.task, row.receipt].every(hash) &&
      (row.status !== 'active' || hash(row.replayTask) && hash(row.replayReceipt) &&
        row.replayTask !== row.task && row.replayReceipt !== row.receipt));
  }
  function view(row, site) {
    return { ruleId:row.ruleId, status:row.status, ...semantic(row), autoLearn:true, scope:'private', site, pageHash:row.pageHash,
      recipe:{ operation:'read-text', locator:{ role:row.role, nameHash:row.nameHash } } };
  }
  function list(state, site, profileId, candidates) {
    const owner = digest('owner',profileId), host = digest('site',site);
    return recent(state).filter(row => row.site === host && row.owner === owner &&
      (row.status === 'active' || candidates && row.status === 'candidate')).map(row => view(row, site));
  }

  // Check and transition in the same serialized update. A replay, an unrelated
  // failure or a healthy active match must not rewrite the file or extend TTL.
  async function transition(change) {
    try {
      await store.update(state => {
        const rows = recent(state);
        const next = change(rows);
        if (!next) throw unchanged;
        state.learned = [...rows.filter(r => r !== next).slice(1-capacity), next];
      });
    } catch (error) { if (error !== unchanged) throw error; }
  }

  async function evolve(proof, site, locator, raw, approach) {
    const url = page(raw);
    let result = { status:'ignored', changed:false };
    if (!url || url.hostname !== site) return result;
    const pageHash = hashSiteSkillName(raw), owner = digest('owner',proof.profileId), host = digest('site',site);
    const task = digest('task',proof.taskId), receipt = digest('receipt',proof.receiptId);
    await transition(rows => {
      const matching = rows.filter(r => r.owner === owner && r.site === host && r.pageHash === pageHash &&
        r.role === locator.role && r.nameHash === locator.nameHash);
      // A second intent can reach the very same heading. Its success cannot
      // promote, erase or override another intent's reviewed entrance.
      const direct=matching.find(r=>!r.approach && !r.retiredGoal);
      const live=r=>r && ['active','candidate'].includes(r.status);
      const paths=approach && matching.filter(r=>r.approach?.goalHash===approach.goalHash ||
        r.retiredGoal===approach.goalHash);
      let row = approach ? paths.find(r=>sameEntrance(r,approach)) || paths[0] : direct || matching[0];
      // Only an already endorsed destination can acquire an alternate
      // entrance. Keep it invisible until an independent review binds it.
      const alternate=proof.outcome==='verified' && approach && row && !sameEntrance(row,approach) &&
        paths.some(r=>live(r) && semantic(r).review==='accepted');
      if (alternate) {
        if (paths.length>=8 || paths.some(r=>r.task===task || r.replayTask===task ||
            r.approach?.replayTask===task || r.approach?.additional?.some(p=>p.task===task))) return;
        row=undefined;
      }
      if (proof.outcome==='failed' && !live(row)) row=matching.find(live);
      if (approach && !row && direct) {
        // A heading-only lesson has no entrance receipt. Do not graft an
        // entrance onto it, nor treat a direct read as a path traversal.
        if (locator.role!=='heading' || proof.outcome==='failed') row=direct;
        else if (!live(direct) || direct.task===task ||
          direct.replayTask===task) return;
      }
      if (row && !live(row)) return;
      const response=changed=>{
        result={ ruleId:row.ruleId, status:row.status, changed, ...semantic(row) };
        if(proof.outcome==='verified' && result.review!=='rejected' && boundEntrance(row,approach,task,receipt))
          Object.defineProperty(result,'bound',{value:true});
      };
      if (row) response(false);
      if (pending.has(receipt) || rows.some(r => r.receipt === receipt || r.replayReceipt === receipt ||
          r.approach?.replayReceipt === receipt || r.failure === receipt ||
          r.approach?.additional?.some(p=>p.receipt===receipt))) return;
      if (proof.outcome === 'failed') {
        if (!row) return;
        // An exact missing heading invalidates all entrances to that same
        // destination, not just the oldest of the matching private rows.
        for (const r of matching) if (live(r)) {
          r.status='invalidated';
          r.failure=receipt;
        }
      } else if (!row) {
        row = { ruleId:'site_auto_' + randomUUID().replaceAll('-',''), owner, site:host, pageHash,
          ...locator, task, receipt, status:'candidate', ...(approach && { approach }), ...(alternate && {pendingAlias:true}) };
      } else {
        if (row.task === task || row.replayTask===task || row.approach?.replayTask === task ||
            approach && row.retiredGoal) return;
        // Do not add a path to existing lessons. Conflicting independent
        // routes retire the suggestion; the final read remains valid.
        if (row.approach && approach) {
          if (semantic(row).review==='rejected') return;
          if (['goalHash','pageHash','nameHash'].some(k => row.approach[k] !== approach[k])) {
            row.retiredGoal=row.approach.goalHash;
            delete row.approach;
          } else if (!replayedApproach(row)) {
            row.approach.replayTask = task;
            row.approach.replayReceipt = receipt;
          } else {
            if (semantic(row).review==='accepted' && (row.approach.chain || row.approach.reviews.some(v=>measured(v.metrics))) &&
                !row.approach.additional?.some(p=>p.task===task) &&
                ![...pending.values()].some(p=>p.ruleId===row.ruleId && p.task===task)) {
              if (pending.size>=64) pending.delete(pending.keys().next().value);
              pending.set(receipt,{ruleId:row.ruleId,task});
              Object.defineProperty(result,'bound',{value:true});
            }
            return;
          }
          result.changed = true;
        }
        if (row.status === 'active') {
          if(result.changed) response(true);
          return result.changed ? row : undefined;
        }
        row.status = 'active';
        row.replayTask = task;
        row.replayReceipt = receipt;
      }
      row.at = now();
      response(true);
      return row;
    });
    return result;
  }

  async function hints({ profileId, reply, options = {} }) {
    const url = page(reply?.url);
    if (!profileId || !url) return [];
    const items = currentItems(reply, options, siteSkillScene);
    if (!items.length) return [];
    const current = new Map();
    for (const item of items) {
      if (!roles.has(item.role) || typeof item.name !== 'string' || !item.name.trim()) continue;
      const key = item.role + ':' + hashSiteSkillName(item.name);
      current.set(key, current.has(key) ? null : item);
    }
    const pageHash = hashSiteSkillName(url.href);
    const rules = await store.project(state => list(state, url.hostname, profileId, true));
    const hints = [];
    for (const rule of rules.reverse().sort((a,b)=>Number(b.status==='active')-Number(a.status==='active'))) {
      if (rule.pageHash !== pageHash) continue;
      const { role, nameHash } = rule.recipe.locator;
      const item = current.get(role + ':' + nameHash);
      if (!usable(item) || !item.ref || item.dataPrivate || Object.hasOwn(item, 'data-private') ||
          item.name.length > 160 || /…|@|redacted|[\p{Cc}\p{Cf}]/iu.test(item.name) ||
          reply.siteWarnings?.some(w => w.ref === item.ref)) continue;
      hints.push({ ruleId:rule.ruleId, status:rule.status, scope:'private', match:'learned-read',
        operation:'read-text', currentTarget:{role, name:item.name, ref:item.ref}, requiresVerification:true, verified:false });
      current.delete(role+':'+nameHash);
      if (hints.length === 4) break;
    }
    return hints;
  }

  async function rollback(ruleId, profileId) {
    const owner = digest('owner',profileId);
    let result;
    await transition(rows => {
      const row = rows.find(r => r.ruleId === ruleId && r.owner === owner && ['active','candidate'].includes(r.status));
      if (!row) return;
      row.status = 'rolled-back';
      row.at = now();
      result = {ruleId, scope:'private', status:row.status, autoLearn:true};
      return row;
    });
    return result;
  }

  // An observed wrong destination suspends this path without converting
  // technical trouble into a semantic rejection or extending its lifetime.
  async function miss({profileId,taskId},source) {
    if (!profileId || !taskId) return;
    await transition(rows=>{
      if (source.shortcutChain) {
        const members=chainMembers(rows.filter(r=>r.owner===digest('owner',profileId) &&
          r.approach?.goalHash===source.goalHash && ['active','candidate'].includes(r.status)),
          rows.find(r=>r.ruleId===source.ruleId)?.approach?.chain || {});
        const first=members?.[0], a=first?.approach;
        if (!a || a.chain.id!==source.shortcutChain || first.ruleId!==source.ruleId ||
            a.pageHash!==source.pageHash || members.at(-1).pageHash!==source.destinationHash ||
            !hash(source.nameHash) || a.nameHash===source.nameHash || a.failedShortcuts?.includes(source.nameHash)) return;
        a.failedShortcuts=[...(a.failedShortcuts || []).slice(-7),source.nameHash];
        return first;
      }
      const row=rows.find(r=>r.ruleId===source.ruleId && r.owner===digest('owner',profileId) &&
        r.pageHash===source.destinationHash && sameEntrance(r,source));
      if (!row || !['active','candidate'].includes(row.status) || semantic(row).review!=='accepted') return;
      const a=row.approach, task=digest('task',taskId);
      if (a.suspendedAt!==undefined || a.misses?.includes(task) || a.reviews.some(r=>r.task===task)) return;
      a.misses=[...(a.misses || []).slice(-7),task];
      a.suspendedAt=now();
      return row;
    });
  }

  function vote(rows, {proof,site,locator,raw,approach,tokens,metrics,observedAt}, verdict,whole=false) {
    const owner=digest('owner',proof.profileId), host=digest('site',site);
    const task=digest('task',proof.taskId), receipt=digest('receipt',proof.receiptId);
    const fresh=pending.get(receipt);
    const row=rows.find(r=>r.owner===owner && r.site===host && r.pageHash===hashSiteSkillName(raw) &&
      r.role===locator.role && r.nameHash===locator.nameHash && ['active','candidate'].includes(r.status) &&
      (boundEntrance(r,approach,task,receipt) || fresh?.task===task && fresh.ruleId===r.ruleId &&
        sameEntrance(r,approach) && semantic(r).review==='accepted'));
    if (!row || page(raw)?.hostname!==site)
      fail('No matching learned route receipt.', 'SITE_REVIEW_NOT_BOUND',409);
    const votes=row.approach.reviews ??= [];
    const prior=votes.find(v=>v.task===task || v.receipt===receipt);
    if (prior && (prior.verdict!==verdict || prior.task!==task || prior.receipt!==receipt))
      fail('This route receipt already has a different verdict.', 'SITE_REVIEW_CONFLICT',409);
    if (!prior) {
      if (verdict==='accepted' && row.approach.suspendedAt!==undefined) {
        if (!Number.isSafeInteger(observedAt) || observedAt<=row.approach.suspendedAt ||
            row.approach.misses?.includes(task) || row.approach.chain && !whole)
          fail('A fresh verified traversal is required.', 'SITE_REVIEW_NOT_BOUND',409);
        delete row.approach.suspendedAt;
      }
      if (!boundEntrance(row,approach,task,receipt)) {
        const extra=row.approach.additional ??= [];
        if (extra.length===maxAdditional) {
          const removed=extra.shift();
          const index=votes.findIndex(v=>v.receipt===removed.receipt);
          if (index<0) fail('Incomplete route history.', 'SITE_REVIEW_NOT_BOUND',409);
          votes.splice(index,1);
        }
        extra.push({task,receipt});
      }
      votes.push({task,receipt,verdict,...(measured(metrics) && {
        metrics:{elapsedMs:metrics.elapsedMs,checks:metrics.checks}})});
      delete row.pendingAlias;
    }
    if (!prior && verdict==='accepted' && Array.isArray(tokens) && tokens.length>0 &&
        tokens.length<=24 && tokens.every(hash)) row.approach.concepts=[...tokens];
    return {row,entry:prior || votes.at(-1),result:{ruleId:row.ruleId,scope:'private',status:row.status,...semantic(row),changed:!prior}};
  }

  async function review(input,verdict) {
    let result;
    await transition(rows=>{
      const voted=vote(rows,input,verdict);
      result=voted.result;
      return result.changed ? voted.row : undefined; // ratings never extend a technical proof's lifetime
    });
    pending.delete(digest('receipt',input.proof.receiptId));
    return result;
  }

  const chainId=rows=>'site_chain_'+digest('chain',...rows.map(r=>r.ruleId)).slice(0,32);
  function joined(rows) {
    return rows.every((r,i)=>!i || r.approach.pageHash===rows[i-1].pageHash) &&
      new Set([rows[0].approach.pageHash,...rows.map(r=>r.pageHash)]).size===rows.length+1;
  }

  // A new contiguous, fully reviewed trace may replace one label. Never
  // splice a new start, end, goal, title or sequence into an accepted chain.
  function repair(rows,members,id,parts) {
    const conflict=()=>fail('A reviewed route conflicts with this path.', 'SITE_REVIEW_CONFLICT',409);
    const old=members.find(r=>r.approach.chain && r.approach.chain.id!==id)?.approach.chain;
    if (!old) return;
    const first=members[0];
    const previous=chainMembers(rows.filter(r=>r.owner===first.owner && r.site===first.site &&
      r.approach?.goalHash===first.approach.goalHash && ['active','candidate'].includes(r.status)),old);
    if (previous?.length!==members.length) conflict();
    const changed=previous.filter((r,index)=>r!==members[index]);
    if (changed.length!==1) conflict();
    const [prior]=changed, index=prior.approach.chain.index, next=members[index];
    // A different choice is not a rename. Only the Manager's complete
    // source inventory can prove that the previous entrance was absent.
    // It is used here only; do not persist this page's other labels.
    const names=parts[index].sourceNames;
    if (!Array.isArray(names) || !names.every(hash) || !names.includes(next.approach.nameHash) ||
        names.includes(prior.approach.nameHash)) conflict();
    if (next.approach.chain || prior.pageHash!==next.pageHash || prior.nameHash!==next.nameHash ||
        prior.approach.pageHash!==next.approach.pageHash || prior.approach.nameHash===next.approach.nameHash)
      conflict();
    prior.status='superseded';
    for(const member of members) delete member.approach.chain;
  }

  async function reviewChain(parts) {
    const first=parts[0], origin=page(first.raw)?.origin, length=parts.length;
    if (!origin || parts.some(p=>p.proof.taskId!==first.proof.taskId || p.proof.profileId!==first.proof.profileId ||
        p.approach.goalHash!==first.approach.goalHash || page(p.raw)?.origin!==origin) ||
        new Set(parts.map(p=>p.proof.receiptId)).size!==length)
      fail('Expected distinct reads in one private browsing task.', 'SITE_REVIEW_NOT_BOUND',409);
    // JsonStore commits a single draft, so a late conflict discards every vote.
    let result;
    try {
      await store.update(state=>{
        const rows=recent(state);
        const votes=parts.map(p=>vote(rows,p,'accepted',true));
        const members=votes.map(v=>v.row), id=chainId(members);
        if (!joined(members)) fail('The reviewed pages are not contiguous.', 'SITE_REVIEW_NOT_BOUND',409);
        repair(rows,members,id,parts);
        const rules=votes.map(({row,entry,result},index)=>{
          const prior=row.approach.chain;
          if (result.review!=='accepted' || prior && (prior.id!==id || prior.index!==index || prior.length!==length))
            fail('A reviewed route conflicts with this path.', 'SITE_REVIEW_CONFLICT',409);
          row.approach.chain={id,index,length};
          entry.chain=id;
          return {...result,changed:result.changed || !prior};
        });
        result={scope:'private',review:'accepted',chain:{id,length},rules,changed:rules.some(r=>r.changed)};
        if (!result.changed) throw unchanged;
        state.learned=rows;
      });
    } catch (error) { if (error!==unchanged) throw error; }
    for (const p of parts) pending.delete(digest('receipt',p.proof.receiptId));
    return result;
  }

  function chainMembers(rows,chain) {
    const {id,length}=chain;
    if (![2,3].includes(length)) return;
    const members=rows.filter(r=>r.approach.chain?.id===id)
      .sort((a,b)=>a.approach.chain.index-b.approach.chain.index);
    if (members.length===length && id===chainId(members) && joined(members) &&
      members.every((r,i)=>r.approach.chain.index===i && r.approach.chain.length===length &&
        semantic(r).review==='accepted')) return members;
  }

  function intact(rows,chain) {
    const members=chainMembers(rows,chain);
    return members?.every((r,index)=>!rows.some(other=>other!==r &&
      other.approach.pageHash===r.approach.pageHash && (other.approach.nameHash===r.approach.nameHash ||
        semantic(other).review!=='rejected' && (index!==0 || semantic(other).review!=='accepted'))));
  }

  function privateRoutes(profileId,site,state) {
    const owner = digest('owner',profileId), host = digest('site',site);
    return recent(state).filter(row => row.owner === owner && row.site === host &&
      ['active','candidate'].includes(row.status) && !row.pendingAlias && row.approach?.suspendedAt===undefined && hash(row.approach?.goalHash) &&
      hash(row.approach.pageHash) && hash(row.approach.nameHash));
  }

  function approaches(profileId, site, goalHash, pageHash, discover = false) {
    return store.project(state => rankRoutes(state, profileId, site, goalHash, pageHash, discover));
  }

  function rankRoutes(state, profileId, site, goalHash, pageHash, discover) {
    const rows=privateRoutes(profileId,site,state).filter(r=>r.approach.goalHash===goalHash);
    const sources=rows.filter(r=>r.approach.pageHash===pageHash);
    const denied=sources.filter(r=>semantic(r).review==='rejected');
    const candidates=sources.filter(r=>!denied.some(other=>other.approach.nameHash===r.approach.nameHash) &&
      (!r.approach.chain || chainMembers(rows,r.approach.chain)));
    let competition, selected=candidates;
    if (candidates.length>1) {
      const ranked=[];
      for (const row of candidates) {
        const chain=row.approach.chain;
        if (semantic(row).review!=='accepted' || chain && (chain.index!==0 || !intact(rows,chain)) ||
            ranked.some(other=>other.row.approach.nameHash===row.approach.nameHash)) break;
        const score=scorePath(chain ? chainMembers(rows,chain) : [row]);
        if (!score) break;
        ranked.push({row,...score});
      }
      ranked.sort((a,b)=>a.cost-b.cost);
      if (ranked.length===candidates.length && ranked[0].cost<ranked[1].cost) {
        const {row,accepted,failures,checks,elapsedMs}=ranked[0];
        competition={routes:ranked.length,accepted,checks,elapsedMs,...(failures && {failures})};
        selected=[row];
      } else if (candidates.some(r=>r.approach.chain && !intact(rows,r.approach.chain))) selected=[];
      // Otherwise return all tied/insufficiently evidenced paths. The tracker
      // requires exactly one, and must not fall back to another goal's hints.
    }
    return [...denied,...selected].flatMap(row=>{
      const chain=row.approach.chain, grade=semantic(row);
      // A broken chain cannot silently fall back to an endorsed single hop.
      // Negative feedback, on the other hand, must still block that entrance.
      if (chain && grade.review!=='rejected' && !intact(rows,chain)) return [];
      let shortcut;
      if (discover && chain?.index===0 && grade.review==='accepted' && selected.length===1) {
        const end=chainMembers(rows,chain).at(-1);
        // Also exclude a suspended, pending, rejected or withdrawn direct
        // entrance. It must not be reintroduced as a new discovery.
        const known=recent(state).filter(r=>r.owner===row.owner && r.site===row.site &&
          r.approach?.goalHash===goalHash && r.approach.pageHash===pageHash);
        if (!known.some(r=>r.pageHash===end.pageHash))
          shortcut={destinationHash:end.pageHash,titleHash:end.nameHash,
            excluded:[...known.map(r=>r.approach.nameHash),...(row.approach.failedShortcuts || [])]};
      }
      return [{nameHash:row.approach.nameHash,ruleId:row.ruleId,...grade,
        ...(shortcut && {shortcut}),
        ...(competition && grade.review==='accepted' && {competition}),
        ...(grade.review==='accepted' && {destinationHash:row.pageHash,titleHash:row.nameHash}),
        ...(chain && grade.review==='accepted' && {chain:{id:chain.id,index:chain.index,length:chain.length,destinationHash:row.pageHash}}),
        status:row.status === 'active' && replayedApproach(row) ? 'active' : 'candidate'}];
    });
  }

  // Redacted, owner-local signals only. Never transfer a review, receipt,
  // route ID or destination to another question.
  function neighbors(profileId,site,pageHash,state) {
    const goals=new Map();
    for (const row of privateRoutes(profileId,site,state)) {
      const key=row.approach.goalHash;
      if (!goals.has(key)) goals.set(key,[]);
      goals.get(key).push(row);
    }
    const result=[];
    for (const [goalHash,rows] of goals) {
      const sources=rows.filter(r=>r.approach.pageHash===pageHash);
      if (sources.length!==1) continue;
      const [row]=sources;
      const {nameHash,concepts,chain}=row.approach;
      if (row.role!=='heading' || semantic(row).review!=='accepted' || chain && !intact(rows,chain) ||
          !Array.isArray(concepts) || !concepts.length || concepts.length>24 || !concepts.every(hash)) continue;
      result.push({goalHash,concepts:[...concepts],nameHash});
    }
    return result;
  }

  async function shortcutTarget(profileId,goal,raw) {
    const source=page(raw);
    if (!source) return;
    const pageHash=hashSiteSkillName(source.href);
    const paths=await approaches(profileId,source.hostname,hashSiteSkillName(goal),pageHash,true);
    const target=paths.find(r=>r.shortcut)?.shortcut;
    if (target) return {pageHash,destinationHash:target.destinationHash};
  }

  return { evolve, list, hints, rollback, approaches, review, reviewChain, neighbors, miss, shortcutTarget };
}
