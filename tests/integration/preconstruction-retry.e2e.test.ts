import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { executionFixture, snapshot, work } from './execution-fixture.ts';
import { json, waitFor } from './helpers.ts';

for (const failure of ['local_policy', 'workspace_unavailable'] as const) {
  test(`工厂前${failure}拒绝后修复环境，原名字仍能首次建立原生会话`, async (t) => {
    const env = await executionFixture(t, 'preconstruction-retry-' + failure);
    const agent = await env.agent('runner');
    await env.agent('helper');
    await env.agent('setup', undefined, 'dsh');
    const registrations = await json(env.control.base, '/api/agents');
    const node = await env.startNode();
    const created = await env.createThread('首次开工前环境故障', '@setup 先准备工作区。', env.invite('setup'));
    const ready = await waitFor(async () => {
      const detail = await env.detail(created.thread.id);
      const workspace = detail.workspaces[0];
      return workspace?.state === 'ready' ? workspace : undefined;
    }, 'Thread workspace ready before the intentional environment failure');
    assert.equal(env.runs().length, 0, 'fake 节点只为 dsh 工作准备工作区');
    const setupWork = work(created.posts[0]!);
    const cancelled = await json<{ state: string }>(
      env.control.base,
      `/api/threads/${created.thread.id}/works/${setupWork.id}/cancel`,
      {},
    );
    assert.equal(cancelled.state, 'cancelled');
    assert.ok(ready.cwd);
    const source = failure === 'local_policy' ? env.repository : ready.cwd;
    const displaced = source + '.unavailable';
    const withinFixture = path.resolve(env.directory) + path.sep;
    for (const candidate of [source, displaced]) {
      assert.ok(path.resolve(candidate).startsWith(withinFixture), 'move stays in this isolated fixture');
    }
    let moved = false;
    try {
      renameSync(source, displaced);
      moved = true;
      const trigger = await env.post(created.thread.id, '@runner 首次开始工作。', env.invite('runner'));
      const original = work(trigger);
      const failed = await env.waitRun(
        original.id,
        (run) => run.state === 'failed' && !run.nodeHeld && !run.threadHeld,
        node,
      );
      assert.equal(failed.failure?.code, failure);
      assert.equal(failed.inputAccepted, false);
      assert.equal(failed.started, false);
      assert.equal(failed.instanceId, undefined);
      assert.equal(failed.result, undefined);
      const session = env.sessions().find((session) => session.id === original.sessionId);
      assert.ok(session);
      assert.equal(session.handle, undefined);
      assert.equal(Boolean(session.mayExist), false);
      const rejected = env.commands()[0]!;
      assert.equal(rejected.receipt.admission, 'rejected');
      assert.equal(rejected.receipt.instanceId, undefined);
      assert.equal(rejected.handle, undefined);
      assert.equal(rejected.result, undefined);
      assert.equal(rejected.observedResult, undefined);
      assert.equal(rejected.started, false);
      renameSync(displaced, source);
      moved = false;

      const continuation = await env.post(created.thread.id, `@${original.participantName} 环境已修复，继续工作。`, {
        kind: 'participant',
        id: original.participantId,
      });
      const resumed = await env.waitRun(
        work(continuation).id,
        (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
        node,
      );
      assert.equal(resumed.registeredAgentId, agent.id);
      assert.equal(resumed.dispatch.execution.agentId, original.participantId);
      assert.equal(resumed.dispatch.execution.sessionId, original.sessionId);
      assert.equal(resumed.dispatch.resume, undefined);
      assert.ok(resumed.result?.handle?.nativeId);
      assert.notEqual(resumed.dispatch.commandId, failed.dispatch.commandId);
      assert.ok(snapshot(resumed).posts.some((post) => post.id === trigger.id));
      assert.ok(snapshot(resumed).posts.some((post) => post.id === continuation.id));
      assert.equal(snapshot(resumed).workingDirectory, ready.cwd);
      const nextTrigger = await env.post(
        created.thread.id,
        '@helper 确认节点容量与Thread队列已恢复。',
        env.invite('helper'),
      );
      await env.waitRun(
        work(nextTrigger).id,
        (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
        node,
      );
      assert.equal(env.runs().length, 3);
      assert.equal(env.commands().length, 3);
      assert.equal(env.runs()[0]!.failure?.code, failure);
      const final = await env.detail(created.thread.id);
      assert.equal(final.participants.filter((item) => item.registeredAgentId === agent.id).length, 1);
      assert.equal(env.sessions().filter((session) => session.registeredAgentId === agent.id).length, 1);
      const reply = final.posts.find((post) => post.id === resumed.finalPostId)!;
      assert.equal(reply.author.id, original.participantId);
      assert.equal(reply.author.name, original.participantName);
      assert.equal(reply.body, resumed.result.output);
      assert.deepEqual(await json(env.control.base, '/api/agents'), registrations);
    } finally {
      if (moved) renameSync(displaced, source);
    }
  });
}
