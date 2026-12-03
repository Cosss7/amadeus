#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL('./main.ts', import.meta.url));

const STARTUP_TIMEOUT_MS = 30_000;
const CHILD_SHUTDOWN_GRACE_MS = 12_000;

function printHelp(): void {
  console.log(
    [
      'Usage: amadeus <command> [options]',
      '',
      'Commands:',
      '  up [--config FILE]                      Start local Amadeus daemon in background',
      '  down [--addr IP:PORT] [--config FILE]   Stop owned local Amadeus daemon',
      '  serve [--config FILE] [--managed]       Run Amadeus daemon in current process',
      '  demo                                    Run isolated offline collaboration demo',
      '  post [--request-id ID] [BODY...]        Publish a Worker post during an active run',
      '  read-thread [--thread-id ID] [--after-sequence N]',
      '                                          Read a project Thread snapshot during an active run',
      '  --help                                  Show this help message',
    ].join('\n'),
  );
}

function parseOptionalFlag(
  args: readonly string[],
  allowedFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string> = new Set(),
): { readonly values: Map<string, string>; readonly booleans: Set<string> } {
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (booleanFlags.has(arg)) {
      booleans.add(arg);
      continue;
    }
    const eqIndex = arg.indexOf('=');
    if (eqIndex !== -1) {
      const flag = arg.slice(0, eqIndex);
      const val = arg.slice(eqIndex + 1);
      if (!allowedFlags.has(flag)) {
        throw new Error(`Unknown option: ${flag}`);
      }
      if (val.trim().length === 0) {
        throw new Error(`Option ${flag} requires a value`);
      }
      values.set(flag, val);
      continue;
    }
    if (allowedFlags.has(arg)) {
      const next = args[i + 1];
      if (!next || next.trim().length === 0) {
        throw new Error(`Option ${arg} requires a value`);
      }
      values.set(arg, next);
      i += 1;
      continue;
    }
    throw new Error(`Unexpected argument: ${arg}`);
  }

  return { values, booleans };
}

interface NotifyPayload {
  readonly ok: boolean;
  readonly serviceOrigin?: string | undefined;
  readonly pid?: number | undefined;
  readonly launcherPid?: number | undefined;
  readonly error?: string | undefined;
}

