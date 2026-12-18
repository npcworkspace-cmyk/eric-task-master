import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';
import { hashSiteSkillName } from '../src/lib/agent-site-skills.mjs';
import { contiguousApproaches } from '../src/lib/agent-approach.mjs';
import { removeTestTree } from './test-fs.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const run = promisify(execFile);
const target = {role:'heading', name:'City archives'};
const read = {kind:'browse', commandId:'read-title', payload:{actions:[{type:'read',target}]}};
const goal = 'Find the heading of the city collection';

async function fixture(t, taskServiceFactory) {
  const dataDir = await mkdtemp(path.join(tmpdir(),'etm-learning-manager-'));
  let manager;
  t.after(async () => {
    await manager?.stop();
    await removeTestTree(dataDir);
  });
  manager = await startManager({dataDir, port:0, scope:'project',taskServiceFactory});
  const call = async (args, body) => {
    const {stdout} = await run(process.execPath,[cli,...args,'--state-dir',dataDir,
      '--port',String(manager.address.port),'--json',...(body ? ['--input',JSON.stringify(body)] : [])],
      {windowsHide:true,timeout:35000});
    return JSON.parse(stdout);
  };
  const rules = async () => JSON.parse(await readFile(path.join(dataDir,'agent-site-skills.json'),'utf8'));
  return {manager,call,rules,dataDir};
}

