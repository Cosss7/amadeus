import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertRunning,
  executionFixture,
  snapshot,
  work,
  type AgentPostOperation,
  type Detail,
  type Run,
} from './execution-fixture.ts';
import { json, waitFor } from './helpers.ts';

function assertPostDecisions(operations: AgentPostOperation[], detail: Detail, run: Run): void {
  assert.equal(new Set(operations.map((operation) => operation.request.requestId)).size, operations.length);
  for (const { request, result } of operations) {
    assert.equal(request.commandId, run.dispatch.commandId);
    assert.deepEqual(request.execution, run.dispatch.execution);
    assert.equal(request.instanceId, run.instanceId);
    assert.equal(result.requestId, request.requestId);
    assert.equal(result.commandId, request.commandId);
    assert.deepEqual(result.execution, request.execution);
    assert.equal(result.instanceId, request.instanceId);
    if (result.failure) {
      assert.ok(!result.postId);
      assert.equal(result.failure.code, 'invalid_argument');
      assert.ok(result.failure.message.trim());
      assert.ok(!detail.posts.some((post) => post.body === request.body));
    } else {
      const published = detail.posts.find((post) => post.id === result.postId);
      assert.ok(published);
      assert.equal(published.body, request.body);
      assert.equal(published.author.kind, 'agent');
      assert.equal(published.author.id, request.execution.agentId);
      assert.equal(
        published.author.name,
        detail.threadAgents.find((threadAgent) => threadAgent.id === request.execution.agentId)!.name,
      );
    }
  }
}

