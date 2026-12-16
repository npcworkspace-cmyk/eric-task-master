import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startMapFixture } from './fixtures/map-cli.mjs';

test('the Skill script example runs verbatim on isolated Chrome and saves the filtered rows', async t => {
  const guide = await readFile(new URL('../skills/eric-task-master/references/scripts.md', import.meta.url), 'utf8');
  const blocks = Object.fromEntries([...guide.matchAll(/^```(json|js|sh)\r?\n([\s\S]*?)^```/gmu)]
    .map(([, language, body]) => [language, body.trim()]));
  const { state } = await startMapFixture(t, '');
  await Promise.all([
    writeFile(join(state, 'input.json'), blocks.json),
    writeFile(join(state, 'job.mjs'), blocks.js)
  ]);

  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ERIC_TASK_MASTER_/iu.test(key)));
  const [run, follow, files] = blocks.sh.split(/\r?\n/u);
  async function execute(line, id = '') {
    const [launcher, ...args] = line.replace('TASK_ID', id).replaceAll("'", '').split(/\s+/u);
    assert.equal(launcher, 'taskmaster');
    const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args, '--state-dir', state], {
      cwd: state, env, windowsHide: true, timeout: 45000
    });
    return JSON.parse(stdout.trim().split(/\r?\n/u).at(-1));
  }

  const { task: { id } } = await execute(run);
  const { task } = await execute(follow, id);
  assert.equal(task.state, 'finished');
  assert.deepEqual(task.result, { scanned: 2, saved: 1 });
  assert.equal(task.progress.current, 2);
  const { artifact } = await execute(files, id);
  assert.deepEqual(JSON.parse(Buffer.from(artifact.data, 'base64').toString('utf8')), [{ name: 'Lamp', price: 12 }]);
});
