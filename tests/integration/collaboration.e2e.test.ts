import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect } from 'effect';
import type { WorkerPostResponse, WorkerReadThreadResponse } from '../../packages/contract/src/index.ts';
import { ROUTER_AGENT_ID } from '../../packages/domain/src/index.ts';
import { FakeDriverController } from '../../packages/drivers/src/index.ts';
import { mergeProcessEnv } from '../../packages/execution/src/index.ts';
import { offlineEnvironment } from '../../packages/server/src/index.ts';
import {
  createGitRepo,
  openSseStream,
  runApi,
  startTestDaemon,
  waitFor,
  withTempDir,
  type SseClientHandle,
} from './helpers.ts';

function runInjectedAmadeus(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const command = process.platform === 'win32' ? (process.env['ComSpec'] ?? 'cmd.exe') : 'amadeus';
    const commandArgs = process.platform === 'win32' ? ['/d', '/c', 'amadeus', ...args] : [...args];
    const child = spawn(command, commandArgs, {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Array<string> = [];
    const err: Array<string> = [];
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => out.push(chunk));
    child.stderr?.on('data', (chunk: string) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      resolvePromise({ code: code ?? 1, stdout: out.join(''), stderr: err.join('') });
    });
  });
}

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

describe('E2E Collaboration (HTTP API, SSE, Git worktree, CLI worker tools, Christina tools, cancel/stop)', () => {
  it(
    'runs full collaboration flow: router gate, Christina prep, git_worktree, pending question priority, reply resume, CLI post/read-thread, edit_post revisions, close/reopen, and SSE events',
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
          let cliFirstPostId = '';
          let cliReplayPostId = '';
          let cliConflictExitCode = 0;
          let cliConflictStderr = '';
          let cliReadFullCount = 0;
          let cliReadAfterSeqPosts: ReadonlyArray<{ readonly sequence: number; readonly body: string }> = [];
          let targetThreadId = '';
          let targetPostIdToEdit = '';

          fakeController.setDefaultHandler((ctx) =>
            Effect.gen(function* () {
              // Christina worker_preparation turn
              if (ctx.request.role === 'router' && ctx.request.prompt.includes('prepare_worker_context')) {
                prepInvoked = true;
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                yield* ctx.invokeRouterTool(
                  {
                    action: 'prepare_worker_context',
                    operationId: `prep-${ctx.request.runId}`,
                    note: 'Prepared note: verify isolated git worktree.',
                  },
                  `prep-${ctx.request.runId}`,
                );
                return { kind: 'reply' as const, text: 'Preparation complete' };
              }

              // Christina direct mention turn: edit_post + close_thread(finalBody)
              if (ctx.request.role === 'router') {
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                const threadId = targetThreadId;
                yield* ctx.invokeRouterTool(
                  {
                    action: 'edit_post',
                    operationId: 'christina-edit-1',
                    threadId,
                    postId: targetPostIdToEdit,
                    body: 'Refined task specification edited by Christina',
                  },
                  'christina-edit-1',
                );
                yield* ctx.invokeRouterTool(
                  {
                    action: 'close_thread',
                    operationId: 'christina-close-1',
                    threadId,
                    finalBody: 'Final summary published atomically with thread closure.',
                  },
                  'christina-close-1',
                );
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

              // Worker Turn 2 (resumed after user replyToPostId): invoke real `amadeus post` & `amadeus read-thread` via injected PATH + AMADEUS_INVOCATION_FILE!
              workerTurn2NativeSessionId = ctx.nativeSessionId;
              yield* ctx.emitSessionOpened();
              yield* ctx.emitInputAccepted();

              if (ctx.request.env?.['AMADEUS_TOOL_TOKEN'] !== undefined) {
                throw new Error('AMADEUS_TOOL_TOKEN must not be exposed as a plaintext environment variable');
              }
              if (ctx.request.env?.['AMADEUS_INVOCATION_FILE'] === undefined) {
                throw new Error('AMADEUS_INVOCATION_FILE must be injected for active Worker runs');
              }

              const toolEnv = mergeProcessEnv(offlineEnvironment(), ctx.request.env, ctx.request.workerBinDir);

              // 1) Publish progress post via real `amadeus` command resolved from injected PATH!
              const postRes1 = yield* Effect.promise(() =>
                runInjectedAmadeus(
                  ['post', '--request-id', 'cli-req-1', 'Progress note published via amadeus CLI'],
                  toolEnv,
                ),
              );
              if (postRes1.code !== 0) {
                throw new Error(`amadeus post failed: ${postRes1.stderr}`);
              }
              const parsedPost1 = JSON.parse(postRes1.stdout.trim()) as WorkerPostResponse;
              cliFirstPostId = parsedPost1.post.id;

              // 2) Exact idempotent replay with same --request-id -> returns identical post ID!
              const postResReplay = yield* Effect.promise(() =>
                runInjectedAmadeus(
                  ['post', '--request-id', 'cli-req-1', 'Progress note published via amadeus CLI'],
                  toolEnv,
                ),
              );
              if (postResReplay.code !== 0) {
                throw new Error(`amadeus post idempotent replay failed: ${postResReplay.stderr}`);
              }
              const parsedReplay = JSON.parse(postResReplay.stdout.trim()) as WorkerPostResponse;
              cliReplayPostId = parsedReplay.post.id;

              // 3) Conflicting payload with same --request-id -> must fail (409)
              const postResConflict = yield* Effect.promise(() =>
                runInjectedAmadeus(['post', '--request-id', 'cli-req-1', 'Mutated conflicting body'], toolEnv),
              );
              cliConflictExitCode = postResConflict.code;
              cliConflictStderr = postResConflict.stderr;

              // 4) Read full thread via real `amadeus read-thread` resolved from injected PATH!
              const readFullRes = yield* Effect.promise(() => runInjectedAmadeus(['read-thread'], toolEnv));
              if (readFullRes.code !== 0) {
                throw new Error(`amadeus read-thread failed: ${readFullRes.stderr}`);
              }
              const fullSnapshot = JSON.parse(readFullRes.stdout.trim()) as WorkerReadThreadResponse;
              cliReadFullCount = fullSnapshot.posts.length;

              // 5) Paginated read via `amadeus read-thread --after-sequence 2`
              const readAfterRes = yield* Effect.promise(() =>
                runInjectedAmadeus(['read-thread', '--after-sequence', '2'], toolEnv),
              );
              if (readAfterRes.code !== 0) {
                throw new Error(`amadeus read-thread --after-sequence failed: ${readAfterRes.stderr}`);
              }
              const afterSnapshot = JSON.parse(readAfterRes.stdout.trim()) as WorkerReadThreadResponse;
              cliReadAfterSeqPosts = afterSnapshot.posts.map((p) => ({ sequence: p.sequence, body: p.body }));

              return {
                kind: 'reply' as const,
                text: 'Resumed session completed after CLI tool calls.',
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

          // Verify CLI `amadeus post` & `amadeus read-thread` assertions!
          expect(cliFirstPostId).toBeTruthy();
          expect(cliReplayPostId).toBe(cliFirstPostId);
          expect(cliConflictExitCode).not.toBe(0);
          expect(cliConflictStderr).toMatch(/409|conflict/i);
          expect(afterTurn2.posts.find((p) => p.id === cliFirstPostId)).toMatchObject({
            id: cliFirstPostId,
            body: 'Progress note published via amadeus CLI',
          });
          expect(cliReadFullCount).toBe(4); // seq 1 (user), seq 2 (worker q), seq 3 (user answer), seq 4 (CLI progress)
          expect(cliReadAfterSeqPosts).toEqual([
            { sequence: 3, body: 'Yes, please go ahead and deploy!' },
            { sequence: 4, body: 'Progress note published via amadeus CLI' },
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
            if (ctx.request.role === 'router' && ctx.request.prompt.includes('prepare_worker_context')) {
              yield* ctx.emitSessionOpened();
              yield* ctx.emitInputAccepted();
              yield* ctx.invokeRouterTool(
                { action: 'prepare_worker_context', operationId: `prep-${ctx.request.runId}` },
                `prep-${ctx.request.runId}`,
              );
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
