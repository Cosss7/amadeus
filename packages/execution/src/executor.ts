import type { AgentExecutionConfig, WorkspaceKind } from '@amadeus/contract';
import { Cause, Context, Deferred, Effect, Exit, Layer, Ref, Semaphore } from 'effect';
import {
  DriverError,
  DriverRegistry,
  type DriverPhase,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverTurnOutcome,
  type DriverTurnRequest,
  type RouterToolInvoker,
  type WorkerToolInvoker,
} from './driver.ts';
import {
  ActiveProcessTracker,
  ProcessSupervisor,
  type ProcessTreeTracker,
  type TrackedProcessEntry,
} from './process-supervisor.ts';
import { ToolTokenRegistry } from './tool-tokens.ts';
import {
  acquireScopedWorkerInvocationFile,
  ensureWorkerCliShimBin,
  findEnvValue,
  prependPathEntry,
} from './worker-shim.ts';
import { WorkspaceError, WorkspaceManager } from './workspace-manager.ts';

export interface ExecutorConfigOptions {
  readonly maxConcurrent: number;
  readonly toolBaseUrl?: string | undefined;
  readonly cleanupRetryIntervalMs?: number | undefined;
  readonly cliEntryPath?: string | undefined;
}

export class ExecutorConfig extends Context.Service<ExecutorConfig, ExecutorConfigOptions>()(
  '@amadeus/execution/ExecutorConfig',
) {}

export interface ExecuteRunWorkspace {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
  readonly projectResolvedPath: string;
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
  readonly workerToolInvoker?: WorkerToolInvoker | undefined;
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
  readonly failure?: ExecuteRunFailure | undefined;
}

interface ActiveRunEntry {
  readonly stopSignal: Deferred.Deferred<void>;
  stopped: boolean;
}

interface RunProcessTrackerState {
  readonly runId: string;
  readonly trackedProcesses: Set<TrackedProcessEntry>;
  readonly lingeringProcesses: Set<TrackedProcessEntry>;
  readonly clearingMutex: Semaphore.Semaphore;
}

