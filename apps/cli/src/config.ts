import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

interface LocalNode {
  nodeId: string;
  token: string;
  name: string;
  url: string;
  database: string;
  engine: 'dsh' | 'fake';
  gitBin: string;
  maxConcurrent: number;
  roots: string[];
  projects: Array<{ id: string; repository: string }>;
  dsh: { command: string[]; profile: string; provider: string; model: string; home: string };
}

interface LaunchConfiguration {
  launcher: { withNode: boolean };
  controlPlane: { addr: string; database: string };
  node: LocalNode;
}

const valueOptions = new Set(['--config', '--addr', '--db', '--node-db', '--engine', '--work-dir']);

export function deploymentConfiguration(binary: string, argv: string[]) {
  const argumentsForResolver = ['-managed', '-node-executable', process.execPath];
  let source = '.amadeus/config.yaml';
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--no-node') {
      argumentsForResolver.push(arg);
      continue;
    }
    if (!valueOptions.has(arg)) throw new Error(`Unknown argument: ${arg}`);
    const value = argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    if (arg === '--config') source = value;
    argumentsForResolver.push(arg, value);
  }
  const filename = path.resolve(source);
  let previous: Buffer | undefined;
  let effective: LaunchConfiguration | undefined;

  function read(mode: '-resolve-config' | '-resolve-authorization'): LaunchConfiguration {
    let bytes: Buffer | undefined;
    try {
      bytes = readFileSync(filename);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (effective && (bytes ? previous?.equals(bytes) : previous === undefined)) return effective;
    const result = spawnSync(binary, [mode, ...argumentsForResolver], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Cannot load Amadeus deployment configuration');
    try {
      effective = JSON.parse(result.stdout) as LaunchConfiguration;
    } catch {
      throw new Error('Invalid response from the deployment configuration loader');
    }
    previous = bytes;
    return effective;
  }

  return {
    filename,
    read: () => read('-resolve-config'),
    readAuthorization: () => read('-resolve-authorization').node,
  };
}
