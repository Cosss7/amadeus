import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { registeredMention } from './execution-fixture.ts';
import { git, initializeRepository } from './git.ts';
import {
  configureRouterAgent,
  dshRegistrationFixture,
  fixture,
  freePort,
  json,
  stop,
  waitFor,
  type RunningProcess,
} from './helpers.ts';

interface Workspace {
  id: string;
  threadId: string;
  projectId: string;
  repository: string;
  commandId: string;
  state: 'queued' | 'preparing' | 'ready' | 'failed';
  cwd?: string;
  baseRevision?: string;
  failure?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}
interface Detail {
  thread: { id: string; title: string; projectId: string };
  posts: Array<{ id: string; body: string; author: { kind: string }; work?: { id: string; state: string } }>;
  threadAgents: Array<{ id: string; sessionId: string }>;
  workspace?: Workspace;
}
type PreparedDetail = Detail & { workspace: Workspace };
function assertRunning(process: RunningProcess): void {
  if (process.failure()) throw process.failure();
  if (process.child.exitCode !== null || process.child.signalCode !== null) throw new Error(process.log());
}

async function environment(t: TestContext, name: string, initialize = true) {
  const env = fixture(t, name);
  const repository = path.join(env.directory, 'repository');
  mkdirSync(repository);
  if (!initialize) git(repository, 'init', '-q', '--template=');
  const head = initialize ? initializeRepository(repository) : undefined;
  const port = await freePort();
  const database = path.join(env.directory, 'projects.db');
  const startApp = () => env.startApp(port, database, { maxConcurrent: 2 });
  const initial = await env.startApp(port, database, {
    maxConcurrent: 2,
    drivers: { dsh: dshRegistrationFixture(env.directory) },
  });
  const dsh = await json<{ id: string }>(initial.base, '/api/agents', { name: 'dsh', driverId: 'dsh' });
  await configureRouterAgent(initial.base, { driverId: 'dsh' });
  await stop(initial);
  const app = await startApp();
  const project = await json<{ id: string }>(app.base, '/api/projects', {
    name: '隔离工作区项目',
    path: repository,
  });
  return {
    ...env,
    repository,
    head,
    port,
    app,
    project,
    database,
    startApp,
    mention: registeredMention(dsh),
  };
}

async function settled(
  base: string,
  threadId: string,
  expected: 'ready' | 'failed',
  node: RunningProcess,
): Promise<PreparedDetail> {
  return waitFor(
    async () => {
      assertRunning(node);
      const detail = await json<Detail>(base, `/api/threads/${threadId}`);
      const workspace = detail.workspace;
      if (expected === 'ready' && workspace?.state === 'failed') throw new Error(JSON.stringify(workspace.failure));
      return workspace?.state === expected ? { ...detail, workspace } : undefined;
    },
    () => `workspace ${threadId} did not become ${expected}: ${node.log()}`,
  );
}

function assertPrepared(detail: PreparedDetail, repository: string, head: string): string {
  assert.equal(detail.workspace.state, 'ready');
  assert.equal(detail.workspace.threadId, detail.thread.id);
  assert.equal(detail.workspace.projectId, detail.thread.projectId);
  assert.equal(detail.workspace.repository, repository);
  assert.equal(detail.workspace.baseRevision, head);
  assert.ok(detail.workspace.cwd);
  assert.ok(path.relative(repository, detail.workspace.cwd).startsWith('.amadeus' + path.sep + 'worktrees' + path.sep));
  assert.equal(git(detail.workspace.cwd, 'rev-parse', 'HEAD'), head);
  return detail.workspace.cwd;
}

function driverCommandCount(filename: string): number {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    return Number(database.prepare('select count(*) as count from command').get()!.count);
  } finally {
    database.close();
  }
}

