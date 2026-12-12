import { createServer } from 'node:http';

// Test-only: three fixed lanes, no external resources, no persisted state.
const lanes = new Map(['workbuddy', 'deepseek', 'codex'].map(lane => [lane, { step: 0, firstAt: null, lastAt: null }]));
const laneRoute = /^\/lane\/(workbuddy|deepseek|codex)(\/advance)?$/u;

function page(lane, step) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Local Agent fixture — ${lane}</title>
<style>
  body { max-inline-size: 44rem; margin: 2rem auto; padding: 0 1rem; font: 1rem/1.5 system-ui, sans-serif; color: #132432; background: #f5f9fc; }
  section { padding: .75rem 1rem 1rem; margin-block: 1rem; border: 1px solid #aabcc8; border-radius: .5rem; background: #fff; }
  button { min-block-size: 2.75rem; padding-inline: .75rem; font: inherit; }
  output { display: inline-block; margin-inline: .5rem; font: 1rem ui-monospace, monospace; }
  #probe-area { display: inline-block; position: relative; }
  #mask { position: absolute; inset: 0; z-index: 1; background: transparent; }
  #notice { position: fixed; inset: auto 1rem 1rem auto; margin: 0; max-inline-size: min(20rem, 70vw); padding: .75rem; color: #132432; background: #edf7ff; }
</style>
<script defer src="/fixture.js"></script></head>
<body data-lane="${lane}" data-step="${step}"><main>
  <h1>Local Agent fixture: ${lane}</h1>
  <p id="checkpoint">lane:${lane}:ready</p>
  <section aria-labelledby="step-title">
    <h2 id="step-title">Verified progress</h2>
    <button id="advance" type="button" disabled>Advance</button>
    <output id="step" for="advance">step:${step}</output>
    <p id="activity-error" role="status"></p>
  </section>
  <section aria-labelledby="obstacle-title">
    <h2 id="obstacle-title">Optional obstacles</h2>
    <p>The transparent mask only intercepts the probe area. The popup never blocks Advance.</p>
    <div id="probe-area"><button id="probe" type="button">Probe</button><div id="mask" aria-hidden="true" hidden></div></div>
    <button id="clear-mask" type="button">Clear transparent mask</button>
    <output id="mask-state" for="clear-mask">mask:clear</output>
    <output id="probe-state" for="probe">probe:0</output>
    <p><button id="show-popup" type="button" commandfor="notice" command="show-popover">Show test popup</button>
    <button id="dismiss-popup" type="button" commandfor="notice" command="hide-popover">Dismiss test popup</button></p>
  </section>
  <aside id="notice" popover="manual" aria-label="Test popup" hidden><p id="popup-message">popup:${lane}:0</p></aside>
</main></body></html>`;
}

const browserScript = String.raw`
'use strict';
const byId = id => document.getElementById(id);
const lane = document.body.dataset.lane;
let step = Number(document.body.dataset.step), probes = 0;
let seed = [...lane].reduce((value, letter) => Math.imul(value, 31) + letter.charCodeAt(0), 0);
const advance = byId('advance'), notice = byId('notice');
const nativePopover = typeof notice.showPopover === 'function';
const nativeCommands = nativePopover && 'commandForElement' in HTMLButtonElement.prototype;
if (nativePopover) notice.hidden = false;
const openPopup = () => { if (nativePopover) notice.showPopover(); else notice.hidden = false; };
const closePopup = () => { if (nativePopover) notice.hidePopover(); else notice.hidden = true; };
if (!nativeCommands) {
  byId('show-popup').addEventListener('click', openPopup);
  byId('dismiss-popup').addEventListener('click', closePopup);
}
function setMask(active) {
  byId('mask').hidden = !active;
  byId('mask-state').textContent = active ? 'mask:active' : 'mask:clear';
}
byId('clear-mask').addEventListener('click', () => setMask(false));
byId('probe').addEventListener('click', () => { byId('probe-state').textContent = 'probe:' + ++probes; });
advance.addEventListener('click', async (event) => {
  if (!event.isTrusted || advance.disabled) return;
  advance.disabled = true;
  const error = byId('activity-error');
  error.textContent = '';
  try {
    const reply = await fetch('/lane/' + lane + '/advance', { method: 'POST', body: String(step + 1) });
    if (!reply.ok) throw new Error('Unconfirmed step');
    const receipt = await reply.json();
    if (receipt.step !== step + 1) throw new Error('Mismatched step');
    step = receipt.step;
    byId('step').textContent = 'step:' + step;
    byId('popup-message').textContent = 'popup:' + lane + ':' + step;
    if (step % 4 === 0) setMask(true);
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    if (seed % 7 === 0) openPopup();
  } catch {
    error.textContent = 'Step unconfirmed. Check the lane status before attempting another step.';
  } finally { advance.disabled = false; }
});
advance.disabled = false;
`;

const policy = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const json = (reply, code, value) => send(reply, code, 'application/json', JSON.stringify(value));
function send(reply, status, type, body) {
  reply.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store',
    'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff' });
  reply.end(body);
}

const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 1000 }, async (request, reply) => {
  if (request.headers.host !== `127.0.0.1:${server.address().port}`) return json(reply, 400, { error: 'invalid-host' });
  const route = laneRoute.exec(request.url);
  if (request.method === 'GET') {
    if (request.url === '/status') return json(reply, 200, { lanes: Object.fromEntries(lanes) });
    if (request.url === '/fixture.js') return send(reply, 200, 'text/javascript', browserScript);
    if (route && !route[2]) return send(reply, 200, 'text/html', page(route[1], lanes.get(route[1]).step));
  } else if (request.method === 'POST' && route?.[2]) {
    if (request.headers.origin !== `http://${request.headers.host}`) return json(reply, 403, { error: 'invalid-origin' });
    let raw = '';
    try {
      for await (const part of request.setEncoding('utf8')) {
        raw += part;
        if (raw.length > 8) return json(reply, 400, { error: 'invalid-step' });
      }
    } catch { return; }
    const state = lanes.get(route[1]);
    if (!/^[1-9]\d{0,7}$/u.test(raw) || Number(raw) !== state.step + 1) return json(reply, 409, { error: 'unexpected-step' });
    state.step += 1;
    state.lastAt = new Date().toISOString();
    state.firstAt ??= state.lastAt;
    return json(reply, 200, state);
  }
  return json(reply, 404, { error: 'not-found' });
});

server.listen(0, '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}` })}\n`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
