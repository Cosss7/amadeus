import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  failure?: { code: string; message: string };
}

interface State {
  drivers: Array<{
    id: string;
    available: boolean;
    reason: string;
    profiles?: string[];
    defaultProfile?: string;
    defaultModel?: string;
    defaultModelsByProfile?: Record<string, string>;
    modelsByProfile?: Record<string, Array<{ id: string; reasoningEfforts: string[] }>>;
  }>;
  projects: Array<{ id: string; directory?: ProjectDirectory }>;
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

test('从 PATH 发现驱动，离线启动关闭发现', async (t) => {
  const env = fixture(t, 'driver-discovery');
  const windows = process.platform === 'win32';
  const dshName = windows ? 'dsh.exe' : 'dsh';
  const codexName = windows ? 'codex.cmd' : 'codex';
  const wrappers = path.join(env.directory, 'wrappers');
  const first = path.join(env.directory, 'first bin');
  for (const directory of [wrappers, first]) mkdirSync(directory);
  if (windows) {
    for (const name of ['dsh.cmd', 'dsh.exe.cmd']) writeFileSync(path.join(wrappers, name), '');
  }
  for (const name of [dshName, codexName]) writeFileSync(path.join(first, name), '', { mode: 0o700 });
  const launchEnv = offlineEnvironment();
  for (const key of Object.keys(launchEnv)) {
    if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete launchEnv[key];
  }
  const available = async (directories: string[], disableDiscovery = '0') => {
    const app = await env.startApp(await freePort(), ':memory:', {
      env: {
        ...launchEnv,
        PATH: directories.join(path.delimiter),
        ...(windows ? { PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}),
        AMADEUS_DISABLE_DRIVER_DISCOVERY: disableDiscovery,
      },
    });
    const { drivers } = await json<State>(app.base, '/api/state');
    return drivers
      .filter((driver) => driver.available)
      .map((driver) => driver.id)
      .sort();
  };
  assert.deepEqual(await available([wrappers, first]), ['codex', 'dsh', 'fake']);
  assert.deepEqual(await available([wrappers]), ['fake']);
  assert.deepEqual(await available([wrappers, first], '1'), ['fake']);
});

test('直接启动 amadeusd 时拒绝无效的驱动配置', (t) => {
  const env = fixture(t, 'invalid-driver-config');
  const configPath = path.join(env.directory, 'deployment config.yaml');
  const start = () =>
    execFileSync(env.binary('amadeusd'), ['--config', configPath], {
      cwd: env.directory,
      encoding: 'utf8',
      env: offlineEnvironment(),
      stdio: 'pipe',
      timeout: 5000,
      windowsHide: true,
    });
  for (const id of ['dsh', 'codex']) {
    for (const field of ['model: deployment-model', 'models: {}']) {
      writeFileSync(configPath, `drivers:\n  ${id}:\n    ${field}\n`);
      assert.throws(start, /line 3: unknown configuration field/);
    }
  }
  writeFileSync(configPath, 'drivers:\n  unknown: {}\n');
  assert.throws(start, /line 2: unknown configuration field/);
  writeFileSync(configPath, 'drivers:\n  dsh:\n    entryScript: hidden-value\n');
  assert.throws(start, /line 3: unknown configuration field/);
  writeFileSync(configPath, 'drivers:\n  dsh:\n    profile: sdk-minimal\n');
  assert.throws(start, /drivers\.dsh: dsh profile sdk-minimal is no longer offered/);
});

test('目录授权在启动时生效，重启后恢复项目和 Agent 注册', async (t) => {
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
        env: offlineEnvironment(),
      },
    );
  let child = start();
  const stopCli = () => stopLauncher(env, child, port);
  const ready = async () => {
    await waitForApp(base, child);
    return json<State>(base, '/api/state');
  };
  try {
    const initial = await ready();
    assert.ok(existsSync(database));
    assert.deepEqual(initial.projects, []);
    assert.equal(initial.drivers.find((driver) => driver.id === 'fake')?.available, true);
    const dsh = initial.drivers.find((driver) => driver.id === 'dsh');
    assert.equal(dsh?.available, false);
    assert.match(dsh.reason, /dsh command is not configured/);
    assert.deepEqual(await json(base, '/api/agents'), []);
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
    await json(base, '/api/agents', {
      name: 'primary',
      driverId: 'fake',
      model: 'first-model',
    });
    await json(base, '/api/agents', {
      name: 'helper',
      driverId: 'fake',
      model: 'second-model',
    });
    const registered = await json(base, '/api/agents');
    await configureRouterAgent(base);
    const stateOf = (project: { id: string }) => json<ProjectDirectory>(base, `/api/projects/${project.id}/directory`);
    const settled = async (project: { id: string }, expected: 'ready' | 'failed') => {
      const directory = await waitFor(async () => {
        const directory = await stateOf(project);
        return directory.state === 'ready' || directory.state === 'failed' ? directory : undefined;
      }, `project ${project.id} directory preparation`);
      assert.equal(directory.state, expected, JSON.stringify(directory));
      return directory;
    };
    const retry = async (project: { id: string }, commandId: string, expected: 'ready' | 'failed') => {
      const queued = await json<ProjectDirectory>(base, `/api/projects/${project.id}/directory/retry`, { commandId });
      assert.notEqual(queued.commandId, commandId);
      const directory = await settled(project, expected);
      assert.equal(directory.commandId, queued.commandId);
      return directory;
    };
    const assertOutsideRoots = (directory: ProjectDirectory) => {
      assert.equal(directory.failure?.code, 'project_directory_unavailable');
      assert.match(directory.failure.message, /不在允许的范围内/);
    };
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
    const [outsideFailure, redirectedFailure] = await Promise.all([
      settled(outside, 'failed'),
      settled(redirected, 'failed'),
      settled(second, 'ready'),
    ]);
    assertOutsideRoots(outsideFailure);
    assert.equal(redirectedFailure.failure?.code, 'project_directory_unavailable');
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
    // Exercise real retries across the previous 500 ms configuration polling interval.
    const deadline = performance.now() + 1000;
    let denied = outsideFailure;
    do {
      denied = await retry(outside, denied.commandId, 'failed');
      assertOutsideRoots(denied);
    } while (performance.now() < deadline);
    await stopCli();
    assert.equal(child.child.exitCode, 0, child.log());
    assert.equal(readFileSync(configPath, 'utf8'), updatedConfig);
    child = start();
    const restored = await ready();
    assert.deepEqual(await json(base, '/api/agents'), registered);
    assert.deepEqual(await stateOf(created), prepared);
    assert.deepEqual(await stateOf(second), updated);
    assert.deepEqual(await stateOf(outside), denied);
    assert.deepEqual(
      restored.projects.map((project) => project.id).sort(),
      [created.id, outside.id, redirected.id, second.id].sort(),
    );
    const authorized = await retry(outside, denied.commandId, 'ready');
    assert.equal(authorized.path, outsideDirectory);
    assert.equal(authorized.resolvedPath, outsideDirectory);
    const stillRedirected = await retry(redirected, redirectedFailure.commandId, 'failed');
    assert.equal(stillRedirected.failure?.code, 'project_directory_unavailable');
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
    ['sdk-minimal', '@deepseek-ai/dsh-sdk-minimal'],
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
  const catalogs = {
    'file-profile': {
      defaultModel: 'file-native-default',
      models: [{ id: 'file-native-default', reasoningEfforts: [] }],
    },
    sdk: { defaultModel: 'sdk-native-default', models: [{ id: 'sdk-native-default', reasoningEfforts: [] }] },
    'review-sdk': {
      defaultModel: 'node-model',
      models: [
        { id: 'node-model', reasoningEfforts: ['high'] },
        { id: 'review-model', reasoningEfforts: ['low', 'high'] },
      ],
    },
  };
  const stub = `import { createInterface } from 'node:readline';
import { renameSync, writeFileSync } from 'node:fs';
const catalogFile = process.env.AMADEUS_DSH_CATALOG_FILE;
if (catalogFile) {
  if (process.env.AMADEUS_DSH_CATALOG_PROVIDER !== 'file-provider') process.exit(1);
  const profile = process.argv[process.argv.indexOf('--profile') + 1];
  const catalog = ${JSON.stringify(catalogs)}[profile];
  if (catalog) {
    writeFileSync(catalogFile + '.tmp', JSON.stringify(catalog));
    renameSync(catalogFile + '.tmp', catalogFile);
  }
  process.exit(0);
}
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
drivers:
  dsh:
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(firstBin)}, "file argument"]
    profile: file-profile
    provider: file-provider
    home: sdk data
`;
  writeFileSync(configPath, configuration, { mode: 0o600 });
  const start = async (overlay: NodeJS.ProcessEnv) => {
    const child = env.launch(process.execPath, ['apps/cli/src/main.ts', 'up', '--config', configPath], {
      env: {
        ...offlineEnvironment(),
        ...overlay,
      },
    });
    t.after(async () => {
      await stopLauncher(env, child, port);
    });
    await waitForApp(base, child);
    return child;
  };
  const first = await start({ AMADEUS_DSH_PROFILE: 'env-profile' });
  const { drivers } = await json<State>(base, '/api/state');
  assert.equal(drivers.find((driver) => driver.id === 'fake')?.available, true);
  const dsh = drivers.find((driver) => driver.id === 'dsh');
  assert.ok(dsh?.available);
  assert.equal(dsh.defaultProfile, 'env-profile');
  assert.equal(dsh.defaultModel, undefined);
  assert.deepEqual([...(dsh.profiles ?? [])].sort(), ['custom-sdk', 'env-profile', 'review-sdk', 'sdk']);
  assert.deepEqual(dsh.modelsByProfile, {
    'review-sdk': catalogs['review-sdk'].models,
    sdk: catalogs.sdk.models,
  });
  assert.equal(dsh.defaultModelsByProfile?.['env-profile'], undefined);
  assert.equal(dsh.defaultModelsByProfile?.['review-sdk'], 'node-model');
  assert.equal(dsh.defaultModelsByProfile?.sdk, 'sdk-native-default');
  assert.equal(existsSync(path.join(home, 'profiles', 'sdk')), false);
  const unsupported = await response(base, '/api/agents', {
    name: 'unsupported-effort',
    driverId: 'dsh',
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
    driverId: 'fake' | 'dsh',
    reply: string,
    config: { model?: string; options?: { profile: string; reasoningEffort?: string } } = {},
  ) => {
    const registration = await json<{ id: string }>(base, '/api/agents', {
      name: agent,
      driverId,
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
    }, `${driverId} fixture final Post`);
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
    model: 'sdk-native-default',
  });
  await stopLauncher(env, first, port);
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
  const override = await start({ AMADEUS_DSH_BIN: overrideBin });
  const restarted = await json<State>(base, '/api/state');
  assert.equal(restarted.drivers.find((driver) => driver.id === 'dsh')?.defaultModel, 'file-native-default');
  await run('default-model', 'dsh', dshReply);
  assert.deepEqual(JSON.parse(readFileSync(observation, 'utf8')), {
    ...defaults,
    bin: overrideBin,
    args: ['--profile', 'file-profile'],
    model: 'file-native-default',
  });
  await stopLauncher(env, override, port);
  assert.equal(readFileSync(configPath, 'utf8'), configuration);
});
