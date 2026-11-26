import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crash, executionFixture, work } from './execution-fixture.ts';
import { stop, waitFor } from './helpers.ts';

test('应用在活动中退出后保留已接受事实，结果待核实且不会重跑', async (t) => {
  const env = await executionFixture(t, 'execution-node-unknown');
  await env.agent('runner', 'test/wait');
  const node = env.app;
  const created = await env.createThread('等待执行状态核实', '@runner 保持本轮活动。', env.invite('runner'));
  const firstWork = work(created.posts[0]!);
  const started = await env.waitRun(firstWork.id, (run) => run.started && !run.result, node);
  const originalHandle = env.sessions().find((session) => session.id === firstWork.sessionId)!.handle;
  assert.ok(originalHandle);
  await waitFor(
    async () =>
      env
        .commands()
        .find(
          (command) => command.commandId === started.dispatch.commandId && command.receipt.admission === 'accepted',
        ),
    'runtime persisted input acceptance',
  );
  await crash(node);
  const restarted = await env.startApp();
  const queued = await env.post(created.thread.id, `@${firstWork.threadAgentName} 核实后再处理。`, {
    kind: 'thread_agent',
    id: firstWork.threadAgentId,
  });
  const unresolved = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'unknown' && run.capacityHeld && run.threadHeld,
    restarted,
  );
  assert.equal(unresolved.id, started.id);
  assert.equal(unresolved.dispatch.input, started.dispatch.input);
  assert.equal(unresolved.result, undefined);
  assert.equal(unresolved.inputAccepted, true);
  const command = env.commands().find((entry) => entry.commandId === started.dispatch.commandId)!;
  assert.equal(command.receipt.admission, 'accepted');
  assert.ok(command.issues?.some((issue) => issue.phase === 'observe' && issue.failure.code === 'executor_restarted'));
  assert.equal(env.commands().length, 1);
  assert.equal(env.runs().length, 1);
  assert.equal(
    env.sessions().find((session) => session.id === firstWork.sessionId)!.handle?.nativeId,
    originalHandle.nativeId,
  );
  const detail = await env.detail(created.thread.id);
  assert.equal(work(detail.posts[0]!).state, 'unknown');
  assert.equal(work(detail.posts.find((post) => post.id === queued.id)!).state, 'queued');
  assert.ok(detail.posts.every((post) => post.author.kind === 'user'));
});

test('fake 进程重启丢失原生历史时接续明确失败，保留原句柄且不沿旧名字创建新会话', async (t) => {
  const env = await executionFixture(t, 'execution-native-missing');
  await env.agent('runner', 'test/fail-once');
  const node = env.app;
  const created = await env.createThread('原生历史已不可恢复', '@runner 先完成首次失败。', env.invite('runner'));
  const firstWork = work(created.posts[0]!);
  const failed = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'failed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  const originalHandle = failed.result!.handle!;
  assert.ok(originalHandle.nativeId);
  await stop(node);
  const restarted = await env.startApp();
  const continuation = await env.post(created.thread.id, `@${firstWork.threadAgentName} 使用原会话继续。`, {
    kind: 'thread_agent',
    id: firstWork.threadAgentId,
  });
  const resumed = await env.waitRun(
    work(continuation).id,
    (run) => run.state === 'failed' && !run.capacityHeld && !run.threadHeld,
    restarted,
  );
  assert.equal(resumed.dispatch.execution.sessionId, firstWork.sessionId);
  assert.equal(resumed.dispatch.resume?.nativeId, originalHandle.nativeId);
  assert.ok(resumed.failure?.message || resumed.result?.failure?.message);
  assert.equal(resumed.inputAccepted, false);
  assert.equal(resumed.result, undefined);
  assert.equal(env.commands().length, 2);
  const attempt = env.commands().find((command) => command.commandId === resumed.dispatch.commandId)!;
  assert.equal(attempt.receipt.admission, 'rejected');
  assert.equal(attempt.result, undefined);
  assert.equal(
    env.sessions().find((session) => session.id === firstWork.sessionId)!.handle?.nativeId,
    originalHandle.nativeId,
  );
  const detail = await env.detail(created.thread.id);
  assert.equal(detail.threadAgents.length, 1);
  assert.equal(detail.threadAgents[0]!.sessionId, firstWork.sessionId);
  assert.equal(work(detail.posts[1]!).state, 'failed');
  assert.ok(detail.posts.every((post) => post.author.kind === 'user'));
  await env.agent('helper');
  const fresh = await env.post(created.thread.id, '@helper 另行邀请新会话处理。', env.invite('helper'));
  const freshRun = await env.waitRun(
    work(fresh).id,
    (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
    restarted,
  );
  assert.notEqual(freshRun.dispatch.execution.sessionId, firstWork.sessionId);
  assert.notEqual(freshRun.result?.handle?.nativeId, originalHandle.nativeId);
  assert.equal(
    env.sessions().find((session) => session.id === firstWork.sessionId)!.handle?.nativeId,
    originalHandle.nativeId,
  );
  assert.equal((await env.detail(created.thread.id)).threadAgents.length, 2);
});
