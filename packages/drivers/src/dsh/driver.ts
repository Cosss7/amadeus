import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentExecutionConfig,
  CollaborationToolDefinition,
  DriverCatalogEntry,
  ModelOption,
} from '@amadeus/contract';
import {
  DriverError,
  mergeProcessEnv,
  type Driver,
  type DriverProbeResult,
  type DriverRunCallbacks,
  type DriverTurnOutcome,
  type DriverTurnRequest,
  type ProcessSupervisor,
  type ValidateConfigOptions,
} from '@amadeus/execution';
import { Cause, Deferred, Effect, Exit, Option, Predicate, Scope } from 'effect';
import { JsonRpcError, makeStdioJsonRpcClient } from '../json-rpc.ts';
import { lookPath } from '../path-utils.ts';
import {
  discoverDshCatalogs,
  EMPTY_DSH_CATALOG,
  resolveDshExecutionModel,
  resolveDshExecutionProvider,
  validateDshReasoningEffort,
  type DshDiscoveredCatalogs,
  type DshModelCatalog,
} from './catalog.ts';
import { DSH_DRIVER_ID, resolveDshOptions, type DshDriverConfig, type ResolvedDshOptions } from './config.ts';
import { discoverDshProfiles, isValidDshProfile } from './profiles.ts';

const ASSETS_DIR = fileURLToPath(new URL('../../assets/dsh/', import.meta.url));
let cachedAmadeusToolsAsset: Buffer | undefined;

function loadDshAmadeusToolsAsset(): Buffer {
  cachedAmadeusToolsAsset ??= readFileSync(join(ASSETS_DIR, 'amadeus-tools.mjs'));
  return cachedAmadeusToolsAsset;
}

function toPosixPath(filePath: string): string {
  return sep === '/' ? filePath : filePath.split(sep).join('/');
}

interface ScopedDshToolPatch {
  readonly dir: string;
  readonly patchFile: string;
  readonly invocationFile: string;
  readonly readyFile: string;
}

