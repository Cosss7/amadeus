import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { FixtureNode } from '../../scripts/session-fixture.ts';
import { fixture, freePort, json, response, ROOT, stop, waitFor } from './helpers.ts';

test('全新控制面不生成项目，离线注册配置与项目在进程重启后保留', async (t) => {
  const env = fixture(t, 'control-persistence');
  const port = await freePort();
  const first = await env.startControl(port);
  const initial = await json<{ projects: unknown[]; nodes: unknown[]; defaultNodeId: string }>(
    first.base,
    '/api/state',
  );
  assert.deepEqual(initial.projects, []);
  assert.deepEqual(initial.nodes, []);
  assert.equal(initial.defaultNodeId, '');
  const node = await json<FixtureNode>(first.base, '/api/nodes', { name: '持久化离线节点' });
  const agent = await json(first.base, '/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    nodeId: node.nodeId,
    model: 'deepseek-flash',
  });
  const project = await json<{ id: string }>(first.base, '/api/projects', {
    name: '持久项目',
    location: { nodeId: node.nodeId, path: ROOT, useExistingRepository: true },
  });
  const locationEndpoint = `/api/projects/${project.id}/locations`;
  const locations = await json(first.base, locationEndpoint);
  await stop(first);
  const second = await env.startControl(port);
  const state = await json<{
    projects: unknown[];
    nodes: Array<{ id: string; online: boolean; ready: boolean }>;
    defaultNodeId: string;
  }>(second.base, '/api/state');
  assert.deepEqual(state.projects, [project]);
  assert.deepEqual(await json(second.base, '/api/agents'), [agent]);
  assert.deepEqual(await json(second.base, locationEndpoint), locations);
  assert.deepEqual(
    state.nodes.map(({ id, online, ready }) => ({ id, online, ready })),
    [{ id: node.nodeId, online: false, ready: false }],
  );
  assert.equal(state.defaultNodeId, node.nodeId);
  for (const endpoint of ['/api/board', '/api/cards', '/api/plans', '/api/tasks/old/thread']) {
    assert.ok([404, 405].includes((await response(second.base, endpoint)).status), endpoint);
  }
});

test('独立控制面应用 YAML、环境和命令行配置，允许节点单独部署', async (t) => {
  const env = fixture(t, 'control-config');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const configPath = path.join(env.directory, 'deployment config.yaml');
  const yamlDatabase = path.join(env.directory, 'file database.db');
  const environmentDatabase = path.join(env.directory, 'environment database.db');
  const flagDatabase = path.join(env.directory, 'flag database.db');
  const configuration =
    '# Control plane can run alone.\ncontrolPlane:\n  addr: 127.0.0.1:1\n  database: "file database.db"\n';
  writeFileSync(configPath, configuration);
  const launch = (args: string[], overlay: NodeJS.ProcessEnv = {}) =>
    env.launch(env.binary('control-plane'), ['-config', configPath, ...args], {
      env: {
        ...process.env,
        AMADEUS_CONTROL_ADDR: base.slice('http://'.length),
        AMADEUS_CONTROL_DB: undefined,
        ...overlay,
        AMADEUS_NODE_MAX_CONCURRENT: 'ignored by standalone control plane',
      },
    });
  for (const [args, overlay, database] of [
    [[], {}, yamlDatabase],
    [[], { AMADEUS_CONTROL_DB: environmentDatabase }, environmentDatabase],
    [
      ['-addr', `127.0.0.1:${port}`, '-db', flagDatabase],
      { AMADEUS_CONTROL_ADDR: 'invalid address', AMADEUS_CONTROL_DB: environmentDatabase },
      flagDatabase,
    ],
  ] as const) {
    const owner = launch([...args], overlay);
    await waitFor(
      async () => {
        if (owner.failure()) throw owner.failure();
        if (owner.child.exitCode !== null) throw new Error(owner.log());
        try {
          return (await json<{ ok: boolean }>(base, '/health')).ok || undefined;
        } catch {
          return undefined;
        }
      },
      () => owner.log(),
    );
    assert.equal(existsSync(database), true, owner.log());
    await stop(owner);
  }
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
});
