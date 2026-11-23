import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crash, executionFixture, snapshot, work, type Run } from './execution-fixture.ts';
import { waitFor, type RunningProcess } from './helpers.ts';

type Environment = Awaited<ReturnType<typeof executionFixture>>;

async function complete(env: Environment, threadId: string, expectedRuns: number, node: RunningProcess) {
  return waitFor(
    async () => {
      if (node.failure()) throw node.failure();
      if (node.child.exitCode !== null || node.child.signalCode !== null) throw new Error(node.log());
      const detail = await env.detail(threadId);
      const runs = env.runs().filter((run) => run.threadId === threadId);
      return runs.length === expectedRuns &&
        runs.every((run) => !run.nodeHeld && !run.threadHeld) &&
        detail.posts.every((post) => !post.work || post.work.state === 'completed')
        ? detail
        : undefined;
    },
    () => `Publication did not complete: ${JSON.stringify(env.runs())}\n${node.log()}`,
    20000,
  );
}

function corrections(runs: Run[], workId: string) {
  const attempts = runs.filter((run) => run.workId === workId);
  assert.equal(attempts.length, 3, '两次发布错误只应继续原 Work 两次');
  assert.equal(new Set(attempts.map((run) => run.id)).size, 3);
  assert.equal(new Set(attempts.map((run) => run.dispatch.execution.activityId)).size, 3);
  assert.equal(new Set(attempts.map((run) => run.dispatch.execution.sessionId)).size, 1);
  assert.equal(new Set(attempts.map((run) => run.result!.handle!.nativeId)).size, 1);
  assert.equal(new Set(attempts.map((run) => run.instanceId)).size, 3);
  assert.ok(attempts[0]!.publicationFailure?.message);
  assert.ok(attempts[1]!.publicationFailure?.message);
  assert.ok(!attempts[0]!.finalPostId && !attempts[1]!.finalPostId);
  assert.ok(attempts[2]!.finalPostId);
  assert.equal(attempts[2]!.publicationFailure, undefined);
  for (let index = 1; index < attempts.length; index++) {
    const prior = attempts[index - 1]!;
    const current = attempts[index]!;
    assert.equal(current.feedbackFor, prior.id);
    assert.equal(current.dispatch.resume?.nativeId, prior.result!.handle!.nativeId);
    assert.equal(snapshot(current).triggerPost.id, snapshot(attempts[0]!).triggerPost.id);
    const error = snapshot(current).publicationError;
    assert.ok(error);
    assert.equal(error.runId, prior.id);
    assert.equal(error.code, prior.publicationFailure!.code);
    assert.equal(error.message, prior.publicationFailure!.message);
    assert.ok(error.instruction.trim());
  }
  return attempts;
}

test('合法 Agent Post 交接会邀请新参与者，并通过临时名回交原 native 会话', async (t) => {
  const env = await executionFixture(t, 'publication-handoff');
  const runner = await env.agent('runner', 'test/handoff/helper');
  const helper = await env.agent('helper', 'test/handoff-author');
  const created = await env.createThread('Agent 之间持续交接', '@runner 开始协作。', env.invite('runner'));
  const node = await env.startNode();
  const final = await complete(env, created.thread.id, 3, node);
  assert.equal(final.participants.length, 2);
  assert.equal(final.posts.length, 4);
  assert.equal(final.posts[0]!.author.kind, 'user');
  const source = final.participants.find((participant) => participant.registeredAgentId === runner.id)!;
  const target = final.participants.find((participant) => participant.registeredAgentId === helper.id)!;
  assert.deepEqual(
    final.posts.slice(1).map((post) => post.author.id),
    [source.id, target.id, source.id],
  );
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [work(final.posts[0]!).id, work(final.posts[1]!).id, work(final.posts[2]!).id],
  );
  const runs = env.runs();
  assert.notEqual(runs[0]!.result!.handle!.nativeId, runs[1]!.result!.handle!.nativeId);
  assert.equal(runs[2]!.result!.handle!.nativeId, runs[0]!.result!.handle!.nativeId);
  assert.equal(runs[2]!.dispatch.execution.sessionId, source.sessionId);
  assert.equal(runs[2]!.dispatch.resume!.nativeId, runs[0]!.result!.handle!.nativeId);
  assert.deepEqual(
    runs.map((run) => run.finalPostId),
    final.posts.slice(1).map((post) => post.id),
  );
  assert.deepEqual(
    final.posts.slice(1).map((post) => post.body),
    runs.map((run) => run.result!.output),
  );
  assert.ok(snapshot(runs[1]!).posts.some((post) => post.id === final.posts[1]!.id));
  assert.ok(snapshot(runs[2]!).posts.some((post) => post.id === final.posts[2]!.id));
  assert.equal(work(final.posts[1]!).participantId, target.id);
  assert.equal(work(final.posts[2]!).participantId, source.id);
  assert.equal(env.commands().length, 3);
  assert.ok(env.commands().every((command) => command.workspace?.cwd === final.workspaces[0]!.cwd));
});

