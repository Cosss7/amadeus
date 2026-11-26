import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { executionFixture, snapshot, work } from './execution-fixture.ts';

test('Christina 先准备首轮交办，Worker 凭触发帖开始并在原生会话接续', async (t) => {
  const env = await executionFixture(t, 'execution-background', { routerModel: 'context-model' });
  const runner = await env.agent('runner', 'test/slow');
  const helper = await env.agent('helper', 'independent-config');
  const first = await env.createThread('背景冻结与排队', '@runner 分析登录问题。', env.invite('runner'));
  const firstWork = work(first.posts[0]!);
  const ordinary = await env.post(first.thread.id, '排队期间补充：只修改后端。');
  const secondInvitation = await env.post(
    first.thread.id,
    '@runner 再邀请一个独立的 Agent 加入本 Thread。',
    env.invite('runner'),
  );
  const continuation = await env.post(first.thread.id, `@${firstWork.threadAgentName} 在后续一轮继续。`, {
    kind: 'thread_agent',
    id: firstWork.threadAgentId,
  });
  assert.equal(env.runs().length, 0, '执行器未就绪时不应冻结输入或提前派发');
  const node = env.app;
  const started = await env.waitRun(firstWork.id, (run) => run.started && !run.result, node);
  const atStart = snapshot(started);
  assert.equal(started.registeredAgentId, runner.id);
  assert.equal(started.dispatch.execution.agentId, firstWork.threadAgentId);
  assert.equal(atStart.threadAgent.id, firstWork.threadAgentId);
  assert.equal(started.dispatch.execution.sessionId, firstWork.sessionId);
  assert.equal(started.dispatch.workspace.id, first.workspace!.id);
  assert.equal(started.dispatch.config.cwd, env.repository);
  assert.equal(atStart.triggerPost.id, first.posts[0]!.id);
  assert.deepEqual(atStart.posts, []);
  const [preparation, worker] = env.allRuns();
  assert.ok(preparation && worker);
  assert.equal(preparation.dispatch.config.role, 'router');
  assert.equal(preparation.dispatch.config.model, 'context-model');
  assert.equal(preparation.registeredAgentId, undefined);
  assert.equal((JSON.parse(preparation.dispatch.input) as { task: string }).task, 'prepare_worker_context');
  assert.equal(preparation.state, 'completed');
  assert.equal(preparation.threadHeld, false);
  assert.equal(preparation.finalPostId, undefined);
  assert.equal(worker.id, started.id);
  assert.equal(worker.dispatch.config.model, 'test/slow');
  assert.equal(started.backgroundFrom, 1);
  assert.equal(started.backgroundThrough, 0);
  const afterStart = await env.post(first.thread.id, '开始以后才补充：下一轮再读取这条内容。');
  const busy = await env.detail(first.thread.id);
  assert.equal(work(busy.posts.find((post) => post.id === secondInvitation.id)!).state, 'queued');
  assert.equal(work(busy.posts.find((post) => post.id === continuation.id)!).state, 'queued');
  assert.equal(env.commands().length, 1, '当前活动尚未结束时不能提交同 Thread 下一项');
  const completed = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  assert.equal(completed.dispatch.input, started.dispatch.input, '开工后新增 Post 不应改写已经冻结的输入');
  assert.ok(!snapshot(completed).posts.some((post) => post.id === afterStart.id));
  assert.ok(completed.result?.output?.trim());
  assert.equal(completed.result?.state, 'completed');
  const submitted = env.commands();
  const firstCommand = submitted.find((command) => command.commandId === completed.dispatch.commandId)!;
  const actual = JSON.parse(firstCommand.fingerprint) as { payload: { input: string } };
  assert.equal(actual.payload.input, completed.dispatch.input);
  assert.doesNotMatch(actual.payload.input, /validation\.txt|desktop\.png|mobile\.png|最后仍按要求返回结构化报告/);
  assert.equal(firstCommand.workspace?.cwd, atStart.workingDirectory);
  assert.equal(firstCommand.handle?.nativeId, completed.result?.handle?.nativeId);
  const second = await env.waitRun(
    work(secondInvitation).id,
    (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  const resumed = await env.waitRun(
    work(continuation).id,
    (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  assert.notEqual(second.result?.handle?.nativeId, completed.result?.handle?.nativeId);
  assert.equal(resumed.dispatch.resume?.nativeId, completed.result?.handle?.nativeId);
  assert.equal(resumed.result?.handle?.nativeId, completed.result?.handle?.nativeId);
  assert.equal(resumed.dispatch.execution.sessionId, completed.dispatch.execution.sessionId);
  assert.notEqual(resumed.instanceId, completed.instanceId);
  assert.deepEqual(snapshot(second).posts, []);
  assert.equal(snapshot(second).triggerPost.id, secondInvitation.id);
  assert.ok(snapshot(resumed).posts.some((post) => post.id === ordinary.id));
  assert.ok(snapshot(resumed).posts.some((post) => post.id === afterStart.id));
  assert.equal(resumed.backgroundFrom, first.posts[0]!.sequence + 1);
  const bound = env.sessions().find((session) => session.id === firstWork.sessionId);
  assert.equal(bound?.handle?.nativeId, completed.result?.handle?.nativeId);
  assert.equal(bound?.lastPostSequence, resumed.backgroundThrough);
  const final = await env.detail(first.thread.id);
  assert.deepEqual(
    final.posts.filter((post) => post.author.kind === 'user').map((post) => post.id),
    [first.posts[0]!.id, ordinary.id, secondInvitation.id, continuation.id, afterStart.id],
  );
  const replies = final.posts.filter((post) => post.author.kind === 'agent');
  assert.equal(replies.length, 3);
  assert.equal(new Set(replies.map((post) => post.id)).size, 3, '不同工作即使输出相同正文仍分别发布');
  assert.deepEqual(
    replies.map((post) => post.author.id),
    [firstWork.threadAgentId, work(secondInvitation).threadAgentId, firstWork.threadAgentId],
  );
  assert.deepEqual(
    replies.map((post) => post.body),
    [completed.result!.output, second.result!.output, resumed.result!.output],
  );
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [firstWork.id, work(secondInvitation).id, work(continuation).id],
  );
  assert.equal(env.commands().length, 3);
  const other = await env.createThread('独立配置与节点容量', '@helper 使用另一份独立配置工作。', env.invite('helper'));
  const otherRun = await env.waitRun(
    work(other.posts[0]!).id,
    (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  assert.equal(otherRun.registeredAgentId, helper.id);
  assert.equal(otherRun.dispatch.config.model, 'independent-config');
  assert.notEqual(otherRun.result?.handle?.nativeId, completed.result?.handle?.nativeId);
  assert.notEqual(snapshot(otherRun).workingDirectory, atStart.workingDirectory);
  assert.equal(env.runs().length, 4);
  assert.equal(env.commands().length, 4, '已结算工作不应继续占用模型容量');
  assert.deepEqual((await env.detail(first.thread.id)).posts, final.posts);
});

test('确认失败后按序运行本 Thread 的其他 Agent，原 Agent 以原 nativeId 接续会话并收到新增背景', async (t) => {
  const env = await executionFixture(t, 'execution-resume');
  const registered = await env.agent('worker', 'test/fail-once');
  const created = await env.createThread('失败后原会话接续', '@worker 首次处理。', env.invite('worker'));
  const firstWork = work(created.posts[0]!);
  const node = env.app;
  const first = await env.waitRun(firstWork.id, (run) => run.started && !run.result, node);
  const prepared = await env.detail(created.thread.id);
  const workspace = prepared.workspace;
  assert.ok(workspace?.cwd);
  const retained = path.join(workspace.cwd, 'retained.txt');
  writeFileSync(retained, 'retain shared worktree changes\n');
  const newBackground = await env.post(created.thread.id, '第一轮开始后补充：只修改后端。');
  const invited = await env.post(created.thread.id, '@worker 邀请另一个会话检查。', env.invite('worker'));
  const continued = await env.post(created.thread.id, `@${firstWork.threadAgentName} 使用原会话继续。`, {
    kind: 'thread_agent',
    id: firstWork.threadAgentId,
  });
  const failed = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'failed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  const secondFailed = await env.waitRun(
    work(invited).id,
    (run) => run.state === 'failed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  const resumed = await env.waitRun(
    work(continued).id,
    (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
    node,
  );
  assert.equal(failed.result?.state, 'failed');
  assert.ok(failed.result?.failure?.message);
  assert.equal(resumed.dispatch.execution.sessionId, firstWork.sessionId);
  assert.equal(resumed.dispatch.execution.agentId, firstWork.threadAgentId);
  assert.equal(resumed.dispatch.resume?.nativeId, failed.result?.handle?.nativeId);
  assert.equal(resumed.result?.handle?.nativeId, failed.result?.handle?.nativeId);
  assert.notEqual(resumed.instanceId, failed.instanceId, '已释放的运行实例不能冒充原实例');
  assert.notEqual(resumed.dispatch.execution.activityId, failed.dispatch.execution.activityId);
  assert.notEqual(resumed.id, failed.id);
  assert.notEqual(secondFailed.result?.handle?.nativeId, failed.result?.handle?.nativeId);
  assert.equal(secondFailed.registeredAgentId, registered.id);
  assert.equal(resumed.registeredAgentId, registered.id);
  assert.equal(failed.dispatch.input, first.dispatch.input);
  assert.equal(resumed.backgroundFrom, created.posts[0]!.sequence + 1);
  assert.deepEqual(
    snapshot(resumed).posts.map((post) => post.id),
    [newBackground.id, invited.id],
  );
  assert.equal(snapshot(resumed).triggerPost.id, continued.id);
  assert.deepEqual(snapshot(secondFailed).posts, [], '新会话只有当前交办');
  assert.equal(snapshot(secondFailed).triggerPost.id, invited.id);
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [firstWork.id, work(invited).id, work(continued).id],
  );
  assert.equal(env.commands().length, 3);
  assert.ok(env.commands().every((command) => command.workspace?.cwd === workspace.cwd));
  assert.equal(readFileSync(retained, 'utf8'), 'retain shared worktree changes\n');
  const final = await env.detail(created.thread.id);
  assert.equal(final.threadAgents.length, 2);
  assert.equal(final.posts.length, 5);
  assert.ok(final.posts.slice(0, 4).every((post) => post.author.kind === 'user'));
  assert.equal(final.posts[4]!.author.kind, 'agent');
  assert.equal(final.posts[4]!.author.id, firstWork.threadAgentId);
  assert.equal(final.posts[4]!.body, resumed.result!.output);
  assert.equal(work(final.posts[0]!).state, 'failed');
  assert.equal(work(final.posts[2]!).state, 'failed');
  assert.equal(work(final.posts[3]!).state, 'completed');
});
