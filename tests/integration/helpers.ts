import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runtimeExecutables } from '../../apps/cli/src/runtime.ts';
import { offlineEnvironment } from '../../scripts/offline-environment.ts';
import { gitExecutable } from './git.ts';

export { freePort } from '../../scripts/loopback-port.ts';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';
const runtimeBinaries = new Map<string, string>();

function binary(name: string): string {
  let executable = runtimeBinaries.get(name);
  if (!executable) {
    executable = runtimeExecutables(ROOT, [path.join(ROOT, '.build', name + EXE)])[0]!;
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

async function acknowledgeManagedStartup(process: RunningProcess): Promise<void> {
  const input = process.child.stdin;
  assert.ok(input && !input.destroyed && !input.writableEnded, 'The managed service input pipe is closed');
  await new Promise<void>((resolve, reject) => {
    input.write('\n', (error) => (error ? reject(error) : resolve()));
  });
}

export function closeManagedInput(process: RunningProcess): void {
  const input = process.child.stdin;
  assert.ok(input, 'The managed service requires an input pipe');
  if (!input.destroyed && !input.writableEnded) input.end();
}

export async function stop(process: RunningProcess): Promise<void> {
  if (process.child.exitCode === null && process.child.signalCode === null && !process.failure()) {
    if (process.child.stdin) closeManagedInput(process);
    else process.child.kill();
  }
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

export async function waitForApp(base: string, process: RunningProcess): Promise<void> {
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
    () => 'Amadeus did not start: ' + process.log(),
  );
}

export async function response(base: string, endpoint: string, body?: unknown, method = 'POST'): Promise<Response> {
  const headers = new Headers();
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

export interface RouterExecutionConfig {
  engineId: string;
  model?: string;
  options?: Record<string, unknown>;
}

export interface RouterAgent {
  id: string;
  name: string;
  config?: RouterExecutionConfig;
}

export async function configureRouterAgent(base: string, config?: RouterExecutionConfig): Promise<RouterAgent> {
  if (config === undefined) {
    const { routerAgent } = await json<{ routerAgent: RouterAgent }>(base, '/api/state');
    if (routerAgent.config) return routerAgent;
    config = { engineId: 'fake' };
  }
  return json<RouterAgent>(base, '/api/router-agent', config, 'PUT');
}

export function dshRegistrationFixture(directory: string) {
  const home = path.join(directory, 'dsh-home');
  const entry = path.join(directory, 'dsh-registration.mjs');
  mkdirSync(home, { recursive: true });
  writeFileSync(entry, "throw new Error('This fixture registers dsh without running any work.');\n");
  return { command: [process.execPath, entry] as [string, string], home };
}

export function fixture(t: TestContext, label: string) {
  const parent = path.resolve(ROOT, '.build');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, label + '-'));
  const processes: RunningProcess[] = [];
  t.after(async () => {
    await Promise.all(processes.map(stop));
    assert.equal(path.dirname(path.resolve(directory)), parent);
    rmSync(directory, { recursive: true, force: true });
  });
  const launch = (
    executable: string,
    args: string[],
    options: { controlPipe?: boolean; env?: NodeJS.ProcessEnv | undefined; cwd?: string } = {},
  ): RunningProcess => {
    const child = spawn(executable, args, {
      cwd: options.cwd ?? ROOT,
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
      log += `Managed service control pipe: ${error.message}\n`;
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
  const startApp = async (
    port: number,
    filename = path.join(directory, 'projects.db'),
    options: {
      maxConcurrent?: number;
      roots?: string[];
      env?: NodeJS.ProcessEnv | undefined;
      engines?: Record<string, object>;
    } = {},
  ) => {
    const addr = `127.0.0.1:${port}`;
    const base = `http://${addr}`;
    const settings = {
      addr,
      database: filename,
      execution: {
        maxConcurrent: options.maxConcurrent ?? 1,
        roots: options.roots ?? [directory],
        gitBin: gitExecutable(),
      },
      engines: options.engines,
    };
    const configFile = path.join(directory, `amadeusd-${processes.length}.yaml`);
    writeFileSync(configFile, JSON.stringify(settings) + '\n', { mode: 0o600 });
    const process = launch(binary('amadeusd'), ['-managed', '--config', configFile], {
      controlPipe: true,
      env: options.env ?? offlineEnvironment(),
    });
    await acknowledgeManagedStartup(process);
    await waitForApp(base, process);
    return { ...process, base };
  };
  return { directory, launch, binary, startApp };
}
