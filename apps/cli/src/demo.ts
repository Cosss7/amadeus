import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openSession, provisionAccount, registerNode, withFixtureControl } from '../../../scripts/session-fixture.ts';
import { stopInstance } from './instance-control.ts';
import { runtimeExecutables } from './runtime.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
mkdirSync(path.join(root, '.build'), { recursive: true });
const directory = mkdtempSync(path.join(root, '.build', 'demo-'));
const repository = path.join(directory, 'repository');
mkdirSync(repository);
function git(cwd: string, ...args: string[]): string {
  let executable = process.env.AMADEUS_GIT_BIN;
  if (executable && !path.isAbsolute(executable))
    throw new Error('AMADEUS_GIT_BIN must be an absolute executable path');
  if (!executable && process.platform === 'win32') {
    const candidate = path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd', 'git.exe');
    if (existsSync(candidate)) executable = candidate;
  }
  return execFileSync(executable || 'git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}
git(repository, 'init', '-q', '--template=');
git(repository, 'config', 'core.autocrlf', 'false');
const hooks = path.join(repository, '.git', 'disabled-hooks');
mkdirSync(hooks, { recursive: true });
git(repository, 'config', 'core.hooksPath', hooks);
writeFileSync(path.join(repository, 'README.md'), '# Amadeus workspace demo\n');
writeFileSync(path.join(repository, '.gitignore'), '.amadeus/\n');
git(repository, 'add', '-f', 'README.md', '.gitignore');
git(
  repository,
  '-c',
  'user.name=Amadeus Demo',
  '-c',
  'user.email=demo@example.invalid',
  '-c',
  'commit.gpgsign=false',
  'commit',
  '-qm',
  'Create isolated Git baseline for the Amadeus demo',
);
const baseRevision = git(repository, 'rev-parse', 'HEAD');
const configPath = path.join(directory, 'config.yaml');
const db = process.env.AMADEUS_CONTROL_DB || path.join(directory, 'control-plane.db');
const port = process.env.AMADEUS_PORT || '7801';
const base = `http://127.0.0.1:${port}`;
const extension = process.platform === 'win32' ? '.exe' : '';
const [controlBinary] = runtimeExecutables(root, [path.join(root, '.build', 'control-plane' + extension)]);
const account = provisionAccount(controlBinary!, root, db, 'demo-' + randomUUID(), '演示用户');
const node = await withFixtureControl(controlBinary!, root, db, async (temporaryBase) => {
  const { cookie } = await openSession(temporaryBase, account);
  return registerNode(temporaryBase, cookie, '演示执行节点');
});
writeFileSync(configPath, JSON.stringify({ node }), { mode: 0o600 });
let cookie: string;
let log = '';
let failure: Error | undefined;
const child = spawn(
  process.execPath,
  [
    path.join(root, 'apps/cli/src/main.ts'),
    'up',
    '--addr',
    `127.0.0.1:${port}`,
    '--db',
    db,
    '--config',
    configPath,
    '--node-db',
    path.join(directory, 'amadeusd.db'),
    '--work-dir',
    repository,
    '--engine',
    'fake',
  ],
  { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
);
child.on('error', (error) => {
  failure = error;
});
child.stdout.on('data', (data: Buffer) => {
  log += data.toString();
});
child.stderr.on('data', (data: Buffer) => {
  log += data.toString();
});
async function request(endpoint: string, body?: unknown): Promise<any> {
  const headers = new Headers({ cookie });
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(base + endpoint, {
    headers,
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${endpoint}: ${response.status} ${await response.text()}`);
  return await response.json();
}
async function wait<T>(probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (failure) throw failure;
    if (child.exitCode !== null) throw new Error(log);
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Demo timeout\n' + log);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
try {
  await wait(async () => {
    try {
      const health = await fetch(base + '/health', { signal: AbortSignal.timeout(700) });
      await health.body?.cancel();
      return health.ok || undefined;
    } catch {
      return undefined;
    }
  });
  ({ cookie } = await openSession(base, account));
  await wait(async () => {
    try {
      return (await request('/api/state')).nodes.some((item: any) => item.id === node.nodeId && item.ready)
        ? true
        : undefined;
    } catch {
      return undefined;
    }
  });
  const registerAgent = (config: Record<string, unknown>) => request('/api/agents', { ...config, nodeId: node.nodeId });
  const dsh = await registerAgent({
    name: 'dsh',
    engineId: 'dsh',
    model: 'deepseek-flash',
    options: { reasoningEffort: 'off', maxTokens: 4096 },
  });
  const helper = await registerAgent({
    name: 'helper',
    engineId: 'dsh',
    model: 'deepseek-flash',
    options: { reasoningEffort: 'off', maxTokens: 8192 },
  });
  const fake = await registerAgent({ name: 'fake', engineId: 'fake' });
  const collaborator = await registerAgent({
    name: 'collaborator',
    engineId: 'fake',
    model: 'test/handoff/reviewer',
  });
  await registerAgent({ name: 'reviewer', engineId: 'fake', model: 'test/handoff-author' });
  const editor = await registerAgent({ name: 'editor', engineId: 'fake', model: 'test/demo/correct-twice' });
  const poster = await registerAgent({
    name: 'poster',
    engineId: 'fake',
    model: 'test/demo/post-collaboration/post-helper',
  });
  await registerAgent({ name: 'post-helper', engineId: 'fake' });
  const waiter = await registerAgent({ name: 'waiter', engineId: 'fake', model: 'test/wait' });
  const registeredBeforeInvitations = await request('/api/agents');
  const project = await request('/api/projects', {
    name: 'Amadeus 演示项目',
    location: { nodeId: node.nodeId, path: repository, useExistingRepository: true },
  });
  await wait(async () => {
    const locations = await request(`/api/projects/${project.id}/locations`);
    const location = locations.find((item: any) => item.nodeId === node.nodeId);
    if (location?.state === 'failed') throw new Error(location.failure.message);
    return location?.state === 'ready' ? true : undefined;
  });
  const created = await request('/api/threads', {
    clientId: randomUUID(),
    title: '记录项目协作背景',
    projectId: project.id,
    body: '先记录这一轮工作背景。\n\n- 明确要解决的问题\n- 持续补充交流',
  });
  await request(`/api/threads/${created.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '补充：下次打开这条 Thread 时，可以沿用这些背景继续交流。',
  });
  const invite = (id: string) => ({ kind: 'registered_agent', id }) as const;
  const resume = (id: string) => ({ kind: 'participant', id }) as const;
  const post = (body: string, mention: ReturnType<typeof invite> | ReturnType<typeof resume>) =>
    request(`/api/threads/${created.thread.id}/posts`, { clientId: randomUUID(), body, mention });
  const invited = await post('分析这条 Thread 中记录的项目背景。', invite(dsh.id));
  await post('分析这条 Thread 中记录的项目背景。', invite(dsh.id));
  await post('根据补充信息继续分析。', resume(invited.work.participantId));
  await post('从另一个角度检查这些背景。', invite(helper.id));
  const { thread, workspace } = await wait(async () => {
    const detail = await request(`/api/threads/${created.thread.id}`);
    const workspace = detail.workspaces.find((item: any) => item.nodeId === node.nodeId);
    if (workspace?.state === 'failed') throw new Error(workspace.failure.message);
    return workspace?.state === 'ready' ? { thread: detail, workspace } : undefined;
  });
  const executionCreated = await request('/api/threads', {
    clientId: randomUUID(),
    title: '同一注册 Agent 的独立会话与接续',
    projectId: project.id,
    body: '读取这条 Thread 的背景并给出普通回复。',
    mention: invite(fake.id),
  });
  const executionInitial = await wait(async () => {
    const detail = await request(`/api/threads/${executionCreated.thread.id}`);
    const work = detail.posts[0].work;
    if (work.state === 'failed') throw new Error(work.failure?.message || 'Fake execution failed');
    return work.state === 'completed' ? detail : undefined;
  });
  const executionEvidence = await wait(async () => {
    const database = new DatabaseSync(db, { readOnly: true });
    try {
      const row = database
        .prepare('select body from execution_run where work_id=? order by rowid desc limit 1')
        .get(executionInitial.posts[0].work.id);
      if (!row) return undefined;
      const run = JSON.parse(String(row.body));
      return run.result && !run.nodeHeld
        ? {
            runId: run.id,
            commandId: run.dispatch.commandId,
            registeredAgentId: run.registeredAgentId,
            input: run.dispatch.input,
            output: run.result.output,
            handle: run.result.handle,
            threadHeld: run.threadHeld,
            nodeHeld: run.nodeHeld,
            finalPostId: run.finalPostId,
          }
        : undefined;
    } finally {
      database.close();
    }
  });
  const waitPublished = (threadId: string, replyCount: number) =>
    wait(async () => {
      const detail = await request(`/api/threads/${threadId}`);
      const works = detail.posts.flatMap((post: any) => (post.work ? [post.work] : []));
      const failure = works.find((work: any) => work.state === 'failed');
      if (failure) throw new Error(failure.failure?.message || 'Demo work failed');
      return detail.posts.filter((post: any) => post.author.kind === 'agent').length === replyCount &&
        works.every((work: any) => work.state === 'completed')
        ? detail
        : undefined;
    });
  await request(`/api/threads/${executionCreated.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '检查这条 Thread 的背景。',
    mention: invite(fake.id),
  });
  await request(`/api/threads/${executionCreated.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '在原会话继续处理补充信息。',
    mention: resume(executionInitial.posts[0].work.participantId),
  });
  const executionThread = await waitPublished(executionCreated.thread.id, 3);
  const collaborationCreated = await request('/api/threads', {
    clientId: randomUUID(),
    title: '多个参与者交接并接续原会话',
    projectId: project.id,
    body: '先处理，再交给另一位参与者检查。',
    mention: invite(collaborator.id),
  });
  const collaborationInitial = await waitPublished(collaborationCreated.thread.id, 3);
  const continuing = collaborationInitial.participants.find(
    (participant: any) => participant.registeredAgentId === collaborator.id,
  );
  await request(`/api/threads/${collaborationCreated.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '请在原会话补充最后的说明。',
    mention: resume(continuing.id),
  });
  const collaborationThread = await waitPublished(collaborationCreated.thread.id, 4);
  const correctionCreated = await request('/api/threads', {
    clientId: randomUUID(),
    title: '最终回复发布失败后原会话修正',
    projectId: project.id,
    body: '在原会话修正两次非法提及后回复。',
    mention: invite(editor.id),
  });
  const correctionThread = await waitPublished(correctionCreated.thread.id, 1);
  const activeCreated = await request('/api/threads', {
    clientId: randomUUID(),
    title: '工作中主动发帖、修正和提问',
    projectId: project.id,
    body: '通过发帖工具报告进展并提出问题，结束本轮后等待回答。',
    mention: invite(poster.id),
  });
  const asked = await waitPublished(activeCreated.thread.id, 7);
  const questioner = asked.participants.find((participant: any) => participant.registeredAgentId === poster.id);
  await request(`/api/threads/${activeCreated.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '我的回答是采用方案一，请在原会话继续。',
    mention: resume(questioner.id),
  });
  const activeThread = await waitPublished(activeCreated.thread.id, 8);
  const interruptionCreated = await request('/api/threads', {
    clientId: randomUUID(),
    title: '取消排队项并停止当前工作',
    projectId: project.id,
    body: '保持本轮工作，等待用户停止。',
    mention: invite(waiter.id),
  });
  await wait(async () => {
    const detail = await request(`/api/threads/${interruptionCreated.thread.id}`);
    return detail.posts[0].work.state === 'running' ? true : undefined;
  });
  const cancelQueued = await request(`/api/threads/${interruptionCreated.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '这一项将单独取消。',
    mention: invite(fake.id),
  });
  const retainedQueued = await request(`/api/threads/${interruptionCreated.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '原活动确认停止后，保留并继续这一项。',
    mention: invite(fake.id),
  });
  await request(`/api/threads/${interruptionCreated.thread.id}/works/${cancelQueued.work.id}/cancel`, {});
  await request(`/api/threads/${interruptionCreated.thread.id}/works/${interruptionCreated.posts[0].work.id}/stop`, {});
  const interruptionThread = await wait(async () => {
    const detail = await request(`/api/threads/${interruptionCreated.thread.id}`);
    return detail.posts[0].work.state === 'cancelled' &&
      detail.posts[0].work.stopId &&
      detail.posts.find((post: any) => post.id === cancelQueued.id).work.state === 'cancelled' &&
      detail.posts.find((post: any) => post.id === retainedQueued.id).work.state === 'completed'
      ? detail
      : undefined;
  });
  const interruptionStops = (() => {
    const database = new DatabaseSync(db, { readOnly: true });
    try {
      return database
        .prepare(
          'select work_stop.body from work_stop join execution_run on execution_run.id=work_stop.run_id where execution_run.thread_id=? order by work_stop.rowid',
        )
        .all(interruptionThread.thread.id)
        .map((row) => JSON.parse(String(row.body)));
    } finally {
      database.close();
    }
  })();
  const postOperations = (() => {
    const database = new DatabaseSync(db, { readOnly: true });
    try {
      return database
        .prepare(
          'select body from agent_post_operation where run_id in (select id from execution_run where thread_id=?) order by rowid',
        )
        .all(activeThread.thread.id)
        .map((row) => JSON.parse(String(row.body)));
    } finally {
      database.close();
    }
  })();
  const publicationRuns = (threadId: string) => {
    const database = new DatabaseSync(db, { readOnly: true });
    try {
      return database
        .prepare('select body from execution_run where thread_id=? order by rowid')
        .all(threadId)
        .map((row) => {
          const run = JSON.parse(String(row.body));
          return {
            runId: run.id,
            workId: run.workId,
            registeredAgentId: run.registeredAgentId,
            participantId: run.dispatch.execution.agentId,
            sessionId: run.dispatch.execution.sessionId,
            commandId: run.dispatch.commandId,
            nativeId: run.result?.handle?.nativeId,
            resumeNativeId: run.dispatch.resume?.nativeId,
            config: run.dispatch.config,
            workspaceId: run.dispatch.workspace.id,
            workingDirectory: JSON.parse(run.dispatch.input).workingDirectory,
            feedbackFor: run.feedbackFor,
            finalPostId: run.finalPostId,
            publicationFailure: run.publicationFailure,
          };
        });
    } finally {
      database.close();
    }
  };
  const state = await request('/api/state');
  console.log(
    JSON.stringify({
      projects: state.projects,
      agents: await request('/api/agents'),
      registeredBeforeInvitations,
      nodes: state.nodes,
      threads: await request('/api/threads'),
      thread,
      queue: thread.posts.flatMap((post: any) => (post.work ? [post.work] : [])),
      executionThread,
      executionEvidence,
      collaborationThread,
      correctionThread,
      activeThread,
      interruptionThread,
      interruptionStops,
      postOperations,
      publicationEvidence: {
        execution: publicationRuns(executionThread.thread.id),
        collaboration: publicationRuns(collaborationThread.thread.id),
        corrections: publicationRuns(correctionThread.thread.id),
        active: publicationRuns(activeThread.thread.id),
        interrupted: publicationRuns(interruptionThread.thread.id),
      },
      workspaceEvidence: {
        repository,
        baseRevision,
        worktreeRevision: git(workspace.cwd, 'rev-parse', 'HEAD'),
        content: readFileSync(path.join(workspace.cwd, 'README.md'), 'utf8'),
      },
    }),
  );
  console.log(
    'Thread 工作区已准备；同一 fake 注册的两次邀请独立执行并接续原会话；fake 已完成回复发布、多参与者交接、原会话接续和两次校验修正，以及工作中主动发帖与提问接续、单项取消与当前工作停止；控制面数据库：' +
      db,
  );
} catch (error) {
  console.error(String(error) + '\n' + log);
  process.exitCode = 1;
} finally {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit');
    try {
      await stopInstance(root, base);
    } catch (error) {
      console.error(String(error));
      process.exitCode = 1;
      child.kill();
    }
    const timeout = setTimeout(() => {
      child.kill();
    }, 10_000);
    await closed;
    clearTimeout(timeout);
  }
}
