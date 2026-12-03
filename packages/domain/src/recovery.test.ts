import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ProcessSupervisor, type UnixProcessInspector } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { CollaborationService } from './collaboration.ts';
import { AmadeusDb } from './db/transactor.ts';
import { ROUTER_AGENT_ID } from './ids.ts';
import { RECOVERY_INTERRUPTED_MESSAGE, runStartupRecovery } from './recovery.ts';
import { Scheduler } from './scheduler.ts';
import { makeDomainTestEnv, waitForCondition, withTempDir } from './test-helpers.ts';

describe('@amadeus/domain StartupRecovery', () => {
  it.live(
    'recovers all 4 crash cases (A/B/C/D) deterministically, resets stuck preparations, and unlocks resources',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const dirA = join(baseDir, 'projects', 'p-a');
          mkdirSync(dirA, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;
            const scheduler = yield* Scheduler;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'RecoveryProj', path: dirA });
            const now = new Date().toISOString();

            // Create 4 separate threads, one for each crash case.
            const tA = yield* collab.createThread({
              clientId: 'rec-a',
              projectId: project.id,
              title: 'Case A: terminal_output unpublished',
              body: 'Work A',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const tB = yield* collab.createThread({
              clientId: 'rec-b',
              projectId: project.id,
              title: 'Case B: already published before crash',
              body: 'Work B',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const tC = yield* collab.createThread({
              clientId: 'rec-c',
              projectId: project.id,
              title: 'Case C: claimed without native session',
              body: 'Work C',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const tD = yield* collab.createThread({
              clientId: 'rec-d',
              projectId: project.id,
              title: 'Case D: running mid-turn crash',
              body: 'Work D',
              mention: { kind: 'registered_agent', id: worker.id },
            });

            // Mark all linked prep works completed & contexts resolved so tests focus on the 4 worker works.
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation'`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}'`;

            const workA = tA.posts[0]!.work!;
            const taA = tA.threadAgents[0]!;
            const workB = tB.posts[0]!.work!;
            const taB = tB.threadAgents[0]!;
            const workC = tC.posts[0]!.work!;
            const taC = tC.threadAgents[0]!;
            const workD = tD.posts[0]!.work!;
            const taD = tD.threadAgents[0]!;

            // --- Case A: terminal_output saved before crash, published_post_id IS NULL ---
            yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workA.id}`;
            yield* db.sql`
            INSERT INTO runs (
              id, work_id, thread_id, session_id, workspace_id, status,
              native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
            ) VALUES (
              'run-case-a', ${workA.id}, ${tA.thread.id}, ${taA.sessionId}, ${tA.workspace!.id}, 'running',
              'native-a', 'Recovered reply from Case A @你', NULL, NULL, ${now}, ${now}
            )
          `;

            // --- Case B: terminal_output AND published_post_id already saved before crash ---
            yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workB.id}`;
            yield* db.sql`
            INSERT INTO posts (
              id, thread_id, sequence, author_kind, author_id, author_name,
              initial_body, current_body, created_at
            ) VALUES (
              'post-case-b-reply', ${tB.thread.id}, 2, 'agent', ${taB.id}, ${taB.name},
              'Already published reply B', 'Already published reply B', ${now}
            )
          `;
            yield* db.sql`
            INSERT INTO runs (
              id, work_id, thread_id, session_id, workspace_id, status,
              native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
            ) VALUES (
              'run-case-b', ${workB.id}, ${tB.thread.id}, ${taB.sessionId}, ${tB.workspace!.id}, 'running',
              'native-b', 'Already published reply B', 'post-case-b-reply', NULL, ${now}, ${now}
            )
          `;

            // --- Case C: claimed without native_session_id ---
            yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workC.id}`;
            yield* db.sql`
            INSERT INTO runs (
              id, work_id, thread_id, session_id, workspace_id, status,
              native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
            ) VALUES (
              'run-case-c', ${workC.id}, ${tC.thread.id}, ${taC.sessionId}, ${tC.workspace!.id}, 'claimed',
              NULL, NULL, NULL, NULL, ${now}, ${now}
            )
          `;

            // --- Case D: running mid-turn with native_session_id & delivered posts ---
            yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workD.id}`;
            yield* db.sql`UPDATE sessions SET native_session_id = 'native-d-preserved' WHERE id = ${taD.sessionId}`;
            yield* db.sql`
            INSERT INTO runs (
              id, work_id, thread_id, session_id, workspace_id, status,
              native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
            ) VALUES (
              'run-case-d', ${workD.id}, ${tD.thread.id}, ${taD.sessionId}, ${tD.workspace!.id}, 'running',
              'native-d-preserved', NULL, NULL, NULL, ${now}, ${now}
            )
          `;
            yield* db.sql`
            INSERT INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
            VALUES (${taD.sessionId}, ${tD.posts[0]!.id}, 'run-case-d', ${now})
          `;

            // --- Stuck preparing project directory & thread workspace ---
            yield* db.sql`UPDATE project_directory_bindings SET state = 'preparing' WHERE project_id = ${project.id}`;
            yield* db.sql`UPDATE thread_workspaces SET state = 'preparing' WHERE id = ${tA.workspace!.id}`;

            // Run startup self-healing recovery!
            const report = yield* runStartupRecovery;
            expect(report.recoveredPublishedRuns).toBe(2);
            expect(report.requeuedWorks).toBe(1);
            expect(report.interruptedRuns).toBe(1);
            expect(report.resetPreparations).toBe(2);

            // Verify ALL unreleased runs are now released!
            const remainingUnreleased = yield* db.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM runs WHERE released_at IS NULL
          `;
            expect(remainingUnreleased[0]?.count).toBe(0);

            // Verify Case A: reply published + pending_question registered + completed.
            const detailA = yield* collab.getThread(tA.thread.id);
            expect(detailA.posts.length).toBe(2);
            expect(detailA.posts[1]?.body).toBe('Recovered reply from Case A @你');
            expect(detailA.posts[1]?.needsReply).toBe(true);
            expect(detailA.posts[0]?.work?.state).toBe('completed');
            const runA = yield* db.sql<{ readonly status: string }>`
            SELECT status FROM runs WHERE id = 'run-case-a'
          `;
            expect(runA[0]?.status).toBe('completed');

            // Verify Case B: still exactly 2 posts (no duplicate!) + completed.
            const detailB = yield* collab.getThread(tB.thread.id);
            expect(detailB.posts.length).toBe(2);
            expect(detailB.posts[0]?.work?.state).toBe('completed');
            const runB = yield* db.sql<{ readonly status: string }>`
            SELECT status FROM runs WHERE id = 'run-case-b'
          `;
            expect(runB[0]?.status).toBe('completed');

            // Verify Case C: auto-requeued!
            const detailC = yield* collab.getThread(tC.thread.id);
            expect(detailC.posts[0]?.work?.state).toBe('queued');

            // Verify Case D: native_session_id & session_delivered_posts preserved, work marked interrupted & unlocked!
            const detailD = yield* collab.getThread(tD.thread.id);
            expect(detailD.posts[0]?.work?.state).toBe('interrupted');
            expect(detailD.posts[0]?.work?.diagnostic).toEqual({
              phase: 'execute',
              message: RECOVERY_INTERRUPTED_MESSAGE,
            });
            const sessD = yield* db.sql<{ readonly native_session_id: string | null }>`
            SELECT native_session_id FROM sessions WHERE id = ${taD.sessionId}
          `;
            expect(sessD[0]?.native_session_id).toBe('native-d-preserved');
            const deliveredD = yield* db.sql<{ readonly post_id: string }>`
            SELECT post_id FROM session_delivered_posts WHERE session_id = ${taD.sessionId}
          `;
            expect(deliveredD.map((r) => r.post_id)).toEqual([tD.posts[0]!.id]);

            // Verify stuck preparations were reset to 'queued'.
            const dirAfter = yield* collab.getProjectDirectory(project.id);
            expect(dirAfter.state).toBe('queued');
            expect((yield* collab.getThread(tA.thread.id)).workspace?.state).toBe('queued');

            // Running recovery a second time is a complete no-op with zero duplicates!
            const secondReport = yield* runStartupRecovery;
            expect(secondReport).toEqual({
              reapedProcessGroups: 0,
              recoveredPublishedRuns: 0,
              requeuedWorks: 0,
              interruptedRuns: 0,
              resetPreparations: 0,
            });
            expect((yield* collab.getThread(tA.thread.id)).posts.length).toBe(2);

            // Because Case C requeued tC cleanly (C4) and Case D unlocked taD immediately,
            // starting Scheduler MUST execute BOTH Case C to completion AND Case D's resumed work!
            let resumedNativeId: string | undefined;
            env.controller.onSession(taC.sessionId, () =>
              Effect.succeed({ kind: 'reply' as const, text: 'Case C executed cleanly after recovery!' }),
            );
            env.controller.onSession(taD.sessionId, (ctx) =>
              Effect.sync(() => {
                resumedNativeId = ctx.request.nativeSessionId;
                return { kind: 'reply' as const, text: 'Resumed after crash!' };
              }),
            );

            yield* collab.createPost(tD.thread.id, {
              clientId: 'post-d-resume',
              body: 'Please continue after restart',
              mention: { kind: 'thread_agent', id: taD.id },
            });

            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* scheduler.start;
                yield* waitForCondition(
                  collab
                    .getThread(tC.thread.id)
                    .pipe(
                      Effect.map(
                        (d) =>
                          d.posts[0]?.work?.state === 'completed' &&
                          d.posts.some((p) => p.body === 'Case C executed cleanly after recovery!'),
                      ),
                    ),
                  { maxAttempts: 150, intervalMs: 20 },
                );
                yield* waitForCondition(
                  collab
                    .getThread(tD.thread.id)
                    .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Resumed after crash!'))),
                  { maxAttempts: 150, intervalMs: 20 },
                );
                yield* scheduler.drain;
              }),
            );

            expect(resumedNativeId).toBe('native-d-preserved');
          }).pipe(Effect.provide(env.layer));
        }),
      ),
  );

  it.live('handles Case C for Turn 2+ and correcting runs, and recovers Router unpublished terminal_output', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const dirA = join(baseDir, 'projects', 'p-rec-edge');
        mkdirSync(dirA, { recursive: true });
        const env = makeDomainTestEnv({ baseDir });

        yield* Effect.gen(function* () {
          const collab = yield* CollaborationService;
          const db = yield* AmadeusDb;

          yield* collab.setRouterAgent({ driverId: 'fake' });
          const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
          const project = yield* collab.createProject({ name: 'RecEdge', path: dirA });
          const now = new Date().toISOString();

          // 1. Turn 2+ Worker run stuck in 'claimed' (sessions.native_session_id IS NOT NULL, runs.native_session_id IS NULL).
          const tTurn2 = yield* collab.createThread({
            clientId: 'rec-turn2',
            projectId: project.id,
            title: 'Turn 2+ claimed crash',
            body: 'Turn 1',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          const taTurn2 = tTurn2.threadAgents[0]!;
          yield* db.sql`UPDATE works SET state = 'completed' WHERE thread_id = ${tTurn2.thread.id}`;
          yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}'`;
          yield* db.sql`UPDATE sessions SET native_session_id = 'native-turn2-existing' WHERE id = ${taTurn2.sessionId}`;

          const postTurn2 = yield* collab.createPost(tTurn2.thread.id, {
            clientId: 'post-turn2',
            body: 'Turn 2',
            mention: { kind: 'thread_agent', id: taTurn2.id },
          });
          const workTurn2 = postTurn2.work!;
          yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workTurn2.id}`;
          yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (
                'run-turn2-claimed', ${workTurn2.id}, ${tTurn2.thread.id}, ${taTurn2.sessionId}, ${tTurn2.workspace!.id}, 'claimed',
                NULL, NULL, NULL, NULL, ${now}, ${now}
              )
            `;

          // 2. Correcting run stuck in 'claimed' (prior run had publish_validation_failed).
          const tCorr = yield* collab.createThread({
            clientId: 'rec-corr',
            projectId: project.id,
            title: 'Correcting claimed crash',
            body: 'Need fix',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          const taCorr = tCorr.threadAgents[0]!;
          const workCorr = tCorr.posts[0]!.work!;
          yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation' AND thread_id = ${tCorr.thread.id}`;
          yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}' WHERE work_id = ${workCorr.id}`;
          yield* db.sql`UPDATE sessions SET native_session_id = 'native-corr' WHERE id = ${taCorr.sessionId}`;
          yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, terminal_output, failure_code, failure_message, released_at, created_at, updated_at
              ) VALUES (
                'run-corr-prev', ${workCorr.id}, ${tCorr.thread.id}, ${taCorr.sessionId}, ${tCorr.workspace!.id}, 'failed',
                'native-corr', '@ghost', 'publish_validation_failed', 'Unknown mention', ${now}, ${now}, ${now}
              )
            `;
          yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workCorr.id}`;
          yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (
                'run-corr-claimed', ${workCorr.id}, ${tCorr.thread.id}, ${taCorr.sessionId}, ${tCorr.workspace!.id}, 'claimed',
                NULL, NULL, NULL, NULL, ${now}, ${now}
              )
            `;

          // 3. Router run with unpublished terminal_output -> published cleanly!
          const tRouter = yield* collab.createThread({
            clientId: 'rec-router',
            projectId: project.id,
            title: 'Router recovery',
            body: '@Christina summarize',
            mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
          });
          const workRouter = tRouter.posts[0]!.work!;
          yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workRouter.id}`;
          yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (
                'run-router-a', ${workRouter.id}, ${tRouter.thread.id}, ${workRouter.sessionId}, NULL, 'running',
                'native-router', 'Christina recovered reply', NULL, NULL, ${now}, ${now}
              )
            `;

          const report = yield* runStartupRecovery;
          expect(report.requeuedWorks).toBe(2);
          expect(report.recoveredPublishedRuns).toBe(1);

          // Turn 2+ claimed run requeued to 'queued' and kept native_session_id on session.
          const detailTurn2 = yield* collab.getThread(tTurn2.thread.id);
          expect(detailTurn2.posts.find((p) => p.id === postTurn2.id)?.work?.state).toBe('queued');
          const sessTurn2 = yield* db.sql<{ readonly native_session_id: string | null }>`
              SELECT native_session_id FROM sessions WHERE id = ${taTurn2.sessionId}
            `;
          expect(sessTurn2[0]?.native_session_id).toBe('native-turn2-existing');

          // Correcting claimed run requeued to 'correcting'!
          const detailCorr = yield* collab.getThread(tCorr.thread.id);
          expect(detailCorr.posts[0]?.work?.state).toBe('correcting');

          // Router run published its recovered reply!
          const detailRouter = yield* collab.getThread(tRouter.thread.id);
          expect(detailRouter.posts.some((p) => p.body === 'Christina recovered reply')).toBe(true);
          expect(detailRouter.posts[0]?.work?.state).toBe('completed');
        }).pipe(Effect.provide(env.layer));
      }),
    ),
  );

  it.live('counts reapedProcessGroups only when a persisted Unix PGID matches boot_id and live start_time', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const dirA = join(baseDir, 'projects', 'p-reap');
        mkdirSync(dirA, { recursive: true });
        const env = makeDomainTestEnv({ baseDir });

        const liveGroups = new Set<number>([7100, 7200]);
        const signaled: Array<number> = [];
        const mockInspector: UnixProcessInspector = {
          isWin32: () => false,
          selfPid: () => 9000,
          parentPid: () => 9001,
          getSelfProcessGroupId: () => 9000,
          getBootId: () => 'boot-live',
          getProcessStartTime: (pid) => (pid === 7100 ? '1001' : pid === 7200 ? '9999' : null),
          isProcessGroupEmpty: (pgid) => !liveGroups.has(pgid),
          sendProcessGroupSignal: (pgid) => {
            signaled.push(pgid);
            liveGroups.delete(pgid);
          },
        };
        const layerWithMockSupervisor = Layer.merge(env.layer, ProcessSupervisor.makeLayer(mockInspector));

        yield* Effect.gen(function* () {
          const collab = yield* CollaborationService;
          const db = yield* AmadeusDb;

          yield* collab.setRouterAgent({ driverId: 'fake' });
          const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
          const project = yield* collab.createProject({ name: 'ReapProj', path: dirA });
          const now = new Date().toISOString();

          const tMatch = yield* collab.createThread({
            clientId: 'reap-match',
            projectId: project.id,
            title: 'Matching PGID',
            body: 'A',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          const tMismatch = yield* collab.createThread({
            clientId: 'reap-mismatch',
            projectId: project.id,
            title: 'Mismatched start_time PGID',
            body: 'B',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          const tMissing = yield* collab.createThread({
            clientId: 'reap-missing',
            projectId: project.id,
            title: 'Missing identity PGID',
            body: 'C',
            mention: { kind: 'registered_agent', id: worker.id },
          });

          yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation'`;
          yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}'`;

          const ta1 = tMatch.threadAgents[0]!;
          const ta2 = tMismatch.threadAgents[0]!;
          const ta3 = tMissing.threadAgents[0]!;

          yield* db.sql`
            INSERT INTO runs (
              id, work_id, thread_id, session_id, workspace_id, status,
              os_pgid, os_boot_id, os_pgid_start_time, native_session_id, created_at, updated_at
            ) VALUES
              ('run-match', ${tMatch.posts[0]!.work!.id}, ${tMatch.thread.id}, ${ta1.sessionId}, ${tMatch.workspace!.id}, 'running', 7100, 'boot-live', '1001', 'ns-1', ${now}, ${now}),
              ('run-mismatch', ${tMismatch.posts[0]!.work!.id}, ${tMismatch.thread.id}, ${ta2.sessionId}, ${tMismatch.workspace!.id}, 'running', 7200, 'boot-live', '2002', 'ns-2', ${now}, ${now}),
              ('run-missing', ${tMissing.posts[0]!.work!.id}, ${tMissing.thread.id}, ${ta3.sessionId}, ${tMissing.workspace!.id}, 'running', 7300, NULL, NULL, 'ns-3', ${now}, ${now})
          `;

          const report = yield* runStartupRecovery;
          expect(report.reapedProcessGroups).toBe(1);
          expect(signaled).toEqual([7100]);
        }).pipe(Effect.provide(layerWithMockSupervisor));
      }),
    ),
  );

  it.live(
    'uses persisted mentionable_targets_json in Case A and transitions Worker validation failures into correcting',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const dirA = join(baseDir, 'projects', 'p-case-a-correcting');
          mkdirSync(dirA, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;
            const scheduler = yield* Scheduler;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'CorrectingRec', path: dirA });
            const now = new Date().toISOString();

            const thread = yield* collab.createThread({
              clientId: 'rec-case-a-corr',
              projectId: project.id,
              title: 'Case A correcting retry',
              body: 'Run task',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const work = thread.posts[0]!.work!;
            const ta = thread.threadAgents[0]!;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation'`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}'`;
            yield* db.sql`UPDATE sessions SET native_session_id = 'native-corr-a' WHERE id = ${ta.sessionId}`;

            // Register a brand-new Agent AFTER the run claimed its frozen targets!
            yield* collab.createAgent({ name: 'latecomer', driverId: 'fake' });
            const frozenTargets = JSON.stringify({
              registeredAgents: [{ id: worker.id, name: worker.name }],
              threadAgents: [{ id: ta.id, name: ta.name }],
            });

            yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${work.id}`;
            yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, mentionable_targets_json, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (
                'run-frozen-fail', ${work.id}, ${thread.thread.id}, ${ta.sessionId}, ${thread.workspace!.id}, 'running',
                'native-corr-a', ${frozenTargets}, 'Handing off to @latecomer', NULL, NULL, ${now}, ${now}
              )
            `;

            const report = yield* runStartupRecovery;
            expect(report.requeuedWorks).toBe(1);

            // Because @latecomer was NOT in the frozen mentionable_targets_json, validation fails and enters correcting!
            const afterRec = yield* collab.getThread(thread.thread.id);
            expect(afterRec.posts[0]?.work?.state).toBe('correcting');
            expect(afterRec.posts[0]?.work?.diagnostic?.phase).toBe('publish');
            expect(afterRec.posts[0]?.work?.diagnostic?.message).toContain('@latecomer');

            // Starting Scheduler dispatches the correction turn and finishes the Work!
            env.controller.onSession(ta.sessionId, () =>
              Effect.succeed({ kind: 'reply' as const, text: 'Corrected reply without invalid mention.' }),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* scheduler.start;
                yield* waitForCondition(
                  collab.getThread(thread.thread.id).pipe(Effect.map((d) => d.posts[0]?.work?.state === 'completed')),
                  { maxAttempts: 150, intervalMs: 20 },
                );
                yield* scheduler.drain;
              }),
            );

            const finalDetail = yield* collab.getThread(thread.thread.id);
            expect(finalDetail.posts.some((p) => p.body === 'Corrected reply without invalid mention.')).toBe(true);
          }).pipe(Effect.provide(env.layer));
        }),
      ),
  );

  it.live(
    'preserves pre-settled terminal Runs (queued/correcting/completed) left unreleased on shutdown and retains released_at when D-state orphan PGID fails termination',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const dirA = join(baseDir, 'projects', 'p-presettled');
          mkdirSync(dirA, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          let dStateStuck = true;
          const liveGroups = new Set<number>([8101, 8102, 8103]);
          const mockInspector: UnixProcessInspector = {
            isWin32: () => false,
            selfPid: () => 9000,
            parentPid: () => 9001,
            getSelfProcessGroupId: () => 9000,
            getBootId: () => 'boot-presettled',
            getProcessStartTime: (pid) =>
              pid === 8101 ? '2001' : pid === 8102 ? '2002' : pid === 8103 ? '2003' : null,
            isProcessGroupEmpty: (pgid) => !liveGroups.has(pgid),
            sendProcessGroupSignal: (pgid) => {
              if (pgid === 8103 && dStateStuck) {
                // Simulate unkillable kernel D-state process ignoring SIGTERM & SIGKILL!
                return;
              }
              liveGroups.delete(pgid);
            },
          };
          const fastReapSupervisorLayer = Layer.effect(
            ProcessSupervisor,
            Effect.gen(function* () {
              const base = yield* ProcessSupervisor;
              return ProcessSupervisor.of({
                ...base,
                reapOrphanProcessGroup: (target) =>
                  base.reapOrphanProcessGroup(target, { timeoutMs: 60, gracePeriodMs: 25, pollIntervalMs: 10 }),
              });
            }),
          ).pipe(Layer.provide(ProcessSupervisor.makeLayer(mockInspector)));
          const layerWithMockSupervisor = Layer.merge(env.layer, fastReapSupervisorLayer);

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'PreSettledRec', path: dirA });
            const now = new Date().toISOString();

            // 1. Shutdown-settled claimed run (`status = 'interrupted'`, `works.state = 'correcting'`, `released_at = NULL`).
            const tCorr = yield* collab.createThread({
              clientId: 'rec-presettled-corr',
              projectId: project.id,
              title: 'Pre-settled correcting',
              body: 'Fix reply',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const workCorr = tCorr.posts[0]!.work!;
            const taCorr = tCorr.threadAgents[0]!;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation' AND thread_id = ${tCorr.thread.id}`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}' WHERE work_id = ${workCorr.id}`;
            yield* db.sql`
              UPDATE works
              SET state = 'correcting',
                  diagnostic_phase = 'publish',
                  diagnostic_message = 'Unknown mention @ghost'
              WHERE id = ${workCorr.id}
            `;
            yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                os_pgid, os_boot_id, os_pgid_start_time, failure_code, failure_message, released_at, created_at, updated_at
              ) VALUES (
                'run-presettled-corr', ${workCorr.id}, ${tCorr.thread.id}, ${taCorr.sessionId}, ${tCorr.workspace!.id}, 'interrupted',
                8101, 'boot-presettled', '2001', 'interrupted', 'Shutdown before session opened', NULL, ${now}, ${now}
              )
            `;

            // 2. Shutdown-settled claimed run (`status = 'interrupted'`, `works.state = 'queued'`, `released_at = NULL`).
            const tQueued = yield* collab.createThread({
              clientId: 'rec-presettled-queued',
              projectId: project.id,
              title: 'Pre-settled queued',
              body: 'Run queued',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const workQueued = tQueued.posts[0]!.work!;
            const taQueued = tQueued.threadAgents[0]!;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation' AND thread_id = ${tQueued.thread.id}`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}' WHERE work_id = ${workQueued.id}`;
            yield* db.sql`UPDATE works SET state = 'queued' WHERE id = ${workQueued.id}`;
            yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                os_pgid, os_boot_id, os_pgid_start_time, failure_code, failure_message, released_at, created_at, updated_at
              ) VALUES (
                'run-presettled-queued', ${workQueued.id}, ${tQueued.thread.id}, ${taQueued.sessionId}, ${tQueued.workspace!.id}, 'interrupted',
                8102, 'boot-presettled', '2002', 'interrupted', 'Shutdown before session opened', NULL, ${now}, ${now}
              )
            `;

            // 3. Crashed Case A run whose Unix PGID 8103 is stuck in unkillable D-state on pass 1!
            const tDState = yield* collab.createThread({
              clientId: 'rec-dstate-a',
              projectId: project.id,
              title: 'D-state Case A',
              body: 'Run D-state',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const workDState = tDState.posts[0]!.work!;
            const taDState = tDState.threadAgents[0]!;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation' AND thread_id = ${tDState.thread.id}`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}' WHERE work_id = ${workDState.id}`;
            yield* db.sql`UPDATE works SET state = 'running' WHERE id = ${workDState.id}`;
            yield* db.sql`
              INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                os_pgid, os_boot_id, os_pgid_start_time, native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (
                'run-dstate-a', ${workDState.id}, ${tDState.thread.id}, ${taDState.sessionId}, ${tDState.workspace!.id}, 'running',
                8103, 'boot-presettled', '2003', 'native-ds', 'Published despite D-state child', NULL, NULL, ${now}, ${now}
              )
            `;

            // Pass 1: 8101 & 8102 are reaped and unlocked WITHOUT overwriting `correcting`/`queued` to `interrupted`;
            // 8103 fails termination (D-state), publishes reply ONCE, settles status='completed', and retains released_at IS NULL!
            const pass1 = yield* runStartupRecovery;
            expect(pass1.reapedProcessGroups).toBe(2);
            expect(pass1.requeuedWorks).toBe(2);
            expect(pass1.recoveredPublishedRuns).toBe(1);

            const afterCorr = yield* collab.getThread(tCorr.thread.id);
            expect(afterCorr.posts[0]?.work?.state).toBe('correcting');
            expect(afterCorr.posts[0]?.work?.diagnostic).toEqual({
              phase: 'publish',
              message: 'Unknown mention @ghost',
            });

            const afterQueued = yield* collab.getThread(tQueued.thread.id);
            expect(afterQueued.posts[0]?.work?.state).toBe('queued');

            const afterDStatePass1 = yield* collab.getThread(tDState.thread.id);
            expect(afterDStatePass1.posts.length).toBe(2);
            expect(afterDStatePass1.posts[1]?.body).toBe('Published despite D-state child');
            expect(afterDStatePass1.posts[0]?.work?.state).toBe('completed');
            expect(afterDStatePass1.posts[0]?.work?.cleanupPending).toBe(true);
            const stillLockedRows = yield* db.sql<{ readonly id: string }>`
              SELECT id FROM runs WHERE released_at IS NULL
            `;
            expect(stillLockedRows.map((r) => r.id)).toEqual(['run-dstate-a']);

            // Pass 2: D-state process unblocks -> reaped and unlocked cleanly with ZERO duplicate posts!
            dStateStuck = false;
            const pass2 = yield* runStartupRecovery;
            expect(pass2.reapedProcessGroups).toBe(1);
            expect(pass2.recoveredPublishedRuns).toBe(1);

            const afterDStatePass2 = yield* collab.getThread(tDState.thread.id);
            expect(afterDStatePass2.posts.length).toBe(2);
            expect(afterDStatePass2.posts[0]?.work?.cleanupPending).toBeUndefined();
            const remainingUnreleased = yield* db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM runs WHERE released_at IS NULL
            `;
            expect(remainingUnreleased[0]?.count).toBe(0);
          }).pipe(Effect.provide(layerWithMockSupervisor));
        }),
      ),
  );
});
