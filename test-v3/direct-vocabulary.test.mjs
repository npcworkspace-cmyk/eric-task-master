import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { ACTION_TYPES, actionHasEffect } from '../src/lib/operations-actions.mjs';
import { directCommand, directSee, directHelp } from '../src/lib/direct-command.mjs';
import { validateFastCommand } from '../src/runtime/fast-session.mjs';
import { startMapFixture } from './fixtures/map-cli.mjs';

test('all native verbs share validation and keep the same effect defaults in typed tuples', () => {
  const target = {ref:'r1'}, expected = {selector:'#result',text:'Done'};
  const file = resolve('sample.png'), url = 'https://site.example/';
  const options = {
    navigate:{value:url}, 'new-tab':{value:url}, 'close-tab':{pageId:'page_1'},
    back:{expected:{url}}, forward:{expected:{url}}, reload:{expected:{url}},
    click:{target,expected}, hover:{target}, fill:{target,value:'A',expected}, type:{target,value:'A',expected},
    key:{target,value:'Enter',expected}, select:{target,value:'A',expected}, 'set-checked':{target,value:true,expected},
    scroll:{target,value:{x:30}}, drag:{target,to:{ref:'r2'},expected},
    upload:{target,value:file,expected}, 'upload-chooser':{target,value:file,expected},
    'drop-files':{target,value:[file],expected}, 'paste-image':{target,value:file,expected},
    'paste-content':{target,value:'A',expected}, download:{target}, read:{target},
    'read-selection':{target}, locate:{target}, wait:{value:{target,state:'visible'}}
  };
  assert.deepEqual(Object.keys(options).sort(),[...ACTION_TYPES].sort());
  for (const type of ACTION_TYPES) {
    const input = [type,options[type]];
    const {kind,payload} = validateFastCommand(directCommand(input));
    assert.equal(kind,'batch');
    assert.equal(payload.browse,undefined);
    assert.equal(payload.actions[0].effect,actionHasEffect({type}));
    assert.equal(payload.actions[0].type,type);
    assert.ok(directHelp.do.join(' ').includes(type));
  }
});

test('positional and stream observations agree, malformed and ambiguous gestures fail closed', () => {
  for (const args of [['find','City'],['probe','City','Check'],['tabs'],['frames'],['links'],['r3']]) {
    const command = directSee(args,{},{});
    assert.deepEqual(command,directCommand(['see',...args]));
    validateFastCommand(command);
  }
  for (const tuple of [['scroll','-200'],['scroll',1,30,60],['wait','text','Ready'],['wait','actionable','r1'],
    ['navigate','https://site.example'],['new-tab','http://site.example'],['reload'],['read-selection','r2'],['select-tab','page_1']]) {
    validateFastCommand(directCommand(tuple));
  }
  for (const tuple of [['see','probe'],['see','find',''],['see','tabs','x'],['see','probe',...Array(7).fill('x')],
    ['navigate','javascript:void(0)'],['new-tab','https://user:password@site.example'],['scroll',1,5000],
    ['scroll',1,20,'bad'],['click',{effect:false,target:{ref:'r4'}}],['click',{type:'read'}],['close-tab',{}],
    [['click',1],['click',{target:{ref:'r5'}}]],['type',{value:'oops'}],['wait','visible','bad'],
    ['close-tab',{pageId:{title:'not-an-id'}}]]) {
    assert.throws(() => directCommand(tuple), {code:'INVALID_GESTURE'});
  }
});

test('same-address tabs stay distinct: select by ID, use fresh refs and close only the named page', {timeout:90000}, async t => {
  const {call,url,records} = await startMapFixture(t, `<main><input aria-label="Query"
    onkeydown="if(event.key==='Enter'){document.querySelector('output').textContent=this.value;fetch('/record/'+this.value)}">
    <output>Ready</output></main>`);
  const {id,pageId:first} = await call(['open',url]);
  const second = await call(['do',id,'new-tab',url]);
  assert.equal(second.status,'confirmed',JSON.stringify(second));
  assert.notEqual(second.pageId,first);
  const onFirst = await call(['do',id,'select-tab',first]);
  assert.equal(onFirst.pageId,first,JSON.stringify(onFirst));
  const {items} = onFirst;
  const input = items.find(i => i.name === 'Query').ref;
  const output = items.find(i => i.name === 'Ready' || i.text === 'Ready').ref;
  const result = await call(['do',id],[['fill',input,'Paris'],['key',input,'Enter'],['read',output,'changed']]);
  assert.equal(result.status,'confirmed',JSON.stringify(result));
  assert.equal(result.result.actions.at(-1).text,'Paris');
  const onSecond = await call(['do',id,'select-tab',second.pageId]);
  assert.ok(onSecond.items.some(i => i.name === 'Ready' || i.text === 'Ready'));
  const closed = await call(['do',id],['close-tab',{pageId:second.pageId}]);
  assert.equal(closed.status,'confirmed',JSON.stringify(closed));
  assert.equal(closed.pageId,first);
  assert.ok(closed.items.some(i => i.name === 'Paris' || i.text === 'Paris'));
  assert.deepEqual(records,['Paris']);
  await call(['close',id]);
});

test('a single stream interleaves exploration and verified pages; partial collection cuts off buffered work', {timeout:90000}, async t => {
  const {call,state,url} = await startMapFixture(t, '<main><h1>Catalog</h1><a href="#extra">Details</a></main>');
  const {id} = await call(['open',url]);
  const cli = fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
  const child = spawn(process.execPath,[cli,'do',id,'--state-dir',state,'--stream'],{windowsHide:true});
  const done = once(child,'close');
  let text = '';
  child.stdout.on('data',data => { text += data; });
  const commands = [['see','probe','Details'],['see','links'],['see','tabs'],['see','frames'],['wait','text','Catalog'],
    {key:'read',pages:[{url,selector:'h1'}]},['see','find','Details'],
    {key:'stop',pages:[{url,selector:'h1'},{url,selector:'.missing'}]},['reload']];
  child.stdin.end(commands.map(command => JSON.stringify(command)).join('\n'));
  assert.equal((await done)[0],0,text);
  const replies = text.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.status),[...Array(5).fill('confirmed'),'completed','confirmed','partial'],text.slice(-1700));
  assert.equal(replies[5].records[0].text,'Catalog');
  assert.equal(replies[7].nextIndex,1);
  assert.equal(replies[7].records.length,1);
  await call(['close',id]);
});
