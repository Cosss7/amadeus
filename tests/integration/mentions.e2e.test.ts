import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { registeredMention } from './execution-fixture.ts';
import { configureRouterAgent, dshRegistrationFixture, fixture, freePort, json, response, stop } from './helpers.ts';

interface Agent {
  id: string;
  name: string;
  driverId: string;
  model?: string;
  options?: Record<string, unknown>;
}
interface ThreadAgent {
  id: string;
  threadId: string;
  registeredAgentId: string;
  name: string;
  sessionId: string;
  createdAt: string;
}
interface Work {
  id: string;
  threadId: string;
  postId: string;
  threadAgentId: string;
  threadAgentName: string;
  sessionId: string;
  sequence: number;
  state: 'queued';
  createdAt: string;
}
interface Post {
  id: string;
  threadId: string;
  sequence: number;
  author: { kind: string; id: string; name: string };
  body: string;
  mention?: { kind: 'registered_agent' | 'thread_agent'; id: string; name: string };
  work?: Work;
}
interface Detail {
  thread: { id: string; projectId: string; title: string };
  posts: Post[];
  threadAgents: ThreadAgent[];
}

async function setup(env: ReturnType<typeof fixture>, port: number) {
  const initial = await env.startApp(port, undefined, { drivers: { dsh: dshRegistrationFixture(env.directory) } });
  const { base } = initial;
  const primary = await json<Agent>(base, '/api/agents', {
    name: 'dsh',
    driverId: 'dsh',
    model: 'primary-model',
    options: { reasoningEffort: 'off' },
  });
  const helper = await json<Agent>(base, '/api/agents', {
    name: 'helper',
    driverId: 'dsh',
    model: 'review-model',
    options: { reasoningEffort: 'high' },
  });
  await configureRouterAgent(base, { driverId: 'dsh', model: 'router-model' });
  await stop(initial);
  const control = await env.startApp(port);
  const project = await json<{ id: string }>(control.base, '/api/projects', {
    name: '多 Agent 协作项目',
    path: env.directory,
  });
  return { control, primary, helper, project };
}

function queuedWork(post: Post): Work {
  assert.ok(post.work, '实际提及必须有持久排队记录');
  assert.equal(post.work.postId, post.id);
  assert.equal(post.work.threadId, post.threadId);
  assert.equal(post.work.state, 'queued');
  return post.work;
}

function threadAgentFor(detail: Detail, post: Post): ThreadAgent {
  const work = queuedWork(post);
  const threadAgent = detail.threadAgents.find((item) => item.id === work.threadAgentId);
  assert.ok(threadAgent);
  assert.equal(threadAgent.threadId, post.threadId);
  assert.equal(threadAgent.sessionId, work.sessionId);
  assert.equal(threadAgent.name, work.threadAgentName);
  return threadAgent;
}

function recordCounts(directory: string): Record<string, number> {
  const database = new DatabaseSync(path.join(directory, 'projects.db'), { readOnly: true });
  try {
    return Object.fromEntries(
      ['thread', 'post', 'thread_agent', 'session', 'work', 'registered_agent'].map((table) => [
        table,
        Number(database.prepare(`select count(*) as count from "${table}"`).get()!.count),
      ]),
    );
  } finally {
    database.close();
  }
}

