#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stat } from 'node:fs/promises';
import { redactSensitiveText, redactSensitiveValue } from './lib/redaction.mjs';
import { cliError, parseArgs, assertAllowedOptions, parseIntegerOption, parseJsonInput, emit } from './lib/cli-io.mjs';

export { parseIntegerOption, parseOutputBudgetOptions } from './lib/cli-io.mjs';
const client = () => import('./manager-client.mjs');
export const ensureManager = async (...args) => (await client()).ensureManager(...args);
export const checkUpgradeReady = async (...args) => (await client()).checkUpgradeReady(...args);
export const startBackgroundManager = async (...args) => (await client()).startBackgroundManager(...args);

const CLI_PATH = fileURLToPath(import.meta.url);
const DIRECT = ['open', 'see', 'do', 'close'];
const agentTools = {
  cliError, assertAllowedOptions, parseIntegerOption, parseJsonInput, emit,
  apiContext: async options => (await client()).apiContext(options),
  requestJson: async (...args) => (await client()).requestJson(...args),
  health: async (...args) => (await client()).health(...args)
};

async function openUrl(url) {
  const { spawn } = await import('node:child_process');
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

async function main(positionals) {
  const options = parseArgs(process.argv.slice(2), positionals);
  const [name, ...args] = positionals;
  const json = options.json === true || options.json === 'true';
  const command = name || (options.help ? 'help' : 'status');
  if (command === 'help' || options.help) {
    assertAllowedOptions(options);
    const topic = command === 'help' ? args[0] : command;
    if (['see','do'].includes(topic)) {
      const {directHelp} = await import('./lib/direct-command.mjs');
      return emit(json ? {topic, usage:directHelp[topic]} : directHelp[topic].join('\n'), json);
    }
    const { HELP, ADVANCED_HELP } = await import('./lib/cli-help.mjs');
    return emit(!topic || DIRECT.includes(topic) ? HELP : ADVANCED_HELP);
  }
  if (DIRECT.includes(command) || command === 'ops' || command === 'sites') {
    const { runAgentCli } = await import('./lib/agent-cli.mjs');
    const direct = DIRECT.includes(command);
    return runAgentCli(direct ? 'direct' : command, direct ? command : args.shift() || 'list', args, options, agentTools);
  }
  if (['run', 'follow', 'status', 'stop', 'resume', 'delete', 'files', 'profiles'].includes(command)) {
    const { runTaskCli } = await import('./task-cli.mjs');
    return runTaskCli(command, args, options, json);
  }
  if (command === 'doctor' || command === 'smoke') {
    assertAllowedOptions(options);
    if (args.length) throw cliError('INVALID_ARGUMENT', `${command} takes no positional arguments`);
    if (command === 'smoke') {
      if (Object.keys(options).some(key => key !== 'json')) {
        throw cliError('INVALID_ARGUMENT', 'smoke always uses a temporary project; use taskmaster smoke --json without selectors');
      }
      const smoke = new URL('../scripts/source-smoke.mjs', import.meta.url);
      if (!await stat(smoke).then(file => file.isFile(), () => false)) {
        throw cliError('SMOKE_UNAVAILABLE', 'Source smoke script is unavailable', 'Use taskmaster smoke --json from a complete source checkout.');
      }
      return import(smoke.href);
    }
    const { doctor } = await import('./lib/doctor.mjs');
    const report = await doctor(options, await client());
    if (!report.ok) process.exitCode = 1;
    return emit(report, json);
  }
  if (command === 'serve') {
    assertAllowedOptions(options, ['shared', 'state-alias', 'state-request']);
    const { serveCommand, settings } = await client();
    return serveCommand(await settings(options, { serving: true }), json);
  }
  if (command === 'manager') {
    const action = args.shift() || 'status';
    assertAllowedOptions(options, action === 'start' ? ['upgrade', 'shared'] :
      action === 'foreground' ? ['shared'] : action === 'stop' ? ['if-idle'] : []);
    return (await client()).managerCommand(action, options, json);
  }
  if (command === 'panel') {
    assertAllowedOptions(options);
    const context = await agentTools.apiContext(options);
    const url = `${context.config.baseUrl}/dashboard`;
    if (!json) await openUrl(url);
    return emit({ ok: true, url }, json);
  }
  throw cliError('UNKNOWN_COMMAND', `Unknown command: ${command}`);
}

function reportFailure(error, [command, target]) {
  const direct = DIRECT.includes(command);
  const json = direct || process.argv.slice(2).some(arg => arg === '--json' || arg === '--json=true');
  const id = error.details?.operationId ?? (command === 'open' ? undefined : target);
  const uncertain = error.details?.doNotReplay === true || error.details?.state === 'uncertain' ||
    error.code === 'WRITE_RESULT_UNKNOWN';
  const payload = {
    ok: false,
    ...(direct && {
      ...(typeof id === 'string' && /^op_[a-z0-9_-]+$/iu.test(id) && { id }),
      ...(error.details?.commandId && {commandId:redactSensitiveText(error.details.commandId)}),
      state: uncertain ? 'uncertain' : 'blocked', items: [],
      ...(uncertain && { doNotReplay: true })
    }),
    error: {
      code: error.code || 'TASKMASTER_FAILED',
      message: redactSensitiveText(error.message || 'Task Master failed'),
      ...(error.details === undefined ? {} : { details: redactSensitiveValue(error.details) })
    },
    ...(error.nextAction ? { nextAction: redactSensitiveText(error.nextAction) } : {})
  };
  process.stderr.write(`${json ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(CLI_PATH)) {
  // Keep the already parsed command even if a later flag is invalid. Never parse twice.
  const positionals = [];
  main(positionals).catch(error => reportFailure(error, positionals));
}