function worktreeCount(repository: string): number {
  return git(repository, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

test('普通 Thread 延迟准备，首帖或回复首次邀请各准备一个 worktree', async (t) => {
  const env = await environment(t, 'workspace-automatic');
  writeFileSync(path.join(env.repository, 'tracked.txt'), 'uncommitted repository change\n');
  const node = env.app;
  const input = {
    clientId: randomUUID(),
    title: '普通交流后再准备工作区',
    projectId: env.project.id,
    body: '先记录普通背景。',
  };
  const ordinary = await json<Detail>(env.app.base, '/api/threads', input);
  const ordinaryPosts = `/api/threads/${ordinary.thread.id}/posts`;
  const reply = await json<Detail['posts'][number]>(env.app.base, ordinaryPosts, {
    clientId: randomUUID(),
    body: '补充普通背景。',
  });
  const beforeInvitation = await json<Detail>(env.app.base, `/api/threads/${ordinary.thread.id}`);
  assert.equal(ordinary.workspace, undefined);
  assert.equal(beforeInvitation.workspace, undefined);
  assert.equal(beforeInvitation.threadAgents.length, 0);
  assert.deepEqual(beforeInvitation.posts, [...ordinary.posts, reply]);
  assert.equal(worktreeCount(env.repository), 1);
  const invitation = { clientId: randomUUID(), body: '现在开始工作。', mention: env.mention };
  const firstWork = await json<Detail['posts'][number]>(env.app.base, ordinaryPosts, invitation);
  assert.equal(firstWork.work?.state, 'queued');
  const prepared = await settled(env.app.base, ordinary.thread.id, 'ready', node);
  const cwd = assertPrepared(prepared, env.repository, env.head!);
  assert.equal(readFileSync(path.join(cwd, 'tracked.txt'), 'utf8'), 'committed baseline\n');
  assert.equal(prepared.threadAgents.length, 1);
  assert.equal(prepared.posts[0]?.work, undefined);
  assert.equal((await json<Detail['posts'][number]>(env.app.base, ordinaryPosts, invitation)).id, firstWork.id);
  const mentioned = await json<Detail>(env.app.base, '/api/threads', {
    clientId: randomUUID(),
    title: '先邀请再等待执行',
    projectId: env.project.id,
    body: '保留这项待执行工作。',
    mention: env.mention,
  });
  const invited = await settled(env.app.base, mentioned.thread.id, 'ready', node);
  assert.notEqual(assertPrepared(invited, env.repository, env.head!), cwd);
  assert.equal(invited.posts.length, 1);
  assert.equal(invited.posts[0]?.work?.state, 'queued');
  assert.equal(invited.posts[0]?.author.kind, 'user');
  assert.equal(invited.threadAgents.length, 1);
  const repeated = await json<Detail>(env.app.base, '/api/threads', input);
  assert.equal(repeated.thread.id, prepared.thread.id);
  assert.equal(repeated.workspace?.commandId, prepared.workspace.commandId);
  assert.equal(repeated.workspace?.cwd, cwd);
  assert.deepEqual(repeated.posts, [...ordinary.posts, reply, firstWork]);
  assert.equal(worktreeCount(env.repository), 3, '仅主仓库与两条 Thread 的 worktree');
  assert.equal(driverCommandCount(env.database), 0, '工作区准备不能提交驱动命令');
});

test('准备失败保留 Post 与排队工作，修复仓库后重试及旧命令重放复用同一工作区', async (t) => {
  const env = await environment(t, 'workspace-retry', false);
  const node = env.app;
  const created = await json<Detail>(env.app.base, '/api/threads', {
    clientId: randomUUID(),
    title: '仓库尚未就绪',
    projectId: env.project.id,
    body: '环境修复后处理。',
    mention: env.mention,
  });
  const failed = await settled(env.app.base, created.thread.id, 'failed', node);
  assert.ok(failed.workspace.failure?.code);
  assert.ok(failed.workspace.failure?.message);
  assert.deepEqual(failed.posts, created.posts);
  assert.deepEqual(failed.threadAgents, created.threadAgents);
  assert.equal(failed.posts[0]?.work?.state, 'queued');
  const head = initializeRepository(env.repository);
  const endpoint = `/api/threads/${created.thread.id}/workspace/retry`;
  const request = { commandId: failed.workspace.commandId };
  const [retried, duplicate] = await Promise.all([
    json<Workspace>(env.app.base, endpoint, request),
    json<Workspace>(env.app.base, endpoint, request),
  ]);
  assert.notEqual(retried.commandId, failed.workspace.commandId);
  assert.equal(duplicate.commandId, retried.commandId);
  assert.equal(retried.id, failed.workspace.id);
  const prepared = await settled(env.app.base, created.thread.id, 'ready', node);
  const cwd = assertPrepared(prepared, env.repository, head);
  const replay = await json<Workspace>(env.app.base, endpoint, request);
  assert.equal(replay.commandId, retried.commandId);
  assert.equal(replay.cwd, cwd);
  assert.deepEqual(prepared.posts, created.posts);
  assert.deepEqual(prepared.threadAgents, created.threadAgents);
  assert.equal(worktreeCount(env.repository), 2);
  assert.equal(driverCommandCount(env.database), 0);
});

test('应用重启后保留 Thread 工作区基线和未提交改动', async (t) => {
  const env = await environment(t, 'workspace-restart');
  const input = {
    clientId: randomUUID(),
    title: '离线准备后持续复用',
    projectId: env.project.id,
    body: '等环境上线后处理。',
    mention: env.mention,
  };
  const queued = await json<Detail>(env.app.base, '/api/threads', input);
  const pending = queued.workspace;
  assert.equal(pending?.state, 'queued');
  assert.ok(pending);
  assert.equal(queued.posts[0]?.work?.state, 'queued');
  const node = env.app;
  const prepared = await settled(env.app.base, queued.thread.id, 'ready', node);
  const cwd = assertPrepared(prepared, env.repository, env.head!);
  assert.equal(prepared.workspace.commandId, pending.commandId);
  writeFileSync(path.join(cwd, 'uncommitted.txt'), 'preserve worktree edits\n');
  writeFileSync(path.join(env.repository, 'tracked.txt'), 'next repository revision\n');
  git(env.repository, 'add', 'tracked.txt');
  git(
    env.repository,
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Advance repository to verify the existing Thread baseline stays fixed',
  );
  assert.notEqual(git(env.repository, 'rev-parse', 'HEAD'), env.head);
  await stop(env.app);
  const restarted = await env.startApp();
  const restored = await settled(restarted.base, queued.thread.id, 'ready', restarted);
  assert.equal(assertPrepared(restored, env.repository, env.head!), cwd);
  assert.equal(restored.workspace.commandId, prepared.workspace.commandId);
  assert.equal(readFileSync(path.join(cwd, 'uncommitted.txt'), 'utf8'), 'preserve worktree edits\n');
  assert.deepEqual(restored.posts, queued.posts);
  assert.deepEqual(restored.threadAgents, queued.threadAgents);
  const repeated = await json<Detail>(restarted.base, '/api/threads', input);
  assert.equal(repeated.workspace?.cwd, cwd);
  assert.equal(repeated.workspace?.commandId, prepared.workspace.commandId);
  assert.equal(worktreeCount(env.repository), 2);
  assert.equal(driverCommandCount(env.database), 0);
});
