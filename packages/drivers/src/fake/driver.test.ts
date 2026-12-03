import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { FAKE_DRIVER_ID, FakeDriverController, makeFakeDriver } from './driver.ts';

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'amadeus-fake-test-'))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

describe('@amadeus/drivers FakeDriver', () => {
  it.live('executes worker turns, maintains history across resume, and writes files', () =>
    withTempDir((dir) =>
      Effect.scoped(
        Effect.gen(function* () {
          const controller = new FakeDriverController();
          const driver = makeFakeDriver(controller);

          const probed = yield* driver.probe;
          expect(probed.available).toBe(true);
          expect(probed.worker.id).toBe(FAKE_DRIVER_ID);
          expect(probed.router.available).toBe(true);

          const deliveryDir = join(dir, 'delivery');
          const hookOrder: Array<string> = [];

          controller.enqueue(() =>
            Effect.succeed({
              kind: 'reply',
              text: 'first answer',
              writeFiles: [
                { path: 'work.txt', content: 'workspace-data' },
                { path: 'report.md', content: 'delivery-data', inDeliveryDir: true },
              ],
            }),
          );

          const stop1 = yield* Deferred.make<void>();
          const turn1 = yield* driver.executeTurn(
            {
              runId: 'run-1',
              role: 'worker',
              logicalSessionId: 'sess-1',
              cwd: dir,
              deliveryDir,
              prompt: 'hello turn 1',
              executionConfig: { driverId: 'fake' },
            },
            {
              onSessionOpened: () => Effect.sync(() => void hookOrder.push('opened')),
              onInputAccepted: () => Effect.sync(() => void hookOrder.push('accepted')),
              onTerminalOutput: () => Effect.sync(() => void hookOrder.push('output')),
            },
            stop1,
          );

          expect(turn1.status).toBe('completed');
          expect(turn1.output).toBe('first answer');
          expect(turn1.nativeSessionId).toBeTruthy();
          expect(hookOrder).toEqual(['opened', 'accepted', 'output']);
          expect(readFileSync(join(dir, 'work.txt'), 'utf8')).toBe('workspace-data');
          expect(readFileSync(join(deliveryDir, 'report.md'), 'utf8')).toBe('delivery-data');

          // Resume using the returned nativeSessionId and default deterministic handler.
          const stop2 = yield* Deferred.make<void>();
          const turn2 = yield* driver.executeTurn(
            {
              runId: 'run-2',
              role: 'worker',
              logicalSessionId: 'sess-1',
              cwd: dir,
              nativeSessionId: turn1.nativeSessionId,
              prompt: 'follow up',
              executionConfig: { driverId: 'fake' },
            },
            {},
            stop2,
          );

          expect(turn2.status).toBe('completed');
          expect(turn2.nativeSessionId).toBe(turn1.nativeSessionId);
          expect(turn2.output).toBe('[fake:worker turn 2] follow up');

          const session = controller.getSession(turn1.nativeSessionId!);
          expect(session?.turns).toHaveLength(2);
        }),
      ),
    ),
  );

  it.live('supports router tool callback, stop signal cancellation, and scripted failure phases', () =>
    withTempDir((dir) =>
      Effect.scoped(
        Effect.gen(function* () {
          const controller = new FakeDriverController();
          const driver = makeFakeDriver(controller);

          // 1. Router tool callback
          const toolCalls: Array<{ action: string; operationId?: string | undefined }> = [];
          controller.onRun('run-router', () =>
            Effect.succeed({
              kind: 'reply',
              text: 'routed!',
              routerToolCalls: [
                { input: { action: 'list_threads' } },
                {
                  input: {
                    action: 'publish_post',
                    operationId: 'op-1',
                    threadId: 'th-1',
                    body: 'delegated',
                  },
                  operationId: 'op-1',
                },
              ],
            }),
          );

          const routerOutcome = yield* driver.executeTurn(
            {
              runId: 'run-router',
              role: 'router',
              logicalSessionId: 'router-sess',
              cwd: dir,
              prompt: 'coordinate',
              executionConfig: { driverId: 'fake' },
              routerToolInvoker: (input, operationId) =>
                Effect.sync(() => {
                  toolCalls.push({ action: input.action, operationId });
                  return { ok: true };
                }),
            },
            {},
            yield* Deferred.make<void>(),
          );
          expect(routerOutcome.status).toBe('completed');
          expect(routerOutcome.output).toBe('routed!');
          expect(toolCalls).toEqual([
            { action: 'list_threads', operationId: undefined },
            { action: 'publish_post', operationId: 'op-1' },
          ]);

          // 2. Stop cancellation during wait_for_stop
          controller.onRun('run-stop', () => Effect.succeed({ kind: 'wait_for_stop' }));
          const stopSignal = yield* Deferred.make<void>();
          const accepted = yield* Deferred.make<void>();

          const fiber = yield* Effect.forkChild(
            driver.executeTurn(
              {
                runId: 'run-stop',
                role: 'worker',
                logicalSessionId: 'sess-stop',
                cwd: dir,
                prompt: 'long task',
                executionConfig: { driverId: 'fake' },
              },
              {
                onInputAccepted: () => Deferred.succeed(accepted, undefined).pipe(Effect.asVoid),
              },
              stopSignal,
            ),
          );

          yield* Deferred.await(accepted);
          yield* Deferred.succeed(stopSignal, undefined);
          const stopOutcome = yield* Fiber.join(fiber);
          expect(stopOutcome.status).toBe('stopped');

          // 3. Failure before session open vs after input accepted
          let openedOnEarlyFail = false;
          controller.onRun('run-fail-early', () =>
            Effect.succeed({
              kind: 'fail',
              phase: 'prepare',
              code: 'session_open_failed',
              message: 'failed before open',
              beforeSessionOpen: true,
            }),
          );
          const earlyErr = yield* Effect.flip(
            driver.executeTurn(
              {
                runId: 'run-fail-early',
                role: 'worker',
                logicalSessionId: 'sess-fail-1',
                cwd: dir,
                prompt: 'hi',
                executionConfig: { driverId: 'fake' },
              },
              { onSessionOpened: () => Effect.sync(() => void (openedOnEarlyFail = true)) },
              yield* Deferred.make<void>(),
            ),
          );
          expect(earlyErr.code).toBe('session_open_failed');
          expect(earlyErr.nativeSessionId).toBeUndefined();
          expect(openedOnEarlyFail).toBe(false);

          let acceptedOnLateFail = false;
          controller.onRun('run-fail-late', () =>
            Effect.succeed({
              kind: 'fail',
              phase: 'observe',
              code: 'turn_failed',
              message: 'model crashed',
              afterInputAccepted: true,
            }),
          );
          const lateErr = yield* Effect.flip(
            driver.executeTurn(
              {
                runId: 'run-fail-late',
                role: 'worker',
                logicalSessionId: 'sess-fail-2',
                cwd: dir,
                prompt: 'hi',
                executionConfig: { driverId: 'fake' },
              },
              { onInputAccepted: () => Effect.sync(() => void (acceptedOnLateFail = true)) },
              yield* Deferred.make<void>(),
            ),
          );
          expect(lateErr.code).toBe('turn_failed');
          expect(lateErr.nativeSessionId).toBeTruthy();
          expect(acceptedOnLateFail).toBe(true);
        }),
      ),
    ),
  );

  it.live('supports deterministic built-in directives for fail-once, wait, handoff, edit_post, and restart loss', () =>
    withTempDir((dir) =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = makeFakeDriver();

          // 1. Unknown nativeSessionId on fresh in-memory driver fails cleanly.
          const missingErr = yield* Effect.flip(
            driver.executeTurn(
              {
                runId: 'run-missing',
                role: 'worker',
                logicalSessionId: 'sess-missing',
                nativeSessionId: 'fake-session-from-before-restart',
                cwd: dir,
                prompt: 'resume',
                executionConfig: { driverId: 'fake' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          );
          expect(missingErr.code).toBe('session_open_failed');
          expect(missingErr.phase).toBe('prepare');

          // 2. test/fail-once fails on first turn and succeeds on retry of the same session.
          const failErr = yield* Effect.flip(
            driver.executeTurn(
              {
                runId: 'run-fail-1',
                role: 'worker',
                logicalSessionId: 'sess-fail-once',
                cwd: dir,
                prompt: 'hello',
                executionConfig: { driverId: 'fake', model: 'test/fail-once' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          );
          expect(failErr.code).toBe('turn_failed');
          expect(failErr.phase).toBe('execute');
          expect(failErr.nativeSessionId).toBeTruthy();

          const retryOk = yield* driver.executeTurn(
            {
              runId: 'run-fail-2',
              role: 'worker',
              logicalSessionId: 'sess-fail-once',
              nativeSessionId: failErr.nativeSessionId,
              cwd: dir,
              prompt: 'retry',
              executionConfig: { driverId: 'fake', model: 'test/fail-once' },
            },
            {},
            yield* Deferred.make<void>(),
          );
          expect(retryOk.status).toBe('completed');

          // 2b. test/fail fails on every turn (including follow-up turns on the same session).
          const alwaysFail1 = yield* Effect.flip(
            driver.executeTurn(
              {
                runId: 'run-always-fail-1',
                role: 'worker',
                logicalSessionId: 'sess-always-fail',
                cwd: dir,
                prompt: 'fail 1',
                executionConfig: { driverId: 'fake', model: 'test/fail' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          );
          expect(alwaysFail1.code).toBe('turn_failed');
          expect(alwaysFail1.phase).toBe('execute');
          expect(alwaysFail1.nativeSessionId).toBeTruthy();

          const alwaysFail2 = yield* Effect.flip(
            driver.executeTurn(
              {
                runId: 'run-always-fail-2',
                role: 'worker',
                logicalSessionId: 'sess-always-fail',
                nativeSessionId: alwaysFail1.nativeSessionId,
                cwd: dir,
                prompt: 'fail 2',
                executionConfig: { driverId: 'fake', model: 'test/fail' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          );
          expect(alwaysFail2.code).toBe('turn_failed');
          expect(alwaysFail2.phase).toBe('execute');

          // 3. test/wait blocks until stopSignal is completed.
          const stopWait = yield* Deferred.make<void>();
          const waitAccepted = yield* Deferred.make<void>();
          const waitFiber = yield* Effect.forkChild(
            driver.executeTurn(
              {
                runId: 'run-wait',
                role: 'worker',
                logicalSessionId: 'sess-wait',
                cwd: dir,
                prompt: 'hold',
                executionConfig: { driverId: 'fake', model: 'test/wait' },
              },
              { onInputAccepted: () => Deferred.succeed(waitAccepted, undefined).pipe(Effect.asVoid) },
              stopWait,
            ),
          );
          yield* Deferred.await(waitAccepted);
          yield* Deferred.succeed(stopWait, undefined);
          const waitRes = yield* Fiber.join(waitFiber);
          expect(waitRes.status).toBe('stopped');

          // 4. test/handoff/你 asks @你 on turn 1 and replies normally on turn 2.
          const ask1 = yield* driver.executeTurn(
            {
              runId: 'run-ask-1',
              role: 'worker',
              logicalSessionId: 'sess-ask',
              cwd: dir,
              prompt: 'ask user',
              executionConfig: { driverId: 'fake', model: 'test/handoff/你' },
            },
            {},
            yield* Deferred.make<void>(),
          );
          expect(ask1.status).toBe('completed');
          expect(ask1.output).toContain('@你');

          const ask2 = yield* driver.executeTurn(
            {
              runId: 'run-ask-2',
              role: 'worker',
              logicalSessionId: 'sess-ask',
              nativeSessionId: ask1.nativeSessionId,
              cwd: dir,
              prompt: 'user answered',
              executionConfig: { driverId: 'fake', model: 'test/handoff/你' },
            },
            {},
            yield* Deferred.make<void>(),
          );
          expect(ask2.status).toBe('completed');
          expect(ask2.output).not.toContain('@你');

          // 5. Router [fake:edit_post postId=...] directive invokes edit_post tool.
          const invoked: Array<Record<string, unknown>> = [];
          const editPrompt = [
            'You are Christina, the project Router Agent in Amadeus.',
            'Triggering Thread: "Demo" (id: thr-123)',
            '<post id="p-2" sequence="2" revision="1" author_kind="user" author="你">',
            '[fake:edit_post postId=p-1]Christina revised body',
            '</post>',
          ].join('\n');
          const editRes = yield* driver.executeTurn(
            {
              runId: 'run-edit',
              role: 'router',
              logicalSessionId: 'sess-router',
              cwd: dir,
              prompt: editPrompt,
              executionConfig: { driverId: 'fake', model: 'test/router' },
              routerToolInvoker: (input) =>
                Effect.sync(() => {
                  invoked.push(input as unknown as Record<string, unknown>);
                  return { ok: true };
                }),
            },
            {},
            yield* Deferred.make<void>(),
          );
          expect(editRes.status).toBe('completed');
          expect(invoked).toEqual([
            {
              action: 'edit_post',
              operationId: 'fake-edit-run-edit',
              threadId: 'thr-123',
              postId: 'p-1',
              body: 'Christina revised body',
            },
          ]);

          // 5b. worker_preparation prompts do NOT trigger [fake:edit_post ...].
          const prepInvoked: Array<Record<string, unknown>> = [];
          const prepPrompt = [
            'You are Christina, preparing the initial context for a newly assigned Worker Agent in Amadeus.',
            'Triggering Thread: "Demo" (id: thr-123)',
            '<post id="p-2" sequence="2" revision="1" author_kind="user" author="你">',
            '[fake:edit_post postId=p-1]Should not edit during prep',
            '</post>',
          ].join('\n');
          const prepRes = yield* driver.executeTurn(
            {
              runId: 'run-prep-guard',
              role: 'router',
              logicalSessionId: 'sess-router-prep',
              cwd: dir,
              prompt: prepPrompt,
              executionConfig: { driverId: 'fake', model: 'test/router' },
              routerToolInvoker: (input) =>
                Effect.sync(() => {
                  prepInvoked.push(input as unknown as Record<string, unknown>);
                  return { ok: true };
                }),
            },
            {},
            yield* Deferred.make<void>(),
          );
          expect(prepRes.status).toBe('completed');
          expect(prepInvoked).toEqual([]);
        }),
      ),
    ),
  );
});
