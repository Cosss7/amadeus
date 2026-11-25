import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { instanceFile, stopInstance } from '../../apps/cli/src/instance-control.ts';
import { freePort, ROOT } from './helpers.ts';

test('离线演示启动独立项目，发布回复，接续本 Thread 中原 Agent 的会话并停止实例', async () => {
  const port = await freePort();
  const started = Date.now();
  const result = spawnSync(process.execPath, ['apps/cli/src/demo.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      AMADEUS_PORT: String(port),
      AMADEUS_DSH_BIN: path.join(ROOT, '.build', 'must-not-enable-dsh.mjs'),
    },
    encoding: 'utf8',
    timeout: 35000,
  });
  const elapsedMs = Date.now() - started;
  let cleanupError: unknown;
  if (result.status !== 0) {
    try {
      await stopInstance(ROOT, `http://127.0.0.1:${port}`);
    } catch (error) {
      cleanupError = error;
    }
  }
  assert.equal(
    result.status,
    0,
    JSON.stringify({
      elapsedMs,
      status: result.status,
      signal: result.signal,
      errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
      error: result.error?.message,
      cleanupError: cleanupError ? String(cleanupError) : undefined,
    }) +
      '\n' +
      result.stdout +
      '\n' +
      result.stderr,
  );
  const output = JSON.parse(result.stdout.trim().split('\n')[0]!);
  assert.equal(output.base, 'http://127.0.0.1:' + port);
  assert.ok(output.agent.id);
  assert.equal(output.agent.engineId, 'fake');
  assert.equal(output.thread.thread.projectId, output.project.id);
  assert.equal(output.thread.threadAgents.length, 1);
  const [threadAgent] = output.thread.threadAgents;
  assert.equal(threadAgent.registeredAgentId, output.agent.id);

  const workspace = output.thread.workspaces[0];
  assert.ok(path.resolve(output.repository).startsWith(path.resolve(ROOT, '.build') + path.sep));
  assert.equal(path.dirname(output.database), path.dirname(output.repository));
  assert.ok(existsSync(output.database));
  assert.equal(workspace.state, 'ready');
  assert.equal(workspace.threadId, output.thread.thread.id);
  assert.equal(workspace.repository, output.repository);
  assert.notEqual(workspace.cwd, output.repository);
  assert.equal(workspace.baseRevision, output.baseRevision);
  assert.equal(output.worktreeRevision, output.baseRevision);
  assert.equal(output.worktreeBaseline, '# Amadeus workspace demo\n');

  const [invitation, firstReply, continuation, secondReply] = output.thread.posts;
  assert.equal(output.thread.posts.length, 4);
  assert.equal(output.runs.length, 2);
  const [firstRun, secondRun] = output.runs;
  for (const [trigger, reply, run] of [
    [invitation, firstReply, firstRun],
    [continuation, secondReply, secondRun],
  ]) {
    assert.equal(trigger.author.kind, 'user');
    assert.equal(trigger.work.state, 'completed');
    assert.equal(trigger.work.threadAgentId, threadAgent.id);
    assert.equal(trigger.work.sessionId, threadAgent.sessionId);
    assert.equal(trigger.work.id, run.workId);
    assert.equal(reply.author.kind, 'agent');
    assert.equal(reply.author.id, threadAgent.id);
    assert.equal(reply.id, run.finalPostId);
    assert.equal(reply.body, run.output);
    assert.ok(reply.body.trim());
  }
  assert.ok(firstRun.nativeId);
  assert.equal(firstRun.resumeNativeId, undefined);
  assert.equal(secondRun.resumeNativeId, firstRun.nativeId);
  assert.equal(secondRun.nativeId, firstRun.nativeId);

  assert.equal(existsSync(instanceFile(ROOT, output.base)), false);
  await assert.rejects(fetch(output.base + '/health', { signal: AbortSignal.timeout(1000) }));
});
