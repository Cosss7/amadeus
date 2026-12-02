import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentExecutionConfig, DriverCatalogEntry, RouterToolInput, RouterToolResponse } from '@amadeus/contract';
import {
  DriverError,
  type Driver,
  type DriverErrorCode,
  type DriverPhase,
  type DriverProbeResult,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverTurnOutcome,
  type DriverTurnRequest,
} from '@amadeus/execution';
import { Deferred, Effect, Option, Scope } from 'effect';

export const FAKE_DRIVER_ID = 'fake' as const;
export const FAKE_DEFAULT_MODEL = 'fake-default' as const;

export interface FakeSessionTurnRecord {
  readonly runId: string;
  readonly prompt: string;
  readonly output?: string | undefined;
}

export interface FakeSessionRecord {
  readonly nativeSessionId: string;
  readonly role: DriverRole;
  readonly logicalSessionId: string;
  readonly turns: Array<FakeSessionTurnRecord>;
}

export interface FakeFileWrite {
  readonly path: string;
  readonly content: string;
  readonly inDeliveryDir?: boolean | undefined;
}

export interface FakeRouterToolCall {
  readonly input: RouterToolInput;
  readonly operationId?: string | undefined;
}

export type FakeTurnAction =
  | {
      readonly kind: 'reply';
      readonly text: string;
      readonly delayMs?: number | undefined;
      readonly writeFiles?: ReadonlyArray<FakeFileWrite> | undefined;
      readonly routerToolCalls?: ReadonlyArray<FakeRouterToolCall> | undefined;
      readonly emitOutputBeforeDelay?: boolean | undefined;
    }
  | {
      readonly kind: 'fail';
      readonly phase: DriverPhase;
      readonly code?: DriverErrorCode | undefined;
      readonly message: string;
      readonly beforeSessionOpen?: boolean | undefined;
      readonly afterInputAccepted?: boolean | undefined;
    }
  | {
      readonly kind: 'wait_for_stop';
      readonly emitOutputOnStop?: string | undefined;
    };

export interface FakeTurnContext {
  readonly request: DriverTurnRequest;
  readonly callbacks: DriverRunCallbacks;
  readonly stopSignal: Deferred.Deferred<void>;
  readonly nativeSessionId: string;
  readonly history: ReadonlyArray<FakeSessionTurnRecord>;
  readonly emitSessionOpened: () => Effect.Effect<void>;
  readonly emitInputAccepted: () => Effect.Effect<void>;
  readonly emitTerminalOutput: (output: string) => Effect.Effect<void>;
  readonly invokeRouterTool: (
    input: RouterToolInput,
    operationId?: string,
  ) => Effect.Effect<RouterToolResponse, DriverError>;
}

export type FakeTurnHandler = (
  context: FakeTurnContext,
) => Effect.Effect<FakeTurnAction | string | DriverTurnOutcome, DriverError, Scope.Scope>;

export class FakeDriverController {
  private readonly sessions = new Map<string, FakeSessionRecord>();
  private readonly failedOnceSessions = new Set<string>();
  private readonly queuedHandlers: Array<FakeTurnHandler> = [];
  private readonly runHandlers = new Map<string, FakeTurnHandler>();
  private readonly sessionHandlers = new Map<string, Array<FakeTurnHandler>>();
  private defaultHandler: FakeTurnHandler | undefined;

  enqueue(handler: FakeTurnHandler): this {
    this.queuedHandlers.push(handler);
    return this;
  }

  onRun(runId: string, handler: FakeTurnHandler): this {
    this.runHandlers.set(runId, handler);
    return this;
  }

  onSession(logicalSessionId: string, handler: FakeTurnHandler): this {
    let list = this.sessionHandlers.get(logicalSessionId);
    if (list === undefined) {
      list = [];
      this.sessionHandlers.set(logicalSessionId, list);
    }
    list.push(handler);
    return this;
  }

  setDefaultHandler(handler: FakeTurnHandler | undefined): this {
    this.defaultHandler = handler;
    return this;
  }

  getSession(nativeSessionId: string): FakeSessionRecord | undefined {
    return this.sessions.get(nativeSessionId);
  }

  listSessions(): ReadonlyArray<FakeSessionRecord> {
    return [...this.sessions.values()];
  }

  reset(): void {
    this.sessions.clear();
    this.failedOnceSessions.clear();
    this.queuedHandlers.length = 0;
    this.runHandlers.clear();
    this.sessionHandlers.clear();
    this.defaultHandler = undefined;
  }

