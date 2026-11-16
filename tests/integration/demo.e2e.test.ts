import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, freePort, ROOT } from './helpers.ts';

test('一条命令真实保存两份独立注册配置并授权本机项目', async (t) => {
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
  assert.match(result.stdout, /Agent 注册与项目配置演示完成/);
});
