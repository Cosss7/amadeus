import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  CollaborationService,
  DEFAULT_SCHEDULER_CONFIG,
  RunMentionTargets,
  RunMentionTargetsStore,
  runStartupRecovery,
  Scheduler,
  SchedulerConfig,
  SchedulerWakeupLive,
  type RecoveryReport,
  type SchedulerConfigOptions,
} from '@amadeus/domain';
import { DriverRegistryLive, type FakeDriverController } from '@amadeus/drivers';
import {
  Executor,
  ExecutorConfig,
  ProcessSupervisor,
  ToolTokenRegistry,
  WorkspaceManager,
  WorkspaceManagerConfig,
} from '@amadeus/execution';
import { NodeHttpServer } from '@effect/platform-node';
import { Context, Deferred, Effect, Exit, Layer, Schema, Scope } from 'effect';
import { formatLoopbackOrigin, loadServerConfig, type ServerConfig } from './config.ts';
import { AmadeusDbLive } from './db/sqlite.ts';
import { buildAmadeusHttpEffect } from './http.ts';

export class DaemonError extends Schema.TaggedError<DaemonError>()('DaemonError', {
  code: Schema.Literals([
    'config_error',
    'database_error',
    'workspace_error',
    'driver_error',
    'http_bind_error',
    'startup_failed',
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface DaemonHandle {
  readonly baseUrl: string;
  readonly host: string;
  readonly port: number;
  readonly pid: number;
  readonly recovery: RecoveryReport;
  readonly stop: Effect.Effect<void>;
}

export interface StartDaemonOptions {
  readonly config?: ServerConfig | undefined;
  readonly configFile?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fakeController?: FakeDriverController | undefined;
  readonly schedulerConfig?: Partial<SchedulerConfigOptions> | undefined;
  readonly sseKeepaliveMs?: number | undefined;
  readonly httpShutdownGraceMs?: number | undefined;
}

export interface RunManagedDaemonOptions {
  readonly configFile?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly managed?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdout?: NodeJS.WritableStream | undefined;
  readonly onReady?: ((handle: DaemonHandle) => void) | undefined;
}

function extractErrorMessage(error: unknown): string {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      const msg = current.message.trim();
      if (msg.length > 0) {
        return msg;
      }
      if ('cause' in current && current.cause !== undefined) {
        current = current.cause;
        continue;
      }
      return current.name || String(current);
    }
    if (typeof current === 'object' && 'message' in current && typeof current.message === 'string') {
      const msg = current.message.trim();
      if (msg.length > 0) {
        return msg;
      }
      if ('cause' in current && current.cause !== undefined) {
        current = current.cause;
        continue;
      }
    }
    return String(current);
  }
  return 'Unknown error';
}

function mapStartupError(code: DaemonError['code'], prefix: string): (error: unknown) => DaemonError {
  return (error) =>
    new DaemonError({
      code,
      message: `${prefix}: ${extractErrorMessage(error)}`,
      cause: error,
    });
}

export const startDaemon = Effect.fn('Daemon.start')(function* (
  options: StartDaemonOptions = {},
): Effect.fn.Return<DaemonHandle, DaemonError, Scope.Scope> {
  // 1. Load/use ServerConfig.
  const config =
    options.config ??
    (yield* loadServerConfig({
      configFile: options.configFile,
      cwd: options.cwd,
      env: options.env,
    }).pipe(Effect.mapError(mapStartupError('config_error', 'Failed to load server configuration'))));

  const parentScope = yield* Scope.Scope;
  const daemonScope = yield* Scope.fork(parentScope);

  const setup = Effect.gen(function* () {
    // Dynamic toolBaseUrl holder: Executor reads config.toolBaseUrl on each executeRun,
    // and we populate it immediately after HTTP bind and BEFORE Scheduler.start.
    let boundBaseUrl: string | undefined;
    let boundPort: number | undefined;
    let daemonShuttingDown = false;

    // 2. Open SQLite DB (exclusive lock + schema init) + ViewChangeBus.
    const dbLayer = AmadeusDbLive({ filename: config.database });

    // 3. Build core runtime services (ProcessSupervisor, WorkspaceManager, DriverRegistry,
    //    ToolTokenRegistry, Executor, Scheduler, CollaborationService).
    const processSupervisorLayer = ProcessSupervisor.layer;

    const workspaceManagerLayer = WorkspaceManager.layer.pipe(
      Layer.provide(
        Layer.succeed(WorkspaceManagerConfig, {
          authorizedRoots: config.execution.roots,
          workspaceStorageRoot: config.execution.workspaceRoot,
          gitBin: config.execution.gitBin,
        }),
      ),
      Layer.provide(processSupervisorLayer),
    );

    const driverRegistryLayer = DriverRegistryLive({
      disableAutoDiscovery: config.drivers.disableAutoDiscovery,
      enableFakeDriver: config.drivers.enableFakeDriver,
      ...(options.fakeController !== undefined ? { fakeController: options.fakeController } : {}),
      routerHistoryRoot: join(config.execution.workspaceRoot, 'router-history'),
      dsh: {
        ...config.drivers.dsh,
        configDir: config.configDir,
        workingDir: config.cwd,
        env: config.env,
        disableAutoDiscovery: config.drivers.disableAutoDiscovery,
      },
      codex: {
        ...config.drivers.codex,
        configDir: config.configDir,
        workingDir: config.cwd,
        env: config.env,
        disableAutoDiscovery: config.drivers.disableAutoDiscovery,
      },
    }).pipe(Layer.provide(processSupervisorLayer));

    const toolTokenLayer = ToolTokenRegistry.layer;
    const runTargetsLayer = Layer.succeed(RunMentionTargets, new RunMentionTargetsStore());

    const executorConfigObj = {
      maxConcurrent: config.execution.maxConcurrent,
      get toolBaseUrl(): string | undefined {
        return boundBaseUrl;
      },
    };

    const foundationLayer = Layer.mergeAll(
      dbLayer,
      processSupervisorLayer,
      workspaceManagerLayer,
      driverRegistryLayer,
      toolTokenLayer,
      runTargetsLayer,
      NodeHttpServer.layerHttpServices,
    );

    const executorLayer = Executor.layer.pipe(
      Layer.provide(Layer.succeed(ExecutorConfig, executorConfigObj)),
      Layer.provideMerge(foundationLayer),
    );

    const mergedSchedulerConfig: SchedulerConfigOptions = {
      ...DEFAULT_SCHEDULER_CONFIG,
      ...options.schedulerConfig,
    };

    const schedulerLayer = Scheduler.layer.pipe(
      Layer.provide(Layer.succeed(SchedulerConfig, mergedSchedulerConfig)),
      Layer.provideMerge(executorLayer),
    );

    const collaborationLayer = CollaborationService.layer.pipe(
      Layer.provide(SchedulerWakeupLive),
      Layer.provide(Layer.succeed(SchedulerConfig, mergedSchedulerConfig)),
      Layer.provideMerge(schedulerLayer),
    );

    const serviceContext = yield* Layer.buildWithScope(collaborationLayer, daemonScope).pipe(
      Effect.mapError((error) => {
        if (error._tag === 'DatabaseError') {
          return mapStartupError('database_error', 'Failed to initialize SQLite database')(error);
        }
        if (error._tag === 'WorkspaceError') {
          return mapStartupError('workspace_error', 'Failed to initialize WorkspaceManager')(error);
        }
        return mapStartupError('driver_error', 'Failed to initialize DriverRegistry')(error);
      }),
    );

    // 4. Run startup recovery synchronously BEFORE binding HTTP and BEFORE starting Scheduler!
    const recovery = yield* runStartupRecovery.pipe(Effect.provide(serviceContext));

    // 5. Build HTTP application and bind Node HTTP server on configured loopback host & port.
    const sseShutdownSignal = yield* Deferred.make<void>();

    const httpEffect = yield* buildAmadeusHttpEffect({
      webDistDir: config.webDistDir,
      sseKeepaliveMs: options.sseKeepaliveMs,
      sseShutdownSignal,
      getBoundPort: () => boundPort,
      isShuttingDown: () => daemonShuttingDown,
    }).pipe(Effect.provide(serviceContext), Effect.provideService(Scope.Scope, daemonScope));

    const nodeHttpServer = createServer();

    const httpServer = yield* NodeHttpServer.make(() => nodeHttpServer, {
      host: config.host,
      port: config.port,
      gracefulShutdownTimeout: '2 seconds',
    }).pipe(
      Effect.provideService(Scope.Scope, daemonScope),
      Effect.mapError(mapStartupError('http_bind_error', `Failed to bind HTTP server on ${config.addr}`)),
    );

    if (httpServer.address._tag !== 'InetAddressV4' && httpServer.address._tag !== 'InetAddressV6') {
      return yield* new DaemonError({
        code: 'http_bind_error',
        message: 'Expected TCP InetAddress after binding Node HTTP server',
      });
    }

    boundPort = httpServer.address.port;
    const baseUrl = formatLoopbackOrigin(config.host, boundPort);
    boundBaseUrl = baseUrl;

    // Attach HTTP effect to server inside daemonScope.
    yield* httpServer
      .serve(httpEffect)
      .pipe(Effect.provide(serviceContext), Effect.provideService(Scope.Scope, daemonScope));

    // 6. Start Scheduler ONLY after startup recovery and HTTP bind succeed!
    const scheduler = Context.get(serviceContext, Scheduler);
    yield* scheduler.start.pipe(Effect.provideService(Scope.Scope, daemonScope));

    // 7. Register deterministic ordered shutdown finalizer LAST so on LIFO teardown it runs FIRST:
    //    (a) mark daemonShuttingDown, pause scheduler, and close SSE streams while keeping loopback
    //        /internal/tools/* reachable for in-flight Runs,
    //    (b) actively abort in-flight runs and settle them to interrupted + released_at while SQLite is still open,
    //    (c) close Node HTTP server with tight grace period,
    //    (d) let remaining daemonScope finalizers close NodeHttpServer handlers, drivers, workspaces, and SQLite LAST.
    const httpShutdownGraceMs = Math.max(50, Math.floor(options.httpShutdownGraceMs ?? 1_000));
    const closeNodeHttpWithGrace = Effect.gen(function* () {
      yield* Deferred.succeed(sseShutdownSignal, undefined).pipe(Effect.asVoid);

      if (!nodeHttpServer.listening) {
        return;
      }

      const closedDeferred = yield* Deferred.make<void>();
      yield* Effect.sync(() => {
        nodeHttpServer.close(() => {
          Deferred.doneUnsafe(closedDeferred, Exit.void);
        });
        nodeHttpServer.closeIdleConnections?.();
      });

      const closedInTime = yield* Deferred.await(closedDeferred).pipe(
        Effect.as(true),
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: `${httpShutdownGraceMs} millis`,
          orElse: () => Effect.succeed(false),
        }),
      );

      if (!closedInTime) {
        yield* Effect.sync(() => {
          nodeHttpServer.closeAllConnections?.();
        });
        yield* Deferred.await(closedDeferred).pipe(
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: '1 second',
            orElse: () => Effect.void,
          }),
        );
      }
    });

    yield* Scope.addFinalizer(
      daemonScope,
      Effect.gen(function* () {
        daemonShuttingDown = true;
        yield* scheduler.pause;
        yield* Deferred.succeed(sseShutdownSignal, undefined).pipe(Effect.asVoid);
        yield* scheduler.shutdown({ timeoutMs: 6_000 });
        yield* closeNodeHttpWithGrace;
      }),
    );

    return {
      baseUrl,
      host: config.host,
      port: boundPort,
      pid: process.pid,
      recovery,
      stop: Scope.close(daemonScope, Exit.void),
    } satisfies DaemonHandle;
  });

  // Immediately close daemonScope if any startup step fails while parentScope remains open.
  return yield* setup.pipe(Effect.onError((cause) => Scope.close(daemonScope, Exit.failCause(cause))));
});

