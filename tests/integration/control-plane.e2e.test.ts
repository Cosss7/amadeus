import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, freePort, json, response, ROOT, stop } from './helpers.ts';

test('全新控制面不生成项目，离线注册配置与项目在进程重启后保留', async (t) => {
  const env = fixture(t, 'control-persistence');
  const port = await freePort();
  const first = await env.startControl(port);
  const initial = await json<{ projects: unknown[]; nodes: unknown[]; localNodeId: string }>(first.base, '/api/state');
  assert.deepEqual(initial.projects, []);
  assert.deepEqual(initial.nodes, []);
  assert.equal(initial.localNodeId, '');
  const agent = await json(first.base, '/api/agents', { name: 'dsh', engineId: 'dsh', model: 'deepseek-flash' });
  const noLocation = await response(first.base, '/api/projects', { name: '没有默认执行位置', repository: ROOT });
  assert.equal(noLocation.status, 400);
  const project = await json(first.base, '/api/projects', {
    name: '持久项目',
    repository: ROOT,
    nodeId: 'offline-node',
  });
  await stop(first);
  const second = await env.startControl(port);
  const state = await json<{ projects: unknown[]; nodes: unknown[] }>(second.base, '/api/state');
  assert.deepEqual(state.projects, [project]);
  assert.deepEqual(await json(second.base, '/api/agents'), [agent]);
  assert.deepEqual(state.nodes, []);
  for (const endpoint of ['/api/board', '/api/cards', '/api/plans', '/api/tasks/old/thread']) {
    assert.ok([404, 405].includes((await response(second.base, endpoint)).status), endpoint);
  }
});
