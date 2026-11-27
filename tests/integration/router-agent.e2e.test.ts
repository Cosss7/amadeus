import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import {
  executionFixture,
  readBodies,
  work,
  type Detail,
  type Post,
  type Run,
  type Work,
} from './execution-fixture.ts';
import { configureRouterAgent, fixture, freePort, json, response, stop, waitFor, type RouterAgent } from './helpers.ts';

test('Christina 从不同 Thread 接续同项目会话，只接收触发帖并在原 Thread 回复', async (t) => {
  const env = fixture(t, 'router-agent');
  const database = path.join(env.directory, 'projects.db');
  const start = async () => env.startApp(await freePort(), database, { maxConcurrent: 2 });
  const initial = await start();
  const { routerAgent } = await json<{ routerAgent: RouterAgent }>(initial.base, '/api/state');
  assert.equal(routerAgent.name, 'Christina');
  assert.equal(routerAgent.config, undefined);
  const projectBody = { name: '甲项目', path: env.directory };
  const rejected = await response(initial.base, '/api/projects', projectBody);
  assert.equal((await rejected.json()).error.code, 'router_agent_required');
  assert.deepEqual(await json(initial.base, '/api/projects'), []);

  const config = { engineId: 'fake', model: 'test/slow' };
  assert.deepEqual(await configureRouterAgent(initial.base, config), { ...routerAgent, config });
  assert.deepEqual(await json(initial.base, '/api/agents'), []);
  await stop(initial);
  const { base } = await start();
  const restored = await json<{ routerAgent: RouterAgent }>(base, '/api/state');
  assert.deepEqual(restored.routerAgent, { ...routerAgent, config });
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
      assert.equal(finished.workspace, undefined);
      assert.equal(finished.posts.at(-1)?.author.id, routerAgent.id);
      assert.equal(finished.posts.at(-1)?.author.name, routerAgent.name);

      const run = readBodies<Run>(database, 'execution_run').find((attempt) => attempt.workId === work(post).id);
      assert.ok(run);
      assert.equal(run.threadId, thread.id);
      assert.equal(run.registeredAgentId, undefined);
      assert.equal(run.dispatch.config.engineId, config.engineId);
      assert.equal(run.dispatch.config.model, config.model);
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

test('Christina 仅在自身有未结算工作时阻止更换执行配置', async (t) => {
  const env = await executionFixture(t, 'router-registration-change', {
    maxConcurrent: 2,
    routerModel: 'old-router',
    registerDsh: true,
  });
  await env.agent('runner', 'test/wait');
  const worker = await env.createThread('Worker 保持运行', '保持运行', env.invite('runner'));
  const workerID = work(worker.posts[0]!).id;
  await env.waitRun(workerID, (run) => run.started && !run.result, env.app);
  const oldRouter = env.allRuns().find((run) => run.dispatch.config.role === 'router');
  assert.ok(oldRouter);
  assert.equal(oldRouter.dispatch.config.model, 'old-router');

  const offlineConfig = { engineId: 'dsh', model: 'offline-model', options: { reasoningEffort: 'high' } };
  const invalid = await response(
    env.app.base,
    '/api/router-agent',
    { ...offlineConfig, options: { profile: 'sdk' } },
    'PUT',
  );
  assert.equal(invalid.status, 400);
  assert.deepEqual((await configureRouterAgent(env.app.base, offlineConfig)).config, offlineConfig);
  assert.equal(work((await env.detail(worker.thread.id)).posts[0]!).state, 'running');
  await stop(env.app);
  const restarted = await env.startApp();
  const { base } = restarted;

  await env.agent('helper', 'worker-model');
  const fallback = await env.createThread('首轮准备不可用', '按触发帖开始', env.invite('helper'));
  const fallbackWork = await env.waitRun(work(fallback.posts[0]!).id, (run) => run.state === 'completed', restarted);
  assert.equal(fallbackWork.dispatch.config.model, 'worker-model');
  assert.deepEqual(
    env
      .allRuns()
      .filter((run) => run.threadId === fallback.thread.id)
      .map((run) => run.id),
    [fallbackWork.id],
    'Router 引擎不可用时跳过首轮准备，Worker 仍可执行',
  );

  const mention = { kind: 'router_agent', id: env.routerAgent.id } as const;
  const waiting = await env.createThread('等待 Christina 的引擎', '请处理', mention);
  const waitingWork = work(waiting.posts[0]!);
  assert.equal(waitingWork.state, 'queued');

  const newConfig = { engineId: 'fake', model: 'new-router' };
  const conflict = await response(base, '/api/router-agent', newConfig, 'PUT');
  assert.equal(conflict.status, 409);
  const unchanged = await fetch(`${base}/api/router-agent`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: String.raw`{"engineId":"dsh","model":"offline-model","options":{"reasoningEffort":"\u0068igh"}}`,
  });
  assert.equal(unchanged.status, 200);
  assert.deepEqual(((await unchanged.json()) as RouterAgent).config, offlineConfig);
  const cancelled = await json<Work>(base, `/api/threads/${waiting.thread.id}/works/${waitingWork.id}/cancel`, {});
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual((await configureRouterAgent(base, newConfig)).config, newConfig);

  const trigger = await env.post(waiting.thread.id, '用新配置处理', mention);
  const run = await waitFor(async () => {
    return env.allRuns().find((attempt) => attempt.workId === work(trigger).id && attempt.state === 'completed');
  }, 'Christina completes with new execution configuration');
  assert.equal(run.dispatch.config.model, 'new-router');
  assert.notEqual(run.dispatch.execution.sessionId, oldRouter.dispatch.execution.sessionId);
  assert.equal(run.dispatch.resume, undefined);

  await configureRouterAgent(base, newConfig);
  const continued = await env.post(waiting.thread.id, '保持当前会话', mention);
  assert.equal(work(continued).sessionId, run.dispatch.execution.sessionId);
  const history = await env.detail(waiting.thread.id);
  assert.equal(work(history.posts.find((post) => post.id === waiting.posts[0]!.id)!).state, 'cancelled');
  assert.ok(history.posts.some((post) => post.author.id === env.routerAgent.id));
});
