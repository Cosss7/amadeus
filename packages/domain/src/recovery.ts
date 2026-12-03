import { DriverRegistry, ProcessSupervisor } from '@amadeus/execution';
import { Effect } from 'effect';
import { SchedulerConfig } from './config.ts';
import { AmadeusDb } from './db/transactor.ts';
import { nowIso } from './ids.ts';
import {
  loadMentionableTargetsTx,
  parseMentionableTargetsJson,
  publishRunTerminalReplyTx,
  type RunRow,
  type WorkRow,
} from './internal/store.ts';

export const RECOVERY_INTERRUPTED_MESSAGE = '服务重启导致执行中断，已保留会话进度并释放占用' as const;

export interface RecoveryReport {
  readonly reapedProcessGroups: number;
  readonly recoveredPublishedRuns: number;
  readonly requeuedWorks: number;
  readonly interruptedRuns: number;
  readonly resetPreparations: number;
}

export const runStartupRecovery: Effect.Effect<RecoveryReport, never, AmadeusDb | ProcessSupervisor | DriverRegistry> =
  Effect.gen(function* () {
    const db = yield* AmadeusDb;
    const supervisor = yield* ProcessSupervisor;
    const schedulerConfig = yield* SchedulerConfig;
    // Require DriverRegistry to be initialized before startup recovery completes.
    yield* DriverRegistry;

    let reapedProcessGroups = 0;
    let recoveredPublishedRuns = 0;
    let requeuedWorks = 0;
    let interruptedRuns = 0;
    let resetPreparations = 0;

    const unreleasedRuns = yield* db.sql<RunRow>`
    SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
           native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
           published_post_id, released_at, created_at, updated_at
    FROM runs
    WHERE released_at IS NULL
    ORDER BY created_at ASC, rowid ASC
  `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    for (const run of unreleasedRuns) {
      let orphanGroupStillAlive = false;
      if (run.os_pgid !== null) {
        const reaped = yield* supervisor
          .reapOrphanProcessGroup({
            pgid: run.os_pgid,
            bootId: run.os_boot_id,
            startTime: run.os_pgid_start_time,
          })
          .pipe(
            Effect.catch((err) => {
              if (err.reason === 'terminate_failed') {
                orphanGroupStillAlive = true;
              }
              return Effect.logWarning(
                `Startup recovery failed to reap orphan process group -${run.os_pgid}: ${err.message}`,
              ).pipe(Effect.as(false));
            }),
          );
        if (reaped) {
          reapedProcessGroups += 1;
        }
      }

      const now = yield* nowIso;
      const releasedAtToWrite = orphanGroupStillAlive ? null : now;

      const category = yield* db
        .transact((tx) =>
          Effect.gen(function* () {
            const freshRunRows = yield* tx.sql<RunRow>`
            SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                   native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                   published_post_id, released_at, created_at, updated_at
            FROM runs
            WHERE id = ${run.id}
          `;
            const freshRun = freshRunRows[0];
            if (freshRun === undefined || freshRun.released_at !== null) {
              return 'noop' as const;
            }

            const workRows = yield* tx.sql<WorkRow>`
            SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                   stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
            FROM works
            WHERE id = ${freshRun.work_id}
          `;
            const work = workRows[0];
            if (work === undefined) {
              yield* tx.sql`
              UPDATE runs SET status = 'interrupted', released_at = ${releasedAtToWrite}, updated_at = ${now}
              WHERE id = ${freshRun.id}
            `;
              return 'interrupted' as const;
            }

            // Pre-settled terminal Run: Scheduler (or a prior recovery pass blocked by a D-state process)
            // already converged both `runs` and `works`, retaining `released_at IS NULL` solely until
            // `reapOrphanProcessGroup` confirmed the OS process group exited.
            if (
              freshRun.status === 'completed' ||
              freshRun.status === 'failed' ||
              freshRun.status === 'stopped' ||
              freshRun.status === 'interrupted'
            ) {
              if (releasedAtToWrite === null) {
                return 'noop' as const;
              }
              yield* tx.sql`
              UPDATE runs
              SET released_at = ${releasedAtToWrite},
                  updated_at = ${now}
              WHERE id = ${freshRun.id}
            `;
              yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
              if (freshRun.status === 'completed') {
                return 'recovered_published' as const;
              }
              if (work.state === 'queued' || work.state === 'correcting') {
                return 'requeued' as const;
              }
              return 'interrupted' as const;
            }

            // Case B: Reply was already published before crash (including close_thread(finalBody)).
            if (freshRun.published_post_id !== null) {
              yield* tx.sql`
              UPDATE runs
              SET status = 'completed',
                  released_at = ${releasedAtToWrite},
                  updated_at = ${now}
              WHERE id = ${freshRun.id}
            `;
              yield* tx.sql`
              UPDATE works
              SET state = 'completed',
                  diagnostic_phase = ${null},
                  diagnostic_message = ${null},
                  updated_at = ${now}
              WHERE id = ${work.id}
            `;
              yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
              return 'recovered_published' as const;
            }

            // Case A: terminal_output was persisted before crash, but reply was not yet published.
            if (freshRun.terminal_output !== null) {
              const targets =
                parseMentionableTargetsJson(freshRun.mentionable_targets_json) ??
                (yield* loadMentionableTargetsTx(tx.sql, freshRun.thread_id));
              const pubOutcome = yield* publishRunTerminalReplyTx(tx, {
                runId: freshRun.id,
                output: freshRun.terminal_output,
                targets,
                now,
              });

              if (pubOutcome.status === 'validation_failed') {
                const priorFailures = yield* tx.sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM runs
                  WHERE work_id = ${work.id}
                    AND id != ${freshRun.id}
                    AND failure_code = 'publish_validation_failed'
                `;
                const failedCount = (priorFailures[0]?.count ?? 0) + 1;

                const nextRunStatus = work.stop_requested_at !== null ? 'stopped' : 'failed';
                const nextWorkState =
                  work.stop_requested_at !== null
                    ? 'cancelled'
                    : work.kind === 'worker' && failedCount <= schedulerConfig.maxPublishRetries
                      ? 'correcting'
                      : 'failed';
                const diagPhase = work.stop_requested_at !== null ? 'stop' : 'publish';
                const diagMessage =
                  work.stop_requested_at !== null ? 'Stopped by user before reply correction' : pubOutcome.message;

                yield* tx.sql`
                UPDATE runs
                SET status = ${nextRunStatus},
                    failure_code = 'publish_validation_failed',
                    failure_message = ${pubOutcome.message},
                    released_at = ${releasedAtToWrite},
                    updated_at = ${now}
                WHERE id = ${freshRun.id}
              `;
                yield* tx.sql`
                UPDATE works
                SET state = ${nextWorkState},
                    diagnostic_phase = ${diagPhase},
                    diagnostic_message = ${diagMessage},
                    updated_at = ${now}
                WHERE id = ${work.id}
              `;
                yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
                return nextWorkState === 'correcting' ? ('requeued' as const) : ('interrupted' as const);
              }

              yield* tx.sql`
              UPDATE runs
              SET status = 'completed',
                  released_at = ${releasedAtToWrite},
                  updated_at = ${now}
              WHERE id = ${freshRun.id}
            `;
              yield* tx.sql`
              UPDATE works
              SET state = 'completed',
                  diagnostic_phase = ${null},
                  diagnostic_message = ${null},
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
              yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
              return 'recovered_published' as const;
            }

            // Case C: Run was only claimed and never opened a native session.
            if (freshRun.status === 'claimed' && freshRun.native_session_id === null) {
              if (work.stop_requested_at !== null) {
                yield* tx.sql`
                UPDATE runs
                SET status = 'stopped', released_at = ${releasedAtToWrite}, updated_at = ${now}
                WHERE id = ${freshRun.id}
              `;
                yield* tx.sql`
                UPDATE works
                SET state = 'cancelled',
                    diagnostic_phase = 'stop',
                    diagnostic_message = 'Stopped before session opened',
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
                yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
                return 'interrupted' as const;
              }

              // Preserve priority correcting state if this work already had a publish validation failure.
              const priorValidationFailures = yield* tx.sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM runs
                WHERE work_id = ${work.id}
                  AND failure_code = 'publish_validation_failed'
              `;
              const nextWorkState = (priorValidationFailures[0]?.count ?? 0) > 0 ? 'correcting' : 'queued';

              yield* tx.sql`
              UPDATE runs
              SET status = 'interrupted', released_at = ${releasedAtToWrite}, updated_at = ${now}
              WHERE id = ${freshRun.id}
            `;
              yield* tx.sql`
              UPDATE works
              SET state = ${nextWorkState}, updated_at = ${now}
              WHERE id = ${work.id}
            `;
              yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
              return 'requeued' as const;
            }

            // Case D: Run was in session_ready / running without terminal_output.
            // Preserve sessions.native_session_id and session_delivered_posts untouched,
            // mark interrupted (or stopped if stop_requested_at was set), and unlock once orphan group is reaped.
            const wasStopRequested = work.stop_requested_at !== null;
            const runStatus = wasStopRequested ? 'stopped' : 'interrupted';
            const workState = wasStopRequested ? 'cancelled' : 'interrupted';
            const diagPhase = wasStopRequested ? 'stop' : 'execute';
            const diagMessage = wasStopRequested ? '服务重启时已停止原执行并释放占用' : RECOVERY_INTERRUPTED_MESSAGE;

            yield* tx.sql`
            UPDATE runs
            SET status = ${runStatus},
                failure_code = ${wasStopRequested ? 'stopped' : 'interrupted'},
                failure_message = ${diagMessage},
                released_at = ${releasedAtToWrite},
                updated_at = ${now}
            WHERE id = ${freshRun.id}
          `;
            yield* tx.sql`
            UPDATE works
            SET state = ${workState},
                diagnostic_phase = ${diagPhase},
                diagnostic_message = ${diagMessage},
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
            yield* tx.notify({ threads: true, threadIds: [freshRun.thread_id] });
            return 'interrupted' as const;
          }),
        )
        .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

      if (category === 'recovered_published') {
        recoveredPublishedRuns += 1;
      } else if (category === 'requeued') {
        requeuedWorks += 1;
      } else if (category === 'interrupted') {
        interruptedRuns += 1;
      }
    }

    // Reset any project_directory_bindings or thread_workspaces stuck in 'preparing' back to 'queued'.
    const resetNow = yield* nowIso;
    resetPreparations = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const stuckDirs = yield* tx.sql<{ readonly id: string }>`
          SELECT id FROM project_directory_bindings WHERE state = 'preparing'
        `;
          if (stuckDirs.length > 0) {
            yield* tx.sql`
            UPDATE project_directory_bindings
            SET state = 'queued', updated_at = ${resetNow}
            WHERE state = 'preparing'
          `;
          }

          const stuckWorkspaces = yield* tx.sql<{ readonly id: string; readonly thread_id: string }>`
          SELECT id, thread_id FROM thread_workspaces WHERE state = 'preparing'
        `;
          if (stuckWorkspaces.length > 0) {
            yield* tx.sql`
            UPDATE thread_workspaces
            SET state = 'queued', updated_at = ${resetNow}
            WHERE state = 'preparing'
          `;
          }

          if (stuckDirs.length > 0 || stuckWorkspaces.length > 0) {
            yield* tx.notify({
              directory: stuckDirs.length > 0,
              threads: stuckWorkspaces.length > 0,
              threadIds: stuckWorkspaces.map((w) => w.thread_id),
            });
          }

          return stuckDirs.length + stuckWorkspaces.length;
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    return {
      reapedProcessGroups,
      recoveredPublishedRuns,
      requeuedWorks,
      interruptedRuns,
      resetPreparations,
    };
  });
