import { execFileSync, spawn as spawnChildProcess } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Option, Schema, Scope } from 'effect';
import { trimTrailingIncompleteUtf8 } from './utf8.ts';
import { createWin32JobObject, isWin32Platform } from './win32-job.ts';
import type { AssignProcessResult, Win32JobObject } from './win32-job.ts';
import { resolveWindowsSpawn, type ResolvedWindowsSpawn } from './win32-spawn.ts';

const NANOS_PER_MILLI = 1_000_000n;
const DEFAULT_GRACE_PERIOD_MS = 1_500;
const DEFAULT_POLL_INTERVAL_MS = 25;
const DEFAULT_TERMINATE_TIMEOUT_MS = 5_000;
const DEFAULT_COLLECT_TIMEOUT_MS = 30_000;
const DEFAULT_COLLECT_MAX_BYTES = 16 * 1024 * 1024;

export class ProcessSupervisorError extends Schema.TaggedError<ProcessSupervisorError>()('ProcessSupervisorError', {
  reason: Schema.Literals([
    'spawn_failed',
    'job_setup_failed',
    'terminate_failed',
    'query_failed',
    'timeout',
    'output_limit_exceeded',
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type ProcessStdioMode = 'pipe' | 'ignore';

export interface SpawnProcessSpec {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: ProcessStdioMode | undefined;
  readonly stdout?: ProcessStdioMode | undefined;
  readonly stderr?: ProcessStdioMode | undefined;
  readonly captureIdentity?: boolean | undefined;
}

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface TerminateProcessOptions {
  readonly gracePeriodMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ProcessGroupIdentity {
  readonly pgid: number;
  readonly bootId: string;
  readonly startTime: string;
}

export interface OrphanProcessGroupTarget {
  readonly pgid: number;
  readonly bootId: string | null;
  readonly startTime: string | null;
}

export interface TrackedProcessEntry {
  readonly pid: number;
  readonly pgid: number | null;
  readonly isTreeEmpty: Effect.Effect<boolean, ProcessSupervisorError>;
  readonly terminate: (options?: TerminateProcessOptions) => Effect.Effect<void, ProcessSupervisorError>;
  readonly finalizeResources: () => void;
}

export interface ProcessTreeTracker {
  readonly register: (entry: TrackedProcessEntry) => void;
  readonly recordTerminationFailure: (entry: TrackedProcessEntry, error: ProcessSupervisorError) => void;
}

export const ActiveProcessTracker = Context.Reference<ProcessTreeTracker | undefined>(
  '@amadeus/execution/ActiveProcessTracker',
  { defaultValue: () => undefined },
);

export interface ManagedProcess {
  readonly pid: number;
  readonly pgid: number | null;
  readonly processIdentity: ProcessGroupIdentity | null;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exit: Effect.Effect<ProcessExit, never>;
  readonly isTreeEmpty: Effect.Effect<boolean, ProcessSupervisorError>;
  readonly terminate: (options?: TerminateProcessOptions) => Effect.Effect<void, ProcessSupervisorError>;
}

export interface RunAndCollectSpec extends SpawnProcessSpec {
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly truncateOutput?: boolean | undefined;
  readonly input?: string | Uint8Array | undefined;
}

export interface CollectedProcessResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface ReapOrphanOptions {
  readonly gracePeriodMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

function getErrnoCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    const code = getErrnoCode(cause);
    if (code === 'ESRCH') {
      return false;
    }
    if (code === 'EPERM') {
      return true;
    }
    throw cause;
  }
}

function isUnixProcessGroupEmpty(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (cause) {
    const code = getErrnoCode(cause);
    if (code === 'ESRCH') {
      return true;
    }
    if (code === 'EPERM') {
      return false;
    }
    throw cause;
  }
}

function sendUnixProcessGroupSignal(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (cause) {
    if (getErrnoCode(cause) === 'ESRCH') {
      return;
    }
    throw cause;
  }
}

function destroyStreamSafely(stream: Readable | Writable | null): void {
  if (stream === null) {
    return;
  }
  try {
    if (!stream.destroyed) {
      stream.destroy();
    }
  } catch {
    // Ignore stream teardown errors during finalization.
  }
}

interface StreamCollectResult {
  readonly text: string;
  readonly truncated: boolean;
}

function collectReadableStream(
  stream: Readable | null,
  streamName: 'stdout' | 'stderr',
  maxBytes: number,
  truncateOutput: boolean,
): Effect.Effect<StreamCollectResult, ProcessSupervisorError> {
  if (stream === null || stream.readableEnded || stream.destroyed) {
    return Effect.succeed({ text: '', truncated: false });
  }

  return Effect.callback<StreamCollectResult, ProcessSupervisorError>((resume) => {
    const chunks: Array<Buffer> = [];
    let collectedBytes = 0;
    let truncated = false;
    let settled = false;

    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onFinish);
      stream.off('close', onFinish);
      stream.off('error', onError);
    };

    const onData = (rawChunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
      if (chunk.length === 0) {
        return;
      }
      if (truncated) {
        return;
      }
      if (collectedBytes + chunk.length > maxBytes) {
        if (!truncateOutput) {
          settled = true;
          cleanup();
          resume(
            Effect.fail(
              new ProcessSupervisorError({
                reason: 'output_limit_exceeded',
                message: `Process ${streamName} exceeded limit of ${maxBytes} bytes`,
              }),
            ),
          );
          return;
        }
        const remaining = Math.max(0, maxBytes - collectedBytes);
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          collectedBytes += remaining;
        }
        truncated = true;
        return;
      }
      chunks.push(chunk);
      collectedBytes += chunk.length;
    };

    const onFinish = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const combined = Buffer.concat(chunks, collectedBytes);
      const safeBuffer = truncated ? trimTrailingIncompleteUtf8(combined) : combined;
      resume(Effect.succeed({ text: safeBuffer.toString('utf8'), truncated }));
    };

    const onError = (cause: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resume(
        Effect.fail(
          new ProcessSupervisorError({
            reason: 'query_failed',
            message: `Error reading process ${streamName}: ${cause.message}`,
            cause,
          }),
        ),
      );
    };

    stream.on('data', onData);
    stream.once('end', onFinish);
    stream.once('close', onFinish);
    stream.once('error', onError);

    return Effect.sync(() => {
      settled = true;
      cleanup();
    });
  });
}

