import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { directCommand } from '../src/lib/direct-command.mjs';
import { ACTION_TYPES, defaultEffect, isLocalReceipt, normalizeOperationsCommand, validateAgentActionShape } from '../src/lib/operations-actions.mjs';
import { operationsSchema } from '../src/lib/operations-schema.mjs';
import { operationCommandLines } from '../src/lib/operations-stream.mjs';
import { assertAuthorized, operationAuthorization } from '../src/lib/operations-contracts.mjs';

const normalize = action => normalizeOperationsCommand({ kind: 'browse', payload: { actions: [action] } });

test('compact verbs and explicit browse have the same boundaries, not regular write defaults', () => {
  const args = {
    navigate: ['https://site.example'], 'new-tab': ['https://site.example'], back: [], forward: [],
    click:[1], hover:[1], read:[1], locate:[1], fill:[1,'abc'], select:[1,'abc'], key:[1,'Enter'],
    scroll:[1,4000], wait:['visible',1]
  };
  const local = new Set('navigate back forward reload new-tab close-tab hover scroll download read read-selection locate wait'.split(' '));
  const buffered = new Set('navigate back forward reload new-tab close-tab click hover fill type key select scroll drag'.split(' '));
  const schema = operationsSchema({section:'actions'});
  for (const type of ACTION_TYPES) {
    assert.equal(defaultEffect(type), !local.has(type), type);
    assert.equal(schema.actionCatalog[type].defaultEffect, !local.has(type), type);
    const action = {type, effect:false};
    assert.equal(isLocalReceipt(action), buffered.has(type), type);
    assert.equal(isLocalReceipt({...action, transport:{}}), false);
    assert.equal(isLocalReceipt({...action, interaction:{}}), false);
    if (!Object.hasOwn(args,type)) {
      assert.throws(() => normalize(action), {code:'INVALID_BROWSE_ACTION'});
      continue;
    }
    const short = directCommand([type,...args[type]]);
    const batch = normalizeOperationsCommand({...short, commandId:'fixed'});
    assert.equal(batch.payload.actions[0].effect, false);
    assert.deepEqual(normalizeOperationsCommand(batch), batch);
    assert.throws(() => normalize({...short.payload.actions[0], effect:true}), {code:'INVALID_BROWSE_ACTION'});
  }
  schema.actionCatalog.click.defaultEffect = false;
  assert.equal(defaultEffect('click'), true);
  assert.equal(operationsSchema().actionCatalog.click.defaultEffect, true);
});

test('unknown or inherited verbs cannot acquire receipt or gesture permissions', () => {
  const reservation = { actionId:'reserved' };
  validateAgentActionShape(reservation);
  assert.throws(() => normalize(reservation), {code:'INVALID_BROWSE_ACTION'});
  assert.equal(defaultEffect(undefined), true);
  for (const type of ['constructor','toString','__proto__','unknown',['click']]) {
    assert.equal(defaultEffect(type), true);
    assert.equal(isLocalReceipt({type,effect:false}), false);
    assert.throws(() => normalize({type}), {code:'INVALID_BROWSE_ACTION'});
    assert.throws(() => validateAgentActionShape({type}), {code:'INVALID_ACTION'});
  }
});

test('same exact DOM guard, distinct positive evidence for portal vs editor and files', () => {
  const target = {ref:'r1'};
  const visible = {selector:'#proof',state:'visible'};
  const multi = {selector:'#proof',values:['A']};
  for (const [action,code,good,bad] of [
    [{ type:'select',strategy:'portal',value:'A' },'INVALID_PORTAL_SELECT',multi,visible],
    [{ type:'paste-content',value:'A' },'INVALID_PASTE_CONTENT',visible,multi],
    [{ type:'drop-files',value:resolve('sample.txt') },'INVALID_FILE_DROP',visible,multi]
  ]) {
    const valid = {...action,target,expected:good};
    validateAgentActionShape(valid);
    for (const change of [{expected:bad},{effect:false},{target:{x:1,y:2}},{kind:'other'}]) {
      assert.throws(() => validateAgentActionShape({...valid,...change}), {code});
    }
  }
});

test('fragmented stream enforces the advertised byte limit before decoding the next line', async () => {
  const { commandBytes } = operationsSchema().bounds;
  const line = '中'.repeat(Math.floor(commandBytes / 3)).padEnd(Math.floor(commandBytes / 3) + commandBytes % 3);
  const bytes = Buffer.from(line);
  const parts = Array.from({length:Math.ceil(bytes.length / 61)}, (_,i) => bytes.subarray(i*61,i*61+61));
  const lines = operationCommandLines([...parts, '\n', ...parts, 'X\nnext']);
  assert.equal((await lines.next()).value,line);
  await assert.rejects(lines.next(), {code:'COMMAND_TOO_LARGE'});
});

test('admission and dispatch agree on expiry, including a damaged stored timestamp', () => {
  const authorization = operationAuthorization(null,'local');
  assertAuthorized({authorization});
  for (const expiresAt of ['not-a-date',new Date(0).toISOString()]) {
    assert.throws(() => operationAuthorization({expiresAt},'local'), {code:'INVALID_AUTHORIZATION'});
    assert.throws(() => assertAuthorized({authorization:{...authorization,expiresAt}}), {code:'AUTHORIZATION_INACTIVE'});
  }
});
