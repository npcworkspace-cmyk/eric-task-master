import assert from 'node:assert/strict';
import test from 'node:test';
import { ACTION_TYPES, defaultEffect, normalizeOperationsCommand } from '../src/lib/operations-actions.mjs';
import { operationsSchema } from '../src/lib/operations-schema.mjs';

test('invalid explicit command IDs fail before replacement or action hashing', () => {
  for (const kind of ['observe', 'batch', 'browse']) {
    for (const commandId of [undefined, null, false, 0, 42, {}, ['id'], '', ' ', 'a/b', 'a\n', '中文', 'x'.repeat(161)]) {
      assert.throws(() => normalizeOperationsCommand({kind, commandId}), {code:'INVALID_COMMAND_ID', statusCode:400});
    }
  }
});

test('only omitted IDs are generated and a supplied ID gives repeatable action IDs', () => {
  const batch = {kind:'batch', payload:{actions:[{type:'read'}]}};
  const first = normalizeOperationsCommand(batch);
  assert.match(first.commandId, /^cmd_[a-f0-9]{32}$/u);
  assert.notEqual(normalizeOperationsCommand(batch).commandId, first.commandId);
  for (const commandId of ['x', 'Az09._:-'.repeat(20)]) {
    const normalized = normalizeOperationsCommand({...batch, commandId});
    assert.equal(normalized.commandId, commandId);
    assert.deepEqual(normalized.payload.actions, normalizeOperationsCommand({...batch, commandId}).payload.actions);
  }
});

test('offline action catalog publishes the runtime defaults for every primitive', () => {
  const {actionCatalog} = operationsSchema();
  for (const type of ACTION_TYPES) assert.equal(actionCatalog[type].defaultEffect, defaultEffect(type), type);
});
