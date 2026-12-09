import { delimiter, resolve } from 'node:path';
import type { AgentExecutionConfig, DriverCatalogEntry } from '@amadeus/contract';
import {
  DriverError,
  findEnvValue,
  mergeProcessEnv,
  type Driver,
  type DriverProbeResult,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverTurnOutcome,
  type DriverTurnRequest,
  type ProcessSupervisor,
} from '@amadeus/execution';
import { Deferred, Effect, Option, Predicate, Scope } from 'effect';
import { JsonRpcError, JsonRpcServerRequestError, makeStdioJsonRpcClient } from '../json-rpc.ts';
import { lookPath } from '../path-utils.ts';
import { CODEX_DRIVER_ID, resolveCodexOptions, type CodexDriverConfig, type ResolvedCodexOptions } from './config.ts';
import {
  discoverCodexCatalog,
  EMPTY_CODEX_CATALOG,
  initializeCodexRpc,
  validateCodexReasoningEffort,
  type CodexModelCatalog,
} from './models.ts';
import {
  buildCodexRouterSessionConfig,
  CODEX_ROUTER_TOOL_DEFINITIONS,
  CODEX_WORKER_TOOL_DEFINITIONS,
  handleCodexDynamicToolCall,
  handleCodexWorkerToolCall,
} from './router.ts';

interface CodexTurnState {
  readonly id: string;
  readonly status: string;
  readonly errorMessage?: string | undefined;
}

const VALID_TURN_STATUSES = new Set(['inProgress', 'completed', 'failed', 'interrupted']);

function parseTurnObject(raw: unknown): CodexTurnState | undefined {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec['id'] === 'string' ? rec['id'] : '';
  const status = typeof rec['status'] === 'string' ? rec['status'] : '';
  if (id.length === 0 || !VALID_TURN_STATUSES.has(status)) {
    return undefined;
  }
  let errorMessage: string | undefined;
  const rawErr = rec['error'];
  if (Predicate.isObject(rawErr) && !Array.isArray(rawErr)) {
    const msg = (rawErr as Record<string, unknown>)['message'];
    if (typeof msg === 'string' && msg.length > 0) {
      errorMessage = msg;
    }
  }
  return { id, status, errorMessage };
}