test('真实发帖工具发布进展、当场修正非法提及、排队交接，并在提问后以原会话接收回答', async (t) => {
  const env = await executionFixture(t, 'agent-post-collaboration', {
    router: { name: 'runner', model: 'test/post-collaboration/helper' },
  });
  const registered = env.invite('runner');
  const helperAgent = await env.agent('helper', 'test/slow');
  const created = await env.createThread('工作中的正式 Post 与提问接续', '@runner 开始协作。', registered);
  const original = work(created.posts[0]!);
  const node = env.app;
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const input = snapshot(started);
  assert.match(started.dispatch.input, /AMADEUS_POST_COMMAND/);
  assert.match(started.dispatch.input, /AMADEUS_INVOCATION_FILE/);
  assert.deepEqual(input.mentionTargets, [
    { kind: 'registered_agent', id: registered.id, name: 'runner' },
    { kind: 'registered_agent', id: helperAgent.id, name: 'helper' },
    { kind: 'thread_agent', id: original.threadAgentId, name: original.threadAgentName },
    { kind: 'user', id: 'local-user', name: '你' },
  ]);
  const ordinary = await env.post(created.thread.id, '运行期间补充：后续处理也要保留这条背景。');
  const progress = await waitFor(async () => {
    assertRunning(node);
    const operations = env.postOperations();
    return operations.length >= 2 ? operations.slice(0, 2) : undefined;
  }, 'two active progress publications through the real CLI');
  const during = await env.detail(created.thread.id);
  assertPostDecisions(progress, during, env.runs()[0]!);
  assert.ok(progress.every((operation) => operation.result.postId));
  assert.equal(during.posts.filter((post) => post.author.kind === 'agent').length, 2);
  assert.equal(work(during.posts[0]!).state, 'running');
  assert.equal(env.runs().length, 1, '主动发帖不创建额外执行输入');
  assert.equal(env.runs()[0]!.result, undefined);
  assert.equal(env.runs()[0]!.threadHeld, true);
  assert.equal(env.runs()[0]!.dispatch.input, started.dispatch.input);
  assert.equal(
    env.sessions().find((session) => session.id === original.sessionId)?.lastPostSequence,
    created.posts[0]!.sequence,
  );
  const listed = await json<Array<{ id: string; lastPost: { id: string; author: { id: string } } }>>(
    env.app.base,
    '/api/threads',
  );
  assert.equal(listed[0]!.id, created.thread.id);
  assert.equal(listed[0]!.lastPost.id, progress[1]!.result.postId);
  assert.equal(listed[0]!.lastPost.author.id, original.threadAgentId);
  const operations = await waitFor(async () => {
    assertRunning(node);
    const operations = env.postOperations();
    return operations.length === 7 ? operations : undefined;
  }, 'seven durable decisions from five valid posts and two rejected calls');
  assert.deepEqual(
    operations.map((operation) => Boolean(operation.result.failure)),
    [false, false, true, true, false, false, false],
  );
  const afterCalls = await env.detail(created.thread.id);
  assertPostDecisions(operations, afterCalls, env.runs()[0]!);
  const handoff = afterCalls.posts.find((post) => post.id === operations[5]!.result.postId)!;
  const question = afterCalls.posts.find((post) => post.id === operations[6]!.result.postId)!;
  assert.equal(work(handoff).state, 'queued');
  assert.equal(question.work, undefined, '普通问题 Post 不产生额外工作');
  assert.equal(env.runs()[0]!.result, undefined, '主动提问仍须等完整原生回合结束');
  assert.equal(env.runs()[0]!.threadHeld, true);
  assert.equal(env.commands().length, 1);
  assert.equal(afterCalls.threadAgents.length, 2, '两次非法提及不会向 Thread 添加 Agent');
  const first = await env.waitRun(
    original.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const helperStarted = await env.waitRun(work(handoff).id, (run) => run.started && !run.result, node);
  assert.equal(snapshot(helperStarted).triggerPost.id, handoff.id);
  assert.deepEqual(snapshot(helperStarted).posts, []);
  const answer = await env.post(
    created.thread.id,
    `@${original.threadAgentName} 我的回答：采用方案一，请沿用原会话继续。`,
    { kind: 'thread_agent', id: original.threadAgentId },
  );
  const waiting = await env.detail(created.thread.id);
  assert.equal(work(waiting.posts.find((post) => post.id === answer.id)!).state, 'queued');
  const helper = await env.waitRun(
    work(handoff).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const resumed = await env.waitRun(
    work(answer).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const final = await env.detail(created.thread.id);
  assertPostDecisions(operations, final, first);
  assert.equal(final.threadAgents.length, 2);
  assert.equal(final.posts.length, 11);
  assert.equal(final.posts.filter((post) => post.author.kind === 'agent').length, 8);
  assert.equal(env.postOperations().length, 7, '后续输入不重放首轮主动发帖');
  assert.equal(env.nodePosts().length, 7);
  assert.ok(env.nodePosts().every((operation) => operation.result));
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [original.id, work(handoff).id, work(answer).id],
  );
  assert.equal(env.commands().length, 3);
  assert.equal(first.registeredAgentId, registered.id);
  assert.equal(resumed.registeredAgentId, registered.id);
  assert.equal(resumed.dispatch.execution.agentId, original.threadAgentId);
  assert.equal(resumed.dispatch.execution.sessionId, original.sessionId);
  assert.equal(resumed.dispatch.resume?.nativeId, first.result?.handle?.nativeId);
  assert.equal(resumed.result?.handle?.nativeId, first.result?.handle?.nativeId);
  assert.notEqual(resumed.instanceId, first.instanceId);
  assert.equal(resumed.backgroundFrom, created.posts[0]!.sequence + 1);
  assert.ok(snapshot(resumed).posts.some((post) => post.id === ordinary.id));
  assert.ok(snapshot(resumed).posts.some((post) => post.id === question.id));
  assert.equal(snapshot(resumed).triggerPost.id, answer.id);
  assert.ok(snapshot(resumed).posts.some((post) => post.id === helper.finalPostId));
  assert.ok(env.runs().every((run) => !run.feedbackFor && !run.publicationFailure));
  for (const run of [first, helper, resumed]) {
    const reply = final.posts.find((post) => post.id === run.finalPostId)!;
    assert.equal(reply.body, run.result!.output);
    assert.equal(reply.author.id, run.dispatch.execution.agentId);
    assert.equal(run.dispatch.workspace.id, final.workspaces[0]!.id);
  }
  assert.ok(env.commands().every((command) => command.workspace?.cwd === final.workspaces[0]!.cwd));
  assert.ok(final.posts.every((post) => !post.work || post.work.state === 'completed'));
});
