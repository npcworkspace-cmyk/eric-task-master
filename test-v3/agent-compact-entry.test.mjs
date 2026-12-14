import test from 'node:test';
import assert from 'node:assert/strict';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

function entry() {
  const matches = ['Home','Profile','Contact'].map((label, queryIndex) => ({
    queryIndex, count: [20, 11, 6][queryIndex], ambiguous: true,
    candidates: [0,1].map(i => ({ ref:'r' + (61 + queryIndex * 2 + i), region:'main', match:'exact',
      label, role:'tab', pointer:'offscreen' }))
  }));
  const text = 'x'.repeat(255) + '🌏' + ' token=[REDACTED] ' + 'multi\nline\n'.repeat(155);
  const start = 45;
  const body = { ref:'r1', tag:'body', textMode:'own', text,
    textRange:{start,end:start + text.length,total:2589},
    textContinuation:{ref:'r1',fields:['text'],detail:'full',textMode:'own',textOffset:start + text.length,
      textPageId:'page1',textPageVersion:'version2',maxItems:1} };
  const items = [body, ...Array.from({length:46}, (_,i)=>({
    ref:'r' + (i+2), tag:'a', name:'Link ' + i, region:'page', pointer:'clipped'
  }))];
  const observation = {pageId:'page1',pageVersion:'version2',url:'https://local.test/page',
    total:666,offset:0,items,matches,search:{from:0,to:705,total:728},partialSearch:true,
    probeContinuation:{offset:705},omitted:{before:0,after:619},continuation:{offset:47},
    blockers:['dialog','covered'], blockerPanel:{controls:[{ref:'r25',label:'Dismiss'}]},
    stability:{score:15,state:'blocked',samples:2,waitedMs:35}};
  return {operationId:'op_123',commandId:'open-page',status:'confirmed',operationStatus:'running',
    pageId:'page1',pageVersion:'version3',result:{observation}};
}

test('a long paged body must not crowd out all entry probe results and actionable siblings', () => {
  const source = entry(), before = structuredClone(source);
  const receipt = compactOperationsReply(source);
  assert.deepEqual(source, before);
  assert.ok(JSON.stringify(receipt).length <= 4000);
  const scene = receipt.result.observation;
  for (const key of ['matches','search','partialSearch','probeContinuation','blockers','blockerPanel','stability']) {
    assert.deepEqual(scene[key], source.result.observation[key]);
  }
  assert.ok(scene.items.length >= 2);
  const [first,link] = scene.items;
  assert.equal(link.ref,'r2');
  assert.equal(first.ref,'r1');
  assert.equal(first.text, 'x'.repeat(255));
  assert.doesNotMatch(JSON.stringify(receipt), /hidden/u);
  const end = 45 + first.text.length;
  assert.deepEqual(first.textRange,{start:45,end,total:2589});
  assert.deepEqual(first.textContinuation,{...before.result.observation.items[0].textContinuation,textOffset:end});
  assert.equal(scene.continuation.offset, scene.items.length);
  assert.equal(scene.omitted.after, 666 - scene.items.length);
  assert.equal(scene.omitted.textCharacters, 2589 - first.text.length);
});

test('keep complete redaction spans and all query groups under pressure, including stored replies', () => {
  const source = entry();
  const original = source.result.observation.items[0];
  original.text = 'x'.repeat(244) + ' token=[REDACTED] ' + 'z'.repeat(1700);
  original.textRange.end = original.textRange.start + original.text.length;
  original.textContinuation.textOffset = original.textRange.end;
  const stored = {id:source.operationId,command:{commandId:'open-page',reply:source}};
  const compact = compactOperationsReply(stored, { maxChars:2200 });
  assert.ok(JSON.stringify(compact).length <= 2200);
  const scene = compact.command.reply.result.observation;
  assert.deepEqual(scene.matches.map(g => [g.count,g.ambiguous,g.truncated,g.candidates.length]),
    [[20,true,true,1],[11,true,true,1],[6,true,true,1]]);
  assert.equal(scene.items[0].text,'x'.repeat(244));
  assert.equal(scene.items[0].textContinuation.textOffset,289);
  assert.deepEqual(scene.blockerPanel,source.result.observation.blockerPanel);
  const wide = compactOperationsReply(source,{maxChars:8000});
  assert.equal(wide.result.observation.items[0].text,original.text);
  assert.throws(() => compactOperationsReply(stored,{maxChars:512}), {code:'CONTEXT_INSUFFICIENT'});
});
