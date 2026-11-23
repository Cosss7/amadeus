import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { FixtureNode } from '../../scripts/session-fixture.ts';
import { fixture, freePort, json, response, ROOT, stop } from './helpers.ts';

interface Agent {
  id: string;
  name: string;
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
}
interface Participant {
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
  participantId: string;
  participantName: string;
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
  mention?: { kind: 'registered_agent' | 'participant'; id: string; name: string };
  work?: Work;
}
interface Detail {
  thread: { id: string; projectId: string; title: string };
  posts: Post[];
  participants: Participant[];
}

async function setup(base: string) {
  const { nodeId } = await json<FixtureNode>(base, '/api/nodes', { name: '提及验收节点' });
  const primary = await json<Agent>(base, '/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    nodeId,
    model: 'primary-model',
    options: { maxTokens: 4096 },
  });
  const helper = await json<Agent>(base, '/api/agents', {
    name: 'helper',
    engineId: 'dsh',
    nodeId,
    model: 'review-model',
    options: { maxTokens: 8192 },
  });
  const project = await json<{ id: string }>(base, '/api/projects', {
    name: '多参与者项目',
    location: { nodeId, path: ROOT, useExistingRepository: true },
  });
  return { primary, helper, project };
}

function queuedWork(post: Post): Work {
  assert.ok(post.work, '实际提及必须有持久排队记录');
  assert.equal(post.work.postId, post.id);
  assert.equal(post.work.threadId, post.threadId);
  assert.equal(post.work.state, 'queued');
  return post.work;
}

function participantFor(detail: Detail, post: Post): Participant {
  const work = queuedWork(post);
  const participant = detail.participants.find((item) => item.id === work.participantId);
  assert.ok(participant);
  assert.equal(participant.threadId, post.threadId);
  assert.equal(participant.sessionId, work.sessionId);
  assert.equal(participant.name, work.participantName);
  return participant;
}

function recordCounts(directory: string): Record<string, number> {
  const database = new DatabaseSync(path.join(directory, 'control.db'), { readOnly: true });
  try {
    return Object.fromEntries(
      ['thread', 'post', 'participant', 'session', 'work', 'registered_agent'].map((table) => [
        table,
        Number(database.prepare(`select count(*) as count from "${table}"`).get()!.count),
      ]),
    );
  } finally {
    database.close();
  }
}

test('注册名邀请独立参与者，临时名接续原会话，工作顺序不受普通 Post 影响', async (t) => {
  const env = fixture(t, 'mention-invitations');
  const control = await env.startControl(await freePort());
  const { primary, helper, project } = await setup(control.base);
  const registered = await json(control.base, '/api/agents');
  const first = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '持续协作',
    body: '@dsh 完成第一项工作。',
  });
  assert.equal(first.participants.length, 1);
  const firstPost = first.posts[0]!;
  const anna = participantFor(first, firstPost);
  assert.equal(anna.registeredAgentId, primary.id);
  assert.ok(anna.name.startsWith('dsh-'));
  assert.deepEqual(firstPost.mention, { kind: 'registered_agent', id: primary.id, name: 'dsh' });
  const endpoint = `/api/threads/${first.thread.id}/posts`;
  const ordinary = await json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '补充一条背景。' });
  assert.equal(ordinary.mention, undefined);
  assert.equal(ordinary.work, undefined);
  const invited = await json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '@dsh 再邀请一次。' });
  const continued = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: `@${anna.name} 沿用原会话继续。`,
  });
  const other = await json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '@helper 使用另一份配置。' });
  const literal = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '邮箱 dev@example.com、示例 `@dsh`。\n\n```text\n@helper\n```',
  });
  assert.equal(literal.mention, undefined);
  assert.equal(literal.work, undefined);
  const detail = await json<Detail>(control.base, `/api/threads/${first.thread.id}`);
  assert.equal(detail.participants.length, 3);
  const bruce = participantFor(detail, invited);
  assert.equal(bruce.registeredAgentId, primary.id);
  assert.ok(bruce.name.startsWith('dsh-'));
  assert.notEqual(bruce.id, anna.id);
  assert.notEqual(bruce.name, anna.name);
  assert.notEqual(bruce.sessionId, anna.sessionId);
  assert.deepEqual(participantFor(detail, continued), anna);
  assert.deepEqual(continued.mention, { kind: 'participant', id: anna.id, name: anna.name });
  const claire = participantFor(detail, other);
  assert.equal(claire.registeredAgentId, helper.id);
  assert.ok(claire.name.startsWith('helper-'));
  assert.deepEqual(other.mention, { kind: 'registered_agent', id: helper.id, name: 'helper' });
  assert.equal(new Set(detail.participants.map((participant) => participant.sessionId)).size, 3);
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
  assert.ok(detail.posts.every((post) => post.author.kind === 'user' && post.author.name === control.user.displayName));
  assert.deepEqual(await json(control.base, '/api/agents'), registered);
  assert.deepEqual(recordCounts(env.directory), {
    thread: 1,
    post: 6,
    participant: 3,
    session: 3,
    work: 4,
    registered_agent: 2,
  });
});