  /** @internal */
  consumeFailOnce(nativeSessionId: string): boolean {
    if (this.failedOnceSessions.has(nativeSessionId)) {
      return false;
    }
    this.failedOnceSessions.add(nativeSessionId);
    return true;
  }

  /** @internal */
  resolveHandler(request: DriverTurnRequest): FakeTurnHandler | undefined {
    const runHandler = this.runHandlers.get(request.runId);
    if (runHandler !== undefined) {
      this.runHandlers.delete(request.runId);
      return runHandler;
    }
    const sessionQueue = this.sessionHandlers.get(request.logicalSessionId);
    if (sessionQueue !== undefined && sessionQueue.length > 0) {
      return sessionQueue.shift();
    }
    if (this.queuedHandlers.length > 0) {
      return this.queuedHandlers.shift();
    }
    return this.defaultHandler;
  }

  /** @internal */
  ensureSession(request: DriverTurnRequest): FakeSessionRecord {
    const id = request.nativeSessionId ?? `fake-session-${randomUUID()}`;
    let existing = this.sessions.get(id);
    if (existing === undefined) {
      existing = {
        nativeSessionId: id,
        role: request.role,
        logicalSessionId: request.logicalSessionId,
        turns: [],
      };
      this.sessions.set(id, existing);
    }
    return existing;
  }
}

function makeFakeCatalogEntry(): DriverCatalogEntry {
  return {
    id: FAKE_DRIVER_ID,
    defaultName: 'Fake',
    available: true,
    reason: 'built-in offline fake driver',
    defaultModel: FAKE_DEFAULT_MODEL,
    models: [{ id: FAKE_DEFAULT_MODEL, reasoningEfforts: ['low', 'medium', 'high'] }],
    supportsReasoningEffort: true,
  };
}

function isDriverTurnOutcome(value: FakeTurnAction | string | DriverTurnOutcome): value is DriverTurnOutcome {
  return typeof value === 'object' && value !== null && 'status' in value && 'osPgid' in value;
}

const waitDelayOrStop = (
  delayMs: number,
  stopSignal: Deferred.Deferred<void>,
): Effect.Effect<'elapsed' | 'stopped'> => {
  if (delayMs <= 0) {
    return Effect.succeed(Deferred.isDoneUnsafe(stopSignal) ? 'stopped' : 'elapsed');
  }
  return Effect.race(
    Effect.sleep(`${Math.max(1, Math.round(delayMs))} millis`).pipe(Effect.as('elapsed' as const)),
    Deferred.await(stopSignal).pipe(Effect.as('stopped' as const)),
  );
};

function extractLastPostBody(prompt: string): string | undefined {
  const postMatches = [...prompt.matchAll(/<post\b[^>]*>\r?\n([\s\S]*?)\r?\n<\/post>/g)];
  const lastPost = postMatches[postMatches.length - 1];
  if (lastPost !== undefined && lastPost[1] !== undefined) {
    return lastPost[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
  }
  return undefined;
}

function extractDefaultFakeSummary(prompt: string): string {
  const lastBody = extractLastPostBody(prompt);
  if (lastBody !== undefined) {
    // Neutralize any @mentions echoed from user posts unless explicitly scripted by a handler.
    return lastBody.replace(/@/g, 'at:');
  }
  return prompt.trim();
}

function resolveDefaultFakeAction(
  controller: FakeDriverController,
  request: DriverTurnRequest,
  session: FakeSessionRecord,
): FakeTurnAction {
  const model = request.executionConfig.model?.trim();

  if (model === 'test/wait') {
    return { kind: 'wait_for_stop' };
  }

  if (model === 'test/fail') {
    return {
      kind: 'fail',
      phase: 'execute',
      code: 'turn_failed',
      message: 'fake driver simulated execution failure',
      afterInputAccepted: true,
    };
  }

  if (model === 'test/fail-once' && controller.consumeFailOnce(session.nativeSessionId)) {
    return {
      kind: 'fail',
      phase: 'execute',
      code: 'turn_failed',
      message: 'fake driver simulated one-time execution failure',
      afterInputAccepted: true,
    };
  }

  if (model !== undefined && model.startsWith('test/handoff/') && session.turns.length === 0) {
    const target = model.slice('test/handoff/'.length).trim();
    if (target.length > 0) {
      return {
        kind: 'reply',
        text: `@${target} 请确认接下来采用哪种方案？`,
      };
    }
  }

  if (
    request.role === 'router' &&
    !request.prompt.includes('preparing the initial context for a newly assigned Worker Agent')
  ) {
    const lastBody = extractLastPostBody(request.prompt);
    const editMatch = lastBody?.match(/^\[fake:edit_post\s+postId=([^\]]+)\]([\s\S]+)$/);
    const threadMatch = request.prompt.match(/Triggering Thread:[\s\S]*?\(id:\s*([^)\s]+)\)/);
    if (editMatch?.[1] && editMatch[2] && threadMatch?.[1]) {
      const postId = editMatch[1].trim();
      const body = editMatch[2].trim();
      const threadId = threadMatch[1].trim();
      if (postId.length > 0 && body.length > 0 && threadId.length > 0) {
        return {
          kind: 'reply',
          text: '已按要求编辑该 Post。',
          routerToolCalls: [
            {
              operationId: `fake-edit-${request.runId}`,
              input: {
                action: 'edit_post',
                operationId: `fake-edit-${request.runId}`,
                threadId,
                postId,
                body,
              },
            },
          ],
        };
      }
    }
  }

  return {
    kind: 'reply',
    text: `[fake:${request.role} turn ${session.turns.length + 1}] ${extractDefaultFakeSummary(request.prompt)}`,
  };
}

