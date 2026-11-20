import { randomBytes, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface NodeIdentity {
  nodeId: string;
  token: string;
}

export interface ProjectGrant {
  id: string;
  repository: string;
}

export interface LocalNode extends NodeIdentity {
  name: string;
  url: string;
  database: string;
  engine: 'dsh' | 'fake';
  gitBin: string;
  maxConcurrent: number;
  roots: string[];
  projects: ProjectGrant[];
  autoProjects: boolean;
  dsh: { command: string[]; profile: string; provider: string; model: string; home: string };
}

export interface Authorization {
  roots: string[];
  projects: ProjectGrant[];
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function readIdentity(filename: string): NodeIdentity | undefined {
  try {
    const identity = JSON.parse(readFileSync(filename, 'utf8')) as Partial<NodeIdentity> | null;
    if (
      !identity ||
      typeof identity.nodeId !== 'string' ||
      !identity.nodeId ||
      typeof identity.token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(identity.token)
    )
      throw new Error('Invalid node identity');
    return { nodeId: identity.nodeId, token: identity.token };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw new Error(`Cannot read the local node identity file: ${filename}`);
  }
}

export function loadNodeIdentity(database: string): NodeIdentity {
  const filename = database + '.identity.json';
  const existing = readIdentity(filename);
  if (existing) return existing;
  const identity = { nodeId: 'local-' + randomUUID(), token: randomBytes(32).toString('hex') };
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(identity) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    // Publish a complete identity without replacing another launcher's identity.
    linkSync(temporary, filename);
    return identity;
  } catch (error) {
    if (hasCode(error, 'EEXIST')) {
      const concurrent = readIdentity(filename);
      if (concurrent) return concurrent;
    }
    throw new Error(`Cannot create the local node identity file: ${filename}`, { cause: error });
  } finally {
    rmSync(temporary, { force: true });
  }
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

export async function synchronizeProjects(
  base: string,
  nodeId: string,
  getConfig: () => LocalNode,
  signal: AbortSignal,
): Promise<Authorization> {
  let config = getConfig();
  if (!config.autoProjects) return { roots: config.roots, projects: config.projects };
  const response = await fetch(base + '/api/state', { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
  if (!response.ok) throw new Error(`Project authorization synchronization failed (${response.status})`);
  const state = (await response.json()) as { projects: Array<ProjectGrant & { nodeId: string }> };
  signal.throwIfAborted();
  config = getConfig();
  if (!config.autoProjects) return { roots: config.roots, projects: config.projects };
  const projects = state.projects
    .filter((project) => project.nodeId === nodeId && authorizedRepository(project.repository, config.roots))
    .map(({ id, repository }) => ({ id, repository }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return { roots: config.roots, projects };
}
