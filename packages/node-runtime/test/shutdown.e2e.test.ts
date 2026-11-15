import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHTTPServer } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { instanceFile } from '../../../apps/cli/src/instance-control.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI = path.join(ROOT, 'apps/cli/src/main.ts');
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Owner {
  child: ChildProcess;
  base: string;
  config: string;
  db: string;
  log: () => string;
  failure: () => Error | undefined;
  exited: Promise<number | null>;
}
interface InstanceRecord {
  id: string;
  pid: number;
  address: string;
  token: string;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function eventually<T>(probe: () => Promise<T | undefined>, message: () => string, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await probe();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error(message());
    await pause(30);
  }
}

async function online(base: string): Promise<boolean> {
  try {
    return (await fetch(base + '/health', { signal: AbortSignal.timeout(500) })).ok;
  } catch {
    return false;
  }
}

async function request(base: string, endpoint: string, body?: unknown, method = 'POST'): Promise<any> {
  const response = await fetch(base + endpoint, {
    ...(body === undefined
      ? {}
      : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(2000),
  });
  assert.ok(response.ok, `${endpoint}: ${await response.clone().text()}`);
  return response.json();
}

function fixture(t: TestContext) {
  const parent = path.resolve(ROOT, '.build');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, 'shutdown-test-'));
  const owners: Owner[] = [];
  t.after(async () => {
    const results = await Promise.allSettled(owners.map(cleanup));
    const failures = results.filter((result) => result.status === 'rejected');
    assert.equal(path.dirname(path.resolve(directory)), parent);
    assert.ok(path.basename(directory).startsWith('shutdown-test-'));
    rmSync(directory, { recursive: true, force: true });
    assert.equal(failures.length, 0, 'isolated test instances failed to clean up');
  });
  return {
    launch(port: number, node = true, subdirectory = '') {
      const owner = launch(path.join(directory, subdirectory), port, node);
      owners.push(owner);
      return owner;
    },
  };
}