interface ManagedHandshakeController {
  readonly ackDeferred: Deferred.Deferred<'acked' | 'eof'>;
  readonly eofDeferred: Deferred.Deferred<void>;
  readonly dispose: () => void;
}

function isStreamEndedOrDestroyed(stream: NodeJS.ReadableStream): boolean {
  const s = stream as { readonly readableEnded?: boolean; readonly destroyed?: boolean };
  return s.readableEnded === true || s.destroyed === true;
}

function attachManagedStdinController(stdin: NodeJS.ReadableStream): ManagedHandshakeController {
  const ackDeferred = Deferred.makeUnsafe<'acked' | 'eof'>();
  const eofDeferred = Deferred.makeUnsafe<void>();

  let acked = false;
  let eof = false;

  const markEof = () => {
    if (eof) {
      return;
    }
    eof = true;
    if (!acked) {
      Deferred.doneUnsafe(ackDeferred, Exit.succeed('eof'));
    }
    Deferred.doneUnsafe(eofDeferred, Exit.void);
  };

  if (isStreamEndedOrDestroyed(stdin)) {
    markEof();
    return {
      ackDeferred,
      eofDeferred,
      dispose: () => {
        (stdin as { unref?: () => void }).unref?.();
      },
    };
  }

  const onData = (chunk: string | Buffer) => {
    if (acked) {
      return;
    }
    const hasNewline = typeof chunk === 'string' ? chunk.includes('\n') : chunk.includes(0x0a);
    if (hasNewline) {
      acked = true;
      Deferred.doneUnsafe(ackDeferred, Exit.succeed('acked'));
    }
  };

  const onEndOrClose = () => {
    markEof();
  };

  stdin.on('data', onData);
  stdin.on('end', onEndOrClose);
  stdin.on('close', onEndOrClose);
  stdin.on('error', onEndOrClose);
  stdin.resume();

  return {
    ackDeferred,
    eofDeferred,
    dispose: () => {
      stdin.off('data', onData);
      stdin.off('end', onEndOrClose);
      stdin.off('close', onEndOrClose);
      stdin.off('error', onEndOrClose);
      stdin.pause();
      (stdin as { unref?: () => void }).unref?.();
    },
  };
}