test('CLI opt-in rejects invalid and identity-bound requests before launch; native Chrome localhost never teaches automatically',
  {timeout:90000}, async t => {
    const server = http.createServer((req,res) => {
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
      res.end('<!doctype html><main><h1>City archives</h1></main>');
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const origin = 'http://archive.localhost:'+server.address().port;
    const {manager,call,rules} = await fixture(t);
    const {profile} = await call(['profiles','create','Learning QA']);
    const authorization = {scope:'identity',accountId:'qa-owner',origins:[origin],resourceIds:['catalog'],
      allowedActions:['read'],expiresAt:new Date(Date.now()+3600000).toISOString()};
    for (const options of [{autoLearn:'true'},{autoLearn:null},{autoLearn:true,identity:{accountId:'qa-owner'}},
      {autoLearn:true,authorization},{autoLearn:true,businessKind:'account'}]) {
      await assert.rejects(call(['ops','start'],options), e => /INVALID_AUTO_LEARN/u.test(e.stdout+e.stderr));
    }
    await assert.rejects(call(['ops','start'],{autoLearn:true,siteSkillScope:'public'}),
      e => /PUBLIC_LEARNING_PROFILE_REQUIRED|INVALID_AUTO_LEARN/u.test(e.stdout+e.stderr));
    assert.equal((await manager.operationsService.list()).length,0);
    const op = await call(['ops','open',origin+'/catalog'],{autoLearn:true,goal});
    try {
      assert.equal(op.status,'confirmed');
      assert.equal((await manager.operationsService.get(op.id)).autoLearn,true);
      const receipt = await call(['ops','command',op.id],read);
      assert.equal(receipt.status,'confirmed');
      assert.equal(receipt.result.actions[0].text,target.name);
      assert.equal(receipt.readProof.outcome,'verified');
      assert.deepEqual((await rules()).learned ?? [],[]);
      const listing = await call(['sites','list'],{operationId:op.id,site:'archive.localhost',
        includeCandidates:true,includeLearned:true});
      assert.deepEqual(listing.rules,[]);
    } finally { await call(['ops','stop',op.id]); }
    assert.equal((await manager.profileStore.get(profile.id)).state,'idle');
  });

// Exercise actual CLI, Manager, operation reservations, sealed evidence and
// persisted recommendations. Only the Worker is simulated; no DNS or network.
function simulated(reply) {
  const tasks = new Map();
  let durable;
  return async () => ({
    setOperationDurableHandler(handler) { durable = handler; },
    async createOperation({profileId}) {
      const task = {id:'task_'+(tasks.size+1),accountId:'profile:'+profileId,state:'running', commandSlot:1};
      tasks.set(task.id,task);
      return task;
    },
    async get(id) { return tasks.get(id); },
    async stop(id) { tasks.get(id).state = 'stopped'; },
    async close() {},
    async sendOperation(taskId,command) {
      await durable(taskId,'command-result',reply(tasks.get(taskId),command));
    }
  });
}

test('compact direct omits only the ready map on the wire, leaving the map and receipt available', async t => {
  const seen = [], page = {pageId:'page', pageVersion:'1:doc:1', url:'https://archive.example.org/'};
  const {manager,call,dataDir} = await fixture(t, simulated((_, {commandId}) => {
    seen.push(commandId);
    return {commandId, ...page, status:commandId === 'unknown' ? 'unknown' : 'confirmed',
      identityStatus:{scope:'profile'}, result:{...page, items:[],
        ...(commandId === 'blocked' && {accessBarrier:{next:'stop'}}),
        ...(commandId === 'waiting' && {loading:true})}};
  }));
  await manager.profileStore.create({name:'Direct view'});
  const {id} = await call(['open',page.url]);
  const {managerToken} = JSON.parse(await readFile(path.join(dataDir,'config.json'),'utf8'));
  const send = async (commandId, query = 'detail=compact&view=direct') => {
    const response = await fetch(`${manager.baseUrl}/v1/operations/${id}/commands?waitMs=30000&${query}`, {
      method:'POST', headers:{authorization:'Bearer '+managerToken, 'content-type':'application/json'},
      body:JSON.stringify({kind:'observe', commandId})
    });
    assert.equal(response.status, 200);
    return (await response.json()).command;
  };
  assert.equal((await send('ready')).map, undefined);
  assert.equal((await call(['ops','map',id])).current.commandId, 'ready');
  assert.equal((await call(['see',id,'receipt','ready'])).command.commandId, 'ready');
  assert.equal((await send('ready','detail=compact')).commandId, 'ready');
  assert.deepEqual(seen, ['open-page','ready']);
  assert.equal((await send('legacy','detail=compact')).map.commandId, 'legacy');
  assert.equal((await send('full','detail=full&view=direct')).map.commandId, 'full');
  for (const state of ['waiting','blocked','unknown']) assert.equal((await send(state)).map.commandId, state);
});

// Use the real Chrome DOM, Worker command engine, Manager, journal and CLI.
// Only the HTTP responses and process scheduler are fixtures.
async function chromePages(t, render) {
  const {chromium,selectors}=await import('playwright');
  const {registerFastReferenceSelector}=await import('../src/runtime/fast-reference-selector.mjs');
  const {createFastSession}=await import('../src/runtime/fast-session.mjs');
  await registerFastReferenceSelector({selectors});
  const chrome=await chromium.launch({channel:'chrome',headless:true});
  const tasks=new Map(), sessions=new Map();
  let durable;
  async function stop(id) {
    const item=sessions.get(id);
    if (!item) return;
    sessions.delete(id);
    await item.worker.dispose();
    await item.context.close();
    tasks.get(id).state='stopped';
  }
  t.after(async()=>{
    for (const id of sessions.keys()) await stop(id);
    await chrome.close();
  });
  return async()=>({
    setOperationDurableHandler(handler){durable=handler;},
    async createOperation({input}) {
      const task={id:'task_'+(tasks.size+1),state:'running', commandSlot:1};
      tasks.set(task.id,task);
      const context=await chrome.newContext({serviceWorkers:'block'});
      await context.route('**/*',async route=>{
        if (route.request().resourceType()!=='document') return route.abort();
        const body=await render(new URL(route.request().url()));
        return route.fulfill({contentType:'text/html;charset=utf-8',body:'<!doctype html><main>'+body+'</main>'});
      });
      const page=await context.newPage();
      const worker=createFastSession({input,context,page,durable:(kind,value)=>durable(task.id,kind,value)});
      sessions.set(task.id,{worker,context});
      return task;
    },
    async get(id){return tasks.get(id);},
    async sendOperation(id,command){await sessions.get(id).worker.execute(command);},
    stop,
    async close(){for (const id of sessions.keys()) await stop(id);}
  });
}

test('Chrome structural advice transfers only the technique between public page shapes on an opted-in Profile',
  {timeout:60000},async t=>{
    const source='https://archive.example.org/', destination='https://maps.example.net/';
    const pages=await chromePages(t,url=>{
      const prefix=url.href===source?'Volume':'Sheet';
      return '<div role="table" aria-label="Index">'+[1,2].map(n=>
        '<div role="row" aria-label="'+prefix+' '+n+'">'+prefix+' '+n+'</div>').join('')+'</div>';
    });
    const {manager,call,rules}=await fixture(t,pages);
    const profile=await manager.profileStore.create({name:'Research'});
    const other=await manager.profileStore.create({name:'Separate'});
    const open=(url,autoLearn=true,p=profile)=>call(['ops','open',url,'--profile',p.id,'--detail','full'],{autoLearn,goal});
    const stop=op=>call(['ops','stop',op.id]);
    const first=await open(source);
    const receipt=await call(['ops','command',first.id,'--detail','full'],{kind:'browse',
      payload:{actions:[{type:'read',target:{role:'row',name:'Volume 1'}}]}});
    await stop(first);
    assert.equal(receipt.readProof?.outcome,'verified',JSON.stringify(receipt));
    assert.equal((await rules()).structures?.length,1,JSON.stringify(receipt));
    const expected=[{pattern:'table',technique:'read-by-row-name',requiresVerification:true,verified:false}];
    for(const [url,enabled,p,hints] of [[source,true,profile],[destination,false,profile],[destination,true,other],
      [destination,true,profile,expected]]){
      const opened=await open(url,enabled,p);
      assert.deepEqual(opened.siteTechniques,hints,JSON.stringify(opened));
      await stop(opened);
    }
    assert.doesNotMatch(JSON.stringify((await rules()).structures),/volume|example|archive|sheet|task_|research/iu);
  });

test('Chrome structural advice requires a new record after paging, filtering and scrolling recycled rows',
  {timeout:60000},async t=>{
    const pages=await chromePages(t,()=>`
      <button onclick="change('Page two')">Next page</button>
      <input type="search" aria-label="Search" oninput="change('Filtered row')">
      <div role="grid" aria-label="Catalogue" style="overflow:auto;height:90px" onscroll="change('Scrolled row')">
        <div style="height:400px"><section style="position:sticky;top:0">
          <div role="row" id="record">Initial</div><div role="row">Another row</div>
        </section></div>
      </div>
      <script>function change(text){document.querySelector('#record').textContent=text}</script>`);
    const {manager,call,rules}=await fixture(t,pages);
    await manager.profileStore.create({name:'Grid checks'});
    const source='https://library.example.org';
    const open=url=>call(['ops','open',url,'--detail','full'],{autoLearn:true,goal:'Check current grid records'});
    const stop=op=>call(['ops','stop',op.id]);
    for (const [pattern,type,role,name,value,text] of [
      ['pagination','click','button','Next page',undefined,'Page two'],
      ['filter','fill','searchbox','Search','topic','Filtered row'],
      ['scroll-grid','scroll','grid','Catalogue',{y:160},'Scrolled row']
    ]) {
      const first=await open(source+'/');
      const result=await call(['ops','command',first.id,'--detail','full'],{kind:'browse',payload:{
        actions:[{type,target:{role,name},value}],outcome:{id:'changed',origin:source,checks:[{selector:'#record',text}]}}});
      await stop(first);
      assert.equal(result.result?.outcome?.verified,true,JSON.stringify(result));
      assert.ok((await rules()).structures?.some(row=>row.pattern===pattern),JSON.stringify(result));
      const another=await open('https://catalog.example.net/');
      assert.ok(another.siteTechniques?.some(r=>r.pattern===pattern),JSON.stringify(another));
      await stop(another);
    }
  });

test('Chrome discovers a previously unknown direct entrance; verify before competing, suppress only the failed trial',
  {timeout:90000},async t=>{
    const home='https://collections.example.org/', question='When can I visit the collection?';
    const visits=[];
    let mode='original';
    const pages=await chromePages(t,url=>{
      visits.push(url.pathname);
      if (url.pathname==='/') {
        const extras=Array.from({length:22},(_,i)=>'<a href="/section'+i+'">Index '+i+'</a> ').join('');
        const direct=mode==='original'?'':'<a id="direct" href="/visit">'+
          (mode==='wrong'?'North':'South')+'</a>';
        const trap=mode==='wrong'?
          '<script>document.addEventListener("click",e=>{if(e.target.id==="direct"){e.preventDefault();location.href="/other"}})</script>':'';
        return '<h1>Arts</h1><a href="/list">Collection</a> '+extras+direct+trap+
          (mode==='duplicate'?'<a href="/visit">East</a>':'');
      }
      if (url.pathname==='/list') return '<h1>List</h1><p>The collection includes maps.</p><a href="/visit">Visitor guide</a>';
      if (url.pathname==='/visit') return '<h1>Opening times</h1><p>Visit the collection from 9 to 5 every Sunday.</p>';
      return '<h1>Elsewhere</h1>';
    });
    const {manager,call,rules}=await fixture(t,pages);
    const p=await manager.profileStore.create({name:'Tour'});
    const open=(consult=true,goal=question,autoLearn=true)=>call(
      ['ops','explore',home,'--profile',p.id,'--goal',goal],{consult,autoLearn});
    const choose=(op,selection)=>call(['ops','explore-next',op.id],selection);
    const stop=op=>call(['ops','stop',op.id]);
    const accept=async r=>{
      assert.equal(r.next,'review-evidence',JSON.stringify(r));
      assert.match(r.passages.join(' '),/9 to 5/);
      await stop(r);
      await call(['sites','review'],{operationId:r.id,commandId:r.readId,path:'auto',verdict:'accepted'});
    };
    const start=await open();
    const first=await choose(start,{after:start.lastCommandId,ref:start.decision.entries.find(e=>e.name==='Collection').ref});
    const card=await choose(first,{after:first.lastCommandId});
    await accept(await choose(card,{after:card.lastCommandId,ref:card.decision.entries[0].ref}));
    mode='duplicate';
    const dup=await open();
    assert.equal(dup.decision.shortcut,undefined);
    await stop(dup);
    mode='wrong';
    const suspect=await open();
    const old=suspect.decision.shortcut;
    assert.equal(old?.name,'North',JSON.stringify(suspect));
    assert.equal(old.verified,false);
    assert.ok(old.offset>=16);
    const invalid=await choose(suspect,old.selection);
    assert.equal(invalid.reason,'PATH_DESTINATION_CHANGED',JSON.stringify(invalid));
    await stop(invalid);
    const suppressed=await open();
    assert.equal(suppressed.decision.shortcut,undefined);
    await stop(suppressed);
    mode='new';
    for (const args of [[true,question,false],[true,'Where is the cafe?']]) {
      const control=await open(...args);
      assert.equal(control.decision.shortcut,undefined);
      await stop(control);
    }
    visits.length=0;
    const long=await open('unverified');
    assert.deepEqual(visits,['/','/list','/visit']);
    assert.deepEqual(long.shortcutOpportunity,{saves:1,requiresFreshSelection:true});
    await accept(long);
    visits.length=0;
    const fresh=await open();
    const shortcut=fresh.decision.shortcut;
    assert.equal(shortcut?.name,'South',JSON.stringify(fresh));
    assert.deepEqual(visits,['/']);
    assert.equal(shortcut.saves,1);
    assert.doesNotMatch(JSON.stringify(shortcut),/destinationHash|titleHash|\/visit/);
    await assert.rejects(choose(fresh,{...shortcut.selection,offset:0}),e=>/INVALID_SELECTION/u.test(e.stdout+e.stderr));
    const trial=await choose(fresh,shortcut.selection);
    assert.equal(trial.route?.shortcutTrial,true,JSON.stringify(trial));
    assert.equal(trial.route.learned,false);
    assert.deepEqual(visits,['/','/visit']);
    await accept(trial);
    visits.length=0;
    const winner=await open('unverified');
    assert.deepEqual(visits,['/','/visit'],JSON.stringify(winner));
    assert.equal(winner.route.competition.routes,2);
    assert.equal(winner.route.learned,true);
    assert.equal(winner.shortcutOpportunity,undefined);
    await accept(winner);
    assert.doesNotMatch(JSON.stringify((await rules()).learned),/North|South|collections|Sunday|Visitor guide/);
  });

test('Chrome route competition chooses the cheaper independently reviewed path, never an unverified shortcut',
  {timeout:60000},async t=>{
    const home='https://schedules.example.org/';
    const visits=[];
    let broken=false;
    const pages=await chromePages(t,async url=>{
      visits.push(url.pathname);
      if (url.pathname==='/') return '<h1>City</h1><a href="/directory">Directory</a> <a href="'+
        (broken?'/other':'/hours')+'">Quick lookup</a>';
      if (url.pathname==='/directory') {
        // Rank measured command time, not hop count or the runner's transient load.
        await delay(1500);
        return '<h1>Guide</h1><p>The archive is listed in this guide.</p><a href="/museum">Archive</a>';
      }
      return '<h1>Opening times</h1><p>The city archives open at nine every weekday.</p>';
    });
    const {manager,call}=await fixture(t,pages);
    await manager.profileStore.create({name:'Visitor'});
    const open=consult=>call(['ops','explore',home,'--goal','When do the city archives open?'],{autoLearn:true,consult});
    const next=(card,name)=>call(['ops','explore-next',card.id],{after:card.lastCommandId,
      ...(name && {ref:card.decision.entries.find(e=>e.name===name).ref})});
    const accept=async r=>{
      assert.equal(r.next,'review-evidence',JSON.stringify(r));
      assert.match(r.passages.join(' '),/open at nine/);
      await call(['sites','review'],{operationId:r.id,commandId:r.readId,path:'auto',verdict:'accepted'});
      await call(['ops','stop',r.id]);
    };
    const via=await next(await open(true),'Directory');
    await accept(await next(await next(via),'Archive'));
    await accept(await next(await open(true),'Quick lookup'));
    visits.length=0;
    const fastest=await open('unverified');
    assert.deepEqual(visits,['/','/hours'],JSON.stringify(fastest));
    assert.equal(fastest.route.competition.routes,2);
    assert.equal(fastest.route.competition.checks,2);
    assert.equal(fastest.route.competition.accepted,1);
    await accept(fastest);
    broken=true;
    const miss=await open('unverified');
    assert.equal(miss.reason,'PATH_DESTINATION_CHANGED');
    await call(['ops','stop',miss.id]);
    const regrade=await call(['sites','review'],{operationId:fastest.id,commandId:fastest.readId,path:'auto',verdict:'accepted'});
    assert.equal(regrade.changed,false);
    visits.length=0;
    const fallback=await open('unverified');
    assert.deepEqual(visits,['/','/directory','/museum'],JSON.stringify(fallback));
    await accept(fallback);
    broken=false;
    await accept(await next(await open(true),'Quick lookup'));
    const restored=await open('unverified');
    assert.equal(restored.route.competition?.failures,1,JSON.stringify(restored));
    await accept(restored);
  });

test('Chrome CLI repairs a renamed middle link in place, retains sealed prefix, then audits the new full path',
  {timeout:90000},async t=>{
    const origin='https://atlas.example.org';
    const urls=['/','/collections','/archive','/maps'].map(p=>origin+p);
    const labels=['Collections','Archive','Local maps'];
    const headings=['Atlas','City collections','Archive','City maps'];
    let rename=-1,swap=false;
    const clicks=[];
    const pages=await chromePages(t,url=>{
      const n=urls.indexOf(url.href);
      if(n!==0) clicks.push(n===-1?0:n-1);
      if(n<0) return '<h1>Unexpected page</h1>';
      const href=swap && n===rename?origin+'/unexpected':urls[n+1];
      return '<h1>'+headings[n]+'</h1><p>The city collection contains 412 maps of the city.</p>'+
        (href?'<a href="'+href+'">'+(n===rename?'Revised ':'')+labels[n]+'</a>':'');
    });
    const {manager,call,rules}=await fixture(t,pages);
    await manager.profileStore.create({name:'Repair checks'});
    const open=()=>call(['ops','explore',urls[0],'--goal',goal],{autoLearn:true,consult:'unverified'});
    const select=(op,card,params)=>call(['ops','explore-next',op.id],{after:card.lastCommandId,...params});
    const stop=op=>call(['ops','stop',op.id]);
    const review=(op,result,extra={})=>call(['sites','review'],{operationId:op.id,
      commandId:result.readId,path:'auto',verdict:'accepted',...extra});
    const first=await open();
    let card=first;
    for(let i=0;i<3;i++){
      if(i)card=await select(first,card);
      card=await select(first,card,{ref:card.decision.entries[0].ref});
      assert.equal(card.next,'review-evidence',JSON.stringify(card));
    }
    const learned=await review(first,card);
    assert.equal(learned.chain.length,3);
    await assert.rejects(review(first,card,{metrics:{elapsedMs:1,checks:1}}),e=>/INVALID_SITE_REVIEW/u.test(e.stdout+e.stderr));
    const parts=await manager.operationsService.reviewSitePath(first.id,learned.path);
    assert.ok(parts.every(p=>p.metrics.checks===2 && p.metrics.elapsedMs>=0));
    await stop(first);
    rename=1;
    clicks.length=0;
    const second=await open();
    assert.deepEqual(clicks,[0]);
    assert.deepEqual(second.decision?.repair,{index:1,length:3,requiresFreshSelection:true},JSON.stringify(second));
    const selection={ref:second.decision.entries[0].ref,repair:true};
    await assert.rejects(select(second,second,{...selection,ref:'r99'}),e=>/INVALID_SELECTION/u.test(e.stdout+e.stderr));
    const done=await select(second,second,selection);
    assert.deepEqual(clicks,[0,1,2],JSON.stringify(done));
    assert.deepEqual(done.retainedReadIds,[second.hops[0].readId]);
    assert.equal(done.next,'review-evidence');
    assert.equal(done.hops.length,2);
    assert.equal(done.route.learned,true);
    await assert.rejects(select(second,second,selection),e=>/EXPLORE_INSPECT_REQUIRED/u.test(e.stdout+e.stderr));
    assert.deepEqual(clicks,[0,1,2]);
    const repaired=await review(second,done);
    assert.equal(repaired.path.length,3);
    assert.equal(repaired.path[0],second.hops[0].readId);
    assert.equal((await review(second,done)).changed,false);
    await stop(second);
    clicks.length=0;
    const third=await open();
    assert.deepEqual(clicks,[0,1,2],JSON.stringify(third));
    assert.equal(third.next,'review-evidence');
    assert.equal(third.hops.length,3);
    await stop(third);
    assert.doesNotMatch(JSON.stringify(await rules()),/atlas|maps|collections|revised|task_/iu);
    rename=0;
    swap=true;
    clicks.length=0;
    const fourth=await open();
    assert.equal(fourth.decision.repair.index,0);
    const wrong=await select(fourth,fourth,{ref:fourth.decision.entries[0].ref,repair:true});
    assert.equal(wrong.reason,'PATH_DESTINATION_CHANGED',JSON.stringify(wrong));
    assert.deepEqual(clicks,[0]);
    await stop(fourth);
  });

test('Manager audits three joined approaches from one operation, rejects spliced paths, and gives fresh advisory hashes',
  {timeout:90000},async t=>{
    const origin='https://books.example.org';
    const urls=['/home','/directory','/archives','/cities'].map(p=>origin+p), history=[];
    const {manager,call,rules}=await fixture(t,simulated((task,c)=>{
      const {commandId,kind,payload}=c, action=payload.actions?.[0];
      task.index??=0;
      if (action?.type==='click') task.index++;
      const n=task.index, pageId='book-'+task.id, pageVersion=n+':book'+n+':1';
      const page={pageId,pageVersion,url:urls[n]};
      const reply={...page,commandId,status:'confirmed',needsDecision:false,
        identityStatus:{scope:'profile',websiteAccountVerified:false},result:{observation:{...page,items:[],total:0}}};
      if (kind==='find') {
        const link={role:'link',name:'Directory '+n,ref:'r'+(n+1),sameOriginLink:true,linkKey:1};
        reply.result={...page,items:[link],total:1,search:{from:0,to:1,total:1},partialSearch:false};
      } else if (action?.type==='click') {
        reply.localActions=[{operationId:c.operationId,commandId,actionId:action.actionId,kind:'click',status:'confirmed',
          effect:false,authorizationVersion:c.authorizationVersion,accountId:task.accountId,
          origin,pageId,pageVersion:c.pageVersion,after:page}];
      } else if (kind==='extract') {
        reply.result={mode:'article',records:[{type:'heading',level:1,text:target.name}]};
      } else if (action?.type==='read') {
        reply.readProof={origin,actionId:action.actionId,pageId,pageVersion,outcome:'verified'};
        reply.result.actions=[{actionId:action.actionId,text:target.name}];
      }
      history.push({commandId,envelope:c,reply});
      return reply;
    }));
    await manager.profileStore.create({name:'Joined entrances'});
    const open=()=>call(['ops','open',urls[0]],{goal,autoLearn:true});
    const stop=op=>call(['ops','stop',op.id]);
    const send=(op,body)=>call(['ops','command',op.id],body);
    const find=(op,commandId)=>send(op,{commandId,kind:'find',payload:{role:'link',directory:true}});
    const travel=async(op,n)=>{
      await find(op,'directory'+n);
      const f=await find(op,'link'+n);
      const arrival=await send(op,{kind:'browse',commandId:'click'+n,pageId:f.pageId,pageVersion:f.pageVersion,
        payload:{actions:[{type:'click',guardLink:true,target:{ref:f.result.items[0].ref}}]}});
      await send(op,{kind:'extract',commandId:'article'+n,payload:{mode:'article',publicOnly:true}});
      const result=await send(op,{...read,commandId:'read'+n,pageId:f.pageId,pageVersion:arrival.pageVersion});
      assert.ok(result.learning?.ruleId);
      return f.siteSkills?.find(h=>h.match==='approach');
    };
    const op=await open();
    for (let i=1;i<=3;i++) assert.equal(await travel(op,i),undefined);
    await stop(op);
    const path=['read1','read2','read3'];
    const parts=await manager.operationsService.reviewSitePath(op.id,path);
    assert.ok(contiguousApproaches(history,path,parts));
    const between=history.find(c=>c.commandId==='directory2');
    for (const patch of [{url:'https://other.example.org/directory'},{pageId:'other'},
      {pageVersion:'4:replaced:1'},{needsDecision:true},{result:{newTabs:[{}]}},{unresolvedActionCount:1}]) {
      const changed=history.map(c=>c===between?{...c,reply:{...c.reply,...patch}}:c);
      assert.equal(contiguousApproaches(changed,path,parts),false);
    }
    const review=(patch={})=>call(['sites','review'],{operationId:op.id,commandId:'read3',path,verdict:'accepted',...patch});
    const before=await rules();
    for (const patch of [{path:['read3']},{path:['read3','read3']},{path:['read1','read3']},
      {path:['read2','read1','read3']},{path:['read2','read3']},{commandId:'read1'},{verdict:'rejected'},
      {path:['read1','article2','read3']},{path:['read1','unknown','read3']}])
      await assert.rejects(review(patch),e=>/INVALID_SITE_REVIEW|SITE_REVIEW_NOT_BOUND/u.test(e.stdout+e.stderr));
    assert.deepEqual(await rules(),before);
    const result=await review();
    assert.equal(result.changed,true);
    assert.equal(result.chain.length,3);
    assert.ok(result.rules.every(r=>r.review==='accepted' && r.status==='candidate'));
    assert.equal((await review()).changed,false);
    assert.doesNotMatch(JSON.stringify(await rules()),/books|example|cities|directory|archives|task_|read1/iu);
    const next=await open();
    for (let i=1;i<=3;i++) {
      const hint=await travel(next,i);
      assert.deepEqual(hint.chain,{...result.chain,index:i-1,destinationHash:hashSiteSkillName(urls[i])});
      assert.equal(hint.verified,false);
      assert.equal(hint.currentTarget.ref,'r'+i);
    }
    await stop(next);
    await call(['sites','review'],{operationId:next.id,commandId:'read2',verdict:'rejected'});
    const blocked=await open();
    assert.equal((await find(blocked,'blocked')).siteSkills,undefined);
    await stop(blocked);
  });

test('Manager rebinds an entrance only after a fresh matching proof; a changed body blocks review',
  {timeout:90000},async t=>{
    const origin='https://archive.example.org';
    const {manager,call,rules}=await fixture(t,simulated((task,c)=>{
      const {commandId,kind,payload}=c, action=payload.actions?.[0];
      task.page??=0;
      if (action?.type==='click') {task.page++;task.rev=0;}
      if (commandId==='body') task.rev=11;
      if (commandId==='first-read') task.rev=12;
      if (commandId==='settled') task.rev=3;
      const n=task.page, pageId='tab-'+task.id, pageVersion=n+':doc'+n+':'+(task.rev||0);
      const page={pageId,pageVersion,url:origin+'/'+n};
      const reply={...page,commandId,status:'confirmed',needsDecision:false,
        identityStatus:{scope:'profile',websiteAccountVerified:false},result:{observation:{...page,items:[],total:0}}};
      if(kind==='find'){
        const link={role:'link',name:'Shelf '+n,ref:'r'+n,sameOriginLink:true,linkKey:1};
        reply.result={...page,items:[link],total:1,search:{from:0,to:1,total:1},partialSearch:false};
      }else if(action?.type==='click'){
        reply.localActions=[{operationId:c.operationId,commandId,actionId:action.actionId,kind:'click',status:'confirmed',
          effect:false,authorizationVersion:c.authorizationVersion,accountId:task.accountId,
          origin,pageId,pageVersion:c.pageVersion,after:page}];
      }else if(kind==='extract'){
        const records=[{type:'heading',level:1,text:target.name}];
        if(commandId!=='shell') records.push({type:'text',text:commandId==='again' && task.id==='task_2' ?
          'The exhibition is closed.' : 'The exhibition is open.'});
        reply.result={mode:'article',records};
      }else if(action?.type==='read'){
        reply.readProof={origin,actionId:action.actionId,pageId,pageVersion:c.pageVersion,outcome:'verified'};
        reply.result.actions=[{actionId:action.actionId,text:target.name}];
      }
      return reply;
    }));
    await manager.profileStore.create({name:'Revalidation'});
    for(const changed of [false,true]){
      const op=await call(['ops','open',origin+'/0'],{goal:goal+changed,autoLearn:true});
      const send=body=>call(['ops','command',op.id],body);
      const pin=r=>({pageId:r.pageId,pageVersion:r.pageVersion});
      const click=async n=>{
        const f=await send({commandId:'find'+n,kind:'find',payload:{role:'link',directory:true}});
        return send({commandId:'go'+n,kind:'browse',...pin(f),
          payload:{actions:[{type:'click',guardLink:true,target:{ref:f.result.items[0].ref}}]}});
      };
      const article=(commandId,prior)=>send({commandId,kind:'extract',...(prior && pin(prior)),
        payload:{mode:'article',selector:'body',publicOnly:true}});
      await click(1);
      await send({...read,commandId:'part1',...pin(await article('settled'))});
      await click(2);
      const body=await article('body',await article('shell'));
      const provisional=await send({...read,commandId:'first-read',...pin(body)});
      assert.equal(provisional.learning,undefined);
      assert.notEqual(provisional.readProof.pageVersion,provisional.pageVersion);
      const fact=await send({...read,commandId:'part2',...pin(await article('again'))});
      assert.equal(fact.readProof.pageVersion,fact.pageVersion);
      assert.equal(fact.learning?.entrance,changed?undefined:true);
      assert.equal(fact.learning?.rechecked,changed?undefined:true);
      await call(['ops','stop',op.id]);
      const path=['part1','part2'];
      const audit=()=>manager.operationsService.reviewSitePath(op.id,path);
      const review=(choice='auto')=>call(['sites','review'],{operationId:op.id,commandId:'part2',path:choice,verdict:'accepted'});
      const before=await rules();
      if(changed){
        await assert.rejects(audit(),{code:'SITE_REVIEW_NOT_BOUND'});
        await assert.rejects(review(),e=>/SITE_REVIEW_NOT_BOUND/u.test(e.stdout+e.stderr));
        assert.deepEqual(await rules(),before);
      }else{
        assert.equal((await audit())[1].recheckedRead,'first-read');
        assert.ok(before.learned.find(row=>row.ruleId===fact.learning?.ruleId)?.approach);
        const first=await review();
        assert.equal(first.changed,true);
        assert.deepEqual(first.path,path);
        assert.equal(first.chain.length,2);
        const again=await review();
        assert.equal(again.changed,false);
        assert.deepEqual(again.path,path);
        assert.equal((await review(path)).changed,false);
      }
    }
  });

test('private automatic hints bind to original Manager receipts only; default, stale, failed and repeated reads do not teach',
  {timeout:90000},async t => {
    const site = 'archive.example.org', origin = 'https://' + site, url = origin + '/collection';
    const page = {pageId:'page-city',pageVersion:'1:doc:2',url};
    const {manager,call,rules} = await fixture(t, simulated(({id:taskId},{commandId,payload}) => {
      const action = payload.actions?.[0];
      const result = {commandId, ...page, status:'confirmed', identityStatus:{scope:'profile',websiteAccountVerified:false},
        result:{observation:{...page,items:[{...target,ref:'fresh-'+taskId}],total:1}}};
      if (action?.type === 'read') {
        const actionId = action.actionId;
        result.readProof = {actionId,origin,pageId:page.pageId,pageVersion:page.pageVersion,outcome:'verified'};
        result.result.actions = [{actionId,text:target.name}];
        if (commandId === 'stale') result.readProof.pageVersion = '1:doc:1';
        if (commandId === 'different') result.result.actions[0].text = 'Another object';
        if (commandId === 'missing') {
          result.status = 'stopped';
          result.needsDecision = true;
          result.reason = 'TARGET_NOT_FOUND';
          result.readProof.outcome = 'failed';
          result.readProof.reason = result.reason;
          result.result = {code:result.reason};
        }
      }
      return result;
    }));
    await manager.profileStore.create({name:'Simulated worker'});
    const open = body => call(['ops','open',url],{goal,...body});
    const send = (op,commandId) => call(['ops','command',op.id],{...read,commandId});
    const stop = op => call(['ops','stop',op.id]);
    const list = async op => (await call(['sites','list'],{operationId:op.id,site,
      includeCandidates:true,includeLearned:true})).rules;
    const defaultOp = await open({});
    assert.equal((await send(defaultOp,'read-title')).status,'confirmed');
    assert.deepEqual((await rules()).learned ?? [],[]);
    await stop(defaultOp);
    const first = await open({autoLearn:true});
    for (const key of ['stale','different']) assert.equal((await send(first,key)).status,'confirmed');
    assert.deepEqual((await rules()).learned ?? [],[]);
    await send(first,'read-title');
    await send(first,'read-title');
    await send(first,'same-task');
    const candidate = await list(first);
    assert.equal(candidate.length,1);
    assert.equal(candidate[0].status,'candidate');
    assert.equal(candidate[0].autoLearn,true);
    await stop(first);
    const disabled = await open({autoLearn:false});
    assert.equal(disabled.siteSkills,undefined);
    await send(disabled,'read-title');
    assert.equal((await list(disabled))[0].status,'candidate');
    await stop(disabled);
    const next = await open({autoLearn:true});
    const hint = next.siteSkills?.find(h => h.match === 'learned-read');
    assert.equal(hint?.ruleId,candidate[0].ruleId,JSON.stringify(next));
    assert.equal(hint.currentTarget.ref,'fresh-'+next.taskId);
    assert.equal(hint.verified,false);
    assert.equal(hint.requiresVerification,true);
    await send(next,'read-title');
    assert.equal((await list(next))[0].status,'active');
    const failure = await send(next,'missing');
    assert.equal(failure.reason,'TARGET_NOT_FOUND');
    assert.equal(failure.needsDecision,true);
    assert.deepEqual(await list(next),[]);
    const state = await rules();
    assert.equal(state.learned[0].status,'invalidated');
    assert.doesNotMatch(JSON.stringify(state),/archives|collection|example\.org|fresh-task/iu);
    await stop(next);
  });

test('Manager binds a fresh same-intent entrance after find, pinned ref click, extract and verified read; rollback removes both hints',
  {timeout:90000},async t => {
    const site = 'museum.example.org', origin = 'https://' + site;
    const source = origin + '/home', destination = origin + '/books';
    const clicks = [];
    const {manager,call,rules} = await fixture(t,simulated((task,command) => {
      const {commandId,kind,payload} = command;
      const taskId = task.id;
      const action = payload.actions?.[0];
      const pageId = 'page-'+taskId, ref = 'link-'+taskId;
      const heading = {role:'heading',name:target.name,ref:'heading-'+taskId};
      const link = {role:'link',tag:'a',name:'Public collections',ref,sameOriginLink:true,linkKey:1,region:'main'};
      if (action?.type === 'click') {
        clicks.push({actual:action.target,version:command.pageVersion,page:command.pageId});
        task.arrived = true;
      }
      const pageVersion = task.arrived ? '1:second:2' : '0:first:1';
      const url = task.arrived ? destination + (task.suffix || '') : source;
      const page = {pageId,pageVersion,url};
      const response = {commandId,...page,status:'confirmed',needsDecision:false,
        identityStatus:{scope:'profile',websiteAccountVerified:false},
        result:{observation:{...page,items:[task.arrived ? heading : link],total:1}}};
      if (kind === 'find') {
        const items = [link];
        if (commandId==='offscreen') items.push({...link,ref:'other',pointer:'offscreen'});
        task.suffix = ['duplicate','partial'].includes(commandId) ? '/'+commandId : '';
        if (commandId === 'duplicate') items.push({...link,ref:'other',linkKey:2});
        if (commandId === 'covered') link.pointer = 'covered';
        if (commandId === 'external') delete link.sameOriginLink;
        response.result = {...page,search:{from:0,to:3,total:3},items,total:3,matchedInWindow:items.length,
          partialSearch:commandId === 'partial'};
      } else if (action?.type==='click') {
        response.localActions=[{operationId:command.operationId,commandId,actionId:action.actionId,kind:'click',status:'confirmed',
          effect:false,authorizationVersion:command.authorizationVersion,accountId:task.accountId,
          origin,pageId,pageVersion:command.pageVersion,after:page}];
      } else if (kind === 'extract') {
        response.result = {mode:'article',text:'Collection inventory',records:[{type:'heading',level:1,text:target.name}]};
      } else if (action?.type === 'read') {
        const {actionId} = action;
        response.readProof = {origin,actionId,pageId,pageVersion,outcome:'verified'};
        response.result.actions = [{actionId,text:target.name}];
      }
      return response;
    }));
    await manager.profileStore.create({name:'Simulated route'});
    const open = (intent=goal) => call(['ops','open',source],{autoLearn:true,goal:intent});
    const command = (op,body) => call(['ops','command',op.id],body);
    const find = (op,commandId='discover') => command(op,{commandId,kind:'find',payload:{role:'link'}});
    const travel = async (op, found, hint, suffix='') => {
      const ref = hint?.currentTarget.ref ?? found.result.items[0].ref;
      const arrival = await command(op,{kind:'browse',commandId:'follow',pageId:found.pageId,pageVersion:found.pageVersion,
        payload:{actions:[{type:'click',guardLink:true,target:{ref}}]}});
      assert.equal(arrival.url,destination+suffix);
      const summary = await command(op,{kind:'extract',commandId:'article',payload:{mode:'article',publicOnly:true}});
      assert.equal(summary.result.text,'Collection inventory');
      const verified = await command(op,{...read,pageId:arrival.pageId,pageVersion:arrival.pageVersion});
      assert.equal(verified.readProof.outcome,'verified');
      assert.equal(verified.result.actions[0].text,target.name);
      return verified.learning;
    };
    const stop = op => call(['ops','stop',op.id]);
    const first = await open();
    const found = await find(first);
    assert.equal(found.siteSkills,undefined);
    const draft = await travel(first,found);
    assert.equal(draft?.status,'candidate');
    assert.ok((await rules()).learned[0].approach);
    await stop(first);
    const review=(op,verdict,patch)=>call(['sites','review'],{operationId:op.id,commandId:read.commandId,verdict,...patch});
    for(const patch of [{verdict:'yes'},{ruleId:draft.ruleId},{profileId:'fake'},{goal},{commandId:'article'}])
      await assert.rejects(review(first,'accepted',patch),e=>/INVALID_SITE_REVIEW|SITE_REVIEW_NOT_BOUND/u.test(e.stdout+e.stderr));
    assert.equal((await review(first,'accepted')).status,'candidate');
    assert.equal((await review(first,'accepted')).changed,false);
    await assert.rejects(review(first,'rejected'),e=>/SITE_REVIEW_CONFLICT/u.test(e.stdout+e.stderr));
    const different = await open('Find out the admission fees');
    assert.equal((await find(different)).siteSkills,undefined);
    await stop(different);
    const next = await open();
    for (const key of ['duplicate','partial','covered','external']) assert.equal((await find(next,key)).siteSkills,undefined);
    const fresh = await find(next);
    const hint = fresh.siteSkills?.find(h => h.match === 'approach');
    assert.equal(hint.review,'accepted');
    assert.equal(hint?.ruleId,draft.ruleId,JSON.stringify(fresh));
    assert.equal(hint.requiresVerification,true);
    assert.equal(hint.verified,false);
    assert.equal(hint.currentTarget.ref,'link-'+next.taskId);
    assert.equal((await travel(next,fresh,hint)).status,'active');
    assert.deepEqual(clicks,[first,next].map(op => ({actual:{ref:'link-'+op.taskId},
      version:'0:first:1',page:'page-'+op.taskId})));
    assert.doesNotMatch(JSON.stringify(await rules()),/collections|archives|task_|museum|\/books|\/home/iu);
    await stop(next);
    const active = await open();
    assert.equal((await find(active)).siteSkills[0].status,'active');
    const negative=await review(next,'rejected');
    assert.equal(negative.review,'rejected');
    assert.deepEqual(negative.reviews,{accepted:1,rejected:1});
    const avoided=(await find(active,'offscreen')).siteSkills;
    assert.deepEqual(avoided.map(h=>h.currentTarget.ref),['link-'+active.taskId,'other']);
    assert.ok(avoided.every(h=>h.match==='avoid-approach' && !h.verified && h.review==='rejected'));
    const rolled = await call(['sites','rollback'],{operationId:active.id,ruleId:draft.ruleId});
    assert.equal(rolled.rule.status,'rolled-back');
    assert.equal((await find(active,'verify-removed')).siteSkills,undefined);
    const listing = await call(['sites','list'],{operationId:active.id,site,includeLearned:true,includeCandidates:true});
    assert.deepEqual(listing.rules,[]);
    await stop(active);
    // Even a successful read at the destination can't make a truncated or
    // ambiguous source a safe entrance. Keep only the read itself.
    for (const key of ['duplicate','partial']) {
      const unsafeSource = await open();
      const search = await find(unsafeSource,key);
      const learned = await travel(unsafeSource,search,null,'/'+key);
      assert.equal(learned.status,'candidate');
      const stored = (await rules()).learned.find(rule => rule.ruleId === learned.ruleId);
      assert.equal(stored.approach,undefined);
      await stop(unsafeSource);
    }
  });
