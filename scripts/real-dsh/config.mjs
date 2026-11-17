import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const scenarios = [
  { name: 'collaboration', expectedEngineInputs: 5, description: '独立注册、重复邀请、共享文件与两端重启后的原生历史' },
  { name: 'posting', expectedEngineInputs: 2, description: '真实发帖 CLI、工具结果错误反馈与提问接续' },
  { name: 'stop-resume', expectedEngineInputs: 2, description: '受管工具退出、文件保留与停止后的原生恢复' },
];

function object(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(`${label} has unsupported fields`);
}

function string(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a nonempty string`);
}

export function parseArguments(argv) {
  if (argv[0] === '--') argv = argv.slice(1);
  const options = { mode: 'run', scenario: 'all' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (seen.has(flag)) throw new Error(`Repeated argument: ${flag}`);
    seen.add(flag);
    if (['--list', '--check', '--help'].includes(flag)) {
      if (options.mode !== 'run') throw new Error('Choose one of --list, --check or --help');
      options.mode = flag.slice(2);
    } else if (flag === '--config' || flag === '--scenario') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
      options[flag.slice(2)] = value;
    } else throw new Error(`Unknown argument: ${flag}`);
  }
  if (options.scenario !== 'all' && !scenarios.some((item) => item.name === options.scenario))
    throw new Error('Unknown scenario; use --list');
  if (!['list', 'help'].includes(options.mode) && !options.config)
    throw new Error(
      'An explicit --config FILE is required; existing machine configuration is never selected automatically',
    );
  return options;
}

export function selectedScenarios(name) {
  return scenarios.filter((item) => name === 'all' || item.name === name);
}

// Values supplied by dsh.Driver.open to the native initialize request.
export function effectiveEngineConfiguration(agent) {
  return { model: agent.model.trim(), options: { reasoningEffort: 'off', maxTokens: 8192, ...agent.options } };
}

export function validateConfiguration(value) {
  object(value, 'configuration', ['dsh', 'agents', 'shell', 'timeoutMs']);
  object(value.dsh, 'dsh', ['command', 'home', 'profile', 'provider']);
  if (!Array.isArray(value.dsh.command) || value.dsh.command.length === 0)
    throw new Error('dsh.command must be an executable and separate argument array');
  value.dsh.command.forEach((part) => string(part, 'dsh.command item'));
  for (const key of ['home', 'profile', 'provider']) string(value.dsh[key], `dsh.${key}`);
  if (!path.isAbsolute(value.dsh.home)) throw new Error('dsh.home must be absolute and already configured externally');
  object(value.shell, 'shell', ['kind', 'executable']);
  if (!['pwsh', 'bash'].includes(value.shell.kind)) throw new Error('shell.kind must be pwsh or bash');
  string(value.shell.executable, 'shell.executable');
  if (!path.isAbsolute(value.shell.executable)) throw new Error('shell.executable must be an absolute path');
  if (/^powershell(?:\.exe)?$/i.test(path.basename(value.shell.executable)))
    throw new Error('Windows PowerShell 5.1 is unsupported; configure PowerShell 7 (pwsh)');
  if (!Array.isArray(value.agents) || value.agents.length !== 2)
    throw new Error('agents must contain two independent dsh registrations');
  for (const agent of value.agents) {
    object(agent, 'agent', ['name', 'model', 'options']);
    if (typeof agent.name !== 'string' || !/^[\p{L}\p{N}_-]+$/u.test(agent.name) || [...agent.name].length > 64)
      throw new Error('agent.name must be a valid registration name');
    string(agent.model, 'agent.model');
    if (agent.options !== undefined) {
      object(agent.options, 'agent.options', ['reasoningEffort', 'maxTokens']);
      if (agent.options.reasoningEffort !== undefined) string(agent.options.reasoningEffort, 'reasoningEffort');
      if (
        agent.options.maxTokens !== undefined &&
        (!Number.isSafeInteger(agent.options.maxTokens) || agent.options.maxTokens <= 0)
      )
        throw new Error('maxTokens must be a positive integer');
    }
  }
  if (value.agents[0].name === value.agents[1].name) throw new Error('Registration names must differ');
  if (isDeepStrictEqual(effectiveEngineConfiguration(value.agents[0]), effectiveEngineConfiguration(value.agents[1])))
    throw new Error('Use different model/options values to verify independent configuration');
  if (value.timeoutMs !== undefined && (!Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1000))
    throw new Error('timeoutMs must be an integer of at least 1000');
  return { ...value, timeoutMs: value.timeoutMs ?? 120000 };
}

export function loadConfiguration(filename) {
  let value;
  try {
    value = JSON.parse(readFileSync(path.resolve(filename), 'utf8'));
  } catch {
    throw new Error('The explicitly selected configuration could not be read as JSON');
  }
  return validateConfiguration(value);
}

export function resolveExecutable(executable, environment = process.env) {
  const candidates = path.isAbsolute(executable)
    ? [executable]
    : (environment.PATH ?? '').split(path.delimiter).flatMap((directory) => {
        const suffixes = process.platform === 'win32' ? ['', ...(environment.PATHEXT ?? '.EXE;.CMD').split(';')] : [''];
        return suffixes.map((suffix) => path.join(directory, executable + suffix));
      });
  return candidates.find((candidate) => {
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// Filesystem checks only. No child process, engine, profile or credential file is opened.
export function preflight(config, root) {
  const issues = [];
  if (!resolveExecutable(config.dsh.command[0])) issues.push('dsh.command executable was not found');
  if (
    /^node(?:\.exe)?$/i.test(path.basename(config.dsh.command[0])) &&
    config.dsh.command[1] &&
    !config.dsh.command[1].startsWith('-')
  ) {
    try {
      if (!statSync(config.dsh.command[1]).isFile()) issues.push('dsh.command script argument was not found');
    } catch {
      issues.push('dsh.command script argument was not found');
    }
  }
  if (!resolveExecutable(config.shell.executable)) issues.push('shell.executable was not found');
  try {
    if (!statSync(config.dsh.home).isDirectory()) issues.push('dsh.home is not a directory');
  } catch {
    issues.push('dsh.home directory does not exist');
  }
  const extension = process.platform === 'win32' ? '.exe' : '';
  for (const name of ['control-plane', 'amadeusd']) {
    try {
      if (!statSync(path.join(root, '.build', name + extension)).isFile()) issues.push(`Build ${name} first`);
    } catch {
      issues.push(`Build ${name} first`);
    }
  }
  const windowsGit = path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd', 'git.exe');
  const git = resolveExecutable(process.env.AMADEUS_GIT_BIN || (process.platform === 'win32' ? windowsGit : 'git'));
  if (!git) issues.push('Git executable was not found');
  return { status: issues.length ? 'not-ready' : 'ready', issues, git };
}
