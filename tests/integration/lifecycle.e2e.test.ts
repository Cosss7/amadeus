import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from '@effect/vitest';
import { stateFilePathFor } from '../../apps/cli/src/instance-control.ts';
import { AMADEUS_VERSION, type HealthView } from '../../packages/contract/src/index.ts';
import { offlineEnvironment } from '../../packages/server/src/index.ts';
import { buildWeb } from '../../scripts/build-web.ts';
import {
  allocateLoopbackPort,
  makeApiClient,
  REPO_ROOT,
  runApi,
  runCli,
  spawnCli,
  waitFor,
  withTempDir,
  type SpawnedCliProcess,
} from './helpers.ts';

async function fetchHealth(baseUrl: string): Promise<HealthView | undefined> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1_000) });
    if (!res.ok) {
      return undefined;
    }
    return (await res.json()) as HealthView;
  } catch {
    return undefined;
  }
}

async function writeMinimalConfig(
  configPath: string,
  options: {
    readonly addr: string;
    readonly database: string;
    readonly workspaceRoot: string;
    readonly rootDir: string;
  },
): Promise<void> {
  await writeFile(
    configPath,
    [
      `addr: ${options.addr}`,
      `database: ${JSON.stringify(options.database)}`,
      'execution:',
      '  roots:',
      `    - ${JSON.stringify(options.rootDir)}`,
      `  workspaceRoot: ${JSON.stringify(options.workspaceRoot)}`,
    ].join('\n'),
    'utf8',
  );
}

