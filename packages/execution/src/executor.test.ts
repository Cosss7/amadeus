import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverCatalogEntry } from '@amadeus/contract';
import { describe, expect, it } from '@effect/vitest';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope } from 'effect';
import {
  DriverError,
  DriverRegistry,
  type Driver,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverTurnOutcome,
  type DriverTurnRequest,
} from './driver.ts';
import { Executor } from './executor.ts';
import {
  ActiveProcessTracker,
  ProcessSupervisor,
  ProcessSupervisorError,
  type TrackedProcessEntry,
} from './process-supervisor.ts';
import { ToolTokenRegistry } from './tool-tokens.ts';
import { WorkspaceManager } from './workspace-manager.ts';

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'amadeus-exec-test-')))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

function makeTestDriver(
  id: string,
  available: boolean,
  executeTurn: (
    request: DriverTurnRequest,
    callbacks: DriverRunCallbacks,
    stopSignal: Deferred.Deferred<void>,
  ) => Effect.Effect<DriverTurnOutcome, DriverError, Scope.Scope>,
): Driver {
  const entry: DriverCatalogEntry = {
    id,
    defaultName: id,
    available,
    reason: available ? 'ready' : `driver ${id} unavailable`,
  };
  return {
    id,
    defaultName: id,
    probe: Effect.succeed({ available, worker: entry, router: entry }),
    catalog: (_role: DriverRole) => entry,
    validateConfig: () => Effect.void,
    executeTurn,
  };
}

function makeExecutorLayer(
  authorizedRoots: readonly string[],
  storageRoot: string,
  drivers: readonly Driver[],
  maxConcurrent: number,
  toolBaseUrl = 'http://127.0.0.1:4100',
) {
  const base = Layer.mergeAll(ProcessSupervisor.layer, ToolTokenRegistry.layer, DriverRegistry.makeLayer(drivers));
  const workspace = WorkspaceManager.makeLayer({ authorizedRoots, workspaceStorageRoot: storageRoot }).pipe(
    Layer.provide(base),
  );
  const deps = Layer.mergeAll(base, workspace);
  return Executor.makeLayer({ maxConcurrent, toolBaseUrl }).pipe(Layer.provideMerge(deps));
}

