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
  engines: EngineRegistration[];
}

export interface NodeRegistration {
  nodeId: string;
  name: string;
  token: string;
}

export interface ProjectView {
  id: string;
  name: string;
  creatorId: string;
  remoteRepository?: string;
  createdAt: string;
}

export interface ProjectLocationInput {
  path?: string;
  useExistingRepository?: boolean;
}

export interface ProjectLocation extends ProjectLocationInput {
  projectId: string;
  nodeId: string;
  commandId: string;
  state: 'queued' | 'preparing' | 'ready' | 'failed';
  resolvedPath?: string;
  failure?: { code: string; message: string };
}

export interface ProjectMember {
  userId: string;
  login: string;
  displayName: string;
}

export interface StateView {
  version: string;
  now: string;
  nodes: NodeView[];
  projects: ProjectView[];
  defaultNodeId: string;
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
  nodeId: string;
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
  createdAt: string;
}

export interface AgentInput {
  name: string;
  nodeId: string;
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
}

export interface ProjectInput {
  name: string;
  remoteRepository?: string;
  location?: ProjectLocationInput & { nodeId: string };
}

export interface ThreadView {
  id: string;
  projectId: string;
  creatorId: string;
  title: string;
  createdAt: string;
}

export interface PostAuthor {
  kind: 'user' | 'agent';
  id: string;
  name: string;
}

export interface ParticipantView {
  id: string;
  threadId: string;
  registeredAgentId: string;
  name: string;
  sessionId: string;
  createdAt: string;
}

export interface MentionInput {
  kind: 'registered_agent' | 'participant';
  id: string;
}

export interface MentionView extends MentionInput {
  name: string;
}

export interface WorkView {
  id: string;
  threadId: string;
  postId: string;
  initiatorId: string;
  participantId: string;
  participantName: string;
  sessionId: string;
  nodeId?: string;
  sequence: number;
  state:
    | 'queued'
    | 'dispatching'
    | 'running'
    | 'correcting'
    | 'stopping'
    | 'unknown'
    | 'awaiting_post'
    | 'completed'
    | 'failed'
    | 'cancelled';
  failure?: { code: string; message: string };
  stopId?: string;
  canStop?: boolean;
  createdAt: string;
}

export interface PostView {
  id: string;
  threadId: string;
  sequence: number;
  author: PostAuthor;
  body: string;
  createdAt: string;
  mention?: MentionView;
  work?: WorkView;
}

export interface ThreadSummary extends ThreadView {
  projectName: string;
  lastPost: { id: string; excerpt: string; author: PostAuthor; createdAt: string };
}

export interface ThreadDetail {
  thread: ThreadView;
  project: ProjectView;
  posts: PostView[];
  participants: ParticipantView[];
  workspaces?: WorkspaceView[];
}

export interface WorkspaceView {
  id: string;
  threadId: string;
  projectId: string;
  nodeId: string;
  commandId: string;
  state: 'queued' | 'preparing' | 'ready' | 'failed';
  cwd?: string;
  baseRevision?: string;
  failure?: { code: string; message: string };
  locationFailure?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}

export interface ThreadInput {
  clientId: string;
  title: string;
  projectId: string;
  body: string;
  mention?: MentionInput;
}

export interface SessionView {
  userId: string;
  displayName: string;
}

export class APIError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function requestJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const signal = init?.signal ?? AbortSignal.timeout(10_000);
  signal.throwIfAborted();
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  });
  signal.throwIfAborted();
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    signal.throwIfAborted();
    throw new APIError(response.status, body?.error?.message ?? `请求失败（${response.status}）`);
  }
  const body = (await response.json()) as T;
  signal.throwIfAborted();
  return body;
}

export const sessionAPI = {
  current: (signal: AbortSignal) =>
    requestJSON<SessionView>('/api/session', { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }),
  login: (login: string, password: string) =>
    requestJSON<SessionView>('/api/session', { method: 'POST', body: JSON.stringify({ login, password }) }),
  logout: () => requestJSON<{ ok: boolean }>('/api/session', { method: 'DELETE' }),
};

const projectLocationsPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/locations`;

export function createWorkspaceAPI(lifetime: AbortSignal, onUnauthorized: () => void) {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const signal = AbortSignal.any([lifetime, init?.signal ?? AbortSignal.timeout(10_000)]);
    try {
      return await requestJSON<T>(path, { ...init, signal });
    } catch (cause) {
      if (!signal.aborted && cause instanceof APIError && cause.status === 401) onUnauthorized();
      throw cause;
    }
  }

  return {
    signal: lifetime,
    state: (signal?: AbortSignal) => request<StateView>('/api/state', signal ? { signal } : undefined),
    registerNode: (name: string) =>
      request<NodeRegistration>('/api/nodes', { method: 'POST', body: JSON.stringify({ name }) }),
    engines: (signal?: AbortSignal) => request<EngineView[]>('/api/engines', signal ? { signal } : undefined),
    agents: (signal?: AbortSignal) => request<AgentView[]>('/api/agents', signal ? { signal } : undefined),
    createAgent: (input: AgentInput) =>
      request<AgentView>('/api/agents', { method: 'POST', body: JSON.stringify(input) }),
    createProject: (input: ProjectInput) =>
      request<ProjectView>('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
    projectLocations: (projectId: string, signal: AbortSignal) =>
      request<ProjectLocation[]>(projectLocationsPath(projectId), { signal }),
    saveProjectLocation: (projectId: string, nodeId: string, input: ProjectLocationInput) =>
      request<ProjectLocation>(`${projectLocationsPath(projectId)}/${encodeURIComponent(nodeId)}`, {
        method: 'PUT',
        body: JSON.stringify(input),
      }),
    retryProjectLocation: (projectId: string, nodeId: string, commandId: string) =>
      request<ProjectLocation>(`${projectLocationsPath(projectId)}/${encodeURIComponent(nodeId)}/retry`, {
        method: 'POST',
        body: JSON.stringify({ commandId }),
      }),
    projectMembers: (projectId: string, signal: AbortSignal) =>
      request<ProjectMember[]>(`/api/projects/${encodeURIComponent(projectId)}/members`, { signal }),
    addProjectMember: (projectId: string, login: string) =>
      request<ProjectMember>(`/api/projects/${encodeURIComponent(projectId)}/members`, {
        method: 'POST',
        body: JSON.stringify({ login }),
      }),
    threads: (signal?: AbortSignal) => request<ThreadSummary[]>('/api/threads', signal ? { signal } : undefined),
    createThread: (input: ThreadInput) =>
      request<ThreadDetail>('/api/threads', { method: 'POST', body: JSON.stringify(input) }),
    thread: (id: string, signal?: AbortSignal) =>
      request<ThreadDetail>(`/api/threads/${encodeURIComponent(id)}`, signal ? { signal } : undefined),
    createPost: (threadId: string, clientId: string, body: string, mention?: MentionInput) =>
      request<PostView>(`/api/threads/${encodeURIComponent(threadId)}/posts`, {
        method: 'POST',
        body: JSON.stringify({ clientId, body, mention }),
      }),
    retryWorkspace: (threadId: string, nodeId: string, commandId: string) =>
      request<WorkspaceView>(`/api/threads/${encodeURIComponent(threadId)}/workspace/retry`, {
        method: 'POST',
        body: JSON.stringify({ nodeId, commandId }),
      }),
    cancelWork: (threadId: string, workId: string) =>
      request<WorkView>(`/api/threads/${encodeURIComponent(threadId)}/works/${encodeURIComponent(workId)}/cancel`, {
        method: 'POST',
        body: '{}',
      }),
    stopWork: (threadId: string, workId: string) =>
      request<WorkView>(`/api/threads/${encodeURIComponent(threadId)}/works/${encodeURIComponent(workId)}/stop`, {
        method: 'POST',
        body: '{}',
      }),
  };
}

export type WorkspaceAPI = ReturnType<typeof createWorkspaceAPI>;
