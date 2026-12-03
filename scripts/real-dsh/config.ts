import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export interface RealDshScenarioSpec {
  readonly name: 'collaboration' | 'posting' | 'stop-resume';
  readonly expectedDriverInputs: number;
  readonly description: string;
}

export const scenarios: readonly RealDshScenarioSpec[] = [
  {
    name: 'collaboration',
    expectedDriverInputs: 8,
    description: '独立注册、重复邀请、共享文件与应用重启后的原生历史',
  },
  { name: 'posting', expectedDriverInputs: 3, description: '真实发帖 CLI、工具结果错误反馈与提问接续' },
  { name: 'stop-resume', expectedDriverInputs: 3, description: '受管工具退出、文件保留与停止后的原生恢复' },
];

export interface RealDshAgentConfig {
  readonly name: string;
  readonly model: string;
  readonly options?: { readonly reasoningEffort?: string | undefined } | undefined;
}

export interface RealDshShellConfig {
  readonly kind: 'pwsh' | 'bash';
  readonly executable: string;
}

export interface RealDshDriverSettings {
  readonly command: readonly string[];
  readonly home: string;
  readonly profile: string;
  readonly provider: string;
}

export interface RealDshAcceptanceConfig {
  readonly dsh: RealDshDriverSettings;
  readonly agents: readonly [RealDshAgentConfig, RealDshAgentConfig];
  readonly shell: RealDshShellConfig;
  readonly timeoutMs: number;
}

export interface ParsedRealDshArgs {
  mode: 'run' | 'list' | 'check' | 'help';
  scenario: 'all' | RealDshScenarioSpec['name'];
  config?: string | undefined;
}

export interface PreflightResult {
  readonly status: 'ready' | 'not-ready';
  readonly issues: readonly string[];
  readonly git: string | undefined;
}