const pollUntilEmpty = (
  checkEmpty: Effect.Effect<boolean, ProcessSupervisorError>,
  pollIntervalMs: number,
  deadlineNanos: bigint,
): Effect.Effect<boolean, ProcessSupervisorError> =>
  Effect.gen(function* () {
    const interval = `${Math.max(5, Math.round(pollIntervalMs))} millis` as const;
    while (true) {
      if (yield* checkEmpty) {
        return true;
      }
      const now = yield* Clock.monotonicTimeNanos;
      if (now >= deadlineNanos) {
        return false;
      }
      yield* Effect.sleep(interval);
    }
  });

export interface UnixProcessInspector {
  readonly isWin32: () => boolean;
  readonly selfPid: () => number;
  readonly parentPid: () => number;
  readonly getSelfProcessGroupId: () => number | null;
  readonly getBootId: () => string | null;
  readonly getProcessStartTime: (pid: number) => string | null;
  readonly getProcessGroupMemberStartTimes?: ((pgid: number) => ReadonlyArray<string> | null) | undefined;
  readonly isProcessGroupEmpty: (pgid: number) => boolean;
  readonly sendProcessGroupSignal: (pgid: number, signal: NodeJS.Signals) => void;
}

function parseLinuxProcStatField(statContent: string, oneBasedField: number): string | null {
  const closeParen = statContent.lastIndexOf(')');
  if (closeParen < 0) {
    return null;
  }
  const rest = statContent.slice(closeParen + 1).trim();
  if (rest.length === 0) {
    return null;
  }
  const fields = rest.split(/\s+/);
  // Fields after "(comm)" start at field 3 (state) -> index 0.
  const index = oneBasedField - 3;
  if (index < 0 || index >= fields.length) {
    return null;
  }
  const value = fields[index]?.trim() ?? '';
  return value.length > 0 ? value : null;
}

