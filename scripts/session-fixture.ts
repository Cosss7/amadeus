import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

export interface FixtureAccount {
  login: string;
  userId: string;
  displayName: string;
  password: string;
}

export interface FixtureUser {
  userId: string;
  displayName: string;
}

export interface FixtureNode {
  nodeId: string;
  name: string;
  token: string;
}

export function accountCommand(executable: string, args: string[], cwd: string): FixtureAccount {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !['AMADEUS_CONTROL_ADDR', 'AMADEUS_CONTROL_DB'].includes(key.toUpperCase()),
    ),
  );
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  if (result.status !== 0)
    throw new Error(result.error?.message ?? (result.stderr.trim() || `Account command failed (${result.status})`));
  let account: FixtureAccount;
  try {
    account = JSON.parse(result.stdout) as FixtureAccount;
  } catch {
    throw new Error('Account command returned invalid JSON');
  }
  if (!account.login || !account.userId || !account.displayName || !account.password)
    throw new Error('Account command returned incomplete credentials');
  return account;
}

export function provisionAccount(
  executable: string,
  cwd: string,
  database: string,
  login: string,
  displayName: string,
): FixtureAccount {
  const filename = path.resolve(cwd, database);
  return accountCommand(
    executable,
    ['-create-account', '-addr', '127.0.0.1:1', '-db', filename, '-login', login, '-display-name', displayName],
    path.dirname(filename),
  );
}

export async function openSession(base: string, { login, password }: Pick<FixtureAccount, 'login' | 'password'>) {
  const response = await fetch(base + '/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login, password }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Fixture login failed (HTTP ${response.status})`);
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  if (!cookie) throw new Error('Fixture login returned no session cookie');
  const user = (await response.json()) as FixtureUser;
  return { cookie, user };
}

export async function registerNode(base: string, cookie: string, name: string): Promise<FixtureNode> {
  const response = await fetch(base + '/api/nodes', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 201) {
    await response.body?.cancel();
    throw new Error(`Fixture node registration failed (HTTP ${response.status})`);
  }
  const node = (await response.json()) as FixtureNode;
  if (!node.nodeId || !node.name || !node.token)
    throw new Error('Fixture node registration returned incomplete credentials');
  return node;
}

export async function withFixtureControl<T>(
  executable: string,
  cwd: string,
  database: string,
  action: (base: string) => Promise<T>,
): Promise<T> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => socket.close((error) => (error ? reject(error) : resolve())));
  const address = `127.0.0.1:${port}`;
  const base = `http://${address}`;
  const child = spawn(executable, ['-resolved', '-addr', address, '-db', path.resolve(cwd, database)], {
    cwd,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  let failure: Error | undefined;
  child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
  child.once('error', (error) => (failure = error));
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Fixture control plane exited\n${stderr}`);
      const health = await fetch(base + '/health', { signal: AbortSignal.timeout(700) }).catch(() => undefined);
      await health?.body?.cancel();
      if (health?.ok) return await action(base);
      await pause(50);
    }
    throw new Error(`Fixture control plane timed out\n${stderr}`);
  } finally {
    child.kill();
    await closed;
  }
}
