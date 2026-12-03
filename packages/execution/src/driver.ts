import type {
  AgentExecutionConfig,
  DriverCatalogEntry,
  RouterToolInput,
  RouterToolResponse,
  WorkerPostInput,
  WorkerPostResponse,
  WorkerReadThreadQuery,
  WorkerReadThreadResponse,
} from '@amadeus/contract';
import { Context, Deferred, Effect, Layer, Schema, Scope } from 'effect';
import type { ProcessGroupIdentity } from './process-supervisor.ts';

export type DriverRole = 'worker' | 'router';

export type WorkerCollaborationMode = 'cli' | 'dynamic_tools';

export type DriverErrorCode =
  | 'driver_not_found'
  | 'driver_unavailable'
  | 'invalid_config'
  | 'session_open_failed'
  | 'turn_failed'
  | 'stopped'
  | 'protocol_error'
  | 'timeout';

export type DriverPhase = 'prepare' | 'submit' | 'observe' | 'cleanup' | 'stop' | 'execute';

export class DriverError extends Schema.TaggedError<DriverError>()('DriverError', {
  code: Schema.Literals([
    'driver_not_found',
    'driver_unavailable',
    'invalid_config',
    'session_open_failed',
    'turn_failed',
    'stopped',
    'protocol_error',
    'timeout',
  ]),
  message: Schema.String,
  phase: Schema.Literals(['prepare', 'submit', 'observe', 'cleanup', 'stop', 'execute']),
  nativeSessionId: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface DriverProbeResult {
  readonly available: boolean;
  readonly worker: DriverCatalogEntry;
  readonly router: DriverCatalogEntry;
}

export interface DriverProcessSpawnedInfo {
  readonly osPgid: number | null;
  readonly osProcessIdentity: ProcessGroupIdentity | null;
}

export interface DriverSessionOpenedInfo {
  readonly nativeSessionId: string;
  readonly osPgid: number | null;
  readonly osProcessIdentity?: ProcessGroupIdentity | null | undefined;
}

export interface DriverRunCallbacks {
  readonly onProcessSpawned?: ((info: DriverProcessSpawnedInfo) => Effect.Effect<void>) | undefined;
  readonly onSessionOpened?: ((info: DriverSessionOpenedInfo) => Effect.Effect<void>) | undefined;
  readonly onInputAccepted?: (() => Effect.Effect<void>) | undefined;
  readonly onTerminalOutput?: ((output: string) => Effect.Effect<void>) | undefined;
}

export type RouterToolInvoker = (
  input: RouterToolInput,
  operationId?: string,
) => Effect.Effect<RouterToolResponse, DriverError>;

export type WorkerToolInput =
  ({ readonly action: 'post' } & WorkerPostInput) | ({ readonly action: 'read_thread' } & WorkerReadThreadQuery);

export type WorkerToolInvoker = (
  input: WorkerToolInput,
) => Effect.Effect<WorkerPostResponse | WorkerReadThreadResponse, DriverError>;

export interface DriverTurnRequest {
  readonly runId: string;
  readonly role: DriverRole;
  readonly logicalSessionId: string;
  readonly threadId?: string | undefined;
  readonly cwd: string;
  readonly prompt: string;
  readonly executionConfig: AgentExecutionConfig;
  readonly nativeSessionId?: string | undefined;
  readonly toolEndpoint?: string | undefined;
  readonly toolCredential?: string | undefined;
  readonly workerBinDir?: string | undefined;
  readonly routerToolInvoker?: RouterToolInvoker | undefined;
  readonly workerToolInvoker?: WorkerToolInvoker | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface DriverTurnOutcome {
  readonly status: 'completed' | 'stopped';
  readonly output?: string | undefined;
  readonly nativeSessionId?: string | undefined;
  readonly osPgid: number | null;
}

export interface ValidateConfigOptions {
  readonly allowLegacyProfile?: boolean | undefined;
}

export interface Driver {
  readonly id: string;
  readonly defaultName: string;
  readonly workerCollaborationMode?: WorkerCollaborationMode | undefined;
  readonly probe: Effect.Effect<DriverProbeResult>;
  readonly catalog: (role: DriverRole) => DriverCatalogEntry;
  readonly validateConfig: (
    role: DriverRole,
    config: AgentExecutionConfig,
    options?: ValidateConfigOptions,
  ) => Effect.Effect<void, DriverError>;
  readonly executeTurn: (
    request: DriverTurnRequest,
    callbacks: DriverRunCallbacks,
    stopSignal: Deferred.Deferred<void>,
  ) => Effect.Effect<DriverTurnOutcome, DriverError, Scope.Scope>;
}

export class DriverRegistry extends Context.Service<
  DriverRegistry,
  {
    readonly get: (driverId: string) => Effect.Effect<Driver, DriverError>;
    readonly catalog: (role: DriverRole) => ReadonlyArray<DriverCatalogEntry>;
    readonly isAvailable: (driverId: string, role: DriverRole) => boolean;
    readonly validateConfig: (
      role: DriverRole,
      config: AgentExecutionConfig,
      options?: ValidateConfigOptions,
    ) => Effect.Effect<void, DriverError>;
    readonly workerCollaborationMode?: ((driverId: string) => WorkerCollaborationMode) | undefined;
  }
>()('@amadeus/execution/DriverRegistry') {
  static make(drivers: ReadonlyArray<Driver>): Effect.Effect<DriverRegistry['Service']> {
    return Effect.gen(function* () {
      const driverMap = new Map<string, Driver>();
      const orderedIds: Array<string> = [];
      const probeResults = new Map<string, DriverProbeResult>();

      for (const driver of drivers) {
        if (!driverMap.has(driver.id)) {
          orderedIds.push(driver.id);
        }
        driverMap.set(driver.id, driver);
      }

      const probes = yield* Effect.all(
        orderedIds.map((id) => driverMap.get(id)!.probe.pipe(Effect.map((result) => [id, result] as const))),
        { concurrency: 'unbounded' },
      );

      for (const [id, result] of probes) {
        probeResults.set(id, result);
      }

      const get = Effect.fn('DriverRegistry.get')(function* (driverId: string): Effect.fn.Return<Driver, DriverError> {
        const driver = driverMap.get(driverId);
        if (driver === undefined) {
          return yield* new DriverError({
            code: 'driver_not_found',
            phase: 'prepare',
            message: `Unknown driver "${driverId}"`,
          });
        }
        return driver;
      });

      const catalog = (role: DriverRole): ReadonlyArray<DriverCatalogEntry> =>
        orderedIds.map((id) => {
          const probed = probeResults.get(id);
          if (probed !== undefined) {
            return role === 'router' ? probed.router : probed.worker;
          }
          return driverMap.get(id)!.catalog(role);
        });

      const isAvailable = (driverId: string, role: DriverRole): boolean => {
        const probed = probeResults.get(driverId);
        if (probed !== undefined) {
          return role === 'router' ? probed.router.available : probed.worker.available;
        }
        const driver = driverMap.get(driverId);
        return driver !== undefined ? driver.catalog(role).available : false;
      };

      const validateConfig = Effect.fn('DriverRegistry.validateConfig')(function* (
        role: DriverRole,
        config: AgentExecutionConfig,
        options?: ValidateConfigOptions,
      ): Effect.fn.Return<void, DriverError> {
        const driver = yield* get(config.driverId);
        if (!isAvailable(driver.id, role)) {
          const entry = role === 'router' ? probeResults.get(driver.id)?.router : probeResults.get(driver.id)?.worker;
          const reason = entry?.reason || `Driver "${driver.id}" is unavailable`;
          return yield* new DriverError({
            code: 'driver_unavailable',
            phase: 'prepare',
            message: reason,
          });
        }
        yield* driver.validateConfig(role, config, options);
      });

      const workerCollaborationMode = (driverId: string): WorkerCollaborationMode =>
        driverMap.get(driverId)?.workerCollaborationMode ?? 'cli';

      return DriverRegistry.of({
        get,
        catalog,
        isAvailable,
        validateConfig,
        workerCollaborationMode,
      });
    });
  }

  static makeLayer(drivers: ReadonlyArray<Driver>): Layer.Layer<DriverRegistry> {
    return Layer.effect(DriverRegistry, DriverRegistry.make(drivers));
  }
}
