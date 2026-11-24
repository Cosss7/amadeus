import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionFixture, snapshot, work, type Work } from './execution-fixture.ts';
import { json, response } from './helpers.ts';

test('只取消 B 排队项，保留 A/C，原 B 名字之后沿原 Session 首次开工', async (t) => {
  const env = await executionFixture(t, 'queued-cancel-middle');
  await env.agent('runner', 'test/slow');
  const helper = await env.agent('helper');
  const created = await env.createThread('取消队列中的单项工作', '@runner A 先处理。', env.invite('runner'));
  const original = work(created.posts[0]!);
  const node = env.app;
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const b = await env.post(created.thread.id, '@helper B 等待处理。', env.invite('helper'));
  const c = await env.post(created.thread.id, '@helper C 继续保留。', env.invite('helper'));
  const bWork = work(b);
  const cWork = work(c);
  const endpoint = `/api/threads/${created.thread.id}/works/${bWork.id}/cancel`;
  const cancelled = await json<Work>(env.app.base, endpoint, {});
  assert.equal(cancelled.id, bWork.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(await json<Work>(env.app.base, endpoint, {}), cancelled);
  const rejected = await response(env.app.base, `/api/threads/${created.thread.id}/works/${original.id}/cancel`, {});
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
