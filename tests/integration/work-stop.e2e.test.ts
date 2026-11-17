import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { saveConfig, type LocalConfig } from '../../apps/cli/src/local-node.ts';
import {
  assertRunning,
  crash,
  executionFixture,
  snapshot,
  work,
  type Run,
  type StopEvidence,
  type Work,
} from './execution-fixture.ts';
import { json, waitFor, type RunningProcess } from './helpers.ts';

type Environment = Awaited<ReturnType<typeof executionFixture>>;

function confirmsStop(proof: StopEvidence | undefined): boolean {
  const settled = (value: string) => value === 'exited' || value === 'not_applicable';
  return Boolean(
    proof?.activityStopped && settled(proof.workload) && (proof.mode !== 'process' || settled(proof.root)),
  );
}
function stopWork(env: Environment, threadId: string, workId: string) {
  return json<Work>(env.control.base, `/api/threads/${threadId}/works/${workId}/stop`, {});
}
function assertTarget(env: Environment, stopped: Work, run: Run): void {
  const record = env.stops().find((record) => record.id === stopped.stopId);
  assert.ok(record);
  assert.equal(record.workId, stopped.id);
  assert.equal(record.threadId, run.threadId);
  assert.equal(record.runId, run.id);
  assert.equal(record.request.commandId, record.id);
  assert.deepEqual(record.request.execution, run.dispatch.execution);
  assert.equal(record.request.instanceId, run.instanceId);
  assert.equal(env.stops().filter((record) => record.workId === stopped.id).length, 1);
}
async function gracefulNodeStop(env: Environment, node: RunningProcess): Promise<void> {
  const config = JSON.parse(readFileSync(env.configPath, 'utf8')) as LocalConfig;
  config.stopping = true;
  saveConfig(env.configPath, config);
  await waitFor(
    async () => (node.child.exitCode !== null || node.child.signalCode !== null ? true : undefined),
    'node completed quiesce and persisted its stop facts',
    15000,
  );
  await node.closed;
  assert.equal(node.child.exitCode, 0, node.log());
}
function clearStopping(env: Environment): void {
  const config = JSON.parse(readFileSync(env.configPath, 'utf8')) as LocalConfig;
  config.stopping = false;
  saveConfig(env.configPath, config);
}

