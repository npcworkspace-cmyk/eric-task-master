import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { startRealtimeGauntlet } from './fixtures/agent-realtime-gauntlet.mjs';

const exec = promisify(execFile);
const sourceRoot = process.env.ERIC_REALTIME_GAUNTLET_SOURCE_DIR;
const sourceFile = (relative) => sourceRoot ? pathToFileURL(path.resolve(sourceRoot, 'src', relative)) : new URL(`../src/${relative}`, import.meta.url);
const { startManager } = await import(sourceFile('manager.mjs'));
const cli = fileURLToPath(sourceFile('cli.mjs'));
const origin = (url) => new URL(url).origin;
const contains = (value, pattern, response) => assert.match(value || '', pattern, JSON.stringify(response));

for (const variant of ['standard', 'reflow']) {
  test(`the Agent completes the ${variant} gauntlet in a single real Chrome operation`, { timeout: 120000 },
    (t) => runGauntlet(t, variant));
}

async function runGauntlet(t, variant) {
  const reflow = variant === 'reflow';
  const fixture = await startRealtimeGauntlet({ reflow });
  const state = await mkdtemp(path.join(os.tmpdir(), 'eric-realtime-gauntlet-'));
  let manager;
  let operation;
  const reportRoot = process.env.ERIC_REALTIME_GAUNTLET_REPORT_DIR;
  const reportDir = reportRoot ? path.join(reportRoot, variant) : undefined;
  const summary = { startedAt: new Date().toISOString(), browser: 'native Chrome', scenario: 'single-operation hostile-layout gauntlet',
    variant, operations: 0, commands: 0, checkpoints: [], status: 'running' };
  const timingEvidence = [];
  if (reportDir) summary.timings = [];
  t.after(async () => {
    if (manager) await manager.stop();
    await fixture.close();
    await rm(state, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    if (reportDir) {
      await mkdir(reportDir, { recursive: true });
      await writeFile(path.join(reportDir, 'gauntlet-evidence.json'),
        JSON.stringify({ ...summary, finishedAt: new Date().toISOString() }, null, 2), 'utf8');
    }
  });
  const note = 'Approve synthetic review A only';
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const common = ['--state-dir', state, '--port', String(manager.address.port), '--json'];
  const call = async (...args) => {
    try {
      const { stdout } = await exec(process.execPath, [cli, ...args, ...common], { windowsHide: true, timeout: 45000, maxBuffer: 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (error) {
      error.message += '\n' + (error.stdout || error.stderr || '');
      throw error;
    }
  };
  const run = async (kind, payload, status = 'confirmed', timingLabel) => {
    const commandId = `gauntlet-${++summary.commands}-${kind}`;
    const started = performance.now();
    const reply = await call('ops', 'command', operation.id, '--detail', 'full',
      '--input', JSON.stringify({ commandId, kind, payload: reportDir && timingLabel ? { ...payload, diagnostics: true } : payload }));
    if (reportDir) {
      const timing = { commandId, kind, status: reply.status, cliWallMs: Number((performance.now() - started).toFixed(3)),
        ...(timingLabel ? { label: timingLabel, workerMs: reply.diagnostics?.elapsedMs } : {}) };
      summary.timings.push(timing);
      if (timingLabel && reply.diagnostics?.evidenceRef) timingEvidence.push({ timing, ref: reply.diagnostics.evidenceRef,
        receiptRef: reply.diagnostics.receiptTimingRef });
    }
    assert.equal(reply.status, status, JSON.stringify(reply));
    return reply;
  };
  const act = (action, status, timingLabel) => run('batch', { actions: [action] }, status, timingLabel);
  const click = (selector, expected) => act({ type: 'click', target: { selector }, ...(expected ? { expected } : {}) });
  const mark = (name, reply, details = {}) => {
    summary.checkpoints.push({ name, commandId: reply.commandId, status: reply.status, ...details });
  };
  async function artifact(relativeName, copyName, attempts = 1) {
    let result;
    for (let attempt = 1; ; attempt++) {
      try { result = await call('files', operation.taskId, '--read', relativeName); break; }
      catch (error) {
        if (attempt >= attempts) throw error;
        await delay(100);
      }
    }
    assert.equal(result.artifact.eof, true);
    const data = Buffer.from(result.artifact.data, 'base64');
    assert.ok(data.length > 0);
    if (reportDir) {
      await mkdir(reportDir, { recursive: true });
      await writeFile(path.join(reportDir, copyName), data);
    }
    return data;
  }
  try {
    const { profile } = await call('profiles', 'create', 'Isolated realtime gauntlet');
    operation = await call('ops', 'start', '--profile', profile.id, '--input', JSON.stringify({
      goal: 'Verify guarded interactive operations on the synthetic local gauntlet',
      authorization: { origins: [origin(fixture.mainUrl), origin(fixture.frameUrl)], allowedActions: ['navigate', 'read', 'click', 'fill'] }
    }));
    assert.ok(operation.id && operation.taskId);
    summary.operations = 1;
    summary.operationId = operation.id;
    summary.taskId = operation.taskId;
    await act({ type: 'navigate', value: fixture.mainUrl, effect: false, expected: { url: fixture.mainUrl } });
    if (reflow) {
      const viewport = await run('viewport', { width: 960, height: 740 });
      assert.equal(viewport.result.requested.width, 960);
    }
    const duplicates = await run('find', { role: 'button', query: 'Open review', exact: true });
    assert.equal(duplicates.result.matchedInWindow, 2);
    await click('#reorder');
    const correct = await run('find', { role: 'button', query: 'Open review', exact: true, within: { selector: '#record-a' } });
    assert.equal(correct.result.matchedInWindow, 1);
    const openA = { type: 'click', target: { selector: '#row-a' }, expected: { selector: '#record-state', text: 'Reviewing record A' } };
    const guards = [{ selector: '#row-a', attribute: 'data-record', equals: 'A' }];
    const old = await run('prepare', { action: openA, guards });
    await click('#replace');
    const blocked = await act({ ...openA, preflightId: old.result.preflightId }, 'stopped');
    assert.equal(blocked.result.code, 'STALE_OBSERVATION');
    assert.equal(fixture.stats().openedA + fixture.stats().openedB, 0);
    mark('duplicate roles reordered; detached rehearsal refused before native dispatch', blocked);
    const current = await run('prepare', { action: openA, guards });
    const opened = await act({ ...openA, preflightId: current.result.preflightId });
    assert.equal(opened.result.verification.businessResultVerified, true);
    assert.equal(fixture.stats().openedA, 1);
    assert.equal(fixture.stats().openedB, 0);
    mark('exact record A opened, B untouched', opened);

    let frame;
    for (let i = 0; i < 8 && !frame; i++) {
      const frames = await run('frames', {});
      frame = frames.result.frames.find((candidate) => candidate.origin === origin(fixture.frameUrl) && !candidate.main);
      if (!frame) await delay(150);
    }
    assert.ok(frame, 'The explicitly authorized, isolated child frame must exist');
    const depth = await run('frames', { inspect: true, frameId: frame.frameId, shadowOnly: true, limit: 30 });
    const input = depth.result.items.find((candidate) => candidate.role === 'textbox' && candidate.name === 'Review note');
    assert.ok(input?.deepRef, JSON.stringify(depth));
    const filled = await act({ type: 'fill', target: { deepRef: input.deepRef, frameId: frame.frameId }, value: note,
      expected: { target: { selector: '#note-status', frameId: frame.frameId }, text: note } });
    assert.equal(filled.result.verification.businessResultVerified, true);
    await run('wait', { condition: { selector: '#review-status', text: note }, timeoutMs: 5000 });
    mark('native input crossed origins and closed Shadow DOM, with same-record readback', filled);

    const point = reflow ? { x: 116, y: 53 } : { x: 40, y: 35 };
    const firstImage = await run('capture', { target: { selector: '#canvas' } });
    assert.ok(firstImage.result.captureId && firstImage.result.visualCoordinates, JSON.stringify(firstImage));
    await click('#overlay-on');
    const unsafeImage = await act({ type: 'click', target: { captureId: firstImage.result.captureId, ...point },
      expected: { selector: '#canvas-status', text: 'Canvas mark accepted' } }, 'stopped');
    contains(unsafeImage.result.code, /STALE_CAPTURE|CAPTURE_TARGET_MISMATCH/, unsafeImage);
    assert.equal(fixture.stats().overlayHits + fixture.stats().canvasHits, 0);
    mark('stale screenshot refused with interception armed', unsafeImage);
    await click('#overlay-off');
    const safeImage = await run('capture', { target: { selector: '#canvas' } }, 'confirmed', 'top-canvas-capture');
    const image = await artifact(safeImage.evidenceRef, 'canvas-current.jpg');
    assert.equal(image.subarray(0, 2).toString('hex'), 'ffd8');
    const marked = await act({ type: 'click', target: { captureId: safeImage.result.captureId, ...point },
      expected: { selector: '#canvas-status', text: 'Canvas mark accepted' } }, 'confirmed', 'top-canvas-click');
    assert.equal(marked.result.verification.businessResultVerified, true);
    assert.equal(fixture.stats().canvasHits, 1);
    assert.equal(fixture.stats().overlayHits, 0);
    mark('new image hit canvas by pixels, no selector in dispatch', marked);

    await click('#seal-review', { selector: '#sealed-state', text: 'Review sealed for record A' });
    const requested = await run('verification-request', { predicate: {
      challenge: { role: 'heading', name: 'Fixture requires human review' },
      expected: { role: 'heading', name: 'Fixture review handed back' }
    } });
    assert.equal(requested.operationStatus, 'paused');
    await assert.rejects(call('ops', 'resume', operation.id), (error) => String(error.stderr).includes('VERIFICATION_LOCKED'));
    const requestId = requested.result.requestId;
    const waiting = await run('verification-wait', { requestId, timeoutMs: 1000 });
    assert.equal(waiting.result.locked, true);
    assert.equal(fixture.stats().posts, 0);
    fixture.clearHumanCheck(); // Out-of-band synthetic operator signal. The Agent never clears the challenge.
    const handed = await run('verification-wait', { requestId, timeoutMs: 7000 });
    assert.equal(handed.result.receipt.method, 'verified-observation');
    assert.equal(handed.operationStatus, 'running');
    mark('ordinary resume blocked; only the simulated operator signal permitted verified handback', handed);

    const canOpenVisual = await run('find', { role: 'button', query: 'Open frame canvas', exact: true });
    assert.equal(canOpenVisual.result.matchedInWindow, 1);
    await click('#open-visual');
    let visualFrame;
    for (let i = 0; i < 8 && !visualFrame; i++) {
      const frames = await run('frames', {});
      visualFrame = frames.result.frames.find(item => item.url === fixture.visualUrl);
      if (!visualFrame) await delay(150);
    }
    assert.ok(visualFrame?.frameId);
    const frameShot = await run('capture', { frameId: visualFrame.frameId, clip: { x: 0, y: 0, width: 165, height: 73 } }, 'confirmed', 'cross-origin-canvas-capture');
    assert.equal(frameShot.result.visualCoordinates, true);
    assert.equal(frameShot.result.frameId, visualFrame.frameId);
    await artifact(frameShot.evidenceRef, 'cross-origin-canvas.jpg');
    const frameMarked = await act({ type: 'click', target: { frameId: visualFrame.frameId, captureId: frameShot.result.captureId, x: 40, y: 35 },
      expected: { selector: '#visual-receipt', text: 'Frame canvas marked for record A' } }, 'confirmed', 'cross-origin-canvas-click');
    assert.equal(frameMarked.result.verification.businessResultVerified, true);
    assert.equal(fixture.stats().frameCanvasHits, 1);
    const unscoped = await run('screenshot', { clip: frameShot.result.clip });
    assert.equal(unscoped.result.mimeType, 'image/png');
    assert.equal((await artifact(unscoped.evidenceRef, 'embedded-masked.png')).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    await click('#close-visual', { selector: '#visual-frame', state: 'absent' });
    mark('cross-origin Canvas clicked by scoped screenshot pixels; exact record acknowledged in parent', frameMarked);

    const commit = { type: 'click', target: { selector: '#commit' },
      dialog: { type: 'confirm', message: 'Commit fixture record A?', decision: 'accept' },
      evidence: { type: 'response', url: fixture.submitUrl, method: 'POST', status: 200 },
      expected: { selector: '#receipt', text: 'Receipt GAUNTLET-A-001' } };
    const commitGuards = [{ selector: '#record-state', text: 'Reviewing record A' }, { selector: '#review-status', text: note },
      { selector: '#canvas-status', text: 'Canvas mark accepted' }, { selector: '#visual-receipt', text: 'Frame canvas marked for record A' }];
    const plan = await run('prepare', { action: commit, guards: commitGuards });
    assert.ok(plan.result.preflightId);
    const saved = await act({ ...commit, preflightId: plan.result.preflightId });
    assert.equal(saved.result.verification.businessResultVerified, true, JSON.stringify(saved));
    assert.deepEqual(saved.result.actions[0].result.dialog, { type: 'confirm', decision: 'accept' });
    assert.equal(saved.result.actions[0].result.eventEvidence.status, 200);
    const duplicate = await run('prepare', { action: commit, guards: commitGuards });
    assert.equal(duplicate.result.outcome, 'already-satisfied');
    assert.equal(duplicate.result.preflightId, null);
    assert.equal(fixture.stats().posts, 1);
    assert.deepEqual(fixture.stats().submissions, [{ recordId: 'A', note, canvasMarked: true }]);
    mark('one verified POST, exact native confirm, no duplicate approval', saved);

    const popup = await act({ type: 'click', target: { selector: '#popup' },
      evidence: { type: 'popup', url: fixture.popupUrl } });
    const newPage = popup.result.actions[0].result.eventEvidence.openedPageId;
    assert.ok(newPage);
    await run('select-tab', { pageId: newPage });
    const source = await act({ type: 'click', target: { selector: '#download' },
      evidence: { type: 'download', url: fixture.downloadUrl } });
    const file = source.result.actions[0].result.eventEvidence;
    contains(file.evidenceRef, /gauntlet-receipt\.txt$/u, source);
    const receipt = await artifact(file.evidenceRef, 'gauntlet-receipt.txt');
    assert.equal(receipt.length, file.bytes);
    assert.equal(receipt.toString('utf8'), 'Receipt GAUNTLET-A-001\nRecord A\n');
    assert.equal(fixture.stats().downloads, 1);
    mark('approved popup causally bound, file obtained from it', source, { bytes: receipt.length });

    // Read timing artifacts after all page actions so measurement retrieval cannot change a visual observation.
    for (const { timing, ref, receiptRef } of timingEvidence) {
      const data = await artifact(ref, `${timing.label}-timing.json`);
      const diagnostic = JSON.parse(data.toString('utf8'));
      timing.workerRecordedThrough = diagnostic.recordedThrough;
      timing.workerStages = diagnostic.stages.filter(({ elapsedMs }) => Number.isFinite(elapsedMs))
        .map(({ stage, event, elapsedMs }) => ({ stage, event, elapsedMs }));
      if (receiptRef) {
        const receiptTiming = JSON.parse((await artifact(receiptRef, `${timing.label}-receipt-timing.json`, 6)).toString('utf8'));
        timing.receiptDiagnostics = receiptTiming;
      }
    }

    const stopped = await call('ops', 'stop', operation.id);
    const { profiles } = await call('profiles', 'list');
    assert.equal(stopped.status, 'stopped');
    assert.equal(profiles.find((item) => item.id === profile.id)?.state, 'idle');
    summary.stats = fixture.stats();
    summary.release = 'idle';
    summary.status = 'passed';
  } catch (error) {
    summary.status = 'failed';
    summary.error = error.message;
    summary.stats = fixture.stats();
    throw error;
  }
}
