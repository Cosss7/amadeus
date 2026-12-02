import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  configureRouterAgent,
  dshRegistrationFixture,
  fixture,
  freePort,
  json,
  response,
  stop,
  type RouterAgent,
} from './helpers.ts';

interface RegisteredAgent {
  id: string;
  name: string;
  driverId: string;
  model?: string;
  options?: Record<string, unknown>;
}

test('同驱动多份注册配置独立保存，不能修改或删除', async (t) => {
  const env = fixture(t, 'agent-registration');
  const dshFixture = dshRegistrationFixture(env.directory);
  const reviewProfile = path.join(dshFixture.home, 'profiles', 'review-sdk');
  mkdirSync(reviewProfile, { recursive: true });
  writeFileSync(
    path.join(reviewProfile, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-app'] } } }),
  );
  const control = await env.startApp(await freePort(), undefined, {
    drivers: { dsh: dshFixture },
  });
  const { drivers } = await json<{
    drivers: Array<{
      id: string;
      defaultName: string;
      available: boolean;
      reason: string;
      profiles?: string[];
      defaultProfile?: string;
    }>;
  }>(control.base, '/api/state');
  const dsh = drivers.find((driver) => driver.id === 'dsh');
  assert.ok(dsh);
  assert.equal(dsh.defaultName, 'dsh');
  assert.equal(dsh.available, true);
  assert.equal(dsh.reason, '');
  assert.equal(dsh.defaultProfile, 'sdk');
  assert.deepEqual(dsh.profiles, ['sdk', 'review-sdk']);
  const primary = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'dsh',
    driverId: 'dsh',
    model: 'primary-model',
    options: { profile: 'sdk', reasoningEffort: 'off' },
  });
  const helper = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'helper',
    driverId: 'dsh',
    model: 'review-model',
    options: { profile: 'review-sdk', reasoningEffort: 'high' },
  });
  assert.notEqual(primary.id, helper.id);
  assert.deepEqual(primary.options, { profile: 'sdk', reasoningEffort: 'off' });
  assert.deepEqual(helper.options, { profile: 'review-sdk', reasoningEffort: 'high' });
  const listed = await json<RegisteredAgent[]>(control.base, '/api/agents');
  const directory = await json<{ agents: RegisteredAgent[]; drivers: typeof drivers }>(control.base, '/api/state');
  assert.deepEqual(directory.agents, listed);
  assert.deepEqual(directory.drivers, drivers);
  assert.deepEqual(
    listed.find((agent) => agent.id === primary.id),
    primary,
  );
  assert.deepEqual(
    listed.find((agent) => agent.id === helper.id),
    helper,
  );
  for (const method of ['PUT', 'DELETE']) {
    const result = await response(control.base, '/api/agents/' + primary.id, { ...primary, model: 'changed' }, method);
    assert.ok([404, 405].includes(result.status), `${method}: ${result.status}`);
  }
  assert.deepEqual(await json(control.base, '/api/agents'), listed);
  const prefixed = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'dsh-custom',
    driverId: 'dsh',
  });
  assert.equal(prefixed.name, 'dsh-custom');
  const unicode = await json<RegisteredAgent>(control.base, '/api/agents', { name: '助手', driverId: 'dsh' });
  assert.equal(unicode.name, '助手');
});

