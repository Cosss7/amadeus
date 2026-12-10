import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { RECOVERY_INTERRUPTED_MESSAGE } from '../../packages/domain/src/index.ts';
import { FakeDriverController } from '../../packages/drivers/src/index.ts';
import { createGitRepo, runApi, startTestDaemon, waitFor, withTempDir } from './helpers.ts';

describe('E2E Crash Recovery across Real Daemon Restarts', () => {
  it(
    'recovers unpublished terminal_output once before HTTP bind, interrupts mid-turn run preserving native_session_id & delivered posts, and immediately unlocks both Threads',
    { timeout: 45_000 },
    async () => {
      await withTempDir('amadeus-e2e-crash-recovery-', async (dir) => {
        const repoDir = await createGitRepo(join(dir, 'repo'));
        const dbPath = join(dir, 'recovery.db');
        const configPath = join(dir, 'config.yaml');

        await writeFile(
          configPath,
          [
            'addr: 127.0.0.1:0',
            `database: ${JSON.stringify(dbPath)}`,
            'execution:',
            '  roots:',
            `    - ${JSON.stringify(repoDir)}`,
            `  workspaceRoot: ${JSON.stringify(join(dir, 'workspaces'))}`,
          ].join('\n'),
          'utf8',
        );

        let threadAId = '';
        let threadBId = '';
        let taAId = '';
        let taASessionId = '';
        let wsAId = '';
        let taBId = '';
        let taBSessionId = '';
        let wsBId = '';

        // -----------------------------------------------------------------
        // Phase 1: Start daemon #1, configure Christina + Worker + Project
        //          + Thread A & Thread B, wait for Turn 1 completion, stop #1.
        // -----------------------------------------------------------------
        const controller1 = new FakeDriverController();
        controller1.setDefaultHandler((ctx) =>
          Effect.gen(function* () {
            if (
              ctx.request.tools?.some((t) => t.name === 'prepare_worker_context') &&
              ctx.request.prompt.includes('prepare_worker_context')
            ) {
              yield* ctx.emitSessionOpened();
              yield* ctx.emitInputAccepted();
              yield* ctx.invokeTool({
                action: 'prepare_worker_context',
                operationId: `prep-${ctx.request.runId}`,
              });
              return { kind: 'reply' as const, text: 'Prep done' };
            }
            return { kind: 'reply' as const, text: 'Initial turn 1 complete' };
          }),
        );

        const daemon1 = await startTestDaemon({ configFile: configPath, cwd: dir, fakeController: controller1 });
        try {
          const { client } = daemon1;

          await runApi(client.directory.setRouterAgent({ payload: { driverId: 'fake' } }));
          const worker = await runApi(
            client.directory.createAgent({ payload: { name: 'RecoveryWorker', driverId: 'fake' } }),
          );
          const project = await runApi(
            client.directory.createProject({ payload: { name: 'RecoveryProj', path: repoDir } }),
          );

          await waitFor(
            async () => {
              const d = await runApi(client.directory.getProjectDirectory({ params: { id: project.id } }));
              return d.state === 'ready' ? d : undefined;
            },
            { label: 'daemon #1 project directory ready' },
          );

          const tA = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'rec-e2e-a',
                title: 'Thread A (unpublished terminal output)',
                projectId: project.id,
                body: 'Setup Thread A',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );
          const tB = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'rec-e2e-b',
                title: 'Thread B (mid-turn crash)',
                projectId: project.id,
                body: 'Setup Thread B',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );

          const readyA = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: tA.thread.id } }));
              return d.posts[0]?.work?.state === 'completed' && d.workspace?.state === 'ready' ? d : undefined;
            },
            { label: 'Thread A turn 1 completed' },
          );
          const readyB = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: tB.thread.id } }));
              return d.posts[0]?.work?.state === 'completed' && d.workspace?.state === 'ready' ? d : undefined;
            },
            { label: 'Thread B turn 1 completed' },
          );

          threadAId = readyA.thread.id;
          taAId = readyA.threadAgents[0]!.id;
          taASessionId = readyA.threadAgents[0]!.sessionId;
          wsAId = readyA.workspace!.id;

          threadBId = readyB.thread.id;
          taBId = readyB.threadAgents[0]!.id;
          taBSessionId = readyB.threadAgents[0]!.sessionId;
          wsBId = readyB.workspace!.id;
        } finally {
          await daemon1.stop();
        }

        // -----------------------------------------------------------------
        // Phase 2: Seed realistic post-crash state directly into recovery.db
        // -----------------------------------------------------------------
        const now = new Date().toISOString();
        const postACrashId = 'post_crash_a_trigger';
        const workACrashId = 'work_crash_a';
        const runACrashId = 'run_crash_a';
        const postBCrashId = 'post_crash_b_trigger';
        const workBCrashId = 'work_crash_b';
        const runBCrashId = 'run_crash_b';
        const preservedNativeSessionId = 'native-session-b-preserved-before-crash';

        const sqlite = new DatabaseSync(dbPath);
        try {
          sqlite.exec('PRAGMA foreign_keys = ON');

          // Thread A: unreleased Run with saved terminal_output and published_post_id IS NULL.
          sqlite
            .prepare(
              `INSERT INTO posts (
                id, thread_id, sequence, author_kind, author_id, author_name,
                client_id, initial_body, current_body, mention_kind, mention_id, mention_name, created_at
              ) VALUES (?, ?, 3, 'user', 'local-user', '你', 'crash-a-3', ?, ?, 'thread_agent', ?, 'RecoveryWorker', ?)`,
            )
            .run(postACrashId, threadAId, 'Trigger before crash A', 'Trigger before crash A', taAId, now);

          sqlite
            .prepare(
              `INSERT INTO works (
                id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at
              ) VALUES (?, ?, ?, 'worker', ?, ?, 2, 'running', ?, ?)`,
            )
            .run(workACrashId, threadAId, postACrashId, taAId, taASessionId, now, now);

          sqlite
            .prepare(
              `INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'running', 'native-a-before-crash', ?, NULL, NULL, ?, ?)`,
            )
            .run(
              runACrashId,
              workACrashId,
              threadAId,
              taASessionId,
              wsAId,
              'Crash-saved reply for Thread A published on restart',
              now,
              now,
            );

          // Thread B: unreleased Run (status = 'running', released_at IS NULL) with saved
          // native_session_id & session_delivered_posts and NO terminal_output.
          sqlite
            .prepare(
              `INSERT INTO posts (
                id, thread_id, sequence, author_kind, author_id, author_name,
                client_id, initial_body, current_body, mention_kind, mention_id, mention_name, created_at
              ) VALUES (?, ?, 3, 'user', 'local-user', '你', 'crash-b-3', ?, ?, 'thread_agent', ?, 'RecoveryWorker', ?)`,
            )
            .run(postBCrashId, threadBId, 'Trigger before crash B', 'Trigger before crash B', taBId, now);

          sqlite
            .prepare(
              `INSERT INTO works (
                id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at
              ) VALUES (?, ?, ?, 'worker', ?, ?, 2, 'running', ?, ?)`,
            )
            .run(workBCrashId, threadBId, postBCrashId, taBId, taBSessionId, now, now);

          sqlite
            .prepare(`UPDATE sessions SET native_session_id = ?, updated_at = ? WHERE id = ?`)
            .run(preservedNativeSessionId, now, taBSessionId);

          sqlite
            .prepare(
              `INSERT INTO runs (
                id, work_id, thread_id, session_id, workspace_id, status,
                native_session_id, terminal_output, published_post_id, released_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, NULL, NULL, ?, ?)`,
            )
            .run(runBCrashId, workBCrashId, threadBId, taBSessionId, wsBId, preservedNativeSessionId, now, now);

          sqlite
            .prepare(
              `INSERT INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
               VALUES (?, ?, ?, ?)`,
            )
            .run(taBSessionId, postBCrashId, runBCrashId, now);
        } finally {
          sqlite.close();
        }

        // -----------------------------------------------------------------
        // Phase 3: Start daemon #2 on the SAME SQLite file and verify
        //          recovery ran synchronously BEFORE HTTP bound!
        // -----------------------------------------------------------------
        const controller2 = new FakeDriverController();
        let resumedNativeIdForB: string | undefined;
        let resumedPromptForB = '';

        controller2.onSession(taBSessionId, (ctx) =>
          Effect.sync(() => {
            resumedNativeIdForB = ctx.request.nativeSessionId;
            resumedPromptForB = ctx.request.prompt;
            return {
              kind: 'reply' as const,
              text: `Resumed Thread B with nativeSessionId=${ctx.request.nativeSessionId}`,
            };
          }),
        );
        controller2.onSession(taASessionId, () =>
          Effect.sync(() => ({
            kind: 'reply' as const,
            text: 'Thread A unlocked and executed follow-up!',
          })),
        );

        const daemon2 = await startTestDaemon({ configFile: configPath, cwd: dir, fakeController: controller2 });
        try {
          const { client } = daemon2;

          // Recovery report from startup before HTTP bound:
          expect(daemon2.handle.recovery.recoveredPublishedRuns).toBe(1);
          expect(daemon2.handle.recovery.interruptedRuns).toBe(1);

          // 1. Thread A: saved terminal_output was published ONCE before HTTP bound & work is completed!
          const detailA = await runApi(client.threads.getThread({ params: { id: threadAId } }));
          const recoveredRepliesA = detailA.posts.filter(
            (p) => p.body === 'Crash-saved reply for Thread A published on restart',
          );
          expect(recoveredRepliesA).toHaveLength(1);
          expect(detailA.posts.find((p) => p.id === postACrashId)?.work?.state).toBe('completed');

          // Confirm Thread A is unlocked by posting a follow-up right away!
          const followUpA = await runApi(
            client.threads.createPost({
              params: { id: threadAId },
              payload: {
                clientId: 'rec-e2e-a-after',
                body: 'Verify Thread A is unlocked',
                mention: { kind: 'thread_agent', id: taAId },
              },
            }),
          );
          const detailAAfterFollowUp = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: threadAId } }));
              return d.posts.find((p) => p.id === followUpA.id)?.work?.state === 'completed' ? d : undefined;
            },
            { label: 'Thread A unlocked follow-up completion' },
          );
          expect(detailAAfterFollowUp.posts[detailAAfterFollowUp.posts.length - 1]?.body).toBe(
            'Thread A unlocked and executed follow-up!',
          );
          expect(
            detailAAfterFollowUp.posts.filter((p) => p.body === 'Crash-saved reply for Thread A published on restart'),
          ).toHaveLength(1);

          // 2. Thread B: crashed run marked interrupted, unlocked immediately, and follow-up resumes preserved native_session_id!
          const detailB = await runApi(client.threads.getThread({ params: { id: threadBId } }));
          const crashedWorkB = detailB.posts.find((p) => p.id === postBCrashId)?.work;
          expect(crashedWorkB?.state).toBe('interrupted');
          expect(crashedWorkB?.diagnostic).toEqual({
            phase: 'execute',
            message: RECOVERY_INTERRUPTED_MESSAGE,
          });

          const followUpB = await runApi(
            client.threads.createPost({
              params: { id: threadBId },
              payload: {
                clientId: 'rec-e2e-b-resume',
                body: 'Continue work after restart',
                mention: { kind: 'thread_agent', id: taBId },
              },
            }),
          );

          const detailBAfterResume = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: threadBId } }));
              const w = d.posts.find((p) => p.id === followUpB.id)?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`Thread B resume failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'Thread B follow-up resume completion' },
          );

          expect(resumedNativeIdForB).toBe(preservedNativeSessionId);
          // Because postBCrashId was already recorded in session_delivered_posts, it is NOT re-delivered as a new message!
          expect(resumedPromptForB).toContain('Continue work after restart');
          expect(resumedPromptForB).not.toContain('Trigger before crash B');
          expect(detailBAfterResume.posts[detailBAfterResume.posts.length - 1]?.body).toBe(
            `Resumed Thread B with nativeSessionId=${preservedNativeSessionId}`,
          );
        } finally {
          await daemon2.stop();
        }

        // Verify in SQLite that zero unreleased runs remain and preserved session_delivered_posts survived!
        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const unreleased = verifyDb.prepare('SELECT COUNT(*) AS count FROM runs WHERE released_at IS NULL').get() as {
            count: number;
          };
          expect(unreleased.count).toBe(0);

          const runARow = verifyDb
            .prepare('SELECT status, published_post_id, released_at FROM runs WHERE id = ?')
            .get(runACrashId) as {
            status: string;
            published_post_id: string | null;
            released_at: string | null;
          };
          expect(runARow.status).toBe('completed');
          expect(runARow.published_post_id).toBeTruthy();
          expect(runARow.released_at).toBeTruthy();

          const runBRow = verifyDb.prepare('SELECT status, released_at FROM runs WHERE id = ?').get(runBCrashId) as {
            status: string;
            released_at: string | null;
          };
          expect(runBRow.status).toBe('interrupted');
          expect(runBRow.released_at).toBeTruthy();

          const deliveredB = verifyDb
            .prepare('SELECT post_id FROM session_delivered_posts WHERE session_id = ? AND post_id = ?')
            .get(taBSessionId, postBCrashId) as { post_id: string } | undefined;
          expect(deliveredB?.post_id).toBe(postBCrashId);
        } finally {
          verifyDb.close();
        }
      });
    },
  );
});