function writeStdoutLine(stdout: NodeJS.WritableStream, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stdout.write(`${line}\n`, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

export const runManagedDaemon = Effect.fn('Daemon.runManaged')(function* (
  options: RunManagedDaemonOptions = {},
): Effect.fn.Return<void, DaemonError> {
  const config = yield* loadServerConfig({
    configFile: options.configFile,
    cwd: options.cwd,
    env: options.env,
  }).pipe(Effect.mapError(mapStartupError('config_error', 'Failed to load server configuration')));

  const managed = options.managed === true;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  const signalDeferred = yield* Deferred.make<void>();
  let signalCount = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    signalCount += 1;
    if (signalCount === 1) {
      Deferred.doneUnsafe(signalDeferred, Exit.void);
      return;
    }
    // Second SIGINT/SIGTERM forces immediate exit rather than swallowing repeated Ctrl+C.
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const stdinController = managed ? attachManagedStdinController(stdin) : undefined;

  return yield* Effect.gen(function* () {
    if (managed && stdinController !== undefined) {
      // Print configured addr line BEFORE opening DB or binding HTTP.
      yield* Effect.tryPromise({
        try: () => writeStdoutLine(stdout, config.addr),
        catch: mapStartupError('startup_failed', 'Failed to write managed startup address line'),
      });

      const ackOutcome = yield* Effect.raceFirst(
        Deferred.await(stdinController.ackDeferred),
        Deferred.await(signalDeferred).pipe(Effect.as('eof' as const)),
      );
      if (ackOutcome === 'eof') {
        // EOF or signal before '\n' acknowledgement -> exit cleanly without touching DB.
        return;
      }
    }

    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* startDaemon({ config });
        options.onReady?.(handle);

        yield* managed && stdinController !== undefined
          ? Effect.raceFirst(Deferred.await(stdinController.eofDeferred), Deferred.await(signalDeferred))
          : Deferred.await(signalDeferred);

        yield* handle.stop;
      }),
    );
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        stdinController?.dispose();
      }),
    ),
  );
});
