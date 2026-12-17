import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { removeTestTree } from './test-fs.mjs';
import { runTaskWorker } from '../src/runtime/task-worker.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function eventually(predicate, label) {
  const deadline = performance.now() + 5_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, `Timed out waiting for ${label}`);
    await nextTurn();
  }
}

test('one-file worker can bare-import Playwright and use raw runtime helpers', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-worker-'));
  t.after(() => removeTestTree(root));
  const outputDir = path.join(root, 'output');
  await mkdir(outputDir);
  await symlink(
    path.join(PROJECT_ROOT, 'node_modules'),
    path.join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  const modulePath = path.join(root, 'job.mjs');
  await writeFile(modulePath, `
    import { chromium } from 'playwright';
    import { writeFile } from 'node:fs/promises';
    import path from 'node:path';
    export async function run({ input, outputDir, progress, wait, page, ...rest }) {
      for (const key of ['durable', 'nextCommand', 'onControl', 'singleSendPolicyReady']) {
        if (key in rest) throw new Error('Script received a private live-session hook: ' + key);
      }
      await progress({ current: 1, total: 2, message: 'working' });
      await wait({ reason: 'bounded delay', resumeAfterMs: 5 });
      await writeFile(path.join(outputDir, 'result.json'), JSON.stringify({ value: input.value }));
      return { value: input.value, playwrightAvailable: Boolean(chromium), pageAvailable: Boolean(page) };
    }
  `);

  let closed = false;
  let launchOptions;
  const page = { isClosed: () => false, screenshot: async () => {} };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    browser: () => ({ type: 'fake' }),
    close: async () => { closed = true; }
  };
  const fakePlaywright = {
    chromium: { launchPersistentContext: async (_directory, options) => {
      launchOptions = options;
      await writeFile(path.join(options.artifactsDir, 'temporary'), 'scratch');
      return context;
    } }
  };
  const result = await runTaskWorker({
    taskId: 'task_worker_test',
    modulePath,
    profile: { userDataDir: path.join(root, 'profile') },
    input: { value: 42 },
    outputDir,
    outputBudget: {},
    timeoutMs: 5_000
  }, { loadPlaywright: async () => fakePlaywright });

  assert.deepEqual(result, {
    state: 'finished',
    result: { value: 42, playwrightAvailable: true, pageAvailable: true }
  });
  assert.deepEqual(JSON.parse(await readFile(path.join(outputDir, 'result.json'), 'utf8')), { value: 42 });
  assert.equal(closed, true);
  assert.equal(launchOptions.chromiumSandbox, true);
  assert.equal(path.dirname(launchOptions.artifactsDir), root);
  assert.notEqual(launchOptions.artifactsDir, outputDir);
  await assert.rejects(readFile(path.join(launchOptions.artifactsDir, 'temporary')), { code: 'ENOENT' });
});

test('one-file worker also accepts a default exported task function', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-default-worker-'));
  t.after(() => removeTestTree(root));
  const outputDir = path.join(root, 'output');
  await mkdir(outputDir);
  const modulePath = path.join(root, 'job.mjs');
  await writeFile(modulePath, `
    export default async function ({ input, page }) {
      return {
        value: input.value,
        pageAvailable: Boolean(page),
        items: Array.from({ length: 1001 }, (_, index) => index)
      };
    }
  `);
  const page = { isClosed: () => false, screenshot: async () => {} };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    browser: () => null,
    close: async () => {}
  };
  const result = await runTaskWorker({
    taskId: 'task_default_export',
    modulePath,
    profile: { userDataDir: path.join(root, 'profile') },
    input: { value: 7 },
    outputDir,
    outputBudget: {},
    timeoutMs: 5_000
  }, {
    loadPlaywright: async () => ({ chromium: { launchPersistentContext: async () => context } })
  });
  assert.equal(result.state, 'finished');
  assert.equal(result.result.value, 7);
  assert.equal(result.result.pageAvailable, true);
  assert.equal(result.result.items.length, 1_001);
  assert.deepEqual(result.result.items.at(-1), {
    __taskMasterTruncated: { kind: 'array', includedItems: 1_000, omittedItems: 1 }
  });
});

