import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startMapFixture } from './fixtures/map-cli.mjs';

test('Desktop CLI handoff locks the original task and requires positive human readback', {
  skip: !['darwin', 'win32'].includes(process.platform) ||
    (Boolean(process.env.CI) && process.env.TASKMASTER_DESKTOP_ACCEPTANCE !== '1'), timeout: 100_000
}, async t => {
  const { url, call, ops, records } = await startMapFixture(t, (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const send = (status, html) => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<!doctype html><main>' + html + '</main>');
    if (pathname === '/limited') {
      return send(429, '<h1>Verify you are human</h1>');
    }
    if (pathname === '/ready') {
      return send(200, '<h1>Fixture destination</h1>');
    }
    if (pathname === '/fixture-state') {
      return res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
        .end(ready ? 'ready' : 'waiting');
    }
    if (pathname === '/') return send(200, `
      <h1>Verify you are human</h1><button onclick="fetch('/record/replayed')">Never dispatch</button>
      <script>
        const poll = setInterval(async () => {
          if (await (await fetch('/fixture-state')).text() === 'ready') {
            clearInterval(poll); location.assign('/ready');
          }
        }, 200);
      </script>`);
    res.writeHead(204).end();
  });
  let ready = false;
  const options = { windowMode: 'handoff' };
  const opened = await call(['open', url, '--profile', 'Map lab'], options);
  assert.equal(opened.state, 'blocked', JSON.stringify(opened));
  assert.equal(opened.result.verificationHandoff.window, process.platform === 'darwin' ?
    'open-from-dock' : 'shown-without-focus', JSON.stringify(opened));
  const { requestId, pageId } = opened.result.verificationHandoff;
  const run = (kind, payload = {}) => ops('command', { kind, payload });
  const state = reply => reply.command?.reply ?? reply;
  await ops('resume', undefined, 'VERIFICATION_LOCKED');
  const click = { kind: 'batch', payload: { actions: [{ type: 'click', effect: false, target: { selector: 'button' } }] } };
  await ops('command', click, 'OPERATION_NOT_RUNNING');
  const handback = (userConfirmed, name = 'Fixture destination') => run('verification-handback', {
    requestId, userConfirmed, reason: 'Fixture human handback', expected: { role: 'heading', name }
  });
  assert.equal(state(await handback(false)).reason, 'VERIFICATION_HUMAN_CONFIRMATION_REQUIRED');
  assert.equal(state(await handback(true, 'Never rendered')).reason, 'VERIFICATION_NOT_CLEARED');
  ready = true;
  let result, observed;
  for (let i = 0; i < 14; i++) {
    observed = await call(['see', opened.id]);
    if (observed.url === new URL('/ready', url).href) break;
    await new Promise(resolve => setTimeout(resolve, 350));
  }
  assert.equal(observed?.url, new URL('/ready', url).href);
  result = state(await handback(true));
  assert.equal(result.result?.window, 'hidden', JSON.stringify(result));
  assert.equal(result.result.receipt.pageId, pageId);
  assert.notEqual(result.result.receipt.pageVersion, opened.pageVersion);
  observed = await call(['see', opened.id]);
  assert.equal(observed.state, 'ready', JSON.stringify(observed));
  assert.equal(observed.pageId, pageId);
  assert.deepEqual(records, []);
  assert.equal((await call(['close', opened.id])).state, 'closed');

  const denied = await call(['open', new URL('/limited', url).href, '--profile', 'Map lab'], options);
  assert.equal(denied.reason, 'ACCESS_BARRIER', JSON.stringify(denied));
  assert.equal(denied.result.verificationHandoff, undefined);
  const requested = await run('verification-status');
  assert.equal(state(requested).result.state, 'idle');
  assert.equal((await call(['close', denied.id])).state, 'closed');
});
