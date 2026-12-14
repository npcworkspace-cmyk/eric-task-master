import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
const exec=promisify(execFile);

async function fixture(t,{changing=false}={}) {
    const dataDir=await mkdtemp(path.join(tmpdir(),'etm-explore-next-'));
    const visits=[], detail='The city archives contain 42 collections of historical maps.';
    const catalogue='The historical map catalogue includes 42 collections from the city archives.';
    // Change only the href, not the visible label or DOM node. Use an explicit
    // round trip so the test never depends on browser or CLI startup delays.
    let release,acknowledge;
    const signal=new Promise(resolve=>{ release=resolve; });
    const changed=new Promise(resolve=>{ acknowledge=resolve; });
    const links=changing ? `<a id="maps" href="/old">Historical map catalogue</a>
      <script>
        fetch('/signal').then(()=>{
          document.getElementById('maps').href='/catalogue';
          return fetch('/changed');
        });
      </script>` : '';
    const pages=new Map([
      ['/','<h1>Museum</h1><nav><a href="/garden">Botanical garden</a> <a href="/archive">City archives</a></nav>'],
      ['/garden','<h1>Botanical garden</h1><p>The garden has a pond.</p>'],
      ['/archive','<h1>City archives</h1><p>'+detail+'</p>'+links],
      ['/old','<h1>Old catalogue</h1>'],
      ['/catalogue','<h1>Historical map catalogue</h1><p>'+catalogue+'</p>']
    ]);
    const server=http.createServer((req,res)=>{
      if(req.url==='/signal') { signal.then(()=>res.end('go')); return; }
      if(req.url==='/changed') { acknowledge(); res.end('ok'); return; }
      if(!pages.has(req.url)) { res.writeHead(404); res.end(); return; }
      visits.push(req.url);
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
      res.end('<!doctype html><title>Local museum</title><main>'+pages.get(req.url)+'</main>');
    });
    let manager;
    t.after(async()=>{
      await manager?.stop();
      server.closeAllConnections(); server.close();
      await removeTestTree(dataDir);
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const root='http://127.0.0.1:'+server.address().port+'/';
    manager=await startManager({dataDir,port:0,scope:'project'});
    const call=async(args,input)=>{
      const {stdout}=await exec(process.execPath,[cli,...args,'--state-dir',dataDir,'--port',
        String(manager.address.port),'--json',...(input?['--input',JSON.stringify(input)]:[])],
        {windowsHide:true,timeout:35000});
      return JSON.parse(stdout);
    };
    const {profile}=await call(['profiles','create','Explore QA']);
    return {root,profile,manager,visits,detail,catalogue,call,changeTarget:async()=>{
      release();
      let timer;
      try {
        await Promise.race([changed,new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('Local archive did not acknowledge the href change')),5000);
        })]);
      } finally { clearTimeout(timer); }
    }};
}

test('local Chrome: consult the Agent, bind its chosen entry, verify same-page evidence and reject replay',
  {timeout:90000},async t=>{
    const {root,profile,manager,visits,detail,call}=await fixture(t);
    const goal='How many historical map collections do the city archives contain?';
    const first=await call(['ops','explore',root,'--goal',goal,'--profile',profile.id],{consult:true,autoLearn:true});
    const next=input=>call(['ops','explore-next',first.id],input);
    try {
      assert.equal(first.initial,'confirmed');
      assert.equal(first.next,'inspect-navigation',JSON.stringify(first));
      assert.equal(first.decision.after,first.lastCommandId);
      assert.ok(first.decision.requiresSelection && first.decision.untrustedPageText);
      const ranked=await next({after:first.lastCommandId,focus:'Botanical garden',offset:0});
      assert.equal(ranked.decision.entries[0].name,'Botanical garden');
      assert.deepEqual(ranked.trace,[]);
      assert.equal(ranked.decision.after,first.lastCommandId);
      assert.deepEqual(visits,['/']);
      const offered=first.decision.entries.find(e=>e.name==='City archives');
      assert.ok(offered,JSON.stringify(first.decision));
      const selection={after:first.decision.after,ref:offered.ref};
      await assert.rejects(next({...selection,ref:'r999999'}),e=>/INVALID_SELECTION/u.test(e.stderr+e.stdout));
      const result=await next(selection);
      assert.equal(result.next,'review-evidence',JSON.stringify(result));
      assert.equal(result.route.selectedBy,'agent');
      assert.equal(result.url,root+'archive');
      assert.equal(result.heading,'City archives');
      assert.ok(result.passages.includes(detail));
      const get=commandId=>manager.operationsService.get(first.id,{commandId,detail:'full'});
      const article=await get(result.articleId), read=await get(result.readId);
      assert.ok(article.command.reply.result.records.some(row=>row.text===detail));
      assert.equal(read.command.reply.readProof.outcome,'verified');
      assert.equal(read.command.reply.pageId,article.command.reply.pageId);
      assert.equal(read.exploration.clicks,1);
      await assert.rejects(next(selection),e=>/EXPLORE_INSPECT_REQUIRED/u.test(e.stderr+e.stdout));
      assert.equal((await get(result.readId)).exploration.count,read.exploration.count);
      assert.deepEqual(visits,['/','/archive']);
    } finally {
      assert.equal((await call(['ops','stop',first.id])).status,'stopped');
      assert.equal((await manager.profileStore.get(profile.id)).state,'idle');
    }
  });