test('无效或多个提及与跨 Thread 名字均拒绝，拒绝后没有孤立会话或工作', async (t) => {
  const env = fixture(t, 'mention-rollback');
  const control = await env.startControl(await freePort());
  const { project } = await setup(control.base);
  const source = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '来源 Thread',
    body: '@dsh 开始。',
  });
  const foreign = participantFor(source, source.posts[0]!);
  const baseline = recordCounts(env.directory);
  for (const body of [
    '@missing-agent 未知目标',
    '@dsh @helper 两个目标',
    '@dsh 重复 @dsh',
    '@dsh@helper',
    '@dsh.@helper',
    '@dsh@dsh',
    `@${foreign.name} 不属于新 Thread`,
  ]) {
    const result = await response(control.base, '/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: '拒绝创建',
      body,
    });
    assert.equal(result.status, 400, body);
    assert.deepEqual(recordCounts(env.directory), baseline);
  }
  const target = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '目标 Thread',
    body: '普通背景。',
  });
  assert.deepEqual(target.participants, []);
  const before = recordCounts(env.directory);
  const clientId = randomUUID();
  const endpoint = `/api/threads/${target.thread.id}/posts`;
  for (const body of [
    '@missing-agent 未知目标',
    '@dsh @helper 两个目标',
    '@dsh 重复 @dsh',
    '@dsh@helper',
    '@dsh.@helper',
    '@dsh@dsh',
    `@${foreign.name} 不属于当前 Thread`,
  ]) {
    const result = await response(control.base, endpoint, { clientId, body });
    assert.equal(result.status, 400, body);
    const error = (await result.json()) as { error: { message: string } };
    assert.ok(error.error.message.trim());
    assert.deepEqual(recordCounts(env.directory), before);
    assert.deepEqual(await json(control.base, `/api/threads/${target.thread.id}`), target);
    assert.deepEqual(await json(control.base, `/api/threads/${source.thread.id}`), source);
  }
  const conflict = await response(control.base, '/api/agents', { name: foreign.name, engineId: 'dsh' });
  assert.equal(conflict.status, 409, '注册名不能占用已有参与者的名字');
  assert.deepEqual(recordCounts(env.directory), before);
  const fixed = await json<Post>(control.base, endpoint, { clientId, body: '@dsh 修正后邀请。' });
  assert.equal(queuedWork(fixed).sequence, 1);
  assert.notEqual(queuedWork(fixed).sessionId, foreign.sessionId);
  const mixed = await json<Post>(control.base, endpoint, {
    clientId: randomUUID(),
    body: '邮箱 dev@example.com、代码 `@dsh`。\n\n@helper 只有这个提及触发工作。',
  });
  const after = await json<Detail>(control.base, `/api/threads/${target.thread.id}`);
  assert.equal(after.participants.length, 2);
  assert.equal(queuedWork(mixed).sequence, 2);
  assert.equal(mixed.mention?.name, 'helper');
  assert.deepEqual(recordCounts(env.directory), {
    thread: 2,
    post: 4,
    participant: 3,
    session: 3,
    work: 3,
    registered_agent: 2,
  });
});

