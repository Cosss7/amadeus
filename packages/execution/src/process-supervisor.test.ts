import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Schema } from 'effect';
import { ProcessSupervisor, ProcessSupervisorError, type UnixProcessInspector } from './process-supervisor.ts';
import { createWin32JobObject, getWin32JobStructLayout, isWin32Platform } from './win32-job.ts';

class DeliberateScopeError extends Schema.TaggedError<DeliberateScopeError>()('DeliberateScopeError', {
  message: Schema.String,
}) {}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause) {
      if ((cause as { readonly code?: unknown }).code === 'ESRCH') {
        return false;
      }
      if ((cause as { readonly code?: unknown }).code === 'EPERM') {
        return true;
      }
    }
    throw cause;
  }
}

function readFirstLine(stream: Readable | null): Effect.Effect<string, Error> {
  if (stream === null) {
    return Effect.fail(new Error('Expected readable stdout stream'));
  }
  return Effect.callback<string, Error>((resume) => {
    let buffer = '';
    let settled = false;

    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex >= 0) {
        settled = true;
        cleanup();
        resume(Effect.succeed(buffer.slice(0, newlineIndex).trim()));
      }
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resume(Effect.fail(new Error(`Stream ended before newline (received: ${JSON.stringify(buffer)})`)));
    };

    const onError = (cause: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resume(Effect.fail(cause));
    };

    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);

    return Effect.sync(() => {
      settled = true;
      cleanup();
    });
  });
}

// Inline Node script that spawns a sleeping grandchild process, prints both PIDs as JSON,
// and stays alive until terminated. On Windows, spawning the grandchild with detached: true
// additionally proves the Job Object contains even detached descendants.
const SPAWN_GRANDCHILD_SCRIPT = `
const { spawn } = require('node:child_process');
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
  detached: process.platform === 'win32',
  stdio: 'ignore',
  windowsHide: true,
});
process.stdout.write(JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }) + '\\n');
setInterval(() => {}, 10000);
`;

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'amadeus-proc-test-'))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

