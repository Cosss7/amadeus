import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { crash, executionFixture, work } from './execution-fixture.ts';
import { stop, waitFor } from './helpers.ts';

function outboxCount(filename: string): number {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    return Number(database.prepare('select count(*) as count from outbox').get()!.count);
  } finally {
    database.close();
  }
}

test('控制面中断期间完成的结果补传后只发布一次，保留原执行并接续同 Thread 后续工作', async (t) => {
  const env = await executionFixture(t, 'execution-control-recovery');
  await env.agent('runner', 'test/slow');
  const node = await env.startNode();
  const created = await env.createThread(
    '执行过程中重启控制面',
    '@runner 执行一次并保留原结果。',
    env.invite('runner'),
  );
  const firstWork = work(created.posts[0]!);
  const queued = await env.post(created.thread.id, `@${firstWork.participantName} 等前一项结束后继续。`, {
    kind: 'participant',
    id: firstWork.participantId,
  });
  const started = await env.waitRun(firstWork.id, (run) => run.started && !run.result, node);
  const originalHandle = env.sessions().find((session) => session.id === firstWork.sessionId)!.handle;
  assert.ok(originalHandle);
  await crash(env.control);
  await waitFor(
    async () =>
      env
        .commands()
        .find((command) => command.commandId === started.dispatch.commandId && command.result?.state === 'completed'),
    'node completed while control plane was offline',
  );
  assert.ok(outboxCount(env.nodeDatabase) > 0, '控制面不可用时执行事实不能被直接删除');
  const restarted = await env.startControl(env.port, env.controlDatabase);
  assert.equal(restarted.base, env.control.base);
  const restored = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  assert.equal(restored.id, started.id);
  assert.equal(restored.dispatch.commandId, started.dispatch.commandId);
  assert.equal(restored.dispatch.input, started.dispatch.input);
  assert.equal(restored.result?.handle?.nativeId, originalHandle.nativeId);
  const continued = await env.waitRun(
    work(queued).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  assert.equal(continued.dispatch.resume?.nativeId, originalHandle.nativeId);
  assert.equal(continued.result?.handle?.nativeId, originalHandle.nativeId);
  assert.equal(env.commands().filter((command) => command.commandId === started.dispatch.commandId).length, 1);
  assert.equal(env.commands().length, 2);
  assert.equal(env.runs().length, 2);
  const detail = await env.detail(created.thread.id);
  assert.equal(detail.posts.length, 4);
  assert.equal(work(detail.posts[0]!).state, 'completed');
  assert.equal(work(detail.posts.find((post) => post.id === queued.id)!).state, 'completed');
  const replies = detail.posts.filter((post) => post.author.kind === 'agent');
  assert.equal(replies.length, 2);
  assert.equal(new Set(replies.map((post) => post.id)).size, 2);
  assert.deepEqual(
    replies.map((post) => post.body),
    [restored.result!.output, continued.result!.output],
  );
  assert.ok(replies.every((post) => post.author.id === firstWork.participantId));
});

test('节点在活动中退出后保持 unknown，不重跑原命令或以新实例替换尚未核实的会话', async (t) => {
  const env = await executionFixture(t, 'execution-node-unknown');
  await env.agent('runner', 'test/wait');
  const node = await env.startNode();
  const created = await env.createThread('等待执行状态核实', '@runner 保持本轮活动。', env.invite('runner'));
  const firstWork = work(created.posts[0]!);
  const started = await env.waitRun(firstWork.id, (run) => run.started && !run.result, node);
  const originalHandle = env.sessions().find((session) => session.id === firstWork.sessionId)!.handle;
  assert.ok(originalHandle);
  await crash(node);
  await waitFor(
    async () => env.runs().find((run) => run.id === started.id && run.state === 'unknown'),
    'control plane marks disconnected activity unknown',
  );
  const queued = await env.post(created.thread.id, `@${firstWork.participantName} 核实后再处理。`, {
    kind: 'participant',
    id: firstWork.participantId,
  });
  const restarted = await env.startNode();
  const unresolved = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'unknown' && run.nodeHeld && run.threadHeld,
    restarted,
  );
  assert.equal(unresolved.id, started.id);
  assert.equal(unresolved.dispatch.input, started.dispatch.input);
  assert.equal(unresolved.result, undefined);
  await waitFor(
    async () =>
      env
        .commands()
        .find((command) => command.commandId === started.dispatch.commandId && command.receipt.admission === 'unknown'),
    'node startup persists prior acceptance as unknown',
  );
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
  const node = await env.startNode();
  const created = await env.createThread('原生历史已不可恢复', '@runner 先完成首次失败。', env.invite('runner'));
  const firstWork = work(created.posts[0]!);
  const failed = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'failed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const originalHandle = failed.result!.handle!;
  assert.ok(originalHandle.nativeId);
  await stop(node);
  const restarted = await env.startNode();
  const continuation = await env.post(created.thread.id, `@${firstWork.participantName} 使用原会话继续。`, {
    kind: 'participant',
    id: firstWork.participantId,
  });
  const resumed = await env.waitRun(
    work(continuation).id,
    (run) => run.state === 'failed' && !run.nodeHeld && !run.threadHeld,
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
  assert.equal(detail.participants.length, 1);
  assert.equal(detail.participants[0]!.sessionId, firstWork.sessionId);
  assert.equal(work(detail.posts[1]!).state, 'failed');
  assert.ok(detail.posts.every((post) => post.author.kind === 'user'));
  await env.agent('helper');
  const fresh = await env.post(created.thread.id, '@helper 另行邀请新会话处理。', env.invite('helper'));
  const freshRun = await env.waitRun(
    work(fresh).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    restarted,
  );
  assert.notEqual(freshRun.dispatch.execution.sessionId, firstWork.sessionId);
  assert.notEqual(freshRun.result?.handle?.nativeId, originalHandle.nativeId);
  assert.equal(
    env.sessions().find((session) => session.id === firstWork.sessionId)!.handle?.nativeId,
    originalHandle.nativeId,
  );
  assert.equal((await env.detail(created.thread.id)).participants.length, 2);
});
