import { createHash } from 'node:crypto';
import { redactSensitiveText } from './redaction.mjs';
import { uniqueEntrance } from './agent-public-url.mjs';

// A private, bounded sketch of a question. Do not index the page body,
// selectors, URLs, numeric identifiers or the Agent's answer.
const stop=new Set(('the with this that have your their into from about what where when which how please show tell '+
  'give want would like need find help relevant page title heading example site website documentation guide name '+
  'setting syntax information concrete using used does until before after someone user while').split(' '));
const conflicting=/\b(?:instead|rather than|except|avoid|never|not|don['’]t|exclude|unlike|but|ignore|cancel|delete|purchase|submit|post to|sign in|log in)\b|不要|别点|改成|改为|而是|除了|排除|禁止|取消|删除|购买|提交|登录/iu;
const fingerprint=word=>createHash('sha256').update('site-concept-v1:'+word).digest('hex');
export function questionSketch(goal) {
  if(typeof goal!=='string' || goal.length>1000 || conflicting.test(goal) ||
      /[@\p{Cc}\p{Cf}]|https?:|redacted/iu.test(goal) || redactSensitiveText(goal)!==goal)return [];
  const words=new Set();
  const normalized=goal.normalize('NFKC').toLowerCase().replace(/请问|请帮我|帮我|找到|有关|如何|查看|网站|页面|标题|什么|哪些|怎么|哪里|有没有|提供|相关|请给出/gu,' ');
  for(const token of normalized.match(/[\p{Script=Han}]+|[a-z0-9_]+/gu)||[]){
    if(words.size>=24)break;
    if(/^\p{Script=Han}/u.test(token)){
      for(let i=1;i<token.length && words.size<24;i++)words.add(token.slice(i-1,i+1));
    }else if(/^[a-z]{4,24}$/u.test(token) && !stop.has(token)){
      const root=token.replace(/(?<=[a-z]{4})s$/u,'');
      if(!stop.has(root))words.add(root);
    }
  }
  return [...words].map(fingerprint);
}

// No target, route or evidence is inherited. At most one current link gets
// an advisory badge. Abstain on a close competitor or an unrelated goal.
export function transferHint(goal,examples,items,hashName) {
  const query=new Set(questionSketch(goal));
  if(query.size<2)return;
  const scores=new Map();
  for(const {concepts,nameHash} of examples){
    const prior=new Set(concepts);
    let common=0;
    for(const word of prior)if(query.has(word))common++;
    const score=2*common/(query.size+prior.size);
    if(common>=2 && (common>=3 && score>=0.34 || score>=0.6))
      scores.set(nameHash,Math.max(scores.get(nameHash)||0,score));
  }
  const [best,second]=[...scores].sort((a,b)=>b[1]-a[1]);
  if(!best || second && best[1]-second[1]<0.15)return;
  const key=name=>name?.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');
  const found=items.find(i=>i.name && hashName(i.name)===best[0]);
  if(!found)return;
  const item=uniqueEntrance(items.filter(i=>key(i.name)===key(found.name)),i=>
    i.role==='link' && i.ref && i.sameOriginLink && (!i.pointer || i.pointer==='offscreen') &&
    !i.disabled && !i.private && !i.dataPrivate && !i.warned && !i.sensitive && i.nameExact!==false &&
    !i.nameRange && !i.nameContinuation && i.name.length<=160 && !/redacted|@|…/iu.test(i.name));
  if(item)return {match:'related-question',scope:'private',operation:'inspect-link',
    currentTarget:{ref:item.ref,name:item.name,role:item.role},requiresVerification:true,verified:false};
}