describe('@amadeus/execution ProcessSupervisor', () => {
  if (isWin32Platform()) {
    it('verifies Win32 Job Object struct sizes/offsets and idempotent handle close', () => {
      const layout = getWin32JobStructLayout();
      if (process.arch === 'x64' || process.arch === 'arm64') {
        expect(layout.basicLimitInfoSize).toBe(64);
        expect(layout.ioCountersSize).toBe(48);
        expect(layout.extendedLimitInfoSize).toBe(144);
        expect(layout.limitFlagsOffset).toBe(16);
        expect(layout.basicAccountingInfoSize).toBe(48);
        expect(layout.totalProcessesOffset).toBe(36);
        expect(layout.activeProcessesOffset).toBe(40);
      }

      const job = createWin32JobObject();
      expect(job.isClosed).toBe(false);
      expect(job.queryActiveProcesses()).toBe(0);
      job.close();
      expect(job.isClosed).toBe(true);
      // Idempotent second close and post-close operations must not throw.
      job.close();
      expect(job.queryActiveProcesses()).toBe(0);
      job.terminate();
    });
  }

  it.live('terminates live child and grandchild process tree and confirms OS-level tree emptiness', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;
        const proc = yield* supervisor.spawn({
          command: process.execPath,
          args: ['-e', SPAWN_GRANDCHILD_SCRIPT],
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });

        const line = yield* readFirstLine(proc.stdout);
        const { childPid, grandchildPid } = JSON.parse(line) as { childPid: number; grandchildPid: number };

        expect(childPid).toBe(proc.pid);
        expect(grandchildPid).toBeGreaterThan(0);
        expect(isPidAlive(childPid)).toBe(true);
        expect(isPidAlive(grandchildPid)).toBe(true);
        expect(yield* proc.isTreeEmpty).toBe(false);

        yield* proc.terminate();

        expect(yield* proc.isTreeEmpty).toBe(true);
        expect(isPidAlive(childPid)).toBe(false);
        expect(isPidAlive(grandchildPid)).toBe(false);

        // Terminate is idempotent when called again after exit.
        yield* proc.terminate();
        expect(yield* proc.isTreeEmpty).toBe(true);
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('automatically kills child and grandchild on Scope exit (normal, failure, and fiber interruption)', () =>
    Effect.gen(function* () {
      const supervisor = yield* ProcessSupervisor;

      // 1. Normal early scope exit
      const normalPids = yield* Effect.scoped(
        Effect.gen(function* () {
          const proc = yield* supervisor.spawn({
            command: process.execPath,
            args: ['-e', SPAWN_GRANDCHILD_SCRIPT],
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'ignore',
          });
          const line = yield* readFirstLine(proc.stdout);
          const pids = JSON.parse(line) as { childPid: number; grandchildPid: number };
          expect(isPidAlive(pids.childPid)).toBe(true);
          expect(isPidAlive(pids.grandchildPid)).toBe(true);
          return pids;
        }),
      );
      expect(isPidAlive(normalPids.childPid)).toBe(false);
      expect(isPidAlive(normalPids.grandchildPid)).toBe(false);

      // 2. Scope exits with Effect.fail
      let failedPids: { childPid: number; grandchildPid: number } | undefined;
      const failExit = yield* Effect.scoped(
        Effect.gen(function* () {
          const proc = yield* supervisor.spawn({
            command: process.execPath,
            args: ['-e', SPAWN_GRANDCHILD_SCRIPT],
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'ignore',
          });
          const line = yield* readFirstLine(proc.stdout);
          failedPids = JSON.parse(line) as { childPid: number; grandchildPid: number };
          expect(isPidAlive(failedPids.childPid)).toBe(true);
          expect(isPidAlive(failedPids.grandchildPid)).toBe(true);
          return yield* new DeliberateScopeError({ message: 'abort scope' });
        }),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(failExit)).toBe(true);
      expect(failedPids).toBeDefined();
      expect(isPidAlive(failedPids!.childPid)).toBe(false);
      expect(isPidAlive(failedPids!.grandchildPid)).toBe(false);

      // 3. Fiber interruption kills child and grandchild via Scope finalizer
      const ready = yield* Deferred.make<{ childPid: number; grandchildPid: number }>();
      const fiber = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            const proc = yield* supervisor.spawn({
              command: process.execPath,
              args: ['-e', SPAWN_GRANDCHILD_SCRIPT],
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'ignore',
            });
            const line = yield* readFirstLine(proc.stdout);
            const pids = JSON.parse(line) as { childPid: number; grandchildPid: number };
            yield* Deferred.succeed(ready, pids);
            return yield* Effect.never;
          }),
        ),
      );

      const interruptedPids = yield* Deferred.await(ready);
      expect(isPidAlive(interruptedPids.childPid)).toBe(true);
      expect(isPidAlive(interruptedPids.grandchildPid)).toBe(true);

      yield* Fiber.interrupt(fiber);
      expect(isPidAlive(interruptedPids.childPid)).toBe(false);
      expect(isPidAlive(interruptedPids.grandchildPid)).toBe(false);
    }).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('handles fast-exiting children cleanly without Job Object race errors', () =>
    Effect.gen(function* () {
      const supervisor = yield* ProcessSupervisor;

      for (const expectedCode of [0, 7, 42]) {
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const proc = yield* supervisor.spawn({
              command: process.execPath,
              args: ['-e', `process.exit(${expectedCode})`],
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
            });
            const exit = yield* proc.exit;
            // Poll briefly if needed; once exited the tree should become empty cleanly.
            yield* proc.terminate();
            const empty = yield* proc.isTreeEmpty;
            return { exit, empty };
          }),
        );
        expect(result.exit.code).toBe(expectedCode);
        expect(result.exit.signal).toBeNull();
        expect(result.empty).toBe(true);
      }

      // Spawning a nonexistent command fails cleanly with spawn_failed.
      const spawnError = yield* Effect.flip(
        Effect.scoped(
          supervisor.spawn({
            command: 'amadeus-definitely-nonexistent-binary-12345',
          }),
        ),
      );
      expect(spawnError).toBeInstanceOf(ProcessSupervisorError);
      expect(spawnError.reason).toBe('spawn_failed');
    }).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('runAndCollect captures stdio, enforces output limits, and kills process trees on timeout', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;

        // 1. Collect stdout, stderr, and stdin input
        const echoResult = yield* supervisor.runAndCollect({
          command: process.execPath,
          args: [
            '-e',
            `
            let data = '';
            process.stdin.on('data', (c) => { data += c.toString('utf8'); });
            process.stdin.on('end', () => {
              process.stdout.write('OUT:' + data);
              process.stderr.write('ERR:ok');
            });
            `,
          ],
          input: 'hello-amadeus',
        });
        expect(echoResult.exitCode).toBe(0);
        expect(echoResult.stdout).toBe('OUT:hello-amadeus');
        expect(echoResult.stderr).toBe('ERR:ok');
        expect(echoResult.stdoutTruncated).toBe(false);
        expect(echoResult.stderrTruncated).toBe(false);

        // 2. Output limit exceeded fails by default, truncates when truncateOutput is enabled
        const limitErr = yield* Effect.flip(
          supervisor.runAndCollect({
            command: process.execPath,
            args: ['-e', 'process.stdout.write("x".repeat(2048))'],
            maxBytes: 128,
          }),
        );
        expect(limitErr).toBeInstanceOf(ProcessSupervisorError);
        expect(limitErr.reason).toBe('output_limit_exceeded');

        const truncatedResult = yield* supervisor.runAndCollect({
          command: process.execPath,
          args: ['-e', 'process.stdout.write("你好世界".repeat(100))'],
          maxBytes: 20,
          truncateOutput: true,
        });
        expect(truncatedResult.exitCode).toBe(0);
        expect(truncatedResult.stdoutTruncated).toBe(true);
        expect(Buffer.byteLength(truncatedResult.stdout, 'utf8')).toBeLessThanOrEqual(20);
        expect(truncatedResult.stdout.includes('\uFFFD')).toBe(false);

        // 3. Timeout kills both child and grandchild cleanly
        const pidFile = join(dir, 'pids.json');
        const timeoutErr = yield* Effect.flip(
          supervisor.runAndCollect({
            command: process.execPath,
            args: [
              '-e',
              `
              const fs = require('node:fs');
              const { spawn } = require('node:child_process');
              const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
                stdio: 'ignore',
                windowsHide: true,
              });
              fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }));
              setInterval(() => {}, 10000);
              `,
            ],
            timeoutMs: 1_200,
          }),
        );
        expect(timeoutErr).toBeInstanceOf(ProcessSupervisorError);
        expect(timeoutErr.reason).toBe('timeout');

        const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number };
        expect(isPidAlive(recorded.childPid)).toBe(false);
        expect(isPidAlive(recorded.grandchildPid)).toBe(false);

        // 4. reapOrphanProcessGroup is a safe no-op on win32 or invalid / self pgids
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: -1, bootId: 'b', startTime: '1' })).toBe(false);
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: 0, bootId: 'b', startTime: '1' })).toBe(false);
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: 1, bootId: 'b', startTime: '1' })).toBe(false);
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: process.pid, bootId: 'b', startTime: '1' })).toBe(
          false,
        );
        if (isWin32Platform()) {
          expect(yield* supervisor.reapOrphanProcessGroup({ pgid: 999_999, bootId: 'b', startTime: '1' })).toBe(false);
        }
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('verifies Unix boot_id, leader start_time, and self/parent exclusions before signaling orphan PGIDs', () =>
    Effect.gen(function* () {
      const signaled: Array<{ readonly pgid: number; readonly signal: NodeJS.Signals }> = [];
      let liveGroups = new Set<number>([4001, 4002, 4003, 5000]);
      const startTimes = new Map<number, string>([
        [4001, '111111'],
        [4002, '222222'],
        [4003, '999999'], // Recycled PID with different start time
        [5000, '555555'], // Self process group
      ]);

      const mockInspector: UnixProcessInspector = {
        isWin32: () => false,
        selfPid: () => 5001,
        parentPid: () => 5002,
        getSelfProcessGroupId: () => 5000,
        getBootId: () => 'boot-current',
        getProcessStartTime: (pid) => startTimes.get(pid) ?? null,
        isProcessGroupEmpty: (pgid) => !liveGroups.has(pgid),
        sendProcessGroupSignal: (pgid, signal) => {
          signaled.push({ pgid, signal });
          if (signal === 'SIGTERM' && pgid === 4001) {
            liveGroups.delete(pgid);
          }
          if (signal === 'SIGKILL' && pgid === 4002) {
            liveGroups.delete(pgid);
          }
        },
      };

      const layer = ProcessSupervisor.makeLayer(mockInspector);

      yield* Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;

        // 1. Missing identity fields -> never signal
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: 4001, bootId: null, startTime: '111111' })).toBe(false);
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: 4001, bootId: 'boot-current', startTime: null })).toBe(
          false,
        );

        // 2. Host rebooted (boot_id mismatch) -> never signal
        expect(yield* supervisor.reapOrphanProcessGroup({ pgid: 4001, bootId: 'boot-old', startTime: '111111' })).toBe(
          false,
        );

        // 3. Recycled PID (start_time mismatch) -> never signal
        expect(
          yield* supervisor.reapOrphanProcessGroup({ pgid: 4003, bootId: 'boot-current', startTime: '333333' }),
        ).toBe(false);

        // 4. Self / parent / own process group -> never signal
        expect(
          yield* supervisor.reapOrphanProcessGroup({ pgid: 5001, bootId: 'boot-current', startTime: '555555' }),
        ).toBe(false);
        expect(
          yield* supervisor.reapOrphanProcessGroup({ pgid: 5002, bootId: 'boot-current', startTime: '555555' }),
        ).toBe(false);
        expect(
          yield* supervisor.reapOrphanProcessGroup({ pgid: 5000, bootId: 'boot-current', startTime: '555555' }),
        ).toBe(false);

        // 5. Already empty group -> returns false and sends no signals
        expect(
          yield* supervisor.reapOrphanProcessGroup({ pgid: 4999, bootId: 'boot-current', startTime: '111111' }),
        ).toBe(false);
        expect(signaled).toEqual([]);

        // 6. Verified matching live group (exits on SIGTERM) -> returns true
        expect(
          yield* supervisor.reapOrphanProcessGroup(
            { pgid: 4001, bootId: 'boot-current', startTime: '111111' },
            { gracePeriodMs: 40, pollIntervalMs: 5, timeoutMs: 200 },
          ),
        ).toBe(true);
        expect(signaled).toEqual([{ pgid: 4001, signal: 'SIGTERM' }]);

        // 7. Verified matching stubborn group (escalates SIGTERM -> SIGKILL) -> returns true
        expect(
          yield* supervisor.reapOrphanProcessGroup(
            { pgid: 4002, bootId: 'boot-current', startTime: '222222' },
            { gracePeriodMs: 25, pollIntervalMs: 5, timeoutMs: 250 },
          ),
        ).toBe(true);
        expect(signaled).toEqual([
          { pgid: 4001, signal: 'SIGTERM' },
          { pgid: 4002, signal: 'SIGTERM' },
          { pgid: 4002, signal: 'SIGKILL' },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    'reaps leaderless Unix orphan process groups when member start_time >= leader start_time and skips identity capture in runAndCollect',
    () =>
      Effect.gen(function* () {
        const signaled: Array<{ readonly pgid: number; readonly signal: NodeJS.Signals }> = [];
        const liveGroups = new Set<number>([6001, 6002, 6003, 6004]);
        const memberStartTimes = new Map<number, ReadonlyArray<string>>([
          [6001, ['100500', '100520']], // Linux ticks >= leader '100500'
          [6002, ['100499', '100520']], // One member older than leader '100500' -> reject!
          [6003, []], // Empty member list -> reject!
          [6004, ['Thu Dec 3 12:00:00 2026', 'Thu Dec 3 12:00:05 2026']], // macOS lstart >= leader
        ]);
        let startTimeQueries = 0;

        const mockInspector: UnixProcessInspector = {
          isWin32: () => false,
          selfPid: () => 5001,
          parentPid: () => 5002,
          getSelfProcessGroupId: () => 5000,
          getBootId: () => 'boot-uuid-1',
          getProcessStartTime: (_pid) => {
            startTimeQueries += 1;
            // Leader has already exited!
            return null;
          },
          getProcessGroupMemberStartTimes: (pgid) => memberStartTimes.get(pgid) ?? null,
          isProcessGroupEmpty: (pgid) => !liveGroups.has(pgid),
          sendProcessGroupSignal: (pgid, signal) => {
            signaled.push({ pgid, signal });
            if (signal === 'SIGTERM') {
              liveGroups.delete(pgid);
            }
          },
        };

        // 1. Leaderless orphan group with all memberStartTimes >= leaderStartTime (Linux ticks) -> reaped!
        const unixLayer = ProcessSupervisor.makeLayer(mockInspector);
        yield* Effect.gen(function* () {
          const supervisor = yield* ProcessSupervisor;

          expect(
            yield* supervisor.reapOrphanProcessGroup(
              { pgid: 6001, bootId: 'boot-uuid-1', startTime: '100500' },
              { gracePeriodMs: 40, pollIntervalMs: 5, timeoutMs: 200 },
            ),
          ).toBe(true);
          expect(signaled).toEqual([{ pgid: 6001, signal: 'SIGTERM' }]);

          // 2. Member older than persisted leader startTime -> never signal!
          expect(
            yield* supervisor.reapOrphanProcessGroup({ pgid: 6002, bootId: 'boot-uuid-1', startTime: '100500' }),
          ).toBe(false);
          expect(signaled).toHaveLength(1);

          // 3. Empty member list -> never signal!
          expect(
            yield* supervisor.reapOrphanProcessGroup({ pgid: 6003, bootId: 'boot-uuid-1', startTime: '100500' }),
          ).toBe(false);
          expect(signaled).toHaveLength(1);

          // 4. macOS lstart format with memberStartTime >= leaderStartTime -> reaped!
          expect(
            yield* supervisor.reapOrphanProcessGroup(
              { pgid: 6004, bootId: 'boot-uuid-1', startTime: 'Thu Dec 3 12:00:00 2026' },
              { gracePeriodMs: 40, pollIntervalMs: 5, timeoutMs: 200 },
            ),
          ).toBe(true);
          expect(signaled).toEqual([
            { pgid: 6001, signal: 'SIGTERM' },
            { pgid: 6004, signal: 'SIGTERM' },
          ]);
        }).pipe(Effect.provide(unixLayer));

        // 5. runAndCollect must pass captureIdentity: false and NEVER invoke getProcessStartTime!
        startTimeQueries = 0;
        let runAndCollectStartTimeCalls = 0;
        const spawnInspector: UnixProcessInspector = {
          isWin32: isWin32Platform,
          selfPid: () => process.pid,
          parentPid: () => process.ppid,
          getSelfProcessGroupId: () => null,
          getBootId: () => 'boot-test',
          getProcessStartTime: () => {
            runAndCollectStartTimeCalls += 1;
            return '12345';
          },
          // Even when pretending Unix for identity check, test on real platform:
          // To verify Unix branch of spawn specifically without breaking win32 Job Object on Windows,
          // check via a non-win32 inspector running a fast node exit!
          isProcessGroupEmpty: () => true,
          sendProcessGroupSignal: () => {},
        };
        const nonWinSpawnInspector: UnixProcessInspector = {
          ...spawnInspector,
          isWin32: () => false,
        };
        yield* Effect.gen(function* () {
          const supervisor = yield* ProcessSupervisor;
          const res = yield* supervisor.runAndCollect({
            command: process.execPath,
            args: ['-e', 'process.stdout.write("fast")'],
          });
          expect(res.exitCode).toBe(0);
          expect(res.stdout).toBe('fast');
        }).pipe(Effect.provide(ProcessSupervisor.makeLayer(nonWinSpawnInspector)));
        expect(runAndCollectStartTimeCalls).toBe(0);
      }),
  );
});
