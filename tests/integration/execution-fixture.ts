import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { initializeRepository } from './git.ts';
import {
  configureRouterAgent,
  dshRegistrationFixture,
  fixture,
  freePort,
  json,
  waitFor,
  type RunningProcess,
} from './helpers.ts';

export interface NativeHandle {
  driverId: string;
  sessionId: string;
  nativeId: string;
  metadata?: Record<string, string>;
}
export interface Execution {
  projectId: string;
  runId: string;
  agentId: string;
  sessionId: string;
  activityId: string;
}
export interface Dispatch {
  commandId: string;
  execution: Execution;
  config: { driverId: string; cwd: string; role?: string; model?: string; options?: Record<string, unknown> };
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
  registeredAgentId?: string;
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
  capacityHeld: boolean;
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
  threadId?: string;
  registeredAgentId?: string;
  handle?: NativeHandle;
  lastPostSequence?: number;
  mayExist?: boolean;
}
export interface Work {
  id: string;
  postId: string;
  threadId: string;
  sequence: number;
  threadAgentId: string;
  threadAgentName: string;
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
  needsReply?: boolean;
  replyToPostId?: string;
  work?: Work;
}
export interface Mention {
  kind: 'registered_agent' | 'thread_agent' | 'router_agent';
  id: string;
}
export const registeredMention = ({ id }: { id: string }): Mention => ({ kind: 'registered_agent', id });
export const threadAgentMention = ({ threadAgentId }: Pick<Work, 'threadAgentId'>): Mention => ({
  kind: 'thread_agent',
  id: threadAgentId,
});
export interface Detail {
  thread: { id: string; title: string; projectId: string };
  posts: Post[];
  threadAgents: Array<{ id: string; name: string; sessionId: string; registeredAgentId: string }>;
  workspace?: {
    id: string;
    threadId: string;
    state: string;
    cwd?: string;
    baseRevision?: string;
  };
}
interface InputPost {
  id: string;
  author: string;
}
export interface InputSnapshot {
  project: { id: string; name: string };
  workingDirectory: string;
  thread: { id: string };
  threadAgent: { id: string; name: string };
  triggerPost: InputPost;
  posts: InputPost[];
  mentionTargets?: Array<{ kind: Mention['kind'] | 'user'; id: string; name: string }>;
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
  dispatch?: Dispatch;
  receipt: { instanceId?: string; admission: string };
  handle?: NativeHandle;
  result?: Result;
  observedResult?: Result;
  issues?: Array<{ phase: string; failure: { code: string; message: string }; stop?: StopEvidence }>;
  workspace?: { cwd: string; id: string };
  started: boolean;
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

export async function executionFixture(
  t: TestContext,
  label: string,
  {
    maxConcurrent = 1,
    routerModel,
    registerDsh = false,
  }: { maxConcurrent?: number; routerModel?: string; registerDsh?: boolean } = {},
) {
  const env = fixture(t, label);
  const repository = path.join(env.directory, 'repository');
  const head = initializeRepository(repository);
  const port = await freePort();
  const database = path.join(env.directory, 'projects.db');
  const startApp = (dsh?: ReturnType<typeof dshRegistrationFixture>) =>
    env.startApp(port, database, { maxConcurrent, ...(dsh ? { drivers: { dsh } } : {}) });
  const app = await startApp(registerDsh ? dshRegistrationFixture(env.directory) : undefined);
  const { base } = app;
  const allRuns = () => readBodies<Run>(database, 'execution_run');
  const runs = () => allRuns().filter((run) => run.dispatch.config.role !== 'router');
  const sessions = () => readBodies<Session>(database, 'session').filter((session) => session.threadId);
  const postOperations = () => readBodies<AgentPostOperation>(database, 'agent_post_operation');
  const nodePosts = () => readBodies<NodeAgentPost>(database, 'agent_post');
  const stops = () => readBodies<WorkStop>(database, 'work_stop');
  const registrations = new Map<string, { id: string; name: string }>();
  const agent = async (name: string, model?: string, driverId = 'fake') => {
    const registration = await json<{ id: string; name: string }>(base, '/api/agents', {
      name,
      driverId,
      ...(model ? { model } : {}),
    });
    registrations.set(name, registration);
    return registration;
  };
  const routerAgent = await configureRouterAgent(
    base,
    routerModel ? { driverId: 'fake', model: routerModel } : undefined,
  );
  const commands = () =>
    readBodies<NodeCommand>(database, 'command').filter((command) => command.execution.agentId !== routerAgent.id);
  const project = await json<{ id: string }>(base, '/api/projects', {
    name: '执行验收项目',
    path: repository,
  });
  const invite = (name: string) => {
    const registration = registrations.get(name);
    assert.ok(registration, `missing fixture registration ${name}`);
    return registeredMention(registration);
  };
  const createThread = (title: string, body: string, mention?: Mention) =>
    json<Detail>(base, '/api/threads', { clientId: randomUUID(), title, projectId: project.id, body, mention });
  const post = (threadId: string, body: string, mention?: Mention) =>
    json<Post>(base, `/api/threads/${threadId}/posts`, { clientId: randomUUID(), body, mention });
  const detail = (threadId: string) => json<Detail>(base, `/api/threads/${threadId}`);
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
    app,
    project,
    routerAgent,
    database,
    startApp,
    agent,
    invite,
    createThread,
    post,
    detail,
    allRuns,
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
  const input = run.dispatch.input;
  const context = input.match(/<execution_context>\n(.+)\n<\/execution_context>/)?.[1];
  const trigger = input.match(/<trigger_post id="([^"]+)" author="([^"]+)"/);
  assert.ok(context && trigger, 'Worker prompt must include execution context and a trigger Post');
  return {
    ...(JSON.parse(context) as Omit<InputSnapshot, 'triggerPost' | 'posts'>),
    triggerPost: { id: trigger[1]!, author: trigger[2]! },
    posts: Array.from(input.matchAll(/<post id="([^"]+)" author="([^"]+)"/g), ([, id, author]) => ({
      id: id!,
      author: author!,
    })),
  };
}
