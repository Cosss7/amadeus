/** 控制面项目 API 的薄客户端。模型请求返回待执行 Run。 */

export interface NodeView {
  id: string;
  name: string;
  version: string;
  online: boolean;
  ready: boolean;
  lastSeenAt: string;
}

export interface ProjectView {
  id: string;
  name: string;
}

export interface StateView {
  version: string;
  nodes: NodeView[];
  projects: ProjectView[];
}

export interface RunView {
  id: string;
  purpose?: string;
  agentId: string;
  state: string;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  needsReconciliation: boolean;
  diagnostic?: string;
  contextEntryIds?: string[];
  nodeId: string;
  handle?: { nativeId: string; engineId: string; metadata?: Record<string, string> };
  cancellation?: { state: string; admission?: string };
  stop?: { mode: string; root: string; workload: string; sessionUsable: boolean; detail?: string };
}

export interface AgentView {
  id: string;
  name: string;
  role: string;
  nodeId: string;
  engineId: string;
}

export interface ReportView {
  id: string;
  runId: string;
  state: string;
  summary: string;
  decisions: unknown[];
  artifacts: unknown[];
  blockers: unknown[];
  generated: boolean;
  delivery?: DeliveryView;
}

export interface DeliveryView {
  workspaceId: string;
  repository: string;
  cwd: string;
  baseRevision: string;
  diff: string;
  artifacts: Array<{ name: string; mediaType: string; data: string }>;
  diagnostic?: string;
}

export interface CardView {
  id: string;
  title: string;
  description: string;
  status: 'todo' | 'doing' | 'review' | 'done';
  kind: 'demand' | 'task';
  assigneeId: string | null;
  deps: string[] | null;
  planApproved: boolean;
  runs: RunView[];
  latestReport: ReportView | null;
  latestReview: ApprovalView | null;
  updatedAt: string;
}

export interface PlanCard {
  key: string;
  title: string;
  description: string;
  acceptance: string[];
  deps?: string[] | null;
}

export interface ApprovalView {
  id: string;
  kind: 'plan' | 'final';
  state: string;
  taskId: string | null;
  payload: {
    summary?: string;
    cards?: PlanCard[];
    task?: { id: string; title: string };
    note?: string;
    reportId?: string;
  };
  requestedAt: string;
}

export interface BoardView {
  projectId: string;
  cards: CardView[];
  approvals: ApprovalView[];
}

export interface ThreadEntry {
  id: string;
  kind: 'message' | 'response' | 'plan' | 'report' | 'review';
  actor: string;
  createdAt: string;
  text: string;
  runId?: string;
  reportId?: string;
  approvalId?: string;
  replyTo?: string;
  contextEntryIds?: string[];
}

export interface ThreadMessage {
  id: string;
  projectId: string;
  taskId: string;
  text: string;
  actor: string;
  agentId?: string;
  createdAt: string;
  attempts: RunView[];
  state: 'saved' | 'waiting' | 'queued' | 'dispatched' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  waitingReason: string;
  replyEntryId?: string;
}

export interface ThreadView {
  projectId: string;
  taskId: string;
  entries: ThreadEntry[];
  messages: ThreadMessage[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    cache: 'no-store',
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `Request failed (${response.status})`);
  }
  return (await response.json()) as T;
}

export const api = {
  state: () => request<StateView>('/api/state'),
  createProject: (name: string) =>
    request<ProjectView>('/api/projects', { method: 'POST', body: JSON.stringify({ name }) }),
  board: (projectId: string) => request<BoardView>(`/api/board?project=${encodeURIComponent(projectId)}`),
  agents: (projectId: string) => request<AgentView[]>(`/api/projects/${encodeURIComponent(projectId)}/agents`),
  thread: (projectId: string, taskId: string) =>
    request<ThreadView>(`/api/tasks/${encodeURIComponent(taskId)}/thread?project=${encodeURIComponent(projectId)}`, {
      signal: AbortSignal.timeout(10_000),
    }),
  sendMessage: (projectId: string, taskId: string, clientId: string, text: string, agentId?: string) =>
    request<ThreadMessage>(`/api/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ projectId, clientId, text, agentId }),
    }),
  retryMessage: (projectId: string, taskId: string, messageId: string, clientId: string) =>
    request<ThreadMessage>(`/api/tasks/${encodeURIComponent(taskId)}/messages/${encodeURIComponent(messageId)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ projectId, clientId }),
    }),
  run: (projectId: string, id: string) =>
    request<{ run: RunView; report: ReportView | null }>(
      `/api/runs/${encodeURIComponent(id)}?project=${encodeURIComponent(projectId)}`,
    ),
  deliveryArtifactURL: (projectId: string, runId: string, name: string) =>
    `/api/runs/${encodeURIComponent(runId)}/delivery/artifacts/${encodeURIComponent(name)}?project=${encodeURIComponent(projectId)}`,
  assign: (projectId: string, id: string, agentId: string) =>
    request<unknown>(`/api/tasks/${id}/assignee`, { method: 'PUT', body: JSON.stringify({ projectId, agentId }) }),
  cancel: (projectId: string, id: string) =>
    request<unknown>(`/api/runs/${id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ projectId, reason: '用户取消' }),
    }),
  reconcile: (projectId: string, id: string) =>
    request<unknown>(`/api/runs/${id}/reconcile`, { method: 'POST', body: JSON.stringify({ projectId }) }),
  createCard: (projectId: string, title: string, description: string) =>
    request<CardView>('/api/cards', { method: 'POST', body: JSON.stringify({ projectId, title, description }) }),
  requestPlan: (projectId: string, taskId: string) =>
    request<{ run: RunView }>('/api/plans', { method: 'POST', body: JSON.stringify({ projectId, taskId }) }),
  decidePlan: (projectId: string, approvalId: string, decision: 'approved' | 'rejected', note = '') =>
    request<unknown>(`/api/plans/${approvalId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ projectId, decision, note }),
    }),
  dispatch: (projectId: string, taskId: string, resumeFromRunId?: string) =>
    request<unknown>(`/api/tasks/${taskId}/dispatch`, {
      method: 'POST',
      body: JSON.stringify({ projectId, resumeFromRunId }),
    }),
  review: (projectId: string, taskId: string, reportId: string, decision: 'approved' | 'rejected', note = '') =>
    request<unknown>(`/api/tasks/${taskId}/review`, {
      method: 'POST',
      body: JSON.stringify({ projectId, reportId, decision, note }),
    }),
};

export const COLUMNS: Array<{ key: CardView['status']; label: string }> = [
  { key: 'todo', label: '待办' },
  { key: 'doing', label: '进行中' },
  { key: 'review', label: '评审中' },
  { key: 'done', label: '已完成' },
];
