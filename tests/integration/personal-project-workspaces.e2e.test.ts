import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openSession, provisionAccount, registerNode } from '../../scripts/session-fixture.ts';
import {
  assertRunning,
  participantMention,
  readBodies,
  registeredMention,
  snapshot,
  work,
  type Mention,
  type NodeCommand,
  type Post,
  type Run,
} from './execution-fixture.ts';
import { git, gitExecutable, initializeRepository } from './git.ts';
import { fixture, freePort, ROOT, sendNodeControl, stop, waitFor } from './helpers.ts';

interface Project {
  id: string;
  name: string;
  remoteRepository?: string;
}

interface Location {
  nodeId: string;
  path?: string;
  resolvedPath?: string;
  commandId: string;
  state: 'queued' | 'preparing' | 'ready' | 'failed';
  failure?: { code: string; message: string };
}

interface Workspace {
  nodeId: string;
  state: string;
  commandId: string;
}

interface Thread {
  thread: { id: string };
  posts: Post[];
  workspaces: Workspace[];
}

function client(base: string, cookie: string) {
  const request = (endpoint: string, body?: object, method = 'POST') =>
    fetch(base + endpoint, {
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { method, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
  return {
    async json<T>(endpoint: string, body?: object, method?: string): Promise<T> {
      const response = await request(endpoint, body, method);
      const payload = await response.text();
      assert.ok(response.ok, `${endpoint}: ${response.status} ${payload}`);
      return JSON.parse(payload) as T;
    },
    async deny(endpoint: string, expectedStatus: number, body: object, method?: string) {
      const response = await request(endpoint, body, method);
      assert.equal(response.status, expectedStatus, `${endpoint}: ${await response.text()}`);
    },
  };
}

async function environment(t: TestContext, label: string) {
  const env = fixture(t, label);
  const port = await freePort();
  const database = path.join(env.directory, 'control.db');
  const control = await env.startAnonymousControl(port, database);
  const account = async (login: string, displayName: string) => {
    const identity = provisionAccount(env.binary('control-plane'), ROOT, database, login, displayName);
    const { cookie } = await openSession(control.base, identity);
    const api = client(control.base, cookie);
    const node = async (name: string) => {
      const credentials = await registerNode(control.base, cookie, name);
      const root = path.join(env.directory, credentials.nodeId);
      mkdirSync(root);
      const journal = path.join(env.directory, credentials.nodeId + '.db');
      const start = async () => {
        const process = env.launch(env.binary('amadeusd'), ['-managed'], { controlPipe: true });
        await sendNodeControl(process, {
          type: 'start',
          node: {
            ...credentials,
            url: `ws://127.0.0.1:${port}/ws/amadeusd`,
            database: journal,
            maxConcurrent: 2,
            roots: [root],
            engine: 'fake',
            gitBin: gitExecutable(),
          },
        });
        await waitFor(
          async () => {
            assertRunning(process);
            const view = await api.json<{ ready: boolean }>(`/api/nodes/${credentials.nodeId}`);
            return view.ready || undefined;
          },
          () => `${name} did not connect: ${process.log()}`,
        );
        return process;
      };
      return { id: credentials.nodeId, root, start, commands: () => readBodies<NodeCommand>(journal, 'command') };
    };
    return { ...api, login, node };
  };
  return {
    directory: env.directory,
    database,
    account,
    runs: () => readBodies<Run>(database, 'execution_run'),
    async removeMember(project: Project, login: string) {
      const command = env.launch(process.execPath, [
        'apps/cli/src/main.ts',
        'project',
        'member',
        'remove',
        '--project-id',
        project.id,
        '--login',
        login,
        '--db',
        database,
      ]);
      await command.closed;
      assert.equal(command.failure(), undefined);
      assert.equal(command.child.exitCode, 0, command.log());
    },
  };
}

type Client = ReturnType<typeof client>;

const locations = (project: Project) => `/api/projects/${project.id}/locations`;
const location = (project: Project, nodeId: string) => `${locations(project)}/${nodeId}`;
const detail = (api: Client, id: string) => api.json<Thread>(`/api/threads/${id}`);
const createProject = (api: Client, input: object) => api.json<Project>('/api/projects', input);
const createThread = (api: Client, project: Project, body: string, mention?: Mention) =>
  api.json<Thread>('/api/threads', { clientId: randomUUID(), projectId: project.id, title: body, body, mention });
const reply = (api: Client, id: string, body: string, mention?: Mention) =>
  api.json<Post>(`/api/threads/${id}/posts`, { clientId: randomUUID(), body, mention });
const agent = (api: Client, name: string, nodeId: string) =>
  api.json<{ id: string; nodeId: string; name: string }>('/api/agents', { name, nodeId, engineId: 'fake' });

async function settledLocation(api: Client, project: Project, nodeId: string, expected: 'ready' | 'failed') {
  return waitFor(async () => {
    const entry = (await api.json<Location[]>(locations(project))).find((item) => item.nodeId === nodeId);
    assert.ok(entry, `expected a directory for node ${nodeId}`);
    if (expected === 'ready') assert.notEqual(entry.state, 'failed', JSON.stringify(entry.failure));
    return entry.state === expected ? entry : undefined;
  }, `project ${project.name} directory did not reach ${expected}`);
}

async function completed(api: Client, id: string, workId: string): Promise<Post> {
  return waitFor(async () => {
    const current = await detail(api, id);
    const source = current.posts.find((post) => post.work?.id === workId)?.work;
    assert.ok(source);
    assert.notEqual(source.state, 'failed', JSON.stringify(source.failure));
    return source.state === 'completed'
      ? current.posts.find((post) => post.author.id === source.participantId)
      : undefined;
  }, `Work ${workId} completion and publication`);
}

function assertBelow(parent: string, child: string) {
  const relative = path.relative(parent, child);
  assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

test('创建项目时等待节点克隆，项目成员准备各自仓库并读取两侧的执行回复', async (t) => {
  const env = await environment(t, 'personal-git-project');
  const alice = await env.account('alice', 'Alice');
  const bob = await env.account('bob', 'Bob');
  const source = path.join(env.directory, 'Git 源仓库');
  const head = initializeRepository(source);
  const remoteRepository = pathToFileURL(source).href;
  const aliceNode = await alice.node('Alice 的节点');
  const bobNode = await bob.node('Bob 的节点');
  const explicit = path.join(aliceNode.root, 'Alice 的指定目录');
  const project = await createProject(alice, {
    name: '共享项目',
    remoteRepository,
    location: { nodeId: aliceNode.id, path: explicit },
  });
  assert.equal(project.remoteRepository, remoteRepository);
  assert.ok(!Object.hasOwn(project, 'location'), '共享项目元数据不包含节点上的目录设置');
  await alice.json(`/api/projects/${project.id}/members`, { login: bob.login });
  const ordinary = await createThread(bob, project, '离线时先讨论');
  const ordinaryReply = await reply(alice, ordinary.thread.id, '节点还未连接也能发帖');
  assert.equal(ordinaryReply.work, undefined);
  const [waiting] = await alice.json<Location[]>(locations(project));
  assert.equal(waiting?.state, 'queued');
  assert.deepEqual(await bob.json(locations(project)), []);
  await bob.deny(location(project, aliceNode.id), 403, { path: explicit }, 'PUT');
  await bob.deny(location(project, aliceNode.id) + '/retry', 403, { commandId: waiting!.commandId });
  assert.equal(existsSync(explicit), false);

  const [, bobProcess] = await Promise.all([aliceNode.start(), bobNode.start()]);
  const cloned = await settledLocation(alice, project, aliceNode.id, 'ready');
  assert.equal(cloned.commandId, waiting!.commandId);
  assert.equal(cloned.resolvedPath, realpathSync(explicit));
  assert.equal(git(explicit, 'rev-parse', 'HEAD'), head);
  assert.equal(git(explicit, 'remote', 'get-url', 'origin'), remoteRepository);
  assert.equal(env.runs().length, 0, '创建时的克隆在发起 Agent 工作以前完成');

  const [aliceHelper, bobHelper, aliceOnly, bobOnly] = await Promise.all([
    agent(alice, 'helper', aliceNode.id),
    agent(bob, 'helper', bobNode.id),
    agent(alice, 'alice-only', aliceNode.id),
    agent(bob, 'bob-only', bobNode.id),
  ]);
  const [onAlice, onBob] = await Promise.all([
    createThread(alice, project, '检查 Alice 的副本', registeredMention(aliceHelper)),
    createThread(bob, project, '检查 Bob 的副本', registeredMention(bobHelper)),
  ]);
  const [aliceReply, bobReply, bobCloned] = await Promise.all([
    completed(alice, onAlice.thread.id, work(onAlice.posts[0]!).id),
    completed(bob, onBob.thread.id, work(onBob.posts[0]!).id),
    settledLocation(bob, project, bobNode.id, 'ready'),
  ]);
  const defaultDirectory = path.join(bobNode.root, project.name);
  assert.equal(bobCloned.resolvedPath, realpathSync(defaultDirectory));
  assert.equal(git(defaultDirectory, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(
    (await bob.json<Location[]>(locations(project))).map(({ nodeId }) => nodeId),
    [bobNode.id],
  );
  assert.deepEqual(
    (await alice.json<Location[]>(locations(project))).map(({ nodeId }) => nodeId),
    [aliceNode.id],
  );
  for (const [node, base, result, ownAgents] of [
    [aliceNode, explicit, aliceReply, [aliceHelper, aliceOnly]],
    [bobNode, defaultDirectory, bobReply, [bobHelper, bobOnly]],
  ] as const) {
    const run = env.runs().find(({ finalPostId }) => finalPostId === result.id);
    assert.ok(run);
    assert.equal(run.registeredAgentId, ownAgents[0]!.id);
    assert.deepEqual(
      new Set(
        snapshot(run)
          .mentionTargets?.filter(({ kind }) => kind === 'registered_agent')
          .map(({ id }) => id),
      ),
      new Set(ownAgents.map(({ id }) => id)),
    );
    const cwd = snapshot(run).workingDirectory;
    assertBelow(base, cwd);
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
    assert.equal(node.commands().find(({ commandId }) => commandId === run.dispatch.commandId)?.workspace?.cwd, cwd);
  }
  const [asBob, asAlice] = await Promise.all([detail(bob, onAlice.thread.id), detail(alice, onBob.thread.id)]);
  assert.ok(asBob.posts.some(({ id }) => id === aliceReply.id));
  assert.ok(asAlice.posts.some(({ id }) => id === bobReply.id));
  assert.deepEqual(asBob.workspaces, []);
  assert.deepEqual(asAlice.workspaces, []);

  await stop(bobProcess);
  await waitFor(async () => {
    const status = await bob.json<{ online: boolean }>(`/api/nodes/${bobNode.id}`);
    return !status.online || undefined;
  }, 'Bob node is offline');
  const pending = await reply(bob, onBob.thread.id, '请用另一个会话接着处理。', registeredMention(bobHelper));
  assert.equal(work(pending).state, 'queued');
  await env.removeMember(project, alice.login);
  const retained = (await detail(bob, onBob.thread.id)).posts.at(-1);
  assert.equal(retained?.work?.id, work(pending).id);
  assert.equal(retained?.work?.state, 'queued');
  await bobNode.start();
  const afterRemoval = await completed(bob, onBob.thread.id, work(pending).id);
  assert.equal(afterRemoval.author.id, work(pending).participantId);
});

test('节点复用已有 Git 仓库、拒绝重复和越界路径，并安全重试克隆', async (t) => {
  const env = await environment(t, 'personal-directory-validation');
  const alice = await env.account('alice', 'Alice');
  const bob = await env.account('bob', 'Bob');
  const source = path.join(env.directory, 'source');
  initializeRepository(source);
  const remoteRepository = pathToFileURL(source).href;
  const node = await alice.node('Alice 的节点');
  const existing = path.join(node.root, '现有仓库');
  const existingHead = initializeRepository(existing);
  const alias = path.join(node.root, '目录别名');
  symlinkSync(existing, alias, 'junction');
  await node.start();

  const project = await createProject(alice, {
    name: '复用仓库',
    remoteRepository,
    location: { nodeId: node.id, path: existing, useExistingRepository: true },
  });
  const reused = await settledLocation(alice, project, node.id, 'ready');
  assert.equal(reused.resolvedPath, realpathSync(existing));
  assert.equal(git(existing, 'rev-parse', 'HEAD'), existingHead);
  assert.equal(git(existing, 'remote'), '', '已有仓库的远程配置保持原样');
  const duplicate = await createProject(alice, {
    name: '同一目录的第二个项目',
    location: { nodeId: node.id, path: alias, useExistingRepository: true },
  });
  assert.ok((await settledLocation(alice, duplicate, node.id, 'failed')).failure?.code);
  const outside = await createProject(alice, {
    name: '越过允许根目录',
    location: { nodeId: node.id, path: source, useExistingRepository: true },
  });
  assert.ok((await settledLocation(alice, outside, node.id, 'failed')).failure?.code);

  const destination = path.join(node.root, '有文件的目标');
  mkdirSync(destination);
  const sentinel = path.join(destination, 'existing.txt');
  writeFileSync(sentinel, '保留目录里的原有文件');
  const blocked = await createProject(alice, {
    name: '克隆重试',
    remoteRepository,
    location: { nodeId: node.id, path: destination },
  });
  const failed = await settledLocation(alice, blocked, node.id, 'failed');
  assert.ok(failed.failure?.message);
  assert.equal(readFileSync(sentinel, 'utf8'), '保留目录里的原有文件');
  await alice.json(`/api/projects/${blocked.id}/members`, { login: bob.login });
  const retry = location(blocked, node.id) + '/retry';
  await bob.deny(retry, 403, { commandId: failed.commandId });
  renameSync(sentinel, path.join(env.directory, 'saved-sentinel.txt'));
  const [firstRetry, replay] = await Promise.all([
    alice.json<Location>(retry, { commandId: failed.commandId }),
    alice.json<Location>(retry, { commandId: failed.commandId }),
  ]);
  assert.notEqual(firstRetry.commandId, failed.commandId);
  assert.equal(replay.commandId, firstRetry.commandId);
  const cloned = await settledLocation(alice, blocked, node.id, 'ready');
  assert.equal(cloned.resolvedPath, realpathSync(destination));
  assert.equal(cloned.commandId, firstRetry.commandId);
  assert.equal((await alice.json<Location[]>(locations(blocked))).length, 1);

  const first = await createProject(alice, { name: '同名项目', remoteRepository });
  const firstDirectory = await settledLocation(alice, first, node.id, 'ready');
  const second = await createProject(alice, { name: first.name, remoteRepository });
  const secondDirectory = await settledLocation(alice, second, node.id, 'ready');
  assert.equal(firstDirectory.resolvedPath, realpathSync(path.join(node.root, first.name)));
  assert.ok(secondDirectory.resolvedPath);
  assertBelow(node.root, secondDirectory.resolvedPath);
  assert.notEqual(secondDirectory.resolvedPath, firstDirectory.resolvedPath);
  await alice.json(location(second, node.id), {}, 'PUT');
  assert.equal((await settledLocation(alice, second, node.id, 'ready')).resolvedPath, secondDirectory.resolvedPath);
});

test('非 Git 项目按 Thread 隔离目录，跳过离线节点并为稍后执行留出最新上下文', async (t) => {
  const env = await environment(t, 'personal-thread-workspaces');
  const alice = await env.account('alice', 'Alice');
  const offline = await alice.node('先离线的节点');
  const online = await alice.node('在线节点');
  await online.start();
  const [offlineAgent, onlineAgent] = await Promise.all([
    agent(alice, 'offline', offline.id),
    agent(alice, 'online', online.id),
  ]);
  const project = await createProject(alice, { name: '非 Git 项目' });
  const input = {
    clientId: randomUUID(),
    projectId: project.id,
    title: '可在离线节点上线后执行',
    body: '先提交',
    mention: registeredMention(offlineAgent),
  };
  const db = new DatabaseSync(env.database);
  try {
    db.exec(`create trigger reject_first_workspace before insert on workspace_attempt
     begin select raise(abort, 'test: workspace request write failed'); end`);
    try {
      await alice.deny('/api/threads', 500, input);
      assert.deepEqual(await alice.json('/api/threads'), []);
      assert.deepEqual(await alice.json(locations(project)), []);
    } finally {
      db.exec('drop trigger reject_first_workspace');
    }
  } finally {
    db.close();
  }
  const slower = await alice.json<Thread>('/api/threads', input);
  const threadId = slower.thread.id;
  const offlineWork = work(slower.posts[0]!);
  const replay = await alice.json<Thread>('/api/threads', input);
  assert.equal(replay.thread.id, threadId);
  assert.equal(work(replay.posts[0]!).id, offlineWork.id);
  assert.equal(replay.workspaces.length, 1);
  assert.equal(replay.workspaces[0]?.commandId, slower.workspaces[0]?.commandId);
  assert.equal(work(replay.posts[0]!).state, 'queued');

  const onlineWork = work(await reply(alice, threadId, '后提交但节点已经连接', registeredMention(onlineAgent)));
  const earlierReply = await completed(alice, threadId, onlineWork.id);
  assert.equal(earlierReply.author.id, onlineWork.participantId);
  assert.equal(
    env.runs().some(({ workId }) => workId === offlineWork.id),
    false,
  );
  assert.equal(work((await detail(alice, threadId)).posts[0]!).state, 'queued');

  await offline.start();
  const laterReply = await completed(alice, threadId, offlineWork.id);
  assert.equal(laterReply.author.id, offlineWork.participantId);
  assert.ok(laterReply.sequence > earlierReply.sequence);
  const byWork = (id: string) => {
    const run = env.runs().find(({ workId }) => workId === id);
    assert.ok(run, `missing Run for Work ${id}`);
    return run;
  };
  const offlineRun = byWork(offlineWork.id);
  assert.ok(
    snapshot(offlineRun).posts.some(({ id }) => id === earlierReply.id),
    '开工时纳入已发布的较新回复',
  );
  for (const [node, run] of [
    [offline, offlineRun],
    [online, byWork(onlineWork.id)],
  ] as const) {
    const cwd = snapshot(run).workingDirectory;
    assert.equal(run.dispatch.execution.nodeId, node.id);
    assert.equal(path.basename(cwd), threadId);
    assertBelow(path.join(node.root, project.name), cwd);
    assert.equal(node.commands().find(({ commandId }) => commandId === run.dispatch.commandId)?.workspace?.cwd, cwd);
  }

  const onlineCwd = snapshot(byWork(onlineWork.id)).workingDirectory;
  writeFileSync(path.join(onlineCwd, 'retained.txt'), '本 Thread 的工作文件');
  const independent = await createThread(alice, project, '为另一个 Thread 工作', registeredMention(onlineAgent));
  const independentWork = work(independent.posts[0]!);
  await completed(alice, independent.thread.id, independentWork.id);
  const independentCwd = snapshot(byWork(independentWork.id)).workingDirectory;
  assert.equal(path.basename(independentCwd), independent.thread.id);
  assert.notEqual(independentCwd, onlineCwd);
  assert.equal(existsSync(path.join(independentCwd, 'retained.txt')), false);
  const continuation = work(await reply(alice, threadId, '继续', participantMention(onlineWork)));
  await waitFor(async () => {
    const run = env.runs().find(({ workId }) => workId === continuation.id);
    return run?.finalPostId ? run : undefined;
  }, 'continuation returns to the original live session');
  assert.equal(snapshot(byWork(continuation.id)).workingDirectory, onlineCwd);
  assert.equal(readFileSync(path.join(onlineCwd, 'retained.txt'), 'utf8'), '本 Thread 的工作文件');

  const changedDirectory = path.join(online.root, '变更后的工作目录');
  await alice.json(location(project, online.id), { path: changedDirectory }, 'PUT');
  const changed = await settledLocation(alice, project, online.id, 'ready');
  assert.equal(changed.resolvedPath, realpathSync(changedDirectory));
  const next = work(await reply(alice, threadId, '仍沿用原工作目录', participantMention(onlineWork)));
  await waitFor(async () => {
    const run = env.runs().find(({ workId }) => workId === next.id);
    return run?.finalPostId ? run : undefined;
  }, 'existing participant still uses its original workspace after a directory change');
  assert.equal(snapshot(byWork(next.id)).workingDirectory, onlineCwd);
  const moved = await createThread(alice, project, '新 Thread 使用更新后的目录', registeredMention(onlineAgent));
  const movedWork = work(moved.posts[0]!);
  await completed(alice, moved.thread.id, movedWork.id);
  assert.equal(snapshot(byWork(movedWork.id)).workingDirectory, path.join(changedDirectory, moved.thread.id));
});
