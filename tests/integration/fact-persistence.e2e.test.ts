import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { assertRunning, executionFixture, work } from './execution-fixture.ts';
import { sendNodeControl, waitFor } from './helpers.ts';

// Router context preparation must settle before these tests inject Worker execution faults.
const workerDispatch = (row: string) =>
  `json_extract(json_extract(${row}.body, '$.fingerprint'), '$.payload.config.role') is not 'router'`;

test('派发已标记发送但接纳入账失败，重启后重新领取并完成工作', async (t) => {
  const env = await executionFixture(t, 'dispatch-admission-restart');
  await env.agent('runner');
  const database = new DatabaseSync(env.database);
  database.exec('pragma busy_timeout=5000');
  const failure = 'injected dispatch admission failure';
  try {
    database.exec(`
      create trigger reject_dispatch_admission before insert on command
      when json_extract(new.body, '$.kind') = 'dispatch' and ${workerDispatch('new')}
      begin select raise(abort, '${failure}'); end;
    `);
    const thread = await env.createThread('接纳入账失败后恢复工作', '@runner 完成本轮。', env.invite('runner'));
    const original = work(thread.posts[0]!);
    const node = env.app;
    await waitFor(
      async () => (node.child.exitCode !== null || node.child.signalCode !== null ? true : undefined),
      () => 'dispatch admission failure did not stop the service: ' + node.log(),
      10000,
    );
    await node.closed;
    assert.ok(node.child.exitCode !== null && node.child.exitCode !== 0, node.log());
    assert.ok(node.log().includes(failure), node.log());
    const [undelivered] = env.runs();
    assert.equal(undelivered?.workId, original.id);
    assert.equal(undelivered.sent, true);
    assert.equal(undelivered.result, undefined);
    assert.equal(env.commands().length, 0);
    assert.equal(env.sessions().find((session) => session.id === original.sessionId)?.handle, undefined);

    database.exec('drop trigger reject_dispatch_admission');
    const restarted = await env.startApp();
    const completed = await env.waitRun(
      original.id,
      (run) => run.state === 'completed' && !run.capacityHeld,
      restarted,
    );
    assert.notEqual(completed.id, undelivered.id);
    assert.notEqual(completed.dispatch.commandId, undelivered.dispatch.commandId);
    assert.equal(completed.dispatch.execution.sessionId, original.sessionId);
    assert.equal(completed.dispatch.resume, undefined);
    assert.deepEqual(
      env.commands().map((command) => command.commandId),
      [completed.dispatch.commandId],
    );
    const abandoned = env.runs().find((run) => run.id === undelivered.id);
    assert.equal(abandoned?.state, 'abandoned');
    assert.equal(abandoned.capacityHeld, false);
    assert.equal(abandoned.threadHeld, false);
    const detail = await env.detail(thread.thread.id);
    assert.deepEqual(
      detail.posts.filter((post) => post.author.kind === 'agent').map((post) => post.id),
      [completed.finalPostId],
    );
  } finally {
    database.exec('drop trigger if exists reject_dispatch_admission');
    database.close();
  }
});

const persistenceFailure = 'injected terminal persistence failure';

