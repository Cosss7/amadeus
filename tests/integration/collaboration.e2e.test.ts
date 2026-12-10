import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect } from 'effect';
import type { PostView, ReadThreadResponse } from '../../packages/contract/src/index.ts';
import { ROUTER_AGENT_ID } from '../../packages/domain/src/index.ts';
import { FakeDriverController } from '../../packages/drivers/src/index.ts';
import {
  createGitRepo,
  openSseStream,
  runApi,
  startTestDaemon,
  waitFor,
  withTempDir,
  type SseClientHandle,
} from './helpers.ts';

async function writeServerConfig(
  configPath: string,
  options: { readonly dir: string; readonly repoDir: string; readonly maxConcurrent?: number | undefined },
): Promise<void> {
  await writeFile(
    configPath,
    [
      'addr: 127.0.0.1:0',
      `database: ${JSON.stringify(join(options.dir, 'collab.db'))}`,
      'execution:',
      `  maxConcurrent: ${options.maxConcurrent ?? 4}`,
      '  roots:',
      `    - ${JSON.stringify(options.repoDir)}`,
      `  workspaceRoot: ${JSON.stringify(join(options.dir, 'workspaces'))}`,
    ].join('\n'),
    'utf8',
  );
}

describe('E2E Collaboration (HTTP API, SSE, Git worktree, unified collaboration tools, cancel/stop)', () => {
  it(
    'runs full collaboration flow: router gate, Christina prep, git_worktree, pending question priority, reply resume, unified HTTP tools, edit_post revisions, close/reopen, and SSE events',
    { timeout: 45_000 },
    async () => {
      await withTempDir('amadeus-e2e-collab-', async (dir) => {
        const repoDir = await createGitRepo(join(dir, 'repo'));
        const configPath = join(dir, 'config.yaml');
        await writeServerConfig(configPath, { dir, repoDir });

        const fakeController = new FakeDriverController();
        const daemon = await startTestDaemon({ configFile: configPath, cwd: dir, fakeController });
        let sse: SseClientHandle | undefined;

        try {
          sse = await openSseStream(daemon.handle.baseUrl);
          const { client } = daemon;

          // 1. Router prerequisite gate: 403 RouterAgentRequiredError before Christina is configured.
          const preRouterExit = await Effect.runPromise(
            client.directory
              .createProject({
                payload: { name: 'BlockedProj', path: repoDir },
              })
              .pipe(Effect.result),
          );
          expect(preRouterExit._tag).toBe('Failure');
          if (preRouterExit._tag === 'Failure') {
            expect(preRouterExit.failure).toMatchObject({
              _tag: 'RouterAgentRequiredError',
              code: 'router_agent_required',
            });
          }

          // 2. Configure Christina & register Worker -> verify SSE emits directory invalidation.
          const routerView = await runApi(client.directory.setRouterAgent({ payload: { driverId: 'fake' } }));
          expect(routerView.id).toBe(ROUTER_AGENT_ID);
          expect(routerView.config?.driverId).toBe('fake');

          await sse.waitForEvent((ev) => ev.directory === true, 5_000, 'directory SSE after setRouterAgent');

          const worker = await runApi(
            client.directory.createAgent({
              payload: { name: 'Builder', driverId: 'fake' },
            }),
          );
          expect(worker.driverId).toBe('fake');

          // 3. Create Git project and wait for directory verification to reach 'ready'.
          const project = await runApi(
            client.directory.createProject({
              payload: { name: 'CollabRepo', path: repoDir },
            }),
          );

          const readyDir = await waitFor(
            async () => {
              const status = await runApi(client.directory.getProjectDirectory({ params: { id: project.id } }));
              if (status.state === 'failed') {
                throw new Error(`Project directory failed: ${status.failure?.message ?? 'unknown'}`);
              }
              return status.state === 'ready' ? status : undefined;
            },
            { label: 'project directory ready' },
          );
          expect(readyDir.resolvedPath).toBeTruthy();

          // Script Christina context preparation + Worker turns + Christina edit/close turn.
          let prepInvoked = false;
          let workerTurn1Prompt = '';
          let workerTurn1Cwd = '';
          let workerTurn1NativeSessionId = '';
          let workerTurn2NativeSessionId = '';
          let toolFirstPostId = '';
          let toolReplayPostId = '';
          let toolConflictStatus = 0;
          let toolReadFullCount = 0;
          let toolReadAfterSeqPosts: ReadonlyArray<{ readonly sequence: number; readonly body: string }> = [];
          let targetThreadId = '';
          let targetPostIdToEdit = '';

          fakeController.setDefaultHandler((ctx) =>
            Effect.gen(function* () {
              const isRouter = ctx.request.tools?.some((t) => t.name === 'list_threads') ?? false;
              // Christina worker_preparation turn
              if (isRouter && ctx.request.prompt.includes('prepare_worker_context')) {
                prepInvoked = true;
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                yield* ctx.invokeTool({
                  action: 'prepare_worker_context',
                  operationId: `prep-${ctx.request.runId}`,
                  note: 'Prepared note: verify isolated git worktree.',
                });
                return { kind: 'reply' as const, text: 'Preparation complete' };
              }

              // Christina direct mention turn: edit_post + close_thread(finalBody)
              if (isRouter) {
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                const threadId = targetThreadId;
                yield* ctx.invokeTool({
                  action: 'edit_post',
                  operationId: 'christina-edit-1',
                  threadId,
                  postId: targetPostIdToEdit,
                  body: 'Refined task specification edited by Christina',
                });
                yield* ctx.invokeTool({
                  action: 'close_thread',
                  operationId: 'christina-close-1',
                  threadId,
                  finalBody: 'Final summary published atomically with thread closure.',
                });
                return { kind: 'reply' as const, text: 'Ignored because close_thread already published finalBody' };
              }

              // Worker Turn 1: ask @你 so thread becomes a pending question!
              if (ctx.history.length === 0) {
                workerTurn1Prompt = ctx.request.prompt;
                workerTurn1Cwd = ctx.request.cwd;
                workerTurn1NativeSessionId = ctx.nativeSessionId;
                return {
                  kind: 'reply' as const,
                  text: 'Worktree checked. Should I proceed with deployment? @你',
                };
              }

              // Worker Turn 2 (resumed after user replyToPostId): invoke unified POST /internal/tools/invoke over loopback HTTP!
              workerTurn2NativeSessionId = ctx.nativeSessionId;
              yield* ctx.emitSessionOpened();
              yield* ctx.emitInputAccepted();

              if (ctx.request.env?.['AMADEUS_TOOL_TOKEN'] !== undefined) {
                throw new Error('AMADEUS_TOOL_TOKEN must not be exposed as a plaintext environment variable');
              }

              const endpoint = ctx.request.toolEndpoint!;
              const token = ctx.request.toolCredential!;
              const callHttpTool = (payload: Record<string, unknown>) =>
                Effect.promise(async () => {
                  const res = await fetch(endpoint, {
                    method: 'POST',
                    headers: {
                      authorization: `Bearer ${token}`,
                      'content-type': 'application/json',
                    },
                    body: JSON.stringify(payload),
                  });
                  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
                });

              // 1) Publish progress post via unified /internal/tools/invoke!
              const postRes1 = yield* callHttpTool({
                action: 'publish_post',
                operationId: 'worker-op-1',
                body: 'Progress note published via unified tool',
              });
              if (postRes1.status !== 200) {
                throw new Error(`publish_post failed: ${JSON.stringify(postRes1)}`);
              }
              toolFirstPostId = (postRes1.json['post'] as PostView).id;

              // 2) Exact idempotent replay with same operationId -> returns identical post ID!
              const postResReplay = yield* callHttpTool({
                action: 'publish_post',
                operationId: 'worker-op-1',
                body: 'Progress note published via unified tool',
              });
              if (postResReplay.status !== 200) {
                throw new Error(`publish_post replay failed: ${JSON.stringify(postResReplay)}`);
              }
              toolReplayPostId = (postResReplay.json['post'] as PostView).id;

              // 3) Conflicting payload with same operationId -> must fail (409)
              const postResConflict = yield* callHttpTool({
                action: 'publish_post',
                operationId: 'worker-op-1',
                body: 'Mutated conflicting body',
              });
              toolConflictStatus = postResConflict.status;

              // 4) Read full thread via unified read_thread (defaulting to current Thread)!
              const readFullRes = yield* callHttpTool({ action: 'read_thread' });
              if (readFullRes.status !== 200) {
                throw new Error(`read_thread failed: ${JSON.stringify(readFullRes)}`);
              }
              const fullSnapshot = readFullRes.json as unknown as ReadThreadResponse;
              toolReadFullCount = fullSnapshot.posts.length;

              // 5) Paginated read via read_thread with afterSequence: 2
              const readAfterRes = yield* callHttpTool({ action: 'read_thread', afterSequence: 2 });
              if (readAfterRes.status !== 200) {
                throw new Error(`read_thread afterSequence failed: ${JSON.stringify(readAfterRes)}`);
              }
              const afterSnapshot = readAfterRes.json as unknown as ReadThreadResponse;
              toolReadAfterSeqPosts = afterSnapshot.posts.map((p) => ({ sequence: p.sequence, body: p.body }));

              return {
                kind: 'reply' as const,
                text: 'Resumed session completed after unified tool calls.',
              };
            }),
          );

          // 4. Create Thread 1 mentioning Worker -> Christina prep + git_worktree + Worker Turn 1 asking @你.
          const created = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'collab-thread-1',
                title: 'Feature Implementation',
                projectId: project.id,
                body: 'Original task specification for Builder',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );
          targetThreadId = created.thread.id;
          targetPostIdToEdit = created.posts[0]!.id;

          const afterTurn1 = await waitFor(
            async () => {
              const detail = await runApi(client.threads.getThread({ params: { id: targetThreadId } }));
              const work = detail.posts[0]?.work;
              if (work?.state === 'failed' || work?.state === 'interrupted') {
                throw new Error(`Turn 1 failed: ${work.diagnostic?.message ?? work.state}`);
              }
              return work?.state === 'completed' && detail.posts.length >= 2 ? detail : undefined;
            },
            { label: 'turn 1 completion' },
          );

          expect(prepInvoked).toBe(true);
          expect(workerTurn1Prompt).toContain('Prepared note: verify isolated git worktree.');
          expect(afterTurn1.workspace?.state).toBe('ready');
          expect(afterTurn1.workspace?.kind).toBe('git_worktree');
          expect(afterTurn1.workspace?.cwd).toBeTruthy();
          expect(resolve(workerTurn1Cwd)).not.toBe(resolve(repoDir));

          const questionPost = afterTurn1.posts.find((p) => p.author.kind === 'agent')!;
          expect(questionPost.needsReply).toBe(true);
          expect(questionPost.body).toContain('@你');
          const threadAgent = afterTurn1.threadAgents[0]!;

          // Verify live SSE delivered threads + threadIds invalidation for targetThreadId.
          await sse.waitForEvent(
            (ev) => ev.threads === true && ev.threadIds.includes(targetThreadId),
            5_000,
            'thread SSE invalidation',
          );

          // 5. Create a newer Thread 2 with NO pending question -> home GET /api/threads must STILL put Thread 1 FIRST!
          const newerThread = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'collab-thread-2',
                title: 'Newer Normal Thread',
                projectId: project.id,
                body: 'Just a note without mentions',
              },
            }),
          );

          const homeThreadsBeforeAnswer = await runApi(client.threads.listThreads());
          expect(homeThreadsBeforeAnswer.map((t) => t.id)).toEqual([targetThreadId, newerThread.thread.id]);
          expect(homeThreadsBeforeAnswer[0]?.pendingQuestion?.id).toBe(questionPost.id);
          expect(homeThreadsBeforeAnswer[1]?.pendingQuestion).toBeUndefined();

          // 6. Answer Worker's question via replyToPostId -> Worker resumes SAME sessionId & runs real CLI tools!
          const answerPost = await runApi(
            client.threads.createPost({
              params: { id: targetThreadId },
              payload: {
                clientId: 'collab-answer-1',
                body: 'Yes, please go ahead and deploy!',
                replyToPostId: questionPost.id,
              },
            }),
          );
          expect(answerPost.replyToPostId).toBe(questionPost.id);

          const afterTurn2 = await waitFor(
            async () => {
              const detail = await runApi(client.threads.getThread({ params: { id: targetThreadId } }));
              const work = detail.posts.find((p) => p.id === answerPost.id)?.work;
              if (work?.state === 'failed' || work?.state === 'interrupted') {
                throw new Error(`Turn 2 failed: ${work.diagnostic?.message ?? work.state}`);
              }
              return work?.state === 'completed' ? detail : undefined;
            },
            { label: 'turn 2 completion after replyToPostId' },
          );

          // Same ThreadAgent & exact same logical sessionId and nativeSessionId resumed!
          expect(afterTurn2.threadAgents).toHaveLength(1);
          expect(afterTurn2.threadAgents[0]?.sessionId).toBe(threadAgent.sessionId);
          expect(workerTurn2NativeSessionId).toBe(workerTurn1NativeSessionId);

          // Verify unified HTTP `publish_post` & `read_thread` assertions!
          expect(toolFirstPostId).toBeTruthy();
          expect(toolReplayPostId).toBe(toolFirstPostId);
          expect(toolConflictStatus).toBe(409);
          expect(afterTurn2.posts.find((p) => p.id === toolFirstPostId)).toMatchObject({
            id: toolFirstPostId,
            body: 'Progress note published via unified tool',
          });
          expect(toolReadFullCount).toBe(4); // seq 1 (user), seq 2 (worker q), seq 3 (user answer), seq 4 (progress)
          expect(toolReadAfterSeqPosts).toEqual([
            { sequence: 3, body: 'Yes, please go ahead and deploy!' },
            { sequence: 4, body: 'Progress note published via unified tool' },
          ]);

          // Pending question is now cleared!
          const homeAfterAnswer = await runApi(client.threads.listThreads());
          expect(homeAfterAnswer.find((t) => t.id === targetThreadId)?.pendingQuestion).toBeUndefined();

          // 7. Mention @Christina -> edit_post (revisions) + close_thread(finalBody) -> reopen!
          const christinaTrigger = await runApi(
            client.threads.createPost({
              params: { id: targetThreadId },
              payload: {
                clientId: 'collab-christina-1',
                body: '@Christina please edit post 1 and close this thread',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              },
            }),
          );

          const afterChristina = await waitFor(
            async () => {
              const detail = await runApi(client.threads.getThread({ params: { id: targetThreadId } }));
              const work = detail.posts.find((p) => p.id === christinaTrigger.id)?.work;
              if (work?.state === 'failed' || work?.state === 'interrupted') {
                throw new Error(`Christina turn failed: ${work.diagnostic?.message ?? work.state}`);
              }
              return work?.state === 'completed' ? detail : undefined;
            },
            { label: 'Christina edit_post + close_thread completion' },
          );

          // Check edit_post revisions endpoint returns revision 1 + revision 2!
          const revisions = await runApi(
            client.threads.listPostRevisions({
              params: { id: targetThreadId, postId: targetPostIdToEdit },
            }),
          );
          expect(revisions).toHaveLength(2);
          expect(revisions[0]).toMatchObject({
            revision: 1,
            body: 'Original task specification for Builder',
            author: { kind: 'user' },
          });
          expect(revisions[1]).toMatchObject({
            revision: 2,
            body: 'Refined task specification edited by Christina',
            author: { kind: 'agent', id: ROUTER_AGENT_ID },
          });

          // Check close_thread(finalBody) atomically published final reply & closed the Thread!
          expect(afterChristina.thread.closedAt).toBeTruthy();
          const finalPost = afterChristina.posts[afterChristina.posts.length - 1]!;
          expect(finalPost.author.id).toBe(ROUTER_AGENT_ID);
          expect(finalPost.body).toBe('Final summary published atomically with thread closure.');
          expect(afterChristina.posts.some((p) => p.body.includes('Ignored because'))).toBe(false);

          // Reopen the Thread via HTTP API!
          const reopened = await runApi(client.threads.reopenThread({ params: { id: targetThreadId } }));
          expect(reopened.closedAt).toBeUndefined();
          const detailAfterReopen = await runApi(client.threads.getThread({ params: { id: targetThreadId } }));
          expect(detailAfterReopen.thread.closedAt).toBeUndefined();
        } finally {
          await sse?.close().catch(() => {});
          await daemon.stop();
        }
      });
    },
  );

  it(
    'supports POST .../cancel on a queued work when maxConcurrent: 1 is saturated and POST .../stop on a running work',
    { timeout: 35_000 },
    async () => {
      await withTempDir('amadeus-e2e-cancel-stop-', async (dir) => {
        const repoDir = await createGitRepo(join(dir, 'repo'));
        const configPath = join(dir, 'config.yaml');
        await writeServerConfig(configPath, { dir, repoDir, maxConcurrent: 1 });

        const fakeController = new FakeDriverController();
        const blockStarted = Deferred.makeUnsafe<void>();

        fakeController.setDefaultHandler((ctx) =>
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
            if (ctx.request.prompt.includes('BLOCK_UNTIL_STOPPED')) {
              yield* ctx.emitSessionOpened();
              yield* ctx.emitInputAccepted();
              Deferred.doneUnsafe(blockStarted, Effect.runSyncExit(Effect.void));
              return { kind: 'wait_for_stop' as const };
            }
            return { kind: 'reply' as const, text: `Done turn ${ctx.history.length + 1}` };
          }),
        );

        const daemon = await startTestDaemon({ configFile: configPath, cwd: dir, fakeController });
        try {
          const { client } = daemon;

          await runApi(client.directory.setRouterAgent({ payload: { driverId: 'fake' } }));
          const worker = await runApi(
            client.directory.createAgent({ payload: { name: 'SerialWorker', driverId: 'fake' } }),
          );
          const project = await runApi(
            client.directory.createProject({ payload: { name: 'SerialProj', path: repoDir } }),
          );

          await waitFor(
            async () => {
              const d = await runApi(client.directory.getProjectDirectory({ params: { id: project.id } }));
              return d.state === 'ready' ? d : undefined;
            },
            { label: 'project directory ready' },
          );

          // Warm up Thread 1 & Thread 2 so both have ready workspaces and existing ThreadAgents (no prep needed for turn 2).
          const t1 = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'cs-t1',
                title: 'Thread 1',
                projectId: project.id,
                body: 'Warmup 1',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );
          const t2 = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'cs-t2',
                title: 'Thread 2',
                projectId: project.id,
                body: 'Warmup 2',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );

          const ready1 = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: t1.thread.id } }));
              return d.posts[0]?.work?.state === 'completed' ? d : undefined;
            },
            { label: 'thread 1 warmup' },
          );
          const ready2 = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: t2.thread.id } }));
              return d.posts[0]?.work?.state === 'completed' ? d : undefined;
            },
            { label: 'thread 2 warmup' },
          );

          const ta1 = ready1.threadAgents[0]!;
          const ta2 = ready2.threadAgents[0]!;

          // 1. Saturate maxConcurrent: 1 with a running blocked Work on Thread 1.
          const blockingPost = await runApi(
            client.threads.createPost({
              params: { id: t1.thread.id },
              payload: {
                clientId: 'cs-block-1',
                body: 'BLOCK_UNTIL_STOPPED',
                mention: { kind: 'thread_agent', id: ta1.id },
              },
            }),
          );
          const blockingWorkId = blockingPost.work!.id;

          const started = await Effect.runPromise(
            Deferred.await(blockStarted).pipe(Effect.timeoutOption('15 seconds')),
          );
          if (started._tag === 'None') {
            throw new Error('Timed out waiting for blocking work to start running');
          }
          await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: t1.thread.id } }));
              const w = d.posts.find((p) => p.id === blockingPost.id)?.work;
              return w?.state === 'running' ? w : undefined;
            },
            { label: 'blocking work running' },
          );

          // 2. Enqueue Work on Thread 2 -> stays 'queued' while maxConcurrent: 1 is saturated!
          const queuedPost = await runApi(
            client.threads.createPost({
              params: { id: t2.thread.id },
              payload: {
                clientId: 'cs-queued-2',
                body: 'Queued while saturated',
                mention: { kind: 'thread_agent', id: ta2.id },
              },
            }),
          );
          const queuedWorkId = queuedPost.work!.id;
          expect(queuedPost.work?.state).toBe('queued');

          // 3. Cancel queued Work on Thread 2 via POST .../cancel!
          const cancelledWork = await runApi(
            client.threads.cancelWork({
              params: { id: t2.thread.id, workId: queuedWorkId },
            }),
          );
          expect(cancelledWork.state).toBe('cancelled');

          // 4. Stop running Work on Thread 1 via POST .../stop!
          const stoppingWork = await runApi(
            client.threads.stopWork({
              params: { id: t1.thread.id, workId: blockingWorkId },
            }),
          );
          expect(['stopping', 'cancelled']).toContain(stoppingWork.state);

          const stoppedFinal = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: t1.thread.id } }));
              const w = d.posts.find((p) => p.id === blockingPost.id)?.work;
              return w?.state === 'cancelled' ? w : undefined;
            },
            { label: 'running work stopped -> cancelled' },
          );
          expect(stoppedFinal.state).toBe('cancelled');

          // Confirm Thread 2 stayed at its warmup posts + cancelled user post (never executed after Thread 1 freed the slot).
          const thread2AfterStop = await runApi(client.threads.getThread({ params: { id: t2.thread.id } }));
          expect(thread2AfterStop.posts).toHaveLength(ready2.posts.length + 1);
          expect(thread2AfterStop.posts.find((p) => p.id === queuedPost.id)?.work?.state).toBe('cancelled');
        } finally {
          await daemon.stop();
        }
      });
    },
  );
});
