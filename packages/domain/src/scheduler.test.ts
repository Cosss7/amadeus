import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FakeDriverController } from '@amadeus/drivers';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect } from 'effect';
import { CollaborationService } from './collaboration.ts';
import { AmadeusDb } from './db/transactor.ts';
import { ROUTER_AGENT_ID } from './ids.ts';
import { Scheduler } from './scheduler.ts';
import { makeDomainTestEnv, waitForCondition, withTempDir } from './test-helpers.ts';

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
                  expect(ctx.request.role).toBe('router');
                  expect(ctx.request.prompt).toContain('prepare_worker_context');
                  return {
                    kind: 'reply' as const,
                    routerToolCalls: [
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
                  expect(ctx.request.role).toBe('worker');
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
                  expect(ctx.request.role).toBe('worker');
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
                  routerToolCalls: [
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
                  if (ctx.request.role === 'router' && ctx.request.prompt.includes('prepare_worker_context')) {
                    yield* ctx.emitSessionOpened();
                    yield* ctx.emitInputAccepted();
                    yield* ctx.invokeRouterTool(
                      { action: 'prepare_worker_context', operationId: `prep-${ctx.request.runId}` },
                      `prep-${ctx.request.runId}`,
                    );
                    // Silent completion with empty text MUST succeed!
                    return { kind: 'reply' as const, text: '' };
                  }
                  if (ctx.request.role === 'router') {
                    yield* ctx.emitSessionOpened();
                    yield* ctx.emitInputAccepted();
                    yield* ctx.invokeRouterTool(
                      {
                        action: 'close_thread',
                        operationId: `close-${ctx.request.runId}`,
                        threadId: closeThreadId,
                        finalBody: 'Closed cleanly without extra text.',
                      },
                      `close-${ctx.request.runId}`,
                    );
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
                  if (ctx.request.role === 'router') {
                    return { kind: 'reply' as const, text: 'prep done' };
                  }
                  capturedWorkerPrompts.push(ctx.request.prompt);
                  yield* ctx.emitSessionOpened();
                  yield* ctx.emitInputAccepted();
                  if (capturedWorkerPrompts.length === 1) {
                    // Publish an intermediate pending question while Turn 1 still holds the Thread lock!
                    yield* ctx.request.workerToolInvoker!({
                      action: 'post',
                      requestId: 'req-a2-question',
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
                  if (ctx.request.role === 'router' && ctx.request.prompt.includes('prepare_worker_context')) {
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
});
