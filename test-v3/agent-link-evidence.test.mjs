import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { hashSiteSkillName as hash } from '../src/lib/agent-site-skills.mjs';

const origin='https://example.org';
const directory={role:'link',directory:true,shortcutEvidence:true};
async function fixture(t, body) {
  await registerFastReferenceSelector({selectors});
  const chrome=await chromium.launch({channel:'chrome',headless:true});
  const page=await chrome.newPage();
  await page.route('**/*', route=>route.fulfill({contentType:'text/html;charset=utf-8',body:'<!doctype html>'+body}));
  await page.goto(origin+'/directory');
  const browser=createFastBrowser({page,context:page.context()});
  t.after(async()=>{ await browser.dispose(); await chrome.close(); });
  const scan=(search=directory,options={})=>browser.observe({maxChars:36000,maxItems:180,...options},search);
  return {page,scan};
}

test('Chrome: shortcut evidence uses the exact fresh destination in the same scan; no private memory goes to the renderer',async t=>{
  const {page,scan}=await fixture(t,'<base href="/books/"><a href="hidden-path">A</a> '+
    '<a href="/books/hidden-path">B</a> <a href="/new-path">C</a> '+
    '<a href="https://elsewhere.example.org/outside">D</a> <a href="/file" download>E</a> '+
    '<a href="/path?query=1">F</a> <a data-private href="/private">G</a> '+
    '<a href="/profile">H</a> <a href="/reserved" target="_blank">I</a> '+
    '<a href="/menu" onclick="return false">J</a>');
  const wanted=hash(origin+'/books/hidden-path');
  const noEvidence=r=>assert.ok(r.items.every(i=>!Object.hasOwn(i,'destinationHash')));
  noEvidence(await scan({role:'link',directory:true}));
  noEvidence(await scan({role:'link',shortcutEvidence:true}));
  const full=await scan();
  assert.deepEqual(full.items.filter(i=>i.destinationHash).map(i=>i.name),['A','B','C']);
  assert.equal(full.items[2].destinationHash,hash(origin+'/new-path'));
  const evaluate=page.evaluate.bind(page);
  const calls=[];
  page.evaluate=(fn,data)=>{calls.push(data);return evaluate(fn,data);};
  const restricted=await scan({...directory,shortcutDestination:wanted});
  assert.equal(calls.length,1);
  assert.ok(!JSON.stringify(calls).includes(wanted));
  assert.doesNotMatch(JSON.stringify(restricted),/destinations|hidden-path|new-path|elsewhere|reserved|private/u);
  assert.deepEqual(restricted.items.filter(i=>i.destinationHash).map(i=>[i.name,i.destinationHash]),[['A',wanted],['B',wanted]]);
  await evaluate(()=>document.querySelector('a').href='/replaced');
  const changed=await scan({...directory,shortcutDestination:wanted});
  assert.notEqual(changed.items[0].ref,restricted.items[0].ref);
  assert.equal(changed.items[0].destinationHash,undefined);
  assert.equal(changed.items[1].destinationHash,wanted);
  noEvidence(await scan({...directory,shortcutDestination:'unknown'}));
  noEvidence(await scan(directory,{maxItems:1}));
  noEvidence(await scan(directory,{offset:1}));
  noEvidence(await scan(directory,{scope:'body'}));
  await evaluate(()=>document.body.insertAdjacentHTML('beforeend','<input type="password">'));
  assert.equal((await scan()).directoryBlocked,true);
});

test('Chrome: large directories keep the original 36k budget and item coverage ahead of optional hashes',async t=>{
  const {scan}=await fixture(t,Array.from({length:168},(_,i)=>'<a href="/entry/'+i+'">Entry '+i+' in the public reference catalogue</a> ').join(''));
  const ordinary=await scan({role:'link',directory:true});
  assert.equal(ordinary.partialSearch,false);
  assert.ok(JSON.stringify(ordinary).length+ordinary.items.length*64>36000);
  const result=await scan();
  assert.deepEqual(result,ordinary);
  assert.ok(JSON.stringify(result).length<=36000);
  const narrow=await scan({...directory,shortcutDestination:hash(origin+'/entry/10')});
  assert.equal(narrow.items[10].destinationHash,hash(origin+'/entry/10'));
  assert.equal(narrow.items.length,ordinary.items.length);
  assert.ok(JSON.stringify(narrow).length<=36000);
});
