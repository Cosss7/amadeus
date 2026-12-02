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
});
