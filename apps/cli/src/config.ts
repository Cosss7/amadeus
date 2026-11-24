import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

interface LaunchConfiguration {
  addr: string;
  database: string;
  execution: {
    database: string;
    roots: string[];
    engine: 'dsh' | 'fake';
    gitBin: string;
    maxConcurrent: number;
    dsh: { command: string[]; profile: string; provider: string; model: string; home: string };
  };
}

const valueOptions = new Set(['--config', '--addr', '--db', '--node-db', '--engine', '--work-dir']);

export function launchConfiguration(binary: string, argv: string[]) {
  const args = ['-node-executable', process.execPath];
  const seen = new Set<string>();
  let filename = path.resolve('.amadeus/config.yaml');
  for (let index = 0; index < argv.length; index += 2) {
    const arg = argv[index]!;
    if (!valueOptions.has(arg)) throw new Error(`Unknown argument: ${arg}`);
    if (seen.has(arg)) throw new Error(`${arg} was specified more than once`);
    seen.add(arg);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    if (arg === '--config') filename = path.resolve(value);
    args.push(arg, value);
  }

  function configurationBytes(): Buffer | undefined {
    try {
      return readFileSync(filename);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }

  function resolve(mode: '-resolve-config' | '-resolve-authorization'): LaunchConfiguration {
    const result = spawnSync(binary, [mode, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Cannot load Amadeus configuration');
    try {
      return JSON.parse(result.stdout) as LaunchConfiguration;
    } catch {
      throw new Error('Invalid response from the Amadeus configuration loader');
    }
  }

  let previous = configurationBytes();
  const effective = resolve('-resolve-config');
  return {
    filename,
    effective,
    reloadRoots() {
      const current = configurationBytes();
      if (current ? previous?.equals(current) : previous === undefined) return undefined;
      const { roots } = resolve('-resolve-authorization').execution;
      previous = current;
      return roots;
    },
  };
}
