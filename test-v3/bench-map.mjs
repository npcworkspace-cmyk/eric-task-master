import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMapFixture } from './fixtures/map-cli.mjs';

// Manual benchmark; not a CI speed threshold. The same Manager and Profile
// alternate lanes. Measure first command through independent result read,
// not teardown, model deliberation, tokens or internet transport.
const page = `<!doctype html><main><h1>Cost calculator</h1>
<label>Units <input id="n"></label>
<label>Format <select id="fmt"><option value="box">box</option><option value="tray">tray</option></select></label>
<button type="button" onclick="calculate()">Calculate</button><article></article>
<script>
function calculate() {
 const total = document.querySelector('#n').value * (document.querySelector('#fmt').value === 'tray' ? 7 : 3);
 document.querySelector('article').innerHTML='<h2>Total '+total+'</h2>';
 fetch('/record/'+total);
}
</script></main>`;
const plan = {publicLocal:true,steps:[
  {type:'fill',target:'Units',value:'13'},
  {type:'select',target:'Format',value:'tray'},
  {type:'click',target:'Calculate',expect:'Total 91'},
  {type:'read',target:'Total 91',expect:'Total 91'}
]};

test('compare one predeclared managed plan with separate public CLI commands', {timeout:180000},async t=>{
  const {url,records,call} = await startMapFixture(t,page);
  const queries = plan.steps.map(row=>row.target);
  async function run(lane) {
    let calls = 0, bytes = 0, id;
    const ask = async (args,body) => {
      const result = await call(['ops',...args],body);
      calls++;
      bytes += Buffer.byteLength(JSON.stringify(result));
      return result;
    };
    try {
      let started=performance.now();
      const options = ['--profile','Map lab','--goal','Calculate the total'];
      const managed = lane.startsWith('managed');
      const warm = lane.endsWith('-warm');
      let r=await ask([managed?'begin':'open',url,...options],managed ? (warm ? {} : {plan}) : {openProbe:{queries}});
      id = r.id;
      if (warm) {
        assert.equal(r.status,'confirmed');
        calls = bytes = 0;
        started=performance.now();
        if (managed) r=await ask(['execute',id],{after:r.after,plan});
      }
      if (managed) {
        assert.equal(r.verified,true,JSON.stringify(r));
        assert.equal(r.steps.at(-1).text,'Total 91');
      } else {
        assert.equal(r.status,'confirmed');
        for (const [index,step] of plan.steps.entries()) {
          const target = step.type==='read' ? {role:'heading',name:step.target} : {selector:['#n','#fmt','button'][index]};
          const expected = step.type==='read' ? undefined : step.type==='click' ?
            {target:{text:step.expect},text:step.expect,state:'visible',url} : {target,value:step.value,state:'visible',url};
          const action = {type:step.type,target,expected,value:step.type==='select'?{value:step.value}:step.value};
          const next = queries.slice(index+1);
          r=await ask(['command',id],{kind:'browse',pageId:r.pageId,pageVersion:r.pageVersion,payload:{
            actions:[action],preconditions:[{target,url,state:step.type==='read'?'visible':'actionable'}],
            ...(step.type==='click' && {stopConditions:[expected]}),verify:expected?[expected]:[],
            nextProbe:{queries:next.length?next:[step.target]},timeoutMs:6000
          }});
          assert.equal(r.status,'confirmed',JSON.stringify(r).slice(0,600));
          if (expected) assert.equal(r.result.actions[0].expectedMatched,true);
        }
        assert.equal(r.result.actions[0].text,'Total 91');
      }
      return {lane,ms:Math.round(performance.now()-started),calls,bytes};
    } finally { if (id) await call(['ops','stop',id]); }
  }
  const samples=[];
  for (const suffix of ['', '-warm']) {
    for (const lane of ['separate','managed','managed','separate','separate','managed']) samples.push(await run(lane+suffix));
  }
  assert.deepEqual(records,Array(12).fill('91'));
  t.diagnostic(JSON.stringify(samples));
});
