import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FakeDriverController, makeFakeDriver } from '@amadeus/drivers';
import {
  DriverRegistry,
  Executor,
  ProcessSupervisor,
  ToolTokenRegistry,
  WorkspaceManager,
  type Driver,
  type UnixProcessInspector,
} from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber, Layer } from 'effect';
import { CollaborationService } from './collaboration.ts';
import { DEFAULT_SCHEDULER_CONFIG, SchedulerConfig, type SchedulerConfigOptions } from './config.ts';
import { AmadeusDb } from './db/transactor.ts';
import { ROUTER_AGENT_ID } from './ids.ts';
import { runStartupRecovery } from './recovery.ts';
import { RunMentionTargets, RunMentionTargetsStore } from './run-targets.ts';
import { Scheduler, SchedulerWakeupLive } from './scheduler.ts';
import { makeDomainTestEnv, makeInMemoryDbLayer, waitForCondition, withTempDir } from './test-helpers.ts';

describe('@amadeus/domain Scheduler', () => {
  it.live(
    'runs Christina first-turn context preparation, delivers selected posts on turn 1 and undelivered posts on turn 2',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'app');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          const receivedWorkerPrompts: Array<string> = [];

          const env = makeDomainTestEnv({
            baseDir,
            controller,
            schedulerConfig: { pollIntervalMs: 20, workerPrepTimeoutMs: 5_000 },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;
              yield* scheduler.start;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
              const project = yield* collab.createProject({ name: 'App', path: projDir });

              // Wait for project directory to be verified ready.
              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              // Create Thread with 2 earlier posts before assigning the Worker.
              const threadDetail = yield* collab.createThread({
                clientId: 'thr-ctx-1',
                projectId: project.id,
                title: 'Feature Plan',
                body: 'Post 1: Architecture requirements (important)',
              });
              const post1 = threadDetail.posts[0]!;

              const post2 = yield* collab.createPost(threadDetail.thread.id, {
                clientId: 'post-ctx-2',
                body: 'Post 2: Unrelated side remark (skipped in turn 1)',
              });

              // 1st turn in queue: Christina worker_preparation selects ONLY post1 + note.
              controller.enqueue((ctx) =>
                Effect.gen(function* () {
                  expect(ctx.request.tools?.some((t) => t.name === 'prepare_worker_context')).toBe(true);
                  expect(ctx.request.systemInstructions).toContain('Christina');
                  expect(ctx.request.prompt).toContain('prepare_worker_context');
                  return {
                    kind: 'reply' as const,
                    toolCalls: [
                      {
                        input: {
                          action: 'prepare_worker_context' as const,
                          operationId: 'prep-op-1',
                          posts: [{ postId: post1.id, revision: 1 }],
                          note: 'Use Post 1 requirements.',
                        },
                      },
                    ],
                    text: 'Prepared context with Post 1.',
                  };
                }),
              );

              // 2nd turn in queue: Worker Turn 1 records prompt and replies.
              controller.enqueue((ctx) =>
                Effect.sync(() => {
                  expect(ctx.request.tools?.map((t) => t.name)).toEqual(['publish_post', 'read_thread']);
                  expect(ctx.request.systemInstructions).toContain('Worker Agent');
                  receivedWorkerPrompts.push(ctx.request.prompt);
                  return { kind: 'reply' as const, text: 'Turn 1 complete!' };
                }),
              );

              // Post 3 assigns the new Worker -> triggers worker_preparation then Worker Turn 1.
              const post3 = yield* collab.createPost(threadDetail.thread.id, {
                clientId: 'post-ctx-3',
                body: 'Please build the auth module',
                mention: { kind: 'registered_agent', id: worker.id },
              });

              yield* waitForCondition(
                collab
                  .getThread(threadDetail.thread.id)
                  .pipe(Effect.map((detail) => detail.posts.some((p) => p.body === 'Turn 1 complete!'))),
              );

              expect(receivedWorkerPrompts.length).toBe(1);
              expect(receivedWorkerPrompts[0]).toContain('Use Post 1 requirements.');
              expect(receivedWorkerPrompts[0]).toContain(post1.id);
              expect(receivedWorkerPrompts[0]).toContain(post3.id);
              expect(receivedWorkerPrompts[0]).not.toContain(post2.id);

              // Turn 2: mention the same ThreadAgent -> MUST receive previously undelivered Post 2!
              const afterTurn1 = yield* collab.getThread(threadDetail.thread.id);
              const threadAgent = afterTurn1.threadAgents[0]!;

              controller.enqueue((ctx) =>
                Effect.sync(() => {
                  expect(ctx.request.tools?.map((t) => t.name)).toEqual(['publish_post', 'read_thread']);
                  expect(ctx.request.nativeSessionId).toBeDefined();
                  receivedWorkerPrompts.push(ctx.request.prompt);
                  return { kind: 'reply' as const, text: 'Turn 2 saw skipped post!' };
                }),
              );

              yield* collab.createPost(threadDetail.thread.id, {
                clientId: 'post-ctx-4',
                body: 'Follow-up task',
                mention: { kind: 'thread_agent', id: threadAgent.id },
              });

              yield* waitForCondition(
                collab
                  .getThread(threadDetail.thread.id)
                  .pipe(Effect.map((detail) => detail.posts.some((p) => p.body === 'Turn 2 saw skipped post!'))),
              );

              expect(receivedWorkerPrompts.length).toBe(2);
              expect(receivedWorkerPrompts[1]).toContain(post2.id);
              expect(receivedWorkerPrompts[1]).toContain('Post 2: Unrelated side remark');
              expect(receivedWorkerPrompts[1]).not.toContain(post1.id);

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );

  it.live('falls back to triggering post when Christina worker preparation times out', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'timeout-app');
        mkdirSync(projDir, { recursive: true });

        const controller = new FakeDriverController();
        let workerPrompt = '';

        const env = makeDomainTestEnv({
          baseDir,
          controller,
          schedulerConfig: { pollIntervalMs: 20, workerPrepTimeoutMs: 120 },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const scheduler = yield* Scheduler;
            yield* scheduler.start;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'TimeoutApp', path: projDir });

            yield* waitForCondition(
              collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
            );

            // Christina preparation hangs until stopped by timeout!
            controller.enqueue(() => Effect.succeed({ kind: 'wait_for_stop' as const }));

            // Worker receives fallback prompt with triggering post.
            controller.enqueue((ctx) =>
              Effect.sync(() => {
                workerPrompt = ctx.request.prompt;
                return { kind: 'reply' as const, text: 'Started via timeout fallback!' };
              }),
            );

            const detail = yield* collab.createThread({
              clientId: 'thr-to-1',
              projectId: project.id,
              title: 'Timeout fallback',
              body: 'Do this even if prep times out',
              mention: { kind: 'registered_agent', id: worker.id },
            });

            yield* waitForCondition(
              collab
                .getThread(detail.thread.id)
                .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Started via timeout fallback!'))),
              { maxAttempts: 150, intervalMs: 20 },
            );

            expect(workerPrompt).toContain('Do this even if prep times out');
            yield* scheduler.drain;
          }).pipe(Effect.provide(env.layer)),
        );
      }),
    ),
  );

  it.live('gives priority correction run ahead of queued work on publish validation failure', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'corr-app');
        mkdirSync(projDir, { recursive: true });

        const controller = new FakeDriverController();
        const executionOrder: Array<string> = [];
        const turn1Started = Deferred.makeUnsafe<void>();
        const releaseTurn1 = Deferred.makeUnsafe<void>();

        const env = makeDomainTestEnv({
          baseDir,
          controller,
          schedulerConfig: { pollIntervalMs: 15, maxPublishRetries: 2 },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const scheduler = yield* Scheduler;
            yield* scheduler.start;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'CorrApp', path: projDir });

            yield* waitForCondition(
              collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
            );

            // Christina prep completes immediately with empty selection.
            controller.enqueue(() => Effect.succeed({ kind: 'reply' as const, text: 'ok' }));

            // Worker Work 1 Run 1: waits until Work 2 is queued, then emits INVALID multi-mention reply!
            controller.enqueue((ctx) =>
              Effect.gen(function* () {
                executionOrder.push('work1-run1-invalid');
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                yield* Deferred.succeed(turn1Started, undefined);
                yield* Deferred.await(releaseTurn1);
                return { kind: 'reply' as const, text: '@你 and @Christina invalid double mention' };
              }),
            );

            // Worker Work 1 Run 2 (priority correction!): MUST run BEFORE Work 2!
            controller.enqueue((ctx) =>
              Effect.sync(() => {
                executionOrder.push('work1-run2-correction');
                expect(ctx.request.prompt).toContain('Multiple distinct @mentions');
                return { kind: 'reply' as const, text: 'Corrected single reply without bad mention.' };
              }),
            );

            // Worker Work 2: runs AFTER Work 1 correction succeeds!
            controller.enqueue(() =>
              Effect.sync(() => {
                executionOrder.push('work2-run1');
                return { kind: 'reply' as const, text: 'Work 2 reply.' };
              }),
            );

            const detail = yield* collab.createThread({
              clientId: 'thr-corr-1',
              projectId: project.id,
              title: 'Correction priority',
              body: 'Work 1 prompt',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const ta = detail.threadAgents[0]!;

            // Wait until Work 1 Run 1 is running, then enqueue Work 2 on the same Thread/Session.
            yield* Deferred.await(turn1Started);
            yield* collab.createPost(detail.thread.id, {
              clientId: 'post-work2',
              body: 'Work 2 queued while Work 1 runs',
              mention: { kind: 'thread_agent', id: ta.id },
            });
            yield* Deferred.succeed(releaseTurn1, undefined);

            yield* waitForCondition(
              collab
                .getThread(detail.thread.id)
                .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Work 2 reply.'))),
              { maxAttempts: 150, intervalMs: 20 },
            );

            expect(executionOrder).toEqual(['work1-run1-invalid', 'work1-run2-correction', 'work2-run1']);
            yield* scheduler.drain;
          }).pipe(Effect.provide(env.layer)),
        );
      }),
    ),
  );

  it.live('shows published reply before resource release while next queued work waits for released_at', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'release-app');
        mkdirSync(projDir, { recursive: true });

        const controller = new FakeDriverController();
        const work2Started = Deferred.makeUnsafe<void>();
        const allowWork1FinishCleanup = Deferred.makeUnsafe<void>();

        const env = makeDomainTestEnv({
          baseDir,
          controller,
          schedulerConfig: { pollIntervalMs: 15 },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const scheduler = yield* Scheduler;
            const db = yield* AmadeusDb;
            yield* scheduler.start;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'RelApp', path: projDir });

            yield* waitForCondition(
              collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
            );

            // Prep completes quickly.
            controller.enqueue(() => Effect.succeed({ kind: 'reply' as const, text: 'prep done' }));

            // Work 1 emits terminal output immediately, then holds its process open until test releases it!
            controller.enqueue((ctx) =>
              Effect.gen(function* () {
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                yield* ctx.emitTerminalOutput('Reply visible before release!');
                yield* Deferred.await(allowWork1FinishCleanup);
                return {
                  status: 'completed' as const,
                  output: 'Reply visible before release!',
                  nativeSessionId: ctx.nativeSessionId,
                  osPgid: null,
                };
              }),
            );

            // Work 2 signals when it actually starts.
            controller.enqueue((ctx) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(work2Started, undefined);
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                return { kind: 'reply' as const, text: 'Work 2 ran after release!' };
              }),
            );

            const detail = yield* collab.createThread({
              clientId: 'thr-rel-1',
              projectId: project.id,
              title: 'Release gating',
              body: 'Work 1',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const ta = detail.threadAgents[0]!;

            // Wait until Work 1's reply Post is ALREADY visible to the user!
            yield* waitForCondition(
              collab
                .getThread(detail.thread.id)
                .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Reply visible before release!'))),
            );

            // Verify cleanupPending === true while released_at IS NULL.
            const midDetail = yield* collab.getThread(detail.thread.id);
            expect(midDetail.posts[0]?.work?.cleanupPending).toBe(true);

            // Queue Work 2 now and run explicit ticks — Work 2 MUST NOT start yet!
            yield* collab.createPost(detail.thread.id, {
              clientId: 'post-rel-w2',
              body: 'Work 2 waiting on release',
              mention: { kind: 'thread_agent', id: ta.id },
            });
            yield* scheduler.tickOnce;
            yield* Effect.sleep('60 millis');
            expect(Deferred.isDoneUnsafe(work2Started)).toBe(false);

            const activeRuns = yield* db.sql<{ readonly id: string }>`
              SELECT id FROM runs WHERE thread_id = ${detail.thread.id} AND released_at IS NULL
            `;
            expect(activeRuns.length).toBe(1);

            // Now let Work 1 finish cleanup & release! Work 2 must immediately run and finish!
            yield* Deferred.succeed(allowWork1FinishCleanup, undefined);
            yield* waitForCondition(
              collab
                .getThread(detail.thread.id)
                .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Work 2 ran after release!'))),
            );

            expect(Deferred.isDoneUnsafe(work2Started)).toBe(true);
            yield* scheduler.drain;
          }).pipe(Effect.provide(env.layer)),
        );
      }),
    ),
  );

  it.live(
    'supports cancelWork on queued items, stopWork on running items, and preserves output on stop-vs-completion race',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'stop-app');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          const workAStarted = Deferred.makeUnsafe<void>();
          const workCStarted = Deferred.makeUnsafe<void>();

          const env = makeDomainTestEnv({
            baseDir,
            controller,
            schedulerConfig: { pollIntervalMs: 15 },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;
              yield* scheduler.start;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
              const project = yield* collab.createProject({ name: 'StopApp', path: projDir });

              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              // Prep finishes immediately.
              controller.enqueue(() => Effect.succeed({ kind: 'reply' as const, text: 'prep' }));

              // Work A waits for stop (no output emitted on stop).
              controller.enqueue((ctx) =>
                Effect.gen(function* () {
                  yield* ctx.emitSessionOpened();
                  yield* ctx.emitInputAccepted();
                  yield* Deferred.succeed(workAStarted, undefined);
                  return { kind: 'wait_for_stop' as const };
                }),
              );

              // Work C (after Work B is cancelled!) races stop vs terminal output -> output wins!
              controller.enqueue((ctx) =>
                Effect.gen(function* () {
                  yield* ctx.emitSessionOpened();
                  yield* ctx.emitInputAccepted();
                  yield* Deferred.succeed(workCStarted, undefined);
                  return { kind: 'wait_for_stop' as const, emitOutputOnStop: 'Final output landed in stop race!' };
                }),
              );

              const detail = yield* collab.createThread({
                clientId: 'thr-stop-1',
                projectId: project.id,
                title: 'Cancel and stop',
                body: 'Work A',
                mention: { kind: 'registered_agent', id: worker.id },
              });
              const ta = detail.threadAgents[0]!;
              const workA = detail.posts[0]!.work!;

              // Wait until Work A is running.
              yield* Deferred.await(workAStarted);

              // Enqueue Work B and Work C.
              const postB = yield* collab.createPost(detail.thread.id, {
                clientId: 'post-b',
                body: 'Work B to cancel',
                mention: { kind: 'thread_agent', id: ta.id },
              });
              const postC = yield* collab.createPost(detail.thread.id, {
                clientId: 'post-c',
                body: 'Work C stop race',
                mention: { kind: 'thread_agent', id: ta.id },
              });

              // Cancel queued Work B while Work A runs!
              const cancelledB = yield* collab.cancelWork(detail.thread.id, postB.work!.id);
              expect(cancelledB.state).toBe('cancelled');

              // Stop running Work A!
              const stoppingA = yield* collab.stopWork(detail.thread.id, workA.id);
              expect(stoppingA.state).toBe('stopping');

              // Wait for Work A to release and Work C to start (Work B was skipped!).
              yield* Deferred.await(workCStarted);

              const midDetail = yield* collab.getThread(detail.thread.id);
              expect(midDetail.posts[0]?.work?.state).toBe('cancelled');
              expect(midDetail.posts.find((p) => p.id === postB.id)?.work?.state).toBe('cancelled');

              // Now stop Work C — its FakeDriver emits output right as stop lands, so completed output is preserved!
              yield* collab.stopWork(detail.thread.id, postC.work!.id);

              yield* waitForCondition(
                collab
                  .getThread(detail.thread.id)
                  .pipe(
                    Effect.map(
                      (d) =>
                        d.posts.some((p) => p.body === 'Final output landed in stop race!') &&
                        d.posts.find((p) => p.id === postC.id)?.work?.state === 'completed',
                    ),
                  ),
              );

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );

  it.live(
    'avoids duplicate reply when Christina calls close_thread(finalBody) and fails worker resume missing native_session_id',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'edge-app');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          const env = makeDomainTestEnv({
            baseDir,
            controller,
            schedulerConfig: { pollIntervalMs: 15 },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;
              const db = yield* AmadeusDb;
              yield* scheduler.start;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
              const project = yield* collab.createProject({ name: 'EdgeApp', path: projDir });

              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              // 1. Christina closes the triggering thread via close_thread(finalBody), then also returns text.
              const closeThreadDetail = yield* collab.createThread({
                clientId: 'thr-edge-close',
                projectId: project.id,
                title: 'Close me',
                body: '@Christina please close this with summary',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              });

              controller.enqueue(() =>
                Effect.succeed({
                  kind: 'reply' as const,
                  toolCalls: [
                    {
                      input: {
                        action: 'close_thread' as const,
                        operationId: 'op-close-self',
                        threadId: closeThreadDetail.thread.id,
                        finalBody: 'Summary posted and thread closed.',
                      },
                    },
                  ],
                  text: 'Trailing router text that must not duplicate the published post',
                }),
              );

              yield* waitForCondition(
                collab
                  .getThread(closeThreadDetail.thread.id)
                  .pipe(Effect.map((d) => d.thread.closedAt !== undefined && d.posts[0]?.work?.state === 'completed')),
              );

              const closedDetail = yield* collab.getThread(closeThreadDetail.thread.id);
              expect(closedDetail.posts.length).toBe(2);
              expect(closedDetail.posts[1]?.body).toBe('Summary posted and thread closed.');

              // 2. Worker session that previously delivered a post but has NULL native_session_id
              // fails cleanly with missing_native_session_handle instead of starting a fresh broken session!
              const brokenThread = yield* collab.createThread({
                clientId: 'thr-missing-handle',
                projectId: project.id,
                title: 'Missing handle',
                body: 'Initial task',
                mention: { kind: 'registered_agent', id: worker.id },
              });
              const ta = brokenThread.threadAgents[0]!;
              const firstWork = brokenThread.posts[0]!.work!;

              // Mark initial work & prep completed, simulate delivered post without native_session_id.
              const now = new Date().toISOString();
              yield* db.sql`UPDATE works SET state = 'completed' WHERE thread_id = ${brokenThread.thread.id}`;
              yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}'`;
              yield* db.sql`
              INSERT INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
              VALUES (${ta.sessionId}, ${brokenThread.posts[0]!.id}, NULL, ${now})
            `;
              expect(firstWork.sessionId).toBe(ta.sessionId);

              // Wait for thread workspace to become ready.
              yield* waitForCondition(
                collab.getThread(brokenThread.thread.id).pipe(Effect.map((d) => d.workspace?.state === 'ready')),
              );

              const resumePost = yield* collab.createPost(brokenThread.thread.id, {
                clientId: 'post-resume-broken',
                body: 'Resume please',
                mention: { kind: 'thread_agent', id: ta.id },
              });

              yield* waitForCondition(
                collab
                  .getThread(brokenThread.thread.id)
                  .pipe(Effect.map((d) => d.posts.find((p) => p.id === resumePost.id)?.work?.state === 'failed')),
              );

              const afterBroken = yield* collab.getThread(brokenThread.thread.id);
              const failedWork = afterBroken.posts.find((p) => p.id === resumePost.id)?.work;
              expect(failedWork?.diagnostic?.phase).toBe('prepare');
              expect(failedWork?.diagnostic?.message).toContain('missing_native_session_handle');

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );

  it.live('does not let stale project_directory_bindings verification clobber project_directory_ownership', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const dirA = join(baseDir, 'projects', 'stale-a');
        const dirB = join(baseDir, 'projects', 'stale-b');
        mkdirSync(dirA, { recursive: true });
        mkdirSync(dirB, { recursive: true });

        const dirAVerifyEntered = Deferred.makeUnsafe<void>();
        const releaseDirAVerify = Deferred.makeUnsafe<void>();
        let pausedOnce = false;

        const env = makeDomainTestEnv({
          baseDir,
          wrapWorkspaceManager: (wm) => ({
            ...wm,
            verifyAuthorizedDirectory: (requestedPath) =>
              Effect.gen(function* () {
                if (!pausedOnce && requestedPath === dirA) {
                  pausedOnce = true;
                  yield* Deferred.succeed(dirAVerifyEntered, undefined);
                  yield* Deferred.await(releaseDirAVerify);
                }
                return yield* wm.verifyAuthorizedDirectory(requestedPath);
              }),
          }),
        });

        yield* Effect.gen(function* () {
          const collab = yield* CollaborationService;
          const scheduler = yield* Scheduler;
          const db = yield* AmadeusDb;

          yield* collab.setRouterAgent({ driverId: 'fake' });
          const p1 = yield* collab.createProject({ name: 'P1', path: dirA });

          // Start verifying dirA (pauses mid-flight inside verifyAuthorizedDirectory).
          yield* scheduler.tickOnce;
          yield* Deferred.await(dirAVerifyEntered);

          // Supersede P1's binding with dirB and verify dirB to completion!
          yield* collab.setProjectDirectory(p1.id, dirB);
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p1.id).pipe(Effect.map((d) => d.state === 'ready')));

          // Now allow the STALE dirA verification to complete!
          yield* Deferred.succeed(releaseDirAVerify, undefined);
          yield* waitForCondition(
            db.sql<{ readonly state: string }>`
              SELECT state FROM project_directory_bindings WHERE id = ${p1.directory!.commandId}
            `.pipe(
              Effect.catchTag('SqlError', (e) => Effect.die(e)),
              Effect.map((rows) => rows[0]?.state === 'ready'),
            ),
          );

          // Ownership table MUST still contain ONLY dirB for P1 (stale dirA MUST NOT have clobbered it)!
          const owners = yield* db.sql<{ readonly project_id: string; readonly resolved_path: string }>`
            SELECT project_id, resolved_path FROM project_directory_ownership
          `;
          expect(owners.length).toBe(1);
          expect(owners[0]?.project_id).toBe(p1.id);
          expect(owners[0]?.resolved_path).toContain('stale-b');

          // Project 2 can therefore cleanly claim dirA!
          const p2 = yield* collab.createProject({ name: 'P2', path: dirA });
          yield* scheduler.tickOnce;
          yield* waitForCondition(collab.getProjectDirectory(p2.id).pipe(Effect.map((d) => d.state === 'ready')));

          yield* scheduler.drain;
        }).pipe(Effect.provide(env.layer));
      }),
    ),
  );

  it.live('settles stopWork cleanly when stop lands between run claim commit and Executor.executeRun', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'stop-race');
        mkdirSync(projDir, { recursive: true });

        const controller = new FakeDriverController();
        const verifyEntered = Deferred.makeUnsafe<void>();
        const releaseVerify = Deferred.makeUnsafe<void>();
        let driverCalled = false;

        const env = makeDomainTestEnv({
          baseDir,
          controller,
          schedulerConfig: { pollIntervalMs: 15 },
          wrapWorkspaceManager: (wm) => ({
            ...wm,
            verifyThreadWorkspace: (input) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(verifyEntered, undefined);
                yield* Deferred.await(releaseVerify);
                return yield* wm.verifyThreadWorkspace(input);
              }),
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const scheduler = yield* Scheduler;
            const db = yield* AmadeusDb;
            yield* scheduler.start;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'StopRace', path: projDir });

            yield* waitForCondition(
              collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
            );

            // Prep completes quickly, then Worker run is claimed and pauses in verifyThreadWorkspace.
            controller.enqueue(() => Effect.succeed({ kind: 'reply' as const, text: 'prep done' }));
            controller.enqueue(() =>
              Effect.sync(() => {
                driverCalled = true;
                return { kind: 'reply' as const, text: 'Should never run!' };
              }),
            );

            const detail = yield* collab.createThread({
              clientId: 'thr-stop-claim-race',
              projectId: project.id,
              title: 'Stop between claim and executeRun',
              body: 'Start worker',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const work = detail.posts[0]!.work!;

            // Wait until Worker run is committed as 'claimed' and paused BEFORE Executor.executeRun!
            yield* Deferred.await(verifyEntered);

            // Call stopWork RIGHT in the race window!
            const stopping = yield* collab.stopWork(detail.thread.id, work.id);
            expect(stopping.state).toBe('stopping');

            // Unblock verifyThreadWorkspace -> executeClaimedRun detects stop_requested_at and settles without launching driver!
            yield* Deferred.succeed(releaseVerify, undefined);

            yield* waitForCondition(
              collab.getThread(detail.thread.id).pipe(Effect.map((d) => d.posts[0]?.work?.state === 'cancelled')),
            );

            expect(driverCalled).toBe(false);
            const unreleased = yield* db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM runs WHERE work_id = ${work.id} AND released_at IS NULL
            `;
            expect(unreleased[0]?.count).toBe(0);

            yield* scheduler.drain;
          }).pipe(Effect.provide(env.layer)),
        );
      }),
    ),
  );

  it.live('gates claimEligibleWorks on Executor.maxConcurrent so excess work stays queued and cancellable', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const projDir = join(baseDir, 'projects', 'cap-app');
        mkdirSync(projDir, { recursive: true });

        const controller = new FakeDriverController();
        const work1Running = Deferred.makeUnsafe<void>();
        const releaseWork1 = Deferred.makeUnsafe<void>();

        const env = makeDomainTestEnv({
          baseDir,
          controller,
          maxConcurrent: 1,
          schedulerConfig: { pollIntervalMs: 15 },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const collab = yield* CollaborationService;
            const scheduler = yield* Scheduler;
            const db = yield* AmadeusDb;

            yield* collab.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
            const project = yield* collab.createProject({ name: 'CapApp', path: projDir });

            yield* scheduler.tickOnce;
            yield* waitForCondition(
              collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
            );

            // Create Thread 1 first and bypass its prep so it occupies the sole concurrency slot.
            const t1 = yield* collab.createThread({
              clientId: 'thr-cap-1',
              projectId: project.id,
              title: 'Cap 1',
              body: 'Hold slot 1',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const w1 = t1.posts[0]!.work!;

            const now = new Date().toISOString();
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation' AND thread_id = ${t1.thread.id}`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}' WHERE work_id = ${w1.id}`;

            // Thread 1 holds the single concurrency slot until test releases it.
            controller.onSession(w1.sessionId, (ctx) =>
              Effect.gen(function* () {
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                yield* Deferred.succeed(work1Running, undefined);
                yield* Deferred.await(releaseWork1);
                return { kind: 'reply' as const, text: 'Work 1 finished!' };
              }),
            );

            yield* scheduler.start;
            yield* Deferred.await(work1Running);

            // Now create Thread 2 while the single concurrency slot is saturated by Thread 1!
            const t2 = yield* collab.createThread({
              clientId: 'thr-cap-2',
              projectId: project.id,
              title: 'Cap 2',
              body: 'Wait for slot',
              mention: { kind: 'registered_agent', id: worker.id },
            });
            const w2 = t2.posts[0]!.work!;
            yield* db.sql`UPDATE works SET state = 'completed' WHERE kind = 'worker_preparation' AND thread_id = ${t2.thread.id}`;
            yield* db.sql`UPDATE worker_initial_contexts SET resolved_at = ${now}, selection_json = '{}' WHERE work_id = ${w2.id}`;

            // Thread 2's workspace still prepares independently of Executor.maxConcurrent!
            yield* waitForCondition(
              collab.getThread(t2.thread.id).pipe(Effect.map((d) => d.workspace?.state === 'ready')),
            );
            yield* scheduler.tickOnce;

            // Thread 2's Work MUST still be strictly 'queued' with 0 runs and cancellable via cancelWork!
            const t2Detail = yield* collab.getThread(t2.thread.id);
            expect(t2Detail.posts[0]?.work?.state).toBe('queued');
            const w2Runs = yield* db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM runs WHERE work_id = ${w2.id}
            `;
            expect(w2Runs[0]?.count).toBe(0);

            const cancelledW2 = yield* collab.cancelWork(t2.thread.id, w2.id);
            expect(cancelledW2.state).toBe('cancelled');

            // Finish Work 1 cleanly.
            yield* Deferred.succeed(releaseWork1, undefined);
            yield* waitForCondition(
              collab.getThread(t1.thread.id).pipe(Effect.map((d) => d.posts[0]?.work?.state === 'completed')),
            );

            yield* scheduler.drain;
          }).pipe(Effect.provide(env.layer)),
        );
      }),
    ),
  );

  it.live(
    'distinguishes missing_final_reply from publish_validation_failed and allows silent Christina prep/close_thread turns',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'empty-reply');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          const env = makeDomainTestEnv({
            baseDir,
            controller,
            schedulerConfig: { pollIntervalMs: 15 },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;
              const db = yield* AmadeusDb;
              yield* scheduler.start;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
              const project = yield* collab.createProject({ name: 'EmptyReply', path: projDir });

              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              let closeThreadId = '';
              controller.setDefaultHandler((ctx) =>
                Effect.gen(function* () {
                  const isRouter = ctx.request.tools?.some((t) => t.name === 'list_threads') ?? false;
                  if (isRouter && ctx.request.prompt.includes('prepare_worker_context')) {
                    yield* ctx.emitSessionOpened();
                    yield* ctx.emitInputAccepted();
                    yield* ctx.invokeTool({
                      action: 'prepare_worker_context',
                      operationId: `prep-${ctx.request.runId}`,
                    });
                    // Silent completion with empty text MUST succeed!
                    return { kind: 'reply' as const, text: '' };
                  }
                  if (isRouter) {
                    yield* ctx.emitSessionOpened();
                    yield* ctx.emitInputAccepted();
                    yield* ctx.invokeTool({
                      action: 'close_thread',
                      operationId: `close-${ctx.request.runId}`,
                      threadId: closeThreadId,
                      finalBody: 'Closed cleanly without extra text.',
                    });
                    // Silent completion after close_thread(finalBody) MUST succeed!
                    return { kind: 'reply' as const, text: '' };
                  }
                  // Worker returns empty output -> MUST fail cleanly with missing_final_reply (not correcting)!
                  return { kind: 'reply' as const, text: '   ' };
                }),
              );

              const tWorker = yield* collab.createThread({
                clientId: 'thr-empty-worker',
                projectId: project.id,
                title: 'Empty worker reply',
                body: 'Please respond',
                mention: { kind: 'registered_agent', id: worker.id },
              });
              const workerWork = tWorker.posts[0]!.work!;

              yield* waitForCondition(
                collab.getThread(tWorker.thread.id).pipe(Effect.map((d) => d.posts[0]?.work?.state === 'failed')),
              );
              const workerRuns = yield* db.sql<{ readonly failure_code: string | null }>`
                SELECT failure_code FROM runs WHERE work_id = ${workerWork.id}
              `;
              expect(workerRuns).toHaveLength(1);
              expect(workerRuns[0]?.failure_code).toBe('missing_final_reply');

              const tClose = yield* collab.createThread({
                clientId: 'thr-silent-close',
                projectId: project.id,
                title: 'Silent router close',
                body: '@Christina close this thread',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              });
              closeThreadId = tClose.thread.id;

              yield* waitForCondition(
                collab
                  .getThread(tClose.thread.id)
                  .pipe(Effect.map((d) => d.thread.closedAt !== undefined && d.posts[0]?.work?.state === 'completed')),
              );
              const closedDetail = yield* collab.getThread(tClose.thread.id);
              expect(closedDetail.posts.some((p) => p.body === 'Closed cleanly without extra text.')).toBe(true);

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );

  it.live(
    'cuts off follow-up undelivered posts before later same-session work (A2) and includes reply_to_post_id in prompts',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'a2-boundary');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          const questionReady = Deferred.makeUnsafe<void>();
          const releaseTurn1 = Deferred.makeUnsafe<void>();
          const capturedWorkerPrompts: Array<string> = [];

          const env = makeDomainTestEnv({
            baseDir,
            controller,
            schedulerConfig: { pollIntervalMs: 15 },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
              const project = yield* collab.createProject({ name: 'BoundaryProj', path: projDir });

              controller.setDefaultHandler((ctx) =>
                Effect.gen(function* () {
                  if (ctx.request.tools?.some((t) => t.name === 'list_threads')) {
                    return { kind: 'reply' as const, text: 'prep done' };
                  }
                  capturedWorkerPrompts.push(ctx.request.prompt);
                  yield* ctx.emitSessionOpened();
                  yield* ctx.emitInputAccepted();
                  if (capturedWorkerPrompts.length === 1) {
                    // Publish an intermediate pending question while Turn 1 still holds the Thread lock!
                    yield* ctx.invokeTool({
                      action: 'publish_post',
                      operationId: 'req-a2-question',
                      body: 'Need confirmation before next steps? @你',
                    });
                    yield* Deferred.succeed(questionReady, undefined);
                    yield* Deferred.await(releaseTurn1);
                    return { kind: 'reply' as const, text: 'Turn 1 complete.' };
                  }
                  return { kind: 'reply' as const, text: `Done turn ${capturedWorkerPrompts.length}` };
                }),
              );

              yield* scheduler.start;
              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              const t1 = yield* collab.createThread({
                clientId: 'thr-a2-1',
                projectId: project.id,
                title: 'A2 Boundary',
                body: 'Initial task',
                mention: { kind: 'registered_agent', id: worker.id },
              });
              const ta = t1.threadAgents[0]!;
              yield* Deferred.await(questionReady);

              const duringT1 = yield* collab.getThread(t1.thread.id);
              const questionPost = duringT1.posts.find((p) => p.needsReply)!;

              // Queue Task A (answering question) + unmentioned note + Task B while Turn 1 holds the lock!
              const postTaskA = yield* collab.createPost(t1.thread.id, {
                clientId: 'post-task-a',
                body: 'Task A answer to question',
                replyToPostId: questionPost.id,
              });
              yield* collab.createPost(t1.thread.id, {
                clientId: 'post-note-between',
                body: 'Background context note between A and B',
              });
              const postTaskB = yield* collab.createPost(t1.thread.id, {
                clientId: 'post-task-b',
                body: 'Task B separate follow-up assignment',
                mention: { kind: 'thread_agent', id: ta.id },
              });

              // Release Turn 1 -> Work A runs (Turn 2), then Work B runs (Turn 3)!
              yield* Deferred.succeed(releaseTurn1, undefined);

              yield* waitForCondition(
                collab
                  .getThread(t1.thread.id)
                  .pipe(
                    Effect.map(
                      (d) =>
                        d.posts.find((p) => p.id === postTaskA.id)?.work?.state === 'completed' &&
                        d.posts.find((p) => p.id === postTaskB.id)?.work?.state === 'completed',
                    ),
                  ),
              );

              expect(capturedWorkerPrompts).toHaveLength(3);
              const turn2Prompt = capturedWorkerPrompts[1]!;
              const turn3Prompt = capturedWorkerPrompts[2]!;

              // Turn 2 (Work A): includes reply_to_post_id & background note, and MUST NOT prematurely consume Task B!
              expect(turn2Prompt).toContain(`reply_to_post_id="${questionPost.id}"`);
              expect(turn2Prompt).toContain('Task A answer to question');
              expect(turn2Prompt).toContain('Background context note between A and B');
              expect(turn2Prompt).not.toContain('Task B separate follow-up assignment');

              // Turn 3 (Work B): receives Task B as triggering post and does NOT duplicate the already-delivered background note!
              expect(turn3Prompt).toContain('Task B separate follow-up assignment');
              expect(turn3Prompt).not.toContain('Background context note between A and B');

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );

  it.live(
    'stops running worker_preparation on cancelWork (H6), converges defects via onExit (C6), and preserves case-variant directory ownership (H8)',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'h6-c6-h8');
          const projDir2 = join(baseDir, 'projects', 'h8-other');
          mkdirSync(projDir, { recursive: true });
          mkdirSync(projDir2, { recursive: true });

          const controller = new FakeDriverController();
          const prepRunning = Deferred.makeUnsafe<void>();
          const releasePrepStop = Deferred.makeUnsafe<void>();
          let verifyCallCount = 0;

          const env = makeDomainTestEnv({
            baseDir,
            controller,
            schedulerConfig: { pollIntervalMs: 15 },
            wrapWorkspaceManager: (wm) => ({
              ...wm,
              verifyAuthorizedDirectory: (requestedPath) =>
                Effect.gen(function* () {
                  const res = yield* wm.verifyAuthorizedDirectory(requestedPath);
                  // Simulate case-variant resolvedPath on rebind when platform is case-insensitive (win32/darwin).
                  verifyCallCount += 1;
                  if (
                    (process.platform === 'win32' || process.platform === 'darwin') &&
                    requestedPath === projDir &&
                    verifyCallCount === 2
                  ) {
                    const alt =
                      res.resolvedPath === res.resolvedPath.toUpperCase()
                        ? res.resolvedPath.toLowerCase()
                        : res.resolvedPath.toUpperCase();
                    return { ...res, resolvedPath: alt };
                  }
                  return res;
                }),
            }),
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;
              const db = yield* AmadeusDb;
              yield* scheduler.start;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
              const project = yield* collab.createProject({ name: 'H8Proj', path: projDir });

              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              // H8: Rebind project to the same directory (returning case-variant resolvedPath on win32/darwin).
              yield* collab.setProjectDirectory(project.id, projDir);
              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              // A second project MUST still be rejected with directory_already_owned!
              const project2 = yield* collab.createProject({ name: 'H8Project2', path: projDir });
              yield* waitForCondition(
                collab.getProjectDirectory(project2.id).pipe(Effect.map((d) => d.state === 'failed')),
              );
              const p2Dir = yield* collab.getProjectDirectory(project2.id);
              expect(p2Dir.failure?.code).toBe('directory_already_owned');

              // H6: cancelWork on queued Worker while linked worker_preparation Run is running stops the prep Run!
              controller.setDefaultHandler((ctx) =>
                Effect.gen(function* () {
                  if (
                    ctx.request.tools?.some((t) => t.name === 'prepare_worker_context') &&
                    ctx.request.prompt.includes('prepare_worker_context')
                  ) {
                    yield* ctx.emitSessionOpened();
                    yield* ctx.emitInputAccepted();
                    yield* Deferred.succeed(prepRunning, undefined);
                    yield* Deferred.await(ctx.stopSignal);
                    yield* Deferred.await(releasePrepStop);
                    return { status: 'stopped' as const, nativeSessionId: ctx.nativeSessionId, osPgid: null };
                  }
                  if (ctx.request.prompt.includes('TRIGGER_DEFECT')) {
                    return yield* Effect.die(new Error('deliberate driver defect for C6'));
                  }
                  return { kind: 'reply' as const, text: 'ok' };
                }),
              );

              const tCancel = yield* collab.createThread({
                clientId: 'thr-cancel-prep',
                projectId: project.id,
                title: 'Cancel during prep',
                body: 'Start worker',
                mention: { kind: 'registered_agent', id: worker.id },
              });
              const workerWork = tCancel.posts[0]!.work!;

              yield* Deferred.await(prepRunning);

              // Cancel the queued Worker Work while Christina's prep Run is still running!
              const cancelledView = yield* collab.cancelWork(tCancel.thread.id, workerWork.id);
              expect(cancelledView.state).toBe('cancelled');
              expect(cancelledView.cleanupPending).toBe(true);

              // Release prep run so it finishes stopping and releases its lock!
              yield* Deferred.succeed(releasePrepStop, undefined);
              yield* waitForCondition(
                collab
                  .getThread(tCancel.thread.id)
                  .pipe(Effect.map((d) => d.posts[0]?.work?.cleanupPending === undefined)),
              );
              const unreleasedPrep = yield* db.sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count FROM runs WHERE thread_id = ${tCancel.thread.id} AND released_at IS NULL
              `;
              expect(unreleasedPrep[0]?.count).toBe(0);

              // C6: Unexpected defect in driver/run MUST NOT leak unreleased runs or kill Scheduler!
              const tDefect = yield* collab.createThread({
                clientId: 'thr-defect-c6',
                projectId: project.id,
                title: 'Defect C6',
                body: '@Christina TRIGGER_DEFECT',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              });
              yield* waitForCondition(
                collab.getThread(tDefect.thread.id).pipe(Effect.map((d) => d.posts[0]?.work?.state === 'failed')),
              );
              const unreleasedDefect = yield* db.sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count FROM runs WHERE thread_id = ${tDefect.thread.id} AND released_at IS NULL
              `;
              expect(unreleasedDefect[0]?.count).toBe(0);

              // Scheduler MUST still be alive and able to execute subsequent works!
              const tAfterDefect = yield* collab.createThread({
                clientId: 'thr-after-defect',
                projectId: project.id,
                title: 'After Defect',
                body: '@Christina normal follow-up',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              });
              yield* waitForCondition(
                collab
                  .getThread(tAfterDefect.thread.id)
                  .pipe(Effect.map((d) => d.posts[0]?.work?.state === 'completed')),
              );

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );

  it.live(
    'preserves correcting state, rejected reply, and validation error across shutdown interruption and onExit (R2-H1 & R2-M2)',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'r2-h1');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          let pauseNextWorkerVerify = false;
          const workerVerifyPaused = Deferred.makeUnsafe<void>();
          const releaseWorkerVerify = Deferred.makeUnsafe<void>();
          const cleanupBlocked = Deferred.makeUnsafe<void>();

          const sharedDbLayer = makeInMemoryDbLayer();
          const makeStack = () => {
            const projectsRoot = join(baseDir, 'projects');
            const storageRoot = join(baseDir, 'storage');
            mkdirSync(projectsRoot, { recursive: true });
            mkdirSync(storageRoot, { recursive: true });

            const configLayer = Layer.mergeAll(
              Layer.succeed(SchedulerConfig, {
                ...DEFAULT_SCHEDULER_CONFIG,
                pollIntervalMs: 15,
                maxPublishRetries: 2,
              } satisfies SchedulerConfigOptions),
              Layer.succeed(RunMentionTargets, new RunMentionTargetsStore()),
            );
            const execBase = Layer.mergeAll(
              ProcessSupervisor.layer,
              ToolTokenRegistry.layer,
              DriverRegistry.makeLayer([makeFakeDriver(controller)]),
            );
            const baseWs = WorkspaceManager.makeLayer({
              authorizedRoots: [projectsRoot],
              workspaceStorageRoot: storageRoot,
            }).pipe(Layer.provide(execBase));
            const wsLayer = Layer.effect(
              WorkspaceManager,
              Effect.map(WorkspaceManager, (wm) =>
                WorkspaceManager.of({
                  ...wm,
                  verifyThreadWorkspace: (input) =>
                    Effect.gen(function* () {
                      if (pauseNextWorkerVerify) {
                        pauseNextWorkerVerify = false;
                        yield* Deferred.succeed(workerVerifyPaused, undefined);
                        yield* Deferred.await(releaseWorkerVerify);
                      }
                      return yield* wm.verifyThreadWorkspace(input);
                    }),
                }),
              ),
            ).pipe(Layer.provide(baseWs));
            const execLayer = Executor.makeLayer({
              maxConcurrent: 4,
              toolBaseUrl: 'http://127.0.0.1:4100',
            }).pipe(Layer.provideMerge(Layer.mergeAll(execBase, wsLayer)));
            const deps = Layer.mergeAll(sharedDbLayer, configLayer, execLayer);
            const schedLayer = Scheduler.layer.pipe(Layer.provideMerge(deps));
            const wakeLayer = SchedulerWakeupLive.pipe(Layer.provideMerge(schedLayer));
            return CollaborationService.layer.pipe(Layer.provideMerge(wakeLayer));
          };

          // Use a single shared in-memory DB across two Scheduler lifecycles (simulating daemon shutdown + restart)!
          yield* Effect.scoped(
            Effect.gen(function* () {
              const db = yield* AmadeusDb;
              let threadId = '';
              let workId = '';

              // Lifecycle 1: Run 1 fails validation -> enters correcting -> Run 2 claims & is interrupted by shutdown!
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const collab = yield* CollaborationService;
                  const scheduler = yield* Scheduler;
                  yield* scheduler.start;

                  yield* collab.setRouterAgent({ driverId: 'fake' });
                  const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
                  const project = yield* collab.createProject({ name: 'R2H1Proj', path: projDir });

                  yield* waitForCondition(
                    collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
                  );

                  // Christina prep
                  controller.enqueue(() => Effect.succeed({ kind: 'reply' as const, text: 'prep ok' }));

                  // Run 1: produces invalid multi-mention reply -> enters correcting!
                  controller.enqueue((ctx) =>
                    Effect.gen(function* () {
                      yield* ctx.emitSessionOpened();
                      yield* ctx.emitInputAccepted();
                      // Arm pause so Run 2 (the correction run) pauses inside verifyThreadWorkspace before opening session!
                      pauseNextWorkerVerify = true;
                      return {
                        kind: 'reply' as const,
                        text: 'Draft reply with @你 and @Christina invalid double mention',
                      };
                    }),
                  );

                  const created = yield* collab.createThread({
                    clientId: 'thr-r2-h1-restart',
                    projectId: project.id,
                    title: 'Preserve correcting across shutdown',
                    body: 'Please implement feature',
                    mention: { kind: 'registered_agent', id: worker.id },
                  });
                  threadId = created.thread.id;
                  workId = created.posts[0]!.work!.id;

                  // Wait until Run 2 has claimed the correcting work and paused in verifyThreadWorkspace!
                  yield* Deferred.await(workerVerifyPaused);

                  // Trigger graceful shutdown while Run 2 is paused before session open; unblock verify once stopRun fires.
                  const shutdownFiber = yield* Effect.forkScoped(scheduler.shutdown({ timeoutMs: 1_000 }));
                  yield* Effect.sleep('40 millis');
                  yield* Deferred.succeed(releaseWorkerVerify, undefined);
                  yield* Fiber.await(shutdownFiber);

                  // Verify Run 2 settled as interrupted while Work preserved state='correcting' AND diagnostic!
                  const afterShutdown = yield* collab.getThread(threadId);
                  const wView = afterShutdown.posts[0]?.work;
                  expect(wView?.state).toBe('correcting');
                  expect(wView?.diagnostic?.phase).toBe('publish');
                  expect(wView?.diagnostic?.message).toContain('Multiple @mentions');

                  const runsAfterShutdown = yield* db.sql<{
                    readonly status: string;
                    readonly failure_code: string | null;
                    readonly terminal_output: string | null;
                  }>`
                    SELECT status, failure_code, terminal_output
                    FROM runs
                    WHERE work_id = ${workId}
                    ORDER BY created_at ASC, rowid ASC
                  `;
                  expect(runsAfterShutdown).toHaveLength(2);
                  expect(runsAfterShutdown[0]?.failure_code).toBe('publish_validation_failed');
                  expect(runsAfterShutdown[1]?.status).toBe('interrupted');
                  expect(runsAfterShutdown[1]?.terminal_output).toBeNull();
                }).pipe(Effect.provide(makeStack())),
              );

              // Lifecycle 2 (after restart): Run 3 claims the correcting work and MUST still see Run 1's rejected reply & error!
              let run3Prompt = '';
              controller.enqueue((ctx) =>
                Effect.sync(() => {
                  run3Prompt = ctx.request.prompt;
                  return { kind: 'reply' as const, text: 'Clean corrected reply @你' };
                }),
              );

              yield* Effect.scoped(
                Effect.gen(function* () {
                  const collab = yield* CollaborationService;
                  const scheduler = yield* Scheduler;
                  yield* scheduler.start;

                  yield* waitForCondition(
                    collab
                      .getThread(threadId)
                      .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Clean corrected reply @你'))),
                  );

                  expect(run3Prompt).toContain('Draft reply with @你 and @Christina invalid double mention');
                  expect(run3Prompt).toContain('Multiple @mentions');

                  // Also verify onExit does NOT overwrite publish_validation_failed when interrupted during post-output cleanup!
                  controller.enqueue(() => Effect.succeed({ kind: 'reply' as const, text: 'prep 2' }));
                  controller.enqueue((ctx) =>
                    Effect.gen(function* () {
                      yield* ctx.emitSessionOpened();
                      yield* ctx.emitInputAccepted();
                      yield* ctx.emitTerminalOutput('Bad @unknown_target_xyz mention');
                      yield* Deferred.succeed(cleanupBlocked, undefined);
                      // Hang forever ignoring stopSignal so shutdown({ timeoutMs: 220 }) interrupts the fiber -> triggers onExit!
                      return yield* Effect.never;
                    }),
                  );

                  const projects = (yield* collab.getState()).projects;
                  const workers = (yield* collab.getState()).agents;
                  const tOnExit = yield* collab.createThread({
                    clientId: 'thr-r2-h1-onexit',
                    projectId: projects[0]!.id,
                    title: 'onExit preserves publish_validation_failed',
                    body: 'Run task',
                    mention: { kind: 'registered_agent', id: workers[0]!.id },
                  });
                  const onExitWorkId = tOnExit.posts[0]!.work!.id;

                  yield* Deferred.await(cleanupBlocked);
                  yield* scheduler.shutdown({ timeoutMs: 220 });

                  const onExitDetail = yield* collab.getThread(tOnExit.thread.id);
                  expect(onExitDetail.posts[0]?.work?.state).toBe('correcting');
                  expect(onExitDetail.posts[0]?.work?.diagnostic?.phase).toBe('publish');
                  expect(onExitDetail.posts[0]?.work?.diagnostic?.message).toContain('@unknown_target_xyz');

                  const onExitRuns = yield* db.sql<{
                    readonly status: string;
                    readonly failure_code: string | null;
                  }>`
                    SELECT status, failure_code FROM runs WHERE work_id = ${onExitWorkId}
                  `;
                  expect(onExitRuns).toHaveLength(1);
                  expect(onExitRuns[0]?.status).toBe('failed');
                  expect(onExitRuns[0]?.failure_code).toBe('publish_validation_failed');
                }).pipe(Effect.provide(makeStack())),
              );
            }).pipe(Effect.provide(sharedDbLayer)),
          );
        }),
      ),
  );

  it.live(
    'retains runs.released_at = NULL when process tree is unconfirmed on shutdown (reaped by runStartupRecovery), and releases asynchronously on runtime defect without blocking global maxConcurrent (R2-C2a & R2-M3b)',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir1 = join(baseDir, 'projects', 'p-lock-1');
          const projDir2 = join(baseDir, 'projects', 'p-lock-2');
          mkdirSync(projDir1, { recursive: true });
          mkdirSync(projDir2, { recursive: true });

          const controller = new FakeDriverController();
          const unconfirmedRunIds = new Set<string>();
          const clearWaiters = new Map<string, Deferred.Deferred<void>>();

          const sharedDbLayer = makeInMemoryDbLayer();
          const makeEnvLayer = () => {
            const projectsRoot = join(baseDir, 'projects');
            const storageRoot = join(baseDir, 'storage');
            mkdirSync(projectsRoot, { recursive: true });
            mkdirSync(storageRoot, { recursive: true });

            const configLayer = Layer.mergeAll(
              Layer.succeed(SchedulerConfig, {
                ...DEFAULT_SCHEDULER_CONFIG,
                pollIntervalMs: 15,
              } satisfies SchedulerConfigOptions),
              Layer.succeed(RunMentionTargets, new RunMentionTargetsStore()),
            );
            const execBase = Layer.mergeAll(
              ProcessSupervisor.layer,
              ToolTokenRegistry.layer,
              DriverRegistry.makeLayer([makeFakeDriver(controller)]),
            );
            const wsLayer = WorkspaceManager.makeLayer({
              authorizedRoots: [projectsRoot],
              workspaceStorageRoot: storageRoot,
            }).pipe(Layer.provide(execBase));
            const rawExecLayer = Executor.makeLayer({
              maxConcurrent: 1,
              toolBaseUrl: 'http://127.0.0.1:4100',
            }).pipe(Layer.provideMerge(Layer.mergeAll(execBase, wsLayer)));
            const wrappedExecLayer = Layer.effect(
              Executor,
              Effect.map(Executor, (exec) =>
                Executor.of({
                  ...exec,
                  hasUnconfirmedProcessTree: (runId) => Effect.sync(() => unconfirmedRunIds.has(runId)),
                  waitForProcessTreeCleared: (runId) =>
                    Effect.gen(function* () {
                      const waiter = clearWaiters.get(runId);
                      if (waiter !== undefined) {
                        yield* Deferred.await(waiter);
                      }
                      unconfirmedRunIds.delete(runId);
                    }),
                }),
              ),
            ).pipe(Layer.provide(rawExecLayer));

            const deps = Layer.mergeAll(sharedDbLayer, configLayer, execBase, wsLayer, wrappedExecLayer);
            const schedLayer = Scheduler.layer.pipe(Layer.provideMerge(deps));
            const wakeLayer = SchedulerWakeupLive.pipe(Layer.provideMerge(schedLayer));
            return CollaborationService.layer.pipe(Layer.provideMerge(wakeLayer));
          };

          yield* Effect.scoped(
            Effect.gen(function* () {
              const db = yield* AmadeusDb;
              let shutdownRunId = '';

              yield* Effect.scoped(
                Effect.gen(function* () {
                  const collab = yield* CollaborationService;
                  const scheduler = yield* Scheduler;
                  yield* scheduler.start;

                  yield* collab.setRouterAgent({ driverId: 'fake' });
                  const worker = yield* collab.createAgent({ name: 'coder', driverId: 'fake' });
                  const p1 = yield* collab.createProject({ name: 'LockProj1', path: projDir1 });
                  const p2 = yield* collab.createProject({ name: 'LockProj2', path: projDir2 });

                  yield* waitForCondition(
                    Effect.all([collab.getProjectDirectory(p1.id), collab.getProjectDirectory(p2.id)]).pipe(
                      Effect.map(([d1, d2]) => d1.state === 'ready' && d2.state === 'ready'),
                    ),
                  );

                  // --- Part 1: Runtime defect with unconfirmed D-state process tree & maxConcurrent = 1 ---
                  const dStateWaiter = Deferred.makeUnsafe<void>();
                  let defectRunId = '';
                  controller.setDefaultHandler((ctx) =>
                    Effect.gen(function* () {
                      if (ctx.request.tools?.some((t) => t.name === 'list_threads')) {
                        return { kind: 'reply' as const, text: 'prep ok' };
                      }
                      if (ctx.request.prompt.includes('DEFECT_D_STATE')) {
                        defectRunId = ctx.request.runId;
                        unconfirmedRunIds.add(defectRunId);
                        clearWaiters.set(defectRunId, dStateWaiter);
                        yield* ctx.emitSessionOpened();
                        yield* ctx.emitInputAccepted();
                        return yield* Effect.die(new Error('unexpected crash with D-state child'));
                      }
                      if (ctx.request.prompt.includes('HEALTHY_PROJECT_2')) {
                        return { kind: 'reply' as const, text: 'Healthy project 2 finished despite D-state!' };
                      }
                      if (ctx.request.prompt.includes('FOLLOWUP_AFTER_D_CLEARED')) {
                        return { kind: 'reply' as const, text: 'Follow-up ran after D-state cleared!' };
                      }
                      if (ctx.request.prompt.includes('SHUTDOWN_LINGERING_PGID')) {
                        shutdownRunId = ctx.request.runId;
                        unconfirmedRunIds.add(shutdownRunId);
                        if (ctx.callbacks.onProcessSpawned !== undefined) {
                          yield* ctx.callbacks.onProcessSpawned({
                            osPgid: 8801,
                            osProcessIdentity: { pgid: 8801, bootId: 'boot-r2-c2', startTime: '55001' },
                          });
                        }
                        yield* ctx.emitSessionOpened();
                        yield* ctx.emitInputAccepted();
                        // Hang ignoring stop so shutdown times out with unconfirmed process tree!
                        return yield* Effect.never;
                      }
                      return { kind: 'reply' as const, text: 'ok' };
                    }),
                  );

                  const tDefect = yield* collab.createThread({
                    clientId: 'thr-dstate-1',
                    projectId: p1.id,
                    title: 'D-state defect',
                    body: 'DEFECT_D_STATE',
                    mention: { kind: 'registered_agent', id: worker.id },
                  });
                  const taDefect = tDefect.threadAgents[0]!;

                  // Wait for tDefect work to transition to 'failed' while released_at stays NULL!
                  yield* waitForCondition(
                    collab.getThread(tDefect.thread.id).pipe(Effect.map((d) => d.posts[0]?.work?.state === 'failed')),
                  );
                  const defectRunBeforeClear = yield* db.sql<{
                    readonly status: string;
                    readonly released_at: string | null;
                  }>`
                    SELECT status, released_at FROM runs WHERE id = ${defectRunId}
                  `;
                  expect(defectRunBeforeClear[0]?.status).toBe('failed');
                  expect(defectRunBeforeClear[0]?.released_at).toBeNull();

                  // Queue a follow-up on the SAME thread (must stay blocked while released_at IS NULL!)
                  // AND a work on Healthy Project 2 (MUST NOT be blocked by maxConcurrent = 1!).
                  yield* collab.createPost(tDefect.thread.id, {
                    clientId: 'post-blocked-same-thread',
                    body: 'FOLLOWUP_AFTER_D_CLEARED',
                    mention: { kind: 'thread_agent', id: taDefect.id },
                  });
                  const tHealthy2 = yield* collab.createThread({
                    clientId: 'thr-healthy-p2',
                    projectId: p2.id,
                    title: 'Healthy P2',
                    body: 'HEALTHY_PROJECT_2',
                    mention: { kind: 'registered_agent', id: worker.id },
                  });

                  yield* waitForCondition(
                    collab
                      .getThread(tHealthy2.thread.id)
                      .pipe(
                        Effect.map((d) =>
                          d.posts.some((p) => p.body === 'Healthy project 2 finished despite D-state!'),
                        ),
                      ),
                  );
                  // Same-thread follow-up is STILL queued while D-state child holds workspace/thread lock!
                  const sameThreadWhileDState = yield* collab.getThread(tDefect.thread.id);
                  expect(
                    sameThreadWhileDState.posts.find((p) => p.body === 'FOLLOWUP_AFTER_D_CLEARED')?.work?.state,
                  ).toBe('queued');

                  // Now clear the D-state process tree -> background fiber sets released_at & wakes Scheduler!
                  yield* Deferred.succeed(dStateWaiter, undefined);
                  yield* waitForCondition(
                    collab
                      .getThread(tDefect.thread.id)
                      .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Follow-up ran after D-state cleared!'))),
                  );

                  // --- Part 2: Shutdown timeout with unconfirmed process tree retains released_at = NULL ---
                  const tShutdown = yield* collab.createThread({
                    clientId: 'thr-shutdown-pgid',
                    projectId: p2.id,
                    title: 'Shutdown lingering PGID',
                    body: 'SHUTDOWN_LINGERING_PGID',
                    mention: { kind: 'registered_agent', id: worker.id },
                  });
                  yield* waitForCondition(Effect.sync(() => shutdownRunId.length > 0));
                  yield* waitForCondition(
                    db.sql<{ readonly os_pgid: number | null }>`
                      SELECT os_pgid FROM runs WHERE id = ${shutdownRunId}
                    `.pipe(
                      Effect.catchTag('SqlError', (e) => Effect.die(e)),
                      Effect.map((rows) => rows[0]?.os_pgid === 8801),
                    ),
                  );

                  yield* scheduler.shutdown({ timeoutMs: 220 });

                  const runAfterShutdown = yield* db.sql<{
                    readonly status: string;
                    readonly released_at: string | null;
                    readonly os_pgid: number | null;
                  }>`
                    SELECT status, released_at, os_pgid FROM runs WHERE id = ${shutdownRunId}
                  `;
                  expect(runAfterShutdown[0]?.status).toBe('interrupted');
                  // CRITICAL R2-C2a: released_at MUST remain NULL because process tree was not confirmed cleared!
                  expect(runAfterShutdown[0]?.released_at).toBeNull();
                  expect(runAfterShutdown[0]?.os_pgid).toBe(8801);
                  expect((yield* collab.getThread(tShutdown.thread.id)).posts[0]?.work?.state).toBe('interrupted');
                }).pipe(Effect.provide(makeEnvLayer())),
              );

              // Now simulate next daemon startup: runStartupRecovery MUST find the retained row, reap -8801, and set released_at!
              const livePgidSet = new Set<number>([8801]);
              const reapedPgids: Array<number> = [];
              const mockUnixInspector: UnixProcessInspector = {
                isWin32: () => false,
                selfPid: () => 9999,
                parentPid: () => 9998,
                getSelfProcessGroupId: () => 9999,
                getBootId: () => 'boot-r2-c2',
                getProcessStartTime: (pid) => (pid === 8801 ? '55001' : null),
                isProcessGroupEmpty: (pgid) => !livePgidSet.has(pgid),
                sendProcessGroupSignal: (pgid) => {
                  reapedPgids.push(pgid);
                  livePgidSet.delete(pgid);
                },
              };

              const recoveryLayer = Layer.mergeAll(
                sharedDbLayer,
                ProcessSupervisor.makeLayer(mockUnixInspector),
                DriverRegistry.makeLayer([makeFakeDriver(controller)]),
              );
              const report = yield* runStartupRecovery.pipe(Effect.provide(recoveryLayer));
              expect(report.reapedProcessGroups).toBe(1);
              expect(reapedPgids).toEqual([8801]);

              const runAfterRecovery = yield* db.sql<{ readonly released_at: string | null }>`
                SELECT released_at FROM runs WHERE id = ${shutdownRunId}
              `;
              expect(runAfterRecovery[0]?.released_at).not.toBeNull();
            }).pipe(Effect.provide(sharedDbLayer)),
          );
        }),
      ),
  );

  it.live(
    'passes unified tool guidance and role systemInstructions to Worker prompts and prevents omitted >4 MiB old posts from re-injecting on later turns',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const projDir = join(baseDir, 'projects', 'r2-prompts-sched');
          mkdirSync(projDir, { recursive: true });

          const controller = new FakeDriverController();
          const fakeBase = makeFakeDriver(controller);
          const codexEntry = { ...fakeBase.catalog(), id: 'codex', defaultName: 'codex' };
          const codexLikeDriver: Driver = {
            ...fakeBase,
            id: 'codex',
            defaultName: 'codex',
            probe: Effect.succeed({ available: true, catalog: codexEntry }),
            catalog: () => codexEntry,
            validateConfig: () => Effect.void,
            executeTurn: (req, cb, stop) =>
              fakeBase.executeTurn({ ...req, executionConfig: { ...req.executionConfig, driverId: 'fake' } }, cb, stop),
          };
          const dshEntry = { ...fakeBase.catalog(), id: 'dsh', defaultName: 'dsh' };
          const dshLikeDriver: Driver = {
            ...fakeBase,
            id: 'dsh',
            defaultName: 'dsh',
            probe: Effect.succeed({ available: true, catalog: dshEntry }),
            catalog: () => dshEntry,
            validateConfig: () => Effect.void,
            executeTurn: (req, cb, stop) =>
              fakeBase.executeTurn({ ...req, executionConfig: { ...req.executionConfig, driverId: 'fake' } }, cb, stop),
          };

          const env = makeDomainTestEnv({
            baseDir,
            controller,
            driversOverride: [fakeBase, codexLikeDriver, dshLikeDriver],
            schedulerConfig: { pollIntervalMs: 15 },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const collab = yield* CollaborationService;
              const scheduler = yield* Scheduler;
              const db = yield* AmadeusDb;
              yield* scheduler.start;

              yield* collab.setRouterAgent({ driverId: 'fake' });
              const codexWorker = yield* collab.createAgent({ name: 'codex-bot', driverId: 'codex' });
              const dshWorker = yield* collab.createAgent({ name: 'dsh-bot', driverId: 'dsh' });
              const project = yield* collab.createProject({ name: 'PromptModeProj', path: projDir });

              yield* waitForCondition(
                collab.getProjectDirectory(project.id).pipe(Effect.map((d) => d.state === 'ready')),
              );

              const capturedBySession = new Map<string, Array<string>>();
              controller.setDefaultHandler((ctx) =>
                Effect.gen(function* () {
                  if (ctx.request.tools?.some((t) => t.name === 'list_threads')) {
                    return { kind: 'reply' as const, text: 'prep ok' };
                  }
                  const list = capturedBySession.get(ctx.request.logicalSessionId) ?? [];
                  list.push(ctx.request.prompt);
                  capturedBySession.set(ctx.request.logicalSessionId, list);
                  return { kind: 'reply' as const, text: `Turn ${list.length} done` };
                }),
              );

              // 1. Verify both codex and dsh receive identical structured tool guidance!
              const tCodex = yield* collab.createThread({
                clientId: 'thr-mode-codex',
                projectId: project.id,
                title: 'Codex Structured Tools',
                body: 'Work with structured tools',
                mention: { kind: 'registered_agent', id: codexWorker.id },
              });
              const codexTa = tCodex.threadAgents[0]!;

              const tDsh = yield* collab.createThread({
                clientId: 'thr-mode-dsh',
                projectId: project.id,
                title: 'DSH Structured Tools',
                body: 'Work with structured tools',
                mention: { kind: 'registered_agent', id: dshWorker.id },
              });
              const dshTa = tDsh.threadAgents[0]!;

              yield* waitForCondition(
                Effect.all([collab.getThread(tCodex.thread.id), collab.getThread(tDsh.thread.id)]).pipe(
                  Effect.map(
                    ([c, d]) =>
                      c.posts.some((p) => p.body === 'Turn 1 done') && d.posts.some((p) => p.body === 'Turn 1 done'),
                  ),
                ),
              );

              const codexTurn1 = capturedBySession.get(codexTa.sessionId)?.[0] ?? '';
              expect(codexTurn1).toContain('read_thread');
              expect(codexTurn1).toContain('publish_post');
              expect(codexTurn1).not.toContain('amadeus post');
              expect(codexTurn1).not.toContain('amadeus read-thread');

              const dshTurn1 = capturedBySession.get(dshTa.sessionId)?.[0] ?? '';
              expect(dshTurn1).toContain('read_thread');
              expect(dshTurn1).toContain('publish_post');
              expect(dshTurn1).not.toContain('amadeus post');
              expect(dshTurn1).not.toContain('amadeus read-thread');

              // 2. R2-M1b: Insert 9 large undelivered posts (~4.5 MiB total > 4 MiB budget) on tCodex before Turn 2!
              const chunk500k = 'Z'.repeat(500 * 1024);
              const firstOmittedMarker = `OLD_OMITTED_POST_MARKER_${chunk500k}`;
              yield* collab.createPost(tCodex.thread.id, {
                clientId: 'big-undeliv-0',
                body: firstOmittedMarker.slice(0, 500 * 1024),
              });
              for (let i = 1; i < 9; i += 1) {
                yield* collab.createPost(tCodex.thread.id, {
                  clientId: `big-undeliv-${i}`,
                  body: `RECENT_BIG_${i}_${chunk500k}`.slice(0, 500 * 1024),
                });
              }

              // Turn 2: exceeds 4 MiB, so earliest undelivered post(s) are omitted and noted by sequence!
              yield* collab.createPost(tCodex.thread.id, {
                clientId: 'codex-turn-2',
                body: 'Proceed with Turn 2',
                mention: { kind: 'thread_agent', id: codexTa.id },
              });
              yield* waitForCondition(
                collab
                  .getThread(tCodex.thread.id)
                  .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Turn 2 done'))),
              );

              const codexTurn2 = capturedBySession.get(codexTa.sessionId)?.[1] ?? '';
              expect(codexTurn2).toContain('omitted to stay within the 4 MiB prompt budget');
              expect(codexTurn2).not.toContain('OLD_OMITTED_POST_MARKER_');

              // Turn 3: short follow-up MUST NOT retroactively re-inject OLD_OMITTED_POST_MARKER_ out of order!
              yield* collab.createPost(tCodex.thread.id, {
                clientId: 'codex-turn-3',
                body: 'Quick Turn 3 check',
                mention: { kind: 'thread_agent', id: codexTa.id },
              });
              yield* waitForCondition(
                collab
                  .getThread(tCodex.thread.id)
                  .pipe(Effect.map((d) => d.posts.some((p) => p.body === 'Turn 3 done'))),
              );

              const codexTurn3 = capturedBySession.get(codexTa.sessionId)?.[2] ?? '';
              expect(codexTurn3).toContain('Quick Turn 3 check');
              expect(codexTurn3).not.toContain('OLD_OMITTED_POST_MARKER_');
              expect(codexTurn3).not.toContain('RECENT_BIG_1_');

              // Verify all prior posts were accounted in session_delivered_posts!
              const unaccountedRows = yield* db.sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM posts p
                WHERE p.thread_id = ${tCodex.thread.id}
                  AND p.current_body LIKE 'OLD_OMITTED_POST_MARKER_%'
                  AND NOT EXISTS (
                    SELECT 1 FROM session_delivered_posts sdp
                    WHERE sdp.session_id = ${codexTa.sessionId} AND sdp.post_id = p.id
                  )
              `;
              expect(unaccountedRows[0]?.count).toBe(0);

              yield* scheduler.drain;
            }).pipe(Effect.provide(env.layer)),
          );
        }),
      ),
  );
});