describe('E2E Lifecycle (CLI up/down/serve & SQLite exclusivity)', () => {
  it(
    'starts via amadeus up, verifies /health PID, stops cleanly via amadeus down, and keeps second down idempotent',
    { timeout: 60_000 },
    async () => {
      await withTempDir('amadeus-e2e-lifecycle-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        await mkdir(stateDir, { recursive: true });
        await mkdir(rootDir, { recursive: true });

        const port = await allocateLoopbackPort();
        const addr = `127.0.0.1:${port}`;
        const baseUrl = `http://${addr}`;
        const configPath = join(dir, 'config.yaml');
        await writeMinimalConfig(configPath, {
          addr,
          database: join(dir, 'amadeus.db'),
          workspaceRoot: join(dir, 'workspaces'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };

        let needsCleanup = false;
        try {
          needsCleanup = true;
          const up = await runCli(['up', '--config', configPath], { env });
          expect(up.code, `up failed: ${up.stderr}\n${up.stdout}`).toBe(0);
          expect(up.stdout).toContain(`Amadeus is running at ${baseUrl}`);

          const pidMatch = /\(pid (\d+)\)/.exec(up.stdout);
          expect(pidMatch).not.toBeNull();
          const reportedPid = Number(pidMatch![1]);

          const health = await fetchHealth(baseUrl);
          expect(health).toEqual({
            ok: true,
            version: AMADEUS_VERSION,
            pid: reportedPid,
          });

          // Default production startup MUST NOT register the built-in fake driver!
          const client = await makeApiClient(baseUrl);
          const state = await runApi(client.directory.getState());
          expect(state.drivers.map((d) => d.id)).toEqual(['codex', 'dsh']);
          expect(state.routerDrivers.map((d) => d.id)).toEqual(['codex', 'dsh']);
          const fakeResp = await fetch(`${baseUrl}/api/router-agent`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ driverId: 'fake' }),
          });
          expect(fakeResp.status).toBe(400);

          const down1 = await runCli(['down', '--addr', addr], { env });
          expect(down1.code, `down1 failed: ${down1.stderr}`).toBe(0);
          expect(down1.stdout).toContain(`Stopped Amadeus at ${baseUrl}`);
          needsCleanup = false;

          expect(await fetchHealth(baseUrl)).toBeUndefined();

          // Second `amadeus down` is cleanly idempotent.
          const down2 = await runCli(['down', '--addr', addr], { env });
          expect(down2.code, `down2 failed: ${down2.stderr}`).toBe(0);
          expect(down2.stdout).toContain('already stopped');
        } finally {
          if (needsCleanup) {
            await runCli(['down', '--addr', addr], { env }).catch(() => {});
          }
        }
      });
    },
  );

  it('handles concurrent double amadeus down cleanly without corrupting state', { timeout: 60_000 }, async () => {
    await withTempDir('amadeus-e2e-concurrent-down-', async (dir) => {
      const stateDir = join(dir, 'state');
      const rootDir = join(dir, 'root');
      await mkdir(stateDir, { recursive: true });
      await mkdir(rootDir, { recursive: true });

      const port = await allocateLoopbackPort();
      const addr = `127.0.0.1:${port}`;
      const baseUrl = `http://${addr}`;
      const configPath = join(dir, 'config.yaml');
      await writeMinimalConfig(configPath, {
        addr,
        database: join(dir, 'amadeus.db'),
        workspaceRoot: join(dir, 'workspaces'),
        rootDir,
      });

      const env: NodeJS.ProcessEnv = {
        ...offlineEnvironment(),
        AMADEUS_STATE_DIR: stateDir,
      };

      let needsCleanup = false;
      try {
        needsCleanup = true;
        const up = await runCli(['up', '--config', configPath], { env });
        expect(up.code, `up failed: ${up.stderr}`).toBe(0);
        expect(await fetchHealth(baseUrl)).toBeDefined();

        const [resA, resB] = await Promise.all([
          runCli(['down', '--addr', addr], { env }),
          runCli(['down', '--addr', addr], { env }),
        ]);

        expect(resA.code, `down A failed: ${resA.stderr}`).toBe(0);
        expect(resB.code, `down B failed: ${resB.stderr}`).toBe(0);
        needsCleanup = false;
        expect(await fetchHealth(baseUrl)).toBeUndefined();

        // State stays completely clean for a subsequent restart on the same addr & DB.
        needsCleanup = true;
        const upAgain = await runCli(['up', '--config', configPath], { env });
        expect(upAgain.code, `restart failed: ${upAgain.stderr}`).toBe(0);
        expect(await fetchHealth(baseUrl)).toBeDefined();

        const finalDown = await runCli(['down', '--addr', addr], { env });
        expect(finalDown.code, `final down failed: ${finalDown.stderr}`).toBe(0);
        needsCleanup = false;
      } finally {
        if (needsCleanup) {
          await runCli(['down', '--addr', addr], { env }).catch(() => {});
        }
      }
    });
  });

  it(
    'runs and stops two independent instances on separate loopback ports independently',
    { timeout: 60_000 },
    async () => {
      await withTempDir('amadeus-e2e-two-instances-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        await mkdir(stateDir, { recursive: true });
        await mkdir(rootDir, { recursive: true });

        const port1 = await allocateLoopbackPort();
        let port2 = await allocateLoopbackPort();
        while (port2 === port1) {
          port2 = await allocateLoopbackPort();
        }
        const addr1 = `127.0.0.1:${port1}`;
        const addr2 = `127.0.0.1:${port2}`;
        const baseUrl1 = `http://${addr1}`;
        const baseUrl2 = `http://${addr2}`;

        const config1 = join(dir, 'config-1.yaml');
        const config2 = join(dir, 'config-2.yaml');
        await writeMinimalConfig(config1, {
          addr: addr1,
          database: join(dir, 'instance-1.db'),
          workspaceRoot: join(dir, 'ws-1'),
          rootDir,
        });
        await writeMinimalConfig(config2, {
          addr: addr2,
          database: join(dir, 'instance-2.db'),
          workspaceRoot: join(dir, 'ws-2'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };

        let needsCleanup1 = false;
        let needsCleanup2 = false;
        try {
          needsCleanup1 = true;
          needsCleanup2 = true;
          const [up1, up2] = await Promise.all([
            runCli(['up', '--config', config1], { env }),
            runCli(['up', '--config', config2], { env }),
          ]);
          expect(up1.code, `up1 failed: ${up1.stderr}`).toBe(0);
          expect(up2.code, `up2 failed: ${up2.stderr}`).toBe(0);

          const health1 = await fetchHealth(baseUrl1);
          const health2 = await fetchHealth(baseUrl2);
          expect(health1?.ok).toBe(true);
          expect(health2?.ok).toBe(true);
          expect(health1?.pid).not.toBe(health2?.pid);

          // Stop instance 1 -> instance 2 must remain completely healthy and unaffected!
          const down1 = await runCli(['down', '--addr', addr1], { env });
          expect(down1.code, `down1 failed: ${down1.stderr}`).toBe(0);
          needsCleanup1 = false;
          expect(await fetchHealth(baseUrl1)).toBeUndefined();

          const health2StillAlive = await fetchHealth(baseUrl2);
          expect(health2StillAlive).toEqual(health2);

          // Now stop instance 2 cleanly.
          const down2 = await runCli(['down', '--addr', addr2], { env });
          expect(down2.code, `down2 failed: ${down2.stderr}`).toBe(0);
          needsCleanup2 = false;
          expect(await fetchHealth(baseUrl2)).toBeUndefined();
        } finally {
          await Promise.all([
            needsCleanup1 ? runCli(['down', '--addr', addr1], { env }).catch(() => {}) : Promise.resolve(),
            needsCleanup2 ? runCli(['down', '--addr', addr2], { env }).catch(() => {}) : Promise.resolve(),
          ]);
        }
      });
    },
  );

  it(
    'rejects amadeus down against an unowned foreign HTTP server responding on target address',
    { timeout: 25_000 },
    async () => {
      await withTempDir('amadeus-e2e-foreign-', async (dir) => {
        const stateDir = join(dir, 'state');
        await mkdir(stateDir, { recursive: true });

        const foreignServer = http.createServer((req, res) => {
          if (req.url === '/health') {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ok: true, version: AMADEUS_VERSION, pid: 999_999 }));
            return;
          }
          res.statusCode = 404;
          res.end();
        });

        await new Promise<void>((resolveListen, rejectListen) => {
          foreignServer.once('error', rejectListen);
          foreignServer.listen(0, '127.0.0.1', () => {
            foreignServer.off('error', rejectListen);
            resolveListen();
          });
        });

        const bound = foreignServer.address();
        if (bound === null || typeof bound === 'string') {
          foreignServer.close();
          throw new Error('Expected TCP port for foreign HTTP server');
        }

        const addr = `127.0.0.1:${bound.port}`;
        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };

        try {
          const down = await runCli(['down', '--addr', addr], { env, timeoutMs: 15_000 });
          expect(down.code).not.toBe(0);
          expect(down.stderr.toLowerCase()).toContain('not owned');
        } finally {
          await new Promise<void>((resolveClose) => {
            foreignServer.close(() => resolveClose());
            foreignServer.closeIdleConnections?.();
          });
        }
      });
    },
  );

  it(
    'enforces SQLite EXCLUSIVE lock across amadeus serve processes and allows opening after first stops',
    { timeout: 50_000 },
    async () => {
      await withTempDir('amadeus-e2e-sqlite-lock-', async (dir) => {
        const rootDir = join(dir, 'root');
        await mkdir(rootDir, { recursive: true });

        const sharedDbPath = join(dir, 'shared.db');
        const port1 = await allocateLoopbackPort();
        let port2 = await allocateLoopbackPort();
        while (port2 === port1) {
          port2 = await allocateLoopbackPort();
        }
        const addr1 = `127.0.0.1:${port1}`;
        const addr2 = `127.0.0.1:${port2}`;
        const config1 = join(dir, 'serve-1.yaml');
        const config2 = join(dir, 'serve-2.yaml');
        await writeMinimalConfig(config1, {
          addr: addr1,
          database: sharedDbPath,
          workspaceRoot: join(dir, 'ws'),
          rootDir,
        });
        await writeMinimalConfig(config2, {
          addr: addr2,
          database: sharedDbPath,
          workspaceRoot: join(dir, 'ws'),
          rootDir,
        });

        const env = offlineEnvironment();
        let proc1: SpawnedCliProcess | undefined;
        let proc2: SpawnedCliProcess | undefined;

        const startManagedServe = async (configFile: string, expectedAddr: string): Promise<SpawnedCliProcess> => {
          const proc = spawnCli(['serve', '--managed', '--config', configFile], { env });
          try {
            await waitFor(
              () =>
                proc.stdout().includes(`${expectedAddr}\n`) || proc.stdout().includes(`${expectedAddr}\r\n`)
                  ? true
                  : undefined,
              { label: `managed serve stdout addr ${expectedAddr}`, timeoutMs: 10_000 },
            );
            proc.child.stdin!.write('\n');
            await waitFor(async () => await fetchHealth(`http://${expectedAddr}`), {
              label: `managed serve /health at ${expectedAddr}`,
              timeoutMs: 15_000,
            });
            return proc;
          } catch (error) {
            await proc.stop().catch(() => {});
            throw error;
          }
        };

        try {
          // 1. Start first `amadeus serve --managed` holding the EXCLUSIVE lock on shared.db.
          proc1 = await startManagedServe(config1, addr1);

          // 2. Second `amadeus serve` opening the exact same DB MUST fail with lock error!
          const conflicting = await runCli(['serve', '--config', config2], { env, timeoutMs: 20_000 });
          expect(conflicting.code).not.toBe(0);
          expect(conflicting.stderr.toLowerCase()).toMatch(/locked|busy|database/);

          // 3. Gracefully stop first `amadeus serve` via stdin EOF.
          proc1.child.stdin!.end();
          const exit1 = await proc1.waitForExit(15_000);
          expect(exit1.code).toBe(0);
          proc1 = undefined;
          expect(await fetchHealth(`http://${addr1}`)).toBeUndefined();

          // 4. Now a second `amadeus serve` opening the SAME database succeeds cleanly!
          proc2 = await startManagedServe(config2, addr2);
          const health2 = await fetchHealth(`http://${addr2}`);
          expect(health2?.ok).toBe(true);

          proc2.child.stdin!.end();
          const exit2 = await proc2.waitForExit(15_000);
          expect(exit2.code).toBe(0);
          proc2 = undefined;
        } finally {
          await proc1?.stop();
          await proc2?.stop();
        }
      });
    },
  );

  it(
    'aborts an active in-flight run cleanly on amadeus down, settles interrupted + released_at, and unlocks DB',
    { timeout: 60_000 },
    async () => {
      await withTempDir('amadeus-e2e-active-run-down-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        const projectDir = join(rootDir, 'proj');
        await mkdir(stateDir, { recursive: true });
        await mkdir(projectDir, { recursive: true });

        const port = await allocateLoopbackPort();
        const addr = `127.0.0.1:${port}`;
        const baseUrl = `http://${addr}`;
        const dbPath = join(dir, 'active-down.db');
        const configPath = join(dir, 'config.yaml');
        await writeMinimalConfig(configPath, {
          addr,
          database: dbPath,
          workspaceRoot: join(dir, 'workspaces'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_ENABLE_FAKE_DRIVER: '1',
          AMADEUS_STATE_DIR: stateDir,
        };

        let needsCleanup = false;
        try {
          needsCleanup = true;
          const up = await runCli(['up', '--config', configPath], { env });
          expect(up.code, `up failed: ${up.stderr}`).toBe(0);

          const client = await makeApiClient(baseUrl);
          await runApi(client.directory.setRouterAgent({ payload: { driverId: 'fake' } }));
          // `test/wait` model instructs the built-in fake driver to stay active until stopped.
          const worker = await runApi(
            client.directory.createAgent({ payload: { name: 'coder', driverId: 'fake', model: 'test/wait' } }),
          );
          const project = await runApi(
            client.directory.createProject({ payload: { name: 'ShutdownProj', path: projectDir } }),
          );

          const created = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'active-down-thread',
                projectId: project.id,
                title: 'Active run during down',
                body: 'Run a long task while daemon shuts down',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );
          const workerWorkId = created.posts[0]!.work!.id;

          await waitFor(
            async () => {
              const detail = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const work = detail.posts[0]?.work;
              return work?.state === 'running' && work.inputAccepted ? work : undefined;
            },
            { label: 'fake worker run actively running with inputAccepted', timeoutMs: 15_000 },
          );

          const startedAt = Date.now();
          const down = await runCli(['down', '--addr', addr], { env, timeoutMs: 20_000 });
          const elapsedMs = Date.now() - startedAt;
          expect(down.code, `down failed: ${down.stderr}`).toBe(0);
          expect(down.stdout).toContain(`Stopped Amadeus at ${baseUrl}`);
          // Clean shutdown must finish well before launcher's SIGTERM/SIGKILL escalation window!
          expect(elapsedMs).toBeLessThan(10_000);
          needsCleanup = false;
          expect(await fetchHealth(baseUrl)).toBeUndefined();

          // Inspect SQLite directly to verify run settled cleanly to interrupted with released_at & preserved session!
          const sqlite = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const runRow = sqlite
              .prepare('SELECT status, released_at, native_session_id FROM runs WHERE work_id = ?')
              .get(workerWorkId) as
              { status: string; released_at: string | null; native_session_id: string | null } | undefined;
            expect(runRow?.status).toBe('interrupted');
            expect(runRow?.released_at).not.toBeNull();
            expect(runRow?.native_session_id).not.toBeNull();

            const workRow = sqlite.prepare('SELECT state FROM works WHERE id = ?').get(workerWorkId) as
              { state: string } | undefined;
            expect(workRow?.state).toBe('interrupted');
          } finally {
            sqlite.close();
          }
        } finally {
          if (needsCleanup) {
            await runCli(['down', '--addr', addr], { env }).catch(() => {});
          }
        }
      });
    },
  );

  it(
    'stops cleanly when amadeus down races mid-startup handshake and leaves no late daemon',
    { timeout: 60_000 },
    async () => {
      await withTempDir('amadeus-e2e-mid-startup-down-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        await mkdir(stateDir, { recursive: true });
        await mkdir(rootDir, { recursive: true });

        const port = await allocateLoopbackPort();
        const addr = `127.0.0.1:${port}`;
        const baseUrl = `http://${addr}`;
        const configPath = join(dir, 'config.yaml');
        await writeMinimalConfig(configPath, {
          addr,
          database: join(dir, 'handshake.db'),
          workspaceRoot: join(dir, 'workspaces'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };
        const stateFile = stateFilePathFor(REPO_ROOT, baseUrl, stateDir);

        const upProc = spawnCli(['up', '--config', configPath], { env });
        try {
          // Wait for launcher to publish stateFile, then immediately issue `amadeus down`!
          await waitFor(() => (existsSync(stateFile) ? true : undefined), {
            label: 'instance state file publication',
            timeoutMs: 15_000,
            intervalMs: 10,
          });

          const down = await runCli(['down', '--addr', addr], { env, timeoutMs: 20_000 });
          expect(down.code, `mid-startup down failed: ${down.stderr}`).toBe(0);

          await upProc.waitForExit(15_000);
          await new Promise<void>((r) => setTimeout(r, 250));
          expect(await fetchHealth(baseUrl)).toBeUndefined();
          expect(existsSync(stateFile)).toBe(false);
        } finally {
          await upProc.stop().catch(() => {});
          await runCli(['down', '--addr', addr], { env }).catch(() => {});
        }
      });
    },
  );

  it(
    'refuses to kill an unrelated live PID reusing a stale state file and recovers once it exits',
    { timeout: 60_000 },
    async () => {
      await withTempDir('amadeus-e2e-stale-live-pid-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        await mkdir(stateDir, { recursive: true });
        await mkdir(rootDir, { recursive: true });

        const port = await allocateLoopbackPort();
        const missingControlPort = await allocateLoopbackPort();
        const addr = `127.0.0.1:${port}`;
        const baseUrl = `http://${addr}`;
        const configPath = join(dir, 'config.yaml');
        await writeMinimalConfig(configPath, {
          addr,
          database: join(dir, 'stale-pid.db'),
          workspaceRoot: join(dir, 'workspaces'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };

        const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        await new Promise<void>((resolve, reject) => {
          sentinel.once('spawn', () => resolve());
          sentinel.once('error', reject);
        });

        const stateFile = stateFilePathFor(REPO_ROOT, baseUrl, stateDir);
        let needsCleanup = false;
        try {
          await writeFile(
            stateFile,
            JSON.stringify({
              version: 1,
              repoRoot: REPO_ROOT,
              serviceOrigin: baseUrl,
              controlOrigin: `http://127.0.0.1:${missingControlPort}`,
              controlToken: 'stale-reused-pid-token',
              launcherPid: sentinel.pid!,
              servicePid: sentinel.pid!,
              startedAt: new Date().toISOString(),
            }),
            'utf8',
          );

          const down = await runCli(['down', '--addr', addr], { env, timeoutMs: 25_000 });
          expect(down.code).not.toBe(0);
          expect(down.stderr).toContain(String(sentinel.pid!));
          // Sentinel MUST remain alive and state file retained when no launcherStartTime identity is recorded.
          expect(sentinel.exitCode).toBeNull();
          expect(sentinel.signalCode).toBeNull();
          expect(existsSync(stateFile)).toBe(true);

          // When the stale record DOES carry a pre-reboot/mismatched launcherStartTime, both `amadeus down`
          // and `amadeus up` self-heal immediately without signaling the live unrelated sentinel process!
          await writeFile(
            stateFile,
            JSON.stringify({
              version: 1,
              repoRoot: REPO_ROOT,
              serviceOrigin: baseUrl,
              controlOrigin: `http://127.0.0.1:${missingControlPort}`,
              controlToken: 'stale-reused-pid-with-identity',
              launcherPid: sentinel.pid!,
              launcherBootId: 'pre-reboot-boot-id',
              launcherStartTime: '1',
              servicePid: sentinel.pid!,
              startedAt: new Date().toISOString(),
            }),
            'utf8',
          );
          const healedDown = await runCli(['down', '--addr', addr], { env, timeoutMs: 15_000 });
          expect(healedDown.code, `self-healing down failed: ${healedDown.stderr}`).toBe(0);
          expect(healedDown.stdout).toContain('already stopped');
          expect(existsSync(stateFile)).toBe(false);
          expect(sentinel.exitCode).toBeNull();
          expect(sentinel.signalCode).toBeNull();

          sentinel.kill('SIGKILL');
          await new Promise<void>((resolve) => sentinel.once('close', () => resolve()));

          // Also verify legacy record with dead sentinel PID is cleanly reclaimed by `amadeus up`!
          await writeFile(
            stateFile,
            JSON.stringify({
              version: 1,
              repoRoot: REPO_ROOT,
              serviceOrigin: baseUrl,
              controlOrigin: `http://127.0.0.1:${missingControlPort}`,
              controlToken: 'stale-dead-pid-token',
              launcherPid: sentinel.pid!,
              servicePid: sentinel.pid!,
              startedAt: new Date().toISOString(),
            }),
            'utf8',
          );

          needsCleanup = true;
          const up = await runCli(['up', '--config', configPath], { env });
          expect(up.code, `up after dead stale record failed: ${up.stderr}`).toBe(0);
          const cleanDown = await runCli(['down', '--addr', addr], { env });
          expect(cleanDown.code).toBe(0);
          needsCleanup = false;
        } finally {
          if (sentinel.exitCode === null && sentinel.signalCode === null) {
            sentinel.kill('SIGKILL');
            await new Promise<void>((resolve) => sentinel.once('close', () => resolve()));
          }
          if (needsCleanup) {
            await runCli(['down', '--addr', addr], { env }).catch(() => {});
          }
        }
      });
    },
  );

  it(
    'reports actionable stderr diagnostics on EADDRINUSE port conflict and invalid YAML config',
    { timeout: 45_000 },
    async () => {
      await withTempDir('amadeus-e2e-diagnostics-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        await mkdir(stateDir, { recursive: true });
        await mkdir(rootDir, { recursive: true });

        // 1. Occupy a loopback port so `amadeus serve` / `amadeus up` hits EADDRINUSE.
        const blocker = http.createServer((_req, res) => res.end('busy'));
        await new Promise<void>((resolve, reject) => {
          blocker.once('error', reject);
          blocker.listen(0, '127.0.0.1', () => {
            blocker.off('error', reject);
            resolve();
          });
        });
        const bound = blocker.address();
        if (bound === null || typeof bound === 'string') {
          blocker.close();
          throw new Error('Expected TCP port');
        }

        const addr = `127.0.0.1:${bound.port}`;
        const conflictConfig = join(dir, 'conflict.yaml');
        await writeMinimalConfig(conflictConfig, {
          addr,
          database: join(dir, 'conflict.db'),
          workspaceRoot: join(dir, 'ws'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };

        try {
          const serveConflict = await runCli(['serve', '--config', conflictConfig], { env, timeoutMs: 15_000 });
          expect(serveConflict.code).not.toBe(0);
          expect(serveConflict.stderr).toMatch(/EADDRINUSE|address already in use/i);

          const upConflict = await runCli(['up', '--config', conflictConfig], { env, timeoutMs: 20_000 });
          expect(upConflict.code).not.toBe(0);
          expect(upConflict.stderr).toMatch(/EADDRINUSE|address already in use/i);

          // 2. Invalid YAML config with unknown field must report field name / line diagnostic.
          const badConfig = join(dir, 'bad.yaml');
          await writeFile(badConfig, 'addr: 127.0.0.1:7899\nunknownTopLevelKey: 123\n', 'utf8');
          const badRes = await runCli(['up', '--config', badConfig], { env, timeoutMs: 15_000 });
          expect(badRes.code).not.toBe(0);
          expect(badRes.stderr).toContain('unknownTopLevelKey');
        } finally {
          await new Promise<void>((resolve) => {
            blocker.close(() => resolve());
            blocker.closeIdleConnections?.();
          });
        }
      });
    },
  );

  it(
    'serves real .build/web SPA bundle and assets with proper MIME types while returning JSON 404 for /api/* and /%61pi/*',
    { timeout: 60_000 },
    async () => {
      const builtIndex = join(REPO_ROOT, '.build', 'web', 'index.html');
      if (!existsSync(builtIndex)) {
        await buildWeb();
      }
      expect(existsSync(builtIndex)).toBe(true);

      await withTempDir('amadeus-e2e-web-bundle-', async (dir) => {
        const stateDir = join(dir, 'state');
        const rootDir = join(dir, 'root');
        await mkdir(stateDir, { recursive: true });
        await mkdir(rootDir, { recursive: true });

        const port = await allocateLoopbackPort();
        const addr = `127.0.0.1:${port}`;
        const baseUrl = `http://${addr}`;
        const configPath = join(dir, 'config.yaml');
        await writeMinimalConfig(configPath, {
          addr,
          database: join(dir, 'web-bundle.db'),
          workspaceRoot: join(dir, 'ws'),
          rootDir,
        });

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          AMADEUS_STATE_DIR: stateDir,
        };

        let needsCleanup = false;
        try {
          needsCleanup = true;
          const up = await runCli(['up', '--config', configPath], { env });
          expect(up.code, `up failed: ${up.stderr}`).toBe(0);

          const indexRes = await fetch(`${baseUrl}/`);
          expect(indexRes.status).toBe(200);
          expect(indexRes.headers.get('content-type')).toContain('text/html');
          const html = await indexRes.text();
          expect(html).toContain('<div id="root">');

          const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
          expect(jsMatch, `Expected built JS asset link in index.html:\n${html}`).not.toBeNull();
          const jsRes = await fetch(`${baseUrl}${jsMatch![1]!}`);
          expect(jsRes.status).toBe(200);
          expect(jsRes.headers.get('content-type')).toContain('javascript');
          expect((await jsRes.text()).length).toBeGreaterThan(100);

          const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(html);
          if (cssMatch !== null) {
            const cssRes = await fetch(`${baseUrl}${cssMatch[1]!}`);
            expect(cssRes.status).toBe(200);
            expect(cssRes.headers.get('content-type')).toContain('text/css');
          }

          const api404 = await fetch(`${baseUrl}/api/nonexistent-endpoint`);
          expect(api404.status).toBe(404);
          expect(api404.headers.get('content-type')).toContain('application/json');
          expect((await api404.json()) as Record<string, unknown>).toMatchObject({ code: 'not_found' });

          const encodedApi404 = await fetch(`${baseUrl}/%61pi/nonexistent-endpoint`);
          expect(encodedApi404.status).toBe(404);
          expect(encodedApi404.headers.get('content-type')).toContain('application/json');
          expect((await encodedApi404.json()) as Record<string, unknown>).toMatchObject({ code: 'not_found' });

          const down = await runCli(['down', '--addr', addr], { env });
          expect(down.code, `down failed: ${down.stderr}`).toBe(0);
          needsCleanup = false;
        } finally {
          if (needsCleanup) {
            await runCli(['down', '--addr', addr], { env }).catch(() => {});
          }
        }
      });
    },
  );
});
