import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { executionFixture, snapshot, work, type Detail } from './execution-fixture.ts';
import { git, initializeRepository } from './git.ts';
import { json, waitFor } from './helpers.ts';

test('同一注册配置跨两个项目执行，同项目再次邀请仍共享工作区但保持独立原生会话', async (t) => {
  const env = await executionFixture(t, 'reuse-registration');
  const registered = await env.agent('shared', 'shared-registration-model');
  const registrations = await json<unknown[]>(env.control.base, '/api/agents');
  const otherRepository = path.join(env.directory, 'other-repository');
  const otherHead = initializeRepository(otherRepository);
  const otherProject = await json<{ id: string }>(env.control.base, '/api/projects', {
    name: '第二个执行项目',
    repository: otherRepository,
    nodeId: env.nodeId,
  });
  const nodeConfig = JSON.parse(readFileSync(env.configPath, 'utf8')) as {
    projects: Array<{ id: string; repository: string }>;
  };
  nodeConfig.projects.push({ id: otherProject.id, repository: otherRepository });
  writeFileSync(env.configPath, JSON.stringify(nodeConfig));

  const first = await env.createThread('第一项目使用共享注册', '@shared 在第一个项目工作。');
  const firstWork = work(first.posts[0]!);
  const node = await env.startNode();
  await waitFor(async () => {
    const state = await json<{
      nodes: Array<{ id: string; projects: Array<{ id: string; repository: string }> }>;
    }>(env.control.base, '/api/state');
    const grants = state.nodes.find((item) => item.id === env.nodeId)?.projects;
    return grants?.some((item) => item.id === env.project.id && item.repository === env.repository) &&
      grants.some((item) => item.id === otherProject.id && item.repository === otherRepository)
      ? true
      : undefined;
  }, 'both project repository grants on the real node');
  const firstRun = await env.waitRun(
    firstWork.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const firstDirectory = snapshot(firstRun).workingDirectory;
  const retained = path.join(firstDirectory, 'first-project-work.txt');
  writeFileSync(retained, 'keep changes in the first project Thread\n');

  const other = await json<Detail>(env.control.base, '/api/threads', {
    clientId: randomUUID(),
    title: '第二项目复用同一注册',
    projectId: otherProject.id,
    body: '@shared 在第二个项目工作。',
  });
  const invited = await env.post(first.thread.id, '@shared 在第一项目邀请另一个独立会话。');
  const otherWork = work(other.posts[0]!);
  const otherRun = await env.waitRun(
    otherWork.id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const invitedRun = await env.waitRun(
    work(invited).id,
    (run) => run.state === 'completed' && !run.nodeHeld && !run.threadHeld,
    node,
  );
  const otherDirectory = snapshot(otherRun).workingDirectory;
  assert.notEqual(otherDirectory, firstDirectory);
  assert.equal(snapshot(invitedRun).workingDirectory, firstDirectory);
  assert.equal(readFileSync(retained, 'utf8'), 'keep changes in the first project Thread\n');
  assert.equal(existsSync(path.join(otherDirectory, 'first-project-work.txt')), false);
  assert.equal(existsSync(path.join(env.repository, 'first-project-work.txt')), false);
  for (const [directory, repository] of [
    [firstDirectory, env.repository],
    [otherDirectory, otherRepository],
  ] as const) {
    assert.equal(
      path.resolve(directory, git(directory, 'rev-parse', '--git-common-dir')),
      path.resolve(repository, '.git'),
    );
  }
  const firstDetail = await env.detail(first.thread.id);
  const otherDetail = await env.detail(other.thread.id);
  assert.equal(firstDetail.workspace.baseRevision, env.head);
  assert.equal(otherDetail.workspace.baseRevision, otherHead);
  assert.equal(firstDetail.participants.length, 2);
  assert.equal(otherDetail.participants.length, 1);
  assert.ok(firstDetail.participants.every((participant) => participant.name.startsWith('shared-')));
  assert.ok(otherDetail.participants.every((participant) => participant.name.startsWith('shared-')));
  assert.notEqual(firstDetail.participants[0]!.name, firstDetail.participants[1]!.name);

  const attempts = [firstRun, otherRun, invitedRun];
  assert.equal(new Set(attempts.map((run) => run.dispatch.execution.sessionId)).size, 3);
  assert.equal(new Set(attempts.map((run) => run.result?.handle?.nativeId)).size, 3);
  for (const [run, projectId, repository, threadId, detail] of [
    [firstRun, env.project.id, env.repository, first.thread.id, firstDetail],
    [invitedRun, env.project.id, env.repository, first.thread.id, firstDetail],
    [otherRun, otherProject.id, otherRepository, other.thread.id, otherDetail],
  ] as const) {
    assert.equal(run.registeredAgentId, registered.id);
    assert.equal(run.dispatch.config.engineId, 'fake');
    assert.equal(run.dispatch.config.model, 'shared-registration-model');
    assert.equal(run.dispatch.config.cwd, repository);
    assert.equal(run.dispatch.execution.projectId, projectId);
    assert.equal(run.dispatch.workspace.id, threadId);
    assert.equal(snapshot(run).project.id, projectId);
    assert.equal(snapshot(run).project.repository, repository);
    assert.ok(run.result?.handle?.nativeId);
    const participant = detail.participants.find((item) => item.id === run.dispatch.execution.agentId)!;
    assert.equal(participant.registeredAgentId, registered.id);
    assert.equal(participant.sessionId, run.dispatch.execution.sessionId);
    const reply = detail.posts.find((post) => post.id === run.finalPostId)!;
    assert.equal(reply.author.id, participant.id);
    assert.equal(reply.author.name, participant.name);
    assert.equal(reply.body, run.result?.output);
  }
  assert.equal(env.commands().length, 3);
  assert.ok(env.sessions().every((session) => session.registeredAgentId === registered.id));
  assert.deepEqual(await json(env.control.base, '/api/agents'), registrations);
});