function mapCodexRpcError(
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

function buildCodexCatalogEntry(available: boolean, reason: string, catalog: CodexModelCatalog): DriverCatalogEntry {
  return {
    id: CODEX_DRIVER_ID,
    defaultName: 'Codex',
    available,
    reason,
    ...(catalog.defaultModel.length > 0 ? { defaultModel: catalog.defaultModel } : {}),
    ...(catalog.models.length > 0 ? { models: [...catalog.models] } : {}),
    supportsReasoningEffort: true,
  };
}

function sanitizeOfflineWorkerEnv(
  rawEnv: Readonly<Record<string, string>> | undefined,
  workerBinDir: string | undefined,
): Record<string, string> | undefined {
  if (rawEnv === undefined) {
    return undefined;
  }
  const normalizedBin =
    workerBinDir !== undefined && workerBinDir.length > 0
      ? process.platform === 'win32'
        ? workerBinDir.toLowerCase()
        : workerBinDir
      : undefined;

  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    const upper = key.toUpperCase();
    if (upper === 'AMADEUS_INVOCATION_FILE') {
      continue;
    }
    if (upper === 'PATH' && normalizedBin !== undefined) {
      const filtered = value
        .split(delimiter)
        .filter((part) => (process.platform === 'win32' ? part.toLowerCase() : part) !== normalizedBin)
        .join(delimiter);
      if (filtered.length > 0) {
        cleaned[key] = filtered;
      }
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

export const makeCodexDriver = Effect.fn('CodexDriver.make')(function* (
  supervisor: ProcessSupervisor['Service'],
  config: CodexDriverConfig = {},
): Effect.fn.Return<Driver, DriverError> {
  const options: ResolvedCodexOptions = yield* resolveCodexOptions(config);

  let discoveredCatalog: CodexModelCatalog = EMPTY_CODEX_CATALOG;
  let cachedEntry: DriverCatalogEntry = buildCodexCatalogEntry(
    false,
    'Codex driver has not been probed yet',
    discoveredCatalog,
  );

  type LaunchAvailability =
    | { readonly available: true; readonly reason: string; readonly resolvedBin: string }
    | { readonly available: false; readonly reason: string };

  const checkLaunchAvailability = (): LaunchAvailability => {
    const command0 = options.command[0];
    if (command0 === undefined || command0.trim().length === 0) {
      return {
        available: false,
        reason: 'Codex command is not configured and no default executable was discovered',
      };
    }
    const foundBin = lookPath(command0, options.env);
    if (foundBin === undefined) {
      return {
        available: false,
        reason: `Codex executable "${command0}" was not found`,
      };
    }
    return {
      available: true,
      reason: 'Codex App Server is available; authentication and model access are verified during execution',
      resolvedBin: foundBin,
    };
  };

  const probe: Effect.Effect<DriverProbeResult> = Effect.gen(function* () {
    const check = checkLaunchAvailability();
    if (check.available) {
      discoveredCatalog = yield* discoverCodexCatalog(supervisor, {
        ...options,
        command: [check.resolvedBin, ...options.command.slice(1)],
      });
    } else {
      discoveredCatalog = EMPTY_CODEX_CATALOG;
    }
    cachedEntry = buildCodexCatalogEntry(check.available, check.reason, discoveredCatalog);
    return {
      available: check.available,
      worker: cachedEntry,
      router: cachedEntry,
    };
  });

  const catalog = (_role: DriverRole): DriverCatalogEntry => cachedEntry;

  const validateConfig = Effect.fn('CodexDriver.validateConfig')(function* (
    _role: DriverRole,
    agentConfig: AgentExecutionConfig,
  ): Effect.fn.Return<void, DriverError> {
    if (agentConfig.driverId !== CODEX_DRIVER_ID) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: `Expected driverId "${CODEX_DRIVER_ID}", got "${agentConfig.driverId}"`,
      });
    }
    if (agentConfig.options?.profile !== undefined) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: '不支持的 Codex 选项：profile',
      });
    }
    yield* validateCodexReasoningEffort(discoveredCatalog, agentConfig.model, agentConfig.options?.reasoningEffort);
  });

  const executeTurn = Effect.fn('CodexDriver.executeTurn')(function* (
    request: DriverTurnRequest,
    callbacks: DriverRunCallbacks,
    stopSignal: Deferred.Deferred<void>,
  ): Effect.fn.Return<DriverTurnOutcome, DriverError, Scope.Scope> {
    yield* validateConfig(request.role, request.executionConfig);

    const availability = checkLaunchAvailability();
    if (!availability.available) {
      return yield* new DriverError({
        code: 'driver_unavailable',
        phase: 'prepare',
        message: availability.reason,
      });
    }

    const isRouter = request.role === 'router';
    if (isRouter && request.routerToolInvoker === undefined) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: 'Codex Router requires an activity-scoped Thread tool invoker',
      });
    }

    const cwd = resolve(request.cwd);
    const workerEnv = isRouter ? undefined : request.env;
    const hasWorkerDynamicTools = !isRouter && request.workerToolInvoker !== undefined;
    const suppressWorkerCliEnv = !options.networkAccess && hasWorkerDynamicTools;
    const effectiveWorkerEnv = suppressWorkerCliEnv
      ? sanitizeOfflineWorkerEnv(workerEnv, request.workerBinDir)
      : workerEnv;

    const childEnv = mergeProcessEnv(
      options.env,
      {
        ...(effectiveWorkerEnv ?? {}),
        ...(options.home.length > 0 ? { CODEX_HOME: options.home } : {}),
      },
      isRouter || suppressWorkerCliEnv ? undefined : request.workerBinDir,
    );
    if (suppressWorkerCliEnv) {
      for (const key of Object.keys(childEnv)) {
        if (key.toUpperCase() === 'AMADEUS_INVOCATION_FILE') {
          delete childEnv[key];
        }
      }
    }

    const proc = yield* supervisor
      .spawn({
        command: availability.resolvedBin,
        args: options.command.slice(1),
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
              message: `Failed to start Codex App Server: ${cause.message}`,
              cause,
            }),
        ),
      );

    if (callbacks.onProcessSpawned !== undefined) {
      yield* callbacks.onProcessSpawned({ osPgid: proc.pgid, osProcessIdentity: proc.processIdentity });
    }

    let threadId = request.nativeSessionId ?? '';
    let turnId = '';
    let finalText = '';
    let unphasedText = '';
    let accepted = false;
    let terminal = false;
    let closing = false;
    const turnDoneDeferred = yield* Deferred.make<CodexTurnState>();

    const acceptTurn = (observed: CodexTurnState): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (turnId.length === 0) {
          turnId = observed.id;
        }
        if (!accepted && turnId.length > 0) {
          accepted = true;
          if (callbacks.onInputAccepted !== undefined) {
            yield* callbacks.onInputAccepted();
          }
        }
      });

    const onNotification = (method: string, params: unknown): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (
          (method !== 'turn/started' && method !== 'item/completed' && method !== 'turn/completed') ||
          !Predicate.isObject(params) ||
          Array.isArray(params)
        ) {
          return;
        }
        if (terminal || closing || threadId.length === 0) {
          return;
        }

        const note = params as Record<string, unknown>;
        if (note['threadId'] !== threadId) {
          return;
        }

        if (method === 'turn/started') {
          const observed = parseTurnObject(note['turn']);
          if (observed !== undefined) {
            yield* acceptTurn(observed);
          }
          return;
        }

        if (method === 'item/completed') {
          const noteTurnId = typeof note['turnId'] === 'string' ? note['turnId'] : '';
          if (turnId.length === 0 || noteTurnId !== turnId) {
            return;
          }
          const item = note['item'];
          if (!Predicate.isObject(item) || Array.isArray(item)) {
            return;
          }
          const itemRec = item as Record<string, unknown>;
          if (itemRec['type'] !== 'agentMessage') {
            return;
          }
          const text = typeof itemRec['text'] === 'string' ? itemRec['text'] : '';
          if (text.trim().length === 0) {
            return;
          }
          const phase = typeof itemRec['phase'] === 'string' ? itemRec['phase'] : '';
          if (phase === 'final_answer') {
            finalText = text;
          } else if (phase === '') {
            unphasedText = text;
          }
          return;
        }

        if (method === 'turn/completed') {
          const observed = parseTurnObject(note['turn']);
          if (observed !== undefined && turnId.length > 0 && observed.id === turnId) {
            terminal = true;
            yield* Deferred.succeed(turnDoneDeferred, observed);
          }
        }
      });

    const onServerRequest = (method: string, params: unknown): Effect.Effect<unknown, JsonRpcServerRequestError> => {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        return Effect.succeed({ decision: 'decline' });
      }
      if (method === 'item/tool/call') {
        const activeTurnState = {
          isActiveTurn: (callThreadId: string, callTurnId: string) =>
            !closing &&
            !terminal &&
            threadId.length > 0 &&
            turnId.length > 0 &&
            callThreadId === threadId &&
            callTurnId === turnId,
        };
        if (isRouter && request.routerToolInvoker !== undefined) {
          return handleCodexDynamicToolCall(params, activeTurnState, request.routerToolInvoker);
        }
        if (!isRouter && request.workerToolInvoker !== undefined) {
          return handleCodexWorkerToolCall(params, activeTurnState, request.threadId, request.workerToolInvoker);
        }
      }
      return Effect.fail(
        new JsonRpcServerRequestError({
          code: -32601,
          message: 'Amadeus does not support this interactive request',
        }),
      );
    };

    const client = yield* makeStdioJsonRpcClient(proc, {
      includeJsonRpcVersion: false,
      ignoreMalformedLines: false,
      onNotification,
      onServerRequest,
    }).pipe(Effect.mapError((err) => mapCodexRpcError(err, 'prepare')));

    // 1. Initialize App Server (enabling experimentalApi for Christina & Worker dynamic tools).
    yield* initializeCodexRpc(client, isRouter || hasWorkerDynamicTools, options.rpcTimeoutMs).pipe(
      Effect.mapError((err) => mapCodexRpcError(err, 'prepare')),
    );

    // 2. Build thread/start or thread/resume parameters.
    const threadParams: Record<string, unknown> = {
      cwd,
      approvalPolicy: 'never',
      sandbox: isRouter ? 'read-only' : 'workspace-write',
      ...(request.executionConfig.model !== undefined ? { model: request.executionConfig.model } : {}),
    };

    if (isRouter) {
      threadParams['config'] = yield* buildCodexRouterSessionConfig(client, cwd, options.rpcTimeoutMs);
    } else if (effectiveWorkerEnv !== undefined && Object.keys(effectiveWorkerEnv).length > 0) {
      const mergedPath = suppressWorkerCliEnv ? undefined : findEnvValue(childEnv, 'PATH');
      const shellEnv: Record<string, string> = {
        ...effectiveWorkerEnv,
        ...(mergedPath !== undefined ? { PATH: mergedPath } : {}),
      };
      threadParams['config'] = { 'shell_environment_policy.set': shellEnv };
    }

    const isResume = request.nativeSessionId !== undefined;
    const threadMethod = isResume ? 'thread/resume' : 'thread/start';
    if (isResume) {
      threadParams['threadId'] = request.nativeSessionId;
      threadParams['excludeTurns'] = true;
    } else {
      threadParams['ephemeral'] = false;
      if (isRouter) {
        threadParams['dynamicTools'] = CODEX_ROUTER_TOOL_DEFINITIONS;
      } else if (hasWorkerDynamicTools) {
        threadParams['dynamicTools'] = CODEX_WORKER_TOOL_DEFINITIONS;
      }
    }

    const threadResult = yield* client
      .request(threadMethod, threadParams, options.rpcTimeoutMs)
      .pipe(Effect.mapError((err) => mapCodexRpcError(err, 'prepare', request.nativeSessionId)));

    let returnedThreadId = '';
    if (Predicate.isObject(threadResult) && !Array.isArray(threadResult)) {
      const threadObj = (threadResult as Record<string, unknown>)['thread'];
      if (Predicate.isObject(threadObj) && !Array.isArray(threadObj)) {
        const idVal = (threadObj as Record<string, unknown>)['id'];
        if (typeof idVal === 'string') {
          returnedThreadId = idVal;
        }
      }
    }

    if (returnedThreadId.length === 0) {
      return yield* new DriverError({
        code: 'session_open_failed',
        phase: 'prepare',
        message: `${threadMethod} returned no Codex thread ID`,
      });
    }
    if (isResume && returnedThreadId !== request.nativeSessionId) {
      return yield* new DriverError({
        code: 'session_open_failed',
        phase: 'prepare',
        nativeSessionId: request.nativeSessionId,
        message: `Codex thread/resume returned mismatched thread ID "${returnedThreadId}"`,
      });
    }

    threadId = returnedThreadId;

    // 3. Report native thread opened before submitting prompt.
    if (callbacks.onSessionOpened !== undefined) {
      yield* callbacks.onSessionOpened({
        nativeSessionId: threadId,
        osPgid: proc.pgid,
        osProcessIdentity: proc.processIdentity,
      });
    }

    if (Deferred.isDoneUnsafe(stopSignal)) {
      closing = true;
      yield* client.closeStdin;
      return { status: 'stopped', nativeSessionId: threadId, osPgid: proc.pgid };
    }

    // 4. Start turn.
    const turnParams: Record<string, unknown> = {
      threadId,
      input: [{ type: 'text', text: request.prompt }],
      cwd,
      approvalPolicy: 'never',
      sandboxPolicy: isRouter
        ? { type: 'readOnly', networkAccess: false }
        : {
            type: 'workspaceWrite',
            writableRoots: [cwd],
            networkAccess: options.networkAccess,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: true,
          },
      ...(request.executionConfig.options?.reasoningEffort !== undefined
        ? { effort: request.executionConfig.options.reasoningEffort }
        : {}),
    };

    const startResult = yield* client
      .request('turn/start', turnParams, options.rpcTimeoutMs)
      .pipe(Effect.mapError((err) => mapCodexRpcError(err, 'submit', threadId)));

    if (Predicate.isObject(startResult) && !Array.isArray(startResult)) {
      const observedTurn = parseTurnObject((startResult as Record<string, unknown>)['turn']);
      if (observedTurn !== undefined) {
        yield* acceptTurn(observedTurn);
      }
    }

    if (turnId.length === 0) {
      return yield* new DriverError({
        code: 'protocol_error',
        phase: 'submit',
        nativeSessionId: threadId,
        message: 'Codex turn/start returned no valid turn ID',
      });
    }

    // 5. Observe turn/completed, racing against stopSignal and unexpected transport closure.
    const observation = yield* Effect.raceFirst(
      Deferred.await(turnDoneDeferred).pipe(Effect.map((turn) => ({ kind: 'completed' as const, turn }))),
      Effect.raceFirst(
        Deferred.await(stopSignal).pipe(Effect.as({ kind: 'stopped' as const })),
        client.closed.pipe(Effect.as({ kind: 'closed' as const })),
      ),
    );

    if (observation.kind === 'stopped') {
      closing = true;
      if (turnId.length > 0) {
        yield* client.request('turn/interrupt', { threadId, turnId }, 500).pipe(Effect.ignore);
      }
      yield* client.closeStdin;
      return { status: 'stopped', nativeSessionId: threadId, osPgid: proc.pgid };
    }

    let finalTurn: CodexTurnState;
    if (observation.kind === 'closed') {
      const polled = yield* Deferred.poll(turnDoneDeferred);
      if (Option.isNone(polled)) {
        const stderrTail = yield* client.stderrTail;
        const suffix = stderrTail.length > 0 ? `: ${stderrTail}` : '';
        return yield* new DriverError({
          code: 'protocol_error',
          phase: 'observe',
          nativeSessionId: threadId,
          message: `Codex App Server connection closed before turn/completed${suffix}`,
        });
      }
      finalTurn = yield* polled.value;
    } else {
      finalTurn = observation.turn;
    }

    closing = true;

    if (finalTurn.status === 'interrupted') {
      yield* client.closeStdin;
      return { status: 'stopped', nativeSessionId: threadId, osPgid: proc.pgid };
    }

    if (finalTurn.status === 'failed') {
      yield* client.closeStdin;
      return yield* new DriverError({
        code: 'turn_failed',
        phase: 'observe',
        nativeSessionId: threadId,
        message: finalTurn.errorMessage ?? 'Codex reported a failed turn',
      });
    }

    const answer = finalText.length > 0 ? finalText : unphasedText;
    const hasOutput = answer.trim().length > 0;

    if (hasOutput && callbacks.onTerminalOutput !== undefined) {
      yield* callbacks.onTerminalOutput(answer);
    }

    yield* client.closeStdin;
    return {
      status: 'completed',
      ...(hasOutput ? { output: answer } : {}),
      nativeSessionId: threadId,
      osPgid: proc.pgid,
    };
  });

  return {
    id: CODEX_DRIVER_ID,
    defaultName: 'Codex',
    workerCollaborationMode: 'dynamic_tools',
    probe,
    catalog,
    validateConfig,
    executeTurn,
  };
});
