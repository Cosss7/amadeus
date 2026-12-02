import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Exit, Scope } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { AmadeusApi, type ViewChangeEvent } from '../../packages/contract/src/index.ts';
import { FakeDriverController } from '../../packages/drivers/src/index.ts';
import {
  loadServerConfig,
  offlineEnvironment,
  startDaemon,
  type DaemonHandle,
  type ServerConfig,
  type StartDaemonOptions,
} from '../../packages/server/src/index.ts';
import { freePort } from '../../scripts/loopback-port.ts';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const CLI_ENTRY = resolve(REPO_ROOT, 'apps', 'cli', 'src', 'main.ts');

const GIT_ENV_STRIP = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

export function allocateLoopbackPort(): Promise<number> {
  return freePort();
}

export function sanitizedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (GIT_ENV_STRIP.has(key.toUpperCase())) {
      continue;
    }
    env[key] = value;
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

export function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      ['-c', 'core.longpaths=true', '-C', cwd, ...args],
      { env: sanitizedGitEnv(env), windowsHide: true, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim() || stdout.trim() || error.message}`));
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

export async function createGitRepo(
  repoDir: string,
  options?: {
    readonly files?: Readonly<Record<string, string>> | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  },
): Promise<string> {
  const env = options?.env ?? offlineEnvironment();
  await mkdir(repoDir, { recursive: true });
  const files = options?.files ?? { 'README.md': '# Amadeus E2E Test Repository\n' };
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(repoDir, relativePath);
    await mkdir(resolve(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content, 'utf8');
  }
  await runGit(repoDir, ['init'], env);
  await runGit(repoDir, ['config', 'user.name', 'Amadeus E2E'], env);
  await runGit(repoDir, ['config', 'user.email', 'e2e@amadeus.local'], env);
  await runGit(repoDir, ['add', '.'], env);
  await runGit(repoDir, ['commit', '-m', 'Initial commit'], env);
  return repoDir;
}

export async function removeDirSafe(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(() => {});
}

export async function withTempDir<A>(prefix: string, fn: (dir: string) => Promise<A>): Promise<A> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await removeDirSafe(dir);
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function waitFor<A>(
  fn: () => Promise<A | undefined | false> | A | undefined | false,
  options?: {
    readonly label?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly intervalMs?: number | undefined;
  },
): Promise<A> {
  const label = options?.label ?? 'condition';
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const intervalMs = options?.intervalMs ?? 40;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result !== undefined && result !== false) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }

  const suffix =
    lastError !== undefined
      ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
      : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

export interface CliResult {
  readonly code: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunCliOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export function runCli(args: readonly string[], options: RunCliOptions = {}): Promise<CliResult> {
  const timeoutMs = options.timeoutMs ?? 25_000;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? offlineEnvironment(),
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Array<string> = [];
    const stderrChunks: Array<string> = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      reject(
        new Error(
          `CLI command "amadeus ${args.join(' ')}" timed out after ${timeoutMs}ms\nstdout:\n${stdoutChunks.join('')}\nstderr:\n${stderrChunks.join('')}`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: string) => stderrChunks.push(chunk));

    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.end(options.stdin);
    }

    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.once('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        code: code ?? (signal ? 1 : 0),
        signal,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
      });
    });
  });
}

export interface SpawnedCliProcess {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly waitForExit: (timeoutMs?: number) => Promise<CliResult>;
  readonly stop: () => Promise<void>;
}

export function spawnCli(
  args: readonly string[],
  options: Omit<RunCliOptions, 'stdin' | 'timeoutMs'> = {},
): SpawnedCliProcess {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? offlineEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdoutChunks: Array<string> = [];
  const stderrChunks: Array<string> = [];
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => stdoutChunks.push(chunk));
  child.stderr?.on('data', (chunk: string) => stderrChunks.push(chunk));

  let exited = false;
  const exitPromise = new Promise<CliResult>((resolvePromise) => {
    child.once('error', (error) => {
      exited = true;
      stderrChunks.push(error.message);
      resolvePromise({ code: 1, signal: null, stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') });
    });
    child.once('close', (code, signal) => {
      exited = true;
      resolvePromise({
        code: code ?? (signal ? 1 : 0),
        signal,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
      });
    });
  });

  const waitForExit = async (timeoutMs = 15_000): Promise<CliResult> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        exitPromise,
        new Promise<CliResult>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for spawned CLI "amadeus ${args.join(' ')}" to exit`));
          }, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  const stop = async (): Promise<void> => {
    if (exited) {
      return;
    }
    try {
      child.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      await waitForExit(2_000);
      return;
    } catch {
      // Fall through to SIGTERM if stdin EOF did not stop the process cleanly.
    }
    if (exited) {
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore.
    }
    try {
      await waitForExit(5_000);
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
      await exitPromise;
    }
  };

  return {
    child,
    stdout: () => stdoutChunks.join(''),
    stderr: () => stderrChunks.join(''),
    waitForExit,
    stop,
  };
}

const makeRawApiClient = (baseUrl: string) => HttpApiClient.make(AmadeusApi, { baseUrl });

export type AmadeusClient = Effect.Success<ReturnType<typeof makeRawApiClient>>;

