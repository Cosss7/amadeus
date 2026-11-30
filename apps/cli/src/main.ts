#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startInstanceControl, stopInstance, type InstanceControl } from './instance-control.ts';
import { runtimeExecutables } from './runtime.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';
const AMADEUSD = path.join(ROOT, '.build', `amadeusd${EXE}`);
const USAGE = `Usage: amadeus up [--config FILE]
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
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--config' || !args[1] || args[1].startsWith('--'))) {
    throw new Error(USAGE);
  }
  if (!existsSync(AMADEUSD)) throw new Error(`${AMADEUSD} is missing. Run pnpm build first.`);
  const binary = runtimeExecutables(ROOT, [AMADEUSD])[0]!;
  const daemon = spawn(binary, ['-managed', ...args], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const startup = new AbortController();
  let instance: Promise<InstanceControl> | undefined;
  let acknowledged = false;
  let ready = false;
  let stopping: Promise<void> | undefined;
  function stop(code: number): Promise<void> {
    stopping ??= (async () => {
      startup.abort();
      if (!childExited(daemon)) {
        daemon.stdin.end();
        if (!(await waitForExit(daemon, 15_000))) {
          daemon.kill();
          if (!(await waitForExit(daemon, 5000))) {
            console.error('[amadeus] The owned amadeusd did not exit; its instance record is retained.');
            process.exit(1);
          }
        }
      }
      if (acknowledged && (daemon.signalCode !== null || daemon.exitCode !== 0)) {
        console.error('[amadeus] amadeusd did not confirm a clean shutdown; its instance record is retained.');
        process.exit(1);
      }
      const control = await instance?.catch(() => undefined);
      await control?.close();
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.exitCode = code;
    })();
    return stopping;
  }

  const onSignal = () => void stop(0).catch(reportFailure);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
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
    if (!stopping) void stop(ready ? (code ?? 1) : 1).catch(reportFailure);
  });
  try {
    const output = createInterface({ input: daemon.stdout, crlfDelay: Infinity });
    let address: string;
    try {
      [address] = await once(output, 'line', {
        signal: AbortSignal.any([startup.signal, AbortSignal.timeout(5000)]),
      });
    } finally {
      output.close();
    }
    if (stopping) return stopping;
    const base = serviceBase(address);
    instance = startInstanceControl(ROOT, base, () => stop(0));
    await instance;
    if (stopping) return stopping;
    // Release the daemon only after its stop channel has been registered.
    acknowledged = true;
    daemon.stdin.write('\n');

    const deadline = Date.now() + 15_000;
    while (!stopping && Date.now() < deadline) {
      try {
        const health = await fetch(base + '/health', {
          signal: AbortSignal.any([startup.signal, AbortSignal.timeout(1000)]),
          redirect: 'error',
        });
        const status = health.ok ? ((await health.json()) as { pid?: number }) : undefined;
        if (!health.ok) await health.body?.cancel();
        if (!stopping && status?.pid !== undefined && status.pid === daemon.pid) {
          ready = true;
          console.log(`\nAmadeus: ${base}\n`);
          return;
        }
      } catch {
        // The local daemon may still be opening its stores.
      }
      if (!stopping) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (stopping) return stopping;
    throw new Error('amadeusd health timeout.');
  } catch (error) {
    if (stopping) return stopping;
    console.error('[amadeus] ' + String(error));
    await stop(1);
  }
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
