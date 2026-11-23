import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { accountCommand, openSession } from '../../scripts/session-fixture.ts';
import { fixture, freePort, ROOT, stop } from './helpers.ts';

test('本机开户、登录身份、单会话退出和控制面重启', async (t) => {
  const env = fixture(t, 'accounts');
  const port = await freePort();
  const database = path.join(env.directory, 'control data.db');
  const config = path.join(env.directory, 'deployment config.yaml');
  writeFileSync(config, 'controlPlane:\n  database: "control data.db"\n');
  const control = await env.startAnonymousControl(port, database);
  const provision = (login: string, displayName: string) =>
    accountCommand(
      process.execPath,
      [
        'apps/cli/src/main.ts',
        'account',
        'create',
        '--config',
        config,
        '--login',
        login,
        '--display-name',
        displayName,
      ],
      ROOT,
    );
  const alice = provision('alice', 'Alice');
  const bob = provision('bob', 'Bob');
  assert.equal(alice.login, 'alice');
  assert.equal(bob.login, 'bob');
  assert.notEqual(alice.userId, bob.userId);
  assert.notEqual(alice.password, bob.password);
  assert.throws(() => provision('ALICE', '同名覆盖'), /登录名/);
  assert.throws(() => provision('empty', ' '), /显示名/);

  const api = (endpoint: string, options: RequestInit = {}) =>
    fetch(control.base + endpoint, { signal: AbortSignal.timeout(5000), ...options });
  const post = (body: object, headers: HeadersInit = {}): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  assert.equal((await api('/api/state')).status, 401);
  for (const login of ['missing', 'alice', 'empty']) {
    const failed = await api('/api/session', post({ login, password: 'incorrect' }));
    assert.equal(failed.status, 401);
    assert.equal(failed.headers.has('set-cookie'), false);
    const body = (await failed.json()) as { error: { message: string } };
    assert.equal(body.error.message, '登录名或密码错误');
  }

  const aliceSession = await openSession(control.base, { ...alice, login: 'ALICE' });
  const bobSession = await openSession(control.base, bob);
  assert.deepEqual(aliceSession.user, { userId: alice.userId, displayName: 'Alice' });
  assert.deepEqual(bobSession.user, { userId: bob.userId, displayName: 'Bob' });
  const aliceHeaders = { cookie: aliceSession.cookie };
  const bobHeaders = { cookie: bobSession.cookie };
  const forgedHeaders = { ...aliceHeaders, 'X-User-ID': bob.userId, 'X-Display-Name': 'Bob' };
  const forgedSession = await api('/api/session?userId=' + bob.userId, { headers: forgedHeaders });
  assert.equal(forgedSession.status, 200);
  assert.deepEqual(await forgedSession.json(), aliceSession.user);

  const project = await api('/api/projects', post({ name: '项目', repository: ROOT, nodeId: 'offline' }, aliceHeaders));
  assert.equal(project.status, 201);
  const { id: projectId } = (await project.json()) as { id: string };
  const threadInput = { clientId: randomUUID(), projectId, title: 'Alice 的 Thread', body: '首条 Post' };
  assert.equal((await api('/api/threads', post({ ...threadInput, userId: bob.userId }, aliceHeaders))).status, 400);
  const created = await api('/api/threads', post(threadInput, forgedHeaders));
  assert.equal(created.status, 201);
  const { posts } = (await created.json()) as { posts: Array<{ author: { id: string; name: string } }> };
  assert.equal(posts[0]?.author.id, alice.userId);
  assert.equal(posts[0]?.author.name, 'Alice');

  const logout = await api('/api/session', { method: 'DELETE', headers: aliceHeaders });
  assert.equal(logout.status, 200);
  assert.equal((await api('/api/state', { headers: aliceHeaders })).status, 401);
  assert.equal((await api('/api/state', { headers: bobHeaders })).status, 200);
  await stop(control);
  const restarted = await env.startAnonymousControl(port, database);
  assert.equal((await api('/api/state', { headers: aliceHeaders })).status, 401);
  assert.deepEqual(await (await api('/api/session', { headers: bobHeaders })).json(), bobSession.user);
  assert.deepEqual((await openSession(restarted.base, alice)).user, aliceSession.user);
  for (const account of [alice, bob])
    assert.ok(
      ![control, restarted].some((server) => server.log().includes(account.password)),
      'password in server log',
    );
});
