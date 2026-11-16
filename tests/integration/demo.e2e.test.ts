import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, freePort, ROOT } from './helpers.ts';

test('一条命令保存独立注册配置、授权项目并完成 Thread 普通交流', async (t) => {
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
  assert.equal(output.thread.posts.length, 2);
  assert.deepEqual(
    output.thread.posts.map((post: { sequence: number }) => post.sequence),
    [1, 2],
  );
  assert.ok(
    output.thread.posts.every(
      (post: { author: { kind: string; name: string } }) => post.author.kind === 'user' && post.author.name === '你',
    ),
  );
  assert.equal(output.threads[0].lastPost.id, output.thread.posts[1].id);
  assert.match(result.stdout, /Thread 创建与普通发帖演示完成/);
});
