import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function source(relative) {
  return readFile(path.join(ROOT, ...relative.split('/')), 'utf8');
}

function count(sourceText, fragment) {
  return sourceText.split(fragment).length - 1;
}

test('routine CI checks source once and packages owner pushes to main or explicit owner dispatches', async () => {
  const ci = await source('.github/workflows/ci.yml');
  const [routine, native] = ci.split(/\r?\n  verify:\r?\n/u);
  assert.match(routine, /default: source/u);
  assert.match(routine, /cancel-in-progress: true/u);
  assert.ok(routine.includes("github.event_name != 'workflow_dispatch' || inputs.target == 'source'"));
  assert.doesNotMatch(ci, /head_commit|release-ci/u);
  assert.match(routine, /runs-on: ubuntu-24\.04/u);
  assert.equal(count(routine, 'npm run check'), 1);
  assert.doesNotMatch(routine, /upload-artifact|stage-runtime|matrix:|package-(?:windows|macos|linux)/u);
  assert.ok(native.includes("github.actor == github.repository_owner && github.triggering_actor == github.repository_owner"));
  assert.ok(native.includes("github.event_name == 'push' && github.ref == 'refs/heads/main'"));
  assert.ok(native.includes("github.event_name == 'workflow_dispatch' && inputs.target != 'source' && inputs.target != ''"));
  assert.doesNotMatch(native, /pull_request/u);
  assert.ok(native.includes("inputs.target == 'all'"));
  assert.ok(native.includes("fromJSON(format('[{0}]', toJSON(inputs.target)))"));
  assert.ok(native.includes("(github.event_name == 'push' || inputs.target == 'all') && 14 || 1"));
  assert.doesNotMatch(native, /if: always\(\)\s+uses: actions\/upload-artifact/u);
});

test('release CI exercises the complete gate on every advertised native target', async () => {
  const ci = await source('.github/workflows/ci.yml');
  assert.match(ci, /push:\s*\r?\n\s+branches: \[main\]/u, 'feature pushes must not duplicate their PR gate');
  assert.match(ci, /\r?\n  pull_request:\s*\r?\n/u);
  assert.match(ci, /\r?\n  workflow_dispatch:\s*\r?\n/u);

  const targets = new Map([
    ['windows-x64', 'windows-2025'],
    ['macos-arm64', 'macos-15'],
    ['macos-x64', 'macos-15-intel'],
    ['linux-x64', 'ubuntu-24.04'],
    ['linux-arm64', 'ubuntu-24.04-arm']
  ]);
  const native = ci.split(/\r?\n  verify:\r?\n/u)[1];
  const runners = native.match(/fromJSON\('(\{[^']+\})'\)\[matrix\.target\]/u);
  const full = native.match(/fromJSON\('(\[[^']+\])'\)/u);
  assert.deepEqual(JSON.parse(runners[1]), Object.fromEntries(targets));
  assert.deepEqual(JSON.parse(full[1]), [...targets.keys()]);
  for (const target of targets.keys()) assert.ok(ci.includes('          - ' + target));
  assert.equal(count(native, 'npm run check'), 2, 'both Linux and non-Linux paths must run the complete gate');
  assert.match(ci, /name: release-\$\{\{ matrix\.target \}\}/u);
  assert.match(ci, /Install, start, stop, and uninstall Windows package/u);
  assert.match(ci, /Install, start, stop, and uninstall macOS package/u);
  assert.match(ci, /Install, start, stop, and uninstall Linux package/u);
  assert.equal(count(ci, 'scripts/install/smoke-portable.mjs --archive'), 2, 'both Linux and non-Linux paths must exercise extracted ZIPs');
  assert.match(ci, /xvfb-run --auto-servernum node scripts\/install\/smoke-portable.mjs/u);
  assert.ok(ci.indexOf('Extract portable ZIP') > ci.indexOf('Install, start, stop, and uninstall Linux package'), 'portable tests must run independently after native uninstall');
});

test('CodeQL produces same-SHA main push evidence', async () => {
  const codeql = await source('.github/workflows/codeql.yml');
  assert.match(codeql, /push:\s*\r?\n\s+branches: \[main\]/u, 'feature pushes must not duplicate their PR scan');
  assert.match(codeql, /workflow_dispatch:/u);
  assert.match(codeql, /github\/codeql-action\/init@/u);
  assert.match(codeql, /github\/codeql-action\/analyze@/u);
});

