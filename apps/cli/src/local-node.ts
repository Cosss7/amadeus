import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { hostname } from 'node:os';

export interface LocalConfig {
  nodeId: string;
  name: string;
  url: string;
  token: string;
  database: string;
  maxConcurrent: number;
  roots: string[];
  projects: Array<{ id: string; repository: string }>;
  autoProjects?: boolean;
  stopping?: boolean;
  dsh?: { command: string[]; profile: string; provider: string; model: string; home?: string };
}
export function saveConfig(filename: string, config: LocalConfig): void {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    renameSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
}
export function prepareConfig(filename: string, base: string, workDir: string, engine?: string): LocalConfig {
  const config: LocalConfig = existsSync(filename)
    ? (JSON.parse(readFileSync(filename, 'utf8')) as LocalConfig)
    : {
        nodeId: 'local-' + randomUUID(),
        name: hostname(),
        url: '',
        token: randomBytes(32).toString('hex'),
        database: path.join(path.dirname(filename), path.basename(filename, '.json') + '.db'),
        maxConcurrent: 4,
        roots: [workDir],
        projects: [],
        autoProjects: true,
      };
  config.url = base.replace(/^http/, 'ws') + '/ws/amadeusd';
  config.stopping = false;
  if (!Array.isArray(config.projects)) throw new Error('Node configuration requires a projects list');
  const dshBin = process.env.AMADEUS_DSH_BIN;
  if (engine === 'fake') delete config.dsh;
  else if (dshBin)
    config.dsh = {
      command: [process.execPath, path.resolve(dshBin)],
      profile: process.env.AMADEUS_DSH_PROFILE || 'sdk-minimal',
      provider: process.env.AMADEUS_DSH_PROVIDER || 'deepseek-official',
      model: process.env.AMADEUS_DSH_MODEL || 'deepseek-flash',
      ...(process.env.AMADEUS_DSH_HOME ? { home: process.env.AMADEUS_DSH_HOME } : {}),
    };
  if (engine === 'dsh' && !config.dsh)
    throw new Error('dsh requires AMADEUS_DSH_BIN or dsh.command in the private node configuration');
  saveConfig(filename, config);
  return config;
}
function authorizedRepository(repository: string, roots: string[]): boolean {
  try {
    if (!path.isAbsolute(repository) || !statSync(repository).isDirectory()) return false;
    const resolved = realpathSync(repository);
    return roots.some((root) => {
      try {
        const relative = path.relative(realpathSync(root), resolved);
        return (
          relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export async function synchronizeProjects(filename: string, base: string): Promise<void> {
  const config = JSON.parse(readFileSync(filename, 'utf8')) as LocalConfig;
  if (!config.autoProjects || config.stopping) return;
  const request = async <T>(endpoint: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(base + endpoint, {
      ...init,
      signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json' },
    });
    if (!response.ok) throw new Error(`Local enrollment failed (${response.status}): ${await response.text()}`);
    return (await response.json()) as T;
  };
  const state = await request<{ projects: Array<{ id: string; nodeId: string; repository: string }> }>('/api/state');
  // A shutdown or a manual authorization edit may have arrived during HTTP I/O.
  const latest = JSON.parse(readFileSync(filename, 'utf8')) as LocalConfig;
  if (latest.stopping || !latest.autoProjects || latest.nodeId !== config.nodeId) return;
  const grants = state.projects
    .filter((project) => project.nodeId === latest.nodeId && authorizedRepository(project.repository, latest.roots))
    .map(({ id, repository }) => ({ id, repository }))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (JSON.stringify(latest.projects) !== JSON.stringify(grants)) {
    latest.projects = grants;
    saveConfig(filename, latest);
  }
}
