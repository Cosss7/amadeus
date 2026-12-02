import { spawn as spawnChildProcess } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { Clock, Context, Deferred, Effect, Layer, Option, Schema, Scope } from 'effect';
import { trimTrailingIncompleteUtf8 } from './utf8.ts';
import { createWin32JobObject, isWin32Platform } from './win32-job.ts';
import type { AssignProcessResult, Win32JobObject } from './win32-job.ts';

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

export interface ManagedProcess {
  readonly pid: number;
  readonly pgid: number | null;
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

const terminateUnixProcessGroup = Effect.fn('ProcessSupervisor.terminateUnixProcessGroup')(function* (
  pgid: number,
  options?: TerminateProcessOptions,
): Effect.fn.Return<void, ProcessSupervisorError> {
  const gracePeriodMs = options?.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TERMINATE_TIMEOUT_MS;

  const checkEmpty = Effect.try({
    try: () => isUnixProcessGroupEmpty(pgid),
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
    try: () => sendUnixProcessGroupSignal(pgid, 'SIGTERM'),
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
    try: () => sendUnixProcessGroupSignal(pgid, 'SIGKILL'),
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
}

export class ProcessSupervisor extends Context.Service<
  ProcessSupervisor,
  {
    readonly spawn: (spec: SpawnProcessSpec) => Effect.Effect<ManagedProcess, ProcessSupervisorError, Scope.Scope>;
    readonly runAndCollect: (spec: RunAndCollectSpec) => Effect.Effect<CollectedProcessResult, ProcessSupervisorError>;
    readonly reapOrphanProcessGroup: (
      pgid: number,
      options?: ReapOrphanOptions,
    ) => Effect.Effect<void, ProcessSupervisorError>;
  }
>()('@amadeus/execution/ProcessSupervisor') {
  static readonly layer = Layer.succeed(
    ProcessSupervisor,
    (() => {
      const spawn = Effect.fn('ProcessSupervisor.spawn')(function* (
        spec: SpawnProcessSpec,
      ): Effect.fn.Return<ManagedProcess, ProcessSupervisorError, Scope.Scope> {
        const acquired = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const win32 = isWin32Platform();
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

            const spawnOptions: SpawnOptions = {
              stdio: [spec.stdin ?? 'pipe', spec.stdout ?? 'pipe', spec.stderr ?? 'pipe'],
              detached: !win32,
              windowsHide: true,
              ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
              ...(spec.env !== undefined ? { env: spec.env } : {}),
            };

            const exitDeferred = Deferred.makeUnsafe<ProcessExit, never>();

            const spawned = yield* Effect.callback<
              { readonly child: ChildProcess; readonly pid: number; readonly assignResult: AssignProcessResult | null },
              ProcessSupervisorError
            >((resume) => {
              let settled = false;
              let child: ChildProcess;

              try {
                child = spawnChildProcess(spec.command, [...(spec.args ?? [])], spawnOptions);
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
                  try: () => isUnixProcessGroupEmpty(pid),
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

              yield* terminateUnixProcessGroup(pid, options);
            });

            const managed: ManagedProcess = {
              pid,
              pgid,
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
            };
            return internal;
          }),
          (internal) =>
            internal.process
              .terminate({
                gracePeriodMs: 1_000,
                pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
                timeoutMs: DEFAULT_TERMINATE_TIMEOUT_MS,
              })
              .pipe(
                Effect.ignore,
                Effect.ensuring(
                  Effect.sync(() => {
                    destroyStreamSafely(internal.child.stdin);
                    destroyStreamSafely(internal.child.stdout);
                    destroyStreamSafely(internal.child.stderr);
                    internal.job?.close();
                  }),
                ),
              ),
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
        pgid: number,
        options?: ReapOrphanOptions,
      ): Effect.fn.Return<void, ProcessSupervisorError> {
        if (isWin32Platform()) {
          return;
        }
        if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) {
          return;
        }
        yield* terminateUnixProcessGroup(pgid, options);
      });

      return ProcessSupervisor.of({
        spawn,
        runAndCollect,
        reapOrphanProcessGroup,
      });
    })(),
  );
}
