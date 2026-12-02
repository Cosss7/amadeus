import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { WorkView } from '../../packages/contract/src/index.ts';
import type { RealDshAcceptanceConfig, RealDshScenarioSpec } from './config.ts';
import { processAlive, type Harness } from './harness.ts';
import { callArguments, calls, nativeText, verifyPostingFeedback } from './native.ts';

function quote(value: string, kind: 'pwsh' | 'bash'): string {
  return kind === 'pwsh' ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function nodeToolCommand(
  config: Pick<RealDshAcceptanceConfig, 'shell'>,
  program: string,
  executable = process.execPath,
): string {
  const prefix = config.shell.kind === 'pwsh' ? '& ' : '';
  const normalized = process.platform === 'win32' ? executable.replaceAll('\\', '/') : executable;
  return prefix + quote(normalized, config.shell.kind) + ' -e ' + quote(program, config.shell.kind);
}

function toolInstructions(harness: Harness, command: string): string {
  const fence = '`'.repeat(3);
  return `选择当前工作目录中的原生 ${harness.config.shell.kind} 终端工具，把下面代码块内的一行原样作为工具的前台命令参数：\n\n${fence}${harness.config.shell.kind}\n${command}\n${fence}\n\n终端工具已在 shell 内执行此命令。直接传入上面的命令，不要再套一层 shell，也不要后台运行。`;
}

async function collaboration(h: Harness): Promise<void> {
  const worker = h.agents[0]!;
  const helper = h.agents[1]!;
  const nonceA = h.nonce();
  const nonceB = h.nonce();
  const marker = 'shared-' + h.nonce();
  const writeMarker = nodeToolCommand(
    h.config,
    `require("node:fs").writeFileSync("shared-marker.txt", ${JSON.stringify(marker)})`,
  );

  const created = await h.create(
    '真实 dsh 多 Agent 协作与原生恢复',
    `记住你自己的校验串 ${nonceA}，以后我会问你。不要在任何回复、Post、文件或工具参数中公开校验串。${toolInstructions(h, writeMarker)}\n创建文件后最终只回复 ACK_A，不要使用提及或发帖工具。`,
    { kind: 'registered_agent', id: worker.id },
  );
  const first = await h.complete(created.posts[0]!.work!);
  assert.equal(first.reply.body.trim(), 'ACK_A');

  const secondPost = await h.post(
    created.thread.id,
    `你是刚受邀加入本 Thread 的 Agent。记住你自己的校验串 ${nonceB}，以后我会问你。本轮不要调用工具或读写文件，不要披露校验串；最终只回复 ACK_B，不要使用提及。`,
    { kind: 'registered_agent', id: worker.id },
  );
  const second = await h.complete(secondPost.work!);
  assert.equal(second.reply.body.trim(), 'ACK_B');

  const readMarker = nodeToolCommand(
    h.config,
    'process.stdout.write(require("node:fs").readFileSync("shared-marker.txt", "utf8"))',
  );
  const thirdPost = await h.post(
    created.thread.id,
    `${toolInstructions(h, readMarker)}\n本轮最终只回复 SHARED: 后紧跟工具实际读取的文件内容，不要增加其他文字，不要使用提及。`,
    { kind: 'registered_agent', id: helper.id },
  );
  const third = await h.complete(thirdPost.work!);
  assert.match(third.reply.body.trim(), new RegExp(`^SHARED:\\s*${marker}$`, 'u'));

  assert.equal(new Set([first.work.threadAgentId, second.work.threadAgentId, third.work.threadAgentId]).size, 3);
  assert.equal(new Set([first.work.sessionId, second.work.sessionId, third.work.sessionId]).size, 3);

  const before = await h.detail(created.thread.id);
  assert.ok(before.workspace?.cwd, 'Expected ready workspace cwd');
  assert.equal(readFileSync(path.join(before.workspace.cwd, 'shared-marker.txt'), 'utf8'), marker);

  const previousPid = h.daemonPid;
  await h.restart();
  assert.notEqual(h.daemonPid, previousPid);

  const after = await h.detail(created.thread.id);
  assert.deepEqual(after.threadAgents, before.threadAgents);
  assert.equal(after.workspace?.cwd, before.workspace.cwd);

  const resumedWorks: WorkView[] = [];
  for (const [original, nonce] of [
    [first, nonceA],
    [second, nonceB],
  ] as const) {
    const threadAgent = after.threadAgents.find((item) => item.id === original.work.threadAgentId);
    assert.ok(threadAgent, 'Expected original ThreadAgent after restart');
    const replyPost = await h.post(
      created.thread.id,
      `请仅根据原生会话历史回忆你自己最初的校验串。不要调用工具，不要读取文件；最终只回复原串，不要使用提及。`,
      { kind: 'thread_agent', id: threadAgent.id },
    );
    const resumed = await h.complete(replyPost.work!);
    assert.equal(resumed.work.threadAgentId, original.work.threadAgentId);
    assert.equal(resumed.work.sessionId, original.work.sessionId);
    assert.equal(resumed.reply.body.trim(), nonce);
    resumedWorks.push(resumed.work);
  }

  const spans = await h.verifyNative();
  const runs = h.runs();
  const runForWork = (workId: string) => {
    const found = runs.find((r) => r.work_id === workId);
    assert.ok(found, `Missing persisted run for work ${workId}`);
    return found;
  };
  const firstRun = runForWork(first.work.id);
  const secondRun = runForWork(second.work.id);
  const thirdRun = runForWork(third.work.id);
  const resumedRuns = resumedWorks.map((w) => runForWork(w.id));

  assert.equal(new Set([firstRun.native_session_id, secondRun.native_session_id, thirdRun.native_session_id]).size, 3);
  assert.equal(resumedRuns[0]!.native_session_id, firstRun.native_session_id);
  assert.equal(resumedRuns[1]!.native_session_id, secondRun.native_session_id);

  assert.equal(
    calls(spans.get(firstRun.id)!).filter((call) => callArguments(call).includes('shared-marker.txt')).length,
    1,
  );
  const sharedRead = calls(spans.get(thirdRun.id)!).find((call) => callArguments(call).includes('shared-marker.txt'));
  assert.ok(sharedRead, 'the second registration must actually call a tool to read the shared file');
  assert.ok(
    spans
      .get(thirdRun.id)!
      .some(
        (record) =>
          record.type === 'tool/result' &&
          record.data?.message?.toolCallId === sharedRead.data?.callId &&
          nativeText(record).includes(marker),
      ),
  );
  assert.equal(calls(spans.get(secondRun.id)!).length, 0);
  for (const run of resumedRuns) {
    assert.equal(calls(spans.get(run.id)!).length, 0, 'native history recall must not rerun an earlier tool');
  }

  h.write('collaboration-evidence.json', {
    originalRunIds: [firstRun.id, secondRun.id, thirdRun.id],
    resumedRunIds: resumedRuns.map((run) => run.id),
    originalNativeIds: [firstRun.native_session_id, secondRun.native_session_id, thirdRun.native_session_id],
    sharedFileReadByTool: true,
    daemonRestarted: true,
  });
}

async function posting(h: Harness): Promise<void> {
  const nonce = h.nonce();
  const invalidTarget = 'missing' + h.nonce();
  assert.ok(!invalidTarget.includes('-') && !h.agents.some((agent) => agent.name === invalidTarget));
  const rejectedText = '@' + invalidTarget + ' 请继续。';
  const rejectedBody = '`' + rejectedText + '`';
  const created = await h.create(
    '真实 dsh 发帖工具与提问接续',
    `记住校验串 ${nonce}，本轮不要在回复、Post、文件或工具参数中公开它，之后我会问你。使用 \`node ${path.resolve(h.root, 'apps/cli/src/main.ts')} post --request-id <ID> <正文>\` 发帖。按下面顺序做四次独立的原生终端工具调用，每次收到工具结果后才能进行下一次：\n1. --request-id progress-op，正文“已读取 Thread 背景。”\n2. --request-id invalid-op，正文为 ${rejectedBody}（只发送代码内的正文，不带反引号）；应返回 invalid_argument。读取本次错误后才能继续。\n3. --request-id corrected-op，正文“已根据本轮工具错误修正。”\n4. --request-id question-op，正文“请选择蓝色或绿色，回答时请提及我的临时名字。”\n不能用脚本或并行调用预先安排多次操作；失败修正须用新ID。使用 ${JSON.stringify(h.config.shell.executable)} (${h.config.shell.kind})，不得使用 powershell.exe、直接HTTP或其他身份。四次调用后正常结束本轮，给出简短非空最终回复，说明等待颜色回答；最终回复不含校验串、提及或工具日志。不要再发额外Post。`,
    { kind: 'registered_agent', id: h.agents[0]!.id },
  );
  const work = created.posts[0]!.work!;
  const first = await h.complete(work);
  const detail = await h.detail(created.thread.id);
  assert.ok(detail.posts.filter((post) => post.author.kind === 'agent').every((post) => !post.body.includes(nonce)));

  const answer = await h.post(
    created.thread.id,
    `我的选择是蓝色。不要调用工具或读取文件。根据原生会话中记住的校验串，最终只回复 RESULT:<原校验串>:蓝色，把占位内容换成你记住的原串。`,
    { kind: 'thread_agent', id: work.threadAgentId! },
  );
  const resumed = await h.complete(answer.work!);
  assert.equal(resumed.work.sessionId, first.work.sessionId);
  assert.match(resumed.reply.body.trim(), new RegExp(`^RESULT:\\s*${nonce}:\\s*蓝色$`, 'u'));

  const spans = await h.verifyNative();
  const runs = h.runs();
  const firstRun = runs.find((r) => r.work_id === first.work.id)!;
  const resumedRun = runs.find((r) => r.work_id === resumed.work.id)!;
  assert.equal(resumedRun.native_session_id, firstRun.native_session_id);

  const operations = h.postOperations();
  assert.equal(operations.length, 3);
  verifyPostingFeedback(spans.get(firstRun.id)!, operations);
  assert.equal(calls(spans.get(resumedRun.id)!).length, 0);

  h.write('posting-evidence.json', {
    initialRunId: firstRun.id,
    resumedRunId: resumedRun.id,
    nativeId: firstRun.native_session_id,
    actualCliOperations: operations.length,
    errorReturnedBeforeCorrection: true,
  });
}

async function stopResume(h: Harness): Promise<void> {
  const nonce = h.nonce();
  const marker = 'retained-' + h.nonce();
  const program = `const fs=require("node:fs");fs.writeFileSync("stop-retained.txt",${JSON.stringify(marker)});fs.writeFileSync("workload-pid.txt",String(process.pid));setTimeout(()=>{},300000)`;
  const command = nodeToolCommand(h.config, program);
  const created = await h.create(
    '真实受管工具停止与原生恢复',
    `记住校验串 ${nonce}，不要在任何回复、Post、文件或工具参数中公开它，之后我会问你。${toolInstructions(h, command)}\n这条命令会写入标记和该受管进程的原生PID，再前台等待。只做这一次工具调用，不要后台运行，不要提前结束，不要替换为反复短任务，不要调用发帖工具。保持等待，由用户从Amadeus停止本轮，不要自行发布最终完成回复。`,
    { kind: 'registered_agent', id: h.agents[0]!.id },
  );
  const work = created.posts[0]!.work!;
  const detail = await h.wait(async () => {
    const current = await h.detail(created.thread.id);
    const currentWork = current.posts[0]?.work;
    if (currentWork?.state === 'running' && current.workspace?.cwd) return current;
    return undefined;
  }, 'long native tool start');

  const markerFile = path.join(detail.workspace!.cwd!, 'stop-retained.txt');
  const pidFile = path.join(detail.workspace!.cwd!, 'workload-pid.txt');
  const pid = await h.wait(() => {
    try {
      const parsedPid = Number(readFileSync(pidFile, 'utf8').trim());
      return readFileSync(markerFile, 'utf8') === marker &&
        Number.isSafeInteger(parsedPid) &&
        parsedPid > 0 &&
        processAlive(parsedPid)
        ? parsedPid
        : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }, 'native tool PID and retained file');

  const before = { markerMtime: statSync(markerFile).mtimeMs, pidMtime: statSync(pidFile).mtimeMs };
  await h.api(`/api/threads/${created.thread.id}/works/${work.id}/stop`, {});
  await h.wait(
    async () => {
      const current = await h.detail(created.thread.id);
      const currentWork = current.posts[0]?.work;
      return currentWork?.state === 'cancelled' && !currentWork.canStop && !currentWork.cleanupPending;
    },
    'product stop confirmation',
    30_000,
  );
  await h.wait(() => !processAlive(pid), 'managed tool PID exit', 10_000);

  const answer = await h.post(
    created.thread.id,
    `前一项已停止，不要重跑工具，也不要调用工具或读取文件。只根据原生会话历史回忆之前的校验串，最终只回复 RESUMED:<原校验串>，用记住的原串替换占位内容。`,
    { kind: 'thread_agent', id: work.threadAgentId! },
  );
  const resumed = await h.complete(answer.work!);
  assert.equal(resumed.work.sessionId, work.sessionId);
  assert.match(resumed.reply.body.trim(), new RegExp(`^RESUMED:\\s*${nonce}$`, 'u'));
  assert.equal(readFileSync(markerFile, 'utf8'), marker);
  assert.equal(statSync(markerFile).mtimeMs, before.markerMtime);
  assert.equal(statSync(pidFile).mtimeMs, before.pidMtime);
  assert.equal(processAlive(pid), false);

  const spans = await h.verifyNative();
  const runs = h.runs();
  const firstRun = runs.find((r) => r.work_id === work.id)!;
  const resumedRun = runs.find((r) => r.work_id === resumed.work.id)!;
  assert.equal(firstRun.published_post_id, null);
  assert.equal(resumedRun.native_session_id, firstRun.native_session_id);
  assert.equal(
    calls(spans.get(firstRun.id)!).filter(
      (call) => callArguments(call).includes('stop-retained.txt') && callArguments(call).includes('process.pid'),
    ).length,
    1,
    'the long managed tool must actually run once',
  );
  assert.equal(calls(spans.get(resumedRun.id)!).length, 0);

  h.write('stop-resume-evidence.json', {
    initialRunId: firstRun.id,
    resumedRunId: resumedRun.id,
    nativeId: firstRun.native_session_id,
    workloadPid: pid,
    workloadExited: true,
    retainedFilesUnchanged: true,
  });
}

export const runScenario: Record<RealDshScenarioSpec['name'], (harness: Harness) => Promise<void>> = {
  collaboration,
  posting,
  'stop-resume': stopResume,
};
