export interface ProjectView {
  id: string;
  name: string;
  createdAt: string;
  directory?: ProjectDirectoryView;
}

export interface ProjectDirectoryView {
  path: string;
  commandId: string;
  state: 'queued' | 'preparing' | 'ready' | 'failed';
  resolvedPath?: string;
  failure?: { code: string; message: string };
}

export interface StateView {
  projects: ProjectView[];
  drivers: DriverView[];
  routerDrivers: DriverView[];
  agents: AgentView[];
  routerAgent: RouterAgentView;
}

export interface DriverView {
  id: string;
  defaultName: string;
  available: boolean;
  reason: string;
  profiles?: string[];
  defaultProfile?: string;
  defaultModel?: string;
  defaultModelsByProfile?: Record<string, string>;
  models?: ModelView[];
  modelsByProfile?: Record<string, ModelView[]>;
  supportsReasoningEffort?: boolean;
}

interface ModelView {
  id: string;
  reasoningEfforts: string[];
}

export interface AgentExecutionConfig {
  driverId: string;
  model?: string;
  options?: AgentOptions;
}

interface AgentOptions {
  profile?: string;
  reasoningEffort?: string;
}

export interface AgentView extends AgentExecutionConfig {
  id: string;
  name: string;
  createdAt: string;
}

export interface RouterAgentView {
  id: string;
  name: string;
  config?: AgentExecutionConfig;
}

export interface AgentInput extends AgentExecutionConfig {
  name: string;
}

export interface ProjectInput {
  name: string;
  path: string;
}

export interface ThreadView {
  id: string;
  projectId: string;
  title: string;
  tags?: string[];
  closedAt?: string;
  createdAt: string;
}

export interface ThreadChanges {
  title?: string;
  tags?: string[];
}

export interface PostAuthor {
  kind: 'user' | 'agent';
  id: string;
  name: string;
}

export interface ThreadAgentView {
  id: string;
  threadId: string;
  registeredAgentId: string;
  name: string;
  sessionId: string;
  createdAt: string;
}

export interface MentionInput {
  kind: 'registered_agent' | 'thread_agent' | 'router_agent';
  id: string;
}

export interface MentionView extends MentionInput {
  name: string;
}

export interface WorkView {
  id: string;
  threadId: string;
  postId: string;
  threadAgentId?: string;
  routerAgentId?: string;
  threadAgentName: string;
  sessionId: string;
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
    | 'interrupted'
    | 'cancelled';
  diagnostic?: {
    phase: 'prepare' | 'submit' | 'observe' | 'cleanup' | 'stop' | 'publish' | 'execute';
    message: string;
  };
  inputAccepted?: boolean;
  cleanupPending?: boolean;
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
  mention?: MentionView | { kind: 'user'; id: string; name: string };
  replyToPostId?: string;
  needsReply?: boolean;
  work?: WorkView;
  editedAt?: string;
  editedBy?: PostAuthor;
}

interface PostRevision {
  body: string;
  author: PostAuthor;
  createdAt: string;
}

interface PostPreview {
  id: string;
  excerpt: string;
  author: PostAuthor;
  createdAt: string;
}

export interface ThreadSummary extends ThreadView {
  projectName: string;
  lastPost: PostPreview;
  pendingQuestion?: PostPreview;
}

export interface ThreadDetail {
  thread: ThreadView;
  project: ProjectView;
  posts: PostView[];
  threadAgents: ThreadAgentView[];
  workspace?: WorkspaceView;
}

export interface WorkspaceView {
  id: string;
  threadId: string;
  projectId: string;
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
  tags?: string[];
  projectId: string;
  body: string;
  mention?: MentionInput;
}

interface PostInput {
  clientId: string;
  body: string;
  mention?: MentionInput;
  replyToPostId?: string;
}

export class APIError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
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

const projectDirectoryPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/directory`;
const threadPath = (id: string) => `/api/threads/${encodeURIComponent(id)}`;

export const workspaceAPI = {
  state: (signal?: AbortSignal) => request<StateView>('/api/state', signal ? { signal } : undefined),
  createAgent: (input: AgentInput) =>
    request<AgentView>('/api/agents', { method: 'POST', body: JSON.stringify(input) }),
  saveRouterAgent: (config: AgentExecutionConfig) =>
    request<RouterAgentView>('/api/router-agent', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  createProject: (input: ProjectInput) =>
    request<ProjectView>('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
  saveProjectDirectory: (projectId: string, path: string) =>
    request<ProjectDirectoryView>(projectDirectoryPath(projectId), {
      method: 'PUT',
      body: JSON.stringify({ path }),
    }),
  retryProjectDirectory: (projectId: string, commandId: string) =>
    request<ProjectDirectoryView>(`${projectDirectoryPath(projectId)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ commandId }),
    }),
  threads: (signal?: AbortSignal) => request<ThreadSummary[]>('/api/threads', signal ? { signal } : undefined),
  createThread: (input: ThreadInput) =>
    request<ThreadDetail>('/api/threads', { method: 'POST', body: JSON.stringify(input) }),
  thread: (id: string, signal?: AbortSignal) => request<ThreadDetail>(threadPath(id), signal ? { signal } : undefined),
  updateThread: (id: string, changes: ThreadChanges) =>
    request<ThreadView>(threadPath(id), { method: 'PATCH', body: JSON.stringify(changes) }),
  closeThread: (id: string) => request<ThreadView>(`${threadPath(id)}/close`, { method: 'POST', body: '{}' }),
  reopenThread: (id: string) => request<ThreadView>(`${threadPath(id)}/reopen`, { method: 'POST', body: '{}' }),
  postRevisions: (threadId: string, postId: string, signal?: AbortSignal) =>
    request<PostRevision[]>(
      `${threadPath(threadId)}/posts/${encodeURIComponent(postId)}/revisions`,
      signal ? { signal } : undefined,
    ),
  createPost: (threadId: string, input: PostInput) =>
    request<PostView>(`/api/threads/${encodeURIComponent(threadId)}/posts`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  retryWorkspace: (threadId: string, commandId: string) =>
    request<WorkspaceView>(`/api/threads/${encodeURIComponent(threadId)}/workspace/retry`, {
      method: 'POST',
      body: JSON.stringify({ commandId }),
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

export type WorkspaceAPI = typeof workspaceAPI;
