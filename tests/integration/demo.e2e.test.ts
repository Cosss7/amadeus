import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, freePort, ROOT } from './helpers.ts';

test('一条命令保存配置与普通交流，并记录多参与者邀请、接续及排队身份', async (t) => {
  const env = fixture(t, 'demo');
  const result = spawnSync(process.execPath, ['apps/cli/src/demo.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      TINA_PORT: String(await freePort()),
      TINA_CONTROL_DB: path.join(env.directory, 'control.db'),
    },
    encoding: 'utf8',
    timeout: 35000,
  });
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
  const output = JSON.parse(result.stdout.trim().split('\n')[0]!);
  assert.equal(output.projects.length, 1);
  assert.deepEqual(output.agents.map((agent: { name: string }) => agent.name).sort(), ['dsh', 'helper']);
  assert.ok(output.agents.every((agent: { engineId: string }) => agent.engineId === 'dsh'));
  assert.equal(output.agents.find((agent: { name: string }) => agent.name === 'dsh').options.maxTokens, 4096);
  assert.equal(output.agents.find((agent: { name: string }) => agent.name === 'helper').options.maxTokens, 8192);
  assert.ok(
    output.nodes.some(
      (node: { ready: boolean; projects: Array<{ id: string }> }) =>
        node.ready && node.projects.some((project) => project.id === output.projects[0].id),
    ),
  );
  assert.equal(output.threads.length, 1);
  assert.equal(output.thread.thread.id, output.threads[0].id);
  assert.equal(output.thread.thread.projectId, output.projects[0].id);
  assert.equal(output.thread.posts.length, 6);
  assert.deepEqual(
    output.thread.posts.map((post: { sequence: number }) => post.sequence),
    [1, 2, 3, 4, 5, 6],
  );
  assert.ok(
    output.thread.posts.every(
      (post: { author: { kind: string; name: string } }) => post.author.kind === 'user' && post.author.name === '你',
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
  assert.equal(output.threads[0].lastPost.id, output.thread.posts.at(-1).id);
  assert.notEqual(path.resolve(output.projects[0].repository), path.resolve(ROOT));
  assert.ok(path.resolve(output.projects[0].repository).startsWith(path.resolve(ROOT, '.build') + path.sep));
  assert.equal(output.thread.workspace.state, 'ready');
  assert.equal(output.thread.workspace.id, output.thread.thread.id);
  assert.equal(output.thread.workspace.repository, output.projects[0].repository);
  assert.equal(output.thread.workspace.baseRevision, output.workspaceEvidence.baseRevision);
  assert.equal(output.workspaceEvidence.worktreeRevision, output.workspaceEvidence.baseRevision);
  assert.equal(output.workspaceEvidence.content, '# Tina workspace demo\n');
  assert.match(result.stdout, /Thread 工作区已准备，邀请与接续已记录，工作已排队/);
});