test('按注册名邀请 Agent 加入 Thread，按临时名接续原会话，工作顺序不受普通 Post 影响', async (t) => {
  const env = fixture(t, 'mention-invitations');
  const { control, primary, helper, project } = await setup(env, await freePort());
  const registered = await json(control.base, '/api/agents');
  const first = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '持续协作',
    body: '完成第一项工作。',
    mention: registeredMention(primary),
  });
  assert.equal(first.threadAgents.length, 1);
  const firstPost = first.posts[0]!;
  const anna = threadAgentFor(first, firstPost);
  assert.equal(anna.registeredAgentId, primary.id);
  assert.ok(anna.name.startsWith('dsh-'));
  assert.deepEqual(firstPost.mention, { kind: 'registered_agent', id: primary.id, name: 'dsh' });
  const endpoint = `/api/threads/${first.thread.id}/posts`;
  const ordinary = await json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '补充一条背景。' });
  assert.equal(ordinary.mention, undefined);
  assert.equal(ordinary.work, undefined);
  const invited = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '再邀请一次。',
    mention: registeredMention(primary),
  });
  const continued = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '沿用原会话继续。',
    mention: { kind: 'thread_agent', id: anna.id },
  });
  const other = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '使用另一份配置。',
    mention: registeredMention(helper),
  });
  const literal = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '@helper 这段是普通文字，含 dev@example.com、示例 `@dsh` 和 @unknown。',
  });
  assert.equal(literal.mention, undefined);
  assert.equal(literal.work, undefined);
  const detail = await json<Detail>(control.base, `/api/threads/${first.thread.id}`);
  assert.equal(detail.threadAgents.length, 3);
  const bruce = threadAgentFor(detail, invited);
  assert.equal(bruce.registeredAgentId, primary.id);
  assert.ok(bruce.name.startsWith('dsh-'));
  assert.notEqual(bruce.id, anna.id);
  assert.notEqual(bruce.name, anna.name);
  assert.notEqual(bruce.sessionId, anna.sessionId);
  assert.deepEqual(threadAgentFor(detail, continued), anna);
  assert.deepEqual(continued.mention, { kind: 'thread_agent', id: anna.id, name: anna.name });
  const claire = threadAgentFor(detail, other);
  assert.equal(claire.registeredAgentId, helper.id);
  assert.ok(claire.name.startsWith('helper-'));
  assert.deepEqual(other.mention, { kind: 'registered_agent', id: helper.id, name: 'helper' });
  assert.equal(new Set(detail.threadAgents.map((threadAgent) => threadAgent.sessionId)).size, 3);
  assert.deepEqual(
    detail.posts.map((post) => post.sequence),
    [1, 2, 3, 4, 5, 6],
  );
  const queue = detail.posts.filter((post) => post.work).map(queuedWork);
  assert.deepEqual(
    queue.map((work) => work.sequence),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    queue.map((work) => work.postId),
    [firstPost.id, invited.id, continued.id, other.id],
  );
  assert.ok(detail.posts.every((post) => post.author.kind === 'user' && post.author.name === '你'));
  assert.deepEqual(await json(control.base, '/api/agents'), registered);
  assert.deepEqual(recordCounts(env.directory), {
    thread: 1,
    post: 6,
    thread_agent: 3,
    session: 4,
    work: 7,
    registered_agent: 2,
  });
});

test('拒绝无效目标及其他 Thread 的 Agent，区分同名的注册 Agent 与本 Thread 的 Agent', async (t) => {
  const env = fixture(t, 'mention-rollback');
  const { control, project, primary, helper } = await setup(env, await freePort());
  const source = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '来源 Thread',
    body: '开始。',
    mention: registeredMention(primary),
  });
  const foreign = threadAgentFor(source, source.posts[0]!);
  const baseline = recordCounts(env.directory);
  for (const [mention, status] of [
    [{ kind: 'registered_agent', id: 'missing' }, 403],
    [{ kind: 'registered_agent', id: '' }, 400],
    [{ kind: 'unknown', id: primary.id }, 400],
    [{ kind: 'thread_agent', id: foreign.id }, 400],
  ] as const) {
    const result = await response(control.base, '/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: '拒绝创建',
      body: '拒绝创建',
      mention,
    });
    assert.equal(result.status, status, JSON.stringify(mention));
    assert.deepEqual(recordCounts(env.directory), baseline);
  }
  const target = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '目标 Thread',
    body: '普通背景。',
  });
  assert.deepEqual(target.threadAgents, []);
  const before = recordCounts(env.directory);
  const clientId = randomUUID();
  const endpoint = `/api/threads/${target.thread.id}/posts`;
  for (const [mention, status] of [
    [{ kind: 'registered_agent', id: 'missing' }, 403],
    [{ kind: 'thread_agent', id: foreign.id }, 403],
    [{ kind: 'thread_agent', id: '' }, 400],
  ] as const) {
    const result = await response(control.base, endpoint, { clientId, body: '拒绝回复', mention });
    assert.equal(result.status, status, JSON.stringify(mention));
    const error = (await result.json()) as { error: { message: string } };
    assert.ok(error.error.message.trim());
    assert.deepEqual(recordCounts(env.directory), before);
    assert.deepEqual(await json(control.base, `/api/threads/${target.thread.id}`), target);
    assert.deepEqual(await json(control.base, `/api/threads/${source.thread.id}`), source);
  }
  const fixed = await json<Post>(control.base, endpoint, {
    clientId,
    body: '修正后邀请。',
    mention: registeredMention(primary),
  });
  assert.equal(queuedWork(fixed).sequence, 1);
  assert.notEqual(queuedWork(fixed).sessionId, foreign.sessionId);
  const mixed = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '邮箱 dev@example.com、代码 `@dsh`。\n\n@helper 与 @dsh 都是正文。',
    mention: registeredMention(helper),
  });
  const after = await json<Detail>(control.base, `/api/threads/${target.thread.id}`);
  assert.equal(after.threadAgents.length, 2);
  assert.equal(queuedWork(mixed).sequence, 2);
  assert.equal(mixed.mention?.name, 'helper');
  assert.deepEqual(recordCounts(env.directory), {
    thread: 2,
    post: 4,
    thread_agent: 3,
    session: 4,
    work: 6,
    registered_agent: 2,
  });
  const collision = await json<Agent>(control.base, '/api/agents', { name: foreign.name, driverId: 'fake' });
  const sourceEndpoint = `/api/threads/${source.thread.id}/posts`;
  const sameBody = '选择同一个显示名称。';
  const [newInvitation, continuation] = await Promise.all([
    json<Post>(control.base, sourceEndpoint, {
      clientId: randomUUID(),
      body: sameBody,
      mention: registeredMention(collision),
    }),
    json<Post>(control.base, sourceEndpoint, {
      clientId: randomUUID(),
      body: sameBody,
      mention: { kind: 'thread_agent', id: foreign.id },
    }),
  ]);
  assert.equal(newInvitation.mention?.name, continuation.mention?.name);
  assert.notEqual(queuedWork(newInvitation).sessionId, foreign.sessionId);
  assert.equal(queuedWork(continuation).sessionId, foreign.sessionId);
});

