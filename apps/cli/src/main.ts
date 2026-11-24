#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchConfiguration } from './config.ts';
import { startInstanceControl, stopInstance } from './instance-control.ts';
import { checkRuntimeNode, runtimeExecutables } from './runtime.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';
const AMADEUSD = path.join(ROOT, '.build', `amadeusd${EXE}`);
const USAGE = `Usage: amadeus up [--config FILE] [--addr IP:PORT] [--db FILE] [--node-db FILE] [--engine fake|dsh] [--work-dir DIR]
       amadeus down [--addr IP:PORT]`;

function serviceBase(addr: string): string {
  const port = addr.match(/:(\d+)$/)?.[1];
  if (!port || Number(port) < 1 || Number(port) > 65535) throw new Error('--addr requires IP:PORT');
  const url = new URL('http://' + addr);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('--addr requires IP:PORT');
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  const host = url.hostname;
  if (!(isIP(host) === 4 && host.startsWith('127.')) && host !== '[::1]' && !/^\[::ffff:7f[0-9a-f]{2}:/.test(host))
    throw new Error('--addr must use a loopback IP address');
  return url.origin;
}

function parseDownArgs(argv: string[]): string {
  if (argv.length === 0) return serviceBase('127.0.0.1:7801');
  if (argv.length === 2 && argv[0] === '--addr' && argv[1]) return serviceBase(argv[1]);
  throw new Error('Usage: amadeus down [--addr 127.0.0.1:7801]');
}

function childExited(child: ChildProcess): boolean {
  return !child.pid || child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childExited(child)) return true;
  return new Promise<boolean>((resolve) => {
    const finish = (exited: boolean) => {
      clearTimeout(timeout);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timeout = setTimeout(() => finish(childExited(child)), timeoutMs);
    child.once('exit', onExit);
  });
}

async function up(args: string[]): Promise<void> {
  if (!existsSync(AMADEUSD)) throw new Error(`${AMADEUSD} is missing. Run pnpm build first.`);
  const binary = runtimeExecutables(ROOT, [AMADEUSD])[0]!;
  const configuration = launchConfiguration(binary, args);
  const { effective, filename } = configuration;
  const base = serviceBase(effective.addr);
  checkRuntimeNode(binary);

  let child: ChildProcess | undefined;
  let stopping: Promise<void> | undefined;
  let reloadTimer: ReturnType<typeof setInterval> | undefined;
  let lastAuthorization = JSON.stringify(effective.execution.roots);
  let lastAuthorizationError = '';
  const instance = await startInstanceControl(ROOT, base, () => stop(0).catch(reportFailure));
  function stop(code: number): Promise<void> {
    stopping ??= (async () => {
      clearInterval(reloadTimer);
      if (child && !childExited(child)) {
        child.stdin?.end(JSON.stringify({ type: 'stop' }) + '\n');
        if (!(await waitForExit(child, 15_000))) {
          child.kill();
          if (!(await waitForExit(child, 5000))) {
            console.error('[amadeus] The owned amadeusd did not exit; its instance record is retained.');
            process.exit(1);
          }
        }
      }
      if (child && (child.signalCode !== null || (child.pid && child.exitCode !== 0))) {
        console.error('[amadeus] amadeusd did not confirm a clean shutdown; its instance record is retained.');
        process.exit(1);
      }
      await instance.close();
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.exitCode = code;
    })();
    return stopping;
  }

  const onSignal = () => void stop(0).catch(reportFailure);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const daemon = spawn(binary, ['-managed'], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  child = daemon;
  daemon.on('error', (error) => {
    console.error(`[amadeus] Failed to start amadeusd: ${error.message}`);
    void stop(1).catch(reportFailure);
  });
  daemon.stdin.on('error', (error) => {
    if (stopping) return;
    console.error(`[amadeus] Private control channel failed: ${error.message}`);
    void stop(1).catch(reportFailure);
  });
  daemon.on('exit', (code) => {
    if (!stopping) void stop(code ?? 1).catch(reportFailure);
  });
  daemon.stdin.write(JSON.stringify({ type: 'start', config: effective }) + '\n');
  reloadTimer = setInterval(() => {
    if (stopping) return;
    try {
      const roots = configuration.reloadRoots();
      if (roots) {
        const nextAuthorization = JSON.stringify(roots);
        if (nextAuthorization !== lastAuthorization) {
          daemon.stdin.write(JSON.stringify({ type: 'authorize', roots }) + '\n');
          lastAuthorization = nextAuthorization;
        }
      }
      lastAuthorizationError = '';
    } catch (error) {
      const message = String(error);
      if (message !== lastAuthorizationError) console.error('[amadeus] Local directory access: ' + message);
      lastAuthorizationError = message;
    }
  }, 1500);

  const deadline = Date.now() + 15_000;
  for (;;) {
    if (stopping) break;
    try {
      const health = await fetch(base + '/health', { signal: AbortSignal.timeout(1000), redirect: 'error' });
      const status = health.ok ? ((await health.json()) as { pid?: number }) : undefined;
      if (!health.ok) await health.body?.cancel();
      if (!stopping && status?.pid !== undefined && status.pid === daemon.pid) {
        console.log(`\nAmadeus: ${base}\nProject database: ${effective.database}\nConfiguration: ${filename}\n`);
        return;
      }
    } catch {
      // The local daemon may still be opening its stores.
    }
    if (stopping) break;
    if (Date.now() > deadline) {
      console.error('[amadeus] amadeusd health timeout.');
      await stop(1);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await stopping;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'down') {
    const base = parseDownArgs(args);
    const result = await stopInstance(ROOT, base);
    console.log(
      result === 'stopped' ? `[amadeus] Stopped Amadeus at ${base}.` : `[amadeus] Amadeus is not running at ${base}.`,
    );
    return;
  }
  if (command === 'up' && args[0] !== '--help') return up(args);
  if (command === undefined || command === '--help' || (command === 'up' && args.length === 1)) {
    console.log(USAGE);
    return;
  }
  throw new Error(USAGE);
}

function reportFailure(error: unknown): void {
  console.error('[amadeus] ' + String(error));
  process.exit(1);
}

void main().catch(reportFailure);