function verifyToken(authHeader: string | undefined, expected: string): boolean {
  if (!authHeader) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) {
    return false;
  }
  const a = Buffer.from(match[1] ?? '', 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function sendNotify(url: string, token: string, payload: NotifyPayload): Promise<void> {
  try {
    await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Best-effort notification back to `amadeus up` caller.
  }
}

async function runUpCommand(args: readonly string[]): Promise<number> {
  let configFile: string | undefined;
  try {
    const parsed = parseOptionalFlag(args, new Set(['--config']));
    const rawConfig = parsed.values.get('--config');
    if (rawConfig !== undefined) {
      configFile = resolve(process.cwd(), rawConfig);
    }
  } catch (error) {
    console.error(`[amadeus up] ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  // Validate config early for instant feedback on bad YAML / missing explicit --config.
  const [{ loadServerConfig }, { Effect }] = await Promise.all([import('@amadeus/server'), import('effect')]);
  const precheck = await Effect.runPromise(
    loadServerConfig({ configFile, cwd: process.cwd(), env: process.env }).pipe(Effect.result),
  );
  if (precheck._tag === 'Failure') {
    console.error(`[amadeus up] ${precheck.failure.message}`);
    return 1;
  }
  if (precheck.success.port === 0) {
    console.error(
      `[amadeus up] Configured address "${precheck.success.addr}" uses ephemeral port 0, which is not supported by managed up/down; specify an explicit port (1..65535)`,
    );
    return 1;
  }

  const notifyToken = randomBytes(24).toString('hex');
  let resolveNotify!: (payload: NotifyPayload) => void;
  const notifyPromise = new Promise<NotifyPayload>((r) => {
    resolveNotify = r;
  });
  let notified = false;

  const notifyServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || !verifyToken(req.headers.authorization, notifyToken)) {
      res.statusCode = 401;
      res.end();
      return;
    }
    const chunks: Array<Buffer> = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as NotifyPayload;
        if (!notified) {
          notified = true;
          resolveNotify(payload);
        }
        res.statusCode = 200;
        res.end('ok');
      } catch {
        res.statusCode = 400;
        res.end();
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    notifyServer.once('error', rejectListen);
    notifyServer.listen(0, '127.0.0.1', () => {
      notifyServer.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = notifyServer.address();
  if (addr === null || typeof addr === 'string') {
    notifyServer.close();
    console.error('[amadeus up] Failed to create local launcher handshake socket');
    return 1;
  }
  const notifyUrl = `http://127.0.0.1:${addr.port}/notify`;

  const launchArgs = [
    CLI_ENTRY,
    '__launch',
    '--repo-root',
    REPO_ROOT,
    '--notify-url',
    notifyUrl,
    '--notify-token',
    notifyToken,
    ...(configFile !== undefined ? ['--config', configFile] : []),
  ];

  const launcher = spawn(process.execPath, launchArgs, {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });

  const earlyExitPromise = new Promise<NotifyPayload>((r) => {
    launcher.once('error', (error) => {
      r({ ok: false, error: `Failed to spawn launcher: ${error.message}` });
    });
    launcher.once('exit', (code, signal) => {
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? 1}`;
      r({ ok: false, error: `Launcher exited before reporting readiness (${reason})` });
    });
  });

  launcher.unref();

  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<NotifyPayload>((r) => {
    timer = setTimeout(() => {
      r({ ok: false, error: `Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for Amadeus daemon to start` });
    }, STARTUP_TIMEOUT_MS);
  });

  try {
    const result = await Promise.race([notifyPromise, earlyExitPromise, timeoutPromise]);
    if (!result.ok) {
      console.error(`[amadeus up] ${result.error ?? 'Unknown startup failure'}`);
      return 1;
    }
    console.log(`Amadeus is running at ${result.serviceOrigin} (pid ${result.pid})`);
    return 0;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    notifyServer.close();
    notifyServer.closeIdleConnections?.();
  }
}

async function readFirstLine(stream: NodeJS.ReadableStream, abortPromise: Promise<Error>): Promise<string> {
  return new Promise((resolveLine, rejectLine) => {
    let buffer = '';
    let settled = false;

    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectLine(error);
    };

    const onData = (chunk: string | Buffer) => {
      if (settled) {
        return;
      }
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        settled = true;
        cleanup();
        resolveLine(buffer.slice(0, nl).trim());
      }
    };

    const onEnd = () => fail(new Error('Managed daemon closed stdout before reporting listen address'));
    const onError = (error: Error) => fail(error);

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);

    void abortPromise.then(fail);
  });
}

async function runInternalLauncher(args: readonly string[]): Promise<number> {
  const [{ formatLoopbackOrigin, parseLoopbackAddr }, { Effect }, { probeServiceHealth, startInstanceControl }] =
    await Promise.all([import('@amadeus/server'), import('effect'), import('./instance-control.ts')]);
  const parsed = parseOptionalFlag(args, new Set(['--repo-root', '--notify-url', '--notify-token', '--config']));
  const repoRoot = parsed.values.get('--repo-root') ?? REPO_ROOT;
  const notifyUrl = parsed.values.get('--notify-url');
  const notifyToken = parsed.values.get('--notify-token');
  const configFile = parsed.values.get('--config');

  const notify = async (payload: NotifyPayload): Promise<void> => {
    if (notifyUrl && notifyToken) {
      await sendNotify(notifyUrl, notifyToken, payload);
    }
  };

  const serveArgs = [CLI_ENTRY, 'serve', '--managed', ...(configFile !== undefined ? ['--config', configFile] : [])];

  const child = spawn(process.execPath, serveArgs, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stderrChunks: Array<string> = [];
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrChunks.length < 64) {
      stderrChunks.push(chunk);
    }
  });

  let childExited = false;
  let childExitSettled = false;
  let resolveChildExit!: (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void;
  const childExitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
    (r) => {
      resolveChildExit = r;
    },
  );
  const settleChildExit = (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => {
    childExited = true;
    if (!childExitSettled) {
      childExitSettled = true;
      resolveChildExit(info);
    }
  };
  child.once('error', (error) => {
    stderrChunks.push(error.message);
    settleChildExit({ code: 1, signal: null });
  });
  // Listen to 'close' (not 'exit') so child stderr/stdout pipes have fully flushed before diagnostics are read.
  child.once('close', (code, signal) => {
    settleChildExit({ code, signal });
  });

  const getStderrSummary = (): string => stderrChunks.join('').trim();

  const waitExitWithTimeout = async (timeoutMs: number): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        childExitPromise.then(() => true),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  let stopChildPromise: Promise<void> | undefined;
  const stopChildGracefully = (): Promise<void> => {
    if (stopChildPromise !== undefined) {
      return stopChildPromise;
    }
    stopChildPromise = (async () => {
      if (childExited) {
        return;
      }
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }

      const exitedInTime = await waitExitWithTimeout(CHILD_SHUTDOWN_GRACE_MS);

      if (!exitedInTime && !childExited) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore if already exited.
        }
        const exitedAfterTerm = await waitExitWithTimeout(3_000);
        if (!exitedAfterTerm && !childExited) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
          await childExitPromise;
        }
      }
    })();
    return stopChildPromise;
  };

  let controlHandle: Awaited<ReturnType<typeof startInstanceControl>> | undefined;
  let stopping = false;

  try {
    if (child.pid === undefined) {
      throw new Error('Failed to spawn managed Amadeus server process');
    }

    // 1. Read configured addr printed by managed serve BEFORE it opens DB / binds HTTP.
    const abortRead = childExitPromise.then(({ code, signal }) => {
      const detail = getStderrSummary();
      const status = signal ? `signal ${signal}` : `exit code ${code ?? 1}`;
      return new Error(
        detail ? `Managed server exited early (${status}): ${detail}` : `Managed server exited early (${status})`,
      );
    });

    const reportedAddr = await readFirstLine(child.stdout!, abortRead);
    const parsedAddr = await Effect.runPromise(parseLoopbackAddr(reportedAddr));
    if (parsedAddr.port === 0) {
      throw new Error(
        `Configured address "${reportedAddr}" uses ephemeral port 0, which is not supported by managed launcher; specify an explicit port (1..65535)`,
      );
    }
    const serviceOrigin = formatLoopbackOrigin(parsedAddr.host, parsedAddr.port);

    // 2. Register instance ownership BEFORE acknowledging stdin (so unowned/duplicate
    //    instances fail cleanly without child ever touching DB).
    controlHandle = await startInstanceControl({
      repoRoot,
      serviceOrigin,
      servicePid: child.pid,
      onStop: async () => {
        stopping = true;
        await stopChildGracefully();
      },
    });

    // 3. Send '\n' acknowledgement to managed server's stdin so it initializes DB + HTTP.
    if (stopping) {
      throw new Error('Amadeus startup was cancelled by stop request');
    }
    await new Promise<void>((resolveWrite, rejectWrite) => {
      child.stdin!.write('\n', (err) => {
        if (err) {
          rejectWrite(err);
        } else {
          resolveWrite();
        }
      });
    });

    // 4. Wait until /health responds with ok: true AND pid === child.pid!
    const readyDeadline = Date.now() + 20_000;
    let healthy = false;
    while (Date.now() < readyDeadline) {
      if (stopping) {
        throw new Error('Amadeus startup was cancelled by stop request');
      }
      if (childExited) {
        const detail = getStderrSummary();
        throw new Error(
          detail ? `Amadeus daemon exited during startup: ${detail}` : 'Amadeus daemon exited during startup',
        );
      }
      const health = await probeServiceHealth(serviceOrigin, 1_000);
      if (health !== undefined && health.ok && health.pid === child.pid) {
        healthy = true;
        break;
      }
      await new Promise<void>((r) => setTimeout(r, 50));
    }

    if (!healthy) {
      throw new Error(`Timed out waiting for owned Amadeus /health at ${serviceOrigin} (expected pid ${child.pid})`);
    }

    // Drain any further stdout output so child never blocks on pipe buffer.
    child.stdout?.resume();

    // 5. Notify `amadeus up` that startup succeeded!
    await notify({
      ok: true,
      serviceOrigin,
      pid: child.pid,
      launcherPid: process.pid,
    });

    // 6. Wait until stopped by `amadeus down`, OS signal, or unexpected child exit.
    const onSignal = () => {
      if (!stopping) {
        stopping = true;
        void stopChildGracefully();
      }
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const exitInfo = await childExitPromise;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);

    if (controlHandle !== undefined) {
      await controlHandle.cleanup();
    }

    return stopping || exitInfo.code === 0 ? 0 : 1;
  } catch (error) {
    stopping = true;
    await stopChildGracefully();
    if (controlHandle !== undefined) {
      await controlHandle.cleanup();
    }
    const message = error instanceof Error ? error.message : String(error);
    await notify({ ok: false, error: message });
    return 1;
  }
}

async function runDownCommand(args: readonly string[]): Promise<number> {
  let addrArg: string | undefined;
  let configFile: string | undefined;

  try {
    const parsed = parseOptionalFlag(args, new Set(['--addr', '--config']));
    addrArg = parsed.values.get('--addr');
    const rawConfig = parsed.values.get('--config');
    if (rawConfig !== undefined) {
      configFile = resolve(process.cwd(), rawConfig);
    }
  } catch (error) {
    console.error(`[amadeus down] ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const [
    { formatLoopbackOrigin, loadServerConfig, parseLoopbackAddr },
    { Effect },
    { InstanceControlError, stopInstance },
  ] = await Promise.all([import('@amadeus/server'), import('effect'), import('./instance-control.ts')]);

  let serviceOrigin: string;
  if (addrArg !== undefined) {
    const parsedAddr = await Effect.runPromise(parseLoopbackAddr(addrArg).pipe(Effect.result));
    if (parsedAddr._tag === 'Failure') {
      console.error(`[amadeus down] ${parsedAddr.failure.message}`);
      return 1;
    }
    if (parsedAddr.success.port === 0) {
      console.error(`[amadeus down] Address "${addrArg}" uses port 0; specify the concrete port (1..65535) to stop`);
      return 1;
    }
    serviceOrigin = formatLoopbackOrigin(parsedAddr.success.host, parsedAddr.success.port);
  } else {
    const cfg = await Effect.runPromise(
      loadServerConfig({ configFile, cwd: process.cwd(), env: process.env }).pipe(Effect.result),
    );
    if (cfg._tag === 'Failure') {
      console.error(`[amadeus down] ${cfg.failure.message}`);
      return 1;
    }
    if (cfg.success.port === 0) {
      console.error(
        `[amadeus down] Configured address "${cfg.success.addr}" uses port 0; pass --addr IP:PORT explicitly`,
      );
      return 1;
    }
    serviceOrigin = formatLoopbackOrigin(cfg.success.host, cfg.success.port);
  }

  try {
    const result = await stopInstance({
      repoRoot: REPO_ROOT,
      serviceOrigin,
    });
    if (result.status === 'stopped') {
      console.log(`Stopped Amadeus at ${result.serviceOrigin}`);
    } else {
      console.log(`Amadeus at ${result.serviceOrigin} is already stopped`);
    }
    return 0;
  } catch (error) {
    if (error instanceof InstanceControlError) {
      console.error(`[amadeus down] ${error.message}`);
      return 1;
    }
    console.error(`[amadeus down] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function runServeCommand(args: readonly string[]): Promise<number> {
  let configFile: string | undefined;
  let managed = false;

  try {
    const parsed = parseOptionalFlag(args, new Set(['--config']), new Set(['--managed']));
    const rawConfig = parsed.values.get('--config');
    if (rawConfig !== undefined) {
      configFile = resolve(process.cwd(), rawConfig);
    }
    managed = parsed.booleans.has('--managed');
  } catch (error) {
    console.error(`[amadeus serve] ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const [{ runManagedDaemon }, { Effect }] = await Promise.all([import('@amadeus/server'), import('effect')]);

  const result = await Effect.runPromise(
    runManagedDaemon({
      configFile,
      cwd: process.cwd(),
      env: process.env,
      managed,
      onReady: (handle) => {
        if (!managed) {
          console.log(`Amadeus listening at ${handle.baseUrl} (pid ${handle.pid})`);
        }
      },
    }).pipe(Effect.result),
  );

  if (result._tag === 'Failure') {
    console.error(`[amadeus serve] ${result.failure.message}`);
    return 1;
  }
  return 0;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return 0;
  }

  switch (command) {
    case 'up':
      return runUpCommand(rest);
    case 'down':
      return runDownCommand(rest);
    case 'serve':
      return runServeCommand(rest);
    case 'demo':
      try {
        const { runDemo } = await import('./demo.ts');
        return await runDemo();
      } catch (error) {
        console.error(`[amadeus demo] ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    case 'post': {
      const { runPostTool } = await import('./post-tool.ts');
      return runPostTool(rest);
    }
    case 'read-thread': {
      const { runReadThreadTool } = await import('./post-tool.ts');
      return runReadThreadTool(rest);
    }
    case '__launch':
      return runInternalLauncher(rest);
    default:
      console.error(`[amadeus] Unknown command "${command}". Run "amadeus --help" for usage.`);
      return 2;
  }
}

function isDirectEntrypoint(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) {
    return false;
  }
  try {
    const resolvedArg = realpathSync(arg1);
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') {
      return resolvedArg.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return resolvedArg === resolvedSelf;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`[amadeus] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}
