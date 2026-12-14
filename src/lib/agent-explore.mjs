import { articleHeading, formatWitnesses, missingFormatEvidence, rankLinks, rankPassages } from './agent-intent.mjs';
import { hashSiteSkillName } from './agent-site-skills.mjs';
import { cleanInformationURL, uniqueEntrance } from './agent-public-url.mjs';
import { sameDocument } from './operations-actions.mjs';
import { redactSensitiveText } from './redaction.mjs';
export { cleanInformationURL };

const normalized = label => label.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');

const unsafe = /\b(?:log ?in|log ?out|sign ?(?:in|out|up)|delete|account|purchase|subscribe|register|download|checkout|pay|donate|contact|install|upload|submit|accept|confirm|password|order now)\b|重置|删除|注销|登录|提交|购买|付款|同意|下载|注册|[\p{Cc}\p{Cf}@…]|redacted/iu;
const safe = r => r.status==='confirmed' && !r.fullReceiptRequired && !r.needsDecision &&
  !r.storageFailure && !r.manualLock && !r.unresolvedActionCount && !r.identityStatus?.warning &&
  !r.result?.accessBarrier && !r.result?.observation?.accessBarrier &&
  !r.result?.newTabs?.length && !r.result?.omittedTabs && !r.result?.observation?.blockerPanel;
const clean = item => item.ref && item.name && item.name.length<=160 && !item.nameRange &&
  !item.nameContinuation && item.nameExact!==false && !item.disabled && !item.private && !item.sensitive && !item.warned;

function permitted(item,hints) {
  return clean(item) && item.role==='link' && item.sameOriginLink===true &&
    (!item.pointer || item.pointer==='offscreen') && !unsafe.test(item.name) &&
    !unsafe.test(normalized(item.name).replace(/[\p{Pd}_./]+/gu,' ')) &&
    !hints.some(h=>h.match==='avoid-approach' && (h.currentTarget?.ref===item.ref ||
      h.currentTarget?.name && normalized(h.currentTarget.name)===normalized(item.name)));
}

// The desktop Agent gets original public labels, not URLs, HTML or instructions.
// A weak match is useful for reasoning but must never dispatch by itself.
export function navigationBrief(goal,items,hints=[]) {
  return directoryCard(goal,items,hints).entries;
}

export function directoryCard(goal,items,hints=[],{focus,offset=0,shortcut}={}) {
  const allowed=items.filter(item=>permitted(item,hints) && /^[a-z]\d+$/u.test(item.ref) &&
    redactSensitiveText(item.name)===item.name);
  const ranked=rankLinks(focus||goal,allowed).map(r=>r.item);
  const body=allowed.filter(i=>['main','article'].includes(i.region) || i.context);
  const nav=allowed.filter(i=>i.region==='navigation');
  const other=allowed.filter(i=>!['navigation','footer','contentinfo'].includes(i.region));
  const pool=[...new Set([...ranked.slice(0,5),...body.slice(0,6),...nav.slice(0,3),
    ...other.slice(0,4),...ranked,...body,...other,...allowed])];
  const entries=[], seen=new Set();
  let size=0, proposal;
  for(const item of pool) {
    const {name,ref,region,context,pointer}=item;
    const key=JSON.stringify([normalized(name),item.window,item.linkKey || ref]);
    if(seen.has(key)) continue;
    seen.add(key);
    if (shortcut && !pointer && ref===shortcut.ref && name===shortcut.name &&
        item.destinationHash===shortcut.destinationHash && shortcut.verified===false && shortcut.requiresVerification)
      proposal={ref,name,saves:shortcut.saves,offset:seen.size-1,requiresVerification:true,verified:false};
    const row={ref,name,...(region&&{region}),...(pointer&&{pointer}),
      ...(context && context.length<=80 && !unsafe.test(context) && redactSensitiveText(context)===context && {context})};
    if(seen.size<=offset || entries.length===16)continue;
    size+=JSON.stringify(row).length+1;
    if(size>2500)continue;
    entries.push(row);
  }
  const to=offset+entries.length;
  // Advice changes order, never the authorized set from the durable receipt.
  if(!focus) {
    const related=hints.filter(h=>h.match==='related-question' && !h.verified && h.requiresVerification);
    const target=related.length===1 && related[0].currentTarget;
    const index=target && entries.findIndex(i=>i.ref===target.ref && i.name===target.name);
    if(target && index>=0)entries.unshift({...entries.splice(index,1)[0],suggestion:'related-question'});
  }
  return {entries,offset,total:seen.size,...(to<seen.size && {nextOffset:to}),...(focus && {focus}),
    ...(proposal && {shortcut:proposal})};
}