function execDarwinCommand(
  primaryBin: string,
  fallbackBin: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): string {
  const options = {
    encoding: 'utf8' as const,
    timeout: 1_500,
    stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
    ...(env !== undefined ? { env } : {}),
  };
  try {
    return execFileSync(primaryBin, [...args], options);
  } catch (cause) {
    if (getErrnoCode(cause) === 'ENOENT') {
      return execFileSync(fallbackBin, [...args], options);
    }
    throw cause;
  }
}

function isMemberStartTimeNotBeforeLeader(memberStart: string, leaderStart: string): boolean {
  const member = memberStart.trim();
  const leader = leaderStart.trim();
  if (member.length === 0 || leader.length === 0) {
    return false;
  }
  const memberIsTicks = /^\d+$/.test(member);
  const leaderIsTicks = /^\d+$/.test(leader);
  if (memberIsTicks && leaderIsTicks) {
    return BigInt(member) >= BigInt(leader);
  }
  if (memberIsTicks !== leaderIsTicks) {
    return false;
  }
  const memberEpoch = Date.parse(`${member.replace(/\s+/g, ' ')} UTC`);
  const leaderEpoch = Date.parse(`${leader.replace(/\s+/g, ' ')} UTC`);
  if (!Number.isFinite(memberEpoch) || !Number.isFinite(leaderEpoch)) {
    return false;
  }
  return memberEpoch >= leaderEpoch;
}

