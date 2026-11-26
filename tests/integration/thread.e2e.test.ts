import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { configureRouterAgent, fixture, freePort, json, response, stop } from './helpers.ts';

interface Project {
  id: string;
  name: string;
  createdAt: string;
}
interface Author {
  kind: 'user';
  id: string;
  name: string;
}
interface Post {
  id: string;
  threadId: string;
  sequence: number;
  author: Author;
  body: string;
  createdAt: string;
}
interface Thread {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
}
interface Detail {
  thread: Thread;
  project: Project;
  posts: Post[];
}
interface Summary extends Thread {
  projectName: string;
  lastPost: { id: string; excerpt: string; author: Author; createdAt: string };
}

async function createProject(app: { base: string; nodeId: string }, directory: string, name = 'Thread 项目') {
  await configureRouterAgent(app.base);
  const repository = path.join(directory, randomUUID());
  mkdirSync(repository);
  return json<Project>(app.base, '/api/projects', {
    name,
    path: repository,
  });
}

test('Thread 与首条 Post 同时创建，失败不残留记录，普通正文保留段落和代码', async (t) => {
  const env = fixture(t, 'thread-validation');
  const control = await env.startApp(await freePort());
  const user = { kind: 'user', id: control.user.userId, name: control.user.displayName };
  const project = await createProject(control, env.directory);
  const clientId = randomUUID();
  const input = { clientId, projectId: project.id, title: '项目背景', body: '普通交流' };
  const invalid = [
    { body: { ...input, clientId: '' }, status: 400 },
    { body: { ...input, title: ' \n ' }, status: 400 },
    { body: { ...input, body: ' \n\t' }, status: 400 },
    { body: { ...input, projectId: '' }, status: 400 },
    { body: { ...input, projectId: 'missing-project' }, status: 404 },
    { body: { ...input, mention: { kind: 'thread_agent', id: 'cannot-start' } }, status: 400 },
    { body: { ...input, mention: { kind: 'registered_agent', id: '' } }, status: 400 },
  ];
  for (const entry of invalid) {
    const result = await response(control.base, '/api/threads', entry.body);
    assert.equal(result.status, entry.status, JSON.stringify(entry.body));
    const error = (await result.json()) as { error: { message: string } };
    assert.ok(error.error.message.trim());
    assert.deepEqual(await json(control.base, '/api/threads'), []);
  }
  const body =
    '背景第一段。\n\n第二段。\n\n- 第一项\n- 第二项\n\n联系 dev@example.com，示例 `@dsh`。\n\n```text\n@helper\n```';
  const created = await json<Detail>(control.base, '/api/threads', { ...input, body });
  assert.equal(created.thread.title, input.title);
  assert.equal(created.thread.projectId, project.id);
  assert.deepEqual(created.project, project);
  assert.equal(created.posts.length, 1);
  assert.equal(created.posts[0]?.threadId, created.thread.id);
  assert.equal(created.posts[0]?.body, body);
  assert.equal(created.posts[0]?.sequence, 1);
  assert.deepEqual(created.posts[0]?.author, user);
  assert.ok(Number.isFinite(Date.parse(created.posts[0]!.createdAt)));
  const endpoint = `/api/threads/${created.thread.id}/posts`;
  const replyId = randomUUID();
  for (const reply of [
    { clientId: '', body: '普通回复' },
    { clientId: replyId, body: ' \n ' },
    { clientId: replyId, body: '开始接续', mention: { kind: 'unknown', id: 'missing' } },
  ]) {
    assert.equal((await response(control.base, endpoint, reply)).status, 400);
    assert.deepEqual((await json<Detail>(control.base, `/api/threads/${created.thread.id}`)).posts, created.posts);
  }
  const accepted = await json<Post>(control.base, endpoint, {
    clientId: replyId,
    body: '示例 `@dsh` 和邮箱 dev@example.com 都属于普通内容。',
  });
  assert.equal(accepted.sequence, 2);
  assert.deepEqual(accepted.author, user);
  assert.equal((await response(control.base, '/api/threads/missing-thread')).status, 404);
  assert.equal(
    (await response(control.base, '/api/threads/missing-thread/posts', { clientId: randomUUID(), body: '普通回复' }))
      .status,
    404,
  );
});