test('release requires successful CI and CodeQL runs for the exact current main SHA', async () => {
  const release = await source('.github/workflows/release.yml');
  const publishing = release.split('\n  verify-existing:')[0];
  const [gate, writer] = publishing.split(/\r?\n  release:\r?\n/u);
  assert.match(gate, /workflow_run:\s+workflows: \[cross-platform-release-gate, code-scanning\]\s+types: \[completed\]\s+branches: \[main\]/u);
  assert.ok(gate.includes('github.event.workflow_run.head_repository.full_name == github.repository'));
  assert.ok(gate.includes('github.event.workflow_run.actor.login == github.repository_owner'));
  assert.ok(gate.includes('[[ "$NATIVE" =~ ^[0-9]+$ ]]'));
  assert.ok(gate.includes('actions/runs/$NATIVE'));
  assert.ok(gate.includes('.actor.login == $owner and .triggering_actor.login == $owner'));
  assert.ok(gate.includes('.path == ".github/workflows/ci.yml" and (.event == "workflow_dispatch" or .event == "push")'));
  assert.doesNotMatch(gate, /actions\/checkout|secrets\.|contents: write|gh release create/u);
  assert.match(writer, /needs: gate\s+if: needs\.gate\.outputs\.ready == 'true'/u);
  assert.equal(count(writer, 'actions/runs/${NATIVE_RUN_ID}'), 2);
  assert.ok(publishing.includes('gh run download "${NATIVE_RUN_ID}"'));
  assert.ok(gate.includes('[[ "$SHA" != "$MAIN_SHA" ]]'));
  assert.ok(gate.includes('runs?branch=main&event=push&status=completed&head_sha=$SHA'));
  assert.ok(gate.includes('.head_sha == $sha'));
  assert.ok(gate.includes('SOURCE="$(push_run ci.yml)"'));
  assert.ok(gate.includes('CODEQL="$(push_run codeql.yml)"'));
  assert.ok(count(release, '.head_sha == "\'"${RELEASE_SHA}"\'"') >= 2, 'workflow lookup must filter both runs by exact SHA');
  assert.match(writer, /CODEQL_RUN_ID: \$\{\{ needs\.gate\.outputs\.codeql \}\}/u);
  assert.match(release, /--sha "\$\{RELEASE_SHA\}"/u);

  assert.ok(count(release, 'actions/runs/${CI_RUN_ID}') >= 2, 'CI proof must be checked again before publish');
  assert.ok(count(release, 'actions/runs/${CODEQL_RUN_ID}') >= 2, 'CodeQL proof must be checked again before publish');

  const publish = release.slice(release.indexOf('- name: Publish one immutable unsigned Release'));
  const create = publish.indexOf('gh release create');
  assert.ok(create > 0, 'release creation command is missing');
  assert.ok(publish.indexOf('actions/runs/${CI_RUN_ID}') < create, 'CI proof must precede release creation');
  assert.ok(publish.indexOf('actions/runs/${CODEQL_RUN_ID}') < create, 'CodeQL proof must precede release creation');
  assert.ok(publish.indexOf('git/ref/heads/main') < create, 'current main must be rechecked before release creation');
  assert.ok(publish.indexOf('git/ref/tags/${TAG}') < create, 'tag absence must be rechecked before release creation');
  assert.match(publish, /commits\/refs\/tags\/\$\{TAG\}/u);
  assert.ok(!release.includes('commits/${TAG}'), 'same-name branches must never shadow release tags');
});

test('existing release verification is explicit, read-only, and checks original exact-SHA evidence and bytes', async () => {
  const release = await source('.github/workflows/release.yml');
  assert.match(release, /verify_existing:[\s\S]*?type: boolean\r?\n\s+default: false/u);
  assert.ok(release.includes("github.event_name == 'workflow_dispatch' && !inputs.verify_existing"));
  const verify = release.slice(release.indexOf('\n  verify-existing:'));
  assert.equal(count(verify, 'actions/runs/${NATIVE_RUN_ID}'), 2);
  assert.ok(verify.includes("github.event_name == 'workflow_dispatch' && inputs.verify_existing"));
  assert.match(verify, /permissions:\r?\n\s+actions: read\r?\n\s+contents: read/u);
  assert.doesNotMatch(verify, /gh release (?:create|edit|delete|upload)|contents: write|RELEASE_ADMIN_TOKEN|git\/ref\/heads\/main/u);
  assert.match(verify, /ref: \$\{\{ inputs\.release_sha \}\}\r?\n\s+path: release-source/u);
  assert.ok(count(verify, 'commits/refs/tags/${TAG}') >= 2);
  assert.ok(count(verify, '.immutable == true') >= 2);
  assert.match(verify, /actions\/workflows\/ci\.yml\/runs\?branch=main&event=push/u);
  assert.match(verify, /actions\/workflows\/codeql\.yml\/runs\?branch=main&event=push/u);
  assert.ok(count(verify, '.head_sha == "\'"${RELEASE_SHA}"\'"') >= 3);
  assert.match(verify, /working-directory: release-source/u);
  assert.match(verify, /node scripts\/build\/collect-release-assets\.mjs/u);
  assert.match(verify, /git archive --format=zip --mtime="\$\{ARCHIVE_MTIME\}" --prefix="\$\{PREFIX\}"/u);
  assert.match(verify, /HEAD:skills\/eric-task-master/u);
  assert.match(verify, /node scripts\/build\/checksums\.mjs --dir dist --output dist\/SHA256SUMS/u);
  assert.match(verify, /gh release download/u);
  assert.ok(verify.includes('gh run download "${NATIVE_RUN_ID:-${CI_RUN_ID}}"'));
  assert.match(verify, /verify-release-assets\.mjs --expected release-source\/dist --published published/u);
});

test('release documentation describes the enforced proof and artifact contract', async () => {
  const guide = await source('docs/RELEASE-GATE.md');
  for (const fragment of [
    'exact current `main` SHA',
    '`.github/workflows/ci.yml`',
    '`.github/workflows/codeql.yml`',
    '`npm run check`',
    '`release-windows-x64`',
    '`release-macos-arm64`',
    '`release-macos-x64`',
    '`release-linux-x64`',
    '`release-linux-arm64`',
    'It does not rebuild packages',
    'currently unsigned'
  ]) assert.ok(guide.includes(fragment), `release guide lacks: ${fragment}`);
});
