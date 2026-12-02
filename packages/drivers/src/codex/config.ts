import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DriverError } from '@amadeus/execution';
import { Effect } from 'effect';
import { lookPath, resolveConfiguredExecutable, resolveConfiguredPath } from '../path-utils.ts';

export const CODEX_DRIVER_ID = 'codex' as const;
export const DEFAULT_CODEX_DISCOVERY_TIMEOUT_MS = 3_000;
export const DEFAULT_CODEX_RPC_TIMEOUT_MS = 30_000;

export interface CodexDriverConfig {
  readonly command?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly networkAccess?: boolean | undefined;
  readonly configDir?: string | undefined;
  readonly workingDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly disableAutoDiscovery?: boolean | undefined;
  readonly discoveryTimeoutMs?: number | undefined;
  readonly rpcTimeoutMs?: number | undefined;
}

export interface ResolvedCodexOptions {
  readonly command: readonly string[];
  readonly home: string;
  readonly networkAccess: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly discoveryTimeoutMs: number;
  readonly rpcTimeoutMs: number;
}

export const resolveCodexOptions = Effect.fn('CodexConfig.resolve')(function* (
  config: CodexDriverConfig = {},
): Effect.fn.Return<ResolvedCodexOptions, DriverError> {
  const env = config.env ?? process.env;
  const workingDir = config.workingDir ?? process.cwd();
  const configDir = config.configDir ?? workingDir;

  let command: Array<string> = [];
  if (config.command !== undefined && config.command.length > 0) {
    const cmd0 = (config.command[0] ?? '').trim();
    if (cmd0.length === 0) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: 'Codex command requires an executable as its first entry',
      });
    }
    command = [...config.command];
    command[0] = resolveConfiguredExecutable(configDir, cmd0);
  } else if (!config.disableAutoDiscovery) {
    const discovered = lookPath('codex', env);
    if (discovered !== undefined) {
      command = [discovered, 'app-server'];
    }
  }

  let home = '';
  if (config.home !== undefined && config.home.trim().length > 0) {
    home = resolveConfiguredPath(configDir, config.home);
  } else if (command.length > 0) {
    const envHome = env['CODEX_HOME'];
    if (envHome !== undefined && envHome.trim().length > 0) {
      home = resolveConfiguredPath(workingDir, envHome);
    } else {
      const userHome = homedir();
      if (userHome.length === 0) {
        return yield* new DriverError({
          code: 'invalid_config',
          phase: 'prepare',
          message: 'Failed to resolve Codex home directory',
        });
      }
      home = join(userHome, '.codex');
    }
  }

  if (command.length > 0 && !isAbsolute(home)) {
    return yield* new DriverError({
      code: 'invalid_config',
      phase: 'prepare',
      message: 'A configured Codex command requires an absolute, resolved home directory',
    });
  }

  return {
    command,
    home,
    networkAccess: config.networkAccess ?? false,
    env,
    discoveryTimeoutMs: config.discoveryTimeoutMs ?? DEFAULT_CODEX_DISCOVERY_TIMEOUT_MS,
    rpcTimeoutMs: config.rpcTimeoutMs ?? DEFAULT_CODEX_RPC_TIMEOUT_MS,
  };
});
