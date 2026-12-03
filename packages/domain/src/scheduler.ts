import {
  DriverError,
  DriverRegistry,
  Executor,
  WorkspaceError,
  WorkspaceManager,
  type RouterToolInvoker,
  type ToolTokenGrant,
  type WorkerToolInvoker,
} from '@amadeus/execution';
import { Cause, Context, DateTime, Effect, Exit, Fiber, Layer, Option, Ref, Result, Scope, Semaphore } from 'effect';
import { makeSchedulerSignal, SchedulerConfig, SchedulerWakeup } from './config.ts';
import { AmadeusDb } from './db/transactor.ts';
import { newRunId, nowIso } from './ids.ts';
import {
  getPostRevisionSnapshotTx,
  isTerminalWorkState,
  loadCurrentProjectDirectoryRowTx,
  loadMaxPostRevisionsTx,
  loadMentionableTargetsTx,
  loadProjectDirectoryBindingByIdTx,
  loadProjectRowTx,
  loadThreadRowTx,
  parseExecutionConfigJson,
  parseWorkerContextSelectionJson,
  publishRunTerminalReplyTx,
  type PostRow,
  type ProjectDirectoryBindingRow,
  type RunRow,
  type RunStatus,
  type SessionRow,
  type ThreadAgentRow,
  type ThreadWorkspaceRow,
  type WorkerInitialContextRow,
  type WorkRow,
} from './internal/store.ts';
import type { MentionableTargets } from './mentions.ts';
import {
  renderRouterTurnPrompt,
  renderWorkerCorrectionPrompt,
  renderWorkerFirstTurnPrompt,
  renderWorkerFollowUpTurnPromptWithBudget,
  renderWorkerPreparationPrompt,
  type PromptPostData,
} from './prompts.ts';
import { RunMentionTargets } from './run-targets.ts';
import { makeToolsOperations } from './tools.ts';

export const SHUTDOWN_INTERRUPTED_MESSAGE = '服务停机导致执行中断，已保留会话进度并释放占用' as const;

export interface SchedulerShutdownOptions {
  readonly timeoutMs?: number | undefined;
}

export interface SchedulerInterface {
  readonly notify: Effect.Effect<void>;
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly pause: Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
  readonly shutdown: (options?: SchedulerShutdownOptions) => Effect.Effect<void>;
  readonly tickOnce: Effect.Effect<void>;
}

interface ClaimedRunPayload {
  readonly runId: string;
  readonly work: WorkRow;
  readonly projectId: string;
  readonly session: SessionRow;
  readonly workspace?: {
    readonly id: string;
    readonly kind: 'git_worktree' | 'directory';
    readonly cwd: string;
    readonly baseCommit?: string | undefined;
    readonly projectResolvedPath: string;
  };
  readonly prompt: string;
  readonly deliveredPostIds: ReadonlyArray<string>;
  readonly mentionableTargets: MentionableTargets;
}

function interruptCauseOf(cause: Cause.Cause<unknown>): Cause.Cause<never> {
  const found = Cause.findInterrupt(cause);
  return found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt();
}

function canonicalOwnershipPath(resolvedPath: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? resolvedPath.toLowerCase() : resolvedPath;
}

function summarizeCauseMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message;
  }
  const text = String(squashed).trim();
  return text.length > 0 ? text : fallback;
}