test('注册重名和非法配置被拒绝，不覆盖已有注册或留下失败记录', async (t) => {
  const env = fixture(t, 'agent-validation');
  const control = await env.startApp(await freePort(), undefined, {
    drivers: { dsh: dshRegistrationFixture(env.directory) },
  });
  const unexpectedField = await response(control.base, '/api/agents', {
    name: 'dsh',
    driverId: 'dsh',
    nodeId: 'other-node',
  });
  assert.equal(unexpectedField.status, 400);
  const original = await json<RegisteredAgent>(control.base, '/api/agents', { name: 'dsh', driverId: 'dsh' });
  const duplicate = await response(control.base, '/api/agents', {
    name: 'dsh',
    driverId: 'dsh',
    model: 'replacement',
  });
  assert.equal(duplicate.status, 409);
  assert.ok((await duplicate.text()).trim());
  for (const body of [
    { name: '', driverId: 'dsh' },
    { name: 'two names', driverId: 'dsh' },
    { name: '@helper', driverId: 'dsh' },
    { name: 'a'.repeat(65), driverId: 'dsh' },
    { name: 'helper', driverId: 'missing' },
    { name: 'helper', driverId: 'dsh', options: { unsupported: true } },
    { name: 'helper', driverId: 'dsh', options: { maxTokens: 4096 } },
    { name: 'helper', driverId: 'dsh', options: { reasoningEffort: '' } },
    { name: 'helper', driverId: 'dsh', options: { reasoningEffort: null } },
    { name: 'helper', driverId: 'dsh', options: { profile: 'sdk-minimal' } },
    { name: 'helper', driverId: 'dsh', options: { profile: 'web' } },
    { name: 'helper', driverId: 'dsh', options: { profile: '../sdk' } },
    { name: 'helper', driverId: 'dsh', options: { profile: '..\\sdk' } },
    { name: 'helper', driverId: 'dsh', options: { profile: 42 } },
    { name: 'helper', driverId: 'fake', options: { profile: 'sdk' } },
  ]) {
    const result = await response(control.base, '/api/agents', body);
    assert.equal(result.status, 400, JSON.stringify(body) + ': ' + (await result.text()));
  }
  assert.deepEqual(await json(control.base, '/api/agents'), [original]);
});

test('重启未发现驱动后保留已注册配置，拒绝新注册和更换为该驱动', async (t) => {
  const env = fixture(t, 'agent-registration-after-restart');
  const dshFixture = dshRegistrationFixture(env.directory);
  const initial = await env.startApp(await freePort(), undefined, { drivers: { dsh: dshFixture } });
  const worker = await json<RegisteredAgent>(initial.base, '/api/agents', {
    name: 'worker',
    driverId: 'dsh',
    model: 'worker-model',
  });
  const routerConfig = { driverId: 'dsh', model: 'router-model' };
  const router = await configureRouterAgent(initial.base, routerConfig);
  await stop(initial);
  const [, entryScript] = dshFixture.command;
  renameSync(entryScript, entryScript + '.disabled');

  const { base } = await env.startApp(await freePort(), undefined, { drivers: { dsh: dshFixture } });
  type DriverStatus = { id: string; available: boolean; reason: string };
  const state = await json<{
    agents: RegisteredAgent[];
    routerAgent: RouterAgent;
    drivers: DriverStatus[];
    routerDrivers: DriverStatus[];
  }>(base, '/api/state');
  assert.deepEqual(state.agents, [worker]);
  assert.deepEqual(state.routerAgent, router);
  for (const drivers of [state.drivers, state.routerDrivers]) {
    const dsh = drivers.find((driver) => driver.id === 'dsh');
    assert.equal(dsh?.available, false);
    assert.match(dsh.reason, /dsh entry script.*dsh-registration\.mjs/);
  }

  const assertUnavailable = async (attempt: Response) => {
    assert.equal(attempt.status, 409);
    assert.equal((await attempt.json()).error.code, 'driver_unavailable');
  };
  await assertUnavailable(await response(base, '/api/agents', { name: 'new-worker', driverId: 'dsh' }));
  assert.deepEqual(await json(base, '/api/agents'), [worker]);
  assert.deepEqual(await configureRouterAgent(base, routerConfig), router);
  await assertUnavailable(await response(base, '/api/router-agent', { ...routerConfig, model: 'other' }, 'PUT'));
  const switched = await configureRouterAgent(base, { driverId: 'fake' });
  await assertUnavailable(await response(base, '/api/router-agent', routerConfig, 'PUT'));
  assert.deepEqual((await json<{ routerAgent: RouterAgent }>(base, '/api/state')).routerAgent, switched);
});