function createDefaultUnixProcessInspector(): UnixProcessInspector {
  let cachedBootId: string | undefined;

  const getBootId = (): string | null => {
    if (cachedBootId !== undefined) {
      return cachedBootId;
    }
    if (process.platform === 'linux') {
      try {
        const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        if (raw.length > 0) {
          cachedBootId = raw;
          return raw;
        }
        return null;
      } catch {
        return null;
      }
    }
    if (process.platform === 'darwin') {
      try {
        const raw = execDarwinCommand('/usr/sbin/sysctl', 'sysctl', ['-n', 'kern.bootsessionuuid']).trim();
        if (raw.length > 0) {
          cachedBootId = raw;
          return raw;
        }
        return null;
      } catch {
        return null;
      }
    }
    return null;
  };

  const getProcessStartTime = (pid: number): string | null => {
    if (!Number.isInteger(pid) || pid <= 0) {
      return null;
    }
    if (process.platform === 'linux') {
      try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const starttime = parseLinuxProcStatField(raw, 22);
        return starttime !== null && /^\d+$/.test(starttime) ? starttime : null;
      } catch {
        return null;
      }
    }
    if (process.platform === 'darwin') {
      try {
        const raw = execDarwinCommand('/bin/ps', 'ps', ['-o', 'lstart=', '-p', String(pid)], {
          ...process.env,
          LC_ALL: 'C',
          TZ: 'UTC',
        }).trim();
        return raw.length > 0 ? raw.replace(/\s+/g, ' ') : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  const getProcessGroupMemberStartTimes = (pgid: number): ReadonlyArray<string> | null => {
    if (!Number.isInteger(pgid) || pgid <= 0) {
      return null;
    }
    if (process.platform === 'linux') {
      let entries: Array<string>;
      try {
        entries = readdirSync('/proc');
      } catch {
        return null;
      }
      const targetPgid = String(pgid);
      const results: Array<string> = [];
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) {
          continue;
        }
        try {
          const raw = readFileSync(`/proc/${entry}/stat`, 'utf8');
          const pgrp = parseLinuxProcStatField(raw, 5);
          if (pgrp !== targetPgid) {
            continue;
          }
          const starttime = parseLinuxProcStatField(raw, 22);
          if (starttime === null || !/^\d+$/.test(starttime)) {
            return null;
          }
          results.push(starttime);
        } catch {
          // Process may have exited concurrently during /proc scan; ignore individual PID errors.
        }
      }
      return results;
    }
    if (process.platform === 'darwin') {
      try {
        const raw = execDarwinCommand('/bin/ps', 'ps', ['-o', 'pgid=,lstart=', '-g', String(pgid)], {
          ...process.env,
          LC_ALL: 'C',
          TZ: 'UTC',
        });
        const results: Array<string> = [];
        for (const rawLine of raw.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) {
            continue;
          }
          const match = /^(\d+)\s+(.+)$/.exec(trimmed);
          if (!match) {
            continue;
          }
          const linePgid = Number(match[1]);
          if (linePgid !== pgid) {
            continue;
          }
          const lstart = match[2]!.replace(/\s+/g, ' ').trim();
          if (lstart.length === 0) {
            return null;
          }
          results.push(lstart);
        }
        return results;
      } catch {
        return null;
      }
    }
    return null;
  };

  const getSelfProcessGroupId = (): number | null => {
    if (process.platform === 'linux') {
      try {
        const raw = readFileSync('/proc/self/stat', 'utf8');
        const pgrp = parseLinuxProcStatField(raw, 5);
        const parsed = pgrp !== null ? Number(pgrp) : Number.NaN;
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      } catch {
        return null;
      }
    }
    if (process.platform === 'darwin') {
      try {
        const raw = execDarwinCommand('/bin/ps', 'ps', ['-o', 'pgid=', '-p', String(process.pid)]).trim();
        const parsed = Number(raw);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  return {
    isWin32: isWin32Platform,
    selfPid: () => process.pid,
    parentPid: () => process.ppid,
    getSelfProcessGroupId,
    getBootId,
    getProcessStartTime,
    getProcessGroupMemberStartTimes,
    isProcessGroupEmpty: isUnixProcessGroupEmpty,
    sendProcessGroupSignal: sendUnixProcessGroupSignal,
  };
}

const DEFAULT_UNIX_INSPECTOR = createDefaultUnixProcessInspector();

const terminateUnixProcessGroup = Effect.fn('ProcessSupervisor.terminateUnixProcessGroup')(function* (
  pgid: number,
  options?: TerminateProcessOptions,
  inspector: UnixProcessInspector = DEFAULT_UNIX_INSPECTOR,
): Effect.fn.Return<void, ProcessSupervisorError> {
  const gracePeriodMs = options?.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TERMINATE_TIMEOUT_MS;

  const checkEmpty = Effect.try({
    try: () => inspector.isProcessGroupEmpty(pgid),
    catch: (cause) =>
      new ProcessSupervisorError({
        reason: 'query_failed',
        message: `Failed to query Unix process group -${pgid}`,
        cause,
      }),
  });

  if (yield* checkEmpty) {
    return;
  }

  yield* Effect.try({
    try: () => inspector.sendProcessGroupSignal(pgid, 'SIGTERM'),
    catch: (cause) =>
      new ProcessSupervisorError({
        reason: 'terminate_failed',
        message: `Failed to send SIGTERM to Unix process group -${pgid}`,
        cause,
      }),
  });

  const startNanos = yield* Clock.monotonicTimeNanos;
  const effectiveTimeoutMs = Math.max(0, Math.round(timeoutMs));
  const killReserveMs = effectiveTimeoutMs === 0 ? 0 : Math.min(250, Math.floor(effectiveTimeoutMs / 2));
  const effectiveGraceMs = Math.max(0, Math.min(Math.round(gracePeriodMs), effectiveTimeoutMs - killReserveMs));
  const graceDeadline = startNanos + BigInt(effectiveGraceMs) * NANOS_PER_MILLI;
  const finalDeadline = startNanos + BigInt(effectiveTimeoutMs) * NANOS_PER_MILLI;

  if (yield* pollUntilEmpty(checkEmpty, pollIntervalMs, graceDeadline)) {
    return;
  }

  yield* Effect.try({
    try: () => inspector.sendProcessGroupSignal(pgid, 'SIGKILL'),
    catch: (cause) =>
      new ProcessSupervisorError({
        reason: 'terminate_failed',
        message: `Failed to send SIGKILL to Unix process group -${pgid}`,
        cause,
      }),
  });

  if (yield* pollUntilEmpty(checkEmpty, pollIntervalMs, finalDeadline)) {
    return;
  }

  return yield* new ProcessSupervisorError({
    reason: 'terminate_failed',
    message: `Timed out after ${timeoutMs}ms waiting for Unix process group -${pgid} to terminate`,
  });
});

interface SpawnedInternal {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly pgid: number | null;
  readonly job: Win32JobObject | null;
  readonly assignResult: AssignProcessResult | null;
  readonly exitDeferred: Deferred.Deferred<ProcessExit, never>;
  readonly process: ManagedProcess;
  readonly trackedEntry: TrackedProcessEntry;
  readonly tracker: ProcessTreeTracker | undefined;
  readonly finalizeResources: () => void;
}

function makeProcessSupervisorService(inspector: UnixProcessInspector): ProcessSupervisor['Service'] {
  const spawn = Effect.fn('ProcessSupervisor.spawn')(function* (
    spec: SpawnProcessSpec,
  ): Effect.fn.Return<ManagedProcess, ProcessSupervisorError, Scope.Scope> {
    const tracker = yield* ActiveProcessTracker;

    const acquired = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const win32 = inspector.isWin32();
        const launch: ResolvedWindowsSpawn = win32
          ? yield* Effect.try({
              try: () => resolveWindowsSpawn(spec.command, spec.args ?? [], spec.env ?? process.env),
              catch: (cause) =>
                new ProcessSupervisorError({
                  reason: 'spawn_failed',
                  message:
                    cause instanceof Error
                      ? `Failed to prepare Windows spawn for "${spec.command}": ${cause.message}`
                      : `Failed to prepare Windows spawn for "${spec.command}"`,
                  cause,
                }),
            })
          : { file: spec.command, args: spec.args ?? [] };

        let job: Win32JobObject | null = null;
        if (win32) {
          job = yield* Effect.try({
            try: () => createWin32JobObject(),
            catch: (cause) =>
              new ProcessSupervisorError({
                reason: 'job_setup_failed',
                message: `Failed to create Windows Job Object for "${spec.command}"`,
                cause,
              }),
          });
        }

        const effectiveEnv = launch.env ?? spec.env;
        const spawnOptions: SpawnOptions = {
          stdio: [spec.stdin ?? 'pipe', spec.stdout ?? 'pipe', spec.stderr ?? 'pipe'],
          detached: !win32,
          shell: false,
          windowsHide: true,
          ...(launch.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: launch.windowsVerbatimArguments }
            : {}),
          ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
          ...(effectiveEnv !== undefined ? { env: effectiveEnv } : {}),
        };

        const exitDeferred = Deferred.makeUnsafe<ProcessExit, never>();

        const spawned = yield* Effect.callback<
          { readonly child: ChildProcess; readonly pid: number; readonly assignResult: AssignProcessResult | null },
          ProcessSupervisorError
        >((resume) => {
          let settled = false;
          let child: ChildProcess;

          try {
            child = spawnChildProcess(launch.file, [...launch.args], spawnOptions);
          } catch (cause) {
            job?.close();
            resume(
              Effect.fail(
                new ProcessSupervisorError({
                  reason: 'spawn_failed',
                  message: `Failed to spawn process "${spec.command}"`,
                  cause,
                }),
              ),
            );
            return;
          }

          child.once('exit', (code, signal) => {
            Deferred.doneUnsafe(exitDeferred, Effect.succeed({ code, signal }));
          });

          const onError = (cause: Error) => {
            if (settled) {
              return;
            }
            settled = true;
            child.off('spawn', onSpawn);
            job?.close();
            resume(
              Effect.fail(
                new ProcessSupervisorError({
                  reason: 'spawn_failed',
                  message: `Failed to spawn process "${spec.command}": ${cause.message}`,
                  cause,
                }),
              ),
            );
          };

          const onSpawn = () => {
            if (settled) {
              return;
            }
            settled = true;
            child.off('error', onError);
            // Prevent late process errors from becoming unhandled EventEmitter exceptions.
            child.on('error', () => {});

            const pid = child.pid;
            if (pid === undefined) {
              job?.close();
              resume(
                Effect.fail(
                  new ProcessSupervisorError({
                    reason: 'spawn_failed',
                    message: `Spawned process "${spec.command}" has no PID`,
                  }),
                ),
              );
              return;
            }

            if (job !== null) {
              try {
                const assignResult = job.assignProcess(pid);
                resume(Effect.succeed({ child, pid, assignResult }));
              } catch (cause) {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // Best-effort kill on failed job assignment.
                }
                job.close();
                resume(
                  Effect.fail(
                    new ProcessSupervisorError({
                      reason: 'job_setup_failed',
                      message: `Failed to assign process "${spec.command}" (pid ${pid}) to Windows Job Object`,
                      cause,
                    }),
                  ),
                );
              }
              return;
            }

            resume(Effect.succeed({ child, pid, assignResult: null }));
          };

          child.once('error', onError);
          child.once('spawn', onSpawn);
        });

        const { child, pid, assignResult } = spawned;
        const pgid = win32 ? null : pid;
        let processIdentity: ProcessGroupIdentity | null = null;
        if (pgid !== null && spec.captureIdentity !== false) {
          const bootId = inspector.getBootId();
          const startTime = inspector.getProcessStartTime(pgid);
          if (bootId !== null && startTime !== null) {
            processIdentity = { pgid, bootId, startTime };
          }
        }

        const isTreeEmpty: Effect.Effect<boolean, ProcessSupervisorError> = win32
          ? Effect.try({
              try: () => {
                if (job === null || job.isClosed) {
                  return true;
                }
                if (job.queryActiveProcesses() > 0) {
                  return false;
                }
                if (assignResult === 'already_exited') {
                  return Deferred.isDoneUnsafe(exitDeferred) || !isPidAlive(pid);
                }
                return true;
              },
              catch: (cause) =>
                new ProcessSupervisorError({
                  reason: 'query_failed',
                  message: `Failed to query Windows Job Object state for pid ${pid}`,
                  cause,
                }),
            })
          : Effect.try({
              try: () => inspector.isProcessGroupEmpty(pid),
              catch: (cause) =>
                new ProcessSupervisorError({
                  reason: 'query_failed',
                  message: `Failed to query Unix process group -${pid}`,
                  cause,
                }),
            });

        const terminate = Effect.fn('ProcessSupervisor.terminate')(function* (
          options?: TerminateProcessOptions,
        ): Effect.fn.Return<void, ProcessSupervisorError> {
          if (yield* isTreeEmpty) {
            return;
          }

          if (win32) {
            const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
            const timeoutMs = options?.timeoutMs ?? DEFAULT_TERMINATE_TIMEOUT_MS;

            yield* Effect.try({
              try: () => {
                job?.terminate(1);
              },
              catch: (cause) =>
                new ProcessSupervisorError({
                  reason: 'terminate_failed',
                  message: `Failed to terminate Windows Job Object for pid ${pid}`,
                  cause,
                }),
            });

            const deadline =
              (yield* Clock.monotonicTimeNanos) + BigInt(Math.max(0, Math.round(timeoutMs))) * NANOS_PER_MILLI;
            if (yield* pollUntilEmpty(isTreeEmpty, pollIntervalMs, deadline)) {
              return;
            }

            return yield* new ProcessSupervisorError({
              reason: 'terminate_failed',
              message: `Timed out after ${timeoutMs}ms waiting for Windows Job Object (pid ${pid}) to empty`,
            });
          }

          yield* terminateUnixProcessGroup(pid, options, inspector);
        });

        let resourcesFinalized = false;
        const finalizeResources = (): void => {
          if (resourcesFinalized) {
            return;
          }
          resourcesFinalized = true;
          destroyStreamSafely(child.stdin);
          destroyStreamSafely(child.stdout);
          destroyStreamSafely(child.stderr);
          job?.close();
        };

        const trackedEntry: TrackedProcessEntry = {
          pid,
          pgid,
          isTreeEmpty,
          terminate,
          finalizeResources,
        };
        tracker?.register(trackedEntry);

        const managed: ManagedProcess = {
          pid,
          pgid,
          processIdentity,
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          exit: Deferred.await(exitDeferred),
          isTreeEmpty,
          terminate,
        };

        const internal: SpawnedInternal = {
          child,
          pid,
          pgid,
          job,
          assignResult,
          exitDeferred,
          process: managed,
          trackedEntry,
          tracker,
          finalizeResources,
        };
        return internal;
      }),
      (internal) =>
        Effect.gen(function* () {
          const termExit = yield* Effect.exit(
            internal.process.terminate({
              gracePeriodMs: 1_000,
              pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
              timeoutMs: DEFAULT_TERMINATE_TIMEOUT_MS,
            }),
          );

          destroyStreamSafely(internal.child.stdin);
          destroyStreamSafely(internal.child.stdout);
          destroyStreamSafely(internal.child.stderr);

          if (Exit.isSuccess(termExit)) {
            internal.finalizeResources();
            return;
          }

          const squashed = Cause.squash(termExit.cause);
          const termError =
            squashed instanceof ProcessSupervisorError
              ? squashed
              : new ProcessSupervisorError({
                  reason: 'terminate_failed',
                  message: `Failed to terminate process tree (pid ${internal.pid}): ${String(squashed)}`,
                  cause: squashed,
                });

          if (internal.tracker !== undefined) {
            // Keep the Job Object handle open so Executor can continue retrying termination and
            // explicitly verify emptiness before releasing workspace/session/thread locks.
            internal.tracker.recordTerminationFailure(internal.trackedEntry, termError);
            yield* Effect.logWarning(termError.message);
          } else {
            // No outer run tracker: close Job Object handle as last-resort KILL_ON_JOB_CLOSE.
            internal.finalizeResources();
            yield* Effect.logWarning(termError.message);
          }
        }),
    );

    return acquired.process;
  });

  const runAndCollect = Effect.fn('ProcessSupervisor.runAndCollect')(function* (
    spec: RunAndCollectSpec,
  ): Effect.fn.Return<CollectedProcessResult, ProcessSupervisorError> {
    const timeoutMs = spec.timeoutMs ?? DEFAULT_COLLECT_TIMEOUT_MS;
    const maxBytes = spec.maxBytes ?? DEFAULT_COLLECT_MAX_BYTES;
    const truncateOutput = spec.truncateOutput ?? false;

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const proc = yield* spawn({
          command: spec.command,
          args: spec.args,
          cwd: spec.cwd,
          env: spec.env,
          stdin: spec.input !== undefined ? 'pipe' : (spec.stdin ?? 'ignore'),
          stdout: 'pipe',
          stderr: 'pipe',
          captureIdentity: spec.captureIdentity ?? false,
        });

        if (spec.input !== undefined && proc.stdin !== null) {
          const stdin = proc.stdin;
          const input = spec.input;
          yield* Effect.sync(() => {
            stdin.on('error', () => {
              // Ignore EPIPE when the child exits before consuming all stdin.
            });
            stdin.end(input);
          });
        }

        const collectedOption = yield* Effect.all(
          [
            collectReadableStream(proc.stdout, 'stdout', maxBytes, truncateOutput),
            collectReadableStream(proc.stderr, 'stderr', maxBytes, truncateOutput),
            proc.exit,
          ],
          { concurrency: 'unbounded' },
        ).pipe(Effect.timeoutOption(`${Math.max(1, Math.round(timeoutMs))} millis`));

        if (Option.isNone(collectedOption)) {
          return yield* new ProcessSupervisorError({
            reason: 'timeout',
            message: `Process "${spec.command}" timed out after ${timeoutMs}ms`,
          });
        }

        const [stdoutResult, stderrResult, exit] = collectedOption.value;
        return {
          exitCode: exit.code,
          signal: exit.signal,
          stdout: stdoutResult.text,
          stderr: stderrResult.text,
          stdoutTruncated: stdoutResult.truncated,
          stderrTruncated: stderrResult.truncated,
        };
      }),
    );
  });

  const reapOrphanProcessGroup = Effect.fn('ProcessSupervisor.reapOrphanProcessGroup')(function* (
    target: OrphanProcessGroupTarget,
    options?: ReapOrphanOptions,
  ): Effect.fn.Return<boolean, ProcessSupervisorError> {
    if (inspector.isWin32()) {
      return false;
    }
    const { pgid, bootId, startTime } = target;
    if (!Number.isInteger(pgid) || pgid <= 1) {
      return false;
    }
    const selfPid = inspector.selfPid();
    const parentPid = inspector.parentPid();
    const selfPgid = inspector.getSelfProcessGroupId();
    if (pgid === selfPid || pgid === parentPid || (selfPgid !== null && pgid === selfPgid)) {
      return false;
    }

    // Never blindly signal a recorded PGID without verifiable boot_id + leader start_time identity.
    if (bootId === null || bootId.trim().length === 0 || startTime === null || startTime.trim().length === 0) {
      yield* Effect.logWarning(
        `Skipping orphan process group -${pgid} cleanup: missing persisted boot_id or leader start_time identity`,
      );
      return false;
    }

    const currentBootId = inspector.getBootId();
    if (currentBootId === null || currentBootId !== bootId) {
      return false;
    }

    const alreadyEmpty = yield* Effect.try({
      try: () => inspector.isProcessGroupEmpty(pgid),
      catch: (cause) =>
        new ProcessSupervisorError({
          reason: 'query_failed',
          message: `Failed to query Unix process group -${pgid}`,
          cause,
        }),
    });
    if (alreadyEmpty) {
      return false;
    }

    const liveLeaderStartTime = inspector.getProcessStartTime(pgid);
    if (liveLeaderStartTime !== null) {
      if (liveLeaderStartTime !== startTime) {
        yield* Effect.logWarning(
          `Skipping orphan process group -${pgid} cleanup: live leader identity does not match persisted start_time`,
        );
        return false;
      }
    } else {
      const memberStartTimes = inspector.getProcessGroupMemberStartTimes?.(pgid);
      if (
        memberStartTimes === undefined ||
        memberStartTimes === null ||
        memberStartTimes.length === 0 ||
        !memberStartTimes.every((memberStart) => isMemberStartTimeNotBeforeLeader(memberStart, startTime))
      ) {
        yield* Effect.logWarning(
          `Skipping orphan process group -${pgid} cleanup: leader exited and remaining group member start_times could not be verified against persisted start_time`,
        );
        return false;
      }
    }

    yield* terminateUnixProcessGroup(pgid, options, inspector);
    return true;
  });

  return {
    spawn,
    runAndCollect,
    reapOrphanProcessGroup,
  };
}

export class ProcessSupervisor extends Context.Service<
  ProcessSupervisor,
  {
    readonly spawn: (spec: SpawnProcessSpec) => Effect.Effect<ManagedProcess, ProcessSupervisorError, Scope.Scope>;
    readonly runAndCollect: (spec: RunAndCollectSpec) => Effect.Effect<CollectedProcessResult, ProcessSupervisorError>;
    readonly reapOrphanProcessGroup: (
      target: OrphanProcessGroupTarget,
      options?: ReapOrphanOptions,
    ) => Effect.Effect<boolean, ProcessSupervisorError>;
  }
>()('@amadeus/execution/ProcessSupervisor') {
  static makeLayer(inspector: UnixProcessInspector = DEFAULT_UNIX_INSPECTOR): Layer.Layer<ProcessSupervisor> {
    return Layer.sync(ProcessSupervisor, () => ProcessSupervisor.of(makeProcessSupervisorService(inspector)));
  }

  static readonly layer = ProcessSupervisor.makeLayer(DEFAULT_UNIX_INSPECTOR);
}
