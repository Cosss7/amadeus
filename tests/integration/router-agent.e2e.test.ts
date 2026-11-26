import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { readBodies, work, type Detail, type Post, type Run } from './execution-fixture.ts';
import { configureRouterAgent, fixture, freePort, json, response, waitFor } from './helpers.ts';

test('Christina 从不同 Thread 接续同项目会话，只接收触发帖并在原 Thread 回复', async (t) => {
  const env = fixture(t, 'router-agent');
  const database = path.join(env.directory, 'projects.db');
  const { base } = await env.startApp(await freePort(), database, { maxConcurrent: 2 });
  const { routerAgent } = await json<{ routerAgent: { id: string; name: string; registeredAgentId?: string } }>(
    base,
    '/api/state',
  );
  assert.equal(routerAgent.name, 'Christina');
  assert.equal(routerAgent.registeredAgentId, undefined);
  const projectBody = { name: '甲项目', path: env.directory };
  const rejected = await response(base, '/api/projects', projectBody);
  assert.equal((await rejected.json()).error.code, 'router_agent_required');
  assert.deepEqual(await json(base, '/api/projects'), []);

  const registered = await json<{ id: string }>(base, '/api/agents', {
    name: 'router-model',
    engineId: 'fake',
    model: 'test/slow',
  });
  await configureRouterAgent(base, registered);
  const app = await json<{ id: string }>(base, '/api/projects', projectBody);
  const otherApp = await json<{ id: string }>(base, '/api/projects', { ...projectBody, name: '乙项目' });
  const mention = { kind: 'router_agent', id: routerAgent.id };
  const create = (projectId: string, title: string, mentionsRouter: boolean) =>
    json<Detail>(base, '/api/threads', {
      clientId: randomUUID(),
      projectId,
      title,
      body: title,
      mention: mentionsRouter ? mention : undefined,
    });
  const second = await create(app.id, '需要按需读取的历史', false);
  const first = await create(app.id, '首帖提及 Christina', true);
  const followup = await json<Post>(base, `/api/threads/${second.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '在另一条 Thread 接续',
    mention,
  });
  const other = await create(otherApp.id, '另一项目', true);

  const results = await Promise.all(
    [
      { thread: first.thread, post: first.posts[0]! },
      { thread: second.thread, post: followup },
      { thread: other.thread, post: other.posts[0]! },
    ].map(async ({ thread, post }) => {
      const finished = await waitFor(async () => {
        const detail = await json<Detail>(base, `/api/threads/${thread.id}`);
        const published = detail.posts.find((entry) => entry.id === post.id);
        assert.ok(published);
        const current = work(published);
        assert.notEqual(current.state, 'failed', JSON.stringify(current.failure));
        return current.state === 'completed' ? detail : undefined;
      }, `Router reply to ${thread.id}`);
      assert.deepEqual(finished.threadAgents, []);
      assert.deepEqual(finished.workspaces, []);
      assert.equal(finished.posts.at(-1)?.author.id, routerAgent.id);
      assert.equal(finished.posts.at(-1)?.author.name, routerAgent.name);

      const run = readBodies<Run>(database, 'execution_run').find((attempt) => attempt.workId === work(post).id);
      assert.ok(run);
      assert.equal(run.threadId, thread.id);
      assert.equal(run.registeredAgentId, registered.id);
      assert.equal(run.dispatch.workspace, undefined);
      const input = JSON.parse(run.dispatch.input);
      assert.equal(input.triggerPost.id, post.id);
      assert.equal(Object.hasOwn(input, 'posts'), false);
      assert.ok(run.result?.handle?.nativeId);
      return run;
    }),
  );
  const [firstRun, followupRun, otherRun] = results;
  assert.equal(firstRun?.dispatch.execution.sessionId, followupRun?.dispatch.execution.sessionId);
  assert.equal(firstRun?.result?.handle?.nativeId, followupRun?.dispatch.resume?.nativeId);
  assert.notEqual(firstRun?.dispatch.execution.sessionId, otherRun?.dispatch.execution.sessionId);
  assert.equal(otherRun?.dispatch.resume, undefined);
});
