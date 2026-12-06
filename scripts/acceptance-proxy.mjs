#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { VERSION } from '../src/contracts.mjs';
import { commandLineUsesProfile, probeChromeProfileUsage, terminateProcessTree } from '../src/lib/process-tree.mjs';
import { launchChromeProfile, profileProxyChromeOptions } from '../src/runtime/browser-engine.mjs';
import { createNativeChrome } from '../src/runtime/native-chrome.mjs';
import { createProfileProxyRuntime, receiveProxyAck } from '../src/runtime/proxy-runtime.mjs';
import { createProxyFixture } from './fixtures/proxy-fixture.mjs';

const execFile = promisify(execFileCallback);
const checks = [];
const profiles = [];
const observed = new Set();
let failure;

async function deadline(operation, timeoutMs = 12_000) {
  let timer;
  try {
    return await Promise.race([operation(), new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Isolated proxy acceptance operation timed out')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

async function diagnosePageCleanup(context, runtime, protocol, mode) {
  // Inspect only this isolated browser, only after failure. Keep the successful
  // verification/close timing unchanged and never log URLs or credentials.
  const urlKind = (url) => url === runtime.initialUrl ? 'profile-verification'
    : url === 'about:blank' ? 'blank' : 'other';
  const pages = context.pages();
  const diagnostic = { stage: 'proxy-cleanup-diagnostic', protocol, mode,
    pages: pages.map((page) => ({ closed: page.isClosed(), kind: urlKind(page.url()) })),
    targetsAvailable: false };
  let session;
  let expired = false;
  try {
    if (pages.length) await deadline(async () => {
      session = await context.newCDPSession(pages[0]);
      if (expired) { void session.detach().catch(() => {}); return; }
      const { targetInfos } = await session.send('Target.getTargets');
      if (expired) return;
      diagnostic.targets = targetInfos.filter((target) => target.type === 'page')
        .map((target) => ({ attached: target.attached, kind: urlKind(target.url) }));
      diagnostic.targetsAvailable = true;
    }, 1_000);
  } catch { /* A failed diagnostic must not replace the original failure. */ }
  finally {
    expired = true;
    void session?.detach().catch(() => {});
  }
  process.stderr.write(`${JSON.stringify(diagnostic)}\n`);
}

async function containIsolatedChrome(directory) {
  // Only unique temporary Profiles created by this script can be contained.
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(directory).startsWith('Task Master proxy acceptance '));
  const rows = async () => {
    if (process.platform === 'win32') {
      const { stdout } = await execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],
      { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
      const value = JSON.parse(stdout || '[]');
      return (Array.isArray(value) ? value : [value]).map((row) => ({ pid: row.ProcessId, command: row.CommandLine }));
    }
    const { stdout } = await execFile('ps', ['-Aww', '-o', 'pid=', '-o', 'command='],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.split(/\r?\n/u).flatMap((line) => {
      const match = /^\s*(\d+)\s+(.+)$/u.exec(line);
      return match ? [{ pid: Number(match[1]), command: match[2] }] : [];
    });
  };
  for (const row of await rows()) {
    if (/(?:^|[\s"])--type=/u.test(row.command || '') || !commandLineUsesProfile(row.command, directory)) continue;
    // Recheck immediately before termination, never use a persisted PID.
    const current = (await rows()).find((item) => item.pid === row.pid);
    if (current && commandLineUsesProfile(current.command, directory)) await terminateProcessTree(row.pid, { graceMs: 1_000 });
  }
  assert.equal(await probeChromeProfileUsage(directory), 'inactive', 'Isolated Chrome containment was not confirmed');
}

async function nativeIsOrdinary(directory) {
  const args = process.platform === 'win32'
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference="Stop"; $OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); '
      + '$proxyChromeQuery=[wmisearcher]"SELECT CommandLine FROM Win32_Process WHERE Name = \'chrome.exe\'"; '
      + 'try { foreach ($proxyChromeProcess in $proxyChromeQuery.Get()) { '
      + 'if ($null -ne $proxyChromeProcess.CommandLine) { $proxyChromeProcess.CommandLine } } } '
      + 'finally { $proxyChromeQuery.Dispose() }']
    : ['-Aww', '-o', 'command='];
  const { stdout } = await execFile(process.platform === 'win32' ? 'powershell.exe' : 'ps', args,
    { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const lines = stdout.split(/\r?\n/u).filter((line) => !/(?:^|[\s"])--type=/u.test(line) && commandLineUsesProfile(line, directory));
  assert.ok(lines.length > 0, 'The isolated native Chrome was not observed');
  assert.ok(lines.every((line) => !/remote-debugging|enable-automation|fixture-password|fixture-user/u.test(line)),
    'Native Chrome must contain neither debugging options nor upstream credentials');
}

try {
  for (const [index, protocol] of ['http', 'socks5'].entries()) {
    const fixture = await createProxyFixture({ protocol, ip: `198.51.100.${31 + index}` });
    try {
      for (const mode of ['automatic', 'native']) {
        process.stderr.write(`${JSON.stringify({ stage: 'proxy-acceptance', protocol, mode, step: 'start' })}\n`);
        const directory = await mkdtemp(path.join(os.tmpdir(), 'Task Master proxy acceptance '));
        profiles.push(directory);
        let runtime;
        let browser;
        let lastCheck;
        try {
          runtime = await createProfileProxyRuntime({ proxyRecord: fixture.record }, {
            ipCheckUrl: fixture.ipCheckUrl, geoUrl: fixture.geoUrl,
            sendMessage: (message) => {
              if (message.lastCheck) lastCheck = message.lastCheck;
              receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId, ok: true });
            }
          });
          if (mode === 'automatic') {
            browser = await launchChromeProfile({ chromium }, { userDataDir: directory }, {
              ...profileProxyChromeOptions(runtime.server), timeout: 20_000
            });
            await runtime.verifyBrowser(browser);
          } else {
            browser = await createNativeChrome({ userDataDir: directory }, {
              proxyServer: runtime.server, initialUrl: runtime.initialUrl
            });
            await browser.ready();
            await runtime.verifyBrowser();
            await nativeIsOrdinary(directory);
          }
          assert.equal(lastCheck.ip, fixture.ip);
          assert.equal(lastCheck.verification, 'browser');
          assert.equal(lastCheck.country, 'Fixture Country');
          assert.ok(fixture.authentications > 0);
          assert.ok(fixture.upstreamRequests > 0);
          process.stderr.write(`${JSON.stringify({ stage: 'proxy-acceptance', protocol, mode, step: 'verified' })}\n`);
          observed.add(lastCheck.ip);
          checks.push(`${mode} Chrome verifies synthetic IP and geography through authenticated ${protocol} proxy`);
        } catch (error) {
          if (mode === 'automatic' && browser && error.code === 'PROXY_BROWSER_CLEANUP_FAILED') {
            await diagnosePageCleanup(browser, runtime, protocol, mode).catch(() => {});
          }
          throw error;
        } finally {
          try {
            if (mode === 'native' && browser) assert.equal(await deadline(() => browser.close()), true, 'Native Chrome cleanup must be confirmed');
            else if (browser) await deadline(() => browser.close());
          } catch (error) {
            await containIsolatedChrome(directory);
            throw error;
          } finally { await deadline(async () => runtime?.close()); }
          assert.equal(await probeChromeProfileUsage(directory), 'inactive');
          process.stderr.write(`${JSON.stringify({ stage: 'proxy-acceptance', protocol, mode, step: 'closed' })}\n`);
        }
      }
    } finally { await fixture.close(); }
  }
  assert.equal(observed.size, 2, 'Independent fixture proxy lines must yield distinct observed synthetic IPs');
  checks.push('distinct fixture lines produce distinct observed browser IPs');
} catch (error) { failure = error; }
finally {
  for (const directory of profiles) {
    if (await probeChromeProfileUsage(directory).catch(() => 'unknown') === 'inactive') {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('Task Master proxy acceptance '));
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch((error) => { failure ||= error; });
    } else failure ||= new Error('Temporary proxy Profile is still active; its data was preserved');
  }
}
process.stdout.write(`${JSON.stringify({ ok: !failure, version: VERSION, isolatedProfiles: true,
  evidence: 'Controlled local proxy path, not purchased supplier IP verification', checks,
  ...(failure ? { error: { code: failure.code || 'PROXY_ACCEPTANCE_FAILED', message: failure.message } } : {}) })}\n`);
if (failure) process.exitCode = 1;
