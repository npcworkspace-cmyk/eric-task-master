import test from 'node:test';
import assert from 'node:assert/strict';
import { answerEvidence, directoryCard, inspectDirectory, exploreInformation, chooseEntry } from '../src/lib/agent-explore.mjs';
import { hashSiteSkillName as hash } from '../src/lib/agent-site-skills.mjs';
import { missingFormatEvidence } from '../src/lib/agent-intent.mjs';

test('format examples: prefer paired evidence, never count a heading or a redacted row',()=>{
  const goal='Convert an Excel file to CSV. What is the example command?';
  const early=[{type:'heading',text:'Excel to CSV'}, {text:'[redacted] Excel CSV'},
    ...Array.from({length:8},(_,i)=>({text:'tool data'+i+'.xlsx -o result.pdf',example:true}))];
  const later=[{text:'tool data.xlsx -o result.csv',example:true,section:'Export spreadsheet:'}];
  assert.equal(missingFormatEvidence(goal,early),true);
  const reverse={text:'tool incoming.csv -o result.xlsx',example:true};
  assert.equal(missingFormatEvidence(goal,[reverse]),true);
  const split=answerEvidence(goal,[{commandId:'s',result:{records:[reverse,...early,
    {text:'tool incoming.json --output=out.csv',example:true}]}}]);
  assert.ok(split.passages.includes('tool incoming.json --output=out.csv'));
  assert.ok(split.passages.includes('tool data0.xlsx -o result.pdf'));
  assert.ok(split.passages.length<=6);
  assert.equal(missingFormatEvidence(goal,later),false);
  assert.equal(missingFormatEvidence('What are office hours?',early),false);
  const a=answerEvidence(goal,[{commandId:'a',result:{records:[reverse,...early]}},{commandId:'b',result:{records:later}}]);
  assert.equal(a.passages[0],later[0].text);
  assert.deepEqual(a.sources[0],{commandId:'b',index:0,section:later[0].section});
});

test('a reviewed unique destination wins only with opt-in and a matching concrete ref',()=>{
  const a={name:'Visitor centre',ref:'r1',role:'link',sameOriginLink:true,linkKey:1};
  const b={...a,name:'Hours',ref:'r2',linkKey:2};
  const hint={match:'approach',review:'accepted',currentTarget:a,verified:false,requiresVerification:true,
    status:'candidate',destinationHash:hash('https://example.org/visit')};
  const goal='What are the opening hours?';
  assert.equal(chooseEntry(goal,[a,b],[hint]).target.ref,b.ref);
  assert.equal(chooseEntry(goal,[a,b],[hint],true).target.ref,a.ref);
  assert.equal(chooseEntry(goal,[a,b,{...a,ref:'r3'}],[hint],true).target,undefined);
  assert.equal(chooseEntry(goal,[a,b,{...a,ref:'r3',pointer:'offscreen'}],[hint],true).target,a);
  assert.equal(chooseEntry(goal,[a,b,{...a,ref:'r3',pointer:'offscreen',linkKey:4}],[hint],true).target,undefined);
  assert.equal(chooseEntry(goal,[b],[hint],true).target,undefined);
});
test('directory review: refocus or page without losing prior authority',()=>{
  const items=Array.from({length:80},(_,i)=>({ref:'r'+i,name:'Label '+i,sameOriginLink:true,role:'link',region:'navigation'}));
  items[71].name='Special exhibit';
  items[79].name='Sign in';
  const first=directoryCard('Unseen',items);
  assert.equal(first.total,79);
  assert.equal(first.nextOffset,16);
  const second=directoryCard('Unseen',items,[],{offset:first.nextOffset});
  assert.equal(second.entries[0].ref,'r16');
  const s={items,search:{from:0,to:90,total:90},url:'https://example.org/',pageVersion:'1',pageId:'p'};
  const r={...s,status:'confirmed',result:s};
  assert.equal(inspectDirectory('Question',r,{focus:'Special exhibit'}).entries[0].ref,'r71');
  for(const bad of [{continuation:{offset:5}},{partialSearch:true},{pageVersion:'2'},{warning:'denied'}])
    assert.equal(inspectDirectory('Question',{...r,result:{...s,...bad}}),undefined);
});
test('evidence: identical facts on two cards retain their own section and original source',()=>{
  const text='The walking time is 38 minutes.';
  const result=answerEvidence('Which loop and how long is the walking time?',[{commandId:'doc',result:{records:[
    {type:'heading',text:'Trails'}, {text,section:'Lakeside'}, {text,section:'Upland'}, {text:'[REDACTED]',section:'Other'}
  ]}}],'Trails');
  assert.deepEqual(result.sources,[{commandId:'doc',index:1,section:'Lakeside'},{commandId:'doc',index:2,section:'Upland'}]);
  assert.deepEqual(result.passages,[text,text]);
});
test('shortcut trials reject changed evidence before a gesture and changed headings before learning',async()=>{
  const url='https://example.org/',destinationHash=hash(url+'visit');
  const item={ref:'r2',role:'link',name:'South',sameOriginLink:true,linkKey:2,destinationHash};
  const opened={url,pageId:'p',status:'confirmed',pageVersion:'0:doc:1',result:{items:[item]}};
  for (const mode of ['version','missing','reused-ref','changed-target','heading']) {
    const calls=[];
    const result=await exploreInformation({goal:'Find opening hours',opened,
      selected:{ref:item.ref,name:item.name,shortcut:mode!=='reused-ref'},send:async c=>{
        calls.push(c.kind);
        if (c.kind==='find') {
          const fresh=['reused-ref','changed-target'].includes(mode)?{...item,destinationHash:hash(url+'else')}:item;
          return {...opened,pageVersion:mode==='version'?'0:doc:2':opened.pageVersion,commandId:'find',
            shortcut:['missing','reused-ref'].includes(mode)?undefined:{ref:item.ref,name:item.name,
              destinationHash:fresh.destinationHash,titleHash:hash('Opening hours'),verified:false,requiresVerification:true,saves:2},
            result:{items:[fresh],search:{from:0,to:1,total:1},partialSearch:false}};
        }
        const arrival={...opened,url:url+'visit',pageVersion:'0:visit:1',commandId:c.kind};
        if (c.kind==='browse') return {...arrival,result:{}};
        return {...arrival,result:{records:[{type:'heading',level:1,text:'Different location'},
          {text:'The entrance to this gallery is around the corner.'}]}};
      }});
    assert.deepEqual(calls,mode==='heading'?['find','browse','extract']:['find'],mode);
    assert.equal(result.reason,mode==='heading'?'PATH_HEADING_CHANGED':'SHORTCUT_CHANGED',mode);
    if (mode==='heading') assert.equal(result.learnable,false);
  }
});