function launch(directory: string, port: number, node = true): Owner {
  const base = `http://127.0.0.1:${port}`;
  const config = path.join(directory, 'private node.json');
  const db = path.join(directory, 'project data.db');
  const child = spawn(
    process.execPath,
    [
      CLI,
      'up',
      '--addr',
      `127.0.0.1:${port}`,
      '--db',
      db,
      '--node-config',
      config,
      ...(node ? ['--engine', 'fake'] : ['--no-node']),
    ],
    {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let log = '';
  let failure: Error | undefined;
  child.on('error', (error) => {
    failure = error;
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    log += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    log += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  return { child, base, config, db, log: () => log, failure: () => failure, exited };
}

async function ready(owner: Owner, node = true): Promise<void> {
  await eventually(
    async () => {
      if (owner.failure()) throw owner.failure();
      if (owner.child.exitCode !== null || owner.child.signalCode !== null) throw new Error(owner.log());
      try {
        const state = await request(owner.base, '/api/state');
        return !node || state.nodes.some((item: any) => item.online && item.ready) ? true : undefined;
      } catch {
        return undefined;
      }
    },
    () => 'CLI did not become ready: ' + owner.log(),
  );
}

async function record(owner: Owner): Promise<InstanceRecord> {
  return eventually(
    async () => {
      if (owner.failure()) throw owner.failure();
      if (owner.child.exitCode !== null || owner.child.signalCode !== null) throw new Error(owner.log());
      try {
        const value = JSON.parse(readFileSync(instanceFile(ROOT, owner.base), 'utf8')) as InstanceRecord;
        if (value.id && value.pid && value.address && value.token) return value;
      } catch {
        /* publication may still be in progress */
      }
      return undefined;
    },
    () => 'CLI did not publish an instance: ' + owner.log(),
  );
}

async function down(base: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [CLI, 'down', '--addr', new URL(base).host], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const timeout = setTimeout(() => child.kill(), 35_000);
  try {
    const [code] = (await once(child, 'exit')) as [number | null];
    assert.equal(child.signalCode, null, 'down exceeded its timeout');
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timeout);
  }
}

async function stopped(owner: Owner): Promise<void> {
  assert.equal(owner.child.exitCode, 0, 'down must wait for its owner to exit: ' + owner.log());
  assert.equal(await owner.exited, 0, owner.log());
  assert.equal(await online(owner.base), false, 'control plane still accepts requests after down');
  assert.equal(
    existsSync(instanceFile(ROOT, owner.base)),
    false,
    'confirmed shutdown should remove its instance record',
  );
}

async function cleanup(owner: Owner): Promise<void> {
  if (owner.child.exitCode !== null || owner.child.signalCode !== null || owner.failure()) return;
  try {
    const metadata = JSON.parse(readFileSync(instanceFile(ROOT, owner.base), 'utf8')) as InstanceRecord;
    await fetch(metadata.address + '/stop', {
      method: 'POST',
      headers: { authorization: `Bearer ${metadata.token}`, 'x-tina-instance': metadata.id },
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    if (existsSync(owner.config)) {
      const config = JSON.parse(readFileSync(owner.config, 'utf8'));
      config.stopping = true;
      writeFileSync(owner.config, JSON.stringify(config));
    }
  }
  const timeout = setTimeout(() => owner.child.kill(), 20_000);
  try {
    await owner.exited;
  } finally {
    clearTimeout(timeout);
  }
}

function staleRecord(t: TestContext, base: string, pid: number, address: string) {
  const filename = instanceFile(ROOT, base);
  const id = randomUUID();
  const repository = process.platform === 'win32' ? realpathSync(ROOT).toLowerCase() : realpathSync(ROOT);
  mkdirSync(path.dirname(filename), { recursive: true });
  writeFileSync(filename, JSON.stringify({ version: 1, id, pid, repository, base, address, token: randomUUID() }), {
    mode: 0o600,
    flag: 'wx',
  });
  t.after(() => {
    if (existsSync(filename) && JSON.parse(readFileSync(filename, 'utf8')).id === id) rmSync(filename);
  });
  return { id, filename };
}

test(
  'down stops only the selected background instance and preserves its project data',
  { timeout: 90_000 },
  async (t) => {
    const env = fixture(t);
    const a = env.launch(await freePort(), true, 'first');
    const b = env.launch(await freePort(), true, 'second');
    await Promise.all([ready(a), ready(b)]);
    const project = await request(a.base, '/api/projects', { name: 'shutdown preserves this project' });
    const agents = await request(a.base, '/api/projects/proj-website/agents');
    const router = agents.find((item: any) => item.role === 'router');
    await request(
      a.base,
      '/api/projects/proj-website/agents/' + router.id,
      { ...router, options: { delayMs: -1 } },
      'PUT',
    );
    const demand = await request(a.base, '/api/cards', {
      projectId: 'proj-website',
      title: 'stop during an active managed execution',
    });
    const queued = await request(a.base, '/api/plans', { projectId: 'proj-website', taskId: demand.id });
    await eventually(
      async () =>
        (await request(a.base, `/api/runs/${queued.run.id}?project=proj-website`)).run.state === 'running'
          ? true
          : undefined,
      () => a.log(),
    );

    const result = await down(a.base);
    assert.equal(result.code, 0, result.stderr);
    await stopped(a);
    const config = JSON.parse(readFileSync(a.config, 'utf8'));
    assert.equal(config.stopping, true, 'down should use the original node config');
    assert.equal(
      (await request(b.base, '/api/state')).nodes.some((item: any) => item.online && item.ready),
      true,
    );

    const restarted = env.launch(Number(new URL(a.base).port), true, 'first');
    await ready(restarted);
    assert.equal(
      (await request(restarted.base, '/api/state')).projects.some((item: any) => item.id === project.id),
      true,
    );
    const restoredRun = await eventually(
      async () => {
        const detail = await request(restarted.base, `/api/runs/${queued.run.id}?project=proj-website`);
        return detail.run.state === 'cancelled' ? detail.run : undefined;
      },
      () => 'active execution did not retain its shutdown result: ' + restarted.log(),
    );
    assert.equal(restoredRun.stop.activityStopped, true);
    assert.ok(['exited', 'not_applicable'].includes(restoredRun.stop.workload));
    assert.equal((await down(restarted.base)).code, 0);
    await stopped(restarted);
  },
);

test(
  'down supports control-plane-only instances, rejects foreign requests, and is idempotent',
  { timeout: 60_000 },
  async (t) => {
    const env = fixture(t);
    const owner = env.launch(await freePort(), false);
    await ready(owner, false);
    const metadata = await record(owner);
    assert.equal(existsSync(owner.config), false, 'no-node should not require a tinad config');
    const noCredentials = await fetch(metadata.address + '/stop', { method: 'POST' });
    assert.ok([401, 403].includes(noCredentials.status), 'stop requires the private instance credentials');
    const wrongInstance = await fetch(metadata.address + '/stop', {
      method: 'POST',
      headers: { authorization: `Bearer ${metadata.token}`, 'x-tina-instance': randomUUID() },
    });
    assert.ok([401, 403].includes(wrongInstance.status), 'a different instance identity cannot stop this owner');
    assert.equal(await online(owner.base), true);
    const concurrent = await Promise.all([down(owner.base), down(owner.base)]);
    for (const result of concurrent) assert.equal(result.code, 0, result.stderr);
    await stopped(owner);
    const repeated = await down(owner.base);
    assert.equal(repeated.code, 0, repeated.stderr);
  },
);

test('down during startup leaves no late control plane or node process', { timeout: 60_000 }, async (t) => {
  const env = fixture(t);
  const owner = env.launch(await freePort());
  await record(owner);
  const result = await down(owner.base);
  assert.equal(result.code, 0, result.stderr);
  await stopped(owner);
  await pause(300);
  assert.equal(await online(owner.base), false, 'startup must not resume after shutdown');
  assert.equal(existsSync(instanceFile(ROOT, owner.base)), false);
});

test(
  'down refuses an unowned listener and a live stale owner, then startup recovers a dead record',
  { timeout: 60_000 },
  async (t) => {
    const env = fixture(t);
    const listener = createHTTPServer((_request, response) => response.end('unrelated service'));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
    const unowned = await down(base);
    assert.notEqual(unowned.code, 0, 'an unregistered listener must not be reported stopped');
    assert.equal(await online(base), true);

    const port = await freePort();
    const staleBase = `http://127.0.0.1:${port}`;
    const missingEndpoint = `http://127.0.0.1:${await freePort()}`;
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const sentinelExit = once(sentinel, 'exit');
    await once(sentinel, 'spawn');
    assert.ok(sentinel.pid);
    const { id, filename } = staleRecord(t, staleBase, sentinel.pid, missingEndpoint);
    t.after(async () => {
      if (sentinel.exitCode === null && sentinel.signalCode === null) sentinel.kill();
      await sentinelExit;
    });
    const stale = await down(staleBase);
    assert.notEqual(stale.code, 0, 'unreachable live owner must produce a diagnostic');
    assert.equal(sentinel.exitCode, null);
    assert.equal(sentinel.signalCode, null, 'down must not terminate a PID it cannot authenticate');
    assert.equal(existsSync(filename), true, 'the unknown live owner record must be retained');
    sentinel.kill();
    await sentinelExit;

    const owner = env.launch(port, false);
    await ready(owner, false);
    assert.notEqual((await record(owner)).id, id);
    assert.equal((await down(owner.base)).code, 0);
    await stopped(owner);
  },
);

test(
  'concurrent up recovers a dead owner without losing the surviving launcher credentials',
  { timeout: 60_000 },
  async (t) => {
    const env = fixture(t);
    const previous = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true, stdio: 'ignore' });
    const [previousCode] = await once(previous, 'exit');
    assert.equal(previousCode, 0);
    assert.ok(previous.pid);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const stale = staleRecord(t, base, previous.pid, `http://127.0.0.1:${await freePort()}`);
    const contenders = [env.launch(port, false, 'first'), env.launch(port, false, 'second')];
    const loser = await eventually(
      async () => {
        for (const owner of contenders) if (owner.failure()) throw owner.failure();
        const exited = contenders.filter((owner) => owner.child.exitCode !== null || owner.child.signalCode !== null);
        assert.ok(exited.length < 2, contenders.map((owner) => owner.log()).join('\n'));
        return exited[0];
      },
      () => 'neither launcher yielded ownership: ' + contenders.map((owner) => owner.log()).join('\n'),
    );
    assert.equal(loser.child.signalCode, null, loser.log());
    assert.notEqual(await loser.exited, 0, 'competing launcher must report that it could not start');
    assert.ok(loser.log().trim(), 'competing launcher should explain why it exited');
    const winner = contenders.find((owner) => owner !== loser)!;
    await ready(winner, false);
    const metadata = await record(winner);
    assert.equal(metadata.pid, winner.child.pid, 'the instance record must belong to the surviving launcher');
    assert.notEqual(metadata.id, stale.id);
    const status = await fetch(metadata.address + '/status', {
      headers: { authorization: `Bearer ${metadata.token}`, 'x-tina-instance': metadata.id },
      signal: AbortSignal.timeout(1000),
    });
    assert.equal(status.status, 200);
    assert.equal(
      (await status.json()).id,
      metadata.id,
      'published credentials must authenticate the surviving launcher',
    );
    const result = await down(base);
    assert.equal(result.code, 0, result.stderr);
    await stopped(winner);
  },
);