test('停止当前工作保留主动 Post、文件和其他队列，重复意图只取消原活动，之后原名恢复', async (t) => {
  const env = await executionFixture(t, 'work-stop-active');
  await env.agent('runner', 'test/post-collaboration/helper');
  await env.agent('helper');
  const created = await env.createThread('停止正在发布进展的工作', '@runner 开始本轮。');
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const native = env.sessions().find((session) => session.id === original.sessionId)!.handle;
  assert.ok(native);
  await waitFor(async () => {
    assertRunning(node);
    return env.postOperations().length === 2 ? true : undefined;
  }, 'two active progress posts before the stop');
  const prepared = await env.detail(created.thread.id);
  const progressIds = prepared.posts.filter((post) => post.author.kind === 'agent').map((post) => post.id);
  assert.equal(progressIds.length, 2);
  assert.ok(prepared.workspace.cwd);
  const marker = path.join(prepared.workspace.cwd, 'retained-on-stop.txt');
  writeFileSync(marker, 'retain this worktree change\n');
  const b = await env.post(created.thread.id, '@helper B 继续排队。');
  const c = await env.post(created.thread.id, '@helper C 也继续排队。');
  assert.equal(work((await env.detail(created.thread.id)).posts[0]!).canStop, true);
  const requested = await stopWork(env, created.thread.id, original.id);
  assert.equal(requested.state, 'stopping');
  assert.ok(requested.stopId);
  assert.ok(!requested.canStop);
  assert.equal((await stopWork(env, created.thread.id, original.id)).stopId, requested.stopId);
  const ended = await env.waitRun(original.id, (run) => !run.nodeHeld && !run.threadHeld, node);
  const bDone = await env.waitRun(
    work(b).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const cDone = await env.waitRun(
    work(c).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const afterStop = await env.detail(created.thread.id);
  const stopped = work(afterStop.posts[0]!);
  assert.equal(stopped.state, 'cancelled');
  assert.equal(stopped.stopId, requested.stopId);
  assert.equal(stopped.sessionId, original.sessionId);
  assertTarget(env, stopped, started);
  const stop = env.stops().find((record) => record.id === stopped.stopId)!;
  assert.equal(stop.state, 'confirmed');
  assert.ok(confirmsStop(ended.cleanup) || confirmsStop(stop.receipt?.stop));
  assert.equal(ended.finalPostId, undefined);
  if (ended.result) assert.equal(ended.result.state, 'cancelled');
  assert.ok(progressIds.every((id) => afterStop.posts.some((post) => post.id === id)));
  assert.equal(readFileSync(marker, 'utf8'), 'retain this worktree change\n');
  assert.deepEqual(
    env.runs().map((run) => run.workId),
    [original.id, work(b).id, work(c).id],
  );
  const cancelCommands = env.commands().filter((command) => command.kind === 'cancel');
  assert.equal(cancelCommands.length, 1);
  assert.equal(cancelCommands[0]!.commandId, stopped.stopId);
  assert.deepEqual(cancelCommands[0]!.execution, started.dispatch.execution);
  assert.equal((await stopWork(env, created.thread.id, original.id)).stopId, stopped.stopId);
  const continuation = await env.post(
    created.thread.id,
    `@${original.participantName} 使用原会话继续，不要重跑已停止的任务。`,
  );
  const resumed = await env.waitRun(
    work(continuation).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  assert.equal(resumed.dispatch.execution.agentId, original.participantId);
  assert.equal(resumed.dispatch.execution.sessionId, original.sessionId);
  assert.equal(resumed.dispatch.resume?.nativeId, native.nativeId);
  assert.equal(resumed.result?.handle?.nativeId, native.nativeId);
  assert.ok(snapshot(resumed).posts.some((post) => post.id === bDone.finalPostId));
  assert.ok(snapshot(resumed).posts.some((post) => post.id === cDone.finalPostId));
  assert.equal(env.postOperations().length, 2, '原生历史中的首轮主动工具不能在恢复时重跑');
  assert.equal(env.commands().filter((command) => command.kind === 'dispatch').length, 4);
  assert.equal(env.commands().filter((command) => command.kind === 'cancel').length, 1);
  assert.equal(readFileSync(marker, 'utf8'), 'retain this worktree change\n');
});

test('停止实际执行中的回复修正，目标绑定当前反馈 Run，不再派发第三次修正', async (t) => {
  const env = await executionFixture(t, 'work-stop-correction');
  await env.agent('editor', 'test/correct-twice');
  await env.agent('helper');
  const created = await env.createThread('停止自动修正中的工作', '@editor 给出合法回复。');
  const original = work(created.posts[0]!);
  const queued = await env.post(created.thread.id, '@helper 等前项结算。');
  const node = await env.startNode();
  const rejected = await env.waitRun(original.id, (run) => Boolean(run.publicationFailure), node);
  const feedback = await env.waitRun(
    original.id,
    (run) => run.feedbackFor === rejected.id && run.started && !run.result,
    node,
  );
  const requested = await stopWork(env, created.thread.id, original.id);
  assert.equal(requested.state, 'stopping');
  assertTarget(env, requested, feedback);
  const stoppedRun = await env.waitRun(
    original.id,
    (run) => run.id === feedback.id && !run.nodeHeld && !run.threadHeld,
    node,
  );
  await env.waitRun(work(queued).id, (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld, node);
  const final = await env.detail(created.thread.id);
  const stopped = work(final.posts[0]!);
  assert.equal(stopped.state, 'cancelled');
  assert.equal(stopped.stopId, requested.stopId);
  assert.equal(stopped.pendingFeedbackFor, undefined);
  assert.equal(stoppedRun.finalPostId, undefined);
  assert.equal(env.runs().filter((run) => run.workId === original.id).length, 2);
  assert.equal(env.runs().length, 3);
  assert.ok(!final.posts.some((post) => post.body === rejected.result?.output));
  assert.equal(final.posts.filter((post) => post.author.id === original.participantId).length, 0);
  assert.equal(env.stops()[0]!.runId, feedback.id);
  assert.equal(env.stops()[0]!.request.instanceId, feedback.instanceId);
  assert.equal(env.commands().filter((command) => command.kind === 'cancel').length, 1);
});

test('控制面与节点离线期间保留停止意图，恢复原停止证据后才推进其他工作', async (t) => {
  const env = await executionFixture(t, 'work-stop-offline-proof');
  await env.agent('runner', 'test/wait');
  await env.agent('helper');
  const created = await env.createThread('离线停止意图和原事实补传', '@runner 保持原活动。');
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const queued = await env.post(created.thread.id, '@helper 证实原活动已停后再执行。');
  const native = env.sessions().find((session) => session.id === original.sessionId)!.handle;
  await crash(env.control);
  await gracefulNodeStop(env, node);
  assert.equal(
    env.commands().find((command) => command.commandId === started.dispatch.commandId)?.result?.state,
    'cancelled',
  );
  await env.startControl(env.port, env.controlDatabase);
  const requested = await stopWork(env, created.thread.id, original.id);
  assert.equal(requested.state, 'stopping');
  assertTarget(env, requested, started);
  const waiting = await env.detail(created.thread.id);
  assert.equal(work(waiting.posts.find((post) => post.id === queued.id)!).state, 'queued');
  assert.equal(env.runs().length, 1);
  clearStopping(env);
  const restarted = await env.startNode();
  const ended = await env.waitRun(original.id, (run) => !run.nodeHeld && !run.threadHeld, restarted);
  await env.waitRun(work(queued).id, (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld, restarted);
  const final = await env.detail(created.thread.id);
  assert.equal(ended.id, started.id);
  assert.equal(ended.dispatch.input, started.dispatch.input);
  assert.equal(ended.result?.state, 'cancelled');
  assert.equal(ended.result?.handle?.nativeId, native?.nativeId);
  assert.ok(confirmsStop(ended.cleanup));
  assert.equal(work(final.posts[0]!).state, 'cancelled');
  assert.equal(work(final.posts[0]!).stopId, requested.stopId);
  assert.equal(env.stops().length, 1);
  assert.equal(env.stops()[0]!.state, 'confirmed');
  assert.equal((await stopWork(env, created.thread.id, original.id)).stopId, requested.stopId);
  assert.equal(env.commands().filter((command) => command.kind === 'dispatch').length, 2);
  assert.equal(env.commands().filter((command) => command.kind === 'cancel').length <= 1, true);
  assert.equal(final.posts.filter((post) => post.author.kind === 'agent').length, 1);
});

test('已发送执行重启后无法证明停止，原停止 ID 跨两端重启保留且不重跑或放行队列', async (t) => {
  const env = await executionFixture(t, 'work-stop-unproven');
  await env.agent('runner', 'test/wait');
  await env.agent('helper');
  const created = await env.createThread('无法证明已停的活动', '@runner 保持本轮工作。');
  const original = work(created.posts[0]!);
  const node = await env.startNode();
  const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
  const native = env.sessions().find((session) => session.id === original.sessionId)!.handle;
  const queued = await env.post(created.thread.id, '@helper 等待确切停止证明。');
  await crash(node);
  await waitFor(
    async () => env.runs().find((run) => run.id === started.id && run.state === 'unknown'),
    'disconnected activity is unknown before requesting stop',
  );
  const requested = await stopWork(env, created.thread.id, original.id);
  assert.equal(requested.state, 'stopping');
  assertTarget(env, requested, started);
  await crash(env.control);
  await env.startControl(env.port, env.controlDatabase);
  const restarted = await env.startNode();
  const unresolvedStop = await waitFor(
    async () => {
      assertRunning(restarted);
      return env.stops().find((record) => record.id === requested.stopId && record.receipt?.admission === 'unknown');
    },
    'original cancel is reissued with its stable identity and remains unproven',
    20000,
  );
  const unresolved = await env.waitRun(original.id, (run) => run.nodeHeld && run.threadHeld && !run.result, restarted);
  assert.equal(unresolved.id, started.id);
  assert.equal(unresolved.dispatch.input, started.dispatch.input);
  assert.equal(unresolved.result, undefined);
  assert.ok(!confirmsStop(unresolved.cleanup));
  assert.ok(!confirmsStop(unresolvedStop.receipt?.stop));
  assert.equal((await stopWork(env, created.thread.id, original.id)).stopId, requested.stopId);
  const final = await env.detail(created.thread.id);
  assert.equal(work(final.posts[0]!).state, 'stopping');
  assert.equal(work(final.posts[0]!).stopId, requested.stopId);
  assert.equal(work(final.posts.find((post) => post.id === queued.id)!).state, 'queued');
  assert.ok(final.posts.every((post) => post.author.kind === 'user'));
  assert.equal(env.runs().length, 1);
  assert.equal(env.stops().length, 1);
  assert.equal(env.commands().filter((command) => command.kind === 'dispatch').length, 1);
  assert.equal(env.commands().filter((command) => command.kind === 'cancel').length, 1);
  assert.equal(env.sessions().find((session) => session.id === original.sessionId)?.handle?.nativeId, native?.nativeId);
});