for (const fault of ['checkpoint-and-result', 'result-outbox'] as const) {
  test(`终态保存短时失败后原输入不重交，存储恢复即发布一次并推进队列：${fault}`, async (t) => {
    const env = await executionFixture(t, 'fact-persistence-' + fault);
    await env.agent('runner', 'test/slow');
    await env.agent('helper');
    const node = env.app;
    const database = new DatabaseSync(env.database);
    database.exec('pragma busy_timeout=5000');
    let injected = true;
    const restoreStorage = () => {
      if (!injected) return;
      database.exec('drop trigger if exists reject_terminal_checkpoint; drop trigger if exists reject_result_outbox;');
      injected = false;
    };
    try {
      if (fault === 'checkpoint-and-result') {
        database.exec(`
          create trigger reject_terminal_checkpoint before update on command
          when ${workerDispatch('new')} and (json_extract(new.body, '$.observedResult') is not null
            or json_extract(new.body, '$.result') is not null)
          begin select raise(fail, '${persistenceFailure}'); end;
        `);
      } else {
        database.exec(`
          create trigger reject_result_outbox before insert on outbox
          when exists (select 1 from command where id=new.result_command_id and ${workerDispatch('command')})
          begin select raise(fail, '${persistenceFailure}'); end;
        `);
      }
      const created = await env.createThread(
        '终态落盘失败后的持续协作',
        '@runner 完成本轮并可靠保存最终回复。',
        env.invite('runner'),
      );
      const original = work(created.posts[0]!);
      const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
      const queued = await env.post(created.thread.id, '@helper 在原工作确认结束后继续。', env.invite('helper'));
      await waitFor(
        async () => {
          assertRunning(node);
          return node.log().includes(persistenceFailure) ? true : undefined;
        },
        () => 'fault injection was not exercised: ' + node.log(),
      );
      // Keep storage unavailable long enough to observe that neither native
      // completion nor a durable checkpoint alone releases the next input.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const blocked = await env.detail(created.thread.id);
      assert.equal(work(blocked.posts.find((post) => post.id === queued.id)!).state, 'queued');
      assert.ok(blocked.posts.every((post) => post.author.kind === 'user'));
      assert.equal(env.runs().length, 1);
      assert.equal(env.commands().length, 1);
      const held = env.runs()[0]!;
      assert.equal(held.capacityHeld, true);
      assert.equal(held.threadHeld, true);
      assert.equal(held.result, undefined);
      const saved = env.commands()[0]!;
      assert.equal(saved.result, undefined);
      if (fault === 'checkpoint-and-result') {
        assert.equal(saved.observedResult, undefined);
      } else {
        assert.equal(
          saved.observedResult?.state,
          'completed',
          'result outbox failure must preserve the earlier native checkpoint',
        );
        assert.ok(saved.observedResult.output?.trim());
      }

      restoreStorage();
      const completed = await env.waitRun(
        original.id,
        (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
        node,
      );
      const next = await env.waitRun(
        work(queued).id,
        (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
        node,
      );
      assertRunning(node);
      assert.equal(completed.id, started.id);
      assert.equal(completed.dispatch.commandId, started.dispatch.commandId);
      assert.equal(completed.dispatch.input, started.dispatch.input);
      assert.equal(completed.instanceId, started.instanceId);
      assert.equal(completed.result?.state, 'completed');
      assert.ok(completed.result.output?.trim());
      assert.equal(completed.cleanup?.activityStopped, true);
      assert.ok(['exited', 'not_applicable'].includes(completed.cleanup.root));
      assert.ok(['exited', 'not_applicable'].includes(completed.cleanup.workload));
      const attempts = env.runs();
      assert.deepEqual(
        attempts.map((run) => run.workId),
        [original.id, work(queued).id],
      );
      const commands = env.commands();
      assert.equal(commands.length, 2, 'persistence retry must not submit another model input');
      const originalCommand = commands.find((command) => command.commandId === started.dispatch.commandId)!;
      assert.equal(originalCommand.receipt.admission, 'accepted');
      assert.equal(originalCommand.result?.output, completed.result.output);
      const actualInput = JSON.parse(originalCommand.fingerprint) as { payload: { input: string } };
      assert.equal(actualInput.payload.input, started.dispatch.input);
      const final = await env.detail(created.thread.id);
      const replies = final.posts.filter((post) => post.author.kind === 'agent');
      assert.equal(replies.length, 2);
      const originalReplies = replies.filter((post) => post.author.id === original.threadAgentId);
      assert.equal(originalReplies.length, 1);
      assert.equal(originalReplies[0]!.id, completed.finalPostId);
      assert.equal(originalReplies[0]!.body, completed.result.output);
      assert.equal(replies[1]!.id, next.finalPostId);
      assert.equal(work(final.posts.find((post) => post.id === queued.id)!).state, 'completed');
    } finally {
      restoreStorage();
      database.close();
    }
  });
}

test('清除待处理结果失败时回滚发布，重启后沿用已保存的交付并只发布一次', async (t) => {
  const env = await executionFixture(t, 'result-publication-restart');
  await env.agent('runner');
  const database = new DatabaseSync(env.database);
  database.exec('pragma busy_timeout=5000');
  const failure = 'injected pending result consumption failure';
  try {
    database.exec(`
      create trigger reject_result_consumption before delete on outbox
      when exists (select 1 from command where id=old.result_command_id and ${workerDispatch('command')})
      begin select raise(abort, '${failure}'); end;
    `);
    const created = await env.createThread('结果发布事务失败后恢复', '@runner 完成本轮。', env.invite('runner'));
    const original = work(created.posts[0]!);
    const node = env.app;
    await waitFor(
      async () => (node.child.exitCode !== null || node.child.signalCode !== null ? true : undefined),
      () => 'publication failure did not stop the service: ' + node.log(),
      10000,
    );
    await node.closed;
    assert.equal(node.child.signalCode, null);
    assert.ok(node.child.exitCode !== null && node.child.exitCode !== 0, node.log());
    assert.ok(node.log().includes(failure), node.log());

    const [uncertain] = env.runs();
    assert.equal(uncertain?.workId, original.id);
    assert.equal(uncertain.result, undefined);
    assert.equal(uncertain.finalPostId, undefined);
    const [saved] = env.commands();
    const result = saved?.result;
    assert.ok(result, '原执行结果必须在发布事务失败前落盘');
    assert.equal(result.state, 'completed');
    assert.ok(result.output?.trim());
    assert.ok('delivery' in result && result.delivery, '原执行结果应包含采集完成的交付');
    assert.equal(result.commandId, uncertain.dispatch.commandId);

    const resultMarker = database.prepare('select id, frame from outbox where result_command_id=?');
    const marker = resultMarker.get(result.commandId);
    assert.ok(marker);
    assert.equal(marker.frame, null);
    const threadPosts = database.prepare('select id from post where thread_id=? order by sequence');
    assert.deepEqual(
      threadPosts.all(created.thread.id).map((row) => row.id),
      [original.postId],
    );

    database.exec('drop trigger reject_result_consumption');
    const restarted = await env.startApp();
    const completed = await env.waitRun(
      original.id,
      (run) => run.state === 'completed' && !run.capacityHeld && !run.threadHeld,
      restarted,
    );
    assert.equal(completed.id, uncertain.id);
    assert.deepEqual(completed.result, result, '恢复应采用账本中同一次执行的完整结果');
    assert.deepEqual(
      env.runs().map((run) => run.id),
      [uncertain.id],
    );
    assert.deepEqual(
      env.commands().map((command) => command.commandId),
      [result.commandId],
    );
    assert.equal(resultMarker.get(result.commandId), undefined);
    const detail = await env.detail(created.thread.id);
    const replies = detail.posts.filter((post) => post.author.kind === 'agent');
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.id, completed.finalPostId);
    assert.equal(replies[0]!.body, result.output);
  } finally {
    database.exec('drop trigger if exists reject_result_consumption');
    database.close();
  }
});

test('终态持续无法保存时有界关闭并报错，不将未保存事实伪装为正常完成', async (t) => {
  const env = await executionFixture(t, 'fact-persistence-shutdown');
  await env.agent('runner', 'test/slow');
  await env.agent('helper');
  const node = env.app;
  const database = new DatabaseSync(env.database);
  database.exec('pragma busy_timeout=5000');
  try {
    database.exec(`
      create trigger reject_terminal_checkpoint before update on command
      when ${workerDispatch('new')} and (json_extract(new.body, '$.observedResult') is not null
        or json_extract(new.body, '$.result') is not null)
      begin select raise(fail, '${persistenceFailure}'); end;
    `);
    const created = await env.createThread('持久终态保存故障时关闭', '@runner 完成本轮。', env.invite('runner'));
    const original = work(created.posts[0]!);
    const started = await env.waitRun(original.id, (run) => run.started && !run.result, node);
    const queued = await env.post(created.thread.id, '@helper 原工作结束前保持等待。', env.invite('helper'));
    await waitFor(
      async () => {
        assertRunning(node);
        return node.log().includes(persistenceFailure) ? true : undefined;
      },
      () => 'persistent fault injection was not exercised: ' + node.log(),
    );
    const beforeClose = await env.detail(created.thread.id);
    assert.equal(work(beforeClose.posts.find((post) => post.id === queued.id)!).state, 'queued');
    const requestedAt = Date.now();
    await sendNodeControl(node, { type: 'stop' });
    await waitFor(
      async () => (node.child.exitCode !== null || node.child.signalCode !== null ? true : undefined),
      () => 'service shutdown stalled under a persistent storage fault: ' + node.log(),
      10000,
    );
    await node.closed;
    assert.ok(Date.now() - requestedAt < 10000);
    assert.equal(node.child.signalCode, null);
    assert.ok(
      node.child.exitCode !== null && node.child.exitCode !== 0,
      `unsaved native facts must make shutdown fail; exitCode=${node.child.exitCode}: ${node.log()}`,
    );
    assert.match(node.log(), /execution facts remain unpersisted/);
    database.exec('drop trigger reject_terminal_checkpoint');
    const restarted = await env.startApp();
    await env.waitRun(work(queued).id, (run) => run.state === 'completed' && !run.threadHeld, restarted);
    const afterClose = await env.detail(created.thread.id);
    assert.ok(afterClose.posts.every((post) => post.author.id !== original.threadAgentId));
    assert.equal(work(afterClose.posts[0]!).state, 'interrupted');
    assert.equal(work(afterClose.posts.find((post) => post.id === queued.id)!).state, 'completed');
    assert.equal(env.runs().length, 2);
    const interrupted = env.runs().find((run) => run.id === started.id)!;
    assert.equal(interrupted.result, undefined);
    assert.equal(interrupted.inputAccepted, true);
    assert.equal(interrupted.capacityHeld, false);
    assert.equal(interrupted.threadHeld, false);
    assert.equal(env.commands().length, 2);
    const command = env.commands().find((entry) => entry.commandId === started.dispatch.commandId)!;
    assert.equal(command.result, undefined);
    assert.equal(command.receipt.admission, 'accepted');
    assert.ok(command.issues?.some((issue) => issue.phase === 'cleanup' && issue.stop?.activityStopped));
  } finally {
    database.exec('drop trigger if exists reject_terminal_checkpoint');
    database.close();
  }
});
