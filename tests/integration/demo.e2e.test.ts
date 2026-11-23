import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { stopInstance } from '../../apps/cli/src/instance-control.ts';
import { fixture, freePort, ROOT } from './helpers.ts';

test('一条命令演示同注册独立邀请、接续、交接、主动发帖提问与单项取消停止', async (t) => {
  const env = fixture(t, 'demo');
  const port = await freePort();
  const started = Date.now();
  const result = spawnSync(process.execPath, ['apps/cli/src/demo.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      AMADEUS_PORT: String(port),
      AMADEUS_CONTROL_DB: path.join(env.directory, 'control.db'),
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
  assert.equal(output.projects.length, 1);
  assert.deepEqual(output.agents, output.registeredBeforeInvitations, '邀请和接续不能新增或改写注册配置');
  assert.deepEqual(output.agents.map((agent: { name: string }) => agent.name).sort(), [
    'collaborator',
    'dsh',
    'editor',
    'fake',
    'helper',
    'post-helper',
    'poster',
    'reviewer',
    'waiter',
  ]);
  assert.ok(
    output.agents
      .filter((agent: { name: string }) => ['dsh', 'helper'].includes(agent.name))
      .every((agent: { engineId: string }) => agent.engineId === 'dsh'),
  );
  assert.equal(output.agents.find((agent: { name: string }) => agent.name === 'fake').engineId, 'fake');
  assert.equal(output.agents.find((agent: { name: string }) => agent.name === 'dsh').options.maxTokens, 4096);
  assert.equal(output.agents.find((agent: { name: string }) => agent.name === 'helper').options.maxTokens, 8192);
  assert.ok(
    output.nodes.some(
      (node: { ready: boolean; projects: Array<{ id: string }> }) =>
        node.ready && node.projects.some((project) => project.id === output.projects[0].id),
    ),
  );
  assert.equal(output.threads.length, 6);
  assert.ok(output.threads.some((thread: { id: string }) => thread.id === output.thread.thread.id));
  assert.equal(output.thread.thread.projectId, output.projects[0].id);
  assert.equal(output.thread.posts.length, 6);
  assert.deepEqual(
    output.thread.posts.map((post: { sequence: number }) => post.sequence),
    [1, 2, 3, 4, 5, 6],
  );
  assert.ok(
    output.thread.posts.every(
      (post: { author: { kind: string; name: string } }) =>
        post.author.kind === 'user' && post.author.name === '演示用户',
    ),
  );
  assert.equal(output.thread.posts[0].work, undefined);
  assert.equal(output.thread.posts[1].work, undefined);
  assert.equal(output.thread.participants.length, 3);
  assert.equal(
    new Set(output.thread.participants.map((participant: { sessionId: string }) => participant.sessionId)).size,
    3,
  );
  assert.equal(output.queue.length, 4);
  assert.deepEqual(
    output.queue.map((work: { sequence: number }) => work.sequence),
    [1, 2, 3, 4],
  );
  assert.ok(output.queue.every((work: { state: string }) => work.state === 'queued'));
  assert.notEqual(output.queue[0].participantId, output.queue[1].participantId);
  assert.notEqual(output.queue[0].sessionId, output.queue[1].sessionId);
  assert.equal(output.queue[2].participantId, output.queue[0].participantId);
  assert.equal(output.queue[2].sessionId, output.queue[0].sessionId);
  assert.ok(output.queue[0].participantName.startsWith('dsh-'));
  assert.ok(output.queue[3].participantName.startsWith('helper-'));
  assert.equal(
    output.threads.find((thread: { id: string }) => thread.id === output.thread.thread.id).lastPost.id,
    output.thread.posts.at(-1).id,
  );
  assert.notEqual(path.resolve(output.projects[0].repository), path.resolve(ROOT));
  assert.ok(path.resolve(output.projects[0].repository).startsWith(path.resolve(ROOT, '.build') + path.sep));
  assert.equal(output.thread.workspace.state, 'ready');
  assert.equal(output.thread.workspace.id, output.thread.thread.id);
  assert.equal(output.thread.workspace.repository, output.projects[0].repository);
  assert.equal(output.thread.workspace.baseRevision, output.workspaceEvidence.baseRevision);
  assert.equal(output.workspaceEvidence.worktreeRevision, output.workspaceEvidence.baseRevision);
  assert.equal(output.workspaceEvidence.content, '# Amadeus workspace demo\n');
  assert.notEqual(output.executionThread.thread.id, output.thread.thread.id);
  assert.equal(output.executionThread.posts.length, 6);
  assert.equal(output.executionThread.participants.length, 2);
  assert.equal(output.executionThread.posts[0].author.kind, 'user');
  assert.equal(output.executionThread.posts[0].work.state, 'completed');
  assert.equal(output.executionThread.posts[1].author.kind, 'agent');
  assert.equal(output.executionThread.posts[1].author.id, output.executionThread.posts[0].work.participantId);
  assert.equal(output.executionThread.posts[1].body, output.executionEvidence.output);
  assert.equal(output.executionThread.posts[1].id, output.executionEvidence.finalPostId);
  assert.equal(output.executionThread.workspace.state, 'ready');
  assert.notEqual(output.executionThread.workspace.cwd, output.thread.workspace.cwd);
  assert.ok(output.executionEvidence.output.trim());
  assert.ok(output.executionEvidence.handle.nativeId);
  assert.equal(output.executionEvidence.handle.sessionId, output.executionThread.posts[0].work.sessionId);
  assert.equal(output.executionEvidence.handle.engineId, 'fake');
  assert.equal(
    output.executionEvidence.registeredAgentId,
    output.agents.find((agent: { name: string }) => agent.name === 'fake').id,
  );
  assert.equal(output.executionEvidence.threadHeld, false);
  assert.equal(output.executionEvidence.nodeHeld, false);
  const snapshot = JSON.parse(output.executionEvidence.input);
  assert.equal(snapshot.thread.id, output.executionThread.thread.id);
  assert.equal(snapshot.triggerPost.id, output.executionThread.posts[0].id);
  assert.equal(snapshot.workingDirectory, output.executionThread.workspace.cwd);
  const invitations = output.publicationEvidence.execution;
  const registeredFake = output.agents.find((agent: { name: string }) => agent.name === 'fake');
  assert.equal(invitations.length, 3);
  assert.equal(invitations[0].runId, output.executionEvidence.runId);
  assert.equal(new Set(invitations.map((run: { participantId: string }) => run.participantId)).size, 2);
  assert.equal(new Set(invitations.map((run: { sessionId: string }) => run.sessionId)).size, 2);
  assert.equal(new Set(invitations.map((run: { nativeId: string }) => run.nativeId)).size, 2);
  assert.notEqual(invitations[0].participantId, invitations[1].participantId);
  assert.notEqual(invitations[0].sessionId, invitations[1].sessionId);
  assert.notEqual(invitations[0].nativeId, invitations[1].nativeId);
  assert.equal(invitations[2].participantId, invitations[0].participantId);
  assert.equal(invitations[2].sessionId, invitations[0].sessionId);
  assert.equal(invitations[2].nativeId, invitations[0].nativeId);
  assert.equal(invitations[0].resumeNativeId, undefined);
  assert.equal(invitations[1].resumeNativeId, undefined);
  assert.equal(invitations[2].resumeNativeId, invitations[0].nativeId);
  for (const run of invitations) {
    assert.ok(run.nativeId);
    assert.equal(run.registeredAgentId, registeredFake.id);
    assert.equal(run.workspaceId, output.executionThread.thread.id);
    assert.equal(run.workingDirectory, output.executionThread.workspace.cwd);
    assert.deepEqual(run.config, { engineId: registeredFake.engineId, cwd: output.projects[0].repository });
    const reply = output.executionThread.posts.find((post: { id: string }) => post.id === run.finalPostId);
    assert.equal(reply.author.id, run.participantId);
    assert.equal(reply.author.kind, 'agent');
  }
  assert.ok(
    output.executionThread.posts.every(
      (post: { work?: { state: string } }) => !post.work || post.work.state === 'completed',
    ),
  );
  assert.match(result.stdout, /同一 fake 注册的两次邀请独立执行并接续原会话/);
  const collaboration = output.publicationEvidence.collaboration;
  assert.equal(output.collaborationThread.participants.length, 2);
  assert.equal(output.collaborationThread.posts.length, 6);
  assert.equal(
    output.collaborationThread.posts.filter((post: { author: { kind: string } }) => post.author.kind === 'agent')
      .length,
    4,
  );
  assert.equal(collaboration.length, 4);
  assert.equal(new Set(collaboration.map((run: { nativeId: string }) => run.nativeId)).size, 2);
  assert.equal(collaboration[0].nativeId, collaboration[2].nativeId);
  assert.equal(collaboration[0].nativeId, collaboration[3].nativeId);
  assert.notEqual(collaboration[0].nativeId, collaboration[1].nativeId);
  assert.ok(
    collaboration.every((run: { workspaceId: string }) => run.workspaceId === output.collaborationThread.thread.id),
  );
  assert.ok(
    output.collaborationThread.posts.every(
      (post: { work?: { state: string } }) => !post.work || post.work.state === 'completed',
    ),
  );
  const corrections = output.publicationEvidence.corrections;
  assert.equal(corrections.length, 3);
  assert.equal(new Set(corrections.map((run: { workId: string }) => run.workId)).size, 1);
  assert.equal(new Set(corrections.map((run: { nativeId: string }) => run.nativeId)).size, 1);
  assert.ok(corrections[0].publicationFailure.message);
  assert.ok(corrections[1].publicationFailure.message);
  assert.ok(!corrections[0].finalPostId && !corrections[1].finalPostId);
  assert.equal(corrections[1].feedbackFor, corrections[0].runId);
  assert.equal(corrections[2].feedbackFor, corrections[1].runId);
  assert.equal(output.correctionThread.participants.length, 1);
  assert.equal(output.correctionThread.posts.length, 2);
  assert.equal(output.correctionThread.posts[0].work.state, 'completed');
  assert.equal(output.correctionThread.posts[1].author.kind, 'agent');
  assert.equal(output.correctionThread.posts[1].id, corrections[2].finalPostId);
  assert.equal(output.activeThread.participants.length, 2);
  assert.equal(output.activeThread.posts.length, 10);
  assert.equal(
    output.activeThread.posts.filter((post: { author: { kind: string } }) => post.author.kind === 'agent').length,
    8,
  );
  assert.ok(
    output.activeThread.posts.every(
      (post: { work?: { state: string } }) => !post.work || post.work.state === 'completed',
    ),
  );
  assert.equal(output.postOperations.length, 7);
  assert.equal(
    output.postOperations.filter((operation: { result: { failure?: unknown } }) => operation.result.failure).length,
    2,
  );
  for (const operation of output.postOperations) {
    if (operation.result.failure) {
      assert.ok(operation.result.failure.message);
      assert.ok(!output.activeThread.posts.some((post: { body: string }) => post.body === operation.request.body));
    } else {
      const published = output.activeThread.posts.find((post: { id: string }) => post.id === operation.result.postId);
      assert.equal(published.body, operation.request.body);
      assert.equal(published.author.id, operation.request.execution.agentId);
    }
  }
  const active = output.publicationEvidence.active;
  assert.equal(active.length, 3, '工作中工具错误不会另外提交引擎输入');
  assert.equal(active[0].nativeId, active[2].nativeId);
  assert.notEqual(active[0].nativeId, active[1].nativeId);
  assert.ok(
    active.every(
      (run: { publicationFailure?: unknown; feedbackFor?: unknown }) => !run.publicationFailure && !run.feedbackFor,
    ),
  );
  for (const run of active)
    assert.ok(output.activeThread.posts.some((post: { id: string }) => post.id === run.finalPostId));
  assert.match(result.stdout, /fake 已完成回复发布、多参与者交接、原会话接续和两次校验修正/);
  assert.match(result.stdout, /工作中主动发帖与提问接续/);
  assert.equal(output.interruptionThread.posts.length, 4);
  assert.equal(output.interruptionThread.participants.length, 3);
  const interruptedWork = output.interruptionThread.posts[0].work;
  const cancelledQueue = output.interruptionThread.posts[1].work;
  const retainedQueue = output.interruptionThread.posts[2].work;
  assert.equal(interruptedWork.state, 'cancelled');
  assert.ok(interruptedWork.stopId);
  assert.equal(cancelledQueue.state, 'cancelled');
  assert.equal(cancelledQueue.stopId, undefined);
  assert.equal(retainedQueue.state, 'completed');
  assert.equal(output.interruptionThread.posts[3].author.id, retainedQueue.participantId);
  assert.equal(output.interruptionStops.length, 1);
  assert.equal(output.interruptionStops[0].id, interruptedWork.stopId);
  assert.equal(output.interruptionStops[0].state, 'confirmed');
  assert.deepEqual(
    output.publicationEvidence.interrupted.map((run: { workId: string }) => run.workId),
    [interruptedWork.id, retainedQueue.id],
  );
  assert.match(result.stdout, /单项取消与当前工作停止/);
});
