import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { FixtureNode } from '../../scripts/session-fixture.ts';
import { initializeRepository } from './git.ts';
import { fixture, freePort, json, ROOT, stop, waitFor, waitForControl, type RunningProcess } from './helpers.ts';

interface State {
  defaultNodeId: string;
  projects: Array<{ id: string; nodeId: string }>;
  nodes: Array<{ id: string; ready: boolean; projects: Array<{ id: string; repository: string }> }>;
}

async function stopLauncher(env: ReturnType<typeof fixture>, owner: RunningProcess, port: number): Promise<void> {
  if (owner.child.exitCode !== null || owner.child.signalCode !== null || owner.failure()) return owner.closed;
  const stop = env.launch(process.execPath, ['apps/cli/src/main.ts', 'down', '--addr', `127.0.0.1:${port}`]);
  const timer = setTimeout(() => owner.child.kill(), 30000);
  try {
    await stop.closed;
    assert.equal(stop.child.exitCode, 0, stop.log());
    await owner.closed;
  } finally {
    clearTimeout(timer);
  }
}

test('统一启动与新项目授权不改注册配置，不扩大 roots，重启后保持绑定', async (t) => {
  const env = fixture(t, 'startup');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const configPath = path.join(env.directory, 'deployment config.yaml');
  const nodeDatabase = path.join(env.directory, 'node data.db');
  const repository = path.resolve(ROOT);
  const config = (root: string, node?: FixtureNode) => `# Deployment settings remain under operator control.
controlPlane:
  addr: 127.0.0.1:${port}
  database: "control data.db"
node:
  database: "node data.db"
  roots:
    - ${JSON.stringify(root)}
${node ? `  nodeId: ${JSON.stringify(node.nodeId)}\n  name: ${JSON.stringify(node.name)}\n  token: ${JSON.stringify(node.token)}\n` : ''}`;
  const unconfigured = config(repository);
  writeFileSync(configPath, unconfigured, { mode: 0o600 });
  const start = () =>
    env.launch(process.execPath, ['apps/cli/src/main.ts', 'up', '--config', configPath, '--engine', 'fake'], {
      env: { ...process.env, AMADEUS_CONTROL_DB: undefined },
    });
  let child = start();
  const stopCli = () => stopLauncher(env, child, port);
  const ready = async () => {
    await waitForControl(base, child);
    await env.signIn(base, path.join(env.directory, 'control data.db'));
    return waitFor(async () => {
      if (child.failure()) throw child.failure();
      if (child.child.exitCode !== null) throw new Error(child.log());
      try {
        const state = await json<State>(base, '/api/state');
        return state.nodes.some((node) => node.ready) ? state : undefined;
      } catch {
        return undefined;
      }
    }, 'CLI readiness');
  };
  try {
    await waitForControl(base, child);
    await env.signIn(base, path.join(env.directory, 'control data.db'));
    const unconfiguredState = await json<State>(base, '/api/state');
    assert.deepEqual(unconfiguredState.nodes, []);
    assert.equal(unconfiguredState.defaultNodeId, '');
    assert.equal(existsSync(nodeDatabase), false);
    assert.equal(readFileSync(configPath, 'utf8'), unconfigured);
    const credentials = await json<FixtureNode>(base, '/api/nodes', { name: '本机执行节点' });
    const { nodeId, token } = credentials;
    await stopCli();
    const originalConfig = config(repository, credentials);
    writeFileSync(configPath, originalConfig);
    child = start();
    const initial = await ready();
    assert.deepEqual(initial.projects, []);
    assert.deepEqual(await json(base, '/api/agents'), []);
    assert.equal(initial.defaultNodeId, nodeId);
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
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
    assert.equal(created.nodeId, nodeId);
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
    const remoteNode = await json<FixtureNode>(base, '/api/nodes', { name: '离线执行节点' });
    const remote = await json<{ id: string }>(base, '/api/projects', {
      name: '其他节点的项目',
      repository,
      nodeId: remoteNode.nodeId,
    });
    const redirectedPath = path.join(env.directory, 'outside-link');
    symlinkSync(path.dirname(repository), redirectedPath, 'junction');
    const redirected = await json<{ id: string }>(base, '/api/projects', {
      name: '链接指向 roots 外的项目',
      repository: redirectedPath,
      nodeId,
    });
    const second = await json<{ id: string }>(base, '/api/projects', { name: '第二个本机项目', repository, nodeId });
    const candidatesURL = base + '/api/nodes/projects';
    const unauthenticated = await fetch(candidatesURL, { signal: AbortSignal.timeout(3000) });
    assert.equal(unauthenticated.status, 401);
    await unauthenticated.body?.cancel();
    const candidates = await fetch(candidatesURL, {
      headers: { 'X-Amadeus-Node': nodeId, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(candidates.status, 200);
    assert.deepEqual(
      ((await candidates.json()) as Array<{ id: string }>).map((project) => project.id).sort(),
      [created.id, second.id, outside.id, redirected.id].sort(),
    );
    const synchronized = await waitFor(async () => {
      const state = await json<State>(base, '/api/state');
      const node = state.nodes.find((node) => node.id === nodeId);
      return node?.projects.some((project) => project.id === second.id) ? node : undefined;
    }, 'authorization refresh');
    assert.deepEqual(synchronized.projects.map((project) => project.id).sort(), [created.id, second.id].sort());
    assert.ok(
      !synchronized.projects.some(
        (project) => project.id === outside.id || project.id === remote.id || project.id === redirected.id,
      ),
    );
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
    const narrowedConfig = config(env.directory, credentials).replace(
      `addr: 127.0.0.1:${port}`,
      'addr: requires-a-restart',
    );
    writeFileSync(configPath, narrowedConfig);
    await waitFor(async () => {
      const state = await json<State>(base, '/api/state');
      return state.nodes.some((node) => node.id === nodeId && node.ready && node.projects.length === 0) || undefined;
    }, 'authorization revoked when roots narrow');
    assert.equal(readFileSync(configPath, 'utf8'), narrowedConfig);
    assert.deepEqual(await json(base, '/api/agents'), registered);
    await stopCli();
    assert.equal(child.child.exitCode, 0, child.log());
    assert.equal(readFileSync(configPath, 'utf8'), narrowedConfig);
    writeFileSync(configPath, originalConfig);
    child = start();
    const restored = await ready();
    assert.equal(restored.defaultNodeId, '');
    assert.ok(restored.nodes.some((node) => node.id === nodeId && node.ready));
    assert.deepEqual(await json(base, '/api/agents'), registered);
    assert.deepEqual(
      restored.projects.map((project) => project.id).sort(),
      [created.id, outside.id, remote.id, redirected.id, second.id].sort(),
    );
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
  } finally {
    await stopCli();
  }
});

test('dsh 覆盖逐项生效，子进程收到实际参数，临时 fake 启动保留 YAML', async (t) => {
  const env = fixture(t, 'startup-dsh');
  const repository = path.join(env.directory, 'project with spaces');
  initializeRepository(repository);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const configPath = path.join(env.directory, 'config.yaml');
  const firstBin = path.join(env.directory, 'file dsh.mjs');
  const overrideBin = path.join(env.directory, 'override dsh.mjs');
  const home = path.join(env.directory, 'sdk data');
  const observation = path.join(env.directory, 'observed dsh.json');
  const stub = `import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ bin: process.argv[1], args: process.argv.slice(2), home: process.env.DSH_HOME, model: params.model, provider: params.provider }));
  }
  if (method === 'session/resume') {
    send({ id, error: { code: -32602, message: 'session/resume requires a non-empty sessionId string' } });
    continue;
  }
  if (method === 'session/prompt') {
    send({ id, result: { messageId: 'accepted' } });
    const event = (type, data) => send({ method: 'session.event', params: { sessionId: params.sessionId, event: { type, data } } });
    event('assistant/message', { message: { content: [{ type: 'text', text: 'Offline configuration observed.' }] } });
    event('turn/end', { reason: { kind: 'completed' } });
    continue;
  }
  send({ id, result: {} });
  if (method === 'shutdown') break;
}
`;
  writeFileSync(firstBin, stub);
  writeFileSync(overrideBin, stub);
  const registration = await env.startControl(await freePort());
  let node: FixtureNode;
  try {
    node = await json<FixtureNode>(registration.base, '/api/nodes', { name: 'dsh fixture' });
  } finally {
    await stop(registration);
  }
  const configuration = `# dsh command arguments stay separate.
controlPlane:
  addr: 127.0.0.1:${port}
  database: control.db
node:
  nodeId: ${JSON.stringify(node.nodeId)}
  name: ${JSON.stringify(node.name)}
  token: ${JSON.stringify(node.token)}
  database: node.db
  roots: [${JSON.stringify(repository)}]
  dsh:
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(firstBin)}, "file argument"]
    profile: file-profile
    provider: file-provider
    model: node-model
    home: sdk data
`;
  writeFileSync(configPath, configuration, { mode: 0o600 });
  const start = async (engine: string, overlay: NodeJS.ProcessEnv = {}) => {
    const child = env.launch(
      process.execPath,
      ['apps/cli/src/main.ts', 'up', '--config', configPath, '--engine', engine],
      {
        env: { ...process.env, AMADEUS_CONTROL_DB: undefined, ...overlay },
      },
    );
    t.after(async () => {
      await stopLauncher(env, child, port);
    });
    await waitForControl(base, child);
    await env.signIn(base, path.join(env.directory, 'control.db'));
    await waitFor(
      async () => {
        if (child.failure()) throw child.failure();
        if (child.child.exitCode !== null) throw new Error(child.log());
        try {
          const state = await json<State>(base, '/api/state');
          return state.nodes.some((node) => node.ready) || undefined;
        } catch {
          return undefined;
        }
      },
      () => child.log(),
    );
    return child;
  };
  const first = await start('dsh', { AMADEUS_DSH_PROFILE: 'env-profile' });
  const project = await json<{ id: string }>(base, '/api/projects', { name: 'dsh fixture', repository });
  const run = async (agent: string, model?: string) => {
    await json(base, '/api/agents', { name: agent, engineId: 'dsh', ...(model ? { model } : {}) });
    const thread = await json<{ thread: { id: string } }>(base, '/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: 'dsh override test',
      body: `@${agent} Observe the launch.`,
    });
    await waitFor(async () => {
      const detail = await json<{ posts: Array<{ body: string }> }>(base, `/api/threads/${thread.thread.id}`);
      return detail.posts.some((post) => post.body === 'Offline configuration observed.') || undefined;
    }, 'offline dsh fixture final Post');
    return JSON.parse(readFileSync(observation, 'utf8'));
  };
  assert.deepEqual(await run('registered-model', 'registered-choice'), {
    bin: firstBin,
    args: ['file argument', '--profile', 'env-profile'],
    home,
    provider: 'file-provider',
    model: 'registered-choice',
  });
  await stopLauncher(env, first, port);
  const fake = await start('fake');
  const engines = await json<Array<{ id: string; available: boolean }>>(base, '/api/engines');
  assert.equal(engines.find((engine) => engine.id === 'dsh')?.available, false);
  await stopLauncher(env, fake, port);
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
  const override = await start('dsh', { AMADEUS_DSH_BIN: overrideBin });
  assert.deepEqual(await run('default-model'), {
    bin: overrideBin,
    args: ['--profile', 'file-profile'],
    home,
    provider: 'file-provider',
    model: 'node-model',
  });
  await stopLauncher(env, override, port);
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
});
