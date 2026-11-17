import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { LocalConfig } from '../../apps/cli/src/local-node.ts';
import { fixture, freePort, json, ROOT, waitFor } from './helpers.ts';

interface State {
  localNodeId: string;
  projects: Array<{ id: string; nodeId: string }>;
  nodes: Array<{ id: string; ready: boolean; projects: Array<{ id: string; repository: string }> }>;
}

test('统一启动与新项目授权不改注册配置，不扩大 roots，重启后保持绑定', async (t) => {
  const env = fixture(t, 'startup');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const configPath = path.join(env.directory, 'amadeusd.json');
  const repository = path.resolve(ROOT);
  const start = () =>
    env.launch(process.execPath, [
      'apps/cli/src/main.ts',
      'up',
      '--addr',
      `127.0.0.1:${port}`,
      '--db',
      path.join(env.directory, 'control.db'),
      '--node-config',
      configPath,
      '--work-dir',
      repository,
      '--engine',
      'fake',
    ]);
  let child = start();
  const stopCli = async () => {
    if (child.child.exitCode !== null || child.child.signalCode !== null || child.failure()) return child.closed;
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as LocalConfig;
      config.stopping = true;
      writeFileSync(configPath, JSON.stringify(config));
    } catch {
      child.child.kill();
    }
    const timer = setTimeout(() => child.child.kill(), 10000);
    try {
      await child.closed;
    } finally {
      clearTimeout(timer);
    }
  };
  const ready = () =>
    waitFor(async () => {
      if (child.failure()) throw child.failure();
      if (child.child.exitCode !== null) throw new Error(child.log());
      try {
        const state = await json<State>(base, '/api/state');
        return state.nodes.some((node) => node.ready) ? state : undefined;
      } catch {
        return undefined;
      }
    }, 'CLI readiness');
  try {
    const initial = await ready();
    assert.ok(initial.localNodeId);
    assert.deepEqual(initial.projects, []);
    assert.deepEqual(await json(base, '/api/agents'), []);
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as LocalConfig;
    assert.deepEqual(config.roots, [repository]);
    assert.equal(config.dsh, undefined);
    await json(base, '/api/agents', {
      name: 'dsh',
      engineId: 'dsh',
      model: 'first-model',
      options: { maxTokens: 4096 },
    });
    await json(base, '/api/agents', {
      name: 'helper',
      engineId: 'dsh',
      model: 'second-model',
      options: { maxTokens: 8192 },
    });
    const registered = await json(base, '/api/agents');
    const created = await json<{ id: string; nodeId: string }>(base, '/api/projects', { name: '本机项目', repository });
    assert.equal(created.nodeId, config.nodeId);
    await waitFor(async () => {
      const state = await json<State>(base, '/api/state');
      return state.nodes.some((node) => node.ready && node.projects.some((project) => project.id === created.id))
        ? true
        : undefined;
    }, 'new project authorization');
    const outside = await json<{ id: string }>(base, '/api/projects', {
      name: 'roots 外的项目',
      repository: path.dirname(repository),
    });
    const remote = await json<{ id: string }>(base, '/api/projects', {
      name: '其他节点的项目',
      repository,
      nodeId: 'offline-remote',
    });
    const redirectedPath = path.join(env.directory, 'outside-link');
    symlinkSync(path.dirname(repository), redirectedPath, 'junction');
    const redirected = await json<{ id: string }>(base, '/api/projects', {
      name: '链接指向 roots 外的项目',
      repository: redirectedPath,
    });
    const second = await json<{ id: string }>(base, '/api/projects', { name: '第二个本机项目', repository });
    const synchronized = await waitFor(async () => {
      const state = await json<State>(base, '/api/state');
      const node = state.nodes.find((node) => node.id === config.nodeId);
      return node?.projects.some((project) => project.id === second.id) ? node : undefined;
    }, 'authorization refresh');
    assert.deepEqual(synchronized.projects.map((project) => project.id).sort(), [created.id, second.id].sort());
    assert.ok(
      !synchronized.projects.some(
        (project) => project.id === outside.id || project.id === remote.id || project.id === redirected.id,
      ),
    );
    const updated = JSON.parse(readFileSync(configPath, 'utf8')) as LocalConfig;
    assert.deepEqual(updated.roots, config.roots);
    assert.equal(updated.nodeId, config.nodeId);
    assert.deepEqual(await json(base, '/api/agents'), registered);
    await stopCli();
    assert.equal(child.child.exitCode, 0, child.log());
    child = start();
    const restored = await ready();
    assert.equal(restored.localNodeId, config.nodeId);
    assert.deepEqual(await json(base, '/api/agents'), registered);
    assert.deepEqual(
      restored.projects.map((project) => project.id).sort(),
      [created.id, outside.id, remote.id, redirected.id, second.id].sort(),
    );
    assert.deepEqual((JSON.parse(readFileSync(configPath, 'utf8')) as LocalConfig).roots, config.roots);
  } finally {
    await stopCli();
  }
});