test('并发重放不重复邀请，重启后名字、会话及排队记录保持绑定', async (t) => {
  const env = fixture(t, 'mention-replay');
  const port = await freePort();
  const { control, project, primary, helper } = await setup(env, port);
  const registered = await json(control.base, '/api/agents');
  const target = registeredMention(primary);
  const create = {
    clientId: randomUUID(),
    projectId: project.id,
    title: '重放与接续',
    body: '邀请首个 Agent 加入 Thread。',
    mention: target,
  };
  const [first, repeated] = await Promise.all([
    json<Detail>(control.base, '/api/threads', create),
    json<Detail>(control.base, '/api/threads', create),
  ]);
  assert.deepEqual(first, repeated);
  const anna = threadAgentFor(first, first.posts[0]!);
  const endpoint = `/api/threads/${first.thread.id}/posts`;
  const invitation = { clientId: randomUUID(), body: '再邀请一位。', mention: target };
  const [invited, replayed] = await Promise.all([
    json<Post>(control.base, endpoint, invitation),
    json<Post>(control.base, endpoint, invitation),
  ]);
  assert.deepEqual(invited, replayed);
  const separate = await json<Post>(control.base, endpoint, { ...invitation, clientId: randomUUID() });
  assert.notEqual(queuedWork(separate).threadAgentId, queuedWork(invited).threadAgentId);
  assert.notEqual(queuedWork(separate).sessionId, queuedWork(invited).sessionId);
  const continuation = { clientId: randomUUID(), body: '继续处理。', mention: { kind: 'thread_agent', id: anna.id } };
  const [continued, repeatedContinuation] = await Promise.all([
    json<Post>(control.base, endpoint, continuation),
    json<Post>(control.base, endpoint, continuation),
  ]);
  assert.deepEqual(continued, repeatedContinuation);
  assert.equal(queuedWork(continued).sessionId, anna.sessionId);
  await Promise.all([
    json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '并发发布甲。', mention: target }),
    json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '并发发布乙。', mention: target }),
  ]);
  const before = await json<Detail>(control.base, `/api/threads/${first.thread.id}`);
  assert.equal(before.threadAgents.length, 5);
  assert.deepEqual(
    before.posts.map((post) => queuedWork(post).sequence),
    [1, 2, 3, 4, 5, 6],
  );
  const counts = recordCounts(env.directory);
  assert.equal(
    (await response(control.base, endpoint, { ...invitation, mention: registeredMention(helper) })).status,
    409,
  );
  assert.equal(
    (await response(control.base, '/api/threads', { ...create, mention: registeredMention(helper) })).status,
    409,
  );
  assert.deepEqual(recordCounts(env.directory), counts);
  await stop(control);
  const restored = await env.startApp(port);
  const { thread, posts, threadAgents } = await json<Detail>(restored.base, `/api/threads/${first.thread.id}`);
  assert.deepEqual(
    { thread, posts, threadAgents },
    { thread: before.thread, posts: before.posts, threadAgents: before.threadAgents },
  );
  const restoredCreate = await json<Detail>(restored.base, '/api/threads', create);
  assert.equal(restoredCreate.thread.id, first.thread.id);
  assert.deepEqual(restoredCreate.posts[0], first.posts[0]);
  const replayedAfterRestart = await json<Post>(restored.base, endpoint, invitation);
  assert.deepEqual(replayedAfterRestart, invited);
  assert.deepEqual(recordCounts(env.directory), counts);
  const bruce = threadAgentFor(before, invited);
  const resumed = await json<Post>(restored.base, endpoint, {
    clientId: randomUUID(),
    body: '重启后继续。',
    mention: { kind: 'thread_agent', id: bruce.id },
  });
  assert.equal(queuedWork(resumed).sessionId, bruce.sessionId);
  assert.equal(queuedWork(resumed).sequence, 7);
  const after = await json<Detail>(restored.base, `/api/threads/${first.thread.id}`);
  assert.deepEqual(after.threadAgents, before.threadAgents);
  assert.equal(after.posts.length, 7);
  assert.deepEqual(await json(restored.base, '/api/agents'), registered);
});
