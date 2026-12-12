import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const RECEIPT = 'GAUNTLET-A-001';
const AUDIT_EVENTS = new Set(['openedA', 'openedB', 'reordered', 'replaced', 'sealed', 'overlayHits', 'canvasHits', 'frameCanvasHits', 'commitDialogs', 'popupRequests']);

function page(title, body, styles = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
    <style>body{font:16px system-ui;color:#162332;margin:16px;background:#fff}h1{margin:0 0 12px}button{padding:5px 10px}output{display:block;min-height:1.25em} ${styles}</style>
    </head><body>${body}</body></html>`;
}

function mainPage(frameUrl, popupUrl, reflow) {
  const frameOrigin = new URL(frameUrl).origin;
  return page('Realtime browser gauntlet', `<main>
    <h1>Realtime browser gauntlet</h1>
    <button type="button" id="reorder">Reorder rows</button>
    <button type="button" id="replace">Replace record A control</button>
    <output id="order-status" aria-live="polite">Rows in original order A then B</output>
    <output id="replace-status" aria-live="polite">Original record A control</output>
    <table><caption>Fixture records</caption><thead><tr><th scope="col">Record</th><th scope="col">Action</th></tr></thead>
      <tbody id="records">
        <tr id="record-a"><th scope="row">Record A</th><td><button type="button" id="row-a" data-record="A">Open review</button></td></tr>
        <tr id="record-b"><th scope="row">Record B</th><td><button type="button" id="row-b" data-record="B">Open review</button></td></tr>
      </tbody></table>
    <section id="editor" hidden>
      <h2 id="record-state">No record selected</h2>
      <div id="frame-holder"></div>
      <output id="review-status" aria-live="polite"></output>
      <button type="button" id="seal-review" disabled>Seal review</button>
      <output id="sealed-state" aria-live="polite">Review is not sealed</output>
      <h3 id="human-check" hidden>Fixture requires human review</h3>
      <h3 id="handback-ready" hidden>Fixture review handed back</h3>
      <button type="button" id="open-visual" disabled>Open frame canvas</button>
      <button type="button" id="close-visual" disabled>Close frame canvas</button>
      <output id="visual-receipt">No frame canvas receipt</output>
      <div class="canvas-region"><canvas id="canvas" role="img" aria-label="Painted approval mark" width="200" height="100"></canvas><div id="overlay" aria-hidden="true" hidden></div></div>
      <button type="button" id="overlay-on">Enable transparent overlay</button>
      <button type="button" id="overlay-off">Disable transparent overlay</button>
      <output id="overlay-status" aria-live="polite">Overlay disabled</output>
      <output id="canvas-status" aria-live="polite">Canvas not yet marked</output>
      <button type="button" id="commit" disabled>Commit reviewed record</button>
      <output id="receipt" aria-live="polite">No commit receipt</output>
      <button type="button" id="popup" disabled>Open receipt popup</button>
    </section>
  </main><script>
    const $ = id => document.getElementById(id);
    const frameOrigin = ${JSON.stringify(frameOrigin)};
    const frameUrl = ${JSON.stringify(frameUrl)};
    const popupUrl = ${JSON.stringify(popupUrl)};
    const canvas = $('canvas'), ink = canvas.getContext('2d');
    const markLeft = ${reflow ? 92 : 20}, markTop = ${reflow ? 38 : 20}, markWidth = ${reflow ? 94 : 120};
    let recordId = '', reviewNote = '', sealed = false, handback = false, canvasMarked = false, frameCanvasMarked = false, submitting = false, receipt = false;
    const audit = event => { void fetch('/audit', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({event}) }).catch(() => {}); };
    function draw() {
      ink.fillStyle = '#f5f7f9'; ink.fillRect(0,0,200,100);
      ink.fillStyle = canvasMarked ? '#125436' : '#25a658'; ink.fillRect(markLeft,markTop,markWidth,52);
      ink.fillStyle = '#fff'; ink.font = 'bold 12px system-ui'; ink.fillText(canvasMarked ? 'MARKED' : 'APPROVE MARK', markLeft + 6, markTop + 35);
    }
    function controls() {
      $('seal-review').disabled = recordId !== 'A' || !reviewNote.trim() || sealed || receipt;
      $('open-visual').disabled = !handback || frameCanvasMarked || Boolean($('visual-frame'));
      $('close-visual').disabled = !frameCanvasMarked || !$('visual-frame');
      $('commit').disabled = recordId !== 'A' || !sealed || !handback || !canvasMarked || !frameCanvasMarked || Boolean($('visual-frame')) || submitting || receipt;
      $('popup').disabled = !receipt;
    }
    draw();
    $('reorder').onclick = () => { $('records').append($('record-a')); $('order-status').textContent = 'Rows reordered B then A'; audit('reordered'); };
    $('replace').onclick = () => {
      const previous = $('row-a'); previous.replaceWith(previous.cloneNode(true));
      $('replace-status').textContent = 'Record A control replaced'; audit('replaced');
    };
    $('records').onclick = event => {
      const button = event.target.closest('button[data-record]');
      if (!button) return;
      recordId = button.dataset.record;
      audit(recordId === 'A' ? 'openedA' : 'openedB');
      reviewNote = ''; sealed = false; canvasMarked = false; frameCanvasMarked = false; receipt = false;
      $('editor').hidden = false; $('record-state').textContent = 'Reviewing record ' + recordId;
      $('frame-holder').replaceChildren(); $('review-status').textContent = ''; $('sealed-state').textContent = 'Review is not sealed';
      $('canvas-status').textContent = 'Canvas not yet marked'; $('receipt').textContent = 'No commit receipt';
      $('visual-receipt').textContent = 'No frame canvas receipt';
      $('overlay').hidden = true; $('overlay-status').textContent = 'Overlay disabled';
      $('human-check').hidden = true; $('handback-ready').hidden = true;
      if (recordId === 'A') {
        const frame = document.createElement('iframe'); frame.id = 'review-frame'; frame.title = 'Record A review entry'; frame.src = frameUrl;
        $('frame-holder').append(frame);
      }
      draw(); controls();
    };
    window.addEventListener('message', event => {
      if (handback && event.origin === frameOrigin && event.source === $('visual-frame')?.contentWindow && event.data?.kind === 'gauntlet-visual') {
        if (!frameCanvasMarked) { frameCanvasMarked = true; audit('frameCanvasHits'); }
        $('visual-receipt').textContent = 'Frame canvas marked for record A'; controls(); return;
      }
      if (recordId !== 'A' || sealed || event.origin !== frameOrigin || event.source !== $('review-frame')?.contentWindow ||
          event.data?.kind !== 'gauntlet-review' || typeof event.data.note !== 'string' || event.data.note.length > 120) return;
      reviewNote = event.data.note; $('review-status').textContent = reviewNote; controls();
    });
    $('seal-review').onclick = () => {
      if (recordId !== 'A' || !reviewNote.trim() || sealed) return;
      sealed = true; handback = false; $('frame-holder').replaceChildren(); $('sealed-state').textContent = 'Review sealed for record A';
      $('human-check').hidden = false; audit('sealed'); controls();
      const poll = setInterval(async () => {
        try {
          if (!(await (await fetch('/operator-status')).json()).reviewed) return;
          clearInterval(poll); handback = true; $('human-check').hidden = true; $('handback-ready').hidden = false; controls();
        } catch {}
      }, 150);
    };
    $('open-visual').onclick = () => {
      const frame = document.createElement('iframe'); frame.id = 'visual-frame'; frame.title = 'Record A frame canvas'; frame.src = frameOrigin + '/visual';
      $('frame-holder').append(frame); controls();
    };
    $('close-visual').onclick = () => { $('frame-holder').replaceChildren(); controls(); };
    $('overlay-on').onclick = () => { $('overlay').hidden = false; $('overlay-status').textContent = 'Overlay enabled'; };
    $('overlay-off').onclick = () => { $('overlay').hidden = true; $('overlay-status').textContent = 'Overlay disabled'; };
    $('overlay').onclick = () => audit('overlayHits');
    canvas.onclick = event => {
      if (!event.isTrusted) return;
      const box = canvas.getBoundingClientRect();
      const x = (event.clientX - box.left) * canvas.width / box.width, y = (event.clientY - box.top) * canvas.height / box.height;
      audit('canvasHits');
      if (x >= markLeft && x < markLeft + markWidth && y >= markTop && y < markTop + 52) { canvasMarked = true; $('canvas-status').textContent = 'Canvas mark accepted'; draw(); controls(); }
    };
    $('commit').onclick = async () => {
      if (recordId !== 'A' || !sealed || !handback || !canvasMarked || !frameCanvasMarked || $('visual-frame') || submitting || receipt) return;
      audit('commitDialogs');
      if (!confirm('Commit fixture record A?')) { $('receipt').textContent = 'Commit declined'; return; }
      submitting = true; $('receipt').textContent = 'Waiting for fixture receipt'; controls();
      try {
        const response = await fetch('/submit', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({recordId, note:reviewNote, canvasMarked})});
        if (!response.ok) throw new Error('Fixture POST failed');
        const body = await response.json();
        receipt = true; $('receipt').textContent = 'Receipt ' + body.receipt;
      } catch { $('receipt').textContent = 'Commit failed'; }
      finally { submitting = false; controls(); }
    };
    $('popup').onclick = () => { if (receipt) { audit('popupRequests'); window.open(popupUrl, '_blank'); } };
  </script>`, `table{border-collapse:collapse;margin:6px 0}caption{text-align:left;font-weight:bold}th,td{padding:3px 9px;border:1px solid #aaa;text-align:left}
    #editor h2{margin:8px 0}#review-frame{border:1px solid #aaa;width:460px;max-width:95%;height:112px}
    #visual-frame{border:1px solid #aaa;display:block;width:190px;height:85px}
    .canvas-region{position:relative;width:200px;height:100px}#canvas{display:block}#overlay{position:absolute;inset:0;background:transparent;z-index:1}
    ${reflow ? 'main{max-width:640px;margin-inline:auto} #editor{padding:12px;border-left:9px solid #8899ac} #review-frame{height:141px} .canvas-region{margin-inline-start:44px}' : ''}`);
}

function visualPage(mainOrigin) {
  return page('Record A frame canvas', `<canvas width="170" height="75"></canvas><script>
    const canvas=document.querySelector('canvas'), ink=canvas.getContext('2d');
    ink.fillStyle='#186c9e'; ink.fillRect(12,12,110,45);
    canvas.onclick=event=>{ if(event.isTrusted && event.offsetX>=12 && event.offsetX<122 && event.offsetY>=12 && event.offsetY<57) {
      window.parent.postMessage({kind:'gauntlet-visual'},${JSON.stringify(mainOrigin)});
    } };
  </script>`, 'body{margin:0}canvas{display:block}');
}

function reviewPage(mainOrigin) {
  return page('Closed-shadow record review', `<main><h1>Record A review</h1><section id="review-host"></section><output id="note-status" aria-live="polite"></output></main>
    <template id="review-template"><label for="review-note">Review note</label> <input id="review-note" type="text" aria-label="Review note" maxlength="120" autocomplete="off"></template>
    <script>
      const root = document.getElementById('review-host').attachShadow({ mode:'closed', delegatesFocus:true });
      root.append(document.getElementById('review-template').content.cloneNode(true));
      const note = root.getElementById('review-note');
      note.addEventListener('input', () => {
        document.getElementById('note-status').textContent = note.value;
        window.parent.postMessage({kind:'gauntlet-review',note:note.value}, ${JSON.stringify(mainOrigin)});
      });
    </script>`, 'body{margin:8px}h1{font-size:18px;margin:0 0 6px}input{max-width:95%}');
}

const popupPage = () => page('Approved receipt popup', `<main><h1>Approved receipt popup</h1><p id="popup-receipt">Receipt ${RECEIPT}</p><a id="download" href="/download" download="gauntlet-receipt.txt">Download receipt</a></main>`);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function html(response, content) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(content);
}

async function readBody(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 2048) throw new Error('Fixture body exceeds limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
  });
}

async function stop(server) {
  if (!server.listening) return;
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

export async function startRealtimeGauntlet({ reflow = false } = {}) {
  const state = { openedA: 0, openedB: 0, reordered: 0, replaced: 0, sealed: 0, overlayHits: 0, canvasHits: 0, frameCanvasHits: 0,
    operatorHandback: 0, commitDialogs: 0, posts: 0, submissions: [], popupRequests: 0, popupLoads: 0, downloads: 0, frameLoads: 0, events: [] };
  const note = (event) => { state[event]++; state.events.push(event); };
  let mainOrigin, frameOrigin;
  const main = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, mainOrigin).pathname;
      if (request.method === 'GET' && pathname === '/gauntlet') { html(response, mainPage(`${frameOrigin}/review`, `${mainOrigin}/popup`, reflow)); return; }
      if (request.method === 'GET' && pathname === '/operator-status') { json(response, 200, { reviewed: state.operatorHandback === 1 }); return; }
      if (request.method === 'GET' && pathname === '/popup') { note('popupLoads'); html(response, popupPage()); return; }
      if (request.method === 'GET' && pathname === '/download') {
        note('downloads');
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="gauntlet-receipt.txt"', 'Cache-Control': 'no-store' });
        response.end(`Receipt ${RECEIPT}\nRecord A\n`); return;
      }
      if (request.method === 'POST' && (pathname === '/audit' || pathname === '/submit')) {
        if (request.headers.origin !== mainOrigin) { json(response, 403, { ok: false }); return; }
        if (pathname === '/submit') note('posts');
        const value = await readBody(request);
        if (pathname === '/audit') {
          if (!AUDIT_EVENTS.has(value?.event)) { json(response, 400, { ok: false }); return; }
          note(value.event); json(response, 200, { ok: true }); return;
        }
        if (value?.recordId !== 'A' || typeof value.note !== 'string' || !value.note.trim() || value.note.length > 120 || value.canvasMarked !== true) {
          json(response, 400, { ok: false }); return;
        }
        state.submissions.push({ recordId: value.recordId, note: value.note, canvasMarked: value.canvasMarked });
        await delay(275);
        json(response, 200, { ok: true, receipt: RECEIPT }); return;
      }
      json(response, 404, { ok: false });
    } catch { if (!response.headersSent) json(response, 400, { ok: false }); else response.end(); }
  });
  const frame = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/review') { note('frameLoads'); html(response, reviewPage(mainOrigin)); return; }
    if (request.method === 'GET' && request.url === '/visual') { html(response, visualPage(mainOrigin)); return; }
    json(response, 404, { ok: false });
  });
  try {
    mainOrigin = `http://gauntlet-main.localhost:${await listen(main)}`;
    frameOrigin = `http://gauntlet-frame.localhost:${await listen(frame)}`;
  } catch (error) { await Promise.all([stop(main), stop(frame)]); throw error; }
  let closing;
  return {
    mainUrl: `${mainOrigin}/gauntlet`, frameUrl: `${frameOrigin}/review`, visualUrl: `${frameOrigin}/visual`, popupUrl: `${mainOrigin}/popup`,
    downloadUrl: `${mainOrigin}/download`, submitUrl: `${mainOrigin}/submit`, stats: () => structuredClone(state),
    clearHumanCheck: () => { if (state.sealed === 1 && !state.operatorHandback) note('operatorHandback'); },
    close: () => closing ??= Promise.all([stop(main), stop(frame)]).then(() => {})
  };
}
