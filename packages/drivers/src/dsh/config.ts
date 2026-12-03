import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DriverError } from '@amadeus/execution';
import { Effect } from 'effect';
import { lookPath, resolveConfiguredExecutable, resolveConfiguredPath } from '../path-utils.ts';
import { DEFAULT_DSH_WORKER_PROFILE, isSelectableDshProfile, RETIRED_DSH_WORKER_PROFILE } from './profiles.ts';

export const DSH_DRIVER_ID = 'dsh' as const;
export const DSH_OFFICIAL_PROVIDER = 'deepseek-official' as const;
export const DSH_SDK_FALLBACK_MODEL = 'deepseek-flash' as const;
export const DEFAULT_DSH_CATALOG_TIMEOUT_MS = 8_000;
export const DEFAULT_DSH_RPC_TIMEOUT_MS = 30_000;

export interface DshDriverConfig {
  readonly command?: readonly string[] | undefined;
  readonly profile?: string | undefined;
  readonly provider?: string | undefined;
  readonly home?: string | undefined;
  readonly routerHistoryRoot?: string | undefined;
  readonly configDir?: string | undefined;
  readonly workingDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly disableAutoDiscovery?: boolean | undefined;
  readonly catalogTimeoutMs?: number | undefined;
  readonly rpcTimeoutMs?: number | undefined;
}

export interface ResolvedDshOptions {
  readonly command: readonly string[];
  readonly entryScript: string;
  readonly profile: string;
  readonly provider: string;
  readonly home: string;
  readonly routerHistoryRoot: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly catalogTimeoutMs: number;
  readonly rpcTimeoutMs: number;
}

function discoverDshExecutable(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === 'win32') {
    return lookPath('dsh.exe', env, { exactWindowsName: true });
  }
  return lookPath('dsh', env);
}

function isNodeExecutable(command0: string): boolean {
  const base = basename(command0).toLowerCase();
  return base === 'node' || base === 'node.exe' || base === 'nodejs';
}

export const resolveDshOptions = Effect.fn('DshConfig.resolve')(function* (
  config: DshDriverConfig = {},
): Effect.fn.Return<ResolvedDshOptions, DriverError> {
  const env = config.env ?? process.env;
  const workingDir = config.workingDir ?? process.cwd();
  const configDir = config.configDir ?? workingDir;

  let command = config.command !== undefined ? [...config.command] : [];
  let entryScript = '';
  let profile = config.profile ?? DEFAULT_DSH_WORKER_PROFILE;
  let provider = config.provider ?? '';
  let home = config.home ?? (homedir().length > 0 ? join(homedir(), '.dsh') : '');

  // 1. Resolve file paths from deployment config relative to configDir.
  if (home.length > 0) {
    home = resolveConfiguredPath(configDir, home);
  }
  if (command.length > 0) {
    const cmd0 = resolveConfiguredExecutable(configDir, command[0] ?? '');
    command[0] = cmd0;
    const cmd1 = command[1];
    if (cmd1 !== undefined && cmd1.length > 0 && !cmd1.startsWith('-') && isNodeExecutable(cmd0)) {
      const resolvedScript = resolveConfiguredPath(configDir, cmd1);
      command[1] = resolvedScript;
      entryScript = resolvedScript;
    }
  }

  // 2. Apply environment variable overrides (relative to workingDir).
  const envProfile = env['AMADEUS_DSH_PROFILE'];
  if (envProfile !== undefined && envProfile.length > 0) {
    profile = envProfile;
  }

  const envProvider = env['AMADEUS_DSH_PROVIDER'];
  if (envProvider !== undefined && envProvider.length > 0) {
    provider = envProvider;
  }

  const envBin = env['AMADEUS_DSH_BIN'];
  if (envBin !== undefined && envBin.length > 0) {
    const discoveredNode = lookPath('node', env) ?? process.execPath;
    entryScript = resolveConfiguredPath(workingDir, envBin);
    command = [resolveConfiguredExecutable(workingDir, discoveredNode), entryScript];
  }

  const envHome = env['AMADEUS_DSH_HOME'] || env['DSH_HOME'];
  if (envHome !== undefined && envHome.length > 0) {
    home = resolveConfiguredPath(workingDir, envHome);
  }

  // 3. Auto-discover from PATH if command was not explicitly configured.
  if (command.length === 0 && !config.disableAutoDiscovery) {
    const discovered = discoverDshExecutable(env);
    if (discovered !== undefined) {
      command = [discovered];
    }
  }

  // 4. Validate resolved static options.
  if (profile.trim().toLowerCase() === RETIRED_DSH_WORKER_PROFILE) {
    return yield* new DriverError({
      code: 'invalid_config',
      phase: 'prepare',
      message: 'dsh profile sdk-minimal is no longer offered for new Workers; use sdk or a custom SDK profile',
    });
  }
  if (!isSelectableDshProfile(profile)) {
    return yield* new DriverError({
      code: 'invalid_config',
      phase: 'prepare',
      message: `Invalid dsh profile "${profile}"; profile must be a selectable dsh SDK profile name`,
    });
  }

  if (command.length > 0) {
    if ((command[0] ?? '').trim().length === 0) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: 'dsh command requires a launch program as its first entry',
      });
    }
    if (home.trim().length === 0) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: 'dsh home requires a directory when the system user home cannot be determined',
      });
    }
  }

  if (entryScript.length > 0 && (command.length < 2 || command[1] !== entryScript)) {
    return yield* new DriverError({
      code: 'invalid_config',
      phase: 'prepare',
      message: 'dsh entryScript must match the launch command',
    });
  }

  const routerHistoryRoot =
    config.routerHistoryRoot !== undefined && config.routerHistoryRoot.trim().length > 0
      ? resolveConfiguredPath(configDir, config.routerHistoryRoot)
      : undefined;

  return {
    command,
    entryScript,
    profile,
    provider,
    home,
    routerHistoryRoot,
    env,
    catalogTimeoutMs: config.catalogTimeoutMs ?? DEFAULT_DSH_CATALOG_TIMEOUT_MS,
    rpcTimeoutMs: config.rpcTimeoutMs ?? DEFAULT_DSH_RPC_TIMEOUT_MS,
  };
});