function assertObject(
  value: unknown,
  label: string,
  keys: readonly string[],
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error(`${label} has unsupported fields`);
  }
}

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a nonempty string`);
  }
}

export function parseArguments(argv: readonly string[]): ParsedRealDshArgs {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const options: ParsedRealDshArgs = { mode: 'run', scenario: 'all' };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (seen.has(flag)) throw new Error(`Repeated argument: ${flag}`);
    seen.add(flag);
    if (flag === '--list' || flag === '--check' || flag === '--help') {
      if (options.mode !== 'run') throw new Error('Choose one of --list, --check or --help');
      options.mode = flag.slice(2) as 'list' | 'check' | 'help';
    } else if (flag === '--config' || flag === '--scenario') {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
      if (flag === '--config') {
        options.config = value;
      } else {
        options.scenario = value as ParsedRealDshArgs['scenario'];
      }
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (options.scenario !== 'all' && !scenarios.some((item) => item.name === options.scenario)) {
    throw new Error('Unknown scenario; use --list');
  }
  if (options.mode !== 'list' && options.mode !== 'help' && !options.config) {
    throw new Error(
      'An explicit --config FILE is required; existing machine configuration is never selected automatically',
    );
  }
  return options;
}

export function selectedScenarios(name: ParsedRealDshArgs['scenario']): readonly RealDshScenarioSpec[] {
  return scenarios.filter((item) => name === 'all' || item.name === name);
}

// Values supplied by the dsh driver to the native initialize/turn configuration.
export function effectiveDriverConfiguration(agent: {
  readonly model?: string | undefined;
  readonly options?: { readonly reasoningEffort?: string | undefined } | undefined;
}): { readonly model: string; readonly options: { readonly reasoningEffort?: string | undefined } } {
  return {
    model: (agent.model ?? '').trim(),
    options: agent.options?.reasoningEffort !== undefined ? { reasoningEffort: agent.options.reasoningEffort } : {},
  };
}

export function validateConfiguration(value: unknown): RealDshAcceptanceConfig {
  assertObject(value, 'configuration', ['dsh', 'agents', 'shell', 'timeoutMs']);
  const dshRaw = value['dsh'];
  assertObject(dshRaw, 'dsh', ['command', 'home', 'profile', 'provider']);
  const rawCommand = dshRaw['command'];
  if (!Array.isArray(rawCommand) || rawCommand.length === 0) {
    throw new Error('dsh.command must be an executable and separate argument array');
  }
  const command: string[] = [];
  for (const part of rawCommand) {
    assertNonEmptyString(part, 'dsh.command item');
    command.push(part);
  }
  const home = dshRaw['home'];
  const profile = dshRaw['profile'];
  const provider = dshRaw['provider'];
  assertNonEmptyString(home, 'dsh.home');
  assertNonEmptyString(profile, 'dsh.profile');
  assertNonEmptyString(provider, 'dsh.provider');
  if (!path.isAbsolute(home)) throw new Error('dsh.home must be absolute and already configured externally');

  const shellRaw = value['shell'];
  assertObject(shellRaw, 'shell', ['kind', 'executable']);
  const shellKind = shellRaw['kind'];
  if (shellKind !== 'pwsh' && shellKind !== 'bash') throw new Error('shell.kind must be pwsh or bash');
  const shellExecutable = shellRaw['executable'];
  assertNonEmptyString(shellExecutable, 'shell.executable');
  if (!path.isAbsolute(shellExecutable)) throw new Error('shell.executable must be an absolute path');
  if (/^powershell(?:\.exe)?$/i.test(path.basename(shellExecutable))) {
    throw new Error('Windows PowerShell 5.1 is unsupported; configure PowerShell 7 (pwsh)');
  }

  const rawAgents = value['agents'];
  if (!Array.isArray(rawAgents) || rawAgents.length !== 2) {
    throw new Error('agents must contain two independent dsh registrations');
  }
  const agents: RealDshAgentConfig[] = [];
  for (const rawAgent of rawAgents) {
    assertObject(rawAgent, 'agent', ['name', 'model', 'options']);
    const name = rawAgent['name'];
    if (typeof name !== 'string' || !/^[\p{L}\p{N}_-]+$/u.test(name) || [...name].length > 64) {
      throw new Error('agent.name must be a valid registration name');
    }
    const model = rawAgent['model'];
    assertNonEmptyString(model, 'agent.model');
    const rawOptions = rawAgent['options'];
    let parsedOptions: { readonly reasoningEffort?: string | undefined } | undefined;
    if (rawOptions !== undefined) {
      assertObject(rawOptions, 'agent.options', ['reasoningEffort']);
      const effort = rawOptions['reasoningEffort'];
      if (effort !== undefined) {
        assertNonEmptyString(effort, 'reasoningEffort');
        parsedOptions = { reasoningEffort: effort };
      } else {
        parsedOptions = {};
      }
    }
    agents.push({
      name,
      model,
      ...(parsedOptions !== undefined ? { options: parsedOptions } : {}),
    });
  }
  const firstAgent = agents[0]!;
  const secondAgent = agents[1]!;
  if (firstAgent.name === secondAgent.name) throw new Error('Registration names must differ');
  if (isDeepStrictEqual(effectiveDriverConfiguration(firstAgent), effectiveDriverConfiguration(secondAgent))) {
    throw new Error('Use different model/options values to verify independent configuration');
  }

  const rawTimeout = value['timeoutMs'];
  if (rawTimeout !== undefined && (!Number.isSafeInteger(rawTimeout) || (rawTimeout as number) < 1000)) {
    throw new Error('timeoutMs must be an integer of at least 1000');
  }

  return {
    dsh: { command, home, profile, provider },
    agents: [firstAgent, secondAgent],
    shell: { kind: shellKind, executable: shellExecutable },
    timeoutMs: (rawTimeout as number | undefined) ?? 120_000,
  };
}

export function loadConfiguration(filename: string): RealDshAcceptanceConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.resolve(filename), 'utf8'));
  } catch {
    throw new Error('The explicitly selected configuration could not be read as JSON');
  }
  return validateConfiguration(value);
}

export function resolveExecutable(
  executable: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const candidates = path.isAbsolute(executable)
    ? [executable]
    : (environment['PATH'] ?? '').split(path.delimiter).flatMap((directory) => {
        const suffixes =
          process.platform === 'win32' ? ['', ...(environment['PATHEXT'] ?? '.EXE;.CMD').split(';')] : [''];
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

// Filesystem checks only. No child process, driver, profile or credential file is opened.
export function preflight(config: RealDshAcceptanceConfig, root: string): PreflightResult {
  const issues: string[] = [];
  const command0 = config.dsh.command[0]!;
  const command1 = config.dsh.command[1];
  if (!resolveExecutable(command0)) issues.push('dsh.command executable was not found');
  if (/^node(?:\.exe)?$/i.test(path.basename(command0)) && command1 && !command1.startsWith('-')) {
    try {
      if (!statSync(command1).isFile()) issues.push('dsh.command script argument was not found');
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
  try {
    if (!statSync(path.join(root, 'apps', 'cli', 'src', 'main.ts')).isFile()) {
      issues.push('Missing apps/cli/src/main.ts');
    }
  } catch {
    issues.push('Missing apps/cli/src/main.ts');
  }
  try {
    if (!statSync(path.join(root, '.build', 'web', 'index.html')).isFile()) {
      issues.push('Build web assets first (pnpm build)');
    }
  } catch {
    issues.push('Build web assets first (pnpm build)');
  }
  const windowsGit = path.join(process.env['ProgramFiles'] || 'C:/Program Files', 'Git', 'cmd', 'git.exe');
  const git = resolveExecutable(process.env['AMADEUS_GIT_BIN'] || (process.platform === 'win32' ? windowsGit : 'git'));
  if (!git) issues.push('Git executable was not found');
  return { status: issues.length ? 'not-ready' : 'ready', issues, git };
}