const acquireScopedDshToolPatch = Effect.fn('DshDriver.acquireScopedToolPatch')(function* (input: {
  readonly endpoint: string;
  readonly credential: string;
  readonly tools: ReadonlyArray<CollaborationToolDefinition>;
}): Effect.fn.Return<ScopedDshToolPatch, DriverError, Scope.Scope> {
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const dir = await mkdtemp(join(tmpdir(), 'amadeus-dsh-patch-'));
        try {
          const pluginPath = join(dir, 'amadeus-tools.mjs');
          const patchFile = join(dir, 'patch.yml');
          const invocationFile = join(dir, 'invocation.json');
          const readyFile = join(dir, 'ready');
          await writeFile(pluginPath, loadDshAmadeusToolsAsset(), { mode: 0o600 });
          const patchContent = `- insert:\n    - id: amadeus-collaboration-tools\n      name: ${JSON.stringify(toPosixPath(pluginPath))}\n`;
          await writeFile(patchFile, patchContent, { mode: 0o600 });
          await writeFile(
            invocationFile,
            JSON.stringify({
              endpoint: input.endpoint,
              credential: input.credential,
              tools: input.tools,
            }),
            { mode: 0o600 },
          );
          return { dir, patchFile, invocationFile, readyFile };
        } catch (cause) {
          await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
          throw cause;
        }
      },
      catch: (cause) =>
        new DriverError({
          code: 'session_open_failed',
          phase: 'prepare',
          message: `Failed to prepare dsh collaboration tool patch: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    }),
    (staged) =>
      Effect.tryPromise({
        try: () => rm(staged.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
        catch: () => undefined,
      }).pipe(Effect.ignore),
  );
});

interface DshTurnEndState {
  readonly reason: string;
  readonly errorMessage?: string | undefined;
}

function mapRpcError(
  err: JsonRpcError,
  phase: 'prepare' | 'submit' | 'observe' | 'stop',
  nativeSessionId?: string,
): DriverError {
  return new DriverError({
    code:
      err.code === 'timeout'
        ? 'timeout'
        : phase === 'prepare'
          ? 'session_open_failed'
          : err.code === 'rpc_error'
            ? 'turn_failed'
            : 'protocol_error',
    phase,
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    message: err.message,
    cause: err,
  });
}

function buildDshCatalogEntry(
  options: ResolvedDshOptions,
  available: boolean,
  reason: string,
  discovered: DshDiscoveredCatalogs,
): DriverCatalogEntry {
  const modelsByProfile: Record<string, Array<ModelOption>> = {};
  const defaultModelsByProfile: Record<string, string> = {};

  for (const profile of discovered.profiles) {
    const cat = discovered.byProfile.get(profile) ?? EMPTY_DSH_CATALOG;
    if (cat.models.length > 0) {
      modelsByProfile[profile] = [...cat.models];
    }
    if (cat.defaultModel.length > 0) {
      defaultModelsByProfile[profile] = cat.defaultModel;
    }
  }

  const defaultCatalog = discovered.byProfile.get(options.profile) ?? EMPTY_DSH_CATALOG;

  return {
    id: DSH_DRIVER_ID,
    defaultName: 'dsh',
    available,
    reason,
    profiles: [...discovered.profiles],
    defaultProfile: options.profile,
    ...(defaultCatalog.defaultModel.length > 0 ? { defaultModel: defaultCatalog.defaultModel } : {}),
    ...(Object.keys(defaultModelsByProfile).length > 0 ? { defaultModelsByProfile } : {}),
    ...(Object.keys(modelsByProfile).length > 0 ? { modelsByProfile } : {}),
    supportsReasoningEffort: true,
  };
}

function extractTextFromContentBlocks(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  let output = '';
  for (const block of content) {
    if (Predicate.isObject(block) && !Array.isArray(block)) {
      const rec = block as Record<string, unknown>;
      if (rec['type'] === 'text' && typeof rec['text'] === 'string') {
        output += rec['text'];
      }
    }
  }
  return output;
}

export const makeDshDriver = Effect.fn('DshDriver.make')(function* (
  supervisor: ProcessSupervisor['Service'],
  config: DshDriverConfig = {},
): Effect.fn.Return<Driver, DriverError> {
  const options = yield* resolveDshOptions(config);

  let discovered: DshDiscoveredCatalogs = {
    profiles: discoverDshProfiles(options.home, options.profile),
    byProfile: new Map<string, DshModelCatalog>(),
  };

  let cachedEntry = buildDshCatalogEntry(options, false, 'dsh driver has not been probed yet', discovered);

  const catalogFor = (profile: string): DshModelCatalog => discovered.byProfile.get(profile) ?? EMPTY_DSH_CATALOG;

  type LaunchAvailability =
    | { readonly available: true; readonly reason: string; readonly resolvedBin: string }
    | { readonly available: false; readonly reason: string };

  const checkLaunchAvailability: Effect.Effect<LaunchAvailability> = Effect.gen(function* () {
    const command0 = options.command[0];
    if (command0 === undefined || command0.trim().length === 0) {
      return {
        available: false,
        reason: 'dsh command is not configured and no default executable was discovered',
      };
    }

    const foundBin = lookPath(command0, options.env);
    if (foundBin === undefined) {
      return {
        available: false,
        reason: `dsh executable "${command0}" was not found`,
      };
    }

    if (options.entryScript.length > 0) {
      const scriptStat = yield* Effect.tryPromise({
        try: () => stat(options.entryScript),
        catch: (cause) => cause,
      }).pipe(Effect.option);

      if (Option.isNone(scriptStat)) {
        return {
          available: false,
          reason: `dsh entry script "${options.entryScript}" does not exist or cannot be accessed`,
        };
      }
      if (!scriptStat.value.isFile()) {
        return {
          available: false,
          reason: `dsh entry script "${options.entryScript}" is not a regular file`,
        };
      }
    }

    if (options.home.trim().length === 0) {
      return {
        available: false,
        reason: 'dsh home is not configured',
      };
    }

    return {
      available: true,
      reason: 'launch program is available; authentication and model access are verified during execution',
      resolvedBin: foundBin,
    };
  });

  const probe: Effect.Effect<DriverProbeResult> = Effect.gen(function* () {
    const check = yield* checkLaunchAvailability;
    if (check.available) {
      discovered = yield* discoverDshCatalogs(supervisor, {
        ...options,
        command: [check.resolvedBin, ...options.command.slice(1)],
      });
    } else {
      discovered = {
        profiles: discoverDshProfiles(options.home, options.profile),
        byProfile: new Map<string, DshModelCatalog>(),
      };
    }

    cachedEntry = buildDshCatalogEntry(options, check.available, check.reason, discovered);
    return {
      available: check.available,
      catalog: cachedEntry,
    };
  });

  const catalog = (): DriverCatalogEntry => cachedEntry;

  const validateConfig = Effect.fn('DshDriver.validateConfig')(function* (
    agentConfig: AgentExecutionConfig,
    validateOptions?: ValidateConfigOptions,
  ): Effect.fn.Return<void, DriverError> {
    if (agentConfig.driverId !== DSH_DRIVER_ID) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: `Expected driverId "${DSH_DRIVER_ID}", got "${agentConfig.driverId}"`,
      });
    }

    const requestedProfile = agentConfig.options?.profile;
    let effectiveProfile = options.profile;
    if (requestedProfile !== undefined) {
      if (validateOptions?.allowLegacyProfile) {
        if (!isValidDshProfile(requestedProfile)) {
          return yield* new DriverError({
            code: 'invalid_config',
            phase: 'prepare',
            message: 'profile 必须是有效的 dsh SDK profile 名称',
          });
        }
      } else {
        const selectable = discoverDshProfiles(options.home, options.profile);
        if (!selectable.includes(requestedProfile)) {
          return yield* new DriverError({
            code: 'invalid_config',
            phase: 'prepare',
            message: '请选择可用的 dsh SDK profile',
          });
        }
      }
      effectiveProfile = requestedProfile;
    }

    yield* validateDshReasoningEffort(
      catalogFor(effectiveProfile),
      agentConfig.model,
      agentConfig.options?.reasoningEffort,
    );
  });

  const executeTurn = Effect.fn('DshDriver.executeTurn')(function* (
    request: DriverTurnRequest,
    callbacks: DriverRunCallbacks,
    stopSignal: Deferred.Deferred<void>,
  ): Effect.fn.Return<DriverTurnOutcome, DriverError, Scope.Scope> {
    yield* validateConfig(request.executionConfig, {
      allowLegacyProfile: true,
    });

    const availability = yield* checkLaunchAvailability;
    if (!availability.available) {
      return yield* new DriverError({
        code: 'driver_unavailable',
        phase: 'prepare',
        message: availability.reason,
      });
    }

    const cwd = resolve(request.cwd);
    const launchHome = resolve(options.home);
    const effectiveProfile = request.executionConfig.options?.profile ?? options.profile;
    const declaredTools = request.tools ?? [];

    let toolPatch: ScopedDshToolPatch | undefined;

    if (declaredTools.length > 0) {
      if (
        request.toolEndpoint === undefined ||
        request.toolEndpoint.trim().length === 0 ||
        request.toolCredential === undefined ||
        request.toolCredential.trim().length === 0
      ) {
        return yield* new DriverError({
          code: 'invalid_config',
          phase: 'prepare',
          message: 'dsh collaboration tools require an activity-scoped toolEndpoint and toolCredential',
        });
      }

      toolPatch = yield* acquireScopedDshToolPatch({
        endpoint: request.toolEndpoint,
        credential: request.toolCredential,
        tools: declaredTools,
      });
    }

    const activeCatalog = catalogFor(effectiveProfile);
    const provider = resolveDshExecutionProvider(activeCatalog, options.provider);
    const model = yield* resolveDshExecutionModel(activeCatalog, request.executionConfig.model, provider);

    const command0 = availability.resolvedBin;
    const args = [...options.command.slice(1)];
    if (effectiveProfile.length > 0) {
      args.push('--profile', effectiveProfile);
    }
    if (toolPatch !== undefined) {
      args.push('--patch', toolPatch.patchFile);
    }

    const childEnv = mergeProcessEnv(options.env, {
      ...(request.env ?? {}),
      DSH_HOME: launchHome,
      ...(toolPatch !== undefined
        ? {
            AMADEUS_INVOCATION_FILE: toolPatch.invocationFile,
            AMADEUS_TOOLS_READY_FILE: toolPatch.readyFile,
          }
        : {}),
    });

    const proc = yield* supervisor
      .spawn({
        command: command0,
        args,
        cwd,
        env: childEnv,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DriverError({
              code: 'session_open_failed',
              phase: 'prepare',
              message: `Failed to start dsh process: ${cause.message}`,
              cause,
            }),
        ),
      );

    if (callbacks.onProcessSpawned !== undefined) {
      yield* callbacks.onProcessSpawned({ osPgid: proc.pgid, osProcessIdentity: proc.processIdentity });
    }

    const nativeSessionId = request.nativeSessionId ?? `amadeus-${randomUUID()}`;
    let lastAssistantText = '';
    let turnEnd: DshTurnEndState | undefined;
    let turnEndSignal = yield* Deferred.make<void>();

    const onNotification = (method: string, params: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        if (method !== 'session.event' || !Predicate.isObject(params) || Array.isArray(params)) {
          return;
        }
        const paramsRec = params as Record<string, unknown>;
        if (paramsRec['sessionId'] !== nativeSessionId) {
          return;
        }
        const event = paramsRec['event'];
        if (!Predicate.isObject(event) || Array.isArray(event)) {
          return;
        }
        const eventRec = event as Record<string, unknown>;
        const eventType = eventRec['type'];
        const data = eventRec['data'];
        if (!Predicate.isObject(data) || Array.isArray(data)) {
          return;
        }
        const dataRec = data as Record<string, unknown>;

        if (eventType === 'turn/start') {
          turnEnd = undefined;
          return;
        }

        if (eventType === 'assistant/message') {
          const msg = dataRec['message'];
          if (Predicate.isObject(msg) && !Array.isArray(msg)) {
            const text = extractTextFromContentBlocks((msg as Record<string, unknown>)['content']);
            lastAssistantText = text;
          }
          return;
        }

        if (eventType === 'turn/end') {
          const reason = dataRec['reason'];
          if (Predicate.isObject(reason) && !Array.isArray(reason)) {
            const reasonRec = reason as Record<string, unknown>;
            const kind = typeof reasonRec['kind'] === 'string' ? reasonRec['kind'] : '';
            if (kind.length > 0) {
              let errorMessage: string | undefined;
              const rawErr = reasonRec['error'];
              if (Predicate.isObject(rawErr) && !Array.isArray(rawErr)) {
                const msg = (rawErr as Record<string, unknown>)['message'];
                if (typeof msg === 'string' && msg.length > 0) {
                  errorMessage = msg;
                }
              }
              turnEnd = { reason: kind, errorMessage };
              Deferred.doneUnsafe(turnEndSignal, Effect.void);
            }
          }
        }
      });

    const client = yield* makeStdioJsonRpcClient(proc, {
      includeJsonRpcVersion: true,
      ignoreMalformedLines: true,
      onNotification,
    }).pipe(Effect.mapError((err) => mapRpcError(err, 'prepare')));

    const gracefulShutdown = client.request('shutdown', undefined, 500).pipe(Effect.ignore);

    // 1. Initialize dsh SDK server.
    const initParams: Record<string, unknown> = {
      cwd,
      provider,
      model,
      ...(request.executionConfig.options?.reasoningEffort !== undefined
        ? { reasoningEffort: request.executionConfig.options.reasoningEffort }
        : {}),
    };

    yield* client
      .request('initialize', initParams, options.rpcTimeoutMs)
      .pipe(Effect.mapError((err) => mapRpcError(err, 'prepare')));

    // 2. When collaboration tools are patched in, verify the tool plugin signaled readiness before any input.
    if (toolPatch !== undefined) {
      const marker = yield* Effect.tryPromise({
        try: () => readFile(toolPatch.readyFile, 'utf8'),
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isNone(marker) || marker.value !== 'ready') {
        return yield* new DriverError({
          code: 'session_open_failed',
          phase: 'prepare',
          message: 'dsh did not install Amadeus collaboration tools (ready marker missing)',
        });
      }
    }

    // 3. Open or resume the native dsh session before submitting prompt.
    if (request.nativeSessionId !== undefined) {
      // Probe resume support as in the real dsh SDK protocol before resuming.
      const probeExit = yield* Effect.exit(client.request('session/resume', {}, options.rpcTimeoutMs));
      if (Exit.isFailure(probeExit) && Cause.hasInterrupts(probeExit.cause)) {
        const found = Cause.findInterrupt(probeExit.cause);
        return yield* Effect.failCause(
          found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt(),
        );
      }
      const probeError = Exit.isFailure(probeExit) ? Cause.squash(probeExit.cause) : undefined;
      const probeSupported =
        probeError instanceof JsonRpcError &&
        probeError.message.includes('session/resume requires a non-empty sessionId');
      if (!probeSupported) {
        return yield* new DriverError({
          code: 'session_open_failed',
          phase: 'prepare',
          nativeSessionId,
          message: 'dsh does not support session/resume',
        });
      }

      yield* client
        .request('session/resume', { sessionId: nativeSessionId }, options.rpcTimeoutMs)
        .pipe(Effect.mapError((err) => mapRpcError(err, 'prepare', nativeSessionId)));
    } else {
      const dirResult = yield* client
        .request('session/working-directory/get', { sessionId: nativeSessionId }, options.rpcTimeoutMs)
        .pipe(Effect.mapError((err) => mapRpcError(err, 'prepare')));
      const returnedCwd =
        Predicate.isObject(dirResult) && !Array.isArray(dirResult)
          ? (dirResult as Record<string, unknown>)['cwd']
          : undefined;
      if (typeof returnedCwd !== 'string' || returnedCwd.trim().length === 0) {
        return yield* new DriverError({
          code: 'session_open_failed',
          phase: 'prepare',
          message: 'session/working-directory/get returned no working directory',
        });
      }
    }

    // 4. Native session is now confirmed open; report nativeSessionId & osPgid immediately.
    if (callbacks.onSessionOpened !== undefined) {
      yield* callbacks.onSessionOpened({
        nativeSessionId,
        osPgid: proc.pgid,
        osProcessIdentity: proc.processIdentity,
      });
    }

    if (Deferred.isDoneUnsafe(stopSignal)) {
      yield* gracefulShutdown;
      return { status: 'stopped', nativeSessionId, osPgid: proc.pgid };
    }

    // 5. Submit prompt and confirm messageId receipt.
    // On the first turn of a new session, prepend role system instructions without altering the user's dsh profile.
    const trimmedSystem =
      request.nativeSessionId === undefined && request.systemInstructions !== undefined
        ? request.systemInstructions.trim()
        : '';
    const promptText =
      trimmedSystem.length > 0
        ? `<system_instructions>\n${trimmedSystem}\n</system_instructions>\n\n${request.prompt}`
        : request.prompt;

    const promptResult = yield* client
      .request(
        'session/prompt',
        {
          sessionId: nativeSessionId,
          contentBlocks: [{ type: 'text', text: promptText }],
        },
        options.rpcTimeoutMs,
      )
      .pipe(Effect.mapError((err) => mapRpcError(err, 'submit', nativeSessionId)));

    const messageId =
      Predicate.isObject(promptResult) && !Array.isArray(promptResult)
        ? (promptResult as Record<string, unknown>)['messageId']
        : undefined;
    if (typeof messageId !== 'string' || messageId.trim().length === 0) {
      return yield* new DriverError({
        code: 'protocol_error',
        phase: 'submit',
        nativeSessionId,
        message: 'dsh session/prompt returned no valid messageId',
      });
    }

    if (callbacks.onInputAccepted !== undefined) {
      yield* callbacks.onInputAccepted();
    }

    // 6. Wait for turn completion via session/wait, raced cleanly against stopSignal.
    const waitForTerminal = Effect.gen(function* () {
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* client
          .request('session/wait', { sessionId: nativeSessionId })
          .pipe(Effect.mapError((err) => mapRpcError(err, 'observe', nativeSessionId)));

        if (turnEnd !== undefined) {
          return turnEnd;
        }

        // Wait briefly for a late turn/end notification before retrying session/wait.
        const waited = yield* Deferred.await(turnEndSignal).pipe(Effect.timeoutOption(`${(attempt + 1) * 100} millis`));
        if (Option.isSome(waited) && turnEnd !== undefined) {
          return turnEnd;
        }
        turnEndSignal = yield* Deferred.make<void>();
      }

      return yield* new DriverError({
        code: 'protocol_error',
        phase: 'observe',
        nativeSessionId,
        message: 'dsh session/wait returned without a valid turn/end terminal event',
      });
    });

    const raceResult = yield* Effect.raceFirst(
      waitForTerminal.pipe(Effect.map((terminal) => ({ kind: 'terminal' as const, terminal }))),
      Deferred.await(stopSignal).pipe(Effect.as({ kind: 'stopped' as const })),
    );

    if (raceResult.kind === 'stopped') {
      yield* gracefulShutdown;
      return { status: 'stopped', nativeSessionId, osPgid: proc.pgid };
    }

    const terminal = raceResult.terminal;
    if (terminal.reason !== 'completed') {
      yield* gracefulShutdown;
      const detail =
        terminal.errorMessage !== undefined
          ? `dsh turn ended with reason ${terminal.reason}: ${terminal.errorMessage}`
          : `dsh turn ended with reason ${terminal.reason}`;
      return yield* new DriverError({
        code: 'turn_failed',
        phase: 'observe',
        nativeSessionId,
        message: detail,
      });
    }

    const hasOutput = lastAssistantText.trim().length > 0;
    if (hasOutput && callbacks.onTerminalOutput !== undefined) {
      yield* callbacks.onTerminalOutput(lastAssistantText);
    }

    yield* gracefulShutdown;
    return {
      status: 'completed',
      ...(hasOutput ? { output: lastAssistantText } : {}),
      nativeSessionId,
      osPgid: proc.pgid,
    };
  });

  return {
    id: DSH_DRIVER_ID,
    defaultName: 'dsh',
    probe,
    catalog,
    validateConfig,
    executeTurn,
  };
});