test('a reviewed path still needs every fresh reference, hash, proof and order',async()=>{
  const urls=['https://example.org/','https://example.org/archive','https://example.org/paper'];
  for(const mode of ['fresh','swapped','moved','renamed','failed-read','rejected','replaced','cycle','incomplete']){
    let index=0,n=0,revision=1;
    function scene(){
      return {pageId:'p',pageVersion:'0:doc'+index+':'+revision,url:urls[index],status:'confirmed'};
    }
    const result=await exploreInformation({goal:'Find an exhibit',consult:'unverified',opened:scene(),send:async c=>{
      const action=c.payload.actions?.[0]?.type;
      const item={name:'Exhibit',role:'link',ref:'r'+index,sameOriginLink:true};
      let result={},siteSkills,readProof;
      if(c.kind==='find'){
        const chain={length:2,id:'path',index,destinationHash:hash(urls[index+1])};
        if(mode==='swapped' && index)chain.index=0;
        if(mode==='moved')chain.destinationHash=hash('elsewhere');
        if(mode==='cycle' && index)chain.destinationHash=hash(urls[0]);
        if(mode==='replaced' && index)chain.id='another-path';
        siteSkills=[{match:'approach',status:'active',requiresVerification:true,verified:false,
          review:mode==='rejected' && index?'rejected':'accepted',currentTarget:item,chain,
          titleHash:hash(mode==='renamed'?'Previous exhibit':'Exhibit')}];
        result={items:[item],search:{from:0,to:1,total:1}};
      }else if(action==='click'){
        assert(c.payload.actions[0].guardLink);
        index++;
        if(mode==='cycle' && index===2)index=0;
      }else if(c.kind==='extract')result={records:[{type:'heading',level:1,text:'Exhibit'},{text:'The exhibit is open every Sunday.'}]};
      else if(action==='read'){
        if(mode==='incomplete')revision=2;
        readProof={...scene(),outcome:mode==='failed-read'?'failed':'verified'};result={actions:[{text:'Exhibit'}]};
      }
      return {...scene(),result,siteSkills,readProof,commandId:'c'+(++n)};
    }});
    if(mode==='fresh'){
      assert.equal(result.hops.length,2);
      assert.equal(result.next,'review-evidence');
      assert.equal(n,8);
    }else{
      if(mode==='incomplete'){
        assert.equal(result.reason,'PATH_PROOF_INCOMPLETE');
        assert.equal(result.learnable,false);
        assert.equal(result.learningReason,'REVALIDATED_CONTENT_ONLY');
      }
      if(mode==='renamed'){
        assert.equal(result.reason,'PATH_HEADING_CHANGED');
        assert.equal(result.learnable,false);
        assert.equal(n,3);
      }
      assert.notEqual(result.next,'review-evidence',mode);
      if(mode!=='cycle')assert.equal(index,1,mode);
    }
  }
});