test('local Chrome: negative intent waits for the Agent; second hop requires a fresh choice after a destination changes',
  {timeout:90000},async t=>{
    const {root,profile,manager,visits,catalogue,call,changeTarget}=await fixture(t,{changing:true});
    const goal='Do not open the garden. How many city archive collections are in the historical map catalogue?';
    const first=await call(['ops','explore',root,'--goal',goal,'--profile',profile.id],
      {consult:'unverified',autoLearn:true});
    const next=input=>call(['ops','explore-next',first.id],input);
    const inspect=async after=>(await manager.operationsService.get(first.id,{commandId:after,detail:'full'})).exploration;
    const select=(card,name)=>{
      assert.ok(card.decision?.requiresSelection && card.decision.untrustedPageText,JSON.stringify(card));
      assert.equal(card.decision.after,card.lastCommandId);
      const entry=card.decision.entries.find(e=>e.name===name);
      assert.ok(entry,JSON.stringify(card.decision));
      return {after:card.lastCommandId,ref:entry.ref};
    };
    try {
      assert.equal(first.next,'inspect-navigation',JSON.stringify(first));
      assert.equal((await inspect(first.lastCommandId)).clicks,0);
      assert.deepEqual(visits,['/']);
      const arrival=await next(select(first,'City archives'));
      assert.equal(arrival.next,'review-evidence',JSON.stringify(arrival));
      assert.equal(arrival.route.selectedBy,'agent');
      assert.equal(arrival.url,root+'archive');
      const card=await next({after:arrival.lastCommandId});
      const label='Historical map catalogue';
      const old=select(card,label);
      const before=await inspect(old.after);
      assert.equal(before.clicks,1);
      assert.equal(before.directory,true);
      // Reversed chronology: a newer ref cannot be attached to an earlier receipt.
      await assert.rejects(next({...old,after:arrival.lastCommandId}),e=>/EXPLORE_INSPECT_REQUIRED/u.test(e.stderr+e.stdout));
      assert.deepEqual(await inspect(old.after),before);
      await changeTarget();
      const drift=await next(old);
      assert.equal(drift.next,'inspect-link',JSON.stringify(drift));
      assert.ok(drift.trace.length && drift.trace.every(c=>c.kind==='find'));
      assert.equal((await inspect(drift.lastCommandId)).clicks,1);
      assert.deepEqual(visits,['/','/archive']);
      const fresh=select(drift,label);
      assert.notEqual(fresh.ref,old.ref);
      assert.notEqual(fresh.after,old.after);
      await assert.rejects(next(old),e=>/EXPLORE_INSPECT_REQUIRED/u.test(e.stderr+e.stdout));
      const result=await next(fresh);
      assert.equal(result.next,'review-evidence',JSON.stringify(result));
      assert.equal(result.id,first.id);
      assert.equal(result.taskId,first.taskId);
      assert.equal(result.route.selectedBy,'agent');
      assert.equal(result.url,root+'catalogue');
      assert.equal(result.heading,label);
      assert.ok(result.passages.includes(catalogue));
      assert.equal((await inspect(result.lastCommandId)).clicks,2);
      assert.deepEqual(visits,['/','/archive','/catalogue']);
    } finally {
      assert.equal((await call(['ops','stop',first.id])).status,'stopped');
      assert.equal((await manager.profileStore.get(profile.id)).state,'idle');
    }
  });