export function makeFakeDriver(controller: FakeDriverController = new FakeDriverController()): Driver {
  const catalogEntry = makeFakeCatalogEntry();

  const probe: Effect.Effect<DriverProbeResult> = Effect.succeed({
    available: true,
    worker: catalogEntry,
    router: catalogEntry,
  });

  const catalog = (_role: DriverRole): DriverCatalogEntry => catalogEntry;

  const validateConfig = Effect.fn('FakeDriver.validateConfig')(function* (
    _role: DriverRole,
    config: AgentExecutionConfig,
  ): Effect.fn.Return<void, DriverError> {
    if (config.driverId !== FAKE_DRIVER_ID) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: `Expected driverId "${FAKE_DRIVER_ID}", got "${config.driverId}"`,
      });
    }
    if (config.options?.profile !== undefined) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: 'Fake driver does not support the profile option',
      });
    }
  });

  const executeTurn = Effect.fn('FakeDriver.executeTurn')(function* (
    request: DriverTurnRequest,
    callbacks: DriverRunCallbacks,
    stopSignal: Deferred.Deferred<void>,
  ): Effect.fn.Return<DriverTurnOutcome, DriverError, Scope.Scope> {
    yield* validateConfig(request.role, request.executionConfig);

    const handler = controller.resolveHandler(request);
    if (
      handler === undefined &&
      request.nativeSessionId !== undefined &&
      controller.getSession(request.nativeSessionId) === undefined
    ) {
      return yield* new DriverError({
        code: 'session_open_failed',
        phase: 'prepare',
        message: `Fake in-memory session "${request.nativeSessionId}" is unavailable after restart`,
      });
    }

    const session = controller.ensureSession(request);
    const nativeSessionId = session.nativeSessionId;

    let sessionOpened = false;
    let inputAccepted = false;
    let terminalEmitted = false;

    const emitSessionOpened = () =>
      Effect.gen(function* () {
        if (sessionOpened) {
          return;
        }
        sessionOpened = true;
        if (callbacks.onSessionOpened !== undefined) {
          yield* callbacks.onSessionOpened({ nativeSessionId, osPgid: null });
        }
      });

    const emitInputAccepted = () =>
      Effect.gen(function* () {
        if (inputAccepted) {
          return;
        }
        inputAccepted = true;
        if (callbacks.onInputAccepted !== undefined) {
          yield* callbacks.onInputAccepted();
        }
      });

    const emitTerminalOutput = (output: string) =>
      Effect.gen(function* () {
        if (terminalEmitted) {
          return;
        }
        terminalEmitted = true;
        if (callbacks.onTerminalOutput !== undefined) {
          yield* callbacks.onTerminalOutput(output);
        }
      });

    const invokeRouterTool = (
      input: RouterToolInput,
      operationId?: string,
    ): Effect.Effect<RouterToolResponse, DriverError> => {
      if (request.routerToolInvoker === undefined) {
        return Effect.fail(
          new DriverError({
            code: 'invalid_config',
            phase: 'execute',
            nativeSessionId,
            message: 'Router tool invoker is not configured for fake driver run',
          }),
        );
      }
      return request.routerToolInvoker(input, operationId);
    };

    const action: FakeTurnAction | string | DriverTurnOutcome =
      handler !== undefined
        ? yield* handler({
            request,
            callbacks,
            stopSignal,
            nativeSessionId,
            history: [...session.turns],
            emitSessionOpened,
            emitInputAccepted,
            emitTerminalOutput,
            invokeRouterTool,
          })
        : resolveDefaultFakeAction(controller, request, session);

    if (isDriverTurnOutcome(action)) {
      if (action.status === 'completed') {
        session.turns.push({ runId: request.runId, prompt: request.prompt, output: action.output });
      }
      return action;
    }

    if (typeof action === 'string') {
      yield* emitSessionOpened();
      if (Deferred.isDoneUnsafe(stopSignal)) {
        return { status: 'stopped', nativeSessionId, osPgid: null };
      }
      yield* emitInputAccepted();
      yield* emitTerminalOutput(action);
      session.turns.push({ runId: request.runId, prompt: request.prompt, output: action });
      return { status: 'completed', output: action, nativeSessionId, osPgid: null };
    }

    if (action.kind === 'fail') {
      if (!action.beforeSessionOpen) {
        yield* emitSessionOpened();
      }
      if (action.afterInputAccepted) {
        yield* emitInputAccepted();
      }
      return yield* new DriverError({
        code: action.code ?? 'turn_failed',
        phase: action.phase,
        ...(sessionOpened ? { nativeSessionId } : {}),
        message: action.message,
      });
    }

    if (action.kind === 'wait_for_stop') {
      yield* emitSessionOpened();
      if (Deferred.isDoneUnsafe(stopSignal)) {
        if (action.emitOutputOnStop !== undefined) {
          yield* emitTerminalOutput(action.emitOutputOnStop);
          session.turns.push({ runId: request.runId, prompt: request.prompt, output: action.emitOutputOnStop });
          return { status: 'completed', output: action.emitOutputOnStop, nativeSessionId, osPgid: null };
        }
        return { status: 'stopped', nativeSessionId, osPgid: null };
      }
      yield* emitInputAccepted();
      yield* Deferred.await(stopSignal);
      if (action.emitOutputOnStop !== undefined) {
        yield* emitTerminalOutput(action.emitOutputOnStop);
        session.turns.push({ runId: request.runId, prompt: request.prompt, output: action.emitOutputOnStop });
        return { status: 'completed', output: action.emitOutputOnStop, nativeSessionId, osPgid: null };
      }
      return { status: 'stopped', nativeSessionId, osPgid: null };
    }

    // action.kind === 'reply'
    yield* emitSessionOpened();
    if (Deferred.isDoneUnsafe(stopSignal)) {
      return { status: 'stopped', nativeSessionId, osPgid: null };
    }
    yield* emitInputAccepted();

    if (action.routerToolCalls !== undefined) {
      for (const toolCall of action.routerToolCalls) {
        if (Deferred.isDoneUnsafe(stopSignal)) {
          return { status: 'stopped', nativeSessionId, osPgid: null };
        }
        yield* invokeRouterTool(toolCall.input, toolCall.operationId);
      }
    }

    if (action.writeFiles !== undefined) {
      for (const file of action.writeFiles) {
        const baseDir = file.inDeliveryDir ? request.deliveryDir : request.cwd;
        if (baseDir === undefined) {
          return yield* new DriverError({
            code: 'invalid_config',
            phase: 'execute',
            nativeSessionId,
            message: `Cannot write fake file "${file.path}": target directory is unavailable`,
          });
        }
        const targetPath = join(baseDir, file.path);
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(dirname(targetPath), { recursive: true });
            await writeFile(targetPath, file.content, 'utf8');
          },
          catch: (cause) =>
            new DriverError({
              code: 'turn_failed',
              phase: 'execute',
              nativeSessionId,
              message: `Failed to write fake file "${file.path}": ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        });
      }
    }

    if (action.emitOutputBeforeDelay) {
      yield* emitTerminalOutput(action.text);
    }

    if (action.delayMs !== undefined && action.delayMs > 0) {
      const waited = yield* waitDelayOrStop(action.delayMs, stopSignal);
      if (waited === 'stopped') {
        if (terminalEmitted) {
          session.turns.push({ runId: request.runId, prompt: request.prompt, output: action.text });
          return { status: 'completed', output: action.text, nativeSessionId, osPgid: null };
        }
        return { status: 'stopped', nativeSessionId, osPgid: null };
      }
    }

    const stoppedCheck = yield* Deferred.poll(stopSignal);
    if (Option.isSome(stoppedCheck) && !terminalEmitted) {
      return { status: 'stopped', nativeSessionId, osPgid: null };
    }

    yield* emitTerminalOutput(action.text);
    session.turns.push({ runId: request.runId, prompt: request.prompt, output: action.text });
    return { status: 'completed', output: action.text, nativeSessionId, osPgid: null };
  });

  return {
    id: FAKE_DRIVER_ID,
    defaultName: 'Fake',
    probe,
    catalog,
    validateConfig,
    executeTurn,
  };
}
