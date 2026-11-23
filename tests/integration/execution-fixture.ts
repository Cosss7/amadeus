import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import type { FixtureNode } from '../../scripts/session-fixture.ts';
import { gitExecutable, initializeRepository } from './git.ts';
import { fixture, freePort, json, sendNodeControl, waitFor, type RunningProcess } from './helpers.ts';

export interface NativeHandle {
  engineId: string;
  sessionId: string;
  nativeId: string;
  metadata?: Record<string, string>;
}
export interface Execution {
  projectId: string;
  runId: string;
  agentId: string;
  nodeId: string;
  sessionId: string;
  activityId: string;
}
export interface Dispatch {
  commandId: string;
  execution: Execution;
  config: { engineId: string; cwd: string; model?: string; options?: Record<string, unknown> };
  input: string;
  resume?: NativeHandle;
  workspace: { id: string };
}
export interface Result {
  execution: Execution;
  instanceId: string;
  commandId: string;
  seq: number;
  state: string;
  output?: string;
  handle?: NativeHandle;
  failure?: { code: string; message: string };
  stop?: StopEvidence;
}
export interface StopEvidence {
  mode: string;
  requested: boolean;
  activityStopped: boolean;
  root: string;
  workload: string;
  sessionUsable: boolean;
}
export interface Run {
  id: string;
  workId: string;
  threadId: string;
  registeredAgentId: string;
  dispatch: Dispatch;
  backgroundFrom: number;
  backgroundThrough: number;
  state: string;
  sent: boolean;
  instanceId?: string;
  lastSeq: number;
  inputAccepted: boolean;
  started: boolean;
  needsReconcile: boolean;
  nodeHeld: boolean;
  threadHeld: boolean;
  finalPostId?: string;
  publicationFailure?: { code: string; message: string };
  feedbackFor?: string;
  result?: Result;
  cleanup?: StopEvidence;
  failure?: { code: string; message: string };
}
export interface Session {
  id: string;
  threadId: string;
  registeredAgentId: string;
  handle?: NativeHandle;
  lastPostSequence?: number;
  mayExist?: boolean;
}
export interface Work {
  id: string;
  postId: string;
  threadId: string;
  sequence: number;
  participantId: string;
  participantName: string;
  sessionId: string;
  state: string;
  failure?: { code: string; message: string };
  pendingFeedbackFor?: string;
  stopId?: string;
  canStop?: boolean;
}
export interface WorkStop {
  id: string;
  workId: string;
  runId: string;
  threadId: string;
  request: { commandId: string; execution: Execution; instanceId?: string; reason: string };
  sent: boolean;
  state: string;
  receipt?: {
    commandId: string;
    execution: Execution;
    instanceId?: string;
    admission: string;
    stop?: StopEvidence;
    failure?: { code: string; message: string };
  };
  failure?: { code: string; message: string };
  createdAt: string;
}
export interface Post {
  id: string;
  sequence: number;
  author: { kind: string; id: string; name: string };
  body: string;
  work?: Work;
}
export interface Mention {
  kind: 'registered_agent' | 'participant';
  id: string;
}
export const registeredMention = ({ id }: { id: string }): Mention => ({ kind: 'registered_agent', id });
export const participantMention = ({ participantId }: Pick<Work, 'participantId'>): Mention => ({
  kind: 'participant',
  id: participantId,
});
export interface Detail {
  thread: { id: string; title: string; projectId: string };
  posts: Post[];
  participants: Array<{ id: string; name: string; sessionId: string; registeredAgentId: string }>;
  workspaces: Array<{
    id: string;
    threadId: string;
    nodeId: string;
    state: string;
    cwd?: string;
    baseRevision?: string;
  }>;
}
export interface InputSnapshot {
  project: { id: string; name: string; remoteRepository?: string };
  workingDirectory: string;
  thread: { id: string };
  participant: { id: string; sessionId: string; name: string };
  triggerPost: Post;
  posts: Post[];
  tools?: { post: { instructions: string } };
  mentionTargets?: Array<Mention & { name: string }>;
  publicationError?: { runId: string; code: string; message: string; instruction: string };
}
export interface AgentPostRequest {
  requestId: string;
  commandId: string;
  execution: Execution;
  instanceId: string;
  body: string;
}
export interface AgentPostResult {
  requestId: string;
  commandId: string;
  execution: Execution;
  instanceId: string;
  postId?: string;
  failure?: { code: string; message: string };
}
export interface AgentPostOperation {
  request: AgentPostRequest;
  result: AgentPostResult;
  createdAt: string;
}
export interface NodeAgentPost {
  request: AgentPostRequest;
  result?: AgentPostResult;
}
export interface NodeCommand {
  kind?: 'dispatch' | 'cancel';
  commandId: string;
  execution: Execution;
  fingerprint: string;
  receipt: { instanceId?: string; admission: string };
  handle?: NativeHandle;
  result?: Result;
  observedResult?: Result;
  workspace?: { cwd: string; id: string };
  started: boolean;
}
interface State {
  nodes: Array<{ id: string; ready: boolean }>;
}

