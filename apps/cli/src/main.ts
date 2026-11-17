#!/usr/bin/env node
/** Starts the Go control plane and the owner's locally authorized Go amadeusd. */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startInstanceControl, stopInstance, type InstanceControl } from './instance-control.ts';
import { prepareConfig, saveConfig, synchronizeProjects, type LocalConfig } from './local-node.ts';
import { checkRuntimeNode, runtimeExecutables } from './runtime.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';
const BIN = path.join(ROOT, '.build', `control-plane${EXE}`);
const AMADEUSD = path.join(ROOT, '.build', `amadeusd${EXE}`);

interface Options {
  addr: string;
  base: string;
  dbPath: string;
  nodeConfig: string;
  workDir: string;
  withNode: boolean;
  engine: string | undefined;
}

function serviceBase(addr: string): string {
  const url = new URL('http://' + addr);
  if (
    !url.port ||
    Number(url.port) <= 0 ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('--addr requires HOST:PORT');
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (url.hostname === '[::]') url.hostname = '[::1]';
  return url.origin;
}

function parseArgs(argv: string[]): Options {
  let addr = '127.0.0.1:7801';
  let dbPath = process.env.AMADEUS_CONTROL_DB || path.join(ROOT, '.amadeus', 'control-plane.db');
  let nodeConfig = '';
  let workDir = process.env.AMADEUS_WORK_DIR || ROOT;
  let withNode = true;
  let engine = process.env.AMADEUS_ENGINE;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--no-node') {
      withNode = false;
      continue;
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${String(arg)} requires a value`);
    switch (arg) {
      case '--addr':
        addr = value;
        break;
      case '--db':
        dbPath = value;
        break;
      case '--node-config':
        nodeConfig = value;
        break;
      case '--work-dir':
        workDir = value;
        break;
      case '--engine':
        engine = value;
        break;
      default:
        throw new Error(`Unknown argument: ${String(arg)}`);
    }
    index += 1;
  }
  if (engine && engine !== 'fake' && engine !== 'dsh') throw new Error('--engine must be fake or dsh');
  const base = serviceBase(addr);
  dbPath = dbPath === ':memory:' ? dbPath : path.resolve(dbPath);
  if (!nodeConfig) {
    const directory = dbPath === ':memory:' ? path.join(ROOT, '.amadeus') : path.dirname(dbPath);
    const name =
      dbPath === ':memory:' || path.basename(dbPath) === 'control-plane.db'
        ? 'amadeusd.json'
        : path.basename(dbPath, path.extname(dbPath)) + '.amadeusd.json';
    nodeConfig = path.join(directory, name);
  }
  return {
    addr,
    base,
    dbPath,
    nodeConfig: path.resolve(nodeConfig),
    workDir: path.resolve(workDir),
    withNode,
    engine,
  };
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

async function main(): Promise<void> {
  if (process.argv[2] === 'down') {
    const base = parseDownArgs(process.argv.slice(3));
    const result = await stopInstance(ROOT, base);
    console.log(
      result === 'stopped' ? `[amadeus] Stopped Amadeus at ${base}.` : `[amadeus] Amadeus is not running at ${base}.`,
    );
    return;
  }
  if (process.argv[2] !== 'up') {
    console.log(
      'Usage: amadeus up [--addr 127.0.0.1:7801] [--db .amadeus/control-plane.db] [--no-node] [--engine fake|dsh] [--node-config FILE] [--work-dir DIR]\n       amadeus down [--addr 127.0.0.1:7801]',
    );
    process.exit(process.argv[2] === undefined || process.argv[2] === '--help' ? 0 : 1);
  }
  const options = parseArgs(process.argv.slice(3));
  for (const binary of options.withNode ? [BIN, AMADEUSD] : [BIN])
    if (!existsSync(binary)) throw new Error(`${binary} is missing. Run pnpm build first.`);
  try {
    const existing = await fetch(options.base + '/health', { signal: AbortSignal.timeout(500) });
    await existing.body?.cancel();
    if (existing.ok) throw new Error('Control plane is already running at ' + options.base);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Control plane is already')) throw error;
  }
  const executables = runtimeExecutables(ROOT, options.withNode ? [BIN, AMADEUSD] : [BIN]);
  const controlBinary = executables[0]!;
  const nodeBinary = options.withNode ? executables[1]! : undefined;
  if (nodeBinary) checkRuntimeNode(nodeBinary);
  const children: ChildProcess[] = [];
  let nodeChild: ChildProcess | undefined;
  let stopping = false;
  let synchronizing = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let instanceControl: InstanceControl | undefined;
  let stopPromise: Promise<void> | undefined;
  const stop = (code: number): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    if (timer) clearInterval(timer);
    stopPromise = (async () => {
      if (options.withNode && existsSync(options.nodeConfig)) {
        try {
          const config = JSON.parse(readFileSync(options.nodeConfig, 'utf8')) as LocalConfig;
          config.stopping = true;
          saveConfig(options.nodeConfig, config);
          if (nodeChild) await waitForExit(nodeChild, 15_000);
        } catch (error) {
          console.error('[amadeus] Could not request amadeusd shutdown: ' + String(error));
        }
      }
      const exited = await Promise.all(
        children.map(async (child) => {
          if (childExited(child)) return true;
          try {
            child.kill();
          } catch (error) {
            console.error(`[amadeus] Could not stop owned process ${child.pid}: ${String(error)}`);
          }
          return waitForExit(child, 5000);
        }),
      );
      if (exited.some((confirmed) => !confirmed)) {
        console.error('[amadeus] Owned processes have not all exited; the instance record is retained.');
        process.exit(1);
      }
      try {
        await instanceControl?.close();
      } catch (error) {
        console.error('[amadeus] Could not confirm instance cleanup: ' + String(error));
        process.exit(1);
      }
      process.exit(code);
    })();
    return stopPromise;
  };
  const start = (binary: string, args: string[], prefix: string) => {
    const child = spawn(binary, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`[${prefix}] ${chunk.toString('utf8')}`));
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[${prefix}] ${chunk.toString('utf8')}`));
    child.on('error', (error) => {
      console.error(`[amadeus] Failed to spawn ${binary}: ${error.message}`);
      void stop(1);
    });
    return child;
  };
  instanceControl = await startInstanceControl(ROOT, options.base, () => stop(0));
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));
  try {
    if (stopping) return;
    let config: LocalConfig | undefined;
    if (options.withNode) config = prepareConfig(options.nodeConfig, options.base, options.workDir, options.engine);
    const control = start(controlBinary, ['-addr', options.addr, '-db', options.dbPath], 'Control Plane');
    control.on('exit', (code) => {
      if (!stopping) {
        console.error('[amadeus] Control plane stopped');
        void stop(code ?? 1);
      }
    });
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (stopping) return;
      try {
        const health = await fetch(options.base + '/health', { signal: AbortSignal.timeout(1000) });
        await health.body?.cancel();
        if (stopping) return;
        if (health.ok) break;
      } catch {
        /* starting */
      }
      if (stopping) return;
      if (Date.now() > deadline) throw new Error('Control plane health timeout');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (config) {
      const enrollment = await fetch(options.base + '/api/nodes/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodeId: config.nodeId, name: config.name, token: config.token, local: true }),
      });
      if (stopping) {
        await enrollment.body?.cancel();
        return;
      }
      if (!enrollment.ok) throw new Error(`Node enrollment failed (${enrollment.status}): ${await enrollment.text()}`);
      await enrollment.body?.cancel();
      if (stopping) return;
      await synchronizeProjects(options.nodeConfig, options.base);
      if (stopping) return;
      const node = start(nodeBinary!, ['-config', options.nodeConfig], 'amadeusd');
      nodeChild = node;
      node.on('exit', (code) => {
        if (!stopping) void stop(code ?? 1);
      });
      timer = setInterval(() => {
        if (synchronizing || stopping) return;
        synchronizing = true;
        void synchronizeProjects(options.nodeConfig, options.base)
          .catch((error: unknown) => {
            if (!stopping) console.error('[amadeus] Local project authorization: ' + String(error));
          })
          .finally(() => {
            synchronizing = false;
          });
      }, 1500);
    }
    console.log(
      `\nAmadeus: ${options.base}\nProject database: ${options.dbPath}\nLocal amadeusd: ${options.withNode ? options.nodeConfig : 'disabled'}\nPress Ctrl+C to stop.\n`,
    );
  } catch (error) {
    console.error('[amadeus] ' + String(error));
    await stop(1);
  }
}

main().catch((error: unknown) => {
  console.error('[amadeus] ' + String(error));
  process.exit(1);
});