test('worker returns bounded structured errors and redacts their secrets', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-error-worker-'));
  t.after(() => removeTestTree(root));
  const outputDir = path.join(root, 'output');
  await mkdir(outputDir);
  const modulePath = path.join(root, 'job.mjs');
  const secret = 'WORKER_SECRET_909f6a';
  await writeFile(modulePath, `
    export async function run() {
      throw Object.assign(new Error('The upstream operation failed'), {
        code: 'UPSTREAM_REJECTED',
        details: { stage: 'navigate', apiKey: '${secret}' },
        nextAction: 'Retry after token=${secret}'
      });
    }
  `);
  const page = { isClosed: () => false, screenshot: async () => {} };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    browser: () => null,
    close: async () => {}
  };
  const result = await runTaskWorker({
    taskId: 'task_structured_error',
    modulePath,
    profile: { userDataDir: path.join(root, 'profile') },
    input: {},
    outputDir,
    outputBudget: {},
    timeoutMs: 5_000
  }, {
    loadPlaywright: async () => ({ chromium: { launchPersistentContext: async () => context } })
  });
  assert.equal(result.state, 'error');
  assert.equal(result.error.code, 'UPSTREAM_REJECTED');
  assert.deepEqual(result.error.details, { stage: 'navigate' });
  assert.equal(result.error.nextAction, 'Retry after token=[REDACTED]');
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('failure capture falls back to raw CDP and tries another live page', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-error-capture-'));
  t.after(() => removeTestTree(root));
  const outputDir = path.join(root, 'output');
  await mkdir(outputDir);
  const modulePath = path.join(root, 'job.mjs');
  await writeFile(modulePath, `
    export async function run() {
      throw Object.assign(new Error('capture me'), { code: 'CAPTURE_TEST' });
    }
  `);
  const closedPage = { isClosed: () => true };
  const livePage = {
    isClosed: () => false,
    screenshot: async () => { throw new Error('high-level screenshot unavailable'); }
  };
  let detached = false;
  const context = {
    pages: () => [closedPage, livePage],
    newPage: async () => livePage,
    browser: () => null,
    newCDPSession: async (page) => {
      assert.equal(page, livePage);
      return {
        send: async (method) => {
          assert.equal(method, 'Page.captureScreenshot');
          return { data: Buffer.from('png-via-cdp').toString('base64') };
        },
        detach: async () => { detached = true; }
      };
    },
    close: async () => {}
  };
  const result = await runTaskWorker({
    taskId: 'task_capture_fallback',
    modulePath,
    profile: { userDataDir: path.join(root, 'profile') },
    input: {},
    outputDir,
    outputBudget: {},
    timeoutMs: 5_000
  }, {
    loadPlaywright: async () => ({ chromium: { launchPersistentContext: async () => context } })
  });
  assert.equal(result.state, 'error');
  assert.equal(result.error.code, 'CAPTURE_TEST');
  assert.equal(result.error.screenshot, 'failure.png');
  assert.equal(await readFile(path.join(outputDir, 'failure.png'), 'utf8'), 'png-via-cdp');
  assert.equal(detached, true);
});

test('Chrome launch failures preserve a bounded underlying cause', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-launch-error-'));
  t.after(() => removeTestTree(root));
  const outputDir = path.join(root, 'output');
  await mkdir(outputDir);
  const modulePath = path.join(root, 'job.mjs');
  await writeFile(modulePath, 'export default async function () { return true; }\n');
  const result = await runTaskWorker({
    taskId: 'task_launch_error',
    modulePath,
    profile: { userDataDir: path.join(root, 'profile') },
    input: {},
    outputDir,
    outputBudget: {},
    timeoutMs: 5_000
  }, {
    loadPlaywright: async () => ({
      chromium: {
        launchPersistentContext: async () => {
          throw Object.assign(new Error('spawn failed'), { code: 'EACCES' });
        }
      }
    })
  });
  assert.equal(result.state, 'error');
  assert.equal(result.error.code, 'CHROME_LAUNCH_FAILED');
  assert.deepEqual(result.error.cause, { code: 'EACCES', message: 'spawn failed' });
});

