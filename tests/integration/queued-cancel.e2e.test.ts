import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crash, executionFixture, snapshot, work, type Work } from './execution-fixture.ts';
import { json, response, waitFor } from './helpers.ts';

test('只取消 B 排队项，重启后保留 A/C，原 B 名字之后沿原 Session 首次开工', async (t) => {
  const env = await executionFixture(t, 'queued-cancel-middle');
  await env.agent('runner', 'test/slow');
  const helper = await env.agent('helper');
  const created = await env.createThread('取消队列中的单项工作', '@runner A 先处理。', env.invite('runner'));
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const b = await env.post(created.thread.id, '@helper B 等待处理。', env.invite('helper'));
  const c = await env.post(created.thread.id, '@helper C 继续保留。', env.invite('helper'));
  const bWork = work(b);
  const cWork = work(c);
  const endpoint = `/api/threads/${created.thread.id}/works/${bWork.id}/cancel`;
  const cancelled = await json<Work>(env.control.base, endpoint, {});
  assert.equal(cancelled.id, bWork.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(await json<Work>(env.control.base, endpoint, {}), cancelled);
  const rejected = await response(
    env.control.base,
    `/api/threads/${created.thread.id}/works/${original.id}/cancel`,
    {},
  );
  assert.equal(rejected.status, 409, '已领取的工作不能伪装成控制面本地取消');
  const during = await env.detail(created.thread.id);
  assert.equal(work(during.posts[0]!).state, 'running');
  assert.equal(work(during.posts.find((post) => post.id === b.id)!).state, 'cancelled');
  assert.equal(work(during.posts.find((post) => post.id === c.id)!).state, 'queued');
  assert.equal(during.participants.length, 3);
  assert.ok(!env.runs().some((run) => run.workId === bWork.id));
  const unusedSession = env.sessions().find((session) => session.id === bWork.sessionId)!;
  assert.equal(unusedSession.registeredAgentId, helper.id);
  assert.equal(unusedSession.handle, undefined);
  assert.equal(unusedSession.lastPostSequence ?? 0, 0);
  assert.ok(!unusedSession.mayExist);
  await crash(env.control);
  await env.startControl(env.port, env.controlDatabase);
  assert.equal(work((await env.detail(created.thread.id)).posts.find((post) => post.id === b.id)!).state, 'cancelled');
  const first = await env.waitRun(
    original.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const third = await env.waitRun(
    cWork.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  assert.equal(first.id, started.id);
  assert.equal(first.dispatch.input, started.dispatch.input);
  assert.equal(env.runs().length, 2);
  assert.equal(env.commands().length, 2);
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [original.id, cWork.id],
  );
  assert.ok(!env.commands().some((command) => command.execution.sessionId === bWork.sessionId));
  assert.equal(env.sessions().find((session) => session.id === bWork.sessionId)?.handle, undefined);
  assert.ok(
    snapshot(third).posts.some((post) => post.id === b.id),
    '取消工作不删除原协作正文',
  );
  const later = await env.post(created.thread.id, `@${bWork.participantName} 现在请首次开始处理。`, {
    kind: 'participant',
    id: bWork.participantId,
  });
  assert.equal(work(later).participantId, bWork.participantId);
  assert.equal(work(later).sessionId, bWork.sessionId);
  const firstB = await env.waitRun(
    work(later).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  assert.equal(firstB.registeredAgentId, helper.id);
  assert.equal(firstB.dispatch.execution.agentId, bWork.participantId);
  assert.equal(firstB.dispatch.execution.sessionId, bWork.sessionId);
  assert.equal(firstB.dispatch.resume, undefined);
  assert.equal(firstB.backgroundFrom, 1);
  assert.ok(firstB.result?.handle?.nativeId);
  assert.notEqual(firstB.result.handle.nativeId, third.result?.handle?.nativeId);
  assert.ok(snapshot(firstB).posts.some((post) => post.id === b.id));
  assert.ok(snapshot(firstB).posts.some((post) => post.id === third.finalPostId));
  const final = await env.detail(created.thread.id);
  assert.equal(final.participants.length, 3);
  assert.equal(final.posts.length, 7);
  assert.equal(work(final.posts.find((post) => post.id === b.id)!).state, 'cancelled');
  assert.equal(final.posts.find((post) => post.id === b.id)!.body, b.body);
  assert.equal(final.posts.find((post) => post.id === firstB.finalPostId)!.author.id, bWork.participantId);
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [original.id, cWork.id, work(later).id],
  );
  assert.equal(env.commands().length, 3);
});

test('节点离线且工作区未就绪时取消，重启上线仍不派发，原名字以后可首次建原生会话', async (t) => {
  const env = await executionFixture(t, 'queued-cancel-offline');
  await env.agent('worker');
  const created = await env.createThread('离线队列取消', '@worker 先排队。', env.invite('worker'));
  const original = work(created.posts[0]!);
  assert.equal(created.workspaces[0]?.state, 'queued');
  assert.equal(env.runs().length, 0);
  const endpoint = `/api/threads/${created.thread.id}/works/${original.id}/cancel`;
  const cancelled = await json<Work>(env.control.base, endpoint, {});
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(await json<Work>(env.control.base, endpoint, {}), cancelled);
  const beforeRestart = await env.detail(created.thread.id);
  assert.equal(beforeRestart.posts.length, 1);
  assert.equal(beforeRestart.posts[0]!.body, created.posts[0]!.body);
  assert.equal(beforeRestart.participants.length, 1);
  assert.equal(beforeRestart.workspaces[0]?.state, 'queued');
  const session = env.sessions().find((session) => session.id === original.sessionId)!;
  assert.equal(session.handle, undefined);
  assert.equal(session.lastPostSequence ?? 0, 0);
  await crash(env.control);
  await env.startControl(env.port, env.controlDatabase);
  const node = await env.startNode();
  const prepared = await waitFor(async () => {
    const detail = await env.detail(created.thread.id);
    return detail.workspaces[0]?.state === 'ready' ? detail : undefined;
  }, 'cancelled Thread still prepares its independent workspace after reconnect');
  assert.equal(work(prepared.posts[0]!).state, 'cancelled');
  assert.equal(prepared.posts.length, 1);
  assert.equal(env.runs().length, 0);
  assert.equal(env.commands().length, 0, '已取消项即使节点恢复也不能提交输入');
  assert.equal(env.sessions().find((session) => session.id === original.sessionId)?.handle, undefined);
  const later = await env.post(created.thread.id, `@${original.participantName} 现在首次开始。`, {
    kind: 'participant',
    id: original.participantId,
  });
  const completed = await env.waitRun(
    work(later).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  assert.equal(completed.dispatch.execution.sessionId, original.sessionId);
  assert.equal(completed.dispatch.execution.agentId, original.participantId);
  assert.equal(completed.dispatch.resume, undefined);
  assert.equal(completed.backgroundFrom, 1);
  assert.ok(completed.result?.handle?.nativeId);
  assert.deepEqual(
    snapshot(completed).posts.map((post) => post.id),
    [created.posts[0]!.id, later.id],
  );
  const final = await env.detail(created.thread.id);
  assert.equal(final.participants.length, 1);
  assert.equal(final.posts.length, 3);
  assert.equal(work(final.posts[0]!).state, 'cancelled');
  assert.equal(work(final.posts[1]!).state, 'completed');
  assert.equal(final.posts[2]!.id, completed.finalPostId);
  assert.equal(final.posts[2]!.body, completed.result!.output);
  assert.equal(env.runs().length, 1);
  assert.equal(env.commands().length, 1);
});
