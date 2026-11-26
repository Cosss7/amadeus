import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { offlineEnvironment } from '../../scripts/offline-environment.ts';
import { initializeRepository } from './git.ts';
import {
  configureRouterAgent,
  fixture,
  freePort,
  json,
  response,
  waitFor,
  waitForApp,
  ROOT,
  type RunningProcess,
} from './helpers.ts';

interface ProjectDirectory {
  path: string;
  state: string;
  commandId: string;
  resolvedPath?: string;
}

interface State {
  defaultNodeId: string;
  engines: Array<{
    id: string;
    available: boolean;
    reason: string;
    profiles?: string[];
    defaultProfile?: string;
    defaultModel?: string;
    modelsByProfile?: Record<string, Array<{ id: string; reasoningEfforts: string[] }>>;
  }>;
  projects: Array<{ id: string; directory?: ProjectDirectory }>;
  nodes: Array<{ id: string; ready: boolean }>;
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

test('直接启动本地项目，保持配置只读并在重启后恢复项目和 Agent 注册', async (t) => {
  const env = fixture(t, 'startup');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const configPath = path.join(env.directory, 'deployment config.yaml');
  const database = path.join(env.directory, 'project data.db');
  const root = path.join(env.directory, 'allowed');
  const repository = path.join(root, 'repository');
  initializeRepository(repository);
  const config = (roots: string[]) => `# Local settings remain under operator control.
addr: 127.0.0.1:${port}
database: "project data.db"
execution:
  roots: ${JSON.stringify(roots.map((entry) => path.relative(env.directory, entry)))}
`;
  const originalConfig = config([root]);
  writeFileSync(configPath, originalConfig, { mode: 0o600 });
  const start = () =>
    env.launch(
      process.execPath,
      [path.join(ROOT, 'apps/cli/src/main.ts'), 'up', '--config', path.basename(configPath)],
      {
        cwd: env.directory,
        env: { ...offlineEnvironment(), AMADEUS_ADDR: undefined, AMADEUS_DB: undefined },
      },
    );
  let child = start();
  const stopCli = () => stopLauncher(env, child, port);
  const ready = async () => {
    await waitForApp(base, child);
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
    const initial = await ready();
    const nodeId = initial.defaultNodeId;
    assert.ok(nodeId);
    assert.ok(existsSync(database));
    assert.deepEqual(initial.projects, []);
    assert.equal(initial.engines.find((engine) => engine.id === 'fake')?.available, true);
    const dsh = initial.engines.find((engine) => engine.id === 'dsh');
    assert.equal(dsh?.available, false);
    assert.match(dsh.reason, /dsh command is not configured/);
    assert.deepEqual(await json(base, '/api/agents'), []);
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
    await json(base, '/api/agents', {
      name: 'dsh',
      engineId: 'dsh',
      model: 'first-model',
      options: { reasoningEffort: 'off' },
    });
    await json(base, '/api/agents', {
      name: 'helper',
      engineId: 'dsh',
      model: 'second-model',
      options: { reasoningEffort: 'high' },
    });
    const registered = await json(base, '/api/agents');
    await configureRouterAgent(base, { engineId: 'dsh', model: 'router-model' });
    const stateOf = (project: { id: string }) => json<ProjectDirectory>(base, `/api/projects/${project.id}/directory`);
    const settled = (project: { id: string }, expected: string) =>
      waitFor(async () => {
        const directory = await stateOf(project);
        return directory.state === expected ? directory : undefined;
      }, `project directory enters ${expected}`);
    const created = await json<{ id: string }>(base, '/api/projects', {
      name: '本机项目',
      path: repository,
    });
    const prepared = await settled(created, 'ready');
    assert.equal(prepared.path, repository);
    assert.equal(prepared.resolvedPath, repository);
    const outsideDirectory = path.join(env.directory, 'later authorized');
    initializeRepository(outsideDirectory);
    const outside = await json<{ id: string }>(base, '/api/projects', {
      name: 'roots 外的项目',
      path: outsideDirectory,
    });
    const redirectedPath = path.join(root, 'outside-link');
    symlinkSync(env.directory, redirectedPath, 'junction');
    const redirected = await json<{ id: string }>(base, '/api/projects', {
      name: '链接指向 roots 外的项目',
      path: redirectedPath,
    });
    const second = await json<{ id: string }>(base, '/api/projects', {
      name: '第二个本机项目',
      path: root,
    });
    await Promise.all([settled(outside, 'failed'), settled(redirected, 'failed'), settled(second, 'ready')]);
    const directoryPath = `/api/projects/${second.id}/directory`;
    const updatedPath = path.join(root, 'replacement');
    initializeRepository(updatedPath);
    const configured = await json<ProjectDirectory>(base, directoryPath, { path: updatedPath }, 'PUT');
    const updated = await settled(second, 'ready');
    assert.equal(updated.commandId, configured.commandId);
    assert.equal(updated.path, updatedPath);
    assert.equal(updated.resolvedPath, updatedPath);
    const catalog = await json<State>(base, '/api/state');
    assert.deepEqual(catalog.projects.find((project) => project.id === second.id)?.directory, updated);
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
    assert.deepEqual(await json(base, '/api/agents'), registered);

    const updatedConfig = config([root, outsideDirectory]);
    writeFileSync(configPath, updatedConfig);
    let retried = '';
    await waitFor(async () => {
      const location = await stateOf(outside);
      if (location?.state === 'ready') return true;
      if (location?.state === 'failed' && location.commandId !== retried) {
        retried = location.commandId;
        await json(base, `/api/projects/${outside.id}/directory/retry`, { commandId: retried });
      }
      return undefined;
    }, 'restart-free authorization of an existing project directory');
    await stopCli();
    assert.equal(child.child.exitCode, 0, child.log());
    assert.equal(readFileSync(configPath, 'utf8'), updatedConfig);
    child = start();
    const restored = await ready();
    assert.equal(restored.defaultNodeId, nodeId);
    assert.ok(restored.nodes.some((node) => node.id === nodeId && node.ready));
    assert.deepEqual(await json(base, '/api/agents'), registered);
    assert.deepEqual(await settled(created, 'ready'), prepared);
    assert.deepEqual(
      restored.projects.map((project) => project.id).sort(),
      [created.id, outside.id, redirected.id, second.id].sort(),
    );
    assert.equal(readFileSync(configPath, 'utf8'), updatedConfig);
  } finally {
    await stopCli();
  }
});

test('同一实例可使用 fake 和已配置的 dsh，dsh 子进程收到逐项覆盖的参数', async (t) => {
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
  for (const [name, bundle] of [
    ['review-sdk', '@deepseek-ai/dsh-sdk-app'],
    ['web', '@deepseek-ai/dsh-web-app'],
    ['desktop', '@deepseek-ai/dsh-web-app'],
    ['custom-web', '@deepseek-ai/dsh-web-app'],
  ] as const) {
    const directory = path.join(home, 'profiles', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', bundle] } } }),
    );
  }
  const customSDK = path.join(home, 'profiles', 'custom-sdk');
  mkdirSync(customSDK, { recursive: true });
  writeFileSync(
    path.join(customSDK, 'package.json'),
    JSON.stringify({ name: 'custom-sdk', dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }),
  );
  writeFileSync(
    path.join(customSDK, 'cordis.patch.yml'),
    '- insert:\n    - id: sdk-jsonrpc-server\n      name: "@deepseek-ai/dsh-sdk-jsonrpc-server"\n',
  );
  const stub = `import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ bin: process.argv[1], args: process.argv.slice(2), home: process.env.DSH_HOME, model: params.model, provider: params.provider, reasoningEffort: params.reasoningEffort, hasMaxTokens: Object.hasOwn(params, 'maxTokens'), profile: params.profile }));
  }
  if (method === 'session/resume') {
    send({ id, error: { code: -32602, message: 'session/resume requires a non-empty sessionId string' } });
    continue;
  }
  if (method === 'session/working-directory/get') {
    send({ id, result: { cwd: process.cwd() } });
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
  const configuration = `# dsh command arguments stay separate.
addr: 127.0.0.1:${port}
database: projects.db
execution:
  roots: [${JSON.stringify(repository)}]
  dsh:
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(firstBin)}, "file argument"]
    profile: file-profile
    provider: file-provider
    model: node-model
    home: sdk data
    models:
      review-sdk:
        node-model: [high]
        review-model: [low, high]
`;
  writeFileSync(configPath, configuration, { mode: 0o600 });
  const start = async (overlay: NodeJS.ProcessEnv) => {
    const child = env.launch(process.execPath, ['apps/cli/src/main.ts', 'up', '--config', configPath], {
      env: {
        ...offlineEnvironment(),
        AMADEUS_ADDR: undefined,
        AMADEUS_DB: undefined,
        ...overlay,
      },
    });
    t.after(async () => {
      await stopLauncher(env, child, port);
    });
    await waitForApp(base, child);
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
  const first = await start({ AMADEUS_DSH_PROFILE: 'env-profile' });
  const { engines } = await json<State>(base, '/api/state');
  assert.equal(engines.find((engine) => engine.id === 'fake')?.available, true);
  const dsh = engines.find((engine) => engine.id === 'dsh');
  assert.ok(dsh?.available);
  assert.equal(dsh.defaultProfile, 'env-profile');
  assert.equal(dsh.defaultModel, 'node-model');
  assert.deepEqual([...(dsh.profiles ?? [])].sort(), ['custom-sdk', 'env-profile', 'review-sdk', 'sdk', 'sdk-minimal']);
  assert.deepEqual(dsh.modelsByProfile, {
    'review-sdk': [
      { id: 'node-model', reasoningEfforts: ['high'] },
      { id: 'review-model', reasoningEfforts: ['low', 'high'] },
    ],
  });
  assert.equal(existsSync(path.join(home, 'profiles', 'sdk')), false);
  assert.equal(existsSync(path.join(home, 'profiles', 'sdk-minimal')), false);
  const unsupported = await response(base, '/api/agents', {
    name: 'unsupported-effort',
    engineId: 'dsh',
    options: { profile: 'review-sdk', reasoningEffort: 'low' },
  });
  assert.equal(unsupported.status, 400);
  assert.match(await unsupported.text(), /所选模型不支持此推理强度/);
  await configureRouterAgent(base);
  const project = await json<{ id: string }>(base, '/api/projects', {
    name: 'dsh fixture',
    path: repository,
  });
  const run = async (
    agent: string,
    engineId: 'fake' | 'dsh',
    reply: string,
    config: { model?: string; options?: { profile: string; reasoningEffort?: string } } = {},
  ) => {
    const registration = await json<{ id: string }>(base, '/api/agents', {
      name: agent,
      engineId,
      ...config,
    });
    const thread = await json<{ thread: { id: string } }>(base, '/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: 'dsh override test',
      body: 'Observe the launch.',
      mention: { kind: 'registered_agent', id: registration.id },
    });
    await waitFor(async () => {
      const detail = await json<{ posts: Array<{ body: string }> }>(base, `/api/threads/${thread.thread.id}`);
      return detail.posts.some((post) => post.body === reply) || undefined;
    }, `${engineId} fixture final Post`);
  };
  const dshReply = 'Offline configuration observed.';
  const defaults = { home, provider: 'file-provider', hasMaxTokens: false };
  await run('offline-agent', 'fake', '已读取 Thread 背景并完成本轮离线执行。');
  await run('registered-model', 'dsh', dshReply, { model: 'registered-choice' });
  assert.deepEqual(JSON.parse(readFileSync(observation, 'utf8')), {
    ...defaults,
    bin: firstBin,
    args: ['file argument', '--profile', 'env-profile'],
    model: 'registered-choice',
  });
  await run('registered-profile', 'dsh', dshReply, {
    model: 'review-model',
    options: { profile: 'review-sdk', reasoningEffort: 'low' },
  });
  assert.deepEqual(JSON.parse(readFileSync(observation, 'utf8')), {
    ...defaults,
    bin: firstBin,
    args: ['file argument', '--profile', 'review-sdk'],
    model: 'review-model',
    reasoningEffort: 'low',
  });
  await run('standard-profile', 'dsh', dshReply, { options: { profile: 'sdk' } });
  assert.deepEqual(JSON.parse(readFileSync(observation, 'utf8')), {
    ...defaults,
    bin: firstBin,
    args: ['file argument', '--profile', 'sdk'],
    model: 'node-model',
  });
  await stopLauncher(env, first, port);
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
  const override = await start({ AMADEUS_DSH_BIN: overrideBin });
  await run('default-model', 'dsh', dshReply);
  assert.deepEqual(JSON.parse(readFileSync(observation, 'utf8')), {
    ...defaults,
    bin: overrideBin,
    args: ['--profile', 'file-profile'],
    model: 'node-model',
  });
  await stopLauncher(env, override, port);
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
});