test('并发重放不重复邀请，重启后名字、会话及排队记录保持绑定', async (t) => {
  const env = fixture(t, 'mention-replay');
  const port = await freePort();
  const control = await env.startControl(port);
  const { project } = await setup(control.base);
  const registered = await json(control.base, '/api/agents');
  const create = { clientId: randomUUID(), projectId: project.id, title: '重放与接续', body: '@dsh 创建首个参与者。' };
  const [first, repeated] = await Promise.all([
    json<Detail>(control.base, '/api/threads', create),
    json<Detail>(control.base, '/api/threads', create),
  ]);
  assert.deepEqual(first, repeated);
  const anna = participantFor(first, first.posts[0]!);
  const endpoint = `/api/threads/${first.thread.id}/posts`;
  const invitation = { clientId: randomUUID(), body: '@dsh 再邀请一位。' };
  const [invited, replayed] = await Promise.all([
    json<Post>(control.base, endpoint, invitation),
    json<Post>(control.base, endpoint, invitation),
  ]);
  assert.deepEqual(invited, replayed);
  const separate = await json<Post>(control.base, endpoint, { ...invitation, clientId: randomUUID() });
  assert.notEqual(queuedWork(separate).participantId, queuedWork(invited).participantId);
  assert.notEqual(queuedWork(separate).sessionId, queuedWork(invited).sessionId);
  const continuation = { clientId: randomUUID(), body: `@${anna.name} 继续处理。` };
  const [continued, repeatedContinuation] = await Promise.all([
    json<Post>(control.base, endpoint, continuation),
    json<Post>(control.base, endpoint, continuation),
  ]);
  assert.deepEqual(continued, repeatedContinuation);
  assert.equal(queuedWork(continued).sessionId, anna.sessionId);
  await Promise.all([
    json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '@dsh 并发发布甲。' }),
    json<Post>(control.base, endpoint, { clientId: randomUUID(), body: '@dsh 并发发布乙。' }),
  ]);
  const before = await json<Detail>(control.base, `/api/threads/${first.thread.id}`);
  assert.equal(before.participants.length, 5);
  assert.deepEqual(
    before.posts.map((post) => queuedWork(post).sequence),
    [1, 2, 3, 4, 5, 6],
  );
  const counts = recordCounts(env.directory);
  assert.equal(
    (await response(control.base, endpoint, { ...invitation, body: '@helper 不能更换原提交内容。' })).status,
    409,
  );
  assert.equal(
    (await response(control.base, '/api/threads', { ...create, body: '@helper 不能更换原创建内容。' })).status,
    409,
  );
  assert.deepEqual(recordCounts(env.directory), counts);
  await stop(control);
  const restored = await env.startControl(port);
  assert.deepEqual(await json(restored.base, `/api/threads/${first.thread.id}`), before);
  const restoredCreate = await json<Detail>(restored.base, '/api/threads', create);
  assert.equal(restoredCreate.thread.id, first.thread.id);
  assert.deepEqual(restoredCreate.posts[0], first.posts[0]);
  const replayedAfterRestart = await json<Post>(restored.base, endpoint, invitation);
  assert.deepEqual(replayedAfterRestart, invited);
  assert.deepEqual(recordCounts(env.directory), counts);
  const bruce = participantFor(before, invited);
  const resumed = await json<Post>(restored.base, endpoint, {
    clientId: randomUUID(),
    body: `@${bruce.name} 重启后继续。`,
  });
  assert.equal(queuedWork(resumed).sessionId, bruce.sessionId);
  assert.equal(queuedWork(resumed).sequence, 7);
  const after = await json<Detail>(restored.base, `/api/threads/${first.thread.id}`);
  assert.deepEqual(after.participants, before.participants);
  assert.equal(after.posts.length, 7);
  assert.deepEqual(await json(restored.base, '/api/agents'), registered);
});