for (const phase of ['load', 'launch', 'page', 'import']) {
  test(`stop during asynchronous ${phase} never enters task code or a later startup phase`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-startup-abort-'));
    const key = `taskmaster_${path.basename(root).replaceAll('-', '_')}`;
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const track = { entered: false, runCount: 0, pending };
    globalThis[key] = track;
    t.after(async () => {
      delete globalThis[key];
      await removeTestTree(root);
    });
    const modulePath = path.join(root, 'job.mjs');
    await writeFile(modulePath, `
      const track = globalThis[${JSON.stringify(key)}];
      ${phase === 'import' ? 'track.entered = true; await track.pending;' : ''}
      export default async function () { track.runCount += 1; return true; }
    `);
    let launches = 0;
    let pageCount = 0;
    let closed = 0;
    const page = {};
    const context = {
      pages: () => [], browser: () => null,
      newPage: async () => {
        pageCount += 1;
        if (phase === 'page') { track.entered = true; await pending; }
        return page;
      },
      close: async () => { closed += 1; }
    };
    const playwright = { chromium: { launchPersistentContext: async () => {
      launches += 1;
      if (phase === 'launch') { track.entered = true; await pending; }
      return context;
    } } };
    const controller = new AbortController();
    const messages = [];
    const running = runTaskWorker({
      taskId: `startup_${phase}`, modulePath, outputDir: path.join(root, 'output'),
      profile: { userDataDir: path.join(root, 'profile') }
    }, {
      signal: controller.signal,
      sendMessage: (message) => messages.push(message),
      loadPlaywright: async () => {
        if (phase === 'load') { track.entered = true; await pending; }
        return playwright;
      }
    });
    await eventually(() => track.entered, `${phase} phase`);
    controller.abort();
    const result = await running;
    assert.equal(result.state, 'stopped', 'stop must not await the blocked startup operation');
    release();
    if (phase === 'launch') await eventually(() => closed === 1, 'late browser closure');
    await nextTurn();
    await nextTurn();
    assert.equal(track.runCount, 0);
    assert.equal(launches, phase === 'load' ? 0 : 1);
    assert.equal(pageCount, ['load', 'launch'].includes(phase) ? 0 : 1);
    assert.equal(closed, phase === 'load' ? 0 : 1);
    assert.equal(messages.some((message) => message.state === 'finished'), false);
  });
}

test('startup timeout returns before a slow launch, closes its late context, and never calls run', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-startup-timeout-'));
  t.after(async () => { t.mock.timers.reset(); await removeTestTree(root); });
  const modulePath = path.join(root, 'job.mjs');
  await writeFile(modulePath, 'export default async function () { throw new Error("run must never execute"); }');
  let finishLaunch;
  let closed = 0;
  let pagesRead = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const running = runTaskWorker({
    taskId: 'startup_timeout', modulePath, outputDir: path.join(root, 'output'),
    timeoutMs: 1_000, profile: { userDataDir: path.join(root, 'profile') }
  }, { loadPlaywright: async () => ({ chromium: {
    launchPersistentContext: () => new Promise((resolve) => { finishLaunch = resolve; })
  } }) });
  await eventually(() => finishLaunch, 'slow launch startup');
  t.mock.timers.tick(1_000);
  const result = await running;
  assert.equal(result.state, 'error');
  assert.equal(result.error.code, 'TASK_TIMEOUT');
  finishLaunch({ pages: () => { pagesRead += 1; return []; }, close: async () => { closed += 1; } });
  await eventually(() => closed === 1, 'late timeout context cleanup');
  assert.equal(pagesRead, 0);
});

test('an already stopped worker performs no browser startup', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-prestopped-'));
  t.after(() => removeTestTree(root));
  let loads = 0;
  const controller = new AbortController();
  controller.abort();
  const result = await runTaskWorker({
    taskId: 'prestopped', modulePath: path.join(root, 'unused.mjs'), outputDir: path.join(root, 'output')
  }, { signal: controller.signal, loadPlaywright: async () => { loads += 1; } });
  assert.equal(result.state, 'stopped');
  assert.equal(loads, 0);
});
