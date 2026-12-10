import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolTokenGrant } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Result } from 'effect';
import { CollaborationService } from './collaboration.ts';
import { AmadeusDb } from './db/transactor.ts';
import { ROUTER_AGENT_ID } from './ids.ts';
import { publishRunTerminalReplyTx } from './internal/store.ts';
import { Scheduler } from './scheduler.ts';
import { makeDomainTestEnv, makeUnavailableDriver, waitForCondition, withTempDir } from './test-helpers.ts';

describe('@amadeus/domain CollaborationService', () => {
  it.live('enforces Christina prerequisite, idempotent unavailable replay, and active-work guard on reconfig', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'p1');
        mkdirSync(projDir, { recursive: true });

        const unavailableDsh = makeUnavailableDriver('dsh', 'dsh binary missing');
        const env = makeDomainTestEnv({ baseDir, extraDrivers: [unavailableDsh] });

        yield* Effect.gen(function* () {
          const collab = yield* CollaborationService;
          const db = yield* AmadeusDb;

          // Worker registration is allowed before Christina is configured.
          const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
          expect(worker.name).toBe('coder');

          // Duplicate agent name fails with ConflictError.
          const dupAgent = yield* Effect.result(collab.createAgent({ name: 'CODER', driverId: 'fake' }));
          expect(Result.isFailure(dupAgent)).toBe(true);
          if (Result.isFailure(dupAgent)) {
            expect(dupAgent.failure._tag).toBe('ConflictError');
          }

          // Unavailable driver fails with DriverUnavailableError.
          const unavailAgent = yield* Effect.result(collab.createAgent({ name: 'bad', driverId: 'dsh' }));
          expect(Result.isFailure(unavailAgent)).toBe(true);
          if (Result.isFailure(unavailAgent)) {
            expect(unavailAgent.failure._tag).toBe('DriverUnavailableError');
          }

          // Project creation requires Christina first.
          const noRouter = yield* Effect.result(collab.createProject({ name: 'Alpha', path: projDir }));
          expect(Result.isFailure(noRouter)).toBe(true);
          if (Result.isFailure(noRouter)) {
            expect(noRouter.failure._tag).toBe('RouterAgentRequiredError');
          }

          // Configure Christina with fake driver.
          const router1 = yield* collab.setRouterAgent({ driverId: 'fake', model: 'fake-default' });
          expect(router1.id).toBe(ROUTER_AGENT_ID);
          expect(router1.config?.driverId).toBe('fake');

          // Simulate saved config pointing to now-unavailable 'dsh' driver:
          // re-submitting identical config MUST succeed idempotently!
          yield* db.sql`
            UPDATE router_agent_config
            SET driver_id = 'dsh', model = 'dsh-v1', options_json = NULL
            WHERE singleton = 1
          `;
          const replayed = yield* collab.setRouterAgent({ driverId: 'dsh', model: 'dsh-v1' });
          expect(replayed.config?.driverId).toBe('dsh');
          expect(replayed.config?.model).toBe('dsh-v1');

          // Changing to a DIFFERENT unavailable driver/config fails with DriverUnavailableError.
          const differentUnavail = yield* Effect.result(collab.setRouterAgent({ driverId: 'dsh', model: 'dsh-v2' }));
          expect(Result.isFailure(differentUnavail)).toBe(true);
          if (Result.isFailure(differentUnavail)) {
            expect(differentUnavail.failure._tag).toBe('DriverUnavailableError');
          }

          // Switch back to available 'fake' driver.
          yield* collab.setRouterAgent({ driverId: 'fake', model: 'fake-default' });

          // Create project + thread mentioning Christina -> spawns queued router work & router_project_sessions.
          const project = yield* collab.createProject({ name: 'Alpha', path: projDir });
          const threadDetail = yield* collab.createThread({
            clientId: 'thr-cli-1',
            projectId: project.id,
            title: 'Triage',
            body: '@Christina please organize',
            mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
          });
          const routerWork = threadDetail.posts[0]?.work;
          expect(routerWork).toBeDefined();

          // While Router work is non-terminal, changing Christina config is blocked with ConflictError!
          const blockedChange = yield* Effect.result(
            collab.setRouterAgent({
              driverId: 'fake',
              model: 'fake-default',
              options: { reasoningEffort: 'high' },
            }),
          );
          expect(Result.isFailure(blockedChange)).toBe(true);
          if (Result.isFailure(blockedChange)) {
            expect(blockedChange.failure._tag).toBe('ConflictError');
          }

          // Cancel the queued Router work; now create an active WORKER work (ordinary Worker work is allowed!).
          yield* collab.cancelWork(threadDetail.thread.id, routerWork!.id);
          const workerPost = yield* collab.createPost(threadDetail.thread.id, {
            clientId: 'post-w1',
            body: 'Assigning worker',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          // Cancel ONLY the linked worker_preparation work (leaving ordinary Worker work still queued!).
          const prepWorks = yield* db.sql<{ readonly id: string }>`
            SELECT id FROM works WHERE kind = 'worker_preparation' AND thread_id = ${threadDetail.thread.id}
          `;
          expect(prepWorks.length).toBe(1);
          // Even worker_preparation blocks reconfig until settled.
          const blockedByPrep = yield* Effect.result(
            collab.setRouterAgent({
              driverId: 'fake',
              model: 'fake-default',
              options: { reasoningEffort: 'high' },
            }),
          );
          expect(Result.isFailure(blockedByPrep)).toBe(true);

          yield* collab.cancelWork(threadDetail.thread.id, prepWorks[0]!.id);
          expect(workerPost.work?.state).toBe('queued');

          // Now with ONLY ordinary Worker work queued, Christina config change SUCCEEDS
          // and resets router_project_sessions!
          const beforeSessions = yield* db.sql<{ readonly session_id: string }>`
            SELECT session_id FROM router_project_sessions WHERE project_id = ${project.id}
          `;
          expect(beforeSessions.length).toBe(1);

          const updated = yield* collab.setRouterAgent({
            driverId: 'fake',
            model: 'fake-default',
            options: { reasoningEffort: 'high' },
          });
          expect(updated.config?.options?.reasoningEffort).toBe('high');

          const afterSessions = yield* db.sql<{ readonly session_id: string }>`
            SELECT session_id FROM router_project_sessions WHERE project_id = ${project.id}
          `;
          expect(afterSessions.length).toBe(0);

          // Next Router work creates a brand-new Session while preserving original Session row.
          const nextRouterPost = yield* collab.createPost(threadDetail.thread.id, {
            clientId: 'post-r2',
            body: '@Christina second round',
            mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
          });
          expect(nextRouterPost.work?.sessionId).not.toBe(beforeSessions[0]!.session_id);
        }).pipe(Effect.provide(env.layer));
      }),
    ),
  );

  it.live('enforces project directory ownership conflict and retargets only unfixed queued workspaces', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const dirA = join(baseDir, 'projects', 'repo-a');
        const dirB = join(baseDir, 'projects', 'repo-b');
        mkdirSync(dirA, { recursive: true });
        mkdirSync(dirB, { recursive: true });

        const env = makeDomainTestEnv({ baseDir });

        yield* Effect.gen(function* () {
          const collab = yield* CollaborationService;
          const scheduler = yield* Scheduler;
          const db = yield* AmadeusDb;

          yield* collab.setRouterAgent({ driverId: 'fake' });
          const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });

          // Project 1 binds dirA and verifies it.
          const p1 = yield* collab.createProject({ name: 'P1', path: dirA });
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p1.id).pipe(Effect.map((d) => d.state === 'ready')));

          // Project 2 tries to bind the same dirA -> fails with directory_already_owned!
          const p2 = yield* collab.createProject({ name: 'P2', path: dirA });
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p2.id).pipe(Effect.map((d) => d.state === 'failed')));
          const p2Dir = yield* collab.getProjectDirectory(p2.id);
          expect(p2Dir.failure?.code).toBe('directory_already_owned');

          // Thread 1 on P1 dispatches workspace preparation -> fixed to dirA binding!
          const t1 = yield* collab.createThread({
            clientId: 't1',
            projectId: p1.id,
            title: 'Fixed workspace thread',
            body: 'Start work',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          yield* scheduler.tickOnce;
          yield* waitForCondition(
            collab.getThread(t1.thread.id).pipe(Effect.map((d) => d.workspace?.state === 'ready')),
          );

          const t1BindingBefore = yield* db.sql<{ readonly directory_binding_id: string | null }>`
            SELECT directory_binding_id FROM thread_workspaces WHERE thread_id = ${t1.thread.id}
          `;
          expect(t1BindingBefore[0]?.directory_binding_id).toBe(p1.directory?.commandId);

          // Now create Thread 2 on P1 (workspace still queued & unfixed, before scheduler runs!).
          const t2 = yield* collab.createThread({
            clientId: 't2',
            projectId: p1.id,
            title: 'Unfixed queued workspace thread',
            body: 'Queue work',
            mention: { kind: 'registered_agent', id: worker.id },
          });

          // Rebind P1 to dirB BEFORE Thread 2's workspace is dispatched!
          const newBinding = yield* collab.setProjectDirectory(p1.id, dirB);
          expect(newBinding.state).toBe('queued');

          // Verify dirB becomes ready, then prepare Thread 2's workspace.
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p1.id).pipe(Effect.map((d) => d.state === 'ready')));
          yield* scheduler.tickOnce;
          yield* waitForCondition(
            collab.getThread(t2.thread.id).pipe(Effect.map((d) => d.workspace?.state === 'ready')),
          );

          // Thread 1 stayed FIXED to dirA, while Thread 2 retargeted to dirB!
          const t1BindingAfter = yield* db.sql<{ readonly directory_binding_id: string | null }>`
            SELECT directory_binding_id FROM thread_workspaces WHERE thread_id = ${t1.thread.id}
          `;
          const t2BindingAfter = yield* db.sql<{ readonly directory_binding_id: string | null }>`
            SELECT directory_binding_id FROM thread_workspaces WHERE thread_id = ${t2.thread.id}
          `;
          expect(t1BindingAfter[0]?.directory_binding_id).toBe(p1.directory?.commandId);
          expect(t2BindingAfter[0]?.directory_binding_id).toBe(newBinding.commandId);

          // Test retryProjectDirectory: point P2 to a non-existent dir -> fails -> create dir -> retry succeeds!
          const missingDir = join(baseDir, 'projects', 'repo-c-later');
          const p2FailBinding = yield* collab.setProjectDirectory(p2.id, missingDir);
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p2.id).pipe(Effect.map((d) => d.state === 'failed')));

          // Wrong commandId is rejected with ConflictError.
          const badRetry = yield* Effect.result(collab.retryProjectDirectory(p2.id, 'dir-wrong'));
          expect(Result.isFailure(badRetry)).toBe(true);
          if (Result.isFailure(badRetry)) {
            expect(badRetry.failure._tag).toBe('ConflictError');
          }

          mkdirSync(missingDir, { recursive: true });
          const retriedBinding = yield* collab.retryProjectDirectory(p2.id, p2FailBinding.commandId);
          expect(retriedBinding.state).toBe('queued');
          expect(retriedBinding.commandId).not.toBe(p2FailBinding.commandId);
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p2.id).pipe(Effect.map((d) => d.state === 'ready')));

          // Test retryWorkspace preserves workspace.id and fixed binding while minting a fresh commandId.
          const wsBefore = (yield* collab.getThread(t1.thread.id)).workspace!;
          yield* db.sql`
            UPDATE thread_workspaces
            SET state = 'failed', failure_code = 'io_failed', failure_message = 'transient'
            WHERE id = ${wsBefore.id}
          `;
          const retriedWs = yield* collab.retryWorkspace(t1.thread.id, wsBefore.commandId);
          expect(retriedWs.id).toBe(wsBefore.id);
          expect(retriedWs.state).toBe('queued');
          expect(retriedWs.commandId).not.toBe(wsBefore.commandId);

          const state = yield* collab.getState();
          expect(state.projects.length).toBe(2);
          expect(state.agents.length).toBe(1);
          expect(state.drivers.some((d) => d.id === 'fake' && d.available)).toBe(true);

          yield* scheduler.drain;
        }).pipe(Effect.provide(env.layer));
      }),
    ),
  );

  it.live(
    'supports clientId idempotency after Christina edits post, post revisions, and pending question sorting',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'p1');
          mkdirSync(projDir, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'Main', path: projDir });

            // Thread idempotency & conflict.
            const t1 = yield* collab.createThread({
              clientId: 'cli-thr-1',
              projectId: project.id,
              title: 'Thread One',
              body: 'Initial body',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const t1Replay = yield* collab.createThread({
              clientId: 'cli-thr-1',
              projectId: project.id,
              title: 'Thread One',
              body: 'Initial body',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            expect(t1Replay.thread.id).toBe(t1.thread.id);

            const t1Conflict = yield* Effect.result(
              collab.createThread({
                clientId: 'cli-thr-1',
                projectId: project.id,
                title: 'Different Title',
                body: 'Initial body',
              }),
            );
            expect(Result.isFailure(t1Conflict)).toBe(true);
            if (Result.isFailure(t1Conflict)) {
              expect(t1Conflict.failure._tag).toBe('ConflictError');
            }

            // Create second thread (more recent) to verify home sorting.
            const t2 = yield* collab.createThread({
              clientId: 'cli-thr-2',
              projectId: project.id,
              title: 'Thread Two',
              body: 'Newer normal thread',
              mention: { kind: 'registered_agent', id: worker.id },
            });

            // Create user post on t1, then have Christina edit it via router tool.
            const userPost = yield* collab.createPost(t1.thread.id, {
              clientId: 'post-u1',
              body: 'Original user text',
            });

            // Simulate active router run to invoke edit_post.
            const routerWorkPost = yield* collab.createPost(t1.thread.id, {
              clientId: 'post-r1',
              body: '@Christina please tidy',
              mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
            });
            const routerWork = routerWorkPost.work!;
            const now = new Date().toISOString();
            yield* db.sql`
            INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
            VALUES ('run-r1', ${routerWork.id}, ${t1.thread.id}, ${routerWork.sessionId}, NULL, 'running', ${now}, ${now})
          `;
            const routerGrant: ToolTokenGrant = {
              token: 'tok',
              runId: 'run-r1',
              role: 'router',
              projectId: project.id,
              threadId: t1.thread.id,
              sessionId: routerWork.sessionId,
            };

            yield* collab.invokeTool(routerGrant, {
              action: 'edit_post',
              operationId: 'op-edit-1',
              threadId: t1.thread.id,
              postId: userPost.id,
              body: 'Edited by Christina',
            });

            // Replay of createPost with ORIGINAL body MUST still succeed after Christina's edit!
            const replayedPost = yield* collab.createPost(t1.thread.id, {
              clientId: 'post-u1',
              body: 'Original user text',
            });
            expect(replayedPost.id).toBe(userPost.id);
            expect(replayedPost.body).toBe('Edited by Christina');

            // Post revision history starts at revision 1 (original) then revision 2 (Christina's edit).
            const revisions = yield* collab.getPostRevisions(t1.thread.id, userPost.id);
            expect(revisions.length).toBe(2);
            expect(revisions[0]?.revision).toBe(1);
            expect(revisions[0]?.body).toBe('Original user text');
            expect(revisions[0]?.author.name).toBe('你');
            expect(revisions[1]?.revision).toBe(2);
            expect(revisions[1]?.body).toBe('Edited by Christina');
            expect(revisions[1]?.author.name).toBe('Christina');

            // Release router run and cancel works on t1 & t2 so we can test pending questions & closing.
            yield* db.sql`UPDATE runs SET status = 'completed', released_at = ${now} WHERE id = 'run-r1'`;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE id = ${routerWork.id}`;

            // Simulate Worker run on t1 publishing TWO pending questions via worker/post.
            const t1Agent = t1.threadAgents[0]!;
            const t1Work = t1.posts[0]!.work!;
            yield* db.sql`
            INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
            VALUES ('run-w1', ${t1Work.id}, ${t1.thread.id}, ${t1Agent.sessionId}, NULL, 'running', ${now}, ${now})
          `;
            const workerGrant: ToolTokenGrant = {
              token: 'wtok',
              runId: 'run-w1',
              role: 'worker',
              projectId: project.id,
              threadId: t1.thread.id,
              sessionId: t1Agent.sessionId,
              threadAgentId: t1Agent.id,
            };

            const q1 = (yield* collab.invokeTool(workerGrant, {
              action: 'publish_post',
              operationId: 'req-q1',
              body: '@你 First question: option A or B?',
            })) as { post: { id: string; needsReply?: boolean } };
            expect(q1.post.needsReply).toBe(true);

            // Idempotent worker publish_post replay returns same post; changed body conflicts.
            const q1Replay = (yield* collab.invokeTool(workerGrant, {
              action: 'publish_post',
              operationId: 'req-q1',
              body: '@你 First question: option A or B?',
            })) as { post: { id: string; needsReply?: boolean } };
            expect(q1Replay.post.id).toBe(q1.post.id);

            const q1Conflict = yield* Effect.result(
              collab.invokeTool(workerGrant, {
                action: 'publish_post',
                operationId: 'req-q1',
                body: '@你 Different question',
              }),
            );
            expect(Result.isFailure(q1Conflict)).toBe(true);
            if (Result.isFailure(q1Conflict)) {
              expect(q1Conflict.failure._tag).toBe('ConflictError');
            }

            const q2 = (yield* collab.invokeTool(workerGrant, {
              action: 'publish_post',
              operationId: 'req-q2',
              body: '@you Second question: deploy today?',
            })) as { post: { id: string; needsReply?: boolean } };
            expect(q2.post.needsReply).toBe(true);

            // Worker cannot publish to another Thread or call Router-only tools.
            const workerOtherThread = yield* Effect.result(
              collab.invokeTool(workerGrant, {
                action: 'publish_post',
                operationId: 'req-other-thr',
                threadId: t2.thread.id,
                body: 'Cross-thread attempt',
              }),
            );
            expect(Result.isFailure(workerOtherThread)).toBe(true);
            if (Result.isFailure(workerOtherThread)) {
              expect(workerOtherThread.failure._tag).toBe('ForbiddenError');
            }

            const workerListForbidden = yield* Effect.result(
              collab.invokeTool(workerGrant, { action: 'list_threads' }),
            );
            expect(Result.isFailure(workerListForbidden)).toBe(true);
            if (Result.isFailure(workerListForbidden)) {
              expect(workerListForbidden.failure._tag).toBe('ForbiddenError');
            }

            // Invalid worker mention fails cleanly without publishing.
            const badMention = yield* Effect.result(
              collab.invokeTool(workerGrant, {
                action: 'publish_post',
                operationId: 'req-bad',
                body: '@ghost hello',
              }),
            );
            expect(Result.isFailure(badMention)).toBe(true);
            if (Result.isFailure(badMention)) {
              expect(badMention.failure._tag).toBe('BadRequestError');
            }

            // Post a newer plain post on t2 so t2 has a higher latest publication_order than t1.
            yield* collab.createPost(t2.thread.id, { clientId: 'p-t2-latest', body: 'Very recent update on T2' });

            // Home sorting: t1 (open with pending questions) MUST sort BEFORE t2!
            const list1 = yield* collab.listThreads();
            expect(list1[0]?.id).toBe(t1.thread.id);
            expect(list1[0]?.pendingQuestion?.id).toBe(q1.post.id);
            expect(list1[1]?.id).toBe(t2.thread.id);

            // Release worker run & settle all works on t1 so we can close t1.
            yield* db.sql`UPDATE runs SET status = 'completed', released_at = ${now} WHERE id = 'run-w1'`;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE thread_id = ${t1.thread.id}`;

            // Closing t1 pauses pendingQuestion display & removes priority sorting!
            // updateThread is still allowed while closed, and createPost is rejected while closed.
            yield* collab.closeThread(t1.thread.id);
            const updatedClosed = yield* collab.updateThread(t1.thread.id, {
              title: 'Thread One (Closed)',
              tags: ['done'],
            });
            expect(updatedClosed.title).toBe('Thread One (Closed)');
            expect(updatedClosed.tags).toEqual(['done']);

            const postWhileClosed = yield* Effect.result(
              collab.createPost(t1.thread.id, { clientId: 'post-closed', body: 'Should fail' }),
            );
            expect(Result.isFailure(postWhileClosed)).toBe(true);
            if (Result.isFailure(postWhileClosed)) {
              expect(postWhileClosed.failure._tag).toBe('ConflictError');
            }

            // Worker read-thread pagination & cross-project isolation.
            const p2Dir = join(baseDir, 'projects', 'p2-other');
            mkdirSync(p2Dir, { recursive: true });
            const p2 = yield* collab.createProject({ name: 'Other', path: p2Dir });
            const p2Thread = yield* collab.createThread({
              clientId: 'thr-other-proj',
              projectId: p2.id,
              title: 'Other',
              body: 'Private',
            });
            // Temporarily reactivate worker run to test read_thread.
            yield* db.sql`UPDATE runs SET released_at = NULL WHERE id = 'run-w1'`;
            const workerReadPage = (yield* collab.invokeTool(workerGrant, {
              action: 'read_thread',
              threadId: t1.thread.id,
              afterSequence: 1,
            })) as { posts: ReadonlyArray<{ sequence: number }> };
            expect(workerReadPage.posts.length).toBeGreaterThanOrEqual(3);
            expect(workerReadPage.posts[0]?.sequence).toBe(2);

            const workerCrossProj = yield* Effect.result(
              collab.invokeTool(workerGrant, { action: 'read_thread', threadId: p2Thread.thread.id }),
            );
            expect(Result.isFailure(workerCrossProj)).toBe(true);
            if (Result.isFailure(workerCrossProj)) {
              expect(workerCrossProj.failure._tag).toBe('ForbiddenError');
            }
            yield* db.sql`UPDATE runs SET released_at = ${now} WHERE id = 'run-w1'`;

            const listClosed = yield* collab.listThreads();
            const closedT1Summary = listClosed.find((t) => t.id === t1.thread.id);
            expect(closedT1Summary?.pendingQuestion).toBeUndefined();
            expect(listClosed[0]?.id).toBe(p2Thread.thread.id);

            // Reopening t1 restores pendingQuestion display & sorting!
            yield* collab.reopenThread(t1.thread.id);
            const listReopened = yield* collab.listThreads();
            expect(listReopened[0]?.id).toBe(t1.thread.id);
            expect(listReopened[0]?.pendingQuestion?.id).toBe(q1.post.id);

            // Answering q1 clears q1, promotes q2 as pendingQuestion, and queues a follow-up work for t1Agent!
            const answer1 = yield* collab.createPost(t1.thread.id, {
              clientId: 'ans-1',
              body: 'Go with Option A',
              replyToPostId: q1.post.id,
            });
            expect(answer1.work?.threadAgentId).toBe(t1Agent.id);
            expect(answer1.work?.sessionId).toBe(t1Agent.sessionId);

            const listAfterAns1 = yield* collab.listThreads();
            expect(listAfterAns1[0]?.id).toBe(t1.thread.id);
            expect(listAfterAns1[0]?.pendingQuestion?.id).toBe(q2.post.id);

            // Answering q2 clears all pending questions -> t1 now sorts by latest post!
            yield* collab.createPost(t1.thread.id, {
              clientId: 'ans-2',
              body: 'Yes, deploy today',
              replyToPostId: q2.post.id,
            });
            const listAfterAns2 = yield* collab.listThreads();
            expect(listAfterAns2[0]?.pendingQuestion).toBeUndefined();
          }).pipe(Effect.provide(env.layer));
        }),
      ),
  );

  it.live(
    'implements all 9 Christina router tools with strict project scoping, inline workerContext, and atomic close_thread(finalBody)',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const dir1 = join(baseDir, 'projects', 'p1');
          const dir2 = join(baseDir, 'projects', 'p2');
          mkdirSync(dir1, { recursive: true });
          mkdirSync(dir2, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const p1 = yield* collab.createProject({ name: 'Proj1', path: dir1 });
            const p2 = yield* collab.createProject({ name: 'Proj2', path: dir2 });

            const triggerThread = yield* collab.createThread({
              clientId: 'tr-1',
              projectId: p1.id,
              title: 'Trigger',
              body: '@Christina coordinate',
              mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
            });
            const otherP2Thread = yield* collab.createThread({
              clientId: 'tr-p2',
              projectId: p2.id,
              title: 'Other Project Thread',
              body: 'Private to P2',
            });

            const rWork = triggerThread.posts[0]!.work!;
            const now = new Date().toISOString();
            yield* db.sql`
            INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
            VALUES ('run-router', ${rWork.id}, ${triggerThread.thread.id}, ${rWork.sessionId}, NULL, 'running', ${now}, ${now})
          `;
            const grant: ToolTokenGrant = {
              token: 'rtok',
              runId: 'run-router',
              role: 'router',
              projectId: p1.id,
              threadId: triggerThread.thread.id,
              sessionId: rWork.sessionId,
            };

            // 1. list_threads returns only P1 threads + registeredAgents.
            const listed = yield* collab.invokeTool(grant, { action: 'list_threads' });
            const listedThreads = listed['threads'] as Array<{ id: string }>;
            const listedAgents = listed['registeredAgents'] as Array<{ id: string }>;
            expect(listedThreads.map((t) => t.id)).toEqual([triggerThread.thread.id]);
            expect(listedAgents.map((a) => a.id)).toEqual([worker.id]);

            // 2. read_thread enforces project scope.
            const crossProjectRead = yield* Effect.result(
              collab.invokeTool(grant, { action: 'read_thread', threadId: otherP2Thread.thread.id }),
            );
            expect(Result.isFailure(crossProjectRead)).toBe(true);
            if (Result.isFailure(crossProjectRead)) {
              expect(crossProjectRead.failure._tag).toBe('ForbiddenError');
            }

            const readPage = yield* collab.invokeTool(grant, {
              action: 'read_thread',
              threadId: triggerThread.thread.id,
            });
            expect((readPage['posts'] as Array<unknown>).length).toBe(1);

            // 3. prepare_worker_context rejected on regular router run (only valid on worker_preparation).
            const badPrep = yield* Effect.result(
              collab.invokeTool(grant, { action: 'prepare_worker_context', operationId: 'op-bad-prep' }),
            );
            expect(Result.isFailure(badPrep)).toBe(true);
            if (Result.isFailure(badPrep)) {
              expect(badPrep.failure._tag).toBe('ForbiddenError');
            }

            // 4. create_thread with registered_agent + inline workerContext skips redundant worker_preparation!
            const created = yield* collab.invokeTool(grant, {
              action: 'create_thread',
              operationId: 'op-create-1',
              title: 'Subtask',
              body: 'Implement feature X',
              tags: ['backend'],
              mention: { kind: 'registered_agent', id: worker.id },
              workerContext: { note: 'Start with contract tests' },
            });
            const subThreadId = (created['thread'] as { id: string }).id;
            const subWorkId = (created['work'] as { id: string }).id;

            const subPrepRows = yield* db.sql<{ readonly id: string }>`
            SELECT id FROM works WHERE thread_id = ${subThreadId} AND kind = 'worker_preparation'
          `;
            expect(subPrepRows.length).toBe(0);

            const subCtxRows = yield* db.sql<{
              readonly selection_json: string | null;
              readonly resolved_at: string | null;
            }>`
            SELECT selection_json, resolved_at FROM worker_initial_contexts WHERE work_id = ${subWorkId}
          `;
            expect(subCtxRows[0]?.resolved_at).not.toBeNull();
            expect(subCtxRows[0]?.selection_json).toContain('Start with contract tests');

            // OperationId idempotent replay & mismatch conflict.
            const createdReplay = yield* collab.invokeTool(grant, {
              action: 'create_thread',
              operationId: 'op-create-1',
              title: 'Subtask',
              body: 'Implement feature X',
              tags: ['backend'],
              mention: { kind: 'registered_agent', id: worker.id },
              workerContext: { note: 'Start with contract tests' },
            });
            expect((createdReplay['thread'] as { id: string }).id).toBe(subThreadId);

            const createdConflict = yield* Effect.result(
              collab.invokeTool(grant, {
                action: 'create_thread',
                operationId: 'op-create-1',
                title: 'Different',
                body: 'Implement feature X',
              }),
            );
            expect(Result.isFailure(createdConflict)).toBe(true);
            if (Result.isFailure(createdConflict)) {
              expect(createdConflict.failure._tag).toBe('ConflictError');
            }

            // 5. update_thread & 6. publish_post & 7. edit_post
            yield* collab.invokeTool(grant, {
              action: 'update_thread',
              operationId: 'op-upd-1',
              threadId: subThreadId,
              title: 'Subtask Updated',
              tags: ['backend', 'v2'],
            });

            const pub = yield* collab.invokeTool(grant, {
              action: 'publish_post',
              operationId: 'op-pub-1',
              threadId: subThreadId,
              body: 'Additional context post',
            });
            const pubPostId = (pub['post'] as { id: string }).id;

            const edited = yield* collab.invokeTool(grant, {
              action: 'edit_post',
              operationId: 'op-ed-1',
              threadId: subThreadId,
              postId: pubPostId,
              body: 'Additional context post (clarified)',
            });
            expect(edited['revision']).toBe(2);

            // 8. close_thread on OTHER thread rejects finalBody & rejects while active work exists.
            const badOtherClose = yield* Effect.result(
              collab.invokeTool(grant, {
                action: 'close_thread',
                operationId: 'op-close-bad1',
                threadId: subThreadId,
                finalBody: 'Should fail',
              }),
            );
            expect(Result.isFailure(badOtherClose)).toBe(true);

            const blockedOtherClose = yield* Effect.result(
              collab.invokeTool(grant, {
                action: 'close_thread',
                operationId: 'op-close-bad2',
                threadId: subThreadId,
              }),
            );
            expect(Result.isFailure(blockedOtherClose)).toBe(true);

            // Cancel subWork -> now closing & reopening subThread succeeds!
            yield* collab.cancelWork(subThreadId, subWorkId);
            yield* collab.invokeTool(grant, {
              action: 'close_thread',
              operationId: 'op-close-sub',
              threadId: subThreadId,
            });
            expect((yield* collab.getThread(subThreadId)).thread.closedAt).toBeDefined();

            // 9. reopen_thread
            yield* collab.invokeTool(grant, {
              action: 'reopen_thread',
              operationId: 'op-reopen-sub',
              threadId: subThreadId,
            });
            expect((yield* collab.getThread(subThreadId)).thread.closedAt).toBeUndefined();

            // Closing triggering Thread WITHOUT finalBody is rejected.
            const missingFinal = yield* Effect.result(
              collab.invokeTool(grant, {
                action: 'close_thread',
                operationId: 'op-close-trig-no-body',
                threadId: triggerThread.thread.id,
              }),
            );
            expect(Result.isFailure(missingFinal)).toBe(true);

            // Closing triggering Thread WITH finalBody exempts ONLY current Router work,
            // atomically publishes final reply, sets runs.published_post_id, and closes Thread!
            const closedTrig = yield* collab.invokeTool(grant, {
              action: 'close_thread',
              operationId: 'op-close-trig-ok',
              threadId: triggerThread.thread.id,
              finalBody: 'All organized, closing this thread now.',
            });
            const finalPostId = (closedTrig['post'] as { id: string }).id;
            const runAfter = yield* db.sql<{ readonly published_post_id: string | null }>`
            SELECT published_post_id FROM runs WHERE id = 'run-router'
          `;
            expect(runAfter[0]?.published_post_id).toBe(finalPostId);
            expect((yield* collab.getThread(triggerThread.thread.id)).thread.closedAt).toBeDefined();
          }).pipe(Effect.provide(env.layer));
        }),
      ),
  );

  it.live('restricts worker_preparation runs to read-only tools and prepare_worker_context', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'prep-restrict');
        mkdirSync(projDir, { recursive: true });
        const env = makeDomainTestEnv({ baseDir });

        yield* Effect.gen(function* () {
          const collab = yield* CollaborationService;
          const db = yield* AmadeusDb;

          yield* collab.setRouterAgent({ driverId: 'fake' });
          const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
          const project = yield* collab.createProject({ name: 'PrepRestrict', path: projDir });

          const detail = yield* collab.createThread({
            clientId: 'thr-prep-restrict',
            projectId: project.id,
            title: 'Prep Restrict',
            body: 'Assign worker',
            mention: { kind: 'registered_agent', id: worker.id },
          });
          const post1 = detail.posts[0]!;

          const prepWorkRows = yield* db.sql<{ readonly id: string; readonly session_id: string }>`
            SELECT id, session_id FROM works WHERE thread_id = ${detail.thread.id} AND kind = 'worker_preparation'
          `;
          const prepWork = prepWorkRows[0]!;
          const now = new Date().toISOString();
          yield* db.sql`
            INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
            VALUES ('run-prep-1', ${prepWork.id}, ${detail.thread.id}, ${prepWork.session_id}, NULL, 'running', ${now}, ${now})
          `;

          const prepGrant: ToolTokenGrant = {
            token: 'ptok',
            runId: 'run-prep-1',
            role: 'router',
            projectId: project.id,
            threadId: detail.thread.id,
            sessionId: prepWork.session_id,
          };

          // Read-only tools succeed.
          const listed = yield* collab.invokeTool(prepGrant, { action: 'list_threads' });
          expect((listed['threads'] as Array<unknown>).length).toBe(1);
          const read = yield* collab.invokeTool(prepGrant, {
            action: 'read_thread',
            threadId: detail.thread.id,
          });
          expect((read['posts'] as Array<unknown>).length).toBe(1);

          // All mutating tools other than prepare_worker_context are rejected with ForbiddenError.
          const forbiddenCalls = [
            {
              action: 'create_thread' as const,
              operationId: 'op-forbid-1',
              title: 'New',
              body: 'Body',
            },
            {
              action: 'update_thread' as const,
              operationId: 'op-forbid-2',
              threadId: detail.thread.id,
              title: 'Renamed',
            },
            {
              action: 'publish_post' as const,
              operationId: 'op-forbid-3',
              threadId: detail.thread.id,
              body: 'Unauthorized post',
            },
            {
              action: 'edit_post' as const,
              operationId: 'op-forbid-4',
              threadId: detail.thread.id,
              postId: post1.id,
              body: 'Unauthorized edit',
            },
            {
              action: 'close_thread' as const,
              operationId: 'op-forbid-5',
              threadId: detail.thread.id,
              finalBody: 'Nope',
            },
            {
              action: 'reopen_thread' as const,
              operationId: 'op-forbid-6',
              threadId: detail.thread.id,
            },
          ];

          for (const input of forbiddenCalls) {
            const res = yield* Effect.result(collab.invokeTool(prepGrant, input));
            expect(Result.isFailure(res)).toBe(true);
            if (Result.isFailure(res)) {
              expect(res.failure._tag).toBe('ForbiddenError');
            }
          }

          // prepare_worker_context itself succeeds cleanly!
          const prepRes = yield* collab.invokeTool(prepGrant, {
            action: 'prepare_worker_context',
            operationId: 'op-prep-ok',
            note: 'Context ready',
          });
          expect(prepRes['workId']).toBe(post1.work!.id);

          // Exact same operationId replay succeeds idempotently.
          const prepReplay = yield* collab.invokeTool(prepGrant, {
            action: 'prepare_worker_context',
            operationId: 'op-prep-ok',
            note: 'Context ready',
          });
          expect(prepReplay).toEqual(prepRes);

          // Overwriting an already-resolved worker context with a new operationId MUST fail with ConflictError!
          const overwriteRes = yield* Effect.result(
            collab.invokeTool(prepGrant, {
              action: 'prepare_worker_context',
              operationId: 'op-prep-overwrite',
              note: 'Late overwrite',
            }),
          );
          expect(Result.isFailure(overwriteRes)).toBe(true);
          if (Result.isFailure(overwriteRes)) {
            expect(overwriteRes.failure._tag).toBe('ConflictError');
          }
        }).pipe(Effect.provide(env.layer));
      }),
    ),
  );

  it.live(
    'enforces H1 savepoint/closed-thread guards, H5 agent names, H6 unique postIds, H9 reply mention, and M5 tool/tag rules',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'invariants');
          mkdirSync(projDir, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'Invariants', path: projDir });

            // H5: invalid characters & Unicode case-insensitive duplicates rejected on createAgent
            const badSpaceAgent = yield* Effect.result(collab.createAgent({ name: 'bad name', driverId: 'fake' }));
            expect(Result.isFailure(badSpaceAgent)).toBe(true);
            if (Result.isFailure(badSpaceAgent)) {
              expect(badSpaceAgent.failure._tag).toBe('BadRequestError');
            }
            yield* collab.createAgent({ name: 'Ägent', driverId: 'fake' });
            const unicodeDup = yield* Effect.result(collab.createAgent({ name: 'ägent', driverId: 'fake' }));
            expect(Result.isFailure(unicodeDup)).toBe(true);
            if (Result.isFailure(unicodeDup)) {
              expect(unicodeDup.failure._tag).toBe('ConflictError');
            }

            // M5: reject blank/whitespace-only tags & newline/control chars
            const blankTagRes = yield* Effect.result(
              collab.createThread({
                clientId: 'thr-bad-tag-blank',
                projectId: project.id,
                title: 'Bad tag',
                tags: ['   '],
                body: 'hello',
              }),
            );
            expect(Result.isFailure(blankTagRes)).toBe(true);
            if (Result.isFailure(blankTagRes)) {
              expect(blankTagRes.failure._tag).toBe('BadRequestError');
            }
            const newlineTagRes = yield* Effect.result(
              collab.createThread({
                clientId: 'thr-bad-tag-nl',
                projectId: project.id,
                title: 'Bad tag newline',
                tags: ['bug\nfix'],
                body: 'hello',
              }),
            );
            expect(Result.isFailure(newlineTagRes)).toBe(true);
            if (Result.isFailure(newlineTagRes)) {
              expect(newlineTagRes.failure._tag).toBe('BadRequestError');
            }

            // H6: validate duplicate postId & triggering post rejection in prepare_worker_context
            const ctxThread = yield* collab.createThread({
              clientId: 'thr-ctx-unique',
              projectId: project.id,
              title: 'Context Uniqueness',
              body: 'Background post 1',
            });
            const bgPost = ctxThread.posts[0]!;
            const assignPost = yield* collab.createPost(ctxThread.thread.id, {
              clientId: 'post-assign-ctx',
              body: 'Assign worker',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const prepRows = yield* db.sql<{ readonly id: string; readonly session_id: string }>`
              SELECT id, session_id FROM works WHERE post_id = ${assignPost.id} AND kind = 'worker_preparation'
            `;
            const prepWork = prepRows[0]!;
            const now = new Date().toISOString();
            yield* db.sql`
              INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
              VALUES ('run-prep-ctx', ${prepWork.id}, ${ctxThread.thread.id}, ${prepWork.session_id}, NULL, 'running', ${now}, ${now})
            `;
            yield* db.sql`
              INSERT INTO post_revisions (post_id, revision_number, body, editor_kind, editor_id, editor_name, created_at)
              VALUES (${bgPost.id}, 2, 'Background post 1 rev 2', 'agent', ${ROUTER_AGENT_ID}, 'Christina', ${now})
            `;
            const prepGrant: ToolTokenGrant = {
              token: 'pt',
              runId: 'run-prep-ctx',
              role: 'router',
              projectId: project.id,
              threadId: ctxThread.thread.id,
              sessionId: prepWork.session_id,
            };

            const dupPostRes = yield* Effect.result(
              collab.invokeTool(prepGrant, {
                action: 'prepare_worker_context',
                operationId: 'op-dup-post',
                posts: [
                  { postId: bgPost.id, revision: 1 },
                  { postId: bgPost.id, revision: 2 },
                ],
              }),
            );
            expect(Result.isFailure(dupPostRes)).toBe(true);
            if (Result.isFailure(dupPostRes)) {
              expect(dupPostRes.failure._tag).toBe('BadRequestError');
            }

            const trigPostRes = yield* Effect.result(
              collab.invokeTool(prepGrant, {
                action: 'prepare_worker_context',
                operationId: 'op-trig-post',
                posts: [{ postId: assignPost.id, revision: 1 }],
              }),
            );
            expect(Result.isFailure(trigPostRes)).toBe(true);
            if (Result.isFailure(trigPostRes)) {
              expect(trigPostRes.failure._tag).toBe('BadRequestError');
            }

            // H9: replying to a pending question populates post.mention AND replays idempotently!
            const ta = (yield* collab.getThread(ctxThread.thread.id)).threadAgents[0]!;
            const workerWork = assignPost.work!;
            yield* db.sql`UPDATE runs SET released_at = ${now}, status = 'completed' WHERE id = 'run-prep-ctx'`;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE id = ${prepWork.id}`;
            yield* db.sql`
              INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
              VALUES ('run-q-worker', ${workerWork.id}, ${ctxThread.thread.id}, ${ta.sessionId}, NULL, 'running', ${now}, ${now})
            `;
            const workerGrant: ToolTokenGrant = {
              token: 'wt',
              runId: 'run-q-worker',
              role: 'worker',
              projectId: project.id,
              threadId: ctxThread.thread.id,
              sessionId: ta.sessionId,
              threadAgentId: ta.id,
            };
            const qRes = (yield* collab.invokeTool(workerGrant, {
              action: 'publish_post',
              operationId: 'req-ask-q',
              body: '@你 Please confirm choice?',
            })) as { post: { id: string } };
            const answerPost = yield* collab.createPost(ctxThread.thread.id, {
              clientId: 'answer-q-1',
              body: 'Option A',
              replyToPostId: qRes.post.id,
            });
            expect(answerPost.mention).toEqual({
              kind: 'thread_agent',
              id: ta.id,
              name: ta.name,
            });
            expect(answerPost.work?.threadAgentId).toBe(ta.id);
            const answerReplay = yield* collab.createPost(ctxThread.thread.id, {
              clientId: 'answer-q-1',
              body: 'Option A',
              replyToPostId: qRes.post.id,
            });
            expect(answerReplay.id).toBe(answerPost.id);

            // H1: publishRunTerminalReplyTx rolls back orphan post via SAVEPOINT when mention side-effect fails,
            // AND rejects publishing into a closed Thread!
            const beforeCountRows = yield* db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM posts WHERE thread_id = ${ctxThread.thread.id}
            `;
            const beforeCount = beforeCountRows[0]!.count;
            const savepointOutcome = yield* db.transact((tx) =>
              publishRunTerminalReplyTx(tx, {
                runId: 'run-q-worker',
                output: 'Delegating to @ghost-id-missing',
                targets: {
                  registeredAgents: [{ id: 'agent-nonexistent-id', name: 'ghost-id-missing' }],
                  threadAgents: [{ id: ta.id, name: ta.name }],
                },
                now,
              }),
            );
            expect(savepointOutcome.status).toBe('validation_failed');
            const afterCountRows = yield* db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM posts WHERE thread_id = ${ctxThread.thread.id}
            `;
            expect(afterCountRows[0]!.count).toBe(beforeCount);

            // Closed thread rejection in publishRunTerminalReplyTx
            yield* db.sql`UPDATE threads SET closed_at = ${now} WHERE id = ${ctxThread.thread.id}`;
            const closedPubOutcome = yield* db.transact((tx) =>
              publishRunTerminalReplyTx(tx, {
                runId: 'run-q-worker',
                output: 'Normal reply after thread closed',
                targets: { registeredAgents: [], threadAgents: [{ id: ta.id, name: ta.name }] },
                now,
              }),
            );
            expect(closedPubOutcome.status).toBe('validation_failed');
            expect(closedPubOutcome.status === 'validation_failed' && closedPubOutcome.message).toContain('closed');
            yield* db.sql`UPDATE threads SET closed_at = NULL WHERE id = ${ctxThread.thread.id}`;
            yield* db.sql`UPDATE runs SET released_at = ${now}, status = 'completed' WHERE id = 'run-q-worker'`;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE thread_id = ${ctxThread.thread.id}`;

            // M5: edit_post no-op preserves revisions/editedBy & returns needsReply/work;
            // close_thread(finalBody) blocks same-run reopen_thread; list_threads sorts pending questions first!
            const tPending = yield* collab.createThread({
              clientId: 'thr-m5-pending',
              projectId: project.id,
              title: 'Older Pending Thread',
              body: 'Start',
            });
            yield* db.sql`
              INSERT INTO pending_questions (post_id, thread_id, created_at)
              VALUES (${tPending.posts[0]!.id}, ${tPending.thread.id}, ${now})
            `;
            const tRecent = yield* collab.createThread({
              clientId: 'thr-m5-recent',
              projectId: project.id,
              title: 'Newer Normal Thread',
              body: '@Christina manage',
              mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
            });
            const routerWork = tRecent.posts[0]!.work!;
            yield* db.sql`
              INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
              VALUES ('run-m5-router', ${routerWork.id}, ${tRecent.thread.id}, ${routerWork.sessionId}, NULL, 'running', ${now}, ${now})
            `;
            const routerGrant: ToolTokenGrant = {
              token: 'rt-m5',
              runId: 'run-m5-router',
              role: 'router',
              projectId: project.id,
              threadId: tRecent.thread.id,
              sessionId: routerWork.sessionId,
            };

            const listed = yield* collab.invokeTool(routerGrant, { action: 'list_threads' });
            const listedThreads = listed['threads'] as Array<{ id: string }>;
            expect(listedThreads[0]?.id).toBe(tPending.thread.id);

            // Unchanged edit_post MUST NOT create revision 2 or set editedBy, and MUST return needsReply & work!
            const noopEdit = yield* collab.invokeTool(routerGrant, {
              action: 'edit_post',
              operationId: 'op-noop-edit',
              threadId: tPending.thread.id,
              postId: tPending.posts[0]!.id,
              body: 'Start',
            });
            expect(noopEdit['revision']).toBe(1);
            const noopPost = noopEdit['post'] as { editedBy?: unknown; needsReply?: boolean };
            expect(noopPost.editedBy).toBeUndefined();
            expect(noopPost.needsReply).toBe(true);
            expect((yield* collab.getPostRevisions(tPending.thread.id, tPending.posts[0]!.id)).length).toBe(1);

            const noopWorkEdit = yield* collab.invokeTool(routerGrant, {
              action: 'edit_post',
              operationId: 'op-noop-work-edit',
              threadId: tRecent.thread.id,
              postId: tRecent.posts[0]!.id,
              body: '@Christina manage',
            });
            expect((noopWorkEdit['post'] as { work?: { id: string } }).work?.id).toBe(routerWork.id);

            // close_thread(finalBody) followed by reopen_thread on triggering Thread in same Run MUST fail!
            yield* collab.invokeTool(routerGrant, {
              action: 'close_thread',
              operationId: 'op-close-trig',
              threadId: tRecent.thread.id,
              finalBody: 'Closing triggering thread.',
            });
            const reopenAfterClose = yield* Effect.result(
              collab.invokeTool(routerGrant, {
                action: 'reopen_thread',
                operationId: 'op-reopen-trig',
                threadId: tRecent.thread.id,
              }),
            );
            expect(Result.isFailure(reopenAfterClose)).toBe(true);
            if (Result.isFailure(reopenAfterClose)) {
              expect(reopenAfterClose.failure._tag).toBe('ConflictError');
            }
          }).pipe(Effect.provide(env.layer));
        }),
      ),
  );

  it.live(
    'avoids RegisteredAgent name collisions & normalizes NFC (R2-H5), enforces 3 MiB workerContext budget (R2-M1c), 512 KiB terminal reply limit (R2-M2), and canStop on cancelled work (R2-L2b)',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'r2-domain-guards');
          mkdirSync(projDir, { recursive: true });
          const env = makeDomainTestEnv({ baseDir });

          yield* Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const db = yield* AmadeusDb;

            yield* collab.setRouterAgent({ driverId: 'fake' });

            // 1. R2-H5: createAgent normalizes NFD name to NFC on storage, and ThreadAgent allocation avoids RegisteredAgent names!
            const nfdAgent = yield* collab.createAgent({ name: 'café'.normalize('NFD'), driverId: 'fake' });
            expect(nfdAgent.name).toBe('café'.normalize('NFC'));

            const dshAlphaGlobal = yield* collab.createAgent({ name: 'dsh-alpha', driverId: 'fake' });
            expect(dshAlphaGlobal.name).toBe('dsh-alpha');
            const dshBase = yield* collab.createAgent({ name: 'dsh', driverId: 'fake' });

            const project = yield* collab.createProject({ name: 'R2Guards', path: projDir });
            const tCollision = yield* collab.createThread({
              clientId: 'thr-r2-h5',
              projectId: project.id,
              title: 'Avoid global RegisteredAgent collision',
              body: 'Invite @dsh',
              mention: { kind: 'registered_agent', id: dshBase.id },
            });
            // Since global RegisteredAgent 'dsh-alpha' exists, ThreadAgent MUST receive 'dsh-bravo'!
            expect(tCollision.threadAgents[0]?.name).toBe('dsh-bravo');

            // 2. R2-L2b: cancelled Worker work with an active unreleased worker_preparation run must NOT report canStop: true!
            const prepRows = yield* db.sql<{ readonly id: string; readonly session_id: string }>`
              SELECT id, session_id FROM works WHERE thread_id = ${tCollision.thread.id} AND kind = 'worker_preparation'
            `;
            const prepWork = prepRows[0]!;
            const now = new Date().toISOString();
            yield* db.sql`
              INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
              VALUES ('run-prep-unreleased', ${prepWork.id}, ${tCollision.thread.id}, ${prepWork.session_id}, NULL, 'running', ${now}, ${now})
            `;
            const cancelledWorker = yield* collab.cancelWork(tCollision.thread.id, tCollision.posts[0]!.work!.id);
            expect(cancelledWorker.state).toBe('cancelled');
            expect(cancelledWorker.cleanupPending).toBe(true);
            expect(cancelledWorker.canStop).toBeUndefined();
            yield* db.sql`UPDATE runs SET status = 'stopped', released_at = ${now} WHERE id = 'run-prep-unreleased'`;
            yield* db.sql`UPDATE works SET state = 'cancelled' WHERE id = ${prepWork.id}`;

            // 3. R2-M1c: validateWorkerContextSelectionTx rejects > 3 MiB selection with BadRequestError!
            const tBudget = yield* collab.createThread({
              clientId: 'thr-r2-m1c',
              projectId: project.id,
              title: 'Context 3 MiB Budget',
              body: 'A'.repeat(500 * 1024),
            });
            const bigPostIds: Array<string> = [tBudget.posts[0]!.id];
            for (let idx = 0; idx < 6; idx += 1) {
              const createdPost = yield* collab.createPost(tBudget.thread.id, {
                clientId: `big-ctx-${idx}`,
                body: 'B'.repeat(500 * 1024),
              });
              bigPostIds.push(createdPost.id);
            }
            // 7 posts * 500 KiB = 3.5 MiB (> 3 MiB)
            const assignPost = yield* collab.createPost(tBudget.thread.id, {
              clientId: 'assign-budget-worker',
              body: 'Start worker',
              mention: { kind: 'registered_agent', id: dshBase.id },
            });
            const budgetPrepRows = yield* db.sql<{ readonly id: string; readonly session_id: string }>`
              SELECT id, session_id FROM works WHERE post_id = ${assignPost.id} AND kind = 'worker_preparation'
            `;
            const budgetPrep = budgetPrepRows[0]!;
            yield* db.sql`
              INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
              VALUES ('run-prep-budget', ${budgetPrep.id}, ${tBudget.thread.id}, ${budgetPrep.session_id}, NULL, 'running', ${now}, ${now})
            `;
            const budgetPrepGrant: ToolTokenGrant = {
              token: 'pt-budget',
              runId: 'run-prep-budget',
              role: 'router',
              projectId: project.id,
              threadId: tBudget.thread.id,
              sessionId: budgetPrep.session_id,
            };
            const overBudgetSelection = yield* Effect.result(
              collab.invokeTool(budgetPrepGrant, {
                action: 'prepare_worker_context',
                operationId: 'op-over-3mib',
                posts: bigPostIds.map((postId) => ({ postId, revision: 1 })),
              }),
            );
            expect(Result.isFailure(overBudgetSelection)).toBe(true);
            if (Result.isFailure(overBudgetSelection)) {
              expect(overBudgetSelection.failure._tag).toBe('BadRequestError');
            }
            // Selecting 2 posts (1 MiB <= 3 MiB) succeeds cleanly!
            const withinBudgetSelection = yield* collab.invokeTool(budgetPrepGrant, {
              action: 'prepare_worker_context',
              operationId: 'op-under-3mib',
              posts: bigPostIds.slice(0, 2).map((postId) => ({ postId, revision: 1 })),
              note: 'Concise summary',
            });
            expect(withinBudgetSelection['workId']).toBe(assignPost.work!.id);
            yield* db.sql`UPDATE runs SET status = 'completed', released_at = ${now} WHERE id = 'run-prep-budget'`;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE id = ${budgetPrep.id}`;

            // 4. R2-M2: publishRunTerminalReplyTx rejects terminal output > 512 KiB with validation_failed!
            const workerTa = (yield* collab.getThread(tBudget.thread.id)).threadAgents[0]!;
            yield* db.sql`
              INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, created_at, updated_at)
              VALUES ('run-oversized-reply', ${assignPost.work!.id}, ${tBudget.thread.id}, ${workerTa.sessionId}, NULL, 'running', ${now}, ${now})
            `;
            const oversizedPub = yield* db.transact((tx) =>
              publishRunTerminalReplyTx(tx, {
                runId: 'run-oversized-reply',
                output: 'R'.repeat(512 * 1024 + 64),
                targets: { registeredAgents: [], threadAgents: [{ id: workerTa.id, name: workerTa.name }] },
                now,
              }),
            );
            expect(oversizedPub.status).toBe('validation_failed');
            if (oversizedPub.status === 'validation_failed') {
              expect(oversizedPub.message).toContain('524288');
            }

            // 5. Terminal unreleased Run (awaiting background D-state process-tree cleanup) reports cleanupPending
            // without canStop on terminal Work, and stopWork on correcting Work settles directly to cancelled instead of wedging in stopping!
            yield* db.sql`
              UPDATE runs
              SET status = 'failed',
                  failure_code = 'publish_validation_failed',
                  failure_message = 'Invalid mention',
                  released_at = NULL
              WHERE id = 'run-oversized-reply'
            `;
            yield* db.sql`UPDATE works SET state = 'failed', stop_requested_at = NULL WHERE id = ${assignPost.work!.id}`;
            const terminalUnreleasedDetail = yield* collab.getThread(tBudget.thread.id);
            const terminalWorkView = terminalUnreleasedDetail.posts.find((p) => p.id === assignPost.id)?.work;
            expect(terminalWorkView?.state).toBe('failed');
            expect(terminalWorkView?.cleanupPending).toBe(true);
            expect(terminalWorkView?.canStop).toBeUndefined();

            // Calling stopWork on a correcting Work whose prior failed Run still has released_at IS NULL settles directly to cancelled!
            yield* db.sql`UPDATE works SET state = 'correcting', stop_requested_at = NULL WHERE id = ${assignPost.work!.id}`;
            const stoppedCorrecting = yield* collab.stopWork(tBudget.thread.id, assignPost.work!.id);
            expect(stoppedCorrecting.state).toBe('cancelled');
            expect(stoppedCorrecting.cleanupPending).toBe(true);
            expect(stoppedCorrecting.canStop).toBeUndefined();
          }).pipe(Effect.provide(env.layer));
        }),
      ),
  );
});