describe('@amadeus/execution Executor', () => {
  it.live('enforces Semaphore concurrency limit (maxConcurrent: 1 serializes concurrent runs)', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'projects');
        const storageDir = join(baseDir, 'storage');
        const projectDir = join(rootDir, 'demo');
        mkdirSync(projectDir, { recursive: true });

        let inFlight = 0;
        let maxObservedInFlight = 0;
        const order: Array<string> = [];
        const run1Started = yield* Deferred.make<void>();
        const releaseRun1 = yield* Deferred.make<void>();

        const driver = makeTestDriver('test', true, (req, callbacks) =>
          Effect.gen(function* () {
            inFlight++;
            maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
            order.push(`start:${req.runId}`);
            yield* callbacks.onSessionOpened?.({ nativeSessionId: `ns-${req.runId}`, osPgid: null }) ?? Effect.void;
            yield* callbacks.onInputAccepted?.() ?? Effect.void;
            if (req.runId === 'run-1') {
              yield* Deferred.succeed(run1Started, undefined);
              yield* Deferred.await(releaseRun1);
            }
            yield* callbacks.onTerminalOutput?.(`done:${req.runId}`) ?? Effect.void;
            order.push(`end:${req.runId}`);
            inFlight--;
            return {
              status: 'completed',
              output: `done:${req.runId}`,
              nativeSessionId: `ns-${req.runId}`,
              osPgid: null,
            };
          }),
        );

        const layer = makeExecutorLayer([rootDir], storageDir, [driver], 1);

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const wsManager = yield* WorkspaceManager;
          const verified = yield* wsManager.verifyAuthorizedDirectory(projectDir);
          const prepared = yield* wsManager.prepareThreadWorkspace({
            threadId: 'th-1',
            projectResolvedPath: verified.resolvedPath,
            isGit: false,
          });
          const delivery1 = yield* wsManager.prepareRunDeliveryDir('th-1', 'run-1');
          const delivery2 = yield* wsManager.prepareRunDeliveryDir('th-1', 'run-2');

          const f1 = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-1',
              workId: 'w-1',
              projectId: 'p-1',
              threadId: 'th-1',
              sessionId: 's-1',
              role: 'worker',
              executionConfig: { driverId: 'test' },
              prompt: 'p1',
              workspace: {
                kind: prepared.kind,
                cwd: prepared.cwd,
                projectResolvedPath: verified.resolvedPath,
                deliveryDir: delivery1,
              },
            }),
          );

          yield* Deferred.await(run1Started);
          expect(yield* executor.activeRunCount).toBe(1);

          const f2 = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-2',
              workId: 'w-2',
              projectId: 'p-1',
              threadId: 'th-1',
              sessionId: 's-2',
              role: 'worker',
              executionConfig: { driverId: 'test' },
              prompt: 'p2',
              workspace: {
                kind: prepared.kind,
                cwd: prepared.cwd,
                projectResolvedPath: verified.resolvedPath,
                deliveryDir: delivery2,
              },
            }),
          );

          // Yield briefly so run-2 definitely queues on the semaphore while run-1 holds the permit.
          yield* Effect.sleep('40 millis');
          expect(yield* executor.activeRunCount).toBe(1);
          expect(order).toEqual(['start:run-1']);

          yield* Deferred.succeed(releaseRun1, undefined);
          const [out1, out2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
          expect(out1.status).toBe('completed');
          expect(out2.status).toBe('completed');
          expect(maxObservedInFlight).toBe(1);
          expect(order).toEqual(['start:run-1', 'end:run-1', 'start:run-2', 'end:run-2']);
          expect(yield* executor.activeRunCount).toBe(0);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.live('revokes tool token immediately on stopRun and preserves terminal output on stop-vs-output race', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'projects');
        const storageDir = join(baseDir, 'storage');
        mkdirSync(rootDir, { recursive: true });

        let issuedTokenStopOnly = '';
        let issuedTokenRace = '';
        const stopOnlyReady = yield* Deferred.make<void>();
        const raceOutputEmitted = yield* Deferred.make<void>();
        const hookOrder: Array<string> = [];

        const driver = makeTestDriver('test', true, (req, callbacks, stopSignal) =>
          Effect.gen(function* () {
            yield* callbacks.onSessionOpened?.({ nativeSessionId: `ns-${req.runId}`, osPgid: null }) ?? Effect.void;
            yield* callbacks.onInputAccepted?.() ?? Effect.void;

            if (req.runId === 'run-stop-only') {
              issuedTokenStopOnly = req.toolCredential ?? '';
              yield* Deferred.succeed(stopOnlyReady, undefined);
              yield* Deferred.await(stopSignal);
              return { status: 'stopped', nativeSessionId: `ns-${req.runId}`, osPgid: null };
            }

            if (req.runId === 'run-race') {
              issuedTokenRace = req.toolCredential ?? '';
              // Emit terminal output, then wait for stopSignal and report 'stopped' to simulate stop racing right as output landed!
              yield* callbacks.onTerminalOutput?.('precious final answer') ?? Effect.void;
              yield* Deferred.succeed(raceOutputEmitted, undefined);
              yield* Deferred.await(stopSignal);
              return { status: 'stopped', nativeSessionId: `ns-${req.runId}`, osPgid: null };
            }

            yield* callbacks.onTerminalOutput?.('ok') ?? Effect.void;
            return { status: 'completed', output: 'ok', nativeSessionId: `ns-${req.runId}`, osPgid: null };
          }),
        );

        const layer = makeExecutorLayer([rootDir], storageDir, [driver], 2);

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const tokens = yield* ToolTokenRegistry;

          // Case 1: Stop before terminal output -> token revoked immediately & status is 'stopped'
          const fStop = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-stop-only',
              workId: 'w-stop',
              projectId: 'p-1',
              threadId: 'th-1',
              sessionId: 's-stop',
              role: 'router',
              executionConfig: { driverId: 'test' },
              prompt: 'wait',
            }),
          );

          yield* Deferred.await(stopOnlyReady);
          expect(issuedTokenStopOnly.length).toBeGreaterThan(20);
          expect((yield* tokens.verify(issuedTokenStopOnly))?.runId).toBe('run-stop-only');

          const signaled = yield* executor.stopRun('run-stop-only');
          expect(signaled).toBe(true);
          // Token MUST be revoked immediately upon stopRun, even before the fiber finishes!
          expect(yield* tokens.verify(issuedTokenStopOnly)).toBeUndefined();

          const stopOutcome = yield* Fiber.join(fStop);
          expect(stopOutcome.status).toBe('stopped');

          // Case 2: Stop races right after onTerminalOutput -> valid terminal output preserved!
          const fRace = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-race',
              workId: 'w-race',
              projectId: 'p-1',
              threadId: 'th-1',
              sessionId: 's-race',
              role: 'router',
              executionConfig: { driverId: 'test' },
              prompt: 'race',
              callbacks: {
                onSessionOpened: () => Effect.sync(() => void hookOrder.push('opened')),
                onInputAccepted: () => Effect.sync(() => void hookOrder.push('accepted')),
                onTerminalOutput: () => Effect.sync(() => void hookOrder.push('output')),
              },
            }),
          );

          yield* Deferred.await(raceOutputEmitted);
          expect(yield* executor.stopRun('run-race')).toBe(true);
          expect(yield* tokens.verify(issuedTokenRace)).toBeUndefined();

          const raceOutcome = yield* Fiber.join(fRace);
          expect(raceOutcome.status).toBe('completed');
          expect(raceOutcome.output).toBe('precious final answer');
          expect(hookOrder).toEqual(['opened', 'accepted', 'output']);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.live('confirms process-tree exit BEFORE collecting worker delivery snapshot and rejects unavailable drivers', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'projects');
        const storageDir = join(baseDir, 'storage');
        const projectDir = join(rootDir, 'app');
        mkdirSync(projectDir, { recursive: true });

        const supervisorLayer = ProcessSupervisor.layer;
        const supervisor = yield* ProcessSupervisor.pipe(Effect.provide(supervisorLayer));

        let spawnedPid = 0;
        let childAliveDuringSnapshotCollection: boolean | undefined;

        const processDriver = makeTestDriver('proc-driver', true, (req, callbacks) =>
          Effect.gen(function* () {
            // Spawn a lingering child process inside the driver's Scope that also writes a delivery artifact.
            const childScript = `
              const fs = require('node:fs');
              const path = require('node:path');
              fs.writeFileSync(path.join(process.env.TARGET_DELIVERY_DIR, 'artifact.txt'), 'delivered-by-child', 'utf8');
              process.stdout.write('READY\\n');
              setInterval(() => {}, 1000);
            `;
            const proc = yield* supervisor
              .spawn({
                command: process.execPath,
                args: ['-e', childScript],
                cwd: req.cwd,
                env: { ...process.env, TARGET_DELIVERY_DIR: req.deliveryDir ?? '' },
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'pipe',
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new DriverError({
                      code: 'session_open_failed',
                      phase: 'prepare',
                      message: cause.message,
                      cause,
                    }),
                ),
              );
            spawnedPid = proc.pid;

            // Wait until child prints READY so artifact.txt is written while child is still alive!
            yield* Effect.callback<void>((resume) => {
              let buf = '';
              const onData = (chunk: Buffer | string) => {
                buf += chunk.toString();
                if (buf.includes('READY')) {
                  proc.stdout?.off('data', onData);
                  resume(Effect.void);
                }
              };
              proc.stdout?.on('data', onData);
            });

            yield* callbacks.onSessionOpened?.({ nativeSessionId: 'ns-proc', osPgid: proc.pgid }) ?? Effect.void;
            yield* callbacks.onInputAccepted?.() ?? Effect.void;
            yield* callbacks.onTerminalOutput?.('artifact ready') ?? Effect.void;

            return { status: 'completed', output: 'artifact ready', nativeSessionId: 'ns-proc', osPgid: proc.pgid };
          }),
        );

        const unavailableDriver = makeTestDriver('offline-driver', false, () =>
          Effect.fail(new DriverError({ code: 'driver_unavailable', phase: 'prepare', message: 'offline' })),
        );

        const base = Layer.mergeAll(
          ProcessSupervisor.layer,
          ToolTokenRegistry.layer,
          DriverRegistry.makeLayer([processDriver, unavailableDriver]),
        );
        const realWorkspace = WorkspaceManager.makeLayer({
          authorizedRoots: [rootDir],
          workspaceStorageRoot: storageDir,
        }).pipe(Layer.provide(base));
        const spiedWorkspace = Layer.effect(
          WorkspaceManager,
          Effect.gen(function* () {
            const inner = yield* WorkspaceManager;
            return WorkspaceManager.of({
              ...inner,
              collectDeliverySnapshot: (input) =>
                Effect.gen(function* () {
                  let alive = true;
                  try {
                    process.kill(spawnedPid, 0);
                  } catch {
                    alive = false;
                  }
                  childAliveDuringSnapshotCollection = alive;
                  return yield* inner.collectDeliverySnapshot(input);
                }),
            });
          }),
        ).pipe(Layer.provide(realWorkspace));
        const layer = Executor.makeLayer({ maxConcurrent: 2, toolBaseUrl: 'http://127.0.0.1:4100' }).pipe(
          Layer.provideMerge(Layer.mergeAll(base, spiedWorkspace)),
        );

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const wsManager = yield* WorkspaceManager;

          const verified = yield* wsManager.verifyAuthorizedDirectory(projectDir);
          const prepared = yield* wsManager.prepareThreadWorkspace({
            threadId: 'th-proc',
            projectResolvedPath: verified.resolvedPath,
            isGit: false,
          });
          const deliveryDir = yield* wsManager.prepareRunDeliveryDir('th-proc', 'run-proc');

          const outcome = yield* executor.executeRun({
            runId: 'run-proc',
            workId: 'w-proc',
            projectId: 'p-1',
            threadId: 'th-proc',
            sessionId: 's-proc',
            role: 'worker',
            executionConfig: { driverId: 'proc-driver' },
            prompt: 'build artifact',
            workspace: {
              kind: prepared.kind,
              cwd: prepared.cwd,
              projectResolvedPath: verified.resolvedPath,
              deliveryDir,
            },
          });

          expect(outcome.status).toBe('completed');
          expect(outcome.output).toBe('artifact ready');
          expect(spawnedPid).toBeGreaterThan(0);
          // Process tree MUST already be dead at the moment collectDeliverySnapshot executes!
          expect(childAliveDuringSnapshotCollection).toBe(false);

          // Confirm delivery snapshot collected artifact.txt cleanly.
          expect(outcome.deliverySnapshot).toBeDefined();
          expect(outcome.deliverySnapshot?.files).toEqual([
            expect.objectContaining({ path: 'artifact.txt', content: 'delivered-by-child' }),
          ]);

          // Confirm unavailable driver & unknown driver are rejected cleanly without dying.
          const unavailOutcome = yield* executor.executeRun({
            runId: 'run-unavail',
            workId: 'w-unavail',
            projectId: 'p-1',
            threadId: 'th-proc',
            sessionId: 's-unavail',
            role: 'worker',
            executionConfig: { driverId: 'offline-driver' },
            prompt: 'hi',
            cwd: prepared.cwd,
          });
          expect(unavailOutcome.status).toBe('failed');
          expect(unavailOutcome.failure?.code).toBe('driver_unavailable');

          const unknownOutcome = yield* executor.executeRun({
            runId: 'run-unknown',
            workId: 'w-unknown',
            projectId: 'p-1',
            threadId: 'th-proc',
            sessionId: 's-unknown',
            role: 'worker',
            executionConfig: { driverId: 'does-not-exist' },
            prompt: 'hi',
            cwd: prepared.cwd,
          });
          expect(unknownOutcome.status).toBe('failed');
          expect(unknownOutcome.failure?.code).toBe('driver_not_found');
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.live('immediately wakes a semaphore-queued run on stopRun without launching driver or collecting snapshot', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'projects');
        const storageDir = join(baseDir, 'storage');
        const projectDir = join(rootDir, 'queued-stop');
        mkdirSync(projectDir, { recursive: true });

        const run1Started = yield* Deferred.make<void>();
        const releaseRun1 = yield* Deferred.make<void>();
        const launchedRuns: Array<string> = [];

        const driver = makeTestDriver('test', true, (req, callbacks) =>
          Effect.gen(function* () {
            launchedRuns.push(req.runId);
            yield* callbacks.onSessionOpened?.({ nativeSessionId: `ns-${req.runId}`, osPgid: null }) ?? Effect.void;
            yield* callbacks.onInputAccepted?.() ?? Effect.void;
            if (req.runId === 'run-holder') {
              yield* Deferred.succeed(run1Started, undefined);
              yield* Deferred.await(releaseRun1);
            }
            yield* callbacks.onTerminalOutput?.(`ok:${req.runId}`) ?? Effect.void;
            return { status: 'completed', output: `ok:${req.runId}`, nativeSessionId: `ns-${req.runId}`, osPgid: null };
          }),
        );

        const layer = makeExecutorLayer([rootDir], storageDir, [driver], 1);

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const wsManager = yield* WorkspaceManager;
          const verified = yield* wsManager.verifyAuthorizedDirectory(projectDir);
          const prepared = yield* wsManager.prepareThreadWorkspace({
            threadId: 'th-q',
            projectResolvedPath: verified.resolvedPath,
            isGit: false,
          });
          const delivery1 = yield* wsManager.prepareRunDeliveryDir('th-q', 'run-holder');
          const delivery2 = yield* wsManager.prepareRunDeliveryDir('th-q', 'run-queued');

          const f1 = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-holder',
              workId: 'w-1',
              projectId: 'p-1',
              threadId: 'th-q',
              sessionId: 's-1',
              role: 'worker',
              executionConfig: { driverId: 'test' },
              prompt: 'hold permit',
              workspace: {
                kind: prepared.kind,
                cwd: prepared.cwd,
                projectResolvedPath: verified.resolvedPath,
                deliveryDir: delivery1,
              },
            }),
          );
          yield* Deferred.await(run1Started);

          const f2 = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-queued',
              workId: 'w-2',
              projectId: 'p-1',
              threadId: 'th-q',
              sessionId: 's-2',
              role: 'worker',
              executionConfig: { driverId: 'test' },
              prompt: 'queued work',
              workspace: {
                kind: prepared.kind,
                cwd: prepared.cwd,
                projectResolvedPath: verified.resolvedPath,
                deliveryDir: delivery2,
              },
            }),
          );

          yield* Effect.sleep('30 millis');
          // Stop run-queued while run-holder is STILL holding the sole permit!
          expect(yield* executor.stopRun('run-queued')).toBe(true);

          // f2 MUST resolve immediately without waiting for releaseRun1!
          const out2 = yield* Fiber.join(f2);
          expect(out2.status).toBe('stopped');
          expect(out2.deliverySnapshot).toBeUndefined();
          expect(launchedRuns).toEqual(['run-holder']);

          // Release run-holder and verify semaphore permit count cleanly returns to 0.
          yield* Deferred.succeed(releaseRun1, undefined);
          const out1 = yield* Fiber.join(f1);
          expect(out1.status).toBe('completed');
          expect(yield* executor.activeRunCount).toBe(0);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.live(
    'always injects Worker AMADEUS_DELIVERY_DIR/identity env vars even without toolBaseUrl and propagates interruption',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const rootDir = join(baseDir, 'projects');
          const storageDir = join(baseDir, 'storage');
          const projectDir = join(rootDir, 'env-check');
          mkdirSync(projectDir, { recursive: true });

          let capturedEnv: Readonly<Record<string, string>> | undefined;
          const interruptReady = yield* Deferred.make<void>();
          let snapshotCalledOnInterrupt = false;

          const driver = makeTestDriver('test', true, (req, callbacks) =>
            Effect.gen(function* () {
              capturedEnv = req.env;
              yield* callbacks.onSessionOpened?.({ nativeSessionId: `ns-${req.runId}`, osPgid: null }) ?? Effect.void;
              yield* callbacks.onInputAccepted?.() ?? Effect.void;
              if (req.runId === 'run-interrupt') {
                yield* Deferred.succeed(interruptReady, undefined);
                return yield* Effect.never;
              }
              yield* callbacks.onTerminalOutput?.('done') ?? Effect.void;
              return { status: 'completed', output: 'done', nativeSessionId: `ns-${req.runId}`, osPgid: null };
            }),
          );

          const base = Layer.mergeAll(
            ProcessSupervisor.layer,
            ToolTokenRegistry.layer,
            DriverRegistry.makeLayer([driver]),
          );
          const realWorkspace = WorkspaceManager.makeLayer({
            authorizedRoots: [rootDir],
            workspaceStorageRoot: storageDir,
          }).pipe(Layer.provide(base));
          const spiedWorkspace = Layer.effect(
            WorkspaceManager,
            Effect.gen(function* () {
              const inner = yield* WorkspaceManager;
              return WorkspaceManager.of({
                ...inner,
                collectDeliverySnapshot: (input) =>
                  Effect.gen(function* () {
                    if (input.deliveryDir?.includes('run-interrupt')) {
                      snapshotCalledOnInterrupt = true;
                    }
                    return yield* inner.collectDeliverySnapshot(input);
                  }),
              });
            }),
          ).pipe(Layer.provide(realWorkspace));
          const layer = Executor.makeLayer({ maxConcurrent: 2 }).pipe(
            Layer.provideMerge(Layer.mergeAll(base, spiedWorkspace)),
          );

          yield* Effect.gen(function* () {
            const executor = yield* Executor;
            const wsManager = yield* WorkspaceManager;
            const verified = yield* wsManager.verifyAuthorizedDirectory(projectDir);
            const prepared = yield* wsManager.prepareThreadWorkspace({
              threadId: 'th-env',
              projectResolvedPath: verified.resolvedPath,
              isGit: false,
            });
            const delivery1 = yield* wsManager.prepareRunDeliveryDir('th-env', 'run-env');
            const delivery2 = yield* wsManager.prepareRunDeliveryDir('th-env', 'run-interrupt');

            const outcome = yield* executor.executeRun({
              runId: 'run-env',
              workId: 'w-env',
              projectId: 'p-env',
              threadId: 'th-env',
              sessionId: 's-env',
              role: 'worker',
              executionConfig: { driverId: 'test' },
              prompt: 'check env',
              workspace: {
                kind: prepared.kind,
                cwd: prepared.cwd,
                projectResolvedPath: verified.resolvedPath,
                deliveryDir: delivery1,
              },
            });
            expect(outcome.status).toBe('completed');
            expect(capturedEnv?.['AMADEUS_DELIVERY_DIR']).toBe(delivery1);
            expect(capturedEnv?.['AMADEUS_RUN_ID']).toBe('run-env');
            expect(capturedEnv?.['AMADEUS_THREAD_ID']).toBe('th-env');
            expect(capturedEnv?.['AMADEUS_PROJECT_ID']).toBe('p-env');
            expect(capturedEnv?.['AMADEUS_API_BASE_URL']).toBeUndefined();
            expect(capturedEnv?.['AMADEUS_TOOL_TOKEN']).toBeUndefined();

            // External fiber interruption propagates cleanly and does NOT collect a delivery snapshot.
            const fiber = yield* Effect.forkChild(
              executor.executeRun({
                runId: 'run-interrupt',
                workId: 'w-int',
                projectId: 'p-env',
                threadId: 'th-env',
                sessionId: 's-int',
                role: 'worker',
                executionConfig: { driverId: 'test' },
                prompt: 'forever',
                workspace: {
                  kind: prepared.kind,
                  cwd: prepared.cwd,
                  projectResolvedPath: verified.resolvedPath,
                  deliveryDir: delivery2,
                },
              }),
            );
            yield* Deferred.await(interruptReady);
            yield* Fiber.interrupt(fiber);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              expect(Cause.hasInterrupts(exit.cause)).toBe(true);
            }
            expect(snapshotCalledOnInterrupt).toBe(false);
            expect(yield* executor.activeRunCount).toBe(0);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.live('retains run lock and retries cleanup until stubborn tracked process trees confirm empty', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'projects');
        const storageDir = join(baseDir, 'storage');
        const projectDir = join(rootDir, 'stubborn');
        mkdirSync(projectDir, { recursive: true });

        let treeAlive = true;
        let terminateAttempts = 0;
        let finalized = false;
        let snapshotCollectedWhileAlive: boolean | undefined;
        const retryReached = yield* Deferred.make<void>();

        const stubbornDriver = makeTestDriver('stubborn-driver', true, (_req, callbacks) =>
          Effect.gen(function* () {
            const tracker = yield* ActiveProcessTracker;
            expect(tracker).toBeDefined();

            const entry: TrackedProcessEntry = {
              pid: 424242,
              pgid: null,
              isTreeEmpty: Effect.sync(() => !treeAlive),
              terminate: () =>
                Effect.gen(function* () {
                  terminateAttempts += 1;
                  if (terminateAttempts >= 2) {
                    yield* Deferred.succeed(retryReached, undefined);
                  }
                  if (treeAlive) {
                    return yield* new ProcessSupervisorError({
                      reason: 'terminate_failed',
                      message: 'stubborn process refused to exit yet',
                    });
                  }
                }),
              finalizeResources: () => {
                finalized = true;
              },
            };

            yield* Effect.acquireRelease(
              Effect.sync(() => {
                tracker?.register(entry);
              }),
              () =>
                Effect.sync(() => {
                  // Simulate Scope finalizer termination timeout!
                  terminateAttempts += 1;
                  tracker?.recordTerminationFailure(
                    entry,
                    new ProcessSupervisorError({
                      reason: 'terminate_failed',
                      message: 'initial scope termination timed out',
                    }),
                  );
                }),
            );

            yield* callbacks.onSessionOpened?.({ nativeSessionId: 'ns-stubborn', osPgid: null }) ?? Effect.void;
            yield* callbacks.onInputAccepted?.() ?? Effect.void;
            yield* callbacks.onTerminalOutput?.('reply before cleanup') ?? Effect.void;
            return {
              status: 'completed',
              output: 'reply before cleanup',
              nativeSessionId: 'ns-stubborn',
              osPgid: null,
            };
          }),
        );

        const base = Layer.mergeAll(
          ProcessSupervisor.layer,
          ToolTokenRegistry.layer,
          DriverRegistry.makeLayer([stubbornDriver]),
        );
        const realWorkspace = WorkspaceManager.makeLayer({
          authorizedRoots: [rootDir],
          workspaceStorageRoot: storageDir,
        }).pipe(Layer.provide(base));
        const spiedWorkspace = Layer.effect(
          WorkspaceManager,
          Effect.gen(function* () {
            const inner = yield* WorkspaceManager;
            return WorkspaceManager.of({
              ...inner,
              collectDeliverySnapshot: (input) =>
                Effect.gen(function* () {
                  snapshotCollectedWhileAlive = treeAlive;
                  return yield* inner.collectDeliverySnapshot(input);
                }),
            });
          }),
        ).pipe(Layer.provide(realWorkspace));
        const layer = Executor.makeLayer({
          maxConcurrent: 1,
          toolBaseUrl: 'http://127.0.0.1:4100',
          cleanupRetryIntervalMs: 25,
        }).pipe(Layer.provideMerge(Layer.mergeAll(base, spiedWorkspace)));

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const wsManager = yield* WorkspaceManager;
          const verified = yield* wsManager.verifyAuthorizedDirectory(projectDir);
          const prepared = yield* wsManager.prepareThreadWorkspace({
            threadId: 'th-stubborn',
            projectResolvedPath: verified.resolvedPath,
            isGit: false,
          });
          const deliveryDir = yield* wsManager.prepareRunDeliveryDir('th-stubborn', 'run-stubborn');

          const runFiber = yield* Effect.forkChild(
            executor.executeRun({
              runId: 'run-stubborn',
              workId: 'w-stubborn',
              projectId: 'p-1',
              threadId: 'th-stubborn',
              sessionId: 's-stubborn',
              role: 'worker',
              executionConfig: { driverId: 'stubborn-driver' },
              prompt: 'work',
              workspace: {
                kind: prepared.kind,
                cwd: prepared.cwd,
                projectResolvedPath: verified.resolvedPath,
                deliveryDir,
              },
            }),
          );

          // Wait deterministically until Executor has entered its cleanup retry loop while treeAlive === true.
          yield* Deferred.await(retryReached);
          yield* Effect.sleep('40 millis');
          // Run MUST still be blocked (holding workspace/semaphore), NOT returned prematurely!
          expect(runFiber.pollUnsafe()).toBeUndefined();
          expect(terminateAttempts).toBeGreaterThanOrEqual(2);
          expect(finalized).toBe(false);
          expect(snapshotCollectedWhileAlive).toBeUndefined();

          // Now let the stubborn process exit; retry loop must confirm emptiness, finalize, and complete!
          treeAlive = false;
          const outcome = yield* Fiber.join(runFiber);
          expect(outcome.status).toBe('completed');
          expect(outcome.output).toBe('reply before cleanup');
          expect(finalized).toBe(true);
          expect(snapshotCollectedWhileAlive).toBe(false);
          expect(yield* executor.activeRunCount).toBe(0);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );
});
