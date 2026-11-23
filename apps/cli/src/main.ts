#!/usr/bin/env node
/** Starts the Go control plane and the owner's locally authorized Go amadeusd. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploymentConfiguration } from './config.ts';
import { startInstanceControl, stopInstance, type InstanceControl } from './instance-control.ts';
import { loadNodeIdentity, synchronizeProjects } from './local-node.ts';
import { checkRuntimeNode, runtimeExecutables } from './runtime.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';
const BIN = path.join(ROOT, '.build', `control-plane${EXE}`);
const AMADEUSD = path.join(ROOT, '.build', `amadeusd${EXE}`);
const ACCOUNT_USAGE = 'Usage: amadeus account create --login LOGIN --display-name NAME [--config FILE] [--db FILE]';
const PROJECT_MEMBER_USAGE =
  'Usage: amadeus project member add|remove --project-id ID --login LOGIN [--config FILE] [--db FILE]';

function serviceBase(addr: string): string {
  const port = addr.match(/:(\d+)$/)?.[1];
  if (!port || Number(port) < 1 || Number(port) > 65535) throw new Error('--addr requires HOST:PORT');
  if (addr.startsWith(':')) addr = '127.0.0.1' + addr;
  const url = new URL('http://' + addr);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('--addr requires HOST:PORT');
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (url.hostname === '[::]') url.hostname = '[::1]';
  return url.origin;
}

function parseDownArgs(argv: string[]): string {
  if (argv.length === 0) return serviceBase('127.0.0.1:7801');
  if (argv.length === 2 && argv[0] === '--addr' && argv[1]) return serviceBase(argv[1]);
  throw new Error('Usage: amadeus down [--addr 127.0.0.1:7801]');
}

function createAccount(argv: string[]): void {
  const [action, ...options] = argv;
  if (action === '--help' || (action === 'create' && options.length === 1 && options[0] === '--help')) {
    console.log(ACCOUNT_USAGE);
    return;
  }
  if (action !== 'create') throw new Error(ACCOUNT_USAGE);
  runLocalAdmin(['-create-account', ...adminArgs(options, ['--login', '--display-name'], ACCOUNT_USAGE)]);
}

function manageProjectMember(argv: string[]): void {
  const [subject, action, ...options] = argv;
  if (
    subject === '--help' ||
    (subject === 'member' && (action === '--help' || (options.length === 1 && options[0] === '--help')))
  ) {
    console.log(PROJECT_MEMBER_USAGE);
    return;
  }
  if (subject !== 'member' || (action !== 'add' && action !== 'remove')) throw new Error(PROJECT_MEMBER_USAGE);
  runLocalAdmin([
    `-project-member=${action}`,
    ...adminArgs(options, ['--project-id', '--login'], PROJECT_MEMBER_USAGE),
  ]);
}

function adminArgs(options: string[], required: string[], usage: string): string[] {
  const allowed = [...required, '--config', '--db'];
  const fields = new Map<string, string>();
  for (let index = 0; index < options.length; index += 2) {
    const option = options[index]!;
    const value = options[index + 1];
    if (!allowed.includes(option) || fields.has(option) || value === undefined) {
      throw new Error(usage);
    }
    fields.set(option, value);
  }
  if (!required.every((option) => fields.has(option))) throw new Error(usage);
  return [...fields].map(([option, value]) => `${option}=${value}`);
}

function runLocalAdmin(args: string[]): void {
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing. Run pnpm build first.`);
  const binary = runtimeExecutables(ROOT, [BIN])[0]!;
  const result = spawnSync(binary, args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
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
  if (process.argv[2] === 'account') {
    createAccount(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'project') {
    manageProjectMember(process.argv.slice(3));
    return;
  }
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
      'Usage: amadeus up [--config FILE] [--addr HOST:PORT] [--db FILE] [--node-db FILE] [--no-node] [--engine fake|dsh] [--work-dir DIR]\n       amadeus down [--addr HOST:PORT]\n       amadeus account create --login LOGIN --display-name NAME [--config FILE] [--db FILE]\n       amadeus project member add|remove --project-id ID --login LOGIN [--config FILE] [--db FILE]',
    );
    process.exit(process.argv[2] === undefined || process.argv[2] === '--help' ? 0 : 1);
  }
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing. Run pnpm build first.`);
  const controlBinary = runtimeExecutables(ROOT, [BIN])[0]!;
  const deployment = deploymentConfiguration(controlBinary, process.argv.slice(3));
  const effective = deployment.read();
  const { addr, database } = effective.controlPlane;
  const base = serviceBase(addr);
  let nodeBinary: string | undefined;
  if (effective.launcher.withNode) {
    if (!existsSync(AMADEUSD)) throw new Error(`${AMADEUSD} is missing. Run pnpm build first.`);
    nodeBinary = runtimeExecutables(ROOT, [AMADEUSD])[0]!;
    checkRuntimeNode(nodeBinary);
  }
  try {
    const existing = await fetch(base + '/health', { signal: AbortSignal.timeout(500) });
    await existing.body?.cancel();
    if (existing.ok) throw new Error('Control plane is already running at ' + base);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Control plane is already')) throw error;
  }
  const children: ChildProcess[] = [];
  let nodeChild: ChildProcess | undefined;
  const authorization = new AbortController();
  let stopping = false;
  let synchronizing = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let instanceControl: InstanceControl | undefined;
  let stopPromise: Promise<void> | undefined;
  const stop = (code: number): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    authorization.abort();
    if (timer) clearInterval(timer);
    stopPromise = (async () => {
      if (nodeChild && !childExited(nodeChild)) {
        nodeChild.stdin?.end(JSON.stringify({ type: 'stop' }) + '\n');
        await waitForExit(nodeChild, 15_000);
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
  const start = (binary: string, args: string[], prefix: string, withInput = false) => {
    const child = spawn(binary, args, {
      cwd: ROOT,
      windowsHide: true,
      stdio: [withInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdin?.on('error', (error) => {
      if (stopping) return;
      console.error(`[${prefix}] Private control channel failed: ${error.message}`);
      void stop(1);
    });
    child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`[${prefix}] ${chunk.toString('utf8')}`));
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[${prefix}] ${chunk.toString('utf8')}`));
    child.on('error', (error) => {
      console.error(`[amadeus] Failed to spawn ${binary}: ${error.message}`);
      void stop(1);
    });
    return child;
  };
  instanceControl = await startInstanceControl(ROOT, base, () => stop(0));
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));
  try {
    if (stopping) return;
    const nodeConfig = nodeBinary
      ? {
          ...effective.node,
          ...loadNodeIdentity(effective.node.database),
          url: base.replace(/^http/, 'ws') + '/ws/amadeusd',
          projects: effective.node.autoProjects ? [] : effective.node.projects,
        }
      : undefined;
    const control = start(controlBinary, ['-resolved', '-addr', addr, '-db', database], 'Control Plane');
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
        const health = await fetch(base + '/health', { signal: AbortSignal.timeout(1000) });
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
    if (nodeConfig && nodeBinary) {
      const enrollment = await fetch(base + '/api/nodes/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nodeId: nodeConfig.nodeId,
          name: nodeConfig.name,
          token: nodeConfig.token,
          local: true,
        }),
        signal: AbortSignal.any([authorization.signal, AbortSignal.timeout(5000)]),
      });
      if (stopping) {
        await enrollment.body?.cancel();
        return;
      }
      if (!enrollment.ok) throw new Error(`Node enrollment failed (${enrollment.status}): ${await enrollment.text()}`);
      await enrollment.body?.cancel();
      if (stopping) return;
      const node = start(nodeBinary, ['-managed'], 'amadeusd', true);
      nodeChild = node;
      node.stdin!.write(JSON.stringify({ type: 'start', node: nodeConfig }) + '\n');
      node.on('exit', (code) => {
        if (!stopping) void stop(code ?? 1);
      });
      let lastAuthorization = JSON.stringify({
        type: 'authorize',
        roots: nodeConfig.roots,
        projects: nodeConfig.projects,
      });
      let lastAuthorizationError = '';
      const synchronize = async () => {
        if (synchronizing || stopping) return;
        synchronizing = true;
        try {
          const grants = await synchronizeProjects(
            base,
            nodeConfig.nodeId,
            nodeConfig.token,
            deployment.readAuthorization,
            authorization.signal,
          );
          if (stopping) return;
          const message = JSON.stringify({ type: 'authorize', ...grants });
          if (message !== lastAuthorization) {
            node.stdin!.write(message + '\n');
            lastAuthorization = message;
          }
          lastAuthorizationError = '';
        } catch (error) {
          const message = String(error);
          if (!stopping && message !== lastAuthorizationError)
            console.error('[amadeus] Local project authorization: ' + message);
          lastAuthorizationError = message;
        } finally {
          synchronizing = false;
        }
      };
      timer = setInterval(() => void synchronize(), 1500);
      void synchronize();
    }
    console.log(
      `\nAmadeus: ${base}\nProject database: ${database}\nLocal amadeusd: ${nodeConfig ? nodeConfig.database : 'disabled'}\nConfiguration: ${deployment.filename}\nPress Ctrl+C to stop.\n`,
    );
  } catch (error) {
    if (!stopping) console.error('[amadeus] ' + String(error));
    await stop(1);
  }
}

main().catch((error: unknown) => {
  console.error('[amadeus] ' + String(error));
  process.exit(1);
});