// Only the Manager's most recent complete directory may be paged. Re-ranking
// a receipt is not a gesture and cannot change the task's original goal.
export function inspectDirectory(goal,receipt,options={}) {
  const s=receipt.result;
  if(!safe(receipt) || !s?.search || s.search.from!==0 || s.search.to!==s.search.total ||
     s.warning || s.loading || s.unreadable || s.ambiguous || s.partialSearch || s.continuation ||
     s.pageVersion!==receipt.pageVersion || s.pageId!==receipt.pageId || s.url!==receipt.url) return;
  const items=s.items.map(i=>({...i,warned:receipt.siteWarnings?.some(w=>w.ref===i.ref||w.ref===i.revealRef)}));
  return directoryCard(goal,items,receipt.siteSkills,options);
}

// Reusable policy for information requests, not an interpreter for general
// commands. No website identifiers or destination addresses as inputs.
export function chooseEntry(goal, links, hints=[], preferReviewed=false) {
  if (requiresInterpretation(goal)) return {next:'inspect-goal'};
  const allowed = links.filter(item=>permitted(item,hints));
  if(preferReviewed) {
    const reviewed=hints.filter(h=>h.match==='approach' && h.review==='accepted' &&
      ['active','candidate'].includes(h.status) && !h.verified && h.requiresVerification &&
      /^[a-f0-9]{64}$/u.test(h.destinationHash) && (!h.chain || h.chain.destinationHash===h.destinationHash));
    if(reviewed.length===1){
      const hint=reviewed[0];
      const item=allowed.find(i=>i.ref===hint.currentTarget?.ref && i.name===hint.currentTarget?.name);
      if(item && uniqueEntrance(links.filter(i=>i.name && normalized(i.name)===normalized(item.name)),
          i=>permitted(i,hints))===item)
        return {next:item.pointer?'scroll':'inspect-link',target:item,hint};
      return {next:'disambiguate'};
    }
    if(reviewed.length>1)return {next:'disambiguate'};
  }
  const ranked = rankLinks(goal, allowed);
  let [top] = ranked;
  if (!top || top.score<2.5) {
    // Only an explicit semantic endorsement can bridge a vocabulary gap.
    // Never override a conflicting strong match or a changed/duplicate label.
    const endorsed=hints.filter(h=>h.match==='approach' && h.review==='accepted' &&
      ['active','candidate'].includes(h.status) && !h.verified && h.requiresVerification);
    const target=endorsed.length===1 && allowed.find(i=>i.ref===endorsed[0].currentTarget?.ref &&
      i.name===endorsed[0].currentTarget.name && (!i.pointer || i.pointer==='offscreen'));
    if (!target || links.filter(i=>i.name && normalized(i.name)===normalized(target.name)).length!==1)
      return {next:'inspect-navigation'};
    top={item:target,score:Infinity};
  }
  const tied = new Set(ranked.filter(row=>row.score===top.score).map(row=>row.item));
  const ambiguous = links.some(item=>item!==top.item && item.name &&
    (tied.has(item) || normalized(item.name)===normalized(top.item.name)) &&
    (!item.sameOriginLink || !item.linkKey || item.linkKey!==top.item.linkKey || item.window!==top.item.window));
  if (ambiguous) return {next:'disambiguate'};
  const hint = hints.find(h=>h.match==='approach' && ['active','candidate'].includes(h.status) &&
    !h.verified && h.requiresVerification &&
    h.currentTarget?.ref===top.item.ref && h.currentTarget.name===top.item.name);
  return {next:top.item.pointer?'scroll':'inspect-link',target:top.item, ...(hint && {hint})};
}

