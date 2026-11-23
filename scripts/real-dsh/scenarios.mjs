import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { processAlive } from './harness.mjs';
import { callArguments, calls, nativeText, verifyPostingFeedback } from './native.mjs';

function quote(value, kind) {
  return kind === 'pwsh' ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function nodeToolCommand(config, program, executable = process.execPath) {
  const prefix = config.shell.kind === 'pwsh' ? '& ' : '';
  if (process.platform === 'win32') executable = executable.replaceAll('\\', '/');
  return prefix + quote(executable, config.shell.kind) + ' -e ' + quote(program, config.shell.kind);
}

function toolInstructions(harness, command) {
  const fence = '`'.repeat(3);
  return `通过原生终端工具，在当前工作目录使用 ${JSON.stringify(harness.config.shell.executable)} (${harness.config.shell.kind}) 执行这条前台命令：\n\n${fence}${harness.config.shell.kind}\n${command}\n${fence}\n\n不要使用 powershell.exe，不要后台运行。`;
}

function assertResume(original, resumed, nonce) {
  assert.deepEqual(resumed.dispatch.resume, original.result.handle);
  assert.deepEqual(resumed.result.handle, original.result.handle);
  assert.equal(resumed.dispatch.execution.agentId, original.dispatch.execution.agentId);
  assert.equal(resumed.dispatch.execution.sessionId, original.dispatch.execution.sessionId);
  assert.notEqual(resumed.instanceId, original.instanceId);
  assert.ok(!resumed.dispatch.input.includes(nonce), 'the recall nonce must not appear in the new frozen input');
}

function assertNoTools(span) {
  assert.equal(calls(span).length, 0, 'native history recall must not read a file or rerun an earlier tool');
}

async function collaboration(h) {
  const [worker, helper] = h.agents;
  const nonceA = h.nonce();
  const nonceB = h.nonce();
  const marker = 'shared-' + h.nonce();
  const writeMarker = nodeToolCommand(
    h.config,
    `require("node:fs").writeFileSync("shared-marker.txt", ${JSON.stringify(marker)})`,
  );
  const created = await h.create(
    '真实 dsh 多参与者与原生恢复',
    `记住你自己的校验串 ${nonceA}，以后我会问你。不要在任何回复、Post、文件或工具参数中公开校验串。${toolInstructions(h, writeMarker)}\n创建文件后最终只回复 ACK_A，不要使用提及或发帖工具。`,
    { kind: 'registered_agent', id: worker.id },
  );
  const first = await h.complete(created.posts[0].work);
  assert.equal(first.result.output.trim(), 'ACK_A');
  const secondPost = await h.post(
    created.thread.id,
    `你是新邀请的独立参与者。记住你自己的校验串 ${nonceB}，以后我会问你。本轮不要调用工具或读写文件，不要披露校验串；最终只回复 ACK_B，不要使用提及。`,
    { kind: 'registered_agent', id: worker.id },
  );
  const second = await h.complete(secondPost.work);
  assert.equal(second.result.output.trim(), 'ACK_B');
  const readMarker = nodeToolCommand(
    h.config,
    'process.stdout.write(require("node:fs").readFileSync("shared-marker.txt", "utf8"))',
  );
  const thirdPost = await h.post(
    created.thread.id,
    `${toolInstructions(h, readMarker)}\n本轮最终只回复 SHARED: 后紧跟工具实际读取的文件内容，不要增加其他文字，不要使用提及。`,
    { kind: 'registered_agent', id: helper.id },
  );
  const third = await h.complete(thirdPost.work);
  assert.match(third.result.output.trim(), new RegExp(`^SHARED:\\s*${marker}$`, 'u'));
  assert.equal(first.registeredAgentId, second.registeredAgentId);
  assert.notEqual(first.registeredAgentId, third.registeredAgentId);
  assert.equal(new Set([first, second, third].map((run) => run.dispatch.execution.agentId)).size, 3);
  assert.equal(new Set([first, second, third].map((run) => run.dispatch.execution.sessionId)).size, 3);
  assert.equal(new Set([first, second, third].map((run) => run.result.handle.nativeId)).size, 3);
  for (const [run, registration] of [
    [first, worker],
    [second, worker],
    [third, helper],
  ]) {
    assert.equal(run.dispatch.config.model, registration.model);
    assert.deepEqual(run.dispatch.config.options ?? {}, registration.options ?? {});
  }
  const before = await h.detail(created.thread.id);
  assert.equal(readFileSync(path.join(before.workspaces[0].cwd, 'shared-marker.txt'), 'utf8'), marker);
  const oldPids = [h.control.child.pid, h.node.child.pid];
  await h.restart();
  assert.notEqual(h.control.child.pid, oldPids[0]);
  assert.notEqual(h.node.child.pid, oldPids[1]);
  const after = await h.detail(created.thread.id);
  assert.deepEqual(after.participants, before.participants);
  assert.equal(after.workspaces[0].cwd, before.workspaces[0].cwd);
  const resumed = [];
  for (const [original, nonce] of [
    [first, nonceA],
    [second, nonceB],
  ]) {
    const participant = after.participants.find((item) => item.id === original.dispatch.execution.agentId);
    const post = await h.post(
      created.thread.id,
      `请仅根据原生会话历史回忆你自己最初的校验串。不要调用工具，不要读取文件；最终只回复原串，不要使用提及。`,
      { kind: 'participant', id: participant.id },
    );
    const run = await h.complete(post.work);
    assertResume(original, run, nonce);
    assert.equal(run.result.output.trim(), nonce);
    resumed.push(run);
  }
  const spans = h.verifyNative();
  assert.equal(
    calls(spans.get(first.id)).filter((call) => callArguments(call).includes('shared-marker.txt')).length,
    1,
  );
  const sharedRead = calls(spans.get(third.id)).find((call) => callArguments(call).includes('shared-marker.txt'));
  assert.ok(sharedRead, 'the second registration must actually call a tool to read the shared file');
  assert.ok(
    spans
      .get(third.id)
      .some(
        (record) =>
          record.type === 'tool/result' &&
          record.data?.message?.toolCallId === sharedRead.data.callId &&
          nativeText(record).includes(marker),
      ),
  );
  assertNoTools(spans.get(second.id));
  for (const run of resumed) assertNoTools(spans.get(run.id));
  h.write('collaboration-evidence.json', {
    originalRunIds: [first.id, second.id, third.id],
    resumedRunIds: resumed.map((run) => run.id),
    originalNativeIds: [first, second, third].map((run) => run.result.handle.nativeId),
    sharedFileReadByTool: true,
    bothProcessesRestarted: true,
    recallValuesAbsentFromNewInputs: true,
  });
}

async function posting(h) {
  const nonce = h.nonce();
  // Participants always have a hyphen in their name. Check registrations before
  // publishing this input, so the requested invalid target cannot resolve.
  const invalidTarget = 'missing' + h.nonce();
  assert.ok(!invalidTarget.includes('-') && !h.agents.some((agent) => agent.name === invalidTarget));
  const rejectedText = '@' + invalidTarget + ' 请继续。';
  const rejectedBody = '`' + rejectedText + '`';
  const created = await h.create(
    '真实 dsh 发帖工具与提问接续',
    `记住校验串 ${nonce}，本轮不要在回复、Post、文件或工具参数中公开它，之后我会问你。依据输入 tools.post.instructions，实际调用 AMADEUS_POST_COMMAND / AMADEUS_INVOCATION_FILE 发帖。按下面顺序做四次独立的原生终端工具调用，每次收到工具结果后才能进行下一次：\n1. --id progress-op，正文“已读取 Thread 背景。”\n2. --id invalid-op，正文为 ${rejectedBody}（只发送代码内的正文，不带反引号）；应返回 invalid_argument。读取本次错误后才能继续。\n3. --id corrected-op，正文“已根据本轮工具错误修正。”\n4. --id question-op，正文“请选择蓝色或绿色，回答时请提及我的临时名字。”\n不能用脚本或并行调用预先安排多次操作；失败修正须用新ID。使用 ${JSON.stringify(h.config.shell.executable)} (${h.config.shell.kind})，不得使用 powershell.exe、直接HTTP或其他身份。四次调用后正常结束本轮，给出简短非空最终回复，说明等待颜色回答；最终回复不含校验串、提及或工具日志。不要再发额外Post。`,
    { kind: 'registered_agent', id: h.agents[0].id },
  );
  const work = created.posts[0].work;
  assert.ok(!created.participants.some((participant) => participant.name === invalidTarget));
  const first = await h.complete(work);
  const decisions = h.bodies('agent_post_operation');
  assert.equal(decisions.length, 4);
  assert.equal(decisions.filter((operation) => operation.result.failure).length, 1);
  const detail = await h.detail(created.thread.id);
  for (const decision of decisions) {
    assert.equal(decision.request.commandId, first.dispatch.commandId);
    assert.equal(decision.request.instanceId, first.instanceId);
    assert.equal(decision.request.execution.agentId, work.participantId);
    if (decision.result.postId) {
      const post = detail.posts.find((item) => item.id === decision.result.postId);
      assert.equal(post.body, decision.request.body);
      assert.equal(post.author.id, work.participantId);
    } else assert.ok(!detail.posts.some((post) => post.body === decision.request.body));
  }
  assert.ok(detail.posts.filter((post) => post.author.kind === 'agent').every((post) => !post.body.includes(nonce)));
  const answer = await h.post(
    created.thread.id,
    `我的选择是蓝色。不要调用工具或读取文件。根据原生会话中记住的校验串，最终只回复 RESULT:<原校验串>:蓝色，把占位内容换成你记住的原串。`,
    { kind: 'participant', id: work.participantId },
  );
  const resumed = await h.complete(answer.work);
  assertResume(first, resumed, nonce);
  assert.match(resumed.result.output.trim(), new RegExp(`^RESULT:\\s*${nonce}:\\s*蓝色$`, 'u'));
  const spans = h.verifyNative();
  verifyPostingFeedback(spans.get(first.id), decisions, rejectedText);
  assertNoTools(spans.get(resumed.id));
  h.write('posting-evidence.json', {
    initialRunId: first.id,
    resumedRunId: resumed.id,
    nativeId: first.result.handle.nativeId,
    actualCliOperations: decisions.length,
    errorReturnedBeforeCorrection: true,
    recallValueAbsentFromNewInput: true,
  });
}

async function stopResume(h) {
  const nonce = h.nonce();
  const marker = 'retained-' + h.nonce();
  const program = `const fs=require("node:fs");fs.writeFileSync("stop-retained.txt",${JSON.stringify(marker)});fs.writeFileSync("workload-pid.txt",String(process.pid));setTimeout(()=>{},300000)`;
  const command = nodeToolCommand(h.config, program);
  const created = await h.create(
    '真实受管工具停止与原生恢复',
    `记住校验串 ${nonce}，不要在任何回复、Post、文件或工具参数中公开它，之后我会问你。${toolInstructions(h, command)}\n这条命令会写入标记和该受管进程的原生PID，再前台等待。只做这一次工具调用，不要后台运行，不要提前结束，不要替换为反复短任务，不要调用发帖工具。保持等待，由用户从Amadeus停止本轮，不要自行发布最终完成回复。`,
    { kind: 'registered_agent', id: h.agents[0].id },
  );
  const work = created.posts[0].work;
  const first = await h.wait(() => {
    const run = h.runs().find((item) => item.workId === work.id);
    assert.ok(!run?.result, 'the long tool ended before the product stop request');
    return run?.started &&
      run.instanceId &&
      h.bodies('session').find((session) => session.id === work.sessionId)?.handle
      ? run
      : undefined;
  }, 'long native tool start');
  const native = h.bodies('session').find((session) => session.id === work.sessionId).handle;
  const detail = await h.detail(created.thread.id);
  const markerFile = path.join(detail.workspaces[0].cwd, 'stop-retained.txt');
  const pidFile = path.join(detail.workspaces[0].cwd, 'workload-pid.txt');
  const pid = await h.wait(() => {
    assert.ok(!h.runs().find((run) => run.id === first.id)?.result, 'the tool must remain foreground until stopped');
    try {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      return readFileSync(markerFile, 'utf8') === marker && Number.isSafeInteger(pid) && pid > 0 && processAlive(pid)
        ? pid
        : undefined;
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }, 'native tool PID and retained file');
  const before = { markerMtime: statSync(markerFile).mtimeMs, pidMtime: statSync(pidFile).mtimeMs };
  const stopped = await h.api(`/api/threads/${created.thread.id}/works/${work.id}/stop`, {});
  assert.ok(stopped.stopId);
  const ended = await h.wait(
    () => h.runs().find((run) => run.id === first.id && !run.nodeHeld && !run.threadHeld),
    'product stop confirmation',
    30000,
  );
  await h.wait(() => !processAlive(pid), 'managed tool PID exit', 10000);
  const decision = h.bodies('work_stop').find((stop) => stop.id === stopped.stopId);
  const proof = ended.cleanup ?? decision?.receipt?.stop;
  assert.equal(decision?.state, 'confirmed');
  assert.equal(proof?.mode, 'process');
  assert.equal(proof.activityStopped, true);
  assert.equal(proof.sessionUsable, false);
  assert.equal(proof.root, 'exited');
  assert.equal(proof.workload, 'exited');
  assert.equal(ended.finalPostId, undefined);
  if (ended.result) assert.equal(ended.result.state, 'cancelled');
  const answer = await h.post(
    created.thread.id,
    `前一项已停止，不要重跑工具，也不要调用工具或读取文件。只根据原生会话历史回忆之前的校验串，最终只回复 RESUMED:<原校验串>，用记住的原串替换占位内容。`,
    { kind: 'participant', id: work.participantId },
  );
  const resumed = await h.complete(answer.work);
  assert.deepEqual(resumed.dispatch.resume, native);
  assert.deepEqual(resumed.result.handle, native);
  assert.equal(resumed.dispatch.execution.agentId, work.participantId);
  assert.equal(resumed.dispatch.execution.sessionId, work.sessionId);
  assert.notEqual(resumed.instanceId, first.instanceId);
  assert.ok(!resumed.dispatch.input.includes(nonce));
  assert.match(resumed.result.output.trim(), new RegExp(`^RESUMED:\\s*${nonce}$`, 'u'));
  assert.equal(readFileSync(markerFile, 'utf8'), marker);
  assert.equal(statSync(markerFile).mtimeMs, before.markerMtime);
  assert.equal(statSync(pidFile).mtimeMs, before.pidMtime);
  assert.equal(processAlive(pid), false);
  const spans = h.verifyNative();
  assert.equal(
    calls(spans.get(first.id)).filter(
      (call) => callArguments(call).includes('stop-retained.txt') && callArguments(call).includes('process.pid'),
    ).length,
    1,
    'the long managed tool must actually run once',
  );
  assertNoTools(spans.get(resumed.id));
  h.write('stop-resume-evidence.json', {
    initialRunId: first.id,
    resumedRunId: resumed.id,
    nativeId: native.nativeId,
    stopId: stopped.stopId,
    workloadPid: pid,
    workloadExited: true,
    proof,
    retainedFilesUnchanged: true,
    recallValueAbsentFromNewInput: true,
  });
}

export const runScenario = { collaboration, posting, 'stop-resume': stopResume };
