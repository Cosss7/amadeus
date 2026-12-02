import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { AMADEUS_VERSION, type HealthView } from '../../packages/contract/src/index.ts';
import { offlineEnvironment } from '../../packages/server/src/index.ts';
import { allocateLoopbackPort, runCli, spawnCli, waitFor, withTempDir, type SpawnedCliProcess } from './helpers.ts';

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
});