test('两次非法最终回复反馈原会话，修正期间不发布正文或放行队列，合法后依次工作', async (t) => {
  const env = await executionFixture(t, 'publication-corrections');
  await env.agent('editor', 'test/correct-twice');
  await env.agent('helper');
  const created = await env.createThread('原会话修正最终回复', '@editor 按协作规则回复。', env.invite('editor'));
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const ordinary = await env.post(created.thread.id, '第一轮期间补充：保留这条普通背景。');
  const queued = await env.post(created.thread.id, '@helper 等前一项真正完成后继续。', env.invite('helper'));
  const rejected = await env.waitRun(original.id, (run) => Boolean(run.publicationFailure), node);
  const feedback = await env.waitRun(
    original.id,
    (run) => run.feedbackFor === rejected.id && run.started && !run.result,
    node,
  );
  const during = await env.detail(created.thread.id);
  assert.equal(during.posts.length, 3, '被拒绝的回复不应成为正式 Post');
  assert.ok(during.posts.every((post) => post.author.kind === 'user'));
  assert.equal(work(during.posts[0]!).state, 'running');
  assert.equal(feedback.feedbackFor, rejected.id);
  assert.equal(feedback.threadHeld, true);
  assert.equal(feedback.dispatch.execution.sessionId, original.sessionId);
  assert.equal(work(during.posts.find((post) => post.id === queued.id)!).state, 'queued');
  assert.equal(during.participants.length, 2, '无效提及不能邀请额外参与者');
  const later = await env.post(created.thread.id, '修正期间新增交流也交给后续修正输入。');
  assert.ok(snapshot(feedback).posts.some((post) => post.id === ordinary.id));
  const final = await complete(env, created.thread.id, 4, node);
  const attempts = corrections(env.runs(), original.id);
  assert.ok(snapshot(attempts[2]!).posts.some((post) => post.id === later.id));
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [original.id, original.id, original.id, work(queued).id],
  );
  assert.equal(final.posts.length, 6);
  const replies = final.posts.filter((post) => post.author.kind === 'agent');
  assert.equal(replies.length, 2);
  assert.equal(replies[0]!.id, attempts[2]!.finalPostId);
  assert.equal(replies[0]!.author.id, original.participantId);
  assert.equal(replies[0]!.body, attempts[2]!.result!.output);
  assert.ok(
    !final.posts.some((post) => post.body === attempts[0]!.result!.output || post.body === attempts[1]!.result!.output),
  );
  assert.equal(final.participants.length, 2);
  assert.equal(env.sessions().length, 2);
  assert.equal(env.commands().length, 4);
  assert.ok(snapshot(env.runs().at(-1)!).posts.some((post) => post.id === replies[0]!.id));
});

test('修正执行期间控制面重启后只补传一次拒绝和反馈，原工作最终只发布一条回复', async (t) => {
  const env = await executionFixture(t, 'publication-restart');
  await env.agent('editor', 'test/correct-twice');
  await env.agent('helper');
  const created = await env.createThread('发布修正期间恢复控制面', '@editor 修正最终回复。', env.invite('editor'));
  const original = work(created.posts[0]!);
  const queued = await env.post(created.thread.id, '@helper 保持顺序。', env.invite('helper'));
  const node = await env.startNode();
  const firstRejected = await env.waitRun(original.id, (run) => Boolean(run.publicationFailure), node);
  const second = await env.waitRun(
    original.id,
    (run) => run.feedbackFor === firstRejected.id && run.started && !run.result,
    node,
  );
  await crash(env.control);
  await waitFor(
    async () => env.commands().find((command) => command.commandId === second.dispatch.commandId && command.result),
    'second invalid reply persisted while control plane was unavailable',
  );
  await env.startControl(env.port, env.controlDatabase);
  const final = await complete(env, created.thread.id, 4, node);
  const attempts = corrections(env.runs(), original.id);
  assert.equal(attempts[0]!.id, firstRejected.id);
  assert.equal(attempts[1]!.id, second.id);
  assert.equal(attempts[1]!.dispatch.commandId, second.dispatch.commandId);
  assert.equal(attempts[1]!.dispatch.input, second.dispatch.input);
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [original.id, original.id, original.id, work(queued).id],
  );
  assert.equal(env.commands().length, 4);
  assert.equal(
    final.posts.filter((post) => post.author.kind === 'agent' && post.author.id === original.participantId).length,
    1,
  );
  assert.equal(final.posts.filter((post) => post.author.kind === 'agent').length, 2);
  assert.ok(
    !final.posts.some((post) => post.body === attempts[0]!.result!.output || post.body === attempts[1]!.result!.output),
  );
});