export class Scheduler extends Context.Service<Scheduler, SchedulerInterface>()('@amadeus/domain/Scheduler') {
  static readonly layer = Layer.effect(
    Scheduler,
    Effect.gen(function* () {
      const db = yield* AmadeusDb;
      const driverRegistry = yield* DriverRegistry;
      const executor = yield* Executor;
      const workspaceManager = yield* WorkspaceManager;
      const config = yield* SchedulerConfig;
      const runTargets = yield* RunMentionTargets;

      const signal = yield* makeSchedulerSignal;
      const tickMutex = yield* Semaphore.make(1);
      const drainingRef = yield* Ref.make(false);
      const shuttingDownRef = yield* Ref.make(false);
      const activeRunIds = new Set<string>();

      // Internal Scope owned by this Scheduler layer to host forked background work fibers.
      const parentScope = yield* Scope.Scope;
      const fiberScope = yield* Scope.fork(parentScope);
      const inFlightFibers = new Set<Fiber.Fiber<void, never>>();

      const tools = makeToolsOperations(db, {
        wakeup: { notify: signal.notify },
        runTargets,
        workerPrepTimeoutMs: config.workerPrepTimeoutMs,
      });

      const trackFiber = (effect: Effect.Effect<void>): Effect.Effect<void> =>
        Effect.gen(function* () {
          let fiberRef: Fiber.Fiber<void, never> | undefined;
          let finished = false;
          const wrapped = effect.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause) ? Effect.void : Effect.logError('Scheduler background fiber failed', cause),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                finished = true;
                if (fiberRef !== undefined) {
                  inFlightFibers.delete(fiberRef);
                }
              }),
            ),
          );
          const fiber = yield* Effect.forkIn(wrapped, fiberScope);
          fiberRef = fiber;
          if (!finished) {
            inFlightFibers.add(fiber);
          }
        });

      const scheduleBackgroundProcessTreeRelease = (runId: string): Effect.Effect<void> =>
        trackFiber(
          Effect.gen(function* () {
            if (executor.waitForProcessTreeCleared !== undefined) {
              yield* executor.waitForProcessTreeCleared(runId);
            }
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const releasedNow = yield* nowIso;
                yield* db
                  .transact((tx) =>
                    Effect.gen(function* () {
                      const rows = yield* tx.sql<{ readonly thread_id: string; readonly released_at: string | null }>`
                        SELECT thread_id, released_at FROM runs WHERE id = ${runId}
                      `;
                      const row = rows[0];
                      if (row === undefined || row.released_at !== null) {
                        return;
                      }
                      yield* tx.sql`
                        UPDATE runs
                        SET released_at = ${releasedNow},
                            updated_at = ${releasedNow}
                        WHERE id = ${runId} AND released_at IS NULL
                      `;
                      yield* tx.notify({ threads: true, threadIds: [row.thread_id] });
                    }),
                  )
                  .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
                yield* signal.notify;
              }),
            );
          }),
        );

      // ---------------------------------------------------------------------
      // Phase 1: Project Directory Verification
      // ---------------------------------------------------------------------

      const processQueuedProjectDirectories = Effect.gen(function* () {
        if (yield* Ref.get(drainingRef)) {
          return;
        }

        const queuedBindings = yield* db.sql<ProjectDirectoryBindingRow>`
          SELECT id, project_id, requested_path, resolved_path, is_git, state,
                 failure_code, failure_message, is_current, created_at, updated_at
          FROM project_directory_bindings
          WHERE state = 'queued' AND is_current = 1
          ORDER BY created_at ASC, rowid ASC
        `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

        for (const binding of queuedBindings) {
          if (yield* Ref.get(drainingRef)) {
            break;
          }

          const now = yield* nowIso;
          const claimed = yield* db
            .transact((tx) =>
              Effect.gen(function* () {
                const check = yield* tx.sql<{ readonly id: string }>`
                  SELECT id FROM project_directory_bindings
                  WHERE id = ${binding.id} AND state = 'queued' AND is_current = 1
                `;
                if (check[0] === undefined) {
                  return false;
                }
                yield* tx.sql`
                  UPDATE project_directory_bindings
                  SET state = 'preparing', updated_at = ${now}
                  WHERE id = ${binding.id}
                `;
                yield* tx.notify({ directory: true });
                return true;
              }),
            )
            .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

          if (!claimed) {
            continue;
          }

          yield* trackFiber(
            Effect.gen(function* () {
              const verifyExit = yield* Effect.exit(workspaceManager.verifyAuthorizedDirectory(binding.requested_path));
              const finishedAt = yield* nowIso;

              if (Exit.isSuccess(verifyExit)) {
                const verified = verifyExit.value;
                yield* db
                  .transact((tx) =>
                    Effect.gen(function* () {
                      // Re-check whether this binding is still the current binding for the project.
                      // A stale superseded binding must never mutate project_directory_ownership or
                      // notify unfixed queued workspaces.
                      const currentRows = yield* tx.sql<{ readonly is_current: number }>`
                        SELECT is_current FROM project_directory_bindings WHERE id = ${binding.id}
                      `;
                      const isStillCurrent = currentRows[0]?.is_current === 1;

                      if (!isStillCurrent) {
                        yield* tx.sql`
                          UPDATE project_directory_bindings
                          SET state = 'ready',
                              resolved_path = ${verified.resolvedPath},
                              is_git = ${verified.isGit ? 1 : 0},
                              failure_code = ${null},
                              failure_message = ${null},
                              updated_at = ${finishedAt}
                          WHERE id = ${binding.id}
                        `;
                        return;
                      }

                      // Enforce unique resolved directory ownership across projects
                      // using canonical platform path keys (case-insensitive on Windows/macOS).
                      const targetKey = canonicalOwnershipPath(verified.resolvedPath);
                      const allOwners = yield* tx.sql<{ readonly project_id: string; readonly resolved_path: string }>`
                        SELECT project_id, resolved_path
                        FROM project_directory_ownership
                      `;

                      const conflictingOwner = allOwners.find(
                        (o) =>
                          canonicalOwnershipPath(o.resolved_path) === targetKey && o.project_id !== binding.project_id,
                      );
                      const unfixedThreads = yield* tx.sql<{ readonly thread_id: string }>`
                        SELECT thread_id FROM thread_workspaces
                        WHERE project_id = ${binding.project_id}
                          AND state = 'queued'
                          AND directory_binding_id IS NULL
                      `;
                      const affectedThreadIds = unfixedThreads.map((t) => t.thread_id);

                      if (conflictingOwner !== undefined) {
                        yield* tx.sql`
                          UPDATE project_directory_bindings
                          SET state = 'failed',
                              resolved_path = ${null},
                              is_git = ${null},
                              failure_code = 'directory_already_owned',
                              failure_message = ${`Directory "${verified.resolvedPath}" is already bound to another project (${conflictingOwner.project_id})`},
                              updated_at = ${finishedAt}
                          WHERE id = ${binding.id}
                        `;
                        yield* tx.notify({
                          directory: true,
                          ...(affectedThreadIds.length > 0 ? { threads: true, threadIds: affectedThreadIds } : {}),
                        });
                        return;
                      }

                      // Retain ownership rows referenced by fixed thread_workspaces OR matching this new binding.
                      const fixedPaths = yield* tx.sql<{ readonly resolved_path: string }>`
                        SELECT pdb.resolved_path
                        FROM thread_workspaces tw
                        JOIN project_directory_bindings pdb ON pdb.id = tw.directory_binding_id
                        WHERE tw.project_id = ${binding.project_id}
                          AND pdb.resolved_path IS NOT NULL
                      `;
                      const retainedKeys = new Set<string>([
                        targetKey,
                        ...fixedPaths.map((row) => canonicalOwnershipPath(row.resolved_path)),
                      ]);

                      const ownRows = allOwners.filter((o) => o.project_id === binding.project_id);
                      for (const row of ownRows) {
                        const rowKey = canonicalOwnershipPath(row.resolved_path);
                        if (!retainedKeys.has(rowKey)) {
                          yield* tx.sql`
                            DELETE FROM project_directory_ownership
                            WHERE resolved_path = ${row.resolved_path} AND project_id = ${binding.project_id}
                          `;
                        }
                      }

                      const matchingOwnRows = ownRows.filter(
                        (row) => canonicalOwnershipPath(row.resolved_path) === targetKey,
                      );
                      if (matchingOwnRows.length === 0) {
                        yield* tx.sql`
                          INSERT INTO project_directory_ownership (resolved_path, project_id, created_at)
                          VALUES (${verified.resolvedPath}, ${binding.project_id}, ${finishedAt})
                          ON CONFLICT(resolved_path) DO UPDATE SET project_id = excluded.project_id
                        `;
                      } else if (!matchingOwnRows.some((row) => row.resolved_path === verified.resolvedPath)) {
                        const [firstMatch, ...extras] = matchingOwnRows;
                        for (const extra of extras) {
                          yield* tx.sql`
                            DELETE FROM project_directory_ownership
                            WHERE resolved_path = ${extra.resolved_path} AND project_id = ${binding.project_id}
                          `;
                        }
                        if (firstMatch !== undefined) {
                          yield* tx.sql`
                            UPDATE project_directory_ownership
                            SET resolved_path = ${verified.resolvedPath}
                            WHERE resolved_path = ${firstMatch.resolved_path} AND project_id = ${binding.project_id}
                          `;
                        }
                      }

                      yield* tx.sql`
                        UPDATE project_directory_bindings
                        SET state = 'ready',
                            resolved_path = ${verified.resolvedPath},
                            is_git = ${verified.isGit ? 1 : 0},
                            failure_code = ${null},
                            failure_message = ${null},
                            updated_at = ${finishedAt}
                        WHERE id = ${binding.id}
                      `;

                      yield* tx.notify({
                        directory: true,
                        ...(affectedThreadIds.length > 0 ? { threads: true, threadIds: affectedThreadIds } : {}),
                      });
                    }),
                  )
                  .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
              } else {
                if (Cause.hasInterrupts(verifyExit.cause)) {
                  return yield* Effect.failCause(interruptCauseOf(verifyExit.cause));
                }
                const squashed = Cause.squash(verifyExit.cause);
                const code = squashed instanceof WorkspaceError ? squashed.code : 'io_failed';
                const message = squashed instanceof Error ? squashed.message : String(squashed);

                yield* db
                  .transact((tx) =>
                    Effect.gen(function* () {
                      const currentRows = yield* tx.sql<{ readonly is_current: number }>`
                        SELECT is_current FROM project_directory_bindings WHERE id = ${binding.id}
                      `;
                      const isStillCurrent = currentRows[0]?.is_current === 1;

                      yield* tx.sql`
                        UPDATE project_directory_bindings
                        SET state = 'failed',
                            failure_code = ${code},
                            failure_message = ${message},
                            updated_at = ${finishedAt}
                        WHERE id = ${binding.id}
                      `;

                      if (!isStillCurrent) {
                        return;
                      }

                      const unfixedThreads = yield* tx.sql<{ readonly thread_id: string }>`
                        SELECT thread_id FROM thread_workspaces
                        WHERE project_id = ${binding.project_id}
                          AND state = 'queued'
                          AND directory_binding_id IS NULL
                      `;
                      const affectedThreadIds = unfixedThreads.map((t) => t.thread_id);

                      yield* tx.notify({
                        directory: true,
                        ...(affectedThreadIds.length > 0 ? { threads: true, threadIds: affectedThreadIds } : {}),
                      });
                    }),
                  )
                  .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
              }

              yield* signal.notify;
            }).pipe(
              Effect.onExit((exit) => {
                if (Exit.isSuccess(exit)) {
                  return Effect.void;
                }
                const interrupted = Cause.hasInterrupts(exit.cause);
                const message = summarizeCauseMessage(
                  exit.cause,
                  'Unexpected error during project directory verification',
                );
                return Effect.uninterruptible(
                  Effect.gen(function* () {
                    const fallbackAt = yield* nowIso;
                    yield* db.transact((tx) =>
                      Effect.gen(function* () {
                        const rows = yield* tx.sql<{ readonly state: string; readonly is_current: number }>`
                          SELECT state, is_current FROM project_directory_bindings WHERE id = ${binding.id}
                        `;
                        if (rows[0]?.state !== 'preparing') {
                          return;
                        }
                        if (interrupted) {
                          yield* tx.sql`
                            UPDATE project_directory_bindings
                            SET state = 'queued', updated_at = ${fallbackAt}
                            WHERE id = ${binding.id} AND state = 'preparing'
                          `;
                        } else {
                          yield* tx.sql`
                            UPDATE project_directory_bindings
                            SET state = 'failed',
                                failure_code = 'internal_error',
                                failure_message = ${message},
                                updated_at = ${fallbackAt}
                            WHERE id = ${binding.id} AND state = 'preparing'
                          `;
                        }
                        if (rows[0].is_current === 1) {
                          yield* tx.notify({ directory: true });
                        }
                      }),
                    );
                    yield* signal.notify;
                  }).pipe(
                    Effect.catchCause((fallbackCause) =>
                      Effect.logError(
                        `Directory verification fallback convergence failed for binding "${binding.id}": ${summarizeCauseMessage(fallbackCause, 'unknown')}`,
                      ),
                    ),
                  ),
                );
              }),
            ),
          );
        }
      });

      // ---------------------------------------------------------------------
      // Phase 2: Thread Workspace Preparation (independent of Executor semaphore)
      // ---------------------------------------------------------------------

      const processQueuedThreadWorkspaces = Effect.gen(function* () {
        if (yield* Ref.get(drainingRef)) {
          return;
        }

        const queuedWorkspaces = yield* db.sql<ThreadWorkspaceRow>`
          SELECT id, thread_id, project_id, directory_binding_id, command_id, state,
                 kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
          FROM thread_workspaces
          WHERE state = 'queued'
          ORDER BY created_at ASC, rowid ASC
        `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

        for (const ws of queuedWorkspaces) {
          if (yield* Ref.get(drainingRef)) {
            break;
          }

          const now = yield* nowIso;
          const claimed = yield* db
            .transact((tx) =>
              Effect.gen(function* () {
                const freshRows = yield* tx.sql<ThreadWorkspaceRow>`
                  SELECT id, thread_id, project_id, directory_binding_id, command_id, state,
                         kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
                  FROM thread_workspaces
                  WHERE id = ${ws.id} AND state = 'queued'
                `;
                const fresh = freshRows[0];
                if (fresh === undefined) {
                  return undefined;
                }

                const binding =
                  fresh.directory_binding_id !== null
                    ? yield* loadProjectDirectoryBindingByIdTx(tx.sql, fresh.directory_binding_id)
                    : yield* loadCurrentProjectDirectoryRowTx(tx.sql, fresh.project_id);

                if (binding === undefined || binding.state !== 'ready' || binding.resolved_path === null) {
                  return undefined;
                }

                // Fix directory_binding_id once dispatched against a verified project directory.
                yield* tx.sql`
                  UPDATE thread_workspaces
                  SET state = 'preparing',
                      directory_binding_id = ${binding.id},
                      updated_at = ${now}
                  WHERE id = ${fresh.id}
                `;
                yield* tx.notify({ threads: true, threadIds: [fresh.thread_id] });

                return { workspace: fresh, binding };
              }),
            )
            .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

          if (claimed === undefined) {
            continue;
          }

          yield* trackFiber(
            Effect.gen(function* () {
              const { workspace, binding } = claimed;
              const resolvedPath = binding.resolved_path!;
              const prepareExit = yield* Effect.exit(
                workspaceManager.prepareThreadWorkspace({
                  threadId: workspace.thread_id,
                  projectResolvedPath: resolvedPath,
                  isGit: binding.is_git === 1,
                  ...(workspace.kind !== null && workspace.cwd !== null
                    ? {
                        existing: {
                          kind: workspace.kind,
                          cwd: workspace.cwd,
                          ...(workspace.base_commit !== null ? { baseCommit: workspace.base_commit } : {}),
                          projectResolvedPath: resolvedPath,
                        },
                      }
                    : {}),
                }),
              );

              const finishedAt = yield* nowIso;
              if (Exit.isSuccess(prepareExit)) {
                const prepared = prepareExit.value;
                yield* db
                  .transact((tx) =>
                    Effect.gen(function* () {
                      yield* tx.sql`
                        UPDATE thread_workspaces
                        SET state = 'ready',
                            kind = ${prepared.kind},
                            cwd = ${prepared.cwd},
                            base_commit = ${prepared.baseCommit ?? null},
                            failure_code = ${null},
                            failure_message = ${null},
                            updated_at = ${finishedAt}
                        WHERE id = ${workspace.id}
                      `;
                      yield* tx.notify({ threads: true, threadIds: [workspace.thread_id] });
                    }),
                  )
                  .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
              } else {
                if (Cause.hasInterrupts(prepareExit.cause)) {
                  return yield* Effect.failCause(interruptCauseOf(prepareExit.cause));
                }
                const squashed = Cause.squash(prepareExit.cause);
                const code = squashed instanceof WorkspaceError ? squashed.code : 'io_failed';
                const message = squashed instanceof Error ? squashed.message : String(squashed);

                yield* db
                  .transact((tx) =>
                    Effect.gen(function* () {
                      yield* tx.sql`
                        UPDATE thread_workspaces
                        SET state = 'failed',
                            failure_code = ${code},
                            failure_message = ${message},
                            updated_at = ${finishedAt}
                        WHERE id = ${workspace.id}
                      `;
                      yield* tx.notify({ threads: true, threadIds: [workspace.thread_id] });
                    }),
                  )
                  .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
              }

              yield* signal.notify;
            }).pipe(
              Effect.onExit((exit) => {
                if (Exit.isSuccess(exit)) {
                  return Effect.void;
                }
                const interrupted = Cause.hasInterrupts(exit.cause);
                const message = summarizeCauseMessage(exit.cause, 'Unexpected error during workspace preparation');
                return Effect.uninterruptible(
                  Effect.gen(function* () {
                    const fallbackAt = yield* nowIso;
                    yield* db.transact((tx) =>
                      Effect.gen(function* () {
                        const rows = yield* tx.sql<{ readonly state: string }>`
                          SELECT state FROM thread_workspaces WHERE id = ${claimed.workspace.id}
                        `;
                        if (rows[0]?.state !== 'preparing') {
                          return;
                        }
                        if (interrupted) {
                          yield* tx.sql`
                            UPDATE thread_workspaces
                            SET state = 'queued', updated_at = ${fallbackAt}
                            WHERE id = ${claimed.workspace.id} AND state = 'preparing'
                          `;
                        } else {
                          yield* tx.sql`
                            UPDATE thread_workspaces
                            SET state = 'failed',
                                failure_code = 'internal_error',
                                failure_message = ${message},
                                updated_at = ${fallbackAt}
                            WHERE id = ${claimed.workspace.id} AND state = 'preparing'
                          `;
                        }
                        yield* tx.notify({ threads: true, threadIds: [claimed.workspace.thread_id] });
                      }),
                    );
                    yield* signal.notify;
                  }).pipe(
                    Effect.catchCause((fallbackCause) =>
                      Effect.logError(
                        `Workspace preparation fallback convergence failed for workspace "${claimed.workspace.id}": ${summarizeCauseMessage(fallbackCause, 'unknown')}`,
                      ),
                    ),
                  ),
                );
              }),
            ),
          );
        }
      });

      // ---------------------------------------------------------------------
      // Phase 3: Worker Initial Context Resolution & Timeout Fallback
      // ---------------------------------------------------------------------

      const processWorkerInitialContexts = Effect.gen(function* () {
        const nowInstant = yield* DateTime.now;
        const now = DateTime.formatIso(nowInstant);

        const runIdsToStop = yield* db
          .transact((tx) =>
            Effect.gen(function* () {
              const stopRunIds: Array<string> = [];
              const unresolved = yield* tx.sql<WorkerInitialContextRow>`
                SELECT work_id, preparation_work_id, deadline_at, selection_json, resolved_at
                FROM worker_initial_contexts
                WHERE resolved_at IS NULL
              `;

              for (const ctx of unresolved) {
                const primaryRows = yield* tx.sql<WorkRow>`
                  SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                         stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                  FROM works
                  WHERE id = ${ctx.work_id}
                `;
                const primary = primaryRows[0];
                if (primary === undefined || isTerminalWorkState(primary.state)) {
                  yield* tx.sql`
                    UPDATE worker_initial_contexts
                    SET resolved_at = ${now}, selection_json = COALESCE(selection_json, '{}')
                    WHERE work_id = ${ctx.work_id} AND resolved_at IS NULL
                  `;
                  continue;
                }

                if (ctx.preparation_work_id === null) {
                  yield* tx.sql`
                    UPDATE worker_initial_contexts
                    SET resolved_at = ${now}, selection_json = COALESCE(selection_json, '{}')
                    WHERE work_id = ${ctx.work_id} AND resolved_at IS NULL
                  `;
                  continue;
                }

                const prepRows = yield* tx.sql<WorkRow>`
                  SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                         stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                  FROM works
                  WHERE id = ${ctx.preparation_work_id}
                `;
                const prep = prepRows[0];
                if (prep === undefined) {
                  yield* tx.sql`
                    UPDATE worker_initial_contexts
                    SET resolved_at = ${now}, selection_json = COALESCE(selection_json, '{}')
                    WHERE work_id = ${ctx.work_id} AND resolved_at IS NULL
                  `;
                  continue;
                }

                const activePrepRuns = yield* tx.sql<{ readonly id: string }>`
                  SELECT id FROM runs WHERE work_id = ${prep.id} AND released_at IS NULL
                `;
                const activePrepRun = activePrepRuns[0];

                // Case 1: Preparation work is terminal and has no unreleased run.
                if (isTerminalWorkState(prep.state) && activePrepRun === undefined) {
                  yield* tx.sql`
                    UPDATE worker_initial_contexts
                    SET resolved_at = ${now}, selection_json = COALESCE(selection_json, '{}')
                    WHERE work_id = ${ctx.work_id} AND resolved_at IS NULL
                  `;
                  continue;
                }

                // Case 2: Preparation work is still queued, but Christina's driver is unavailable.
                if (prep.state === 'queued' && activePrepRun === undefined) {
                  const prepSessions = yield* tx.sql<{ readonly driver_id: string }>`
                    SELECT driver_id FROM sessions WHERE id = ${prep.session_id}
                  `;
                  const driverId = prepSessions[0]?.driver_id;
                  if (driverId !== undefined && !driverRegistry.isAvailable(driverId, 'router')) {
                    yield* tx.sql`
                      UPDATE works
                      SET state = 'failed',
                          diagnostic_phase = 'prepare',
                          diagnostic_message = ${`Router driver "${driverId}" is unavailable; falling back to triggering post`},
                          updated_at = ${now}
                      WHERE id = ${prep.id}
                    `;
                    yield* tx.sql`
                      UPDATE worker_initial_contexts
                      SET resolved_at = ${now}, selection_json = COALESCE(selection_json, '{}')
                      WHERE work_id = ${ctx.work_id} AND resolved_at IS NULL
                    `;
                    yield* tx.notify({ threads: true, threadIds: [primary.thread_id] });
                    continue;
                  }
                }

                // Case 3: Deadline reached! Stop running preparation (if any) and fall back to triggering post.
                if (ctx.deadline_at !== null) {
                  const deadlineOption = DateTime.make(ctx.deadline_at);
                  if (
                    Option.isSome(deadlineOption) &&
                    DateTime.isGreaterThanOrEqualTo(nowInstant, deadlineOption.value)
                  ) {
                    if (activePrepRun !== undefined) {
                      yield* tx.sql`
                        UPDATE works
                        SET state = 'stopping',
                            stop_requested_at = COALESCE(stop_requested_at, ${now}),
                            diagnostic_phase = 'prepare',
                            diagnostic_message = 'Worker context preparation timed out; falling back to triggering post',
                            updated_at = ${now}
                        WHERE id = ${prep.id}
                      `;
                      stopRunIds.push(activePrepRun.id);
                    } else {
                      yield* tx.sql`
                        UPDATE works
                        SET state = 'cancelled',
                            stop_requested_at = COALESCE(stop_requested_at, ${now}),
                            diagnostic_phase = 'prepare',
                            diagnostic_message = 'Worker context preparation timed out; falling back to triggering post',
                            updated_at = ${now}
                        WHERE id = ${prep.id} AND state = 'queued'
                      `;
                    }

                    yield* tx.sql`
                      UPDATE worker_initial_contexts
                      SET resolved_at = ${now}, selection_json = COALESCE(selection_json, '{}')
                      WHERE work_id = ${ctx.work_id} AND resolved_at IS NULL
                    `;
                    yield* tx.notify({ threads: true, threadIds: [primary.thread_id] });
                  }
                }
              }

              return stopRunIds;
            }),
          )
          .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

        for (const runId of runIdsToStop) {
          yield* executor.stopRun(runId);
        }
      });

      // ---------------------------------------------------------------------
      // Phase 4: Claim & Execute Eligible Works
      // ---------------------------------------------------------------------

      const executeClaimedRun = (claimed: ClaimedRunPayload): Effect.Effect<void> =>
        Effect.gen(function* () {
          const { runId, work, projectId, session, workspace, prompt, deliveredPostIds, mentionableTargets } = claimed;
          const role = work.kind === 'worker' ? 'worker' : 'router';
          const execConfig = parseExecutionConfigJson(session.config_json);

          runTargets.set(runId, mentionableTargets);

          const settleIfStoppedBeforeExecute = (): Effect.Effect<boolean> =>
            Effect.gen(function* () {
              const stoppedAt = yield* nowIso;
              return yield* db
                .transact((tx) =>
                  Effect.gen(function* () {
                    const workRows = yield* tx.sql<{
                      readonly state: WorkRow['state'];
                      readonly stop_requested_at: string | null;
                    }>`
                      SELECT state, stop_requested_at FROM works WHERE id = ${work.id}
                    `;
                    const currentWork = workRows[0];
                    if (
                      currentWork === undefined ||
                      (currentWork.stop_requested_at === null && currentWork.state !== 'stopping')
                    ) {
                      return false;
                    }

                    yield* tx.sql`
                      UPDATE runs
                      SET status = 'stopped',
                          failure_code = 'stopped',
                          failure_message = 'Stopped by user before run execution',
                          released_at = ${stoppedAt},
                          updated_at = ${stoppedAt}
                      WHERE id = ${runId} AND released_at IS NULL
                    `;
                    yield* tx.sql`
                      UPDATE works
                      SET state = 'cancelled',
                          diagnostic_phase = 'stop',
                          diagnostic_message = 'Stopped by user before run execution',
                          updated_at = ${stoppedAt}
                      WHERE id = ${work.id}
                    `;
                    if (work.kind === 'worker_preparation') {
                      yield* tx.sql`
                        UPDATE worker_initial_contexts
                        SET resolved_at = COALESCE(resolved_at, ${stoppedAt}),
                            selection_json = COALESCE(selection_json, '{}')
                        WHERE preparation_work_id = ${work.id}
                      `;
                    }
                    yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                    return true;
                  }),
                )
                .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
            });

          const settleIfShuttingDownBeforeExecute = (): Effect.Effect<boolean> =>
            Effect.gen(function* () {
              if (!(yield* Ref.get(shuttingDownRef))) {
                return false;
              }
              const interruptedAt = yield* nowIso;
              return yield* db
                .transact((tx) =>
                  Effect.gen(function* () {
                    const runRows = yield* tx.sql<RunRow>`
                      SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                             native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                             published_post_id, released_at, created_at, updated_at
                      FROM runs
                      WHERE id = ${runId}
                    `;
                    const currentRun = runRows[0];
                    if (currentRun === undefined || currentRun.released_at !== null) {
                      return true;
                    }

                    const workRows = yield* tx.sql<WorkRow>`
                      SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                             stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                      FROM works
                      WHERE id = ${work.id}
                    `;
                    const currentWork = workRows[0];
                    if (currentWork === undefined) {
                      return true;
                    }
                    if (currentWork.stop_requested_at !== null || currentWork.state === 'stopping') {
                      return false;
                    }

                    if (currentRun.failure_code === 'publish_validation_failed') {
                      const failedValidationRows = yield* tx.sql<{ readonly count: number }>`
                        SELECT COUNT(*) AS count
                        FROM runs
                        WHERE work_id = ${work.id}
                          AND failure_code = 'publish_validation_failed'
                      `;
                      const failedCount = failedValidationRows[0]?.count ?? 1;
                      const validationMsg = currentRun.failure_message ?? 'Final reply failed validation';
                      const nextState =
                        currentWork.kind === 'worker' && failedCount <= config.maxPublishRetries
                          ? 'correcting'
                          : 'failed';
                      yield* tx.sql`
                        UPDATE runs
                        SET status = 'failed',
                            failure_code = 'publish_validation_failed',
                            failure_message = ${validationMsg},
                            released_at = ${interruptedAt},
                            updated_at = ${interruptedAt}
                        WHERE id = ${runId} AND released_at IS NULL
                      `;
                      yield* tx.sql`
                        UPDATE works
                        SET state = ${nextState},
                            diagnostic_phase = 'publish',
                            diagnostic_message = ${validationMsg},
                            updated_at = ${interruptedAt}
                        WHERE id = ${work.id}
                      `;
                      yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                      return true;
                    }

                    const priorValidationFailures = yield* tx.sql<{ readonly count: number }>`
                      SELECT COUNT(*) AS count
                      FROM runs
                      WHERE work_id = ${work.id}
                        AND failure_code = 'publish_validation_failed'
                    `;
                    const hasPriorValidationFailure = (priorValidationFailures[0]?.count ?? 0) > 0;
                    const nextWorkState = hasPriorValidationFailure ? 'correcting' : 'queued';
                    const diagPhase = hasPriorValidationFailure ? (currentWork.diagnostic_phase ?? 'publish') : null;
                    const diagMessage = hasPriorValidationFailure ? currentWork.diagnostic_message : null;

                    yield* tx.sql`
                      UPDATE runs
                      SET status = 'interrupted',
                          failure_code = 'interrupted',
                          failure_message = ${SHUTDOWN_INTERRUPTED_MESSAGE},
                          released_at = ${interruptedAt},
                          updated_at = ${interruptedAt}
                      WHERE id = ${runId} AND released_at IS NULL
                    `;
                    yield* tx.sql`
                      UPDATE works
                      SET state = ${nextWorkState},
                          diagnostic_phase = ${diagPhase},
                          diagnostic_message = ${diagMessage},
                          updated_at = ${interruptedAt}
                      WHERE id = ${work.id}
                    `;
                    yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                    return true;
                  }),
                )
                .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
            });

          return yield* Effect.gen(function* () {
            if (yield* settleIfStoppedBeforeExecute()) {
              return;
            }
            if (yield* settleIfShuttingDownBeforeExecute()) {
              return;
            }

            const executeWorkspace =
              role === 'worker' && workspace !== undefined
                ? {
                    kind: workspace.kind,
                    cwd: workspace.cwd,
                    ...(workspace.baseCommit !== undefined ? { baseCommit: workspace.baseCommit } : {}),
                    projectResolvedPath: workspace.projectResolvedPath,
                  }
                : undefined;

            activeRunIds.add(runId);

            let validationErrorMessage: string | undefined;

            const routerToolInvoker: RouterToolInvoker | undefined =
              role === 'router'
                ? (input, _operationId) => {
                    const grant: ToolTokenGrant = {
                      token: '',
                      runId,
                      role: 'router',
                      projectId,
                      threadId: work.thread_id,
                      sessionId: session.id,
                    };
                    return tools.invokeRouterTool(grant, input).pipe(
                      Effect.mapError(
                        (err) =>
                          new DriverError({
                            code: err._tag === 'BadRequestError' ? 'invalid_config' : 'turn_failed',
                            phase: 'execute',
                            message: err.message,
                            cause: err,
                          }),
                      ),
                    );
                  }
                : undefined;

            const workerToolInvoker: WorkerToolInvoker | undefined =
              role === 'worker'
                ? (input) => {
                    const grant: ToolTokenGrant = {
                      token: '',
                      runId,
                      role: 'worker',
                      projectId,
                      threadId: work.thread_id,
                      sessionId: session.id,
                      ...(work.thread_agent_id !== null ? { threadAgentId: work.thread_agent_id } : {}),
                    };
                    const mapWorkerToolError = (err: { readonly _tag: string; readonly message: string }) =>
                      new DriverError({
                        code: err._tag === 'BadRequestError' ? 'invalid_config' : 'turn_failed',
                        phase: 'execute',
                        message: err.message,
                        cause: err,
                      });
                    if (input.action === 'post') {
                      return tools
                        .invokeWorkerPost(grant, { requestId: input.requestId, body: input.body })
                        .pipe(Effect.mapError(mapWorkerToolError));
                    }
                    return tools
                      .invokeWorkerReadThread(grant, {
                        threadId: input.threadId,
                        ...(input.afterSequence !== undefined ? { afterSequence: input.afterSequence } : {}),
                      })
                      .pipe(Effect.mapError(mapWorkerToolError));
                  }
                : undefined;

            const outcome = yield* executor.executeRun({
              runId,
              workId: work.id,
              projectId,
              threadId: work.thread_id,
              sessionId: session.id,
              role,
              ...(work.thread_agent_id !== null ? { threadAgentId: work.thread_agent_id } : {}),
              executionConfig: execConfig,
              ...(session.native_session_id !== null ? { nativeSessionId: session.native_session_id } : {}),
              prompt,
              ...(executeWorkspace !== undefined ? { workspace: executeWorkspace } : {}),
              ...(routerToolInvoker !== undefined ? { routerToolInvoker } : {}),
              ...(workerToolInvoker !== undefined ? { workerToolInvoker } : {}),
              callbacks: {
                onProcessSpawned: (info) =>
                  Effect.gen(function* () {
                    if (info.osPgid === null) {
                      return;
                    }
                    const spawnedAt = yield* nowIso;
                    yield* db
                      .transact((tx) =>
                        tx.sql`
                          UPDATE runs
                          SET os_pgid = ${info.osPgid},
                              os_boot_id = ${info.osProcessIdentity?.bootId ?? null},
                              os_pgid_start_time = ${info.osProcessIdentity?.startTime ?? null},
                              updated_at = ${spawnedAt}
                          WHERE id = ${runId}
                        `.pipe(Effect.asVoid),
                      )
                      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
                  }),

                onSessionOpened: (info) =>
                  Effect.gen(function* () {
                    const openedAt = yield* nowIso;
                    yield* db
                      .transact((tx) =>
                        Effect.gen(function* () {
                          yield* tx.sql`
                            UPDATE runs
                            SET status = CASE WHEN status = 'claimed' THEN 'session_ready' ELSE status END,
                                native_session_id = ${info.nativeSessionId},
                                os_pgid = COALESCE(${info.osPgid}, os_pgid),
                                os_boot_id = COALESCE(${info.osProcessIdentity?.bootId ?? null}, os_boot_id),
                                os_pgid_start_time = COALESCE(${info.osProcessIdentity?.startTime ?? null}, os_pgid_start_time),
                                updated_at = ${openedAt}
                            WHERE id = ${runId}
                          `;
                          yield* tx.sql`
                            UPDATE sessions
                            SET native_session_id = ${info.nativeSessionId},
                                updated_at = ${openedAt}
                            WHERE id = ${session.id}
                          `;
                        }),
                      )
                      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
                  }),

                onInputAccepted: () =>
                  Effect.gen(function* () {
                    const acceptedAt = yield* nowIso;
                    yield* db
                      .transact((tx) =>
                        Effect.gen(function* () {
                          yield* tx.sql`
                            UPDATE runs
                            SET status = CASE WHEN status IN ('claimed', 'session_ready') THEN 'running' ELSE status END,
                                updated_at = ${acceptedAt}
                            WHERE id = ${runId}
                          `;
                          for (const postId of deliveredPostIds) {
                            yield* tx.sql`
                              INSERT OR IGNORE INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
                              VALUES (${session.id}, ${postId}, ${runId}, ${acceptedAt})
                            `;
                          }
                          yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                        }),
                      )
                      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
                  }),

                onTerminalOutput: (output) =>
                  Effect.gen(function* () {
                    if (output.trim().length === 0) {
                      return;
                    }
                    const outputAt = yield* nowIso;
                    yield* db
                      .transact((tx) =>
                        Effect.gen(function* () {
                          yield* tx.sql`
                            UPDATE runs
                            SET terminal_output = ${output}, updated_at = ${outputAt}
                            WHERE id = ${runId}
                          `;

                          const pubResult = yield* publishRunTerminalReplyTx(tx, {
                            runId,
                            output,
                            targets: mentionableTargets,
                            now: outputAt,
                          });

                          if (pubResult.status === 'validation_failed') {
                            validationErrorMessage = pubResult.message;
                            yield* tx.sql`
                              UPDATE runs
                              SET failure_code = 'publish_validation_failed',
                                  failure_message = ${pubResult.message},
                                  updated_at = ${outputAt}
                              WHERE id = ${runId}
                            `;
                          } else {
                            yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                          }
                        }),
                      )
                      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
                  }),
              },
            });

            // Finalize Run (set released_at if process tree is confirmed empty, transition Work state).
            const finishedAt = yield* nowIso;
            const isShuttingDown = yield* Ref.get(shuttingDownRef);
            const hasUnconfirmedTree =
              executor.hasUnconfirmedProcessTree !== undefined
                ? yield* executor.hasUnconfirmedProcessTree(runId).pipe(Effect.orElseSucceed(() => false))
                : false;
            const releasedAtToWrite = hasUnconfirmedTree ? null : finishedAt;

            const shouldSpawnBgRelease = yield* db
              .transact((tx) =>
                Effect.gen(function* () {
                  const runRows = yield* tx.sql<RunRow>`
                    SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                           native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                           published_post_id, released_at, created_at, updated_at
                    FROM runs
                    WHERE id = ${runId}
                  `;
                  let currentRun = runRows[0];
                  if (currentRun === undefined || currentRun.released_at !== null) {
                    return false;
                  }

                  const workRows = yield* tx.sql<WorkRow>`
                    SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                           stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                    FROM works
                    WHERE id = ${work.id}
                  `;
                  const currentWork = workRows[0];
                  if (currentWork === undefined) {
                    return false;
                  }

                  const runNeverOpenedSession =
                    currentRun.status === 'claimed' &&
                    currentRun.native_session_id === null &&
                    (outcome.nativeSessionId === undefined ||
                      (outcome.status === 'stopped' && outcome.nativeSessionId === session.native_session_id));

                  if (outcome.nativeSessionId !== undefined && !runNeverOpenedSession) {
                    yield* tx.sql`
                      UPDATE sessions
                      SET native_session_id = COALESCE(native_session_id, ${outcome.nativeSessionId}),
                          updated_at = ${finishedAt}
                      WHERE id = ${session.id}
                    `;
                    yield* tx.sql`
                      UPDATE runs
                      SET native_session_id = COALESCE(native_session_id, ${outcome.nativeSessionId}),
                          updated_at = ${finishedAt}
                      WHERE id = ${runId}
                    `;
                  }

                  // Safety net: if driver returned non-empty output without calling onTerminalOutput,
                  // or if terminal_output was persisted before publish validation completed, publish now.
                  const pendingOutput =
                    currentRun.terminal_output !== null &&
                    currentRun.published_post_id === null &&
                    currentRun.failure_code === null
                      ? currentRun.terminal_output
                      : outcome.output !== undefined &&
                          outcome.output.trim().length > 0 &&
                          currentRun.terminal_output === null
                        ? outcome.output
                        : undefined;

                  if (pendingOutput !== undefined) {
                    if (currentRun.terminal_output === null) {
                      yield* tx.sql`
                        UPDATE runs
                        SET terminal_output = ${pendingOutput}, updated_at = ${finishedAt}
                        WHERE id = ${runId}
                      `;
                    }
                    const pubResult = yield* publishRunTerminalReplyTx(tx, {
                      runId,
                      output: pendingOutput,
                      targets: mentionableTargets,
                      now: finishedAt,
                    });
                    if (pubResult.status === 'validation_failed') {
                      validationErrorMessage = pubResult.message;
                      yield* tx.sql`
                        UPDATE runs
                        SET failure_code = 'publish_validation_failed',
                            failure_message = ${pubResult.message},
                            updated_at = ${finishedAt}
                        WHERE id = ${runId}
                      `;
                    }
                    const refreshed = yield* tx.sql<RunRow>`
                      SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                             native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                             published_post_id, released_at, created_at, updated_at
                      FROM runs
                      WHERE id = ${runId}
                    `;
                    currentRun = refreshed[0] ?? currentRun;
                  }

                  const effectiveValidationError =
                    validationErrorMessage ??
                    (currentRun.failure_code === 'publish_validation_failed'
                      ? (currentRun.failure_message ?? 'Final reply failed validation')
                      : undefined);

                  let finalRunStatus: RunStatus;
                  let finalWorkState: WorkRow['state'];
                  let diagPhase: WorkRow['diagnostic_phase'] = null;
                  let diagMessage: string | null = null;
                  let runFailureCode: string | null = currentRun.failure_code;
                  let runFailureMessage: string | null = currentRun.failure_message;

                  if (currentWork.kind === 'worker_preparation') {
                    let shouldResolveInitialContext = true;
                    if (outcome.status === 'completed') {
                      finalRunStatus = 'completed';
                      finalWorkState = 'completed';
                    } else if (outcome.status === 'stopped') {
                      if (currentWork.stop_requested_at === null && isShuttingDown) {
                        finalRunStatus = 'interrupted';
                        runFailureCode = 'interrupted';
                        runFailureMessage = SHUTDOWN_INTERRUPTED_MESSAGE;
                        if (runNeverOpenedSession) {
                          finalWorkState = 'queued';
                          shouldResolveInitialContext = false;
                        } else {
                          finalWorkState = 'interrupted';
                          diagPhase = 'execute';
                          diagMessage = SHUTDOWN_INTERRUPTED_MESSAGE;
                        }
                      } else {
                        finalRunStatus = 'stopped';
                        finalWorkState = 'cancelled';
                        diagPhase = currentWork.diagnostic_phase ?? 'stop';
                        diagMessage = currentWork.diagnostic_message ?? 'Stopped';
                      }
                    } else {
                      finalRunStatus = 'failed';
                      finalWorkState = 'failed';
                      diagPhase = outcome.failure?.phase ?? 'execute';
                      diagMessage = outcome.failure?.message ?? 'Preparation failed';
                      runFailureCode = outcome.failure?.code ?? 'turn_failed';
                      runFailureMessage = diagMessage;
                    }

                    // Resolve worker_initial_contexts so the Worker can proceed (using selection if submitted, else {}).
                    if (shouldResolveInitialContext) {
                      yield* tx.sql`
                        UPDATE worker_initial_contexts
                        SET resolved_at = COALESCE(resolved_at, ${finishedAt}),
                            selection_json = COALESCE(selection_json, '{}')
                        WHERE preparation_work_id = ${currentWork.id}
                      `;
                    }
                  } else if (currentRun.published_post_id !== null) {
                    // Reply was validly published (even if a stop raced right after output landed).
                    finalRunStatus = 'completed';
                    finalWorkState = 'completed';
                    runFailureCode = null;
                    runFailureMessage = null;
                  } else if (effectiveValidationError !== undefined) {
                    const failedValidationRows = yield* tx.sql<{ readonly count: number }>`
                      SELECT COUNT(*) AS count
                      FROM runs
                      WHERE work_id = ${currentWork.id}
                        AND failure_code = 'publish_validation_failed'
                    `;
                    const failedCount = failedValidationRows[0]?.count ?? 1;
                    runFailureCode = 'publish_validation_failed';
                    runFailureMessage = effectiveValidationError;

                    if (currentWork.stop_requested_at !== null) {
                      finalRunStatus = 'failed';
                      finalWorkState = 'cancelled';
                      diagPhase = 'stop';
                      diagMessage = 'Stopped by user before reply correction';
                    } else if (currentWork.kind === 'worker' && failedCount <= config.maxPublishRetries) {
                      finalRunStatus = 'failed';
                      finalWorkState = 'correcting';
                      diagPhase = 'publish';
                      diagMessage = effectiveValidationError;
                    } else {
                      finalRunStatus = 'failed';
                      finalWorkState = 'failed';
                      diagPhase = 'publish';
                      diagMessage = effectiveValidationError;
                    }
                  } else if (outcome.status === 'stopped') {
                    if (currentWork.stop_requested_at === null && isShuttingDown) {
                      finalRunStatus = 'interrupted';
                      runFailureCode = 'interrupted';
                      runFailureMessage = SHUTDOWN_INTERRUPTED_MESSAGE;
                      if (runNeverOpenedSession) {
                        const priorValidationRows = yield* tx.sql<{ readonly count: number }>`
                          SELECT COUNT(*) AS count
                          FROM runs
                          WHERE work_id = ${currentWork.id}
                            AND failure_code = 'publish_validation_failed'
                        `;
                        if ((priorValidationRows[0]?.count ?? 0) > 0) {
                          finalWorkState = 'correcting';
                          diagPhase = currentWork.diagnostic_phase ?? 'publish';
                          diagMessage = currentWork.diagnostic_message;
                        } else {
                          finalWorkState = 'queued';
                          diagPhase = null;
                          diagMessage = null;
                        }
                      } else {
                        finalWorkState = 'interrupted';
                        diagPhase = 'execute';
                        diagMessage = SHUTDOWN_INTERRUPTED_MESSAGE;
                      }
                    } else {
                      finalRunStatus = 'stopped';
                      finalWorkState = 'cancelled';
                      diagPhase = 'stop';
                      diagMessage = 'Stopped by user';
                    }
                  } else if (outcome.status === 'failed') {
                    finalRunStatus = 'failed';
                    finalWorkState = 'failed';
                    diagPhase = outcome.failure?.phase ?? 'execute';
                    diagMessage = outcome.failure?.message ?? 'Execution failed';
                    runFailureCode = outcome.failure?.code ?? 'turn_failed';
                    runFailureMessage = diagMessage;
                  } else {
                    // Completed with empty/no output when a public reply was expected.
                    finalRunStatus = 'failed';
                    finalWorkState = 'failed';
                    diagPhase = 'publish';
                    diagMessage = 'Agent completed without producing a publishable reply';
                    runFailureCode = 'missing_final_reply';
                    runFailureMessage = diagMessage;
                  }

                  yield* tx.sql`
                    UPDATE runs
                    SET status = ${finalRunStatus},
                        failure_code = ${runFailureCode},
                        failure_message = ${runFailureMessage},
                        released_at = ${releasedAtToWrite},
                        updated_at = ${finishedAt}
                    WHERE id = ${runId}
                  `;

                  yield* tx.sql`
                    UPDATE works
                    SET state = ${finalWorkState},
                        diagnostic_phase = ${diagPhase},
                        diagnostic_message = ${diagMessage},
                        updated_at = ${finishedAt}
                    WHERE id = ${currentWork.id}
                  `;

                  yield* tx.notify({ threads: true, threadIds: [currentWork.thread_id] });
                  return hasUnconfirmedTree && !isShuttingDown;
                }),
              )
              .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

            if (shouldSpawnBgRelease) {
              yield* scheduleBackgroundProcessTreeRelease(runId);
            }
          }).pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit)) {
                return Effect.void;
              }
              const interrupted = Cause.hasInterrupts(exit.cause);
              const detail = interrupted
                ? SHUTDOWN_INTERRUPTED_MESSAGE
                : summarizeCauseMessage(exit.cause, 'Unexpected internal error while executing run');
              return Effect.uninterruptible(
                Effect.gen(function* () {
                  const fallbackAt = yield* nowIso;
                  const isShuttingDown = yield* Ref.get(shuttingDownRef);
                  const hasUnconfirmedTree =
                    executor.hasUnconfirmedProcessTree !== undefined
                      ? yield* executor.hasUnconfirmedProcessTree(runId).pipe(Effect.orElseSucceed(() => false))
                      : false;
                  const releasedAtToWrite = hasUnconfirmedTree ? null : fallbackAt;

                  const shouldSpawnBgRelease = yield* db.transact((tx) =>
                    Effect.gen(function* () {
                      const runRows = yield* tx.sql<RunRow>`
                        SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                               native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                               published_post_id, released_at, created_at, updated_at
                        FROM runs
                        WHERE id = ${runId}
                      `;
                      let currentRun = runRows[0];
                      if (currentRun === undefined || currentRun.released_at !== null) {
                        return false;
                      }
                      const workRows = yield* tx.sql<WorkRow>`
                        SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                               stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                        FROM works
                        WHERE id = ${work.id}
                      `;
                      const currentWork = workRows[0];
                      if (currentWork === undefined) {
                        yield* tx.sql`
                          UPDATE runs
                          SET status = ${interrupted ? 'interrupted' : 'failed'},
                              failure_code = ${interrupted ? 'interrupted' : 'internal_error'},
                              failure_message = ${detail},
                              released_at = ${releasedAtToWrite},
                              updated_at = ${fallbackAt}
                          WHERE id = ${runId} AND released_at IS NULL
                        `;
                        return hasUnconfirmedTree && !isShuttingDown;
                      }

                      // If terminal_output was persisted right before interruption without completing publish validation,
                      // validate and publish (or record publish_validation_failed) now so terminal output is never lost.
                      let prepCompletedInOnExit = false;
                      if (
                        currentRun.terminal_output !== null &&
                        currentRun.published_post_id === null &&
                        currentRun.failure_code === null
                      ) {
                        const pubResult = yield* publishRunTerminalReplyTx(tx, {
                          runId,
                          output: currentRun.terminal_output,
                          targets: mentionableTargets,
                          now: fallbackAt,
                        });
                        if (pubResult.status === 'validation_failed') {
                          yield* tx.sql`
                            UPDATE runs
                            SET failure_code = 'publish_validation_failed',
                                failure_message = ${pubResult.message},
                                updated_at = ${fallbackAt}
                            WHERE id = ${runId}
                          `;
                        } else if (pubResult.status === 'skipped_preparation') {
                          prepCompletedInOnExit = true;
                        }
                        const refreshed = yield* tx.sql<RunRow>`
                          SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                                 native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                                 published_post_id, released_at, created_at, updated_at
                          FROM runs
                          WHERE id = ${runId}
                        `;
                        currentRun = refreshed[0] ?? currentRun;
                      }

                      let nextRunStatus: RunStatus;
                      let nextWorkState: WorkRow['state'];
                      let diagPhase: WorkRow['diagnostic_phase'] = 'execute';
                      let diagMessage: string | null = detail;
                      let runFailureCode: string | null = interrupted ? 'interrupted' : 'internal_error';
                      let runFailureMessage: string | null = detail;
                      let shouldResolvePrep = currentWork.kind === 'worker_preparation';

                      if (currentRun.published_post_id !== null || prepCompletedInOnExit) {
                        nextRunStatus = 'completed';
                        nextWorkState = 'completed';
                        diagPhase = null;
                        diagMessage = null;
                        runFailureCode = null;
                        runFailureMessage = null;
                      } else if (currentRun.failure_code === 'publish_validation_failed') {
                        const failedValidationRows = yield* tx.sql<{ readonly count: number }>`
                          SELECT COUNT(*) AS count
                          FROM runs
                          WHERE work_id = ${currentWork.id}
                            AND failure_code = 'publish_validation_failed'
                        `;
                        const failedCount = failedValidationRows[0]?.count ?? 1;
                        const validationMsg = currentRun.failure_message ?? 'Final reply failed validation';
                        nextRunStatus = 'failed';
                        runFailureCode = 'publish_validation_failed';
                        runFailureMessage = validationMsg;

                        if (currentWork.stop_requested_at !== null) {
                          nextWorkState = 'cancelled';
                          diagPhase = 'stop';
                          diagMessage = 'Stopped by user before reply correction';
                        } else if (currentWork.kind === 'worker' && failedCount <= config.maxPublishRetries) {
                          nextWorkState = 'correcting';
                          diagPhase = 'publish';
                          diagMessage = validationMsg;
                        } else {
                          nextWorkState = 'failed';
                          diagPhase = 'publish';
                          diagMessage = validationMsg;
                        }
                      } else if (interrupted) {
                        if (currentWork.stop_requested_at !== null) {
                          nextRunStatus = 'stopped';
                          nextWorkState = 'cancelled';
                          diagPhase = currentWork.diagnostic_phase ?? 'stop';
                          diagMessage = currentWork.diagnostic_message ?? 'Stopped by user';
                          runFailureCode = 'stopped';
                          runFailureMessage = 'Stopped by user';
                        } else if (currentRun.status === 'claimed' && currentRun.native_session_id === null) {
                          nextRunStatus = 'interrupted';
                          const priorFailures = yield* tx.sql<{ readonly count: number }>`
                            SELECT COUNT(*) AS count
                            FROM runs
                            WHERE work_id = ${currentWork.id}
                              AND failure_code = 'publish_validation_failed'
                          `;
                          if ((priorFailures[0]?.count ?? 0) > 0) {
                            nextWorkState = 'correcting';
                            diagPhase = currentWork.diagnostic_phase ?? 'publish';
                            diagMessage = currentWork.diagnostic_message;
                          } else {
                            nextWorkState = 'queued';
                            diagPhase = null;
                            diagMessage = null;
                          }
                          shouldResolvePrep = false;
                        } else {
                          nextRunStatus = 'interrupted';
                          nextWorkState = 'interrupted';
                        }
                      } else {
                        nextRunStatus = 'failed';
                        nextWorkState = 'failed';
                      }

                      yield* tx.sql`
                        UPDATE runs
                        SET status = ${nextRunStatus},
                            failure_code = ${runFailureCode},
                            failure_message = ${runFailureMessage},
                            released_at = ${releasedAtToWrite},
                            updated_at = ${fallbackAt}
                        WHERE id = ${runId} AND released_at IS NULL
                      `;
                      yield* tx.sql`
                        UPDATE works
                        SET state = ${nextWorkState},
                            diagnostic_phase = ${diagPhase},
                            diagnostic_message = ${diagMessage},
                            updated_at = ${fallbackAt}
                        WHERE id = ${currentWork.id}
                      `;
                      if (shouldResolvePrep) {
                        yield* tx.sql`
                          UPDATE worker_initial_contexts
                          SET resolved_at = COALESCE(resolved_at, ${fallbackAt}),
                              selection_json = COALESCE(selection_json, '{}')
                          WHERE preparation_work_id = ${currentWork.id}
                        `;
                      }
                      yield* tx.notify({ threads: true, threadIds: [currentWork.thread_id] });
                      return hasUnconfirmedTree && !isShuttingDown;
                    }),
                  );

                  if (shouldSpawnBgRelease) {
                    yield* scheduleBackgroundProcessTreeRelease(runId);
                  }
                }).pipe(
                  Effect.catchCause((fallbackCause) =>
                    Effect.logError(
                      `Run "${runId}" fallback convergence failed: ${summarizeCauseMessage(fallbackCause, 'unknown')}`,
                    ),
                  ),
                ),
              );
            }),
            Effect.ensuring(
              Effect.sync(() => {
                activeRunIds.delete(runId);
                runTargets.delete(runId);
              }).pipe(Effect.andThen(signal.notify)),
            ),
          );
        });

      const claimEligibleWorks = Effect.gen(function* () {
        if (yield* Ref.get(drainingRef)) {
          return;
        }

        // Fast-path saturation check before scanning queued works or opening write transactions.
        // Exclude terminal runs merely waiting for background D-state process cleanup so they only lock their own Thread/Session/Workspace.
        const initialActiveRows = yield* db.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM runs
          WHERE released_at IS NULL
            AND status IN ('claimed', 'session_ready', 'running')
        `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
        if ((initialActiveRows[0]?.count ?? 0) >= executor.maxConcurrent) {
          return;
        }

        const candidateRows = yield* db.sql<WorkRow & { readonly publication_order: number }>`
          SELECT w.id, w.thread_id, w.post_id, w.kind, w.thread_agent_id, w.session_id,
                 w.sequence, w.state, w.stop_requested_at, w.diagnostic_phase, w.diagnostic_message,
                 w.created_at, w.updated_at, p.publication_order
          FROM works w
          JOIN posts p ON p.id = w.post_id
          WHERE w.state IN ('correcting', 'queued')
            AND w.stop_requested_at IS NULL
          ORDER BY
            CASE WHEN w.state = 'correcting' THEN 0 ELSE 1 END ASC,
            p.publication_order ASC,
            CASE WHEN w.kind = 'worker_preparation' THEN 0 ELSE 1 END ASC,
            w.sequence ASC,
            w.created_at ASC,
            w.rowid ASC
        `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

        for (const candidate of candidateRows) {
          if (yield* Ref.get(drainingRef)) {
            break;
          }

          const now = yield* nowIso;

          const claimOutcome = yield* db
            .transact((tx) =>
              Effect.gen(function* () {
                // 0. Gate claims on Executor.maxConcurrent so excess Works stay queued & cancellable.
                const activeCountRows = yield* tx.sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM runs
                  WHERE released_at IS NULL
                    AND status IN ('claimed', 'session_ready', 'running')
                `;
                if ((activeCountRows[0]?.count ?? 0) >= executor.maxConcurrent) {
                  return { kind: 'saturated' as const };
                }

                const freshRows = yield* tx.sql<WorkRow>`
                  SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                         stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                  FROM works
                  WHERE id = ${candidate.id}
                `;
                const work = freshRows[0];
                if (
                  work === undefined ||
                  (work.state !== 'queued' && work.state !== 'correcting') ||
                  work.stop_requested_at !== null
                ) {
                  return undefined;
                }

                // 1. Check active unreleased runs on thread or session.
                const blockingRuns = yield* tx.sql<{ readonly id: string }>`
                  SELECT id FROM runs
                  WHERE released_at IS NULL
                    AND (thread_id = ${work.thread_id} OR session_id = ${work.session_id})
                  LIMIT 1
                `;
                if (blockingRuns[0] !== undefined) {
                  return undefined;
                }

                // 2. Priority check: correcting work on same thread or session preempts queued work.
                if (work.state === 'queued') {
                  const correctingWorks = yield* tx.sql<{ readonly id: string }>`
                    SELECT id FROM works
                    WHERE state = 'correcting'
                      AND stop_requested_at IS NULL
                      AND (thread_id = ${work.thread_id} OR session_id = ${work.session_id})
                    LIMIT 1
                  `;
                  if (correctingWorks[0] !== undefined) {
                    return undefined;
                  }

                  // 3. Session FIFO: no earlier non-terminal work in this session.
                  const earlierInSession = yield* tx.sql<{ readonly id: string }>`
                    SELECT id FROM works
                    WHERE session_id = ${work.session_id}
                      AND sequence < ${work.sequence}
                      AND state IN ('queued', 'running', 'correcting', 'stopping')
                    LIMIT 1
                  `;
                  if (earlierInSession[0] !== undefined) {
                    return undefined;
                  }

                  // 4. Thread FIFO: no earlier non-terminal work on this thread (by trigger post publication_order).
                  const earlierInThread = yield* tx.sql<{ readonly id: string }>`
                    SELECT w2.id
                    FROM works w2
                    JOIN posts p2 ON p2.id = w2.post_id
                    WHERE w2.thread_id = ${work.thread_id}
                      AND w2.id != ${work.id}
                      AND w2.state IN ('queued', 'running', 'correcting', 'stopping')
                      AND (
                        p2.publication_order < ${candidate.publication_order}
                        OR (
                          p2.publication_order = ${candidate.publication_order}
                          AND w2.kind = 'worker_preparation'
                          AND ${work.kind} = 'worker'
                        )
                      )
                    LIMIT 1
                  `;
                  if (earlierInThread[0] !== undefined) {
                    return undefined;
                  }
                }

                // 5. Load Session & verify driver availability.
                const sessionRows = yield* tx.sql<SessionRow>`
                  SELECT id, kind, project_id, thread_id, registered_agent_id,
                         driver_id, config_json, native_session_id, created_at, updated_at
                  FROM sessions
                  WHERE id = ${work.session_id}
                `;
                const session = sessionRows[0];
                if (session === undefined) {
                  return undefined;
                }

                const role = work.kind === 'worker' ? 'worker' : 'router';
                if (!driverRegistry.isAvailable(session.driver_id, role)) {
                  return undefined;
                }

                // 6. Worker-specific prerequisites: initial context resolved, workspace ready, native handle integrity.
                let workspacePayload: ClaimedRunPayload['workspace'];
                let initialContextRow: WorkerInitialContextRow | undefined;

                if (work.kind === 'worker') {
                  const ctxRows = yield* tx.sql<WorkerInitialContextRow>`
                    SELECT work_id, preparation_work_id, deadline_at, selection_json, resolved_at
                    FROM worker_initial_contexts
                    WHERE work_id = ${work.id}
                  `;
                  initialContextRow = ctxRows[0];
                  if (initialContextRow !== undefined) {
                    if (initialContextRow.resolved_at === null) {
                      return undefined;
                    }
                    if (initialContextRow.preparation_work_id !== null) {
                      const prepActive = yield* tx.sql<{ readonly id: string }>`
                        SELECT id FROM runs
                        WHERE work_id = ${initialContextRow.preparation_work_id} AND released_at IS NULL
                        LIMIT 1
                      `;
                      if (prepActive[0] !== undefined) {
                        return undefined;
                      }
                    }
                  }

                  const wsRows = yield* tx.sql<ThreadWorkspaceRow>`
                    SELECT id, thread_id, project_id, directory_binding_id, command_id, state,
                           kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
                    FROM thread_workspaces
                    WHERE thread_id = ${work.thread_id}
                  `;
                  const ws = wsRows[0];
                  if (
                    ws === undefined ||
                    ws.state !== 'ready' ||
                    ws.kind === null ||
                    ws.cwd === null ||
                    ws.directory_binding_id === null
                  ) {
                    return undefined;
                  }

                  const wsBusy = yield* tx.sql<{ readonly id: string }>`
                    SELECT id FROM runs
                    WHERE workspace_id = ${ws.id} AND released_at IS NULL
                    LIMIT 1
                  `;
                  if (wsBusy[0] !== undefined) {
                    return undefined;
                  }

                  const dirBinding = yield* loadProjectDirectoryBindingByIdTx(tx.sql, ws.directory_binding_id);
                  if (dirBinding === undefined || dirBinding.resolved_path === null) {
                    return undefined;
                  }

                  workspacePayload = {
                    id: ws.id,
                    kind: ws.kind,
                    cwd: ws.cwd,
                    ...(ws.base_commit !== null ? { baseCommit: ws.base_commit } : {}),
                    projectResolvedPath: dirBinding.resolved_path,
                  };

                  // If this Worker session previously opened a native session or delivered posts
                  // yet native_session_id is missing, fail cleanly instead of creating a broken session.
                  const deliveredRows = yield* tx.sql<{ readonly count: number }>`
                    SELECT COUNT(*) AS count FROM session_delivered_posts WHERE session_id = ${session.id}
                  `;
                  const priorOpenedRuns = yield* tx.sql<{ readonly count: number }>`
                    SELECT COUNT(*) AS count
                    FROM runs
                    WHERE session_id = ${session.id}
                      AND (
                        native_session_id IS NOT NULL
                        OR status IN ('session_ready', 'running', 'completed')
                      )
                  `;
                  const previouslyRan = (deliveredRows[0]?.count ?? 0) > 0 || (priorOpenedRuns[0]?.count ?? 0) > 0;

                  if (previouslyRan && session.native_session_id === null) {
                    yield* tx.sql`
                      UPDATE works
                      SET state = 'failed',
                          diagnostic_phase = 'prepare',
                          diagnostic_message = 'missing_native_session_handle: Cannot resume Worker session without native_session_id',
                          updated_at = ${now}
                      WHERE id = ${work.id}
                    `;
                    yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                    return undefined;
                  }
                }

                // 7. Build rendered prompt (enforcing 4 MiB budget) and capture fixed mentionable targets.
                const thread = yield* loadThreadRowTx(tx.sql, work.thread_id).pipe(
                  Effect.catchTag('NotFoundError', () => Effect.succeed(undefined)),
                );
                if (thread === undefined) {
                  return undefined;
                }
                const project = yield* loadProjectRowTx(tx.sql, thread.project_id).pipe(
                  Effect.catchTag('NotFoundError', () => Effect.succeed(undefined)),
                );
                if (project === undefined) {
                  return undefined;
                }

                const triggerPostRows = yield* tx.sql<PostRow>`
                  SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                         client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                         reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
                  FROM posts
                  WHERE id = ${work.post_id}
                `;
                const triggerPost = triggerPostRows[0];
                if (triggerPost === undefined) {
                  return undefined;
                }

                const triggerPromptPost: PromptPostData = {
                  id: triggerPost.id,
                  sequence: triggerPost.sequence,
                  revision: 1,
                  author: {
                    kind: triggerPost.author_kind,
                    id: triggerPost.author_id,
                    name: triggerPost.author_name,
                  },
                  body: triggerPost.initial_body,
                  ...(triggerPost.reply_to_post_id !== null ? { replyToPostId: triggerPost.reply_to_post_id } : {}),
                };

                const mentionableTargets = yield* loadMentionableTargetsTx(tx.sql, work.thread_id);
                const deliveredPostIds = new Set<string>();
                let promptResult: Result.Result<string, import('./prompts.ts').PromptBudgetError>;

                if (work.kind === 'worker_preparation') {
                  const ctxRows = yield* tx.sql<{ readonly work_id: string }>`
                    SELECT work_id FROM worker_initial_contexts WHERE preparation_work_id = ${work.id}
                  `;
                  let registeredAgentName = 'Worker';
                  let threadAgentName = 'Worker';
                  if (ctxRows[0] !== undefined) {
                    const targetInfoRows = yield* tx.sql<{
                      readonly ta_name: string;
                      readonly ra_name: string;
                    }>`
                      SELECT ta.name AS ta_name, ra.name AS ra_name
                      FROM works w
                      JOIN thread_agents ta ON ta.id = w.thread_agent_id
                      JOIN registered_agents ra ON ra.id = ta.registered_agent_id
                      WHERE w.id = ${ctxRows[0].work_id}
                    `;
                    if (targetInfoRows[0] !== undefined) {
                      threadAgentName = targetInfoRows[0].ta_name;
                      registeredAgentName = targetInfoRows[0].ra_name;
                    }
                  }

                  promptResult = yield* Effect.result(
                    renderWorkerPreparationPrompt({
                      projectId: project.id,
                      projectName: project.name,
                      threadId: thread.id,
                      threadTitle: thread.title,
                      registeredAgentName,
                      threadAgentName,
                      triggeringPost: triggerPromptPost,
                    }),
                  );
                } else if (work.kind === 'router') {
                  promptResult = yield* Effect.result(
                    renderRouterTurnPrompt({
                      projectId: project.id,
                      projectName: project.name,
                      threadId: thread.id,
                      threadTitle: thread.title,
                      triggeringPost: triggerPromptPost,
                    }),
                  );
                } else {
                  const taRows = yield* tx.sql<ThreadAgentRow>`
                    SELECT id, thread_id, registered_agent_id, name, session_id, created_at
                    FROM thread_agents
                    WHERE id = ${work.thread_agent_id}
                  `;
                  const taName = taRows[0]?.name ?? work.thread_agent_id ?? 'Worker';
                  const driverOpt =
                    driverRegistry.workerCollaborationMode === undefined
                      ? yield* Effect.option(driverRegistry.get(session.driver_id))
                      : Option.none();
                  const collaborationMode =
                    driverRegistry.workerCollaborationMode?.(session.driver_id) ??
                    (Option.isSome(driverOpt) && driverOpt.value.workerCollaborationMode !== undefined
                      ? driverOpt.value.workerCollaborationMode
                      : session.driver_id === 'codex'
                        ? 'dynamic_tools'
                        : 'cli');

                  if (work.state === 'correcting') {
                    const prevFailedRuns = yield* tx.sql<RunRow>`
                      SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                             native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                             published_post_id, released_at, created_at, updated_at
                      FROM runs
                      WHERE work_id = ${work.id}
                        AND failure_code = 'publish_validation_failed'
                      ORDER BY created_at DESC, rowid DESC
                      LIMIT 1
                    `;
                    const prevRun = prevFailedRuns[0];
                    promptResult = yield* Effect.result(
                      renderWorkerCorrectionPrompt({
                        threadAgentName: taName,
                        validationError:
                          prevRun?.failure_message ??
                          work.diagnostic_message ??
                          'Previous final reply failed validation',
                        previousOutput: prevRun?.terminal_output ?? '',
                        mentionableTargets,
                      }),
                    );
                  } else {
                    const deliveredExisting = yield* tx.sql<{ readonly post_id: string }>`
                      SELECT post_id FROM session_delivered_posts WHERE session_id = ${session.id}
                    `;
                    const isFirstTurn = session.native_session_id === null && deliveredExisting.length === 0;

                    if (isFirstTurn) {
                      deliveredPostIds.add(triggerPost.id);
                      const selection = parseWorkerContextSelectionJson(initialContextRow?.selection_json ?? null);
                      const contextPosts: Array<PromptPostData> = [];

                      if (selection.posts !== undefined) {
                        for (const ref of selection.posts) {
                          if (ref.postId === triggerPost.id) {
                            continue;
                          }
                          const refPostRows = yield* tx.sql<PostRow>`
                            SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                                   client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                                   reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
                            FROM posts
                            WHERE id = ${ref.postId} AND thread_id = ${work.thread_id}
                          `;
                          const refPost = refPostRows[0];
                          if (refPost === undefined) {
                            continue;
                          }
                          const snapResult = yield* Effect.result(
                            getPostRevisionSnapshotTx(tx.sql, refPost, ref.revision),
                          );
                          if (Result.isFailure(snapResult)) {
                            if (snapResult.failure._tag === 'SqlError') {
                              return yield* Effect.fail(snapResult.failure);
                            }
                            continue;
                          }
                          const snap = snapResult.success;
                          contextPosts.push({
                            id: refPost.id,
                            sequence: refPost.sequence,
                            revision: snap.revision,
                            author: {
                              kind: refPost.author_kind,
                              id: refPost.author_id,
                              name: refPost.author_name,
                            },
                            body: snap.body,
                            ...(refPost.reply_to_post_id !== null ? { replyToPostId: refPost.reply_to_post_id } : {}),
                            ...(snap.editedBy !== undefined ? { editedBy: snap.editedBy } : {}),
                          });
                          deliveredPostIds.add(refPost.id);
                        }
                      }

                      contextPosts.sort((a, b) => a.sequence - b.sequence);

                      promptResult = yield* Effect.result(
                        renderWorkerFirstTurnPrompt({
                          projectName: project.name,
                          threadId: thread.id,
                          threadTitle: thread.title,
                          threadAgentName: taName,
                          triggeringPost: triggerPromptPost,
                          ...(contextPosts.length > 0 ? { contextPosts } : {}),
                          ...(selection.note !== undefined ? { christinaNote: selection.note } : {}),
                          mentionableTargets,
                          collaborationMode,
                        }),
                      );
                    } else {
                      // Subsequent turn: undelivered Thread Posts cut off strictly before the earliest
                      // later non-cancelled Work targeting the SAME session (A2), so consecutive
                      // `@worker Task A` + `@worker Task B` assignments are never prematurely consumed.
                      const cutoffRows = yield* tx.sql<{ readonly cutoff_seq: number | null }>`
                        SELECT MIN(p2.sequence) AS cutoff_seq
                        FROM works w2
                        JOIN posts p2 ON p2.id = w2.post_id
                        WHERE w2.session_id = ${session.id}
                          AND w2.id != ${work.id}
                          AND w2.state != 'cancelled'
                          AND p2.sequence > ${triggerPost.sequence}
                      `;
                      const cutoffSeq = cutoffRows[0]?.cutoff_seq ?? null;

                      const undeliveredRows =
                        cutoffSeq !== null
                          ? yield* tx.sql<PostRow>`
                              SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                                     p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                                     p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at
                              FROM posts p
                              WHERE p.thread_id = ${work.thread_id}
                                AND p.id != ${triggerPost.id}
                                AND p.sequence < ${cutoffSeq}
                                AND NOT EXISTS (
                                  SELECT 1 FROM session_delivered_posts sdp
                                  WHERE sdp.session_id = ${session.id} AND sdp.post_id = p.id
                                )
                              ORDER BY p.sequence ASC
                            `
                          : yield* tx.sql<PostRow>`
                              SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                                     p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                                     p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at
                              FROM posts p
                              WHERE p.thread_id = ${work.thread_id}
                                AND p.id != ${triggerPost.id}
                                AND NOT EXISTS (
                                  SELECT 1 FROM session_delivered_posts sdp
                                  WHERE sdp.session_id = ${session.id} AND sdp.post_id = p.id
                                )
                              ORDER BY p.sequence ASC
                            `;

                      const maxRevByPostId =
                        undeliveredRows.length > 0
                          ? yield* loadMaxPostRevisionsTx(tx.sql, work.thread_id, {
                              minSequence: undeliveredRows[0]!.sequence,
                              maxSequence: undeliveredRows[undeliveredRows.length - 1]!.sequence,
                            })
                          : new Map<string, number>();

                      const undeliveredPosts: Array<PromptPostData> = undeliveredRows.map((postRow) => ({
                        id: postRow.id,
                        sequence: postRow.sequence,
                        revision: maxRevByPostId.get(postRow.id) ?? 1,
                        author: {
                          kind: postRow.author_kind,
                          id: postRow.author_id,
                          name: postRow.author_name,
                        },
                        body: postRow.current_body,
                        ...(postRow.reply_to_post_id !== null ? { replyToPostId: postRow.reply_to_post_id } : {}),
                        ...(postRow.edited_by_kind !== null && postRow.edited_by_name !== null
                          ? { editedBy: { kind: postRow.edited_by_kind, name: postRow.edited_by_name } }
                          : {}),
                      }));

                      const followUpResult = yield* Effect.result(
                        renderWorkerFollowUpTurnPromptWithBudget({
                          projectName: project.name,
                          threadId: thread.id,
                          threadTitle: thread.title,
                          threadAgentName: taName,
                          undeliveredPosts,
                          triggeringPost: triggerPromptPost,
                          mentionableTargets,
                          collaborationMode,
                        }),
                      );
                      if (Result.isSuccess(followUpResult)) {
                        for (const postId of followUpResult.success.accountedUndeliveredPostIds) {
                          deliveredPostIds.add(postId);
                        }
                        deliveredPostIds.add(triggerPost.id);
                        promptResult = Result.succeed(followUpResult.success.prompt);
                      } else {
                        promptResult = Result.fail(followUpResult.failure);
                      }
                    }
                  }
                }

                if (Result.isFailure(promptResult)) {
                  const err = promptResult.failure;
                  yield* tx.sql`
                    UPDATE works
                    SET state = 'failed',
                        diagnostic_phase = 'prepare',
                        diagnostic_message = ${err.message},
                        updated_at = ${now}
                    WHERE id = ${work.id}
                  `;
                  if (work.kind === 'worker_preparation') {
                    yield* tx.sql`
                      UPDATE worker_initial_contexts
                      SET resolved_at = COALESCE(resolved_at, ${now}),
                          selection_json = COALESCE(selection_json, '{}')
                      WHERE preparation_work_id = ${work.id}
                    `;
                  }
                  yield* tx.notify({ threads: true, threadIds: [work.thread_id] });
                  return undefined;
                }

                // 8. Atomically insert claimed Run (persisting frozen mentionable targets) and mark Work running.
                // Leave runs.native_session_id NULL until onSessionOpened confirms the driver opened/resumed a session.
                const runId = newRunId();
                const mentionableTargetsJson = JSON.stringify(mentionableTargets);
                yield* tx.sql`
                  INSERT INTO runs (
                    id, work_id, thread_id, session_id, workspace_id, status,
                    os_pgid, os_boot_id, os_pgid_start_time, native_session_id, mentionable_targets_json,
                    terminal_output, failure_code, failure_message,
                    published_post_id, released_at, created_at, updated_at
                  ) VALUES (
                    ${runId}, ${work.id}, ${work.thread_id}, ${work.session_id}, ${workspacePayload?.id ?? null}, 'claimed',
                    ${null}, ${null}, ${null}, ${null}, ${mentionableTargetsJson},
                    ${null}, ${null}, ${null},
                    ${null}, ${null}, ${now}, ${now}
                  )
                `;

                yield* tx.sql`
                  UPDATE works
                  SET state = 'running', updated_at = ${now}
                  WHERE id = ${work.id}
                `;

                yield* tx.notify({ threads: true, threadIds: [work.thread_id] });

                return {
                  kind: 'claimed' as const,
                  claimed: {
                    runId,
                    work,
                    projectId: thread.project_id,
                    session,
                    ...(workspacePayload !== undefined ? { workspace: workspacePayload } : {}),
                    prompt: promptResult.success,
                    deliveredPostIds: [...deliveredPostIds],
                    mentionableTargets,
                  } satisfies ClaimedRunPayload,
                };
              }),
            )
            .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

          if (claimOutcome?.kind === 'saturated') {
            break;
          }
          if (claimOutcome?.kind === 'claimed') {
            yield* trackFiber(executeClaimedRun(claimOutcome.claimed));
          }
        }
      });

      // Sweep any stopping works with unreleased runs so stopRun signals always converge
      // even across tight interleavings between run claim commit and Executor.executeRun.
      const reconcileStoppingRuns = Effect.gen(function* () {
        const stoppingRuns = yield* db.sql<{ readonly id: string }>`
          SELECT r.id
          FROM runs r
          JOIN works w ON w.id = r.work_id
          WHERE r.released_at IS NULL
            AND (w.state = 'stopping' OR w.stop_requested_at IS NOT NULL)
        `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

        for (const row of stoppingRuns) {
          yield* executor.stopRun(row.id);
        }
      });

      const tickOnce: Effect.Effect<void> = tickMutex.withPermits(1)(
        Effect.gen(function* () {
          yield* reconcileStoppingRuns;
          if (yield* Ref.get(drainingRef)) {
            return;
          }
          yield* processQueuedProjectDirectories;
          yield* processQueuedThreadWorkspaces;
          yield* processWorkerInitialContexts;
          yield* claimEligibleWorks;
        }),
      );

      const start: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
        const pollMs = Math.max(10, Math.round(config.pollIntervalMs));
        const backoffMs = Math.max(pollMs, 500);
        const loop = Effect.gen(function* () {
          while (!(yield* Ref.get(drainingRef))) {
            const failed = yield* tickOnce.pipe(
              Effect.as(false),
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  if (Cause.hasInterrupts(cause)) {
                    return yield* Effect.failCause(cause);
                  }
                  yield* Effect.logError(
                    `Scheduler tick failed unexpectedly; backing off ${backoffMs}ms: ${summarizeCauseMessage(cause, 'unknown')}`,
                  );
                  return true;
                }),
              ),
            );
            if (yield* Ref.get(drainingRef)) {
              break;
            }
            const waitMs = failed ? backoffMs : pollMs;
            yield* Effect.raceFirst(signal.awaitSignal, Effect.sleep(`${waitMs} millis`));
          }
        });
        yield* Effect.forkScoped(loop);
      });

      const pause: Effect.Effect<void> = Effect.gen(function* () {
        yield* Ref.set(drainingRef, true);
        yield* signal.notify;
        // Wait for any in-flight tick to finish so no new claims or preparations start.
        yield* tickMutex.withPermits(1)(Effect.void);
      });

      const drain: Effect.Effect<void> = Effect.gen(function* () {
        yield* pause;
        while (inFlightFibers.size > 0) {
          const snapshot = [...inFlightFibers];
          yield* Effect.forEach(snapshot, (fiber) => Fiber.await(fiber), { concurrency: 'unbounded' });
        }
      });

      const shutdown = (options?: SchedulerShutdownOptions): Effect.Effect<void> =>
        Effect.gen(function* () {
          const timeoutMs = Math.max(200, Math.floor(options?.timeoutMs ?? 8_000));
          yield* Ref.set(shuttingDownRef, true);
          yield* pause;

          const stopAllActiveRuns = Effect.gen(function* () {
            const dbRuns = yield* db.sql<{ readonly id: string }>`
              SELECT id FROM runs WHERE released_at IS NULL
            `.pipe(Effect.catchTag('SqlError', () => Effect.succeed([] as ReadonlyArray<{ readonly id: string }>)));
            const ids = new Set<string>(activeRunIds);
            for (const row of dbRuns) {
              ids.add(row.id);
            }
            for (const runId of ids) {
              yield* executor.stopRun(runId);
            }
          });

          yield* stopAllActiveRuns;

          const waitFibers = Effect.gen(function* () {
            while (inFlightFibers.size > 0) {
              yield* stopAllActiveRuns;
              const snapshot = [...inFlightFibers];
              const allJoined = yield* Effect.forEach(snapshot, (fiber) => Fiber.await(fiber), {
                concurrency: 'unbounded',
              }).pipe(
                Effect.as(true),
                Effect.interruptible,
                Effect.timeoutOrElse({
                  duration: '100 millis',
                  orElse: () => Effect.succeed(false),
                }),
              );
              if (allJoined && inFlightFibers.size === 0) {
                return true;
              }
            }
            return true;
          });

          const finishedInTime = yield* waitFibers.pipe(
            Effect.interruptible,
            Effect.timeoutOrElse({
              duration: `${timeoutMs} millis`,
              orElse: () => Effect.succeed(false),
            }),
          );

          if (!finishedInTime && inFlightFibers.size > 0) {
            const remaining = [...inFlightFibers];
            yield* Effect.logWarning(
              `Scheduler shutdown timed out after ${timeoutMs}ms with ${remaining.length} active fiber(s); interrupting`,
            );
            yield* Fiber.interruptAll(remaining).pipe(
              Effect.interruptible,
              Effect.timeoutOrElse({
                duration: '2 seconds',
                orElse: () => Effect.void,
              }),
            );
          }
        });

      return Scheduler.of({
        notify: signal.notify,
        start,
        pause,
        drain,
        shutdown,
        tickOnce,
      });
    }),
  );
}

export const SchedulerWakeupLive = Layer.effect(
  SchedulerWakeup,
  Effect.map(Scheduler, (scheduler) => ({ notify: scheduler.notify })),
);