type TurnPhaseResult =
  | { readonly kind: 'early'; readonly outcome: ExecuteRunOutcome }
  | {
      readonly kind: 'turn_completed';
      readonly turnExit: Exit.Exit<DriverTurnOutcome, DriverError>;
      readonly observedNativeSessionId: string | undefined;
      readonly observedOutput: string | undefined;
      readonly trackerState: RunProcessTrackerState;
    };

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
    readonly hasUnconfirmedProcessTree?: ((runId: string) => Effect.Effect<boolean>) | undefined;
    readonly waitForProcessTreeCleared?: ((runId: string) => Effect.Effect<void>) | undefined;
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
      const unconfirmedRunTrackers = new Map<string, RunProcessTrackerState>();
      const runningCount = yield* Ref.make(0);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const state of unconfirmedRunTrackers.values()) {
            for (const tracked of state.trackedProcesses) {
              tracked.finalizeResources();
            }
            for (const tracked of state.lingeringProcesses) {
              tracked.finalizeResources();
            }
          }
          unconfirmedRunTrackers.clear();
        }),
      );

      const sweepClearedProcesses = (state: RunProcessTrackerState): Effect.Effect<void> =>
        Effect.gen(function* () {
          for (const tracked of [...state.trackedProcesses]) {
            const emptyExit = yield* Effect.exit(tracked.isTreeEmpty);
            if (Exit.isSuccess(emptyExit) && emptyExit.value) {
              tracked.finalizeResources();
              state.lingeringProcesses.delete(tracked);
              state.trackedProcesses.delete(tracked);
            } else {
              state.lingeringProcesses.add(tracked);
            }
          }
          if (state.trackedProcesses.size === 0 && state.lingeringProcesses.size === 0) {
            unconfirmedRunTrackers.delete(state.runId);
          }
        });

      const confirmRunProcessTreesCleared = (state: RunProcessTrackerState): Effect.Effect<void> =>
        state.clearingMutex.withPermits(1)(
          Effect.gen(function* () {
            yield* Effect.uninterruptible(sweepClearedProcesses(state));

            while (state.lingeringProcesses.size > 0) {
              for (const tracked of [...state.lingeringProcesses]) {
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
                    state.lingeringProcesses.delete(tracked);
                    state.trackedProcesses.delete(tracked);
                    continue;
                  }
                } else if (Cause.hasInterrupts(retryExit.cause)) {
                  return yield* Effect.failCause(interruptCauseOf(retryExit.cause));
                }
                yield* Effect.logWarning(
                  `Process tree for run "${state.runId}" (pid ${tracked.pid}) still active; retaining workspace/run lock and retrying cleanup`,
                );
              }
              if (state.trackedProcesses.size === 0 && state.lingeringProcesses.size === 0) {
                unconfirmedRunTrackers.delete(state.runId);
                break;
              }
              if (state.lingeringProcesses.size > 0) {
                yield* Effect.sleep(`${cleanupRetryIntervalMs} millis`);
              }
            }

            if (state.trackedProcesses.size === 0 && state.lingeringProcesses.size === 0) {
              unconfirmedRunTrackers.delete(state.runId);
            }
          }),
        );

      const hasUnconfirmedProcessTree = Effect.fn('Executor.hasUnconfirmedProcessTree')(function* (
        runId: string,
      ): Effect.fn.Return<boolean> {
        const state = unconfirmedRunTrackers.get(runId);
        if (state === undefined) {
          return false;
        }
        yield* Effect.uninterruptible(sweepClearedProcesses(state));
        return unconfirmedRunTrackers.has(runId);
      });

      const waitForProcessTreeCleared = Effect.fn('Executor.waitForProcessTreeCleared')(function* (
        runId: string,
      ): Effect.fn.Return<void> {
        const state = unconfirmedRunTrackers.get(runId);
        if (state === undefined) {
          return;
        }
        yield* confirmRunProcessTreesCleared(state);
      });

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

        return yield* Effect.gen(function* () {
          // Hold the Executor concurrency Semaphore ONLY for validation, driver turn execution,
          // and initial Scope teardown (5s graceful + force kill). Return the permit BEFORE
          // entering unbounded background cleanup retries so a D-state descendant in one project
          // never starves unrelated projects!
          const turnPhase: TurnPhaseResult = yield* Effect.scoped(
            Effect.gen(function* () {
              if (isStopped()) {
                return { kind: 'early' as const, outcome: makeStoppedOutcome() };
              }

              // Race ONLY permit acquisition against stopSignal using takeScoped so a permit can never leak on a race tie.
              const permitRace = yield* Effect.raceFirst(
                semaphore.takeScoped(1).pipe(Effect.as('acquired' as const)),
                Deferred.await(stopSignal).pipe(Effect.as('stopped' as const)),
              );
              if (permitRace === 'stopped' || isStopped()) {
                return { kind: 'early' as const, outcome: makeStoppedOutcome() };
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
                    kind: 'early' as const,
                    outcome: {
                      status: 'failed',
                      ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                      failure:
                        err instanceof DriverError
                          ? { phase: err.phase, code: err.code, message: err.message }
                          : { phase: 'prepare', code: 'driver_not_found', message: String(err) },
                    } satisfies ExecuteRunOutcome,
                  };
                }
                const driver = driverExit.value;

                if (!driverRegistry.isAvailable(driver.id, request.role)) {
                  const catalogEntry =
                    driverRegistry.catalog(request.role).find((item) => item.id === driver.id) ??
                    driver.catalog(request.role);
                  return {
                    kind: 'early' as const,
                    outcome: {
                      status: 'failed',
                      ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                      failure: {
                        phase: 'prepare',
                        code: 'driver_unavailable',
                        message:
                          catalogEntry.reason || `Driver "${driver.id}" is unavailable for role "${request.role}"`,
                      },
                    } satisfies ExecuteRunOutcome,
                  };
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
                    kind: 'early' as const,
                    outcome: {
                      status: 'failed',
                      ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                      failure:
                        err instanceof DriverError
                          ? { phase: err.phase, code: err.code, message: err.message }
                          : { phase: 'prepare', code: 'invalid_config', message: String(err) },
                    } satisfies ExecuteRunOutcome,
                  };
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
                        kind: 'early' as const,
                        outcome: {
                          status: 'failed',
                          ...(request.nativeSessionId !== undefined
                            ? { nativeSessionId: request.nativeSessionId }
                            : {}),
                          failure:
                            err instanceof WorkspaceError
                              ? { phase: 'prepare', code: err.code, message: err.message }
                              : { phase: 'prepare', code: 'workspace_corrupted', message: String(err) },
                        } satisfies ExecuteRunOutcome,
                      };
                    }
                    verifiedWorkerCwd = verifyExit.value.cwd;
                  } else if (request.cwd !== undefined && request.cwd.trim().length > 0) {
                    verifiedWorkerCwd = request.cwd;
                  } else {
                    return {
                      kind: 'early' as const,
                      outcome: {
                        status: 'failed',
                        ...(request.nativeSessionId !== undefined ? { nativeSessionId: request.nativeSessionId } : {}),
                        failure: {
                          phase: 'prepare',
                          code: 'invalid_config',
                          message: 'Worker runs require a verified workspace or working directory',
                        },
                      } satisfies ExecuteRunOutcome,
                    };
                  }
                }

                // Re-check stopSignal right before issuing credentials or launching driver.
                if (isStopped()) {
                  return { kind: 'early' as const, outcome: makeStoppedOutcome() };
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
                    return { kind: 'early' as const, outcome: makeStoppedOutcome() };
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

                  const trackerState: RunProcessTrackerState = {
                    runId: request.runId,
                    trackedProcesses: new Set<TrackedProcessEntry>(),
                    lingeringProcesses: new Set<TrackedProcessEntry>(),
                    clearingMutex: Semaphore.makeUnsafe(1),
                  };
                  const processTracker: ProcessTreeTracker = {
                    register: (tracked) => {
                      trackerState.trackedProcesses.add(tracked);
                      unconfirmedRunTrackers.set(request.runId, trackerState);
                    },
                    recordTerminationFailure: (tracked) => {
                      trackerState.trackedProcesses.add(tracked);
                      trackerState.lingeringProcesses.add(tracked);
                      unconfirmedRunTrackers.set(request.runId, trackerState);
                    },
                  };

                  // 4. Execute driver turn inside an inner Scope with ActiveProcessTracker attached.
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
                        let workerBinDir: string | undefined;
                        if (request.role === 'worker') {
                          workerBinDir = yield* ensureWorkerCliShimBin(
                            workspaceManager.workspaceStorageRoot,
                            config.cliEntryPath,
                          );
                          env['AMADEUS_RUN_ID'] = request.runId;
                          env['AMADEUS_THREAD_ID'] = request.threadId;
                          env['AMADEUS_PROJECT_ID'] = request.projectId;
                          const explicitPath =
                            request.env !== undefined ? findEnvValue(request.env, 'PATH') : undefined;
                          if (explicitPath !== undefined) {
                            for (const key of Object.keys(env)) {
                              if (key.toLowerCase() === 'path') {
                                delete env[key];
                              }
                            }
                            env['PATH'] = prependPathEntry(explicitPath, workerBinDir);
                          }
                          if (toolEndpoint !== undefined) {
                            const invocationFile = yield* acquireScopedWorkerInvocationFile(
                              workspaceManager.workspaceStorageRoot,
                              {
                                apiBaseUrl: toolEndpoint,
                                credential: grant.token,
                                runId: request.runId,
                                threadId: request.threadId,
                                projectId: request.projectId,
                              },
                            );
                            env['AMADEUS_INVOCATION_FILE'] = invocationFile;
                          }
                        }

                        const turnRequest: DriverTurnRequest = {
                          runId: request.runId,
                          role: request.role,
                          logicalSessionId: request.sessionId,
                          threadId: request.threadId,
                          cwd,
                          prompt: request.prompt,
                          executionConfig: request.executionConfig,
                          ...(request.nativeSessionId !== undefined
                            ? { nativeSessionId: request.nativeSessionId }
                            : {}),
                          ...(toolEndpoint !== undefined ? { toolEndpoint } : {}),
                          toolCredential: grant.token,
                          ...(workerBinDir !== undefined ? { workerBinDir } : {}),
                          ...(request.routerToolInvoker !== undefined
                            ? { routerToolInvoker: request.routerToolInvoker }
                            : {}),
                          ...(request.workerToolInvoker !== undefined
                            ? { workerToolInvoker: request.workerToolInvoker }
                            : {}),
                          env,
                        };

                        return yield* driver.executeTurn(turnRequest, wrappedCallbacks, stopSignal);
                      }),
                    ).pipe(Effect.provideService(ActiveProcessTracker, processTracker)),
                  );

                  // Revoke token immediately once the driver turn has ended, and sweep any processes
                  // that already exited cleanly during the inner Scope finalizer.
                  yield* toolTokens.revokeByRun(request.runId);
                  yield* Effect.uninterruptible(sweepClearedProcesses(trackerState));

                  return {
                    kind: 'turn_completed' as const,
                    turnExit,
                    observedNativeSessionId,
                    observedOutput,
                    trackerState,
                  };
                }).pipe(Effect.ensuring(toolTokens.revokeByRun(request.runId)));
              }).pipe(Effect.ensuring(Ref.update(runningCount, (n) => Math.max(0, n - 1))));
            }),
          );

          if (turnPhase.kind === 'early') {
            return turnPhase.outcome;
          }

          const { turnExit, observedNativeSessionId, observedOutput, trackerState } = turnPhase;

          // Propagate external fiber interruption immediately while retaining any still-active
          // trackerState in unconfirmedRunTrackers so Scheduler / waitForProcessTreeCleared can inspect it.
          if (Exit.isFailure(turnExit) && Cause.hasInterrupts(turnExit.cause)) {
            return yield* Effect.failCause(interruptCauseOf(turnExit.cause));
          }

          // 4b. Confirm every spawned process tree is genuinely empty AFTER returning the Semaphore permit.
          if (unconfirmedRunTrackers.has(request.runId)) {
            yield* confirmRunProcessTreesCleared(trackerState);
          }

          // 5. Synthesize final ExecuteRunOutcome, preserving already-observed terminal output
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
              } satisfies ExecuteRunOutcome;
            }

            return {
              status: 'stopped',
              ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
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
                } satisfies ExecuteRunOutcome;
              }
              return {
                status: 'stopped',
                ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
              } satisfies ExecuteRunOutcome;
            }
            if (squashed.phase === 'cleanup' && observedOutput !== undefined) {
              return {
                status: 'completed',
                output: observedOutput,
                ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
              } satisfies ExecuteRunOutcome;
            }
            return {
              status: 'failed',
              ...(finalNativeSessionId !== undefined ? { nativeSessionId: finalNativeSessionId } : {}),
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
            } satisfies ExecuteRunOutcome;
          }

          return {
            status: 'failed',
            ...(observedNativeSessionId !== undefined ? { nativeSessionId: observedNativeSessionId } : {}),
            failure: {
              phase: 'execute',
              code: 'driver_defect',
              message: squashed instanceof Error ? squashed.message : String(squashed),
            },
          } satisfies ExecuteRunOutcome;
        }).pipe(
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
        hasUnconfirmedProcessTree,
        waitForProcessTreeCleared,
      });
    }),
  );

  static makeLayer(
    config: ExecutorConfigOptions,
  ): Layer.Layer<Executor, never, DriverRegistry | ProcessSupervisor | WorkspaceManager | ToolTokenRegistry> {
    return Executor.layer.pipe(Layer.provide(Layer.succeed(ExecutorConfig, config)));
  }
}
