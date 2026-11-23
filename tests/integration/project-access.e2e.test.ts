import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openSession, provisionAccount, type FixtureNode } from '../../scripts/session-fixture.ts';
import { registeredMention } from './execution-fixture.ts';
import { fixture, freePort, ROOT, stop } from './helpers.ts';

interface Project {
  id: string;
  creatorId: string;
  name: string;
  remoteRepository?: string;
}

interface Post {
  id: string;
  body: string;
  author: { id: string; name: string };
  work?: { id: string; state: string; participantId: string };
}

interface Thread {
  id: string;
  creatorId: string;
  projectId: string;
}

interface Detail {
  thread: Thread;
  project: Project;
  posts: Post[];
  workspaces?: Array<{ nodeId: string; commandId: string }>;
}

test('项目成员隔离目录、直达访问和重放，撤权不影响已登录会话', async (t) => {
  const env = fixture(t, 'project-access');
  const port = await freePort();
  const database = path.join(env.directory, 'control data.db');
  const control = await env.startAnonymousControl(port, database);
  const provision = (login: string, displayName: string) =>
    provisionAccount(env.binary('control-plane'), ROOT, database, login, displayName);
  const alice = provision('alice', 'Alice');
  const bob = provision('bob', 'Bob');

  const client = async (account: typeof alice) => {
    const { cookie } = await openSession(control.base, account);
    const request = (endpoint: string, body?: object) =>
      fetch(control.base + endpoint, {
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      });
    return {
      async json<T>(endpoint: string, body?: object): Promise<T> {
        const result = await request(endpoint, body);
        const payload = await result.text();
        assert.ok(result.ok, `${endpoint}: ${result.status} ${payload}`);
        return JSON.parse(payload) as T;
      },
      async expectStatus(endpoint: string, status: number, body?: object) {
        const result = await request(endpoint, body);
        assert.equal(result.status, status, `${endpoint}: ${await result.text()}`);
      },
    };
  };
  const [asAlice, asBob] = await Promise.all([client(alice), client(bob)]);
  const member = ({ userId, login, displayName }: typeof alice) => ({ userId, login, displayName });
  const memberEndpoint = (project: Project) => `/api/projects/${project.id}/members`;
  const details = ({ thread }: Detail) => `/api/threads/${thread.id}`;
  const newThread = (project: Project, body = '普通交流') => ({
    projectId: project.id,
    clientId: randomUUID(),
    title: '项目背景',
    body,
  });
  const adminMember = async (action: 'add' | 'remove', project: Project, login: string) => {
    const command = env.launch(process.execPath, [
      'apps/cli/src/main.ts',
      'project',
      'member',
      action,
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
  };

  const shared = await asAlice.json<Project>('/api/projects', {
    name: '共享项目',
    remoteRepository: 'https://example.invalid/shared.git',
  });
  const privateProject = await asAlice.json<Project>('/api/projects', { name: 'Alice 私有项目' });
  assert.equal(shared.creatorId, alice.userId);
  assert.equal(shared.remoteRepository, 'https://example.invalid/shared.git');
  assert.equal(privateProject.creatorId, alice.userId);
  assert.deepEqual(await asAlice.json(memberEndpoint(shared)), [member(alice)]);
  assert.deepEqual(await asBob.json('/api/projects'), []);
  await asBob.expectStatus(memberEndpoint(shared), 404);
  await asAlice.json(memberEndpoint(shared), { login: 'BOB' });
  await asAlice.json(memberEndpoint(shared), { login: 'bob' });
  assert.deepEqual(await asBob.json(memberEndpoint(shared)), [member(alice), member(bob)]);
  await asBob.expectStatus(memberEndpoint(shared), 403, { login: 'alice' });
  assert.deepEqual(await asBob.json('/api/projects'), [shared]);

  const sharedCreate = newThread(shared);
  const privateCreate = newThread(privateProject);
  for (const [session, userId] of [
    [asAlice, bob.userId],
    [asBob, alice.userId],
  ] as const) {
    await session.expectStatus('/api/threads', 400, { ...sharedCreate, creatorId: userId });
  }
  assert.deepEqual(await asAlice.json('/api/threads'), []);
  const aliceThread = await asAlice.json<Detail>('/api/threads', sharedCreate);
  const privateThread = await asAlice.json<Detail>('/api/threads', privateCreate);
  assert.equal(aliceThread.thread.creatorId, alice.userId);
  assert.deepEqual(aliceThread.workspaces ?? [], []);
  assert.deepEqual(privateThread.workspaces ?? [], []);
  assert.deepEqual((await asBob.json<Detail>(details(aliceThread))).posts[0]?.author, {
    kind: 'user',
    id: alice.userId,
    name: 'Alice',
  });
  const bobThread = await asBob.json<Detail>('/api/threads', sharedCreate);
  assert.equal(bobThread.thread.creatorId, bob.userId);
  assert.notEqual(bobThread.thread.id, aliceThread.thread.id);
  assert.deepEqual(bobThread.workspaces ?? [], []);
  assert.deepEqual(await asAlice.json('/api/threads', sharedCreate), aliceThread);
  assert.deepEqual(await asBob.json('/api/threads', sharedCreate), bobThread);
  await asAlice.expectStatus('/api/threads', 409, { ...sharedCreate, projectId: privateProject.id });
  for (const session of [asAlice, asBob]) {
    await session.expectStatus('/api/threads', 409, { ...sharedCreate, title: '更换标题' });
    await session.expectStatus('/api/threads', 409, { ...sharedCreate, body: '更换首帖' });
  }
  assert.equal((await asAlice.json<Thread[]>('/api/threads')).length, 3);

  const sharedPosts = details(aliceThread) + '/posts';
  const replyId = randomUUID();
  const aliceSharedReply = { clientId: replyId, body: 'Alice 的普通回复' };
  const bobSharedReply = { clientId: replyId, body: 'Bob 的普通回复' };
  await asAlice.expectStatus(sharedPosts, 400, { ...aliceSharedReply, author: { id: bob.userId } });
  await asBob.expectStatus(sharedPosts, 400, { ...bobSharedReply, authorId: alice.userId });
  assert.deepEqual((await asBob.json<Detail>(details(aliceThread))).posts, aliceThread.posts);
  const savedAliceReply = await asAlice.json<Post>(sharedPosts, aliceSharedReply);
  const bobReply = await asBob.json<Post>(sharedPosts, bobSharedReply);
  assert.equal(savedAliceReply.author.id, alice.userId);
  assert.equal(bobReply.author.id, bob.userId);
  assert.equal(bobReply.author.name, 'Bob');
  assert.notEqual(savedAliceReply.id, bobReply.id);
  assert.deepEqual(await asAlice.json(sharedPosts, aliceSharedReply), savedAliceReply);
  assert.deepEqual(await asBob.json(sharedPosts, bobSharedReply), bobReply);
  await asAlice.expectStatus(sharedPosts, 409, { ...aliceSharedReply, body: '覆写 Alice 回复' });
  await asBob.expectStatus(sharedPosts, 409, { ...bobSharedReply, body: '覆写 Bob 回复' });
  const sharedHistory = [...aliceThread.posts, savedAliceReply, bobReply];
  const sharedAfterReplies = await asAlice.json<Detail>(details(aliceThread));
  assert.equal(sharedAfterReplies.thread.creatorId, alice.userId);
  assert.deepEqual(sharedAfterReplies.posts, sharedHistory);

  const privateReply = { clientId: randomUUID(), body: 'Alice 的私有回复' };
  const ownReply = await asAlice.json<Post>(details(privateThread) + '/posts', privateReply);
  const listBeforeDenials = await asAlice.json('/api/threads');
  const bobList = await asBob.json<Thread[]>('/api/threads');
  assert.deepEqual(new Set(bobList.map(({ id }) => id)), new Set([aliceThread.thread.id, bobThread.thread.id]));
  assert.ok(!JSON.stringify(await asBob.json('/api/state')).includes(privateProject.id));
  await asBob.expectStatus(details(privateThread), 404);
  await asBob.expectStatus('/api/threads', 404, { ...privateCreate, clientId: randomUUID() });
  await asBob.expectStatus('/api/threads', 404, privateCreate);
  await asBob.expectStatus(details(privateThread) + '/posts', 404, privateReply);
  assert.deepEqual(await asAlice.json('/api/threads'), listBeforeDenials);
  assert.deepEqual((await asAlice.json<Detail>(details(privateThread))).posts, [...privateThread.posts, ownReply]);

  const repository = path.join(env.directory, 'Alice private worktree');
  mkdirSync(repository);
  const { nodeId } = await asAlice.json<FixtureNode>('/api/nodes', { name: 'Alice 离线节点' });
  const placed = await asAlice.json<Project>('/api/projects', {
    name: 'Alice 配置执行位置的项目',
    location: { nodeId, path: repository },
  });
  await asAlice.json(memberEndpoint(placed), { login: 'bob' });
  const aliceHelper = await asAlice.json<{ id: string }>('/api/agents', { name: 'helper', engineId: 'fake', nodeId });
  const invitation = { ...newThread(placed, '请处理'), mention: registeredMention(aliceHelper) };
  const queuedThread = await asAlice.json<Detail>('/api/threads', invitation);
  const work = queuedThread.posts[0]?.work;
  assert.ok(work);
  const workspace = queuedThread.workspaces?.[0];
  assert.ok(workspace);
  assert.equal(work.state, 'queued');
  const bobPlacedProject = (await asBob.json<{ projects: Project[] }>('/api/state')).projects.find(
    ({ id }) => id === placed.id,
  );
  assert.ok(bobPlacedProject);
  assert.deepEqual(await asBob.json(`/api/projects/${placed.id}/locations`), []);
  const bobDetail = await asBob.json<Detail>(details(queuedThread));
  assert.deepEqual(bobDetail.project, placed);
  assert.deepEqual(bobDetail.workspaces ?? [], []);
  assert.equal(bobDetail.posts[0]?.work?.state, 'queued');
  const bobNode = await asBob.json<FixtureNode>('/api/nodes', { name: 'Bob 离线节点' });
  const bobHelper = await asBob.json<{ id: string }>('/api/agents', {
    name: 'helper',
    engineId: 'fake',
    nodeId: bobNode.nodeId,
  });
  assert.notEqual(aliceHelper.id, bobHelper.id);
  assert.deepEqual(await asAlice.json('/api/agents'), [aliceHelper]);
  assert.deepEqual(await asBob.json('/api/agents'), [bobHelper]);
  await asAlice.expectStatus('/api/agents/' + bobHelper.id, 404);
  await asBob.expectStatus('/api/agents/' + aliceHelper.id, 404);
  await asBob.expectStatus('/api/agents', 403, { name: '跨账号节点', engineId: 'fake', nodeId });
  await asAlice.expectStatus('/api/agents', 409, { name: 'helper', engineId: 'fake', nodeId });

  const bobOwned = await asBob.json<Detail>('/api/threads', newThread(placed));
  const aliceTarget = registeredMention(aliceHelper);
  const bobTarget = registeredMention(bobHelper);
  const aliceParticipant = { kind: 'participant', id: work.participantId };
  const records = () => {
    const read = new DatabaseSync(database, { readOnly: true });
    try {
      return ['thread', 'post', 'participant', 'session', 'work', 'workspace_attempt', 'project_directory_attempt'].map(
        (table) => read.prepare(`select count(*) as total from ${table}`).get()!.total,
      );
    } finally {
      read.close();
    }
  };
  const beforeDenials = records();
  for (const mention of [bobTarget, aliceTarget, aliceParticipant]) {
    await asBob.expectStatus(details(queuedThread) + '/posts', 403, {
      clientId: randomUUID(),
      body: '绕过普通回复入口',
      mention,
    });
  }
  for (const mention of [aliceTarget, aliceParticipant]) {
    await asBob.expectStatus(details(bobOwned) + '/posts', 403, {
      clientId: randomUUID(),
      body: '使用别人的参与者',
      mention,
    });
  }
  await asBob.expectStatus('/api/threads', 403, { ...newThread(placed), mention: aliceTarget });
  assert.equal((await asAlice.json<Detail>('/api/threads', invitation)).posts[0]?.work?.id, work.id);
  assert.deepEqual(records(), beforeDenials);
  const ordinaryMention = await asBob.json<Post>(details(queuedThread) + '/posts', {
    clientId: randomUUID(),
    body: '@helper 这里只是一条回复',
  });
  assert.equal(ordinaryMention.body, '@helper 这里只是一条回复');
  assert.equal(ordinaryMention.work, undefined);
  await asBob.expectStatus(`${details(queuedThread)}/works/${work.id}/cancel`, 403, {});
  await asBob.expectStatus(`${details(queuedThread)}/works/${work.id}/stop`, 403, {});
  await asBob.expectStatus(`${details(queuedThread)}/workspace/retry`, 403, {
    commandId: workspace.commandId,
    nodeId: workspace.nodeId,
  });
  assert.equal((await asAlice.json<Detail>(details(queuedThread))).posts[0]?.work?.state, 'queued');

  await stop(control);
  await env.startAnonymousControl(port, database);
  assert.deepEqual(await asBob.json(memberEndpoint(shared)), [member(alice), member(bob)]);
  assert.deepEqual((await asAlice.json<Detail>(details(aliceThread))).posts, sharedHistory);
  const aliceReply = { clientId: randomUUID(), body: 'Alice 移出项目之前的回复' };
  const history = await asAlice.json<Post>(details(aliceThread) + '/posts', aliceReply);
  await adminMember('remove', shared, 'ALICE');
  assert.deepEqual(await asAlice.json('/api/session'), { userId: alice.userId, displayName: 'Alice' });
  assert.ok(!(await asAlice.json<Project[]>('/api/projects')).some(({ id }) => id === shared.id));
  await asAlice.expectStatus(memberEndpoint(shared), 404, { login: 'alice' });
  await asAlice.expectStatus(details(aliceThread), 404);
  await asAlice.expectStatus('/api/threads', 404, sharedCreate);
  await asAlice.expectStatus('/api/threads', 404, { ...sharedCreate, projectId: privateProject.id });
  await asAlice.expectStatus(details(aliceThread) + '/posts', 404, aliceReply);
  assert.deepEqual((await asBob.json<Detail>(details(aliceThread))).posts, [...sharedHistory, history]);
  const continued = await asBob.json<Post>(details(aliceThread) + '/posts', {
    clientId: randomUUID(),
    body: 'Bob 在 Alice 移出项目后继续回复',
  });
  assert.equal(continued.author.id, bob.userId);
  await adminMember('remove', shared, 'bob');
  assert.deepEqual(await asBob.json('/api/session'), { userId: bob.userId, displayName: 'Bob' });
  await asBob.expectStatus('/api/threads', 404, sharedCreate);
  await asBob.expectStatus(sharedPosts, 404, bobSharedReply);
  await asBob.expectStatus(details(aliceThread), 404);
  assert.ok(!(await asBob.json<Project[]>('/api/projects')).some(({ id }) => id === shared.id));
  await adminMember('add', shared, 'bob');
  assert.deepEqual(await asBob.json(memberEndpoint(shared)), [member(bob)]);
  const reopened = await asBob.json<Detail>(details(aliceThread));
  assert.equal(reopened.thread.creatorId, alice.userId);
  assert.deepEqual(reopened.posts, [...sharedHistory, history, continued]);
  assert.equal((await asBob.json<Detail>('/api/threads', sharedCreate)).thread.id, bobThread.thread.id);
});
