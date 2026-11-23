import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { FixtureNode } from '../../scripts/session-fixture.ts';
import { fixture, freePort, json, stop, waitFor } from './helpers.ts';

interface State {
  projects: Array<{ id: string; repository: string; nodeId: string }>;
  nodes: Array<{ id: string; online: boolean; ready: boolean; projects: Array<{ id: string; repository: string }> }>;
}

test('无项目的节点可上线，掉线后三秒内标记离线且配置仍可管理', async (t) => {
  const env = fixture(t, 'offline-node');
  const port = await freePort();
  const control = await env.startControl(port);
  assert.deepEqual((await json<State>(control.base, '/api/state')).projects, []);
  const filename = path.join(env.directory, 'config.yaml');
  const { nodeId, name, token } = await json<FixtureNode>(control.base, '/api/nodes', { name: '端到端节点' });
  writeFileSync(
    filename,
    `# Independently deployed node.
node:
  nodeId: ${nodeId}
  name: ${name}
  token: ${token}
  url: ws://127.0.0.1:${port}/ws/amadeusd
  database: "journal data.db"
  maxConcurrent: 2
  roots: ["."]
  projects: []
`,
  );
  const node = env.launch(env.binary('amadeusd'), ['-config', filename]);
  const online = await waitFor(async () => {
    if (node.failure()) throw node.failure();
    if (node.child.exitCode !== null) throw new Error(node.log());
    const state = await json<State>(control.base, '/api/state');
    return state.nodes.some((entry) => entry.id === nodeId && entry.ready) ? state : undefined;
  }, 'node registration');
  assert.equal(existsSync(path.join(env.directory, 'journal data.db')), true);
  assert.deepEqual(online.projects, [], '节点上线不能生成项目');
  assert.deepEqual(online.nodes.find((entry) => entry.id === nodeId)?.projects, []);
  const project = await json<{ id: string }>(control.base, '/api/projects', {
    name: '节点绑定的项目',
    repository: env.directory,
    nodeId,
  });
  const agent = await json<{ id: string }>(control.base, '/api/agents', { name: 'dsh', engineId: 'dsh' });
  const killedAt = Date.now();
  await stop(node);
  const offline = await waitFor(
    async () => {
      const state = await json<State>(control.base, '/api/state');
      return state.nodes.every((entry) => !entry.online) ? state : undefined;
    },
    'offline notification',
    3000,
  );
  assert.ok(Date.now() - killedAt <= 3000);
  assert.equal(offline.projects[0]?.id, project.id);
  await json(control.base, '/api/agents', { name: 'helper', engineId: 'dsh' });
  assert.deepEqual(
    (await json<Array<{ id: string }>>(control.base, '/api/agents')).find((item) => item.id === agent.id),
    agent,
  );
  const created = await json<{ nodeId: string }>(control.base, '/api/projects', {
    name: '离线新增项目',
    repository: env.directory,
    nodeId,
  });
  assert.equal(created.nodeId, nodeId);
  const dsh = (
    await json<Array<{ id: string; available: boolean; reason: string }>>(control.base, '/api/engines')
  ).find((engine) => engine.id === 'dsh');
  assert.equal(dsh?.available, false);
  assert.ok(dsh?.reason.trim());
});