// A lexical ranker cannot safely resolve negation, exceptions or a sequence
// of instructions. Hand these back to the desktop Agent before navigation.
export const requiresInterpretation = goal =>
  /\b(?:not|never|don['’]t|without|except|avoid|exclude|skip|instead of|before clicking|after clicking)\b|不要|不能|禁止|不准|别点|别打开|排除|避免|除非|除了|不得|无需点击|不点击/iu.test(goal.normalize('NFKC'));

// Preserve the association between a sentence and its own section. Different
// cards can contain identical sentences, so references include a row index.
export function answerEvidence(goal,articles,heading) {
  const rows=articles.flatMap(a=>a.result.records.map((row,index)=>({
    commandId:a.commandId,index,text:row.text,section:row.section,kind:row.type,example:row.example
  }))).filter(r=>r.text && r.text!==heading && r.text.length<700 && r.text.length>2 &&
    !/redacted|text omitted/iu.test(r.text) && r.kind!=='heading');
  const source=rows.filter(r=>r.text.length>18 || r.section || r.example || /\d/u.test(r.text));
  const options=source.map(r=>r.section?r.section+' — '+r.text:r.text);
  const ranked=rankPassages(goal,options);
  const hits=ranked.map(t=>source[options.indexOf(t)]);
  const chosen=(hits.length?hits:source).slice(0,4);
  if (/\b(?:example|command|setting|syntax|format|code|query)\b|示例|语法|代码|命令/iu.test(goal)) {
    const examples=source.filter(r=>r.example);
    const witnesses=formatWitnesses(goal,examples);
    if(witnesses.length) chosen.splice(0,chosen.length,...new Set([...witnesses,...chosen]));
    const tagged=examples.map(r=>(r.section||'')+' '+r.text);
    const rankedExamples=rankPassages(goal,tagged);
    for(const row of (rankedExamples.length?rankedExamples.slice(0,2).map(t=>examples[tagged.indexOf(t)]):examples.slice(0,1))){
      if(chosen.length<6 && !chosen.includes(row))chosen.push(row);
    }
  }
  chosen.length=Math.min(chosen.length,6);
  return {passages:chosen.map(r=>r.text),unranked:!hits.length,
    sources:chosen.map(({commandId,index,section})=>({commandId,index,...(section&&{section})}))};
}

// The caller owns the operation and cleanup. No click on uncertainty or
// retry after dispatch. A passage is a source to check, not a success flag.
export async function exploreInformation(options) {
  if(options.consult!=='unverified' || options.selected && !options.repair) return exploreStep(options);
  let current=options.opened,expected,shortcutOpportunity;
  const visited=new Set([current?.url]), hops=[], trace=[],start=performance.now();
  const send=async cmd=>(current=await options.send(cmd));
  const {repair,selected,...base}=options;
  for(let i=repair?.index??0;i<3;i++) {
    const result=await exploreStep({...base,opened:current,send,expected,...(!expected && {repair,selected})});
    const chain=result.route?.chain;
    if (!i && result.route?.shortcutOpportunity) shortcutOpportunity=result.route.shortcutOpportunity;
    trace.push(...result.trace);
    const done=()=>({...result,trace,elapsedMs:Math.round(performance.now()-start),...(hops.length && {hops}),
      ...(repair && {retainedReadIds:repair.prefix}),
      ...(shortcutOpportunity && result.learnable!==false && result.next==='review-evidence' &&
        i+1===chain?.length && {shortcutOpportunity})});
    if(!chain || result.next!=='review-evidence') return done();
    if(result.learnable===false && i+1<chain.length)
      return {...done(),next:'inspect-content',reason:'PATH_PROOF_INCOMPLETE'};
    if(visited.has(current.url))return {...done(),next:'inspect-arrival',reason:'PATH_CYCLE'};
    visited.add(current.url);
    hops.push({readId:result.readId,articleId:result.articleId,heading:result.heading,ruleIndex:i});
    if(i+1>=chain.length) return done();
    expected={id:chain.id,length:chain.length,index:i+1};
  }
}

async function exploreStep({goal, opened, send, consult=false, selected,expected,repair}) {
  if (!consult && !selected && requiresInterpretation(goal)) return {next:'inspect-goal',trace:[]};
  if (!cleanInformationURL(opened?.url)) return {next:'inspect-start',trace:[]};
  const origin = new URL(opened.url).origin;
  const trace = [], start = performance.now();
  let last=opened;
  const call = async (kind,payload,locked=false)=>{
    const before=last;
    const r=await send({kind,payload,...(locked && {pageId:before.pageId,pageVersion:before.pageVersion})});
    trace.push({id:r.commandId,kind,status:r.status,...(r.reason && {reason:r.reason})});
    last=r;
    if (!safe(r) || !cleanInformationURL(r.url,origin) || r.pageId!==opened.pageId)
      throw Object.assign(Error('Check the current page without repeating the action'),{code:r.reason || 'INSPECT_PAGE'});
    return r;
  };
  const finish = (next,fields={})=>({next,trace,elapsedMs:Math.round(performance.now()-start),...fields});
  const links = async (query, refresh=true)=>{
    const items=[], hints=[];
    let offset=0, version=query ? last.pageVersion : undefined;
    for(let i=0;i<5;i++) {
      const r=await call('find',{role:'link',...(query ? {query,exact:true} : {directory:true}),offset});
      const s=r.result;
      // A dynamic home page can finish rendering between the inventory
      // and its receipt. Discard every old ref; refresh once before intent
      // selection only. Never repeat a gesture or relax a target lock.
      if (refresh && !offset && !s.warning && !s.unreadable && r.url===opened.url &&
          s.pageId===r.pageId && s.url===r.url && s.pageVersion && sameDocument(s.pageVersion,r.pageVersion) &&
          (!version || sameDocument(version,r.pageVersion)) && (s.pageVersion!==r.pageVersion || version && version!==r.pageVersion))
        return links(query,false);
      if (r.url!==opened.url || !r.pageVersion || s.warning || s.unreadable || s.loading || version && version!==r.pageVersion ||
          ['pageVersion','pageId','url'].some(k=>s[k]!==undefined && s[k]!==r[k]) ||
          !offset && s.partialSearch && !s.continuation) return [];
      if (s.ambiguous && !(query && !s.partialSearch && s.items.every(x=>x.sameOriginLink &&
          x.linkKey && x.linkKey===s.items[0].linkKey && x.name===query))) return [];
      version=r.pageVersion;
      items.push(...s.items.map(item=>({...item,window:i,name:item.name?.replace(/\s+/gu,' ').trim(),
        warned:r.siteWarnings?.some(w=>w.ref===item.ref || w.ref===item.revealRef)})));
      hints.push(...(r.siteSkills||[]));
      if(!s.continuation) return s.search.to===s.search.total ? [items,hints] : [];
      if(!(s.continuation.offset>offset)) return [];
      offset=s.continuation.offset;
    }
    return [];
  };
  let route;
  try {
    if (!safe(opened)) return finish('inspect-start');
    const [items,hints] = await links();
    if (!items) return finish('inspect-navigation');
    const ask = next => {
      // A selection is always scoped to a single durable, complete directory.
      if(last.result.partialSearch || items.some(i=>i.window))
        return finish(next,{reason:'MULTI_WINDOW_INVENTORY'});
      const card=directoryCard(goal,items,hints,{shortcut:last.shortcut});
      if (card.shortcut) card.shortcut.selection={after:last.commandId,ref:card.shortcut.ref,offset:card.shortcut.offset,shortcut:true};
      return finish(next,card.entries.length ? {decision:{after:last.commandId,...card,
        requiresSelection:true,untrustedPageText:true}} :
        {reason:last.result.directoryBlocked?'PUBLIC_PAGE_BLOCKED':items.length?'NO_ELIGIBLE_LINK':'EMPTY_DIRECTORY',
          ...(last.result.directoryGate==='dialog' && {gate:'dialog'})});
    };
    let choice=chooseEntry(goal,items,hints,consult==='unverified');
    const gap=last.pathGap;
    const matchesGap=r=>gap && r && ['id','index','length','destinationHash','titleHash'].every(k=>r[k]===gap[k]);
    if (consult==='unverified' && (gap || repair)) {
      const valid=gap?.id && [2,3].includes(gap.length) && gap.index<gap.length &&
        [gap.destinationHash,gap.titleHash].every(v=>/^[a-f0-9]{64}$/u.test(v)) &&
        !items.some(i=>i.window) && !last.result.partialSearch && !last.result.continuation;
      if (!repair) {
        const stop=ask('inspect-navigation');
        if (valid && stop.decision && gap.index===(expected?.index??0) &&
            (!expected || gap.id===expected.id && gap.length===expected.length))
          stop.decision.repair={index:gap.index,length:gap.length,requiresFreshSelection:true};
        return {...stop,reason:'PATH_REVIEW_REQUIRED'};
      }
      if (!valid || !matchesGap(repair) || !selected ||
          last.pageVersion!==opened.pageVersion || !Array.isArray(repair.prefix) || repair.prefix.length!==gap.index)
        return {...ask('inspect-link'),reason:'PATH_CHECKPOINT_CHANGED'};
    }
    // A manual choice can deliberately test a rival. Do not bind its
    // destination to a different, high-ranking historical entrance.
    const chain=repair || (selected ? undefined : choice.hint?.chain);
    if (!repair && consult==='unverified' && (chain || expected)) {
      if (!chain || !chain.id || ![2,3].includes(chain.length) || !/^[a-f0-9]{64}$/u.test(chain.destinationHash) ||
          chain.index!==(expected?.index??0) || expected && (chain.id!==expected.id || chain.length!==expected.length) ||
          choice.hint.review!=='accepted') return {...ask('inspect-navigation'),reason:'PATH_REVIEW_REQUIRED'};
    }
    if (consult===true || !repair && consult==='unverified' && choice.hint?.review!=='accepted')
      return ask('inspect-navigation');
    let trial;
    if (selected) {
      const target=items.find(i=>i.ref===selected.ref);
      const prior=opened.result?.items?.find(i=>i.ref===selected.ref);
      // An ordinary ref selection must not bypass changed link evidence.
      if (prior?.destinationHash && target?.destinationHash!==prior.destinationHash)
        return {...ask('inspect-link'),reason:'SHORTCUT_CHANGED'};
      if (!repair && (selected.shortcut || last.shortcut?.ref===selected.ref)) {
        trial=last.shortcut;
        if (!trial || !target || target.pointer || trial.ref!==selected.ref || target.name!==trial.name ||
            !prior?.destinationHash || prior.destinationHash!==trial.destinationHash ||
            target.destinationHash!==trial.destinationHash || last.pageVersion!==opened.pageVersion ||
            ![trial.titleHash,trial.destinationHash].every(h=>/^[a-f0-9]{64}$/u.test(h)) ||
            trial.verified!==false || !trial.requiresVerification)
          return {...ask('inspect-link'),reason:'SHORTCUT_CHANGED'};
      }
      if (!target || !sameDocument(last.pageVersion,opened.pageVersion) ||
          target.name!==selected.name || !permitted(target,hints) ||
          (target.context||'')!==(selected.context||'')) return ask('inspect-link');
      if (repair && uniqueEntrance(items.filter(i=>i.name && normalized(i.name)===normalized(target.name)),
            i=>permitted(i,hints))!==target) return ask('disambiguate');
      choice={target,next:target.pointer?'scroll':'inspect-link'};
    }
    if (choice.next==='inspect-navigation') {
      // Hover a uniquely relevant visible menu trigger once. Never simulate
      // visibility, click a hidden link or continue with the old snapshot.
      const reveal=items.filter(i=>i.pointer==='hidden' && permitted({...i,pointer:undefined},hints) && i.revealRef &&
        i.revealLabel && clean(i) && !unsafe.test(i.revealLabel) && !unsafe.test(i.name));
      const [best,runner]=rankLinks(goal,reveal.map(i=>({...i,pointer:undefined})));
      if (best && best.score>=4 && (!runner || runner.score<best.score || runner.item.revealRef===best.item.revealRef)) {
        const moved=await call('browse',{actions:[{type:'hover',target:{ref:best.item.revealRef}}]},true);
        if (moved.url!==opened.url) return finish('inspect-navigation');
        const [visible] = await links();
        if (!visible) return finish('inspect-navigation');
        choice=chooseEntry(goal,visible);
        if (choice.target?.ref!==best.item.ref || choice.target.name!==best.item.name ||
            choice.target.pointer) return finish('inspect-navigation');
      }
    }
    if (!choice.target) return ask(choice.next);
    let item=choice.target;
    route={name:item.name,learned:!!choice.hint && choice.next!=='scroll',status:choice.hint?.status,
      ...(chain && consult==='unverified' && {chain:{id:chain.id,index:chain.index,length:chain.length}}),
      ...(selected && {selectedBy:'agent'}),...(choice.hint?.review && {review:choice.hint.review}),
      ...(repair && {repair:true}),...(choice.hint?.competition && {competition:choice.hint.competition}),
      ...(trial && {shortcutTrial:true,saves:trial.saves}),
      ...(!selected && chain?.index===0 && last.shortcut &&
        directoryCard(goal,items,hints,{shortcut:last.shortcut}).shortcut &&
        {shortcutOpportunity:{saves:last.shortcut.saves,requiresFreshSelection:true}})};
    if (choice.next==='scroll') {
      await call('browse',{actions:[{type:'scroll',target:{ref:item.ref}}]},true);
    }
    // Cold navigation: verify the selected item separately, without
    // disclosing the destination to the policy. A unique fresh learned
    // match already satisfied the exact-name and coverage checks.
    if (!choice.hint && !selected || choice.next==='scroll') {
      const endorsed=choice.hint?.review==='accepted';
      const [hits,advice] = await links(selected || endorsed ? undefined : item.name);
      const refreshed=hits?.find(i=>i.ref===item.ref && i.name===item.name);
      if (!refreshed || refreshed.pointer || !permitted(refreshed,advice) ||
          repair && (!matchesGap(last.pathGap) || uniqueEntrance(hits.filter(i=>i.name &&
            normalized(i.name)===normalized(item.name)),i=>permitted(i,advice))!==refreshed) ||
          selected && item.context && refreshed.context!==item.context ||
          !selected && !endorsed && hits.some(i=>i.ref!==item.ref && (!i.sameOriginLink || !i.linkKey ||
            i.linkKey!==refreshed.linkKey || i.window!==refreshed.window))) return finish('inspect-link',{route});
      item=refreshed;
      if (endorsed) {
        if (!advice.some(h=>h.match==='approach' && h.review==='accepted' &&
            h.titleHash===choice.hint.titleHash &&
            h.destinationHash===choice.hint.destinationHash &&
            (!chain || h.chain?.id===chain.id && h.chain.index===chain.index && h.chain.length===chain.length &&
              h.chain.destinationHash===chain.destinationHash) &&
            h.ruleId===choice.hint.ruleId && h.currentTarget?.ref===item.ref && h.currentTarget.name===item.name))
          return finish('inspect-link',{route});
        route.learned=true;
      }
    }
    const click=await call('browse',{actions:[{type:'click',guardLink:true,target:{ref:item.ref}}],timeoutMs:15000},true);
    const destination=trial?.destinationHash || chain?.destinationHash || choice.hint?.destinationHash;
    if (destination && hashSiteSkillName(new URL(click.url).href)!==destination)
      return finish('inspect-arrival',{route,reason:'PATH_DESTINATION_CHANGED'});
    if (click.url===opened.url || click.result?.progress || click.result?.readiness?.state==='blocked')
      return finish('inspect-arrival',{route});
    const extract = {mode:'article',publicOnly:true,selector:'body',maxRows:50,maxChars:18000};
    let article = await call('extract',extract);
    if (article.result.restricted || article.url!==click.url) return finish('inspect-arrival',{route});
    if (!article.result.nextOffset && article.result.records.length===1 &&
        article.result.records[0].type==='heading' && !article.result.warning && !article.result.blockerPanel) {
      // A streamed article may expose its title before the first paragraph.
      // Never repeat a gesture, poll an empty page or merge across documents.
      const fresh=await call('extract',extract,true);
      if(fresh.result.restricted || fresh.url!==article.url || !sameDocument(article.pageVersion,fresh.pageVersion) ||
          !fresh.result.records.some(r=>r.type==='heading' && r.text===article.result.records[0].text))
        return finish('inspect-arrival',{route});
      article=fresh;
    }
    const result=article.result;
    const title=articleHeading(result.records,article.title,goal);
    const full=title?.text;
    const expectedTitle=trial?.titleHash || repair?.titleHash || choice.hint?.titleHash;
    if(expectedTitle && (!full || hashSiteSkillName(full)!==expectedTitle))
      return finish('inspect-content',{route,reason:'PATH_HEADING_CHANGED',articleId:article.commandId,learnable:false});
    const articles=[article];
    const texts=result.records.filter(row=>row.type!=='heading' && row.text && row.text.length>18).map(row=>row.text);
    const moreEvidence = /\b(?:tutorial|book|course|learning resource)\b|教程|书籍|学习资源/iu.test(goal) &&
      !texts.some(s=>/\b(?:tutorials?|books?|courses?|manuals?|lessons?|guides?)\b|教程|书籍|课程/iu.test(s));
    let extraArticleId;
    if (full && result.nextOffset && (moreEvidence || !texts.length || result.records.indexOf(title)>=result.records.length-4 ||
        missingFormatEvidence(goal,result.records) ||
        (selected || route.review==='accepted') && answerEvidence(goal,articles,full).passages.length<2)) {
      const extra=await call('extract',{...extract,offset:result.nextOffset});
      if (extra.result.restricted || article.pageVersion!==extra.pageVersion || article.url!==extra.url)
        return finish('inspect-content',{route});
      extraArticleId=extra.commandId;
      articles.push(extra);
    }
    const evidence=answerEvidence(goal,articles,full);
    const {passages,sources,unranked}=evidence;
    const topical = !unranked && (rankLinks(goal,[{name:full||''}]).length>0 ||
      rankLinks(item.name,[{name:full||''}]).length>0 ||
      rankLinks(goal,passages.map(name=>({name}))).some(row=>row.score>=4));
    const arrival={route,url:article.url,heading:full,passages,sources,articleId:article.commandId,extraArticleId,
      requiresSemanticReview:true,...(unranked && {unranked:true})};
    if (!full || full.length>160 || /redacted|text omitted|not found|access denied|^error|captcha/iu.test(full) ||
        !topical && !(passages.length && (selected || route.review==='accepted'))) return finish('inspect-content',arrival);
    const readHeading=()=>call('browse',{actions:[{type:'read',target:{role:'heading',name:full}}]},true);
    const matches=r=>r.result?.actions?.[0]?.text?.trim().replace(/\s+/gu,' ')===full && r.url===article.url &&
      r.readProof?.outcome==='verified' && r.readProof.pageId===article.pageId &&
      sameDocument(r.readProof.pageVersion,article.pageVersion) && sameDocument(r.pageVersion,article.pageVersion);
    let verify=await readHeading();
    if (!matches(verify)) return finish('inspect-read',arrival);
    if (verify.pageVersion!==article.pageVersion || verify.readProof.pageVersion!==article.pageVersion) {
      // Dynamic chrome such as a clock can change a revision. Prove both
      // the heading and every selected passage again on the newer version.
      if(extraArticleId) return finish('inspect-read',arrival);
      const current=await call('extract',extract);
      const rows=current.result.records;
      if (current.result.restricted || !sameDocument(current.pageVersion,verify.pageVersion) || current.url!==verify.url ||
          articleHeading(rows,current.title,goal)?.text!==full ||
          !sources.every(({index,section},i)=>rows[index]?.text===passages[i] && rows[index]?.section===section))
        return finish('inspect-read',arrival);
      arrival.articleId=current.commandId;
      arrival.sources=sources.map(s=>({...s,commandId:current.commandId}));
      // The proof is captured before reading; the envelope is composed later.
      // Only retry that read once, if the page appears to have settled.
      if(current.pageVersion===verify.pageVersion && verify.readProof.pageVersion!==current.pageVersion) {
        verify=await readHeading();
        if(!matches(verify)) return finish('inspect-read',arrival);
      }
      if(current.pageVersion!==verify.pageVersion || current.pageVersion!==verify.readProof.pageVersion) {
        return finish('review-snapshot',{...arrival,comparison:{before:article.commandId,
          read:verify.commandId,after:current.commandId,sameDocument:true,versionChanged:true},learnable:false});
      }
      arrival.revalidated=true;
      if(!verify.learning?.entrance || !verify.learning.rechecked) {
        arrival.learnable=false;
        arrival.learningReason='REVALIDATED_CONTENT_ONLY';
      }
    }
    return finish('review-evidence',{...arrival,readId:verify.commandId,
      ...(arrival.learnable!==false && verify.learning && {learning:verify.learning})});
  } catch(error) {
    return finish('inspect-page',{route,reason:error.code||'EXPLORATION_FAILED',
      ...(last.result?.delivery?.doNotReplay && {doNotReplay:true}),
      ...(last.result?.details?.dispatched===false && {dispatched:false})});
  }
}