export function readBodies<T>(
  filename: string,
  table: 'execution_run' | 'session' | 'command' | 'agent_post_operation' | 'agent_post' | 'work_stop',
): T[] {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    return database
      .prepare(`select body from ${table} order by rowid`)
      .all()
      .map((row) => {
        const body = row.body;
        assert.ok(typeof body === 'string' || body instanceof Uint8Array, '数据库记录必须是 JSON 文本或 UTF-8 字节');
        return JSON.parse(typeof body === 'string' ? body : Buffer.from(body).toString('utf8')) as T;
      });
  } finally {
    database.close();
  }
}

export function assertRunning(process: RunningProcess): void {
  if (process.failure()) throw process.failure();
  if (process.child.exitCode !== null || process.child.signalCode !== null) throw new Error(process.log());
}

export async function crash(process: RunningProcess): Promise<void> {
  assertRunning(process);
  assert.ok(process.child.kill('SIGKILL'), '应能强制结束本测试持有的进程');
  await waitFor(
    async () => (process.child.exitCode !== null || process.child.signalCode !== null ? true : undefined),
    () => `Process ${process.child.pid} did not crash: ${process.log()}`,
    10000,
  );
  await process.closed;
}

export async function executionFixture(t: TestContext, label: string, maxConcurrent = 1) {
  const env = fixture(t, label);
  const repository = path.join(env.directory, 'repository');
  const head = initializeRepository(repository);
  const port = await freePort();
  const controlDatabase = path.join(env.directory, 'control.db');
  const control = await env.startControl(port, controlDatabase);
  const { nodeId, name, token } = await json<FixtureNode>(control.base, '/api/nodes', { name: 'Execution fixture' });
  const project = await json<{ id: string }>(control.base, '/api/projects', {
    name: '执行验收项目',
    location: { nodeId, path: repository, useExistingRepository: true },
  });
  const nodeDatabase = path.join(env.directory, 'amadeusd.db');
  const runs = () => readBodies<Run>(controlDatabase, 'execution_run');
  const sessions = () => readBodies<Session>(controlDatabase, 'session');
  const commands = () => readBodies<NodeCommand>(nodeDatabase, 'command');
  const postOperations = () => readBodies<AgentPostOperation>(controlDatabase, 'agent_post_operation');
  const nodePosts = () => readBodies<NodeAgentPost>(nodeDatabase, 'agent_post');
  const stops = () => readBodies<WorkStop>(controlDatabase, 'work_stop');
  const startNode = async () => {
    const node = env.launch(env.binary('amadeusd'), ['-managed'], { controlPipe: true });
    await sendNodeControl(node, {
      type: 'start',
      node: {
        nodeId,
        name,
        token,
        url: `ws://127.0.0.1:${port}/ws/amadeusd`,
        database: nodeDatabase,
        maxConcurrent,
        roots: [env.directory],
        engine: 'fake',
        gitBin: gitExecutable(),
      },
    });
    await waitFor(
      async () => {
        assertRunning(node);
        const state = await json<State>(control.base, '/api/state');
        return state.nodes.some((item) => item.id === nodeId && item.ready) ? true : undefined;
      },
      () => 'Execution node did not register: ' + node.log(),
    );
    return node;
  };
  const registrations = new Map<string, { id: string; name: string }>();
  const agent = async (name: string, model?: string, engineId = 'fake') => {
    const registration = await json<{ id: string; name: string }>(control.base, '/api/agents', {
      name,
      engineId,
      nodeId,
      ...(model ? { model } : {}),
    });
    registrations.set(name, registration);
    return registration;
  };
  const invite = (name: string) => {
    const registration = registrations.get(name);
    assert.ok(registration, `missing fixture registration ${name}`);
    return registeredMention(registration);
  };
  const createThread = (title: string, body: string, mention?: Mention) =>
    json<Detail>(control.base, '/api/threads', { clientId: randomUUID(), title, projectId: project.id, body, mention });
  const post = (threadId: string, body: string, mention?: Mention) =>
    json<Post>(control.base, `/api/threads/${threadId}/posts`, { clientId: randomUUID(), body, mention });
  const detail = (threadId: string) => json<Detail>(control.base, `/api/threads/${threadId}`);
  const waitRun = (workId: string, predicate: (run: Run) => boolean, node: RunningProcess) =>
    waitFor(
      async () => {
        assertRunning(node);
        return runs().find((run) => run.workId === workId && predicate(run));
      },
      () => `Execution ${workId} did not reach expected state: ${JSON.stringify(runs())}\n${node.log()}`,
      20000,
    );
  return {
    ...env,
    repository,
    head,
    port,
    control,
    project,
    nodeId,
    controlDatabase,
    nodeDatabase,
    startNode,
    agent,
    invite,
    createThread,
    post,
    detail,
    runs,
    sessions,
    commands,
    postOperations,
    nodePosts,
    stops,
    waitRun,
  };
}

export function work(post: Post): Work {
  assert.ok(post.work, '实际提及必须关联工作');
  return post.work;
}

export function snapshot(run: Run): InputSnapshot {
  return JSON.parse(run.dispatch.input) as InputSnapshot;
}
