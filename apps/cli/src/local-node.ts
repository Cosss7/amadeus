import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export interface ProjectGrant {
  id: string;
  repository: string;
}

export interface LocalNode {
  nodeId: string;
  token: string;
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
  token: string,
  getConfig: () => LocalNode,
  signal: AbortSignal,
): Promise<Authorization> {
  let config = getConfig();
  if (!config.autoProjects) return { roots: config.roots, projects: config.projects };
  const response = await fetch(base + '/api/nodes/projects', {
    headers: { Authorization: `Bearer ${token}`, 'X-Amadeus-Node': nodeId },
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  });
  if (!response.ok) throw new Error(`Project authorization synchronization failed (${response.status})`);
  const candidates = (await response.json()) as ProjectGrant[];
  signal.throwIfAborted();
  config = getConfig();
  if (!config.autoProjects) return { roots: config.roots, projects: config.projects };
  const projects = candidates
    .filter((project) => authorizedRepository(project.repository, config.roots))
    .sort((left, right) => left.id.localeCompare(right.id));
  return { roots: config.roots, projects };
}
