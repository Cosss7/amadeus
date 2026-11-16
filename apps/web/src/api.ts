export interface EngineRegistration {
  id: string;
  version?: string;
  capabilities: { resume: boolean; interrupt: string; respond: boolean };
  available: boolean;
  diagnostic?: string;
}

export interface NodeView {
  id: string;
  name: string;
  version: string;
  online: boolean;
  ready: boolean;
  lastSeenAt: string;
  projects: Array<{ id: string; repository: string }>;
  engines: EngineRegistration[];
}

export interface ProjectView {
  id: string;
  name: string;
  repository: string;
  nodeId: string;
  createdAt: string;
}

export interface StateView {
  version: string;
  now: string;
  nodes: NodeView[];
  projects: ProjectView[];
  localNodeId: string;
}

export interface EngineView {
  id: string;
  defaultName: string;
  available: boolean;
  reason: string;
}

export interface AgentView {
  id: string;
  ownerId: string;
  name: string;
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
  createdAt: string;
}

export interface AgentInput {
  name: string;
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
}

export interface ProjectInput {
  name: string;
  repository: string;
  nodeId?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    cache: 'no-store',
    signal: init?.signal ?? AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `请求失败（${response.status}）`);
  }
  return (await response.json()) as T;
}

export const api = {
  state: (signal?: AbortSignal) => request<StateView>('/api/state', signal ? { signal } : undefined),
  engines: (signal?: AbortSignal) => request<EngineView[]>('/api/engines', signal ? { signal } : undefined),
  agents: (signal?: AbortSignal) => request<AgentView[]>('/api/agents', signal ? { signal } : undefined),
  createAgent: (input: AgentInput) =>
    request<AgentView>('/api/agents', { method: 'POST', body: JSON.stringify(input) }),
  createProject: (input: ProjectInput) =>
    request<ProjectView>('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
};
