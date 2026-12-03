import type { AgentExecutionConfig, DeliverySnapshot, WorkspaceKind } from '@amadeus/contract';
import { Cause, Context, DateTime, Deferred, Effect, Exit, Layer, Ref, Semaphore } from 'effect';
import {
  DriverError,
  DriverRegistry,
  type DriverPhase,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverTurnRequest,
  type RouterToolInvoker,
} from './driver.ts';
import {
  ActiveProcessTracker,
  ProcessSupervisor,
  type ProcessTreeTracker,
  type TrackedProcessEntry,
} from './process-supervisor.ts';
import { ToolTokenRegistry } from './tool-tokens.ts';
import { WorkspaceError, WorkspaceManager } from './workspace-manager.ts';

export interface ExecutorConfigOptions {
  readonly maxConcurrent: number;
  readonly toolBaseUrl?: string | undefined;
  readonly cleanupRetryIntervalMs?: number | undefined;
}

export class ExecutorConfig extends Context.Service<ExecutorConfig, ExecutorConfigOptions>()(
  '@amadeus/execution/ExecutorConfig',
) {}

export interface ExecuteRunWorkspace {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
  readonly projectResolvedPath: string;
  readonly deliveryDir: string;
}

export interface ExecuteRunRequest {
  readonly runId: string;
  readonly workId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly role: DriverRole;
  readonly threadAgentId?: string | undefined;
  readonly executionConfig: AgentExecutionConfig;
  readonly nativeSessionId?: string | undefined;
  readonly prompt: string;
  readonly workspace?: ExecuteRunWorkspace | undefined;
  readonly cwd?: string | undefined;
  readonly callbacks?: DriverRunCallbacks | undefined;
  readonly routerToolInvoker?: RouterToolInvoker | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface ExecuteRunFailure {
  readonly phase: DriverPhase;
  readonly code: string;
  readonly message: string;
}

export interface ExecuteRunOutcome {
  readonly status: 'completed' | 'stopped' | 'failed';
  readonly output?: string | undefined;
  readonly nativeSessionId?: string | undefined;
  readonly deliverySnapshot?: DeliverySnapshot | undefined;
  readonly failure?: ExecuteRunFailure | undefined;
}

interface ActiveRunEntry {
  readonly stopSignal: Deferred.Deferred<void>;
  stopped: boolean;
}

function interruptCauseOf(cause: Cause.Cause<unknown>): Cause.Cause<never> {
  const found = Cause.findInterrupt(cause);
  return found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt();
}

function buildToolEndpoint(baseUrl: string | undefined, role: DriverRole): string | undefined {
  if (baseUrl === undefined || baseUrl.trim().length === 0) {
    return undefined;
  }
  const normalized = baseUrl.replace(/\/+$/, '');
  return role === 'router' ? `${normalized}/internal/tools/router/invoke` : normalized;
}

export class Executor extends Context.Service<
  Executor,
  {
    readonly executeRun: (request: ExecuteRunRequest) => Effect.Effect<ExecuteRunOutcome>;
    readonly stopRun: (runId: string) => Effect.Effect<boolean>;
    readonly activeRunCount: Effect.Effect<number>;
    readonly maxConcurrent: number;
  }
>()('@amadeus/execution/Executor') {
  static readonly layer = Layer.effect(
    Executor,
    Effect.gen(function* () {
      const config = yield* ExecutorConfig;
      const driverRegistry = yield* DriverRegistry;
      // Depend on ProcessSupervisor explicitly as part of the execution runtime boundary.
      yield* ProcessSupervisor;
      const workspaceManager = yield* WorkspaceManager;
      const toolTokens = yield* ToolTokenRegistry;

      const maxConcurrent = Math.max(1, Math.floor(config.maxConcurrent));
      const cleanupRetryIntervalMs = Math.max(10, Math.floor(config.cleanupRetryIntervalMs ?? 250));
      const semaphore = yield* Semaphore.make(maxConcurrent);
      const activeRuns = new Map<string, ActiveRunEntry>();
      const runningCount = yield* Ref.make(0);

      const stopRun = Effect.fn('Executor.stopRun')(function* (runId: string): Effect.fn.Return<boolean> {
        // Immediately revoke ephemeral tool credentials before signaling the live run.
        yield* toolTokens.revokeByRun(runId);
        const entry = activeRuns.get(runId);
        if (entry === undefined) {
          return false;
        }
        entry.stopped = true;
        yield* Deferred.succeed(entry.stopSignal, undefined);
        return true;
      });

      const executeRun = Effect.fn('Executor.executeRun')(function* (
        request: ExecuteRunRequest,
      ): Effect.fn.Return<ExecuteRunOutcome> {
        const stopSignal = yield* Deferred.make<void>();
        const entry: ActiveRunEntry = { stopSignal, stopped: false };
        activeRuns.set(request.runId, entry);

        const isStopped = (): boolean => entry.stopped || Deferred.isDoneUnsafe(stopSignal);
        const makeStoppedOutcome = (): ExecuteRunOutcome => ({
          status: 'stopped',
          ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
        });

        return yield* Effect.scoped(
          Effect.gen(function* () {
            if (isStopped()) {
              return makeStoppedOutcome();
            }

            // Race ONLY permit acquisition against stopSignal using takeScoped so a permit can never leak on a race tie.
            const permitRace = yield* Effect.raceFirst(
              semaphore.takeScoped(1).pipe(Effect.as('acquired' as const)),
              Deferred.await(stopSignal).pipe(Effect.as('stopped' as const)),
            );
            if (permitRace === 'stopped' || isStopped()) {
              return makeStoppedOutcome();
            }

            yield* Ref.update(runningCount, (n) => n + 1);

            return yield* Effect.gen(function* () {
              // 1. Validate driver availability and execution config.
              const driverExit = yield* Effect.exit(driverRegistry.get(request.executionConfig.driverId));
              if (Exit.isFailure(driverExit)) {
                if (Cause.hasInterrupts(driverExit.cause)) {
                  return yield* Effect.failCause(interruptCauseOf(driverExit.cause));
                }
                const err = Cause.squash(driverExit.cause);
                return {
                  status: 'failed',
                  ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                  failure:
                    err instanceof DriverError
                      ? { phase: err.phase, code: err.code, message: err.message }
                      : { phase: 'prepare', code: 'driver_not_found', message: String(err) },
                } satisfies ExecuteRunOutcome;
              }
              const driver = driverExit.value;

              if (!driverRegistry.isAvailable(driver.id, request.role)) {
                const catalogEntry =
                  driverRegistry.catalog(request.role).find((item) => item.id === driver.id) ??
                  driver.catalog(request.role);
                return {
                  status: 'failed',
                  ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                  failure: {
                    phase: 'prepare',
                    code: 'driver_unavailable',
                    message: catalogEntry.reason || `Driver "${driver.id}" is unavailable for role "${request.role}"`,
                  },
                } satisfies ExecuteRunOutcome;
              }

              const validateExit = yield* Effect.exit(
                driver.validateConfig(request.role, request.executionConfig, {
                  allowLegacyProfile: request.role === 'worker',
                }),
              );
              if (Exit.isFailure(validateExit)) {
                if (Cause.hasInterrupts(validateExit.cause)) {
                  return yield* Effect.failCause(interruptCauseOf(validateExit.cause));
                }
                const err = Cause.squash(validateExit.cause);
                return {
                  status: 'failed',
                  ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                  failure:
                    err instanceof DriverError
                      ? { phase: err.phase, code: err.code, message: err.message }
                      : { phase: 'prepare', code: 'invalid_config', message: String(err) },
                } satisfies ExecuteRunOutcome;
              }

              // 2. Verify worker workspace integrity before launching any process.
              let verifiedWorkerCwd: string | undefined;
              if (request.role === 'worker') {
                if (request.workspace !== undefined) {
                  const verifyExit = yield* Effect.exit(
                    workspaceManager.verifyThreadWorkspace({
                      kind: request.workspace.kind,
                      cwd: request.workspace.cwd,
                      baseCommit: request.workspace.baseCommit,
                      projectResolvedPath: request.workspace.projectResolvedPath,
                    }),
                  );
                  if (Exit.isFailure(verifyExit)) {
                    if (Cause.hasInterrupts(verifyExit.cause)) {
                      return yield* Effect.failCause(interruptCauseOf(verifyExit.cause));
                    }
                    const err = Cause.squash(verifyExit.cause);
                    return {
                      status: 'failed',
                      ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                      failure:
                        err instanceof WorkspaceError
                          ? { phase: 'prepare', code: err.code, message: err.message }
                          : { phase: 'prepare', code: 'workspace_corrupted', message: String(err) },
                    } satisfies ExecuteRunOutcome;
                  }
                  verifiedWorkerCwd = verifyExit.value.cwd;
                } else if (request.cwd !== undefined && request.cwd.trim().length > 0) {
                  verifiedWorkerCwd = request.cwd;
                } else {
                  return {
                    status: 'failed',
                    ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                    failure: {
                      phase: 'prepare',
                      code: 'invalid_config',
                      message: 'Worker runs require a verified workspace or working directory',
                    },
                  } satisfies ExecuteRunOutcome;
                }
              }

              // Re-check stopSignal right before issuing credentials or launching driver.
              if (isStopped()) {
                return makeStoppedOutcome();
              }

              // 3. Issue ephemeral run-scoped bearer token (always revoked on stop & run exit).
              const grant = yield* toolTokens.issue({
                runId: request.runId,
                role: request.role,
                projectId: request.projectId,
                threadId: request.threadId,
                sessionId: request.sessionId,
                threadAgentId: request.threadAgentId,
              });

              const toolEndpoint = buildToolEndpoint(config.toolBaseUrl, request.role);

              return yield* Effect.gen(function* () {
                if (isStopped()) {
                  return makeStoppedOutcome();
                }

                let observedNativeSessionId = request.nativeSessionId;
                let observedOutput: string | undefined;

                const wrappedCallbacks: DriverRunCallbacks = {
                  onProcessSpawned: (info) =>
                    request.callbacks?.onProcessSpawned !== undefined
                      ? request.callbacks.onProcessSpawned(info)
                      : Effect.void,
                  onSessionOpened: (info) =>
                    Effect.gen(function* () {
                      observedNativeSessionId = info.nativeSessionId;
                      if (request.callbacks?.onSessionOpened !== undefined) {
                        yield* request.callbacks.onSessionOpened(info);
                      }
                    }),
                  onInputAccepted: () =>
                    request.callbacks?.onInputAccepted !== undefined
                      ? request.callbacks.onInputAccepted()
                      : Effect.void,
                  onTerminalOutput: (output) =>
                    Effect.gen(function* () {
                      observedOutput = output;
                      if (request.callbacks?.onTerminalOutput !== undefined) {
                        yield* request.callbacks.onTerminalOutput(output);
                      }
                    }),
                };

                const trackedProcesses = new Set<TrackedProcessEntry>();
                const lingeringProcesses = new Set<TrackedProcessEntry>();
                const processTracker: ProcessTreeTracker = {
                  register: (tracked) => {
                    trackedProcesses.add(tracked);
                  },
                  recordTerminationFailure: (tracked) => {
                    lingeringProcesses.add(tracked);
                  },
                };

                // 4. Execute driver turn inside an inner Scope with ActiveProcessTracker attached.
                // Exiting this Scope attempts to terminate all spawned process trees; afterwards we
                // explicitly confirm every tracked process tree is empty before collecting snapshots
                // or allowing the caller to write runs.released_at.
                const turnExit = yield* Effect.exit(
                  Effect.scoped(
                    Effect.gen(function* () {
                      if (isStopped()) {
                        return {
                          status: 'stopped' as const,
                          ...(observedNativeSessionId !== undefined
                            ? { nativeSessionId: observedNativeSessionId }
                            : {}),
                          osPgid: null,
                        };
                      }

                      const cwd =
                        request.role === 'router'
                          ? yield* workspaceManager.withRouterWorkspace(request.runId).pipe(
                              Effect.mapError(
                                (err) =>
                                  new DriverError({
                                    code: 'session_open_failed',
                                    phase: 'prepare',
                                    message: err.message,
                                    cause: err,
                                  }),
                              ),
                            )
                          : verifiedWorkerCwd!;

                      const env: Record<string, string> = {
                        ...(request.env ?? {}),
                      };
                      if (request.role === 'worker') {
                        env['AMADEUS_RUN_ID'] = request.runId;
                        env['AMADEUS_THREAD_ID'] = request.threadId;
                        env['AMADEUS_PROJECT_ID'] = request.projectId;
                        if (request.workspace?.deliveryDir !== undefined) {
                          env['AMADEUS_DELIVERY_DIR'] = request.workspace.deliveryDir;
                        }
                        if (toolEndpoint !== undefined) {
                          env['AMADEUS_API_BASE_URL'] = toolEndpoint;
                          env['AMADEUS_TOOL_TOKEN'] = grant.token;
                        }
                      }

                      const turnRequest: DriverTurnRequest = {
                        runId: request.runId,
                        role: request.role,
                        logicalSessionId: request.sessionId,
                        cwd,
                        ...(request.workspace?.deliveryDir !== undefined
                          ? { deliveryDir: request.workspace.deliveryDir }
                          : {}),
                        prompt: request.prompt,
                        executionConfig: request.executionConfig,
                        ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                        ...(toolEndpoint !== undefined ? { toolEndpoint } : {}),
                        toolCredential: grant.token,
                        ...(request.routerToolInvoker !== undefined
                          ? { routerToolInvoker: request.routerToolInvoker }
                          : {}),
                        env,
                      };

                      return yield* driver.executeTurn(turnRequest, wrappedCallbacks, stopSignal);
                    }),
                  ).pipe(Effect.provideService(ActiveProcessTracker, processTracker)),
                );

                // Revoke token immediately once the driver turn has ended.
                yield* toolTokens.revokeByRun(request.runId);

                // 4b. Confirm every spawned process tree is genuinely empty before proceeding.
                // Never advance to snapshot collection or release runs.released_at while any
                // child/grandchild process remains alive.
                const confirmTrackedProcessesCleared = Effect.gen(function* () {
                  for (const tracked of trackedProcesses) {
                    const emptyExit = yield* Effect.exit(tracked.isTreeEmpty);
                    if (Exit.isFailure(emptyExit)) {
                      if (Cause.hasInterrupts(emptyExit.cause)) {
                        return yield* Effect.failCause(interruptCauseOf(emptyExit.cause));
                      }
                      lingeringProcesses.add(tracked);
                    } else if (!emptyExit.value) {
                      lingeringProcesses.add(tracked);
                    } else if (!lingeringProcesses.has(tracked)) {
                      tracked.finalizeResources();
                    }
                  }

                  while (lingeringProcesses.size > 0) {
                    for (const tracked of [...lingeringProcesses]) {
                      const retryExit = yield* Effect.exit(
                        tracked.terminate({
                          gracePeriodMs: 250,
                          pollIntervalMs: 25,
                          timeoutMs: 2_000,
                        }),
                      );
                      if (Exit.isSuccess(retryExit)) {
                        const verifyExit = yield* Effect.exit(tracked.isTreeEmpty);
                        if (Exit.isSuccess(verifyExit) && verifyExit.value) {
                          tracked.finalizeResources();
                          lingeringProcesses.delete(tracked);
                          continue;
                        }
                      } else if (Cause.hasInterrupts(retryExit.cause)) {
                        return yield* Effect.failCause(interruptCauseOf(retryExit.cause));
                      }
                      yield* Effect.logWarning(
                        `Process tree for run "${request.runId}" (pid ${tracked.pid}) still active; retaining workspace/run lock and retrying cleanup`,
                      );
                    }
                    if (lingeringProcesses.size > 0) {
                      yield* Effect.sleep(`${cleanupRetryIntervalMs} millis`);
                    }
                  }
                });

                // Propagate external fiber interruption immediately without collecting snapshots.
                if (Exit.isFailure(turnExit) && Cause.hasInterrupts(turnExit.cause)) {
                  for (const tracked of lingeringProcesses) {
                    tracked.finalizeResources();
                  }
                  return yield* Effect.failCause(interruptCauseOf(turnExit.cause));
                }

                yield* confirmTrackedProcessesCleared.pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      for (const tracked of lingeringProcesses) {
                        tracked.finalizeResources();
                      }
                    }),
                  ),
                );

                // 5. After inner Scope has closed (process tree confirmed exited) and while the
                // semaphore permit is still held, collect the worker delivery snapshot.
                let deliverySnapshot: DeliverySnapshot | undefined;
                if (request.role === 'worker' && request.workspace !== undefined) {
                  const snapshotExit = yield* Effect.exit(
                    workspaceManager.collectDeliverySnapshot({
                      kind: request.workspace.kind,
                      cwd: verifiedWorkerCwd ?? request.workspace.cwd,
                      baseCommit: request.workspace.baseCommit,
                      deliveryDir: request.workspace.deliveryDir,
                    }),
                  );
                  if (Exit.isSuccess(snapshotExit)) {
                    deliverySnapshot = snapshotExit.value;
                  } else {
                    if (Cause.hasInterrupts(snapshotExit.cause)) {
                      return yield* Effect.failCause(interruptCauseOf(snapshotExit.cause));
                    }
                    const err = Cause.squash(snapshotExit.cause);
                    const now = yield* DateTime.now;
                    deliverySnapshot = {
                      workspaceKind: request.workspace.kind,
                      ...(request.workspace.baseCommit !== undefined
                        ? { baseCommit: request.workspace.baseCommit }
                        : {}),
                      files: [],
                      totalBytes: 0,
                      truncated: false,
                      incompleteReason:
                        err instanceof WorkspaceError
                          ? err.message
                          : `Failed to collect delivery snapshot: ${String(err)}`,
                      capturedAt: DateTime.formatIso(now),
                    };
                  }
                }

                // 6. Synthesize final ExecuteRunOutcome, preserving already-observed terminal output
                // even if a stop raced right as the output landed.
                if (Exit.isSuccess(turnExit)) {
                  const outcome = turnExit.value;
                  const finalNativeSessionId = outcome.nativeSessionId ?? observedNativeSessionId;
                  const finalOutput = outcome.output ?? observedOutput;

                  if (outcome.status === 'completed' || finalOutput !== undefined) {
                    return {
                      status: 'completed',
                      ...(finalOutput !== undefined ? { output: finalOutput } : {}),
                      ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
                      ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                    } satisfies ExecuteRunOutcome;
                  }

                  return {
                    status: 'stopped',
                    ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
                    ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                  } satisfies ExecuteRunOutcome;
                }

                const squashed = Cause.squash(turnExit.cause);
                if (squashed instanceof DriverError) {
                  const finalNativeSessionId = squashed.nativeSessionId ?? observedNativeSessionId;
                  if (squashed.code === 'stopped') {
                    if (observedOutput !== undefined) {
                      return {
                        status: 'completed',
                        output: observedOutput,
                        ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
                        ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                      } satisfies ExecuteRunOutcome;
                    }
                    return {
                      status: 'stopped',
                      ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
                      ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                    } satisfies ExecuteRunOutcome;
                  }
                  if (squashed.phase === 'cleanup' && observedOutput !== undefined) {
                    return {
                      status: 'completed',
                      output: observedOutput,
                      ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
                      ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                    } satisfies ExecuteRunOutcome;
                  }
                  return {
                    status: 'failed',
                    ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
                    ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                    failure: {
                      phase: squashed.phase,
                      code: squashed.code,
                      message: squashed.message,
                    },
                  } satisfies ExecuteRunOutcome;
                }

                if (observedOutput !== undefined) {
                  return {
                    status: 'completed',
                    output: observedOutput,
                    ...(observedNativeSessionId !== undefined ? { nativeSessionId: observedNativeSessionId } : {}),
                    ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                  } satisfies ExecuteRunOutcome;
                }

                return {
                  status: 'failed',
                  ...(observedNativeSessionId !== undefined ? { nativeSessionId: observedNativeSessionId } : {}),
                  ...(deliverySnapshot !== undefined ? { deliverySnapshot } : {}),
                  failure: {
                    phase: 'execute',
                    code: 'driver_defect',
                    message: squashed instanceof Error ? squashed.message : String(squashed),
                  },
                } satisfies ExecuteRunOutcome;
              }).pipe(Effect.ensuring(toolTokens.revokeByRun(request.runId)));
            }).pipe(Effect.ensuring(Ref.update(runningCount, (n) => Math.max(0, n - 1))));
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activeRuns.delete(request.runId);
            }).pipe(Effect.andThen(toolTokens.revokeByRun(request.runId))),
          ),
        );
      });

      return Executor.of({
        executeRun,
        stopRun,
        activeRunCount: Ref.get(runningCount),
        maxConcurrent,
      });
    }),
  );

  static makeLayer(
    config: ExecutorConfigOptions,
  ): Layer.Layer<Executor, never, DriverRegistry | ProcessSupervisor | WorkspaceManager | ToolTokenRegistry> {
    return Executor.layer.pipe(Layer.provide(Layer.succeed(ExecutorConfig, config)));
  }
}