test('创建与发帖以 clientId 去重，内容冲突被拒绝，新操作的相同正文仍形成新 Post', async (t) => {
  const env = fixture(t, 'thread-idempotency');
  const control = await env.startApp(await freePort());
  const project = await createProject(control, env.directory);
  const create = { clientId: randomUUID(), title: '重复提交', projectId: project.id, body: '背景' };
  const [first, repeated] = await Promise.all([
    json<Detail>(control.base, '/api/threads', create),
    json<Detail>(control.base, '/api/threads', create),
  ]);
  assert.equal(first.thread.id, repeated.thread.id);
  assert.deepEqual(first.posts, repeated.posts);
  assert.equal(first.posts.length, 1);
  assert.equal((await json<Summary[]>(control.base, '/api/threads')).length, 1);
  assert.equal(
    (await response(control.base, '/api/threads', { ...create, title: '同一次操作的其他内容' })).status,
    409,
  );
  const endpoint = `/api/threads/${first.thread.id}/posts`;
  const reply = { clientId: randomUUID(), body: '这是一条普通回复。' };
  const [saved, replayed] = await Promise.all([
    json<Post>(control.base, endpoint, reply),
    json<Post>(control.base, endpoint, reply),
  ]);
  assert.deepEqual(saved, replayed);
  assert.equal(saved.sequence, 2);
  const separate = await json<Post>(control.base, endpoint, { ...reply, clientId: randomUUID() });
  assert.notEqual(separate.id, saved.id);
  assert.equal(separate.body, saved.body);
  assert.equal(separate.sequence, 3);
  assert.equal((await response(control.base, endpoint, { ...reply, body: '试图覆盖已发布内容' })).status, 409);
  const detail = await json<Detail>(control.base, `/api/threads/${first.thread.id}`);
  assert.deepEqual(
    detail.posts.map((post) => post.id),
    [first.posts[0]!.id, saved.id, separate.id],
  );
  const distinctThread = await json<Detail>(control.base, '/api/threads', { ...create, clientId: randomUUID() });
  assert.notEqual(distinctThread.thread.id, first.thread.id);
  assert.equal((await json<Summary[]>(control.base, '/api/threads')).length, 2);
});

test('列表按最近正式 Post 排序，进程重启后可直接读取 Thread 并继续发帖', async (t) => {
  const env = fixture(t, 'thread-persistence');
  const port = await freePort();
  const control = await env.startApp(port);
  const user = { kind: 'user', id: control.user.userId, name: control.user.displayName };
  const firstProject = await createProject(control, env.directory, '甲项目');
  const secondProject = await createProject(control, env.directory, '乙项目');
  const first = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: firstProject.id,
    title: '先创建的 Thread',
    body: '第一条背景',
  });
  const second = await json<Detail>(control.base, '/api/threads', {
    clientId: randomUUID(),
    projectId: secondProject.id,
    title: '后创建的 Thread',
    body: '第二条背景',
  });
  const initial = await json<Summary[]>(control.base, '/api/threads');
  assert.deepEqual(
    initial.map((thread) => thread.id),
    [second.thread.id, first.thread.id],
  );
  assert.deepEqual(
    initial.map((thread) => thread.projectName),
    ['乙项目', '甲项目'],
  );
  const reply = await json<Post>(control.base, `/api/threads/${first.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '补充第一条 Thread 的背景。',
  });
  const ordered = await json<Summary[]>(control.base, '/api/threads');
  assert.deepEqual(
    ordered.map((thread) => thread.id),
    [first.thread.id, second.thread.id],
  );
  assert.equal(ordered[0]?.lastPost.id, reply.id);
  assert.equal(ordered[0]?.lastPost.createdAt, reply.createdAt);
  assert.deepEqual(ordered[0]?.lastPost.author, user);
  assert.equal(ordered[0]?.lastPost.excerpt, reply.body);
  await stop(control);
  const restored = await env.startApp(port);
  assert.deepEqual(await json(restored.base, '/api/threads'), ordered);
  const reopened = await json<Detail>(restored.base, `/api/threads/${first.thread.id}`);
  assert.deepEqual(reopened.thread, first.thread);
  assert.deepEqual(reopened.project, firstProject);
  assert.deepEqual(reopened.posts, [...first.posts, reply]);
  const continued = await json<Post>(restored.base, `/api/threads/${first.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '重启后继续补充。',
  });
  assert.equal(continued.sequence, 3);
  assert.deepEqual((await json<Detail>(restored.base, `/api/threads/${first.thread.id}`)).posts, [
    ...reopened.posts,
    continued,
  ]);
});
