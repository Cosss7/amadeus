import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  assertRunning,
  crash,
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
        detail.participants.find((participant) => participant.id === request.execution.agentId)!.name,
      );
    }
  }
}

test('真实发帖工具发布进展、当场修正非法提及、排队交接，并在提问后以原会话接收回答', async (t) => {
  const env = await executionFixture(t, 'agent-post-collaboration');
  const registered = await env.agent('runner', 'test/post-collaboration/helper');
  const helperAgent = await env.agent('helper', 'test/slow');
  const created = await env.createThread('工作中的正式 Post 与提问接续', '@runner 开始协作。', env.invite('runner'));
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const input = snapshot(started);
  assert.match(input.tools?.post.instructions ?? '', /AMADEUS_POST_COMMAND/);
  assert.match(input.tools?.post.instructions ?? '', /AMADEUS_INVOCATION_FILE/);
  assert.deepEqual(input.mentionTargets, [
    { kind: 'registered_agent', id: registered.id, name: 'runner' },
    { kind: 'registered_agent', id: helperAgent.id, name: 'helper' },
    { kind: 'participant', id: original.participantId, name: original.participantName },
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
    started.backgroundThrough,
  );
  const listed = await json<Array<{ id: string; lastPost: { id: string; author: { id: string } } }>>(
    env.control.base,
    '/api/threads',
  );
  assert.equal(listed[0]!.id, created.thread.id);
  assert.equal(listed[0]!.lastPost.id, progress[1]!.result.postId);
  assert.equal(listed[0]!.lastPost.author.id, original.participantId);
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
  assert.equal(afterCalls.participants.length, 2, '两次非法提及不产生额外参与者');
  const first = await env.waitRun(
    original.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const helperStarted = await env.waitRun(work(handoff).id, (run) => run.started && !run.result, node);
  assert.ok(snapshot(helperStarted).posts.some((post) => post.id === question.id));
  const answer = await env.post(
    created.thread.id,
    `@${original.participantName} 我的回答：采用方案一，请沿用原会话继续。`,
    { kind: 'participant', id: original.participantId },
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
  assert.equal(final.participants.length, 2);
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
  assert.equal(resumed.dispatch.execution.agentId, original.participantId);
  assert.equal(resumed.dispatch.execution.sessionId, original.sessionId);
  assert.equal(resumed.dispatch.resume?.nativeId, first.result?.handle?.nativeId);
  assert.equal(resumed.result?.handle?.nativeId, first.result?.handle?.nativeId);
  assert.notEqual(resumed.instanceId, first.instanceId);
  assert.equal(resumed.backgroundFrom, first.backgroundThrough + 1);
  assert.ok(snapshot(resumed).posts.some((post) => post.id === ordinary.id));
  assert.ok(snapshot(resumed).posts.some((post) => post.id === question.id));
  assert.ok(snapshot(resumed).posts.some((post) => post.id === answer.id));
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

test('控制面离线时持久保留真实工具请求，恢复后同操作只发布一次且原输入不重放', async (t) => {
  const env = await executionFixture(t, 'agent-post-offline');
  await env.agent('runner', 'test/post-retry');
  const created = await env.createThread(
    '发帖请求等待控制面恢复',
    '@runner 通过工具发布一条进展。',
    env.invite('runner'),
  );
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const native = env.sessions().find((session) => session.id === original.sessionId)!.handle;
  assert.ok(native);
  await crash(env.control);
  const pending = await waitFor(async () => {
    assertRunning(node);
    return env.nodePosts().find((operation) => !operation.result);
  }, 'node saved the real CLI request while the control plane was unavailable');
  assert.equal(pending.request.commandId, started.dispatch.commandId);
  assert.deepEqual(pending.request.execution, started.dispatch.execution);
  assert.equal(pending.request.instanceId, started.instanceId);
  assert.equal(env.postOperations().length, 0);
  await env.startControl(env.port, env.controlDatabase);
  const completed = await env.waitRun(
    original.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const final = await env.detail(created.thread.id);
  const operations = env.postOperations();
  assert.equal(operations.length, 1, '网关请求补传及 fake 的同 ID 确认复用持久决定');
  assertPostDecisions(operations, final, completed);
  assert.deepEqual(operations[0]!.request, pending.request);
  assert.equal(env.nodePosts().length, 1);
  assert.deepEqual(env.nodePosts()[0]!.result, operations[0]!.result);
  assert.equal(completed.id, started.id);
  assert.equal(completed.dispatch.commandId, started.dispatch.commandId);
  assert.equal(completed.dispatch.input, started.dispatch.input);
  assert.equal(completed.instanceId, started.instanceId);
  assert.equal(completed.result?.handle?.nativeId, native.nativeId);
  assert.equal(env.runs().length, 1);
  assert.equal(env.commands().length, 1);
  assert.equal(final.posts.length, 3);
  assert.equal(final.participants.length, 1);
  assert.equal(final.posts[1]!.id, operations[0]!.result.postId);
  assert.equal(final.posts[2]!.id, completed.finalPostId);
  assert.equal(final.posts[2]!.body, completed.result!.output);
  assert.ok(final.posts.slice(1).every((post) => post.author.id === original.participantId));
});

test('节点重启后补传已保存的主动发帖请求，同时保留原执行 unknown 和等待队列', async (t) => {
  const env = await executionFixture(t, 'agent-post-node-restart');
  await env.agent('runner', 'test/post-retry');
  await env.agent('helper');
  const created = await env.createThread(
    '节点重启只补传发帖操作',
    '@runner 开始工作并发布进展。',
    env.invite('runner'),
  );
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const queued = await env.post(created.thread.id, '@helper 等原活动核实之后再处理。', env.invite('helper'));
  const native = env.sessions().find((session) => session.id === original.sessionId)!.handle;
  assert.ok(native);
  await crash(env.control);
  const pending = await waitFor(async () => {
    assertRunning(node);
    return env.nodePosts().find((operation) => !operation.result);
  }, 'post request persisted before node restart');
  await crash(node);
  await env.startControl(env.port, env.controlDatabase);
  const restarted = await env.startNode();
  const decision = await waitFor(async () => {
    assertRunning(restarted);
    const decision = env
      .postOperations()
      .find((operation) => operation.request.requestId === pending.request.requestId);
    return decision && env.nodePosts().some((operation) => operation.result?.postId === decision.result.postId)
      ? decision
      : undefined;
  }, 'pending request was replayed and its durable response was saved after node restart');
  const unresolved = await env.waitRun(
    original.id,
    (run) => run.state === 'unknown' && run.nodeHeld && run.threadHeld,
    restarted,
  );
  const final = await env.detail(created.thread.id);
  assertPostDecisions([decision], final, unresolved);
  assert.deepEqual(decision.request, pending.request);
  assert.equal(env.postOperations().length, 1);
  assert.equal(env.nodePosts().length, 1);
  assert.equal(env.runs().length, 1);
  assert.equal(env.commands().length, 1);
  assert.equal(unresolved.id, started.id);
  assert.equal(unresolved.dispatch.input, started.dispatch.input);
  assert.equal(unresolved.result, undefined);
  assert.equal(env.sessions().find((session) => session.id === original.sessionId)?.handle?.nativeId, native.nativeId);
  assert.equal(work(final.posts[0]!).state, 'unknown');
  assert.equal(work(final.posts.find((post) => post.id === queued.id)!).state, 'queued');
  assert.equal(final.posts.filter((post) => post.author.kind === 'agent').length, 1);
  assert.equal(final.posts.find((post) => post.id === decision.result.postId)?.body, pending.request.body);
  const database = new DatabaseSync(env.nodeDatabase, { readOnly: true });
  try {
    const row = database
      .prepare('select count(*) as count from outbox where id in (select frame_id from agent_post where id=?)')
      .get(pending.request.requestId)!;
    assert.equal(Number(row.count), 0, '发布决定保存后才删除原请求的 outbox 帧');
  } finally {
    database.close();
  }
});