export function makeApiClient(baseUrl: string): Promise<AmadeusClient> {
  return Effect.runPromise(makeRawApiClient(baseUrl).pipe(Effect.provide(FetchHttpClient.layer)));
}

export function runApi<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect);
}

export interface SseClientHandle {
  readonly events: ReadonlyArray<ViewChangeEvent>;
  readonly waitForEvent: (
    predicate: (event: ViewChangeEvent) => boolean,
    timeoutMs?: number,
    label?: string,
  ) => Promise<ViewChangeEvent>;
  readonly close: () => Promise<void>;
}

export async function openSseStream(baseUrl: string, connectTimeoutMs = 5_000): Promise<SseClientHandle> {
  const abortController = new AbortController();
  const response = await fetch(`${baseUrl}/api/events`, {
    method: 'GET',
    headers: { accept: 'text/event-stream' },
    signal: abortController.signal,
  });

  if (!response.ok || response.body === null) {
    abortController.abort();
    throw new Error(`Failed to open SSE stream at ${baseUrl}/api/events: HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: Array<ViewChangeEvent> = [];
  const waiters: Array<{
    readonly predicate: (event: ViewChangeEvent) => boolean;
    readonly resolve: (event: ViewChangeEvent) => void;
  }> = [];

  let connected = false;
  let resolveConnected!: () => void;
  let rejectConnected!: (err: Error) => void;
  const connectedPromise = new Promise<void>((res, rej) => {
    resolveConnected = res;
    rejectConnected = rej;
  });

  const processFrame = (rawFrame: string) => {
    const normalized = rawFrame.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    let eventName = '';
    const dataLines: Array<string> = [];
    for (const line of lines) {
      if (line.startsWith(': connected')) {
        if (!connected) {
          connected = true;
          resolveConnected();
        }
        continue;
      }
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }

    if (eventName === 'change' && dataLines.length > 0) {
      const parsed = JSON.parse(dataLines.join('\n')) as ViewChangeEvent;
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i]!;
        if (waiter.predicate(parsed)) {
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    }
  };

  let buffer = '';
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        let sepIndex = buffer.indexOf('\n\n');
        while (sepIndex !== -1) {
          const frame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          processFrame(frame);
          sepIndex = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Expected on abort / close.
    } finally {
      if (!connected) {
        rejectConnected(new Error('SSE stream closed before initial connected comment'));
      }
    }
  })();

  const close = async (): Promise<void> => {
    abortController.abort();
    await reader.cancel().catch(() => {});
    await pump.catch(() => {});
  };

  let connectTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      connectedPromise,
      new Promise<void>((_, reject) => {
        connectTimer = setTimeout(
          () => reject(new Error('Timed out waiting for SSE connected comment')),
          connectTimeoutMs,
        );
        connectTimer.unref();
      }),
    ]);
  } catch (error) {
    await close();
    throw error;
  } finally {
    if (connectTimer !== undefined) {
      clearTimeout(connectTimer);
    }
  }

  const waitForEvent = (
    predicate: (event: ViewChangeEvent) => boolean,
    timeoutMs = 10_000,
    label = 'SSE change event',
  ): Promise<ViewChangeEvent> => {
    const existing = events.find(predicate);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise<ViewChangeEvent>((resolvePromise, rejectPromise) => {
      const entry = {
        predicate,
        resolve: (event: ViewChangeEvent) => {
          clearTimeout(timer);
          resolvePromise(event);
        },
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) {
          waiters.splice(idx, 1);
        }
        rejectPromise(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${label}; received ${events.length} events: ${JSON.stringify(events)}`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      waiters.push(entry);
    });
  };

  return {
    events,
    waitForEvent,
    close,
  };
}

export interface StartedTestDaemon {
  readonly handle: DaemonHandle;
  readonly client: AmadeusClient;
  readonly config: ServerConfig;
  readonly fakeController: FakeDriverController;
  readonly stop: () => Promise<void>;
}

export async function startTestDaemon(options: {
  readonly configFile: string;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fakeController?: FakeDriverController | undefined;
  readonly schedulerConfig?: StartDaemonOptions['schedulerConfig'];
  readonly sseKeepaliveMs?: number | undefined;
}): Promise<StartedTestDaemon> {
  const fakeController = options.fakeController ?? new FakeDriverController();
  const env = options.env ?? offlineEnvironment();
  const scope = await Effect.runPromise(Scope.make());

  try {
    const config = await Effect.runPromise(
      loadServerConfig({
        configFile: options.configFile,
        cwd: options.cwd,
        env,
      }),
    );

    const handle = await Effect.runPromise(
      startDaemon({
        config,
        fakeController,
        schedulerConfig: {
          pollIntervalMs: 25,
          ...options.schedulerConfig,
        },
        sseKeepaliveMs: options.sseKeepaliveMs ?? 20_000,
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    );

    const client = await makeApiClient(handle.baseUrl);
    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) {
        return;
      }
      stopped = true;
      await Effect.runPromise(Scope.close(scope, Exit.void));
    };

    return {
      handle,
      client,
      config,
      fakeController,
      stop,
    };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
    throw error;
  }
}
