import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openSession, provisionAccount, registerNode, type FixtureNode } from '../../scripts/session-fixture.ts';
import { fixture, freePort, ROOT, sendNodeControl, stop, waitFor } from './helpers.ts';

interface NodeView {
  id: string;
  name: string;
  online: boolean;
  ready: boolean;
  engines: Array<{ id: string; available: boolean }>;
}

test('两名用户分别注册和连接自己的节点，重启后保留归属', async (t) => {
  const env = fixture(t, 'personal-node');
  const port = await freePort();
  const database = path.join(env.directory, 'control.db');
  const control = await env.startAnonymousControl(port, database);
  const alice = provisionAccount(env.binary('control-plane'), ROOT, database, 'alice', 'Alice');
  const bob = provisionAccount(env.binary('control-plane'), ROOT, database, 'bob', 'Bob');
  const [aliceSession, bobSession] = await Promise.all([
    openSession(control.base, alice),
    openSession(control.base, bob),
  ]);
  const client = (cookie: string) => {
    const request = (endpoint: string, body?: object) =>
      fetch(control.base + endpoint, {
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      });
    return {
      async json<T>(endpoint: string, body?: object): Promise<T> {
        const result = await request(endpoint, body);
        const payload = await result.text();
        assert.ok(result.ok, `${endpoint}: ${result.status} ${payload}`);
        return JSON.parse(payload) as T;
      },
      async expectStatus(endpoint: string, status: number, body?: object) {
        const result = await request(endpoint, body);
        const payload = await result.text();
        assert.equal(result.status, status, `${endpoint}: ${payload}`);
      },
    };
  };
  const asAlice = client(aliceSession.cookie);
  const asBob = client(bobSession.cookie);
  assert.deepEqual(await asAlice.json('/api/nodes'), []);
  await client('').expectStatus('/api/nodes', 401, { name: '未登录节点' });
  await asBob.expectStatus('/api/nodes', 400, { name: '冒领节点', ownerId: alice.userId });
  assert.deepEqual(await asBob.json('/api/nodes'), []);

  const aliceNode = await registerNode(control.base, aliceSession.cookie, 'Alice 节点');
  const bobNode = await registerNode(control.base, bobSession.cookie, 'Bob 节点');
  assert.notEqual(aliceNode.nodeId, bobNode.nodeId);
  assert.ok(aliceNode.token !== bobNode.token);
  const endpoint = ({ nodeId }: FixtureNode) => `/api/nodes/${nodeId}`;
  const assertOwnNode = async (owner: typeof asAlice, node: FixtureNode, ready: boolean) => {
    const nodes = await owner.json<NodeView[]>('/api/nodes');
    assert.equal(nodes.length, 1);
    const listed = nodes[0]!;
    const detail = await owner.json<NodeView>(endpoint(node));
    for (const view of [listed, detail]) {
      assert.equal(view.id, node.nodeId);
      assert.equal(view.name, node.name);
      assert.equal(view.ready, ready);
      assert.equal(view.online, ready);
      assert.equal(JSON.stringify(view).includes(node.token), false, '列表和详情不得回传节点凭据');
      if (ready) assert.ok(view.engines.some((engine) => engine.id === 'fake' && engine.available));
    }
    const state = await owner.json<{ nodes: NodeView[]; defaultNodeId: string }>('/api/state');
    assert.deepEqual(
      state.nodes.map(({ id }) => id),
      [node.nodeId],
    );
    assert.equal(state.defaultNodeId, node.nodeId);
  };
  await assertOwnNode(asAlice, aliceNode, false);
  await assertOwnNode(asBob, bobNode, false);
  await asBob.expectStatus(endpoint(aliceNode), 404);

  const shared = await asAlice.json<{ id: string }>('/api/projects', {
    name: '共享项目',
    location: { nodeId: aliceNode.nodeId, path: path.join(env.directory, 'alice-project') },
  });
  const locations = (project: { id: string }) => `/api/projects/${project.id}/locations`;
  const [place] = await asAlice.json<Array<{ nodeId: string }>>(locations(shared));
  assert.equal(place?.nodeId, aliceNode.nodeId);
  await asAlice.json(`/api/projects/${shared.id}/members`, { login: bob.login });
  await asBob.expectStatus(endpoint(aliceNode), 404);
  await asBob.expectStatus('/api/projects', 403, {
    name: '使用其他成员的节点',
    location: { nodeId: aliceNode.nodeId, path: env.directory },
  });

  for (const headers of [
    { cookie: aliceSession.cookie, 'x-amadeus-node': aliceNode.nodeId },
    { authorization: `Bearer ${bobNode.token}`, 'x-amadeus-node': aliceNode.nodeId },
  ]) {
    const denied = await fetch(control.base + '/ws/amadeusd', { headers, signal: AbortSignal.timeout(5000) });
    await denied.body?.cancel();
    assert.equal(denied.status, 401, '账号会话或其他节点的凭据不能连接目标节点');
  }
  const startNode = async ({ nodeId, name, token }: FixtureNode, owner: typeof asAlice) => {
    const process = env.launch(env.binary('amadeusd'), ['-managed'], { controlPipe: true });
    await sendNodeControl(process, {
      type: 'start',
      node: {
        nodeId,
        name,
        token,
        url: `ws://127.0.0.1:${port}/ws/amadeusd`,
        database: path.join(env.directory, `${nodeId}.db`),
        maxConcurrent: 1,
        roots: [env.directory],
        projects: [],
        engine: 'fake',
      },
    });
    await waitFor(
      async () => {
        if (process.failure()) throw process.failure();
        if (process.child.exitCode !== null) throw new Error(process.log());
        return (await owner.json<NodeView>(`/api/nodes/${nodeId}`)).ready || undefined;
      },
      () => `${name} did not connect: ${process.log()}`,
    );
    return process;
  };
  const aliceProcess = await startNode(aliceNode, asAlice);
  const bobProcess = await startNode(bobNode, asBob);
  await assertOwnNode(asAlice, aliceNode, true);
  await assertOwnNode(asBob, bobNode, true);
  await Promise.all([stop(aliceProcess), stop(bobProcess)]);
  await stop(control);
  await env.startAnonymousControl(port, database);
  await assertOwnNode(asAlice, aliceNode, false);
  await assertOwnNode(asBob, bobNode, false);
  await startNode(aliceNode, asAlice);
  await startNode(bobNode, asBob);
  await assertOwnNode(asAlice, aliceNode, true);
  await assertOwnNode(asBob, bobNode, true);

  const secondAliceNode = await registerNode(control.base, aliceSession.cookie, 'Alice 第二个节点');
  const aliceState = await asAlice.json<{ nodes: NodeView[]; defaultNodeId: string }>('/api/state');
  assert.deepEqual(new Set(aliceState.nodes.map(({ id }) => id)), new Set([aliceNode.nodeId, secondAliceNode.nodeId]));
  assert.equal(aliceState.defaultNodeId, '', '多个本人节点时须明确选择');
  const unplaced = await asAlice.json<{ id: string }>('/api/projects', {
    name: '未选择节点',
    remoteRepository: pathToFileURL(path.join(env.directory, 'unplaced.git')).href,
  });
  assert.deepEqual(await asAlice.json(locations(unplaced)), []);
});
