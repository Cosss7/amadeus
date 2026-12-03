import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import {
  InstanceControlError,
  resolveStateDir,
  startInstanceControl,
  stateFilePathFor,
  stopInstance,
} from './instance-control.ts';

async function withTempDirs<A>(
  fn: (dirs: { readonly repoRoot: string; readonly stateDir: string }) => Promise<A>,
): Promise<A> {
  const base = await mkdtemp(join(tmpdir(), 'amadeus-ic-test-'));
  const repoRoot = join(base, 'repo');
  const stateDir = join(base, 'state');
  try {
    await import('node:fs/promises').then((fs) => Promise.all([fs.mkdir(repoRoot), fs.mkdir(stateDir)]));
    return await fn({ repoRoot, stateDir });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function startDummyHealthServer(
  statusCode = 200,
): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.statusCode = statusCode;
      res.setHeader('content-type', 'application/json');
      res.end(
        statusCode === 200
          ? JSON.stringify({ ok: true, version: '0.1.0', pid: 99999 })
          : JSON.stringify({ ok: false, error: 'internal error' }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Expected TCP address');
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}

describe('InstanceControl', () => {
  it('registers control channel, rejects duplicate registration, and verifies bearer auth', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const serviceOrigin = 'http://127.0.0.1:47801';
      let stopCalls = 0;

      const handle = await startInstanceControl({
        repoRoot,
        serviceOrigin,
        servicePid: process.pid,
        stateDir,
        onStop: async () => {
          stopCalls += 1;
        },
      });

      try {
        expect(existsSync(handle.stateFile)).toBe(true);

        // Unauthorized status check rejected with 401
        const unauth = await fetch(`${handle.controlOrigin}/status`);
        expect(unauth.status).toBe(401);

        // Authorized status check succeeds
        const auth = await fetch(`${handle.controlOrigin}/status`, {
          headers: { authorization: `Bearer ${handle.controlToken}` },
        });
        expect(auth.status).toBe(200);
        expect(await auth.json()).toMatchObject({
          ok: true,
          serviceOrigin,
          servicePid: process.pid,
        });

        // Duplicate registration for same (repoRoot, serviceOrigin) fails clearly
        await expect(
          startInstanceControl({
            repoRoot,
            serviceOrigin,
            servicePid: process.pid,
            stateDir,
            onStop: async () => {},
          }),
        ).rejects.toMatchObject({ code: 'already_running' });

        // Stop succeeds and cleans up state file
        const stopped = await stopInstance({ repoRoot, serviceOrigin, stateDir });
        expect(stopped.status).toBe('stopped');
        expect(stopCalls).toBe(1);
        expect(existsSync(handle.stateFile)).toBe(false);
      } finally {
        await handle.cleanup();
      }
    });
  });

  it('deduplicates concurrent stopInstance calls safely', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const serviceOrigin = 'http://127.0.0.1:47802';
      let stopCalls = 0;

      const handle = await startInstanceControl({
        repoRoot,
        serviceOrigin,
        servicePid: process.pid,
        stateDir,
        onStop: async () => {
          stopCalls += 1;
          await new Promise<void>((r) => setTimeout(r, 80));
        },
      });

      try {
        const results = await Promise.all([
          stopInstance({ repoRoot, serviceOrigin, stateDir }),
          stopInstance({ repoRoot, serviceOrigin, stateDir }),
          stopInstance({ repoRoot, serviceOrigin, stateDir }),
        ]);

        expect(stopCalls).toBe(1);
        for (const res of results) {
          expect(['stopped', 'already_stopped']).toContain(res.status);
        }
        expect(existsSync(handle.stateFile)).toBe(false);
      } finally {
        await handle.cleanup();
      }
    });
  });

  it('is idempotent when instance is already stopped', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const serviceOrigin = 'http://127.0.0.1:47803';

      const first = await stopInstance({ repoRoot, serviceOrigin, stateDir });
      expect(first.status).toBe('already_stopped');

      const second = await stopInstance({ repoRoot, serviceOrigin, stateDir });
      expect(second.status).toBe('already_stopped');
    });
  });

  it('errors when an unowned service responds at serviceOrigin/health', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const foreign = await startDummyHealthServer();
      try {
        await expect(
          stopInstance({
            repoRoot,
            serviceOrigin: foreign.origin,
            stateDir,
          }),
        ).rejects.toSatisfy((error: unknown) => {
          return error instanceof InstanceControlError && error.code === 'unowned_service';
        });
      } finally {
        await foreign.close();
      }
    });
  });

  it('cleans up stale state files when launcher process is dead', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const serviceOrigin = 'http://127.0.0.1:47804';
      const stateFile = stateFilePathFor(repoRoot, serviceOrigin, stateDir);
      await writeFile(
        stateFile,
        JSON.stringify({
          version: 1,
          repoRoot,
          serviceOrigin,
          controlOrigin: 'http://127.0.0.1:1',
          controlToken: 'stale-token',
          launcherPid: 999_999_999,
          servicePid: 999_999_998,
          startedAt: new Date().toISOString(),
        }),
        'utf8',
      );

      const res = await stopInstance({ repoRoot, serviceOrigin, stateDir });
      expect(res.status).toBe('already_stopped');
      expect(existsSync(stateFile)).toBe(false);
    });
  });

  it('claims state file atomically under concurrent startInstanceControl calls', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const serviceOrigin = 'http://127.0.0.1:47805';
      const outcomes = await Promise.allSettled([
        startInstanceControl({
          repoRoot,
          serviceOrigin,
          servicePid: process.pid,
          stateDir,
          onStop: async () => {},
        }),
        startInstanceControl({
          repoRoot,
          serviceOrigin,
          servicePid: process.pid,
          stateDir,
          onStop: async () => {},
        }),
      ]);

      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o) => o.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'already_running' });

      const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof startInstanceControl>>>).value;
      try {
        expect(existsSync(winner.stateFile)).toBe(true);
      } finally {
        await winner.cleanup();
      }
    });
  });

  it('treats 5xx responses at /health as an unowned service listener', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const foreign = await startDummyHealthServer(500);
      try {
        await expect(
          stopInstance({
            repoRoot,
            serviceOrigin: foreign.origin,
            stateDir,
          }),
        ).rejects.toSatisfy((error: unknown) => {
          return error instanceof InstanceControlError && error.code === 'unowned_service';
        });
      } finally {
        await foreign.close();
      }
    });
  });

  it('defaults state directory to user-private ~/.amadeus/instances instead of shared tmpdir', () => {
    const resolved = resolveStateDir(undefined, {});
    expect(resolved).toBe(join(homedir(), '.amadeus', 'instances'));
    expect(resolveStateDir(undefined, { AMADEUS_STATE_DIR: '/custom/state' })).toContain('state');
  });

  it('protects an unrelated live process reusing a stale launcherPid and retains the unverified record', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        sentinel.once('spawn', () => resolve());
        sentinel.once('error', reject);
      });

      const serviceOrigin = 'http://127.0.0.1:47809';
      const stateFile = stateFilePathFor(repoRoot, serviceOrigin, stateDir);
      try {
        await writeFile(
          stateFile,
          JSON.stringify({
            version: 1,
            repoRoot,
            serviceOrigin,
            controlOrigin: 'http://127.0.0.1:1',
            controlToken: 'stale-token-for-reused-pid',
            launcherPid: sentinel.pid!,
            servicePid: sentinel.pid!,
            startedAt: new Date().toISOString(),
          }),
          'utf8',
        );

        await expect(stopInstance({ repoRoot, serviceOrigin, stateDir, timeoutMs: 600 })).rejects.toSatisfy(
          (error: unknown) => error instanceof InstanceControlError && error.code === 'timeout',
        );

        // Sentinel process MUST still be alive and state file retained until verified dead!
        expect(sentinel.exitCode).toBeNull();
        expect(sentinel.signalCode).toBeNull();
        expect(existsSync(stateFile)).toBe(true);
      } finally {
        sentinel.kill('SIGKILL');
        await new Promise<void>((resolve) => sentinel.once('close', () => resolve()));
      }
    });
  });

  it('self-heals stale state files without signaling live unrelated PIDs when launcherStartTime or launcherBootId mismatches', async () => {
    await withTempDirs(async ({ repoRoot, stateDir }) => {
      const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        sentinel.once('spawn', () => resolve());
        sentinel.once('error', reject);
      });

      const serviceOrigin = 'http://127.0.0.1:47810';
      const stateFile = stateFilePathFor(repoRoot, serviceOrigin, stateDir);

      try {
        // 1. Stale state file with mismatched launcherStartTime -> stopInstance self-heals to already_stopped
        //    and deletes the stale state file WITHOUT harming sentinel!
        await writeFile(
          stateFile,
          JSON.stringify({
            version: 1,
            repoRoot,
            serviceOrigin,
            controlOrigin: 'http://127.0.0.1:1',
            controlToken: 'stale-token-start-mismatch',
            launcherPid: sentinel.pid!,
            launcherBootId: null,
            launcherStartTime: '1',
            servicePid: sentinel.pid!,
            startedAt: new Date().toISOString(),
          }),
          'utf8',
        );

        const stopRes = await stopInstance({ repoRoot, serviceOrigin, stateDir, timeoutMs: 2_000 });
        expect(stopRes.status).toBe('already_stopped');
        expect(existsSync(stateFile)).toBe(false);
        expect(sentinel.exitCode).toBeNull();
        expect(sentinel.signalCode).toBeNull();

        // 2. Stale state file with mismatched launcherStartTime -> startInstanceControl self-heals,
        //    replaces the stale state file with a fresh record containing real launcherStartTime,
        //    and leaves sentinel completely unharmed!
        await writeFile(
          stateFile,
          JSON.stringify({
            version: 1,
            repoRoot,
            serviceOrigin,
            controlOrigin: 'http://127.0.0.1:1',
            controlToken: 'stale-token-start-mismatch-2',
            launcherPid: sentinel.pid!,
            launcherBootId: 'boot-from-before-reboot',
            launcherStartTime: '2',
            servicePid: sentinel.pid!,
            startedAt: new Date().toISOString(),
          }),
          'utf8',
        );

        const handle = await startInstanceControl({
          repoRoot,
          serviceOrigin,
          servicePid: process.pid,
          stateDir,
          onStop: async () => {},
        });
        try {
          expect(typeof handle.record.launcherStartTime).toBe('string');
          expect((handle.record.launcherStartTime ?? '').length).toBeGreaterThan(0);
          expect(sentinel.exitCode).toBeNull();
          expect(sentinel.signalCode).toBeNull();
        } finally {
          await handle.cleanup();
        }
      } finally {
        sentinel.kill('SIGKILL');
        await new Promise<void>((resolve) => sentinel.once('close', () => resolve()));
      }
    });
  });
});
