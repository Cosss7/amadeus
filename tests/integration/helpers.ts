import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRuntimeNode, runtimeExecutables } from '../../apps/cli/src/runtime.ts';
import { openSession, provisionAccount, type FixtureAccount } from '../../scripts/session-fixture.ts';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';
const runtimeBinaries = new Map<string, string>();
const cookies = new Map<string, string>();

function binary(name: string): string {
  let executable = runtimeBinaries.get(name);
  if (!executable) {
    executable = runtimeExecutables(ROOT, [path.join(ROOT, '.build', name + EXE)])[0]!;
    if (name === 'amadeusd') checkRuntimeNode(executable);
    runtimeBinaries.set(name, executable);
  }
  return executable;
}

export interface RunningProcess {
  child: ChildProcess;
  log: () => string;
  failure: () => Error | undefined;
  closed: Promise<void>;
}

export async function sendNodeControl(process: RunningProcess, message: object): Promise<void> {
  const input = process.child.stdin;
  assert.ok(input && !input.destroyed, 'The owned managed node control pipe is closed');
  await new Promise<void>((resolve, reject) => {
    input.write(JSON.stringify(message) + '\n', (error) => (error ? reject(error) : resolve()));
  });
}

export async function stop(process: RunningProcess): Promise<void> {
  if (process.child.exitCode === null && process.child.signalCode === null && !process.failure()) process.child.kill();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      process.closed,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Process ${process.child.pid} did not stop: ${process.log()}`)),
          10000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  label: string | (() => string),
  timeoutMs = 12000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${typeof label === 'function' ? label() : label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function waitForControl(base: string, process: RunningProcess): Promise<void> {
  await waitFor(
    async () => {
      if (process.failure()) throw process.failure();
      if (process.child.exitCode !== null) throw new Error(process.log());
      try {
        const response = await fetch(base + '/health', { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        return response.ok || undefined;
      } catch {
        return undefined;
      }
    },
    () => 'Control plane did not start: ' + process.log(),
  );
}

export async function response(base: string, endpoint: string, body?: unknown, method = 'POST'): Promise<Response> {
  const headers = new Headers();
  const cookie = cookies.get(base);
  if (cookie) headers.set('cookie', cookie);
  if (body !== undefined) headers.set('content-type', 'application/json');
  return fetch(base + endpoint, {
    headers,
    ...(body === undefined ? {} : { method, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(3000),
  });
}

export async function json<T>(base: string, endpoint: string, body?: unknown, method = 'POST'): Promise<T> {
  const result = await response(base, endpoint, body, method);
  assert.ok(result.ok, `${endpoint}: ${result.status} ${await result.clone().text()}`);
  return result.json() as Promise<T>;
}

export function fixtureAccess(t: TestContext) {
  const accounts = new Map<string, FixtureAccount>();
  const bases = new Set<string>();
  t.after(() => {
    for (const base of bases) cookies.delete(base);
  });
  return async (base: string, database: string) => {
    let account = accounts.get(database);
    if (!account) {
      account = provisionAccount(binary('control-plane'), ROOT, database, 'fixture', '验收用户');
      accounts.set(database, account);
    }
    const { cookie, user } = await openSession(base, account);
    cookies.set(base, cookie);
    bases.add(base);
    return user;
  };
}

export function fixture(t: TestContext, label: string) {
  const parent = path.resolve(ROOT, '.build');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, label + '-'));
  const processes: RunningProcess[] = [];
  const signIn = fixtureAccess(t);
  t.after(async () => {
    await Promise.all(processes.map(stop));
    assert.equal(path.dirname(path.resolve(directory)), parent);
    rmSync(directory, { recursive: true, force: true });
  });
  const launch = (
    executable: string,
    args: string[],
    options: { controlPipe?: boolean; env?: NodeJS.ProcessEnv } = {},
  ): RunningProcess => {
    const child = spawn(executable, args, {
      cwd: ROOT,
      env: options.env,
      windowsHide: true,
      stdio: [options.controlPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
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
    child.stdin?.on('error', (error) => {
      log += `Managed node control pipe: ${error.message}\n`;
    });
    const process = {
      child,
      log: () => log,
      failure: () => failure,
      closed: new Promise<void>((resolve) => child.once('close', () => resolve())),
    };
    processes.push(process);
    return process;
  };
  const startAnonymousControl = async (port: number, filename = path.join(directory, 'control.db')) => {
    const base = `http://127.0.0.1:${port}`;
    const process = launch(binary('control-plane'), ['-resolved', '-addr', `127.0.0.1:${port}`, '-db', filename]);
    await waitForControl(base, process);
    return { ...process, base };
  };
  return {
    directory,
    launch,
    binary,
    signIn,
    startAnonymousControl,
    async startControl(port: number, filename = path.join(directory, 'control.db')) {
      const control = await startAnonymousControl(port, filename);
      const user = await signIn(control.base, filename);
      return { ...control, user };
    },
  };
}
