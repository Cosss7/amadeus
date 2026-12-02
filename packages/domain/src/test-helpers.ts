import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverCatalogEntry } from '@amadeus/contract';
import { FakeDriverController, makeFakeDriver } from '@amadeus/drivers';
import {
  DriverError,
  DriverRegistry,
  Executor,
  ProcessSupervisor,
  ToolTokenRegistry,
  WorkspaceManager,
  type Driver,
  type DriverRole,
} from '@amadeus/execution';
import { SqliteClient } from '@effect/sql-sqlite-node';
import { Context, Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { CollaborationService } from './collaboration.ts';
import { DEFAULT_SCHEDULER_CONFIG, SchedulerConfig, type SchedulerConfigOptions } from './config.ts';
import { AMADEUS_SCHEMA_STATEMENTS } from './db/schema.ts';
import { AmadeusDb } from './db/transactor.ts';
import { ViewChangeBus } from './db/view-changes.ts';
import { RunMentionTargets, RunMentionTargetsStore } from './run-targets.ts';
import { Scheduler, SchedulerWakeupLive } from './scheduler.ts';

export function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'amadeus-domain-test-')))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

export function makeInMemoryDbLayer() {
  const sqliteLayer = Layer.effectContext(
    Effect.gen(function* () {
      const client = yield* SqliteClient.make({
        filename: ':memory:',
        disableWAL: true,
      });
      yield* client.unsafe('PRAGMA foreign_keys = ON').unprepared;
      for (const stmt of AMADEUS_SCHEMA_STATEMENTS) {
        yield* client.unsafe(stmt).unprepared;
      }
      return Context.make(SqliteClient.SqliteClient, client).pipe(Context.add(SqlClient.SqlClient, client));
    }),
  ).pipe(Layer.provide(Reactivity.layer));

  return AmadeusDb.layer.pipe(Layer.provideMerge(Layer.mergeAll(sqliteLayer, ViewChangeBus.layer)));
}

export function makeUnavailableDriver(id: string, reason = `Driver "${id}" is currently unavailable`): Driver {
  const entry: DriverCatalogEntry = {
    id,
    defaultName: id,
    available: false,
    reason,
  };
  return {
    id,
    defaultName: id,
    probe: Effect.succeed({ available: false, worker: entry, router: entry }),
    catalog: (_role: DriverRole) => entry,
    validateConfig: () =>
      Effect.fail(
        new DriverError({
          code: 'driver_unavailable',
          phase: 'prepare',
          message: reason,
        }),
      ),
    executeTurn: () =>
      Effect.fail(
        new DriverError({
          code: 'driver_unavailable',
          phase: 'prepare',
          message: reason,
        }),
      ),
  };
}

export interface DomainTestEnvOptions {
  readonly baseDir: string;
  readonly controller?: FakeDriverController | undefined;
  readonly extraDrivers?: ReadonlyArray<Driver> | undefined;
  readonly driversOverride?: ReadonlyArray<Driver> | undefined;
  readonly maxConcurrent?: number | undefined;
  readonly schedulerConfig?: Partial<SchedulerConfigOptions> | undefined;
  readonly wrapWorkspaceManager?: ((wm: WorkspaceManager['Service']) => WorkspaceManager['Service']) | undefined;
}

export function makeDomainTestEnv(options: DomainTestEnvOptions) {
  const projectsRoot = join(options.baseDir, 'projects');
  const storageRoot = join(options.baseDir, 'storage');
  mkdirSync(projectsRoot, { recursive: true });
  mkdirSync(storageRoot, { recursive: true });

  const controller = options.controller ?? new FakeDriverController();
  const drivers: ReadonlyArray<Driver> = options.driversOverride ?? [
    makeFakeDriver(controller),
    ...(options.extraDrivers ?? []),
  ];

  const schedulerConfig: SchedulerConfigOptions = {
    ...DEFAULT_SCHEDULER_CONFIG,
    ...options.schedulerConfig,
  };
  const targetsStore = new RunMentionTargetsStore();

  const dbLayer = makeInMemoryDbLayer();
  const configLayer = Layer.mergeAll(
    Layer.succeed(SchedulerConfig, schedulerConfig),
    Layer.succeed(RunMentionTargets, targetsStore),
  );
  const execBase = Layer.mergeAll(ProcessSupervisor.layer, ToolTokenRegistry.layer, DriverRegistry.makeLayer(drivers));
  const baseWorkspaceLayer = WorkspaceManager.makeLayer({
    authorizedRoots: [projectsRoot],
    workspaceStorageRoot: storageRoot,
  }).pipe(Layer.provide(execBase));
  const workspaceLayer =
    options.wrapWorkspaceManager !== undefined
      ? Layer.effect(
          WorkspaceManager,
          Effect.map(WorkspaceManager, (wm) => WorkspaceManager.of(options.wrapWorkspaceManager!(wm))),
        ).pipe(Layer.provide(baseWorkspaceLayer))
      : baseWorkspaceLayer;
  const executorLayer = Executor.makeLayer({
    maxConcurrent: options.maxConcurrent ?? 4,
    toolBaseUrl: 'http://127.0.0.1:4100',
  }).pipe(Layer.provideMerge(Layer.mergeAll(execBase, workspaceLayer)));

  const baseDeps = Layer.mergeAll(dbLayer, configLayer, executorLayer);

  const schedulerLayer = Scheduler.layer.pipe(Layer.provideMerge(baseDeps));
  const wakeupLayer = SchedulerWakeupLive.pipe(Layer.provideMerge(schedulerLayer));
  const fullLayer = CollaborationService.layer.pipe(Layer.provideMerge(wakeupLayer));

  return {
    projectsRoot,
    storageRoot,
    controller,
    layer: fullLayer,
  };
}

export const waitForCondition = <E, R>(
  check: Effect.Effect<boolean, E, R>,
  options?: { readonly maxAttempts?: number | undefined; readonly intervalMs?: number | undefined },
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const maxAttempts = options?.maxAttempts ?? 100;
    const intervalMs = options?.intervalMs ?? 15;
    for (let i = 0; i < maxAttempts; i++) {
      if (yield* check) {
        return;
      }
      yield* Effect.sleep(`${intervalMs} millis`);
    }
    throw new Error(`Condition was not satisfied within ${maxAttempts * intervalMs}ms`);
  });
