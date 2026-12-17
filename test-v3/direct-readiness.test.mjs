import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { runAgentCli } from '../src/lib/agent-cli.mjs';
import { canStream, directReceipt } from '../src/lib/direct-command.mjs';

const blocked = { readiness: { state: 'blocked' } };

test('explicit blocked readiness stops the whole receipt without a separate barrier', () => {
  for (const fields of [blocked, { result: blocked }, { observation: blocked },
    { result: { observation: blocked } }, { result: [{ loading: true }, blocked] },
    { result: [{ observation: blocked }] }]) {
    const raw = { status: 'confirmed', ...fields };
    const receipt = directReceipt(raw, 'compact');
    assert.equal(receipt.state, 'blocked', JSON.stringify(fields));
    assert.equal(receipt.hints, undefined);
    assert.equal(canStream(raw), false);
  }
});

test('uncertain takes precedence over blocked; other readiness states retain their meaning', () => {
  for (const fields of [{ pending: true, result: blocked },
    { result: [{ observation: { doNotReplay: true } }, blocked] }]) {
    const receipt = directReceipt({ status: 'confirmed', ...fields }, 'compact');
    assert.equal(receipt.state, 'uncertain');
    assert.equal(receipt.doNotReplay, true);
  }
  for (const state of ['ready', 'empty', 'loading', 'unknown', 'unchanged']) {
    const raw = { status: 'confirmed', result: { readiness: { state } } };
    const ready = state === 'ready' || state === 'empty';
    assert.equal(directReceipt(raw, 'compact').state, ready ? 'ready' : 'waiting');
    assert.equal(canStream(raw), ready);
  }
});

test('a nested blocked observation discards a queued direct click', async t => {
  const sent = [], replies = [];
  const input = Readable.from(['["see"]\n["click","r3"]\n']);
  const output = new Writable({ write(chunk, encoding, done) { replies.push(JSON.parse(chunk)); done(); } });
  t.mock.getter(process, 'stdin', () => input);
  t.mock.getter(process, 'stdout', () => output);
  const result = [{ items: [] }, { observation: blocked }];
  await runAgentCli('direct', 'do', ['op_lab'], { stream: true }, {
    assertAllowedOptions() {}, parseIntegerOption: Number,
    apiContext: async () => ({ manager: { capabilities: ['agent.direct', 'operations.durable'], streamSessionId: 'a'.repeat(32) } }),
    requestJson: async (_, path, { body }) => {
      sent.push(body.kind);
      return { ok: true, command: { commandId: body.commandId, status: 'confirmed', result } };
    }
  });
  assert.deepEqual(sent, ['observe']);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].state, 'blocked');
  assert.deepEqual(replies[0].result, result);
});
