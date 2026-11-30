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
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
}

test('同引擎多份注册配置独立保存，不能修改或删除', async (t) => {
  const env = fixture(t, 'agent-registration');
  const dshFixture = dshRegistrationFixture(env.directory);
  const reviewProfile = path.join(dshFixture.home, 'profiles', 'review-sdk');
  mkdirSync(reviewProfile, { recursive: true });
  writeFileSync(
    path.join(reviewProfile, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-app'] } } }),
  );
  const control = await env.startApp(await freePort(), undefined, {
    engines: { dsh: dshFixture },
  });
  const { engines } = await json<{
    engines: Array<{
      id: string;
      defaultName: string;
      available: boolean;
      reason: string;
      profiles?: string[];
      defaultProfile?: string;
    }>;
  }>(control.base, '/api/state');
  const dsh = engines.find((engine) => engine.id === 'dsh');
  assert.ok(dsh);
  assert.equal(dsh.defaultName, 'dsh');
  assert.equal(dsh.available, true);
  assert.equal(dsh.reason, '');
  assert.equal(dsh.defaultProfile, 'sdk');
  assert.deepEqual(dsh.profiles, ['sdk', 'review-sdk']);
  const primary = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    model: 'primary-model',
    options: { profile: 'sdk', reasoningEffort: 'off' },
  });
  const helper = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'helper',
    engineId: 'dsh',
    model: 'review-model',
    options: { profile: 'review-sdk', reasoningEffort: 'high' },
  });
  assert.notEqual(primary.id, helper.id);
  assert.deepEqual(primary.options, { profile: 'sdk', reasoningEffort: 'off' });
  assert.deepEqual(helper.options, { profile: 'review-sdk', reasoningEffort: 'high' });
  const listed = await json<RegisteredAgent[]>(control.base, '/api/agents');
  const directory = await json<{ agents: RegisteredAgent[]; engines: typeof engines }>(control.base, '/api/state');
  assert.deepEqual(directory.agents, listed);
  assert.deepEqual(directory.engines, engines);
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
    engineId: 'dsh',
  });
  assert.equal(prefixed.name, 'dsh-custom');
  const unicode = await json<RegisteredAgent>(control.base, '/api/agents', { name: '助手', engineId: 'dsh' });
  assert.equal(unicode.name, '助手');
});

test('注册重名和非法配置被拒绝，不覆盖已有注册或留下失败记录', async (t) => {
  const env = fixture(t, 'agent-validation');
  const control = await env.startApp(await freePort(), undefined, {
    engines: { dsh: dshRegistrationFixture(env.directory) },
  });
  const unexpectedField = await response(control.base, '/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    nodeId: 'other-node',
  });
  assert.equal(unexpectedField.status, 400);
  const original = await json<RegisteredAgent>(control.base, '/api/agents', { name: 'dsh', engineId: 'dsh' });
  const duplicate = await response(control.base, '/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    model: 'replacement',
  });
  assert.equal(duplicate.status, 409);
  assert.ok((await duplicate.text()).trim());
  for (const body of [
    { name: '', engineId: 'dsh' },
    { name: 'two names', engineId: 'dsh' },
    { name: '@helper', engineId: 'dsh' },
    { name: 'a'.repeat(65), engineId: 'dsh' },
    { name: 'helper', engineId: 'missing' },
    { name: 'helper', engineId: 'dsh', options: { unsupported: true } },
    { name: 'helper', engineId: 'dsh', options: { maxTokens: 4096 } },
    { name: 'helper', engineId: 'dsh', options: { reasoningEffort: '' } },
    { name: 'helper', engineId: 'dsh', options: { reasoningEffort: null } },
    { name: 'helper', engineId: 'dsh', options: { profile: 'sdk-minimal' } },
    { name: 'helper', engineId: 'dsh', options: { profile: 'web' } },
    { name: 'helper', engineId: 'dsh', options: { profile: '../sdk' } },
    { name: 'helper', engineId: 'dsh', options: { profile: '..\\sdk' } },
    { name: 'helper', engineId: 'dsh', options: { profile: 42 } },
    { name: 'helper', engineId: 'fake', options: { profile: 'sdk' } },
  ]) {
    const result = await response(control.base, '/api/agents', body);
    assert.equal(result.status, 400, JSON.stringify(body) + ': ' + (await result.text()));
  }
  assert.deepEqual(await json(control.base, '/api/agents'), [original]);
});

test('重启未发现引擎后保留已注册配置，拒绝新注册和更换为该引擎', async (t) => {
  const env = fixture(t, 'agent-registration-after-restart');
  const dshFixture = dshRegistrationFixture(env.directory);
  const initial = await env.startApp(await freePort(), undefined, { engines: { dsh: dshFixture } });
  const worker = await json<RegisteredAgent>(initial.base, '/api/agents', {
    name: 'worker',
    engineId: 'dsh',
    model: 'worker-model',
  });
  const routerConfig = { engineId: 'dsh', model: 'router-model' };
  const router = await configureRouterAgent(initial.base, routerConfig);
  await stop(initial);
  const [, entryScript] = dshFixture.command;
  renameSync(entryScript, entryScript + '.disabled');

  const { base } = await env.startApp(await freePort(), undefined, { engines: { dsh: dshFixture } });
  type EngineStatus = { id: string; available: boolean; reason: string };
  const state = await json<{
    agents: RegisteredAgent[];
    routerAgent: RouterAgent;
    engines: EngineStatus[];
    routerEngines: EngineStatus[];
  }>(base, '/api/state');
  assert.deepEqual(state.agents, [worker]);
  assert.deepEqual(state.routerAgent, router);
  for (const engines of [state.engines, state.routerEngines]) {
    const dsh = engines.find((engine) => engine.id === 'dsh');
    assert.equal(dsh?.available, false);
    assert.match(dsh.reason, /dsh entry script.*dsh-registration\.mjs/);
  }

  const assertUnavailable = async (attempt: Response) => {
    assert.equal(attempt.status, 409);
    assert.equal((await attempt.json()).error.code, 'engine_unavailable');
  };
  await assertUnavailable(await response(base, '/api/agents', { name: 'new-worker', engineId: 'dsh' }));
  assert.deepEqual(await json(base, '/api/agents'), [worker]);
  assert.deepEqual(await configureRouterAgent(base, routerConfig), router);
  await assertUnavailable(await response(base, '/api/router-agent', { ...routerConfig, model: 'other' }, 'PUT'));
  const switched = await configureRouterAgent(base, { engineId: 'fake' });
  await assertUnavailable(await response(base, '/api/router-agent', routerConfig, 'PUT'));
  assert.deepEqual((await json<{ routerAgent: RouterAgent }>(base, '/api/state')).routerAgent, switched);
});
