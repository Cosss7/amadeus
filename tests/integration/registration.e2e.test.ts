import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, freePort, json, response } from './helpers.ts';

interface RegisteredAgent {
  id: string;
  ownerId: string;
  name: string;
  engineId: string;
  nodeId: string;
  model?: string;
  options?: Record<string, unknown>;
}

test('同引擎多份注册配置独立保存，允许保存不可用的引擎配置且不能修改或删除', async (t) => {
  const env = fixture(t, 'agent-registration');
  const control = await env.startApp(await freePort());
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
  assert.equal(dsh.available, false);
  assert.ok(dsh.reason.trim());
  assert.ok(dsh.profiles?.includes('sdk'));
  assert.ok(dsh.profiles?.includes('sdk-minimal'));
  const { nodeId } = control;
  const primary = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    model: 'primary-model',
    options: { profile: 'sdk', reasoningEffort: 'off', maxTokens: 4096 },
  });
  const helper = await json<RegisteredAgent>(control.base, '/api/agents', {
    name: 'helper',
    engineId: 'dsh',
    model: 'review-model',
    options: { profile: 'sdk-minimal', reasoningEffort: 'high', maxTokens: 8192 },
  });
  assert.notEqual(primary.id, helper.id);
  assert.equal(primary.ownerId, control.user.userId);
  assert.equal(helper.ownerId, control.user.userId);
  assert.equal(primary.nodeId, nodeId);
  assert.deepEqual(primary.options, { profile: 'sdk', reasoningEffort: 'off', maxTokens: 4096 });
  assert.deepEqual(helper.options, { profile: 'sdk-minimal', reasoningEffort: 'high', maxTokens: 8192 });
  const listed = await json<RegisteredAgent[]>(control.base, '/api/agents');
  const directory = await json<{ agents: RegisteredAgent[]; defaultNodeId: string; engines: typeof engines }>(
    control.base,
    '/api/state',
  );
  assert.deepEqual(directory.agents, listed);
  assert.equal(directory.defaultNodeId, nodeId);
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
  const control = await env.startApp(await freePort());
  const otherNode = await response(control.base, '/api/agents', { name: 'dsh', engineId: 'dsh', nodeId: 'other-node' });
  assert.equal(otherNode.status, 400);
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
    { name: 'helper', engineId: 'dsh', options: { maxTokens: 0 } },
    { name: 'helper', engineId: 'dsh', options: { maxTokens: 1.5 } },
    { name: 'helper', engineId: 'dsh', options: { reasoningEffort: '' } },
    { name: 'helper', engineId: 'dsh', options: { profile: 'web' } },
    { name: 'helper', engineId: 'dsh', options: { profile: '../sdk' } },
    { name: 'helper', engineId: 'dsh', options: { profile: '..\\sdk' } },
    { name: 'helper', engineId: 'dsh', options: { profile: 42 } },
    { name: 'helper', engineId: 'fake', options: { maxTokens: 1 } },
    { name: 'helper', engineId: 'fake', options: { profile: 'sdk' } },
  ]) {
    const result = await response(control.base, '/api/agents', body);
    assert.equal(result.status, 400, JSON.stringify(body) + ': ' + (await result.text()));
  }
  assert.deepEqual(await json(control.base, '/api/agents'), [original]);
});
