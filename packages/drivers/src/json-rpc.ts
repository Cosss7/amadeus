import type { ManagedProcess } from '@amadeus/execution';
import { Cause, Deferred, Effect, Exit, Fiber, Option, Predicate, Queue, Schema, Scope, Semaphore } from 'effect';

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_MAX_BYTES = 8 * 1024;
const STDERR_DRAIN_WAIT_MS = 75;

export class JsonRpcError extends Schema.TaggedError<JsonRpcError>()('JsonRpcError', {
  code: Schema.Literals(['write_failed', 'timeout', 'closed', 'protocol_error', 'rpc_error', 'line_too_long']),
  message: Schema.String,
  method: Schema.optional(Schema.String),
  rpcCode: Schema.optional(Schema.Number),
  rpcData: Schema.optional(Schema.Unknown),
  sent: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {}

export class JsonRpcServerRequestError extends Schema.TaggedError<JsonRpcServerRequestError>()(
  'JsonRpcServerRequestError',
  {
    code: Schema.Number,
    message: Schema.String,
    data: Schema.optional(Schema.Unknown),
  },
) {}

export interface StdioJsonRpcOptions {
  readonly includeJsonRpcVersion?: boolean | undefined;
  readonly ignoreMalformedLines?: boolean | undefined;
  readonly maxLineBytes?: number | undefined;
  readonly onNotification?: ((method: string, params: unknown) => Effect.Effect<void>) | undefined;
  readonly onServerRequest?:
    ((method: string, params: unknown) => Effect.Effect<unknown, JsonRpcServerRequestError>) | undefined;
}

export interface StdioJsonRpcClient {
  readonly request: (method: string, params?: unknown, timeoutMs?: number) => Effect.Effect<unknown, JsonRpcError>;
  readonly notify: (method: string, params?: unknown) => Effect.Effect<void, JsonRpcError>;
  readonly closeStdin: Effect.Effect<void>;
  readonly closed: Effect.Effect<void>;
  readonly stderrTail: Effect.Effect<string>;
}

type JsonRpcId = string | number;

type InboundItem =
  | { readonly kind: 'notification'; readonly method: string; readonly params: unknown }
  | { readonly kind: 'server_request'; readonly id: JsonRpcId; readonly method: string; readonly params: unknown }
  | {
      readonly kind: 'response';
      readonly idKey: string;
      readonly hasResult: boolean;
      readonly result: unknown;
      readonly error?: { readonly code?: number | undefined; readonly message: string; readonly data?: unknown };
    }
  | { readonly kind: 'eof'; readonly error?: JsonRpcError | undefined };

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function idToKey(id: JsonRpcId): string {
  return typeof id === 'string' ? `s:${id}` : `n:${id}`;
}

function parseInboundLine(
  lineText: string,
  ignoreMalformedLines: boolean,
): { readonly ok: true; readonly item: InboundItem | null } | { readonly ok: false; readonly error: JsonRpcError } {
  const trimmed = lineText.trim();
  if (trimmed.length === 0) {
    return { ok: true, item: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (cause) {
    if (ignoreMalformedLines) {
      return { ok: true, item: null };
    }
    return {
      ok: false,
      error: new JsonRpcError({
        code: 'protocol_error',
        message: `Invalid JSON-RPC message: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
    };
  }

  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    if (ignoreMalformedLines) {
      return { ok: true, item: null };
    }
    return {
      ok: false,
      error: new JsonRpcError({
        code: 'protocol_error',
        message: 'JSON-RPC message must be a JSON object',
      }),
    };
  }

  const record = parsed as Record<string, unknown>;
  const rawMethod = record['method'];
  const rawId = record['id'];
  const hasId = rawId !== undefined && rawId !== null;

  if (typeof rawMethod === 'string' && rawMethod.length > 0) {
    if (!hasId) {
      return {
        ok: true,
        item: {
          kind: 'notification',
          method: rawMethod,
          params: record['params'],
        },
      };
    }
    if (!isJsonRpcId(rawId)) {
      if (ignoreMalformedLines) {
        return { ok: true, item: null };
      }
      return {
        ok: false,
        error: new JsonRpcError({
          code: 'protocol_error',
          message: `JSON-RPC request "${rawMethod}" has invalid id`,
        }),
      };
    }
    return {
      ok: true,
      item: {
        kind: 'server_request',
        id: rawId,
        method: rawMethod,
        params: record['params'],
      },
    };
  }

  if (hasId && isJsonRpcId(rawId)) {
    const rawError = record['error'];
    if (Predicate.isObject(rawError) && !Array.isArray(rawError)) {
      const errRecord = rawError as Record<string, unknown>;
      const rpcCode = typeof errRecord['code'] === 'number' ? errRecord['code'] : undefined;
      const rpcMessage =
        typeof errRecord['message'] === 'string' && errRecord['message'].length > 0
          ? errRecord['message']
          : 'JSON-RPC error';
      return {
        ok: true,
        item: {
          kind: 'response',
          idKey: idToKey(rawId),
          hasResult: false,
          result: undefined,
          error: {
            ...(rpcCode !== undefined ? { code: rpcCode } : {}),
            message: rpcMessage,
            ...(errRecord['data'] !== undefined ? { data: errRecord['data'] } : {}),
          },
        },
      };
    }

    return {
      ok: true,
      item: {
        kind: 'response',
        idKey: idToKey(rawId),
        hasResult: Object.prototype.hasOwnProperty.call(record, 'result'),
        result: record['result'],
      },
    };
  }

  if (ignoreMalformedLines) {
    return { ok: true, item: null };
  }
  return {
    ok: false,
    error: new JsonRpcError({
      code: 'protocol_error',
      message: 'Unrecognized JSON-RPC message shape',
    }),
  };
}

export const makeStdioJsonRpcClient = Effect.fn('StdioJsonRpcClient.make')(function* (
  proc: ManagedProcess,
  options?: StdioJsonRpcOptions,
): Effect.fn.Return<StdioJsonRpcClient, JsonRpcError, Scope.Scope> {
  const stdin = proc.stdin;
  const stdout = proc.stdout;
  const stderr = proc.stderr;

  if (stdin === null || stdout === null) {
    return yield* new JsonRpcError({
      code: 'protocol_error',
      message: 'ManagedProcess must have piped stdin and stdout for stdio JSON-RPC',
    });
  }

  const clientScope = yield* Effect.scope;
  const includeJsonRpcVersion = options?.includeJsonRpcVersion ?? true;
  const ignoreMalformedLines = options?.ignoreMalformedLines ?? false;
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;

  const queue = yield* Queue.unbounded<InboundItem>();
  const writeSemaphore = Semaphore.makeUnsafe(1);
  const closedDeferred = yield* Deferred.make<void>();
  const stderrDoneDeferred = yield* Deferred.make<void>();

  const pending = new Map<string, Deferred.Deferred<unknown, JsonRpcError>>();
  let nextId = 0;
  let closed = false;
  let closedReason: JsonRpcError | undefined;

  let stderrBuf: Buffer = Buffer.alloc(0);
  const appendStderr = (chunk: Buffer) => {
    if (chunk.length === 0) {
      return;
    }
    if (chunk.length >= STDERR_TAIL_MAX_BYTES) {
      stderrBuf = Buffer.from(chunk.subarray(chunk.length - STDERR_TAIL_MAX_BYTES));
      return;
    }
    const combined = stderrBuf.length === 0 ? chunk : Buffer.concat([stderrBuf, chunk]);
    stderrBuf =
      combined.length > STDERR_TAIL_MAX_BYTES
        ? Buffer.from(combined.subarray(combined.length - STDERR_TAIL_MAX_BYTES))
        : combined;
  };

  const getStderrTail = (): string => stderrBuf.toString('utf8').trim();

  const onStderrData = (raw: Buffer | string) => {
    appendStderr(typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw);
  };
  const onStderrDone = () => {
    Deferred.doneUnsafe(stderrDoneDeferred, Effect.void);
  };

  if (stderr !== null && !stderr.readableEnded && !stderr.destroyed) {
    stderr.on('data', onStderrData);
    stderr.once('end', onStderrDone);
    stderr.once('close', onStderrDone);
    stderr.once('error', onStderrDone);
  } else {
    Deferred.doneUnsafe(stderrDoneDeferred, Effect.void);
  }

  const onStdinError = () => {
    // Handled per-write via write callback; prevent unhandled EventEmitter error.
  };
  stdin.on('error', onStdinError);

  // Line-buffered stdout reader preserving UTF-8 byte boundaries and enforcing maxLineBytes.
  let lineChunks: Array<Buffer> = [];
  let lineByteLen = 0;
  let eofOffered = false;

  const offerEof = (error?: JsonRpcError) => {
    if (eofOffered) {
      return;
    }
    eofOffered = true;
    Queue.offerUnsafe(queue, { kind: 'eof', ...(error !== undefined ? { error } : {}) });
  };

  const emitLineBuffer = (buf: Buffer): boolean => {
    const trimmedBuf = buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.subarray(0, buf.length - 1) : buf;
    const text = trimmedBuf.toString('utf8');
    const parsed = parseInboundLine(text, ignoreMalformedLines);
    if (!parsed.ok) {
      offerEof(parsed.error);
      return false;
    }
    if (parsed.item !== null) {
      Queue.offerUnsafe(queue, parsed.item);
    }
    return true;
  };

  const onStdoutData = (raw: Buffer | string) => {
    if (eofOffered) {
      return;
    }
    const chunk = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    let offset = 0;

    while (offset < chunk.length) {
      const nlIndex = chunk.indexOf(0x0a, offset);
      if (nlIndex === -1) {
        const piece = chunk.subarray(offset);
        if (lineByteLen + piece.length > maxLineBytes) {
          lineChunks = [];
          lineByteLen = 0;
          offerEof(
            new JsonRpcError({
              code: 'line_too_long',
              message: `JSON-RPC message exceeded maximum line size of ${maxLineBytes} bytes`,
            }),
          );
          return;
        }
        lineChunks.push(piece);
        lineByteLen += piece.length;
        return;
      }

      const piece = chunk.subarray(offset, nlIndex);
      if (lineByteLen + piece.length > maxLineBytes) {
        lineChunks = [];
        lineByteLen = 0;
        offerEof(
          new JsonRpcError({
            code: 'line_too_long',
            message: `JSON-RPC message exceeded maximum line size of ${maxLineBytes} bytes`,
          }),
        );
        return;
      }

      const fullLine =
        lineChunks.length === 0 ? piece : Buffer.concat([...lineChunks, piece], lineByteLen + piece.length);
      lineChunks = [];
      lineByteLen = 0;

      if (!emitLineBuffer(fullLine)) {
        return;
      }
      offset = nlIndex + 1;
    }
  };

  const onStdoutEnd = () => {
    if (!eofOffered && lineByteLen > 0) {
      const remaining = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks, lineByteLen);
      lineChunks = [];
      lineByteLen = 0;
      if (!emitLineBuffer(remaining)) {
        return;
      }
    }
    offerEof();
  };

  const onStdoutError = (cause: Error) => {
    offerEof(
      new JsonRpcError({
        code: 'closed',
        message: `JSON-RPC stdout error: ${cause.message}`,
        cause,
      }),
    );
  };

  if (stdout.readableEnded || stdout.destroyed) {
    offerEof();
  } else {
    stdout.on('data', onStdoutData);
    stdout.once('end', onStdoutEnd);
    stdout.once('close', onStdoutEnd);
    stdout.once('error', onStdoutError);
  }

  const writeLine = (payload: Record<string, unknown>, methodForError?: string): Effect.Effect<void, JsonRpcError> =>
    writeSemaphore.withPermit(
      Effect.gen(function* () {
        if (closed || stdin.destroyed || stdin.writableEnded) {
          return yield* new JsonRpcError({
            code: 'closed',
            ...(methodForError !== undefined ? { method: methodForError } : {}),
            sent: false,
            message: closedReason?.message ?? 'JSON-RPC stdio transport is closed',
          });
        }

        let serialized: string;
        try {
          serialized = `${JSON.stringify(payload)}\n`;
        } catch (cause) {
          return yield* new JsonRpcError({
            code: 'write_failed',
            ...(methodForError !== undefined ? { method: methodForError } : {}),
            sent: false,
            message: `Failed to serialize JSON-RPC message: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          });
        }

        yield* Effect.callback<void, JsonRpcError>((resume) => {
          let settled = false;
          const finish = (err?: Error | null) => {
            if (settled) {
              return;
            }
            settled = true;
            if (err !== undefined && err !== null) {
              resume(
                Effect.fail(
                  new JsonRpcError({
                    code: 'write_failed',
                    ...(methodForError !== undefined ? { method: methodForError } : {}),
                    sent: true,
                    message: `Failed to write JSON-RPC message: ${err.message}`,
                    cause: err,
                  }),
                ),
              );
              return;
            }
            resume(Effect.void);
          };

          try {
            stdin.write(serialized, 'utf8', finish);
          } catch (cause) {
            finish(cause instanceof Error ? cause : new Error(String(cause)));
          }
        });
      }),
    );

  const buildClosedError = (baseError?: JsonRpcError): JsonRpcError => {
    const tail = getStderrTail();
    if (baseError !== undefined) {
      if (tail.length > 0 && !baseError.message.includes(tail)) {
        return new JsonRpcError({
          code: baseError.code,
          message: `${baseError.message} (stderr: ${tail})`,
          ...(baseError.cause !== undefined ? { cause: baseError.cause } : {}),
        });
      }
      return baseError;
    }
    return new JsonRpcError({
      code: 'closed',
      message: tail.length > 0 ? `JSON-RPC stdio closed (stderr: ${tail})` : 'JSON-RPC stdio closed',
    });
  };

  const failAllPending = (err: JsonRpcError) => {
    for (const [key, deferred] of pending) {
      pending.delete(key);
      Deferred.doneUnsafe(deferred, Effect.fail(err));
    }
  };

  const dispatchServerRequest = (id: JsonRpcId, method: string, params: unknown) =>
    Effect.gen(function* () {
      if (options?.onServerRequest === undefined) {
        const reply: Record<string, unknown> = {
          ...(includeJsonRpcVersion ? { jsonrpc: '2.0' } : {}),
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
        yield* writeLine(reply, method).pipe(Effect.ignore);
        return;
      }

      const exit = yield* Effect.exit(options.onServerRequest(method, params));
      if (Exit.isSuccess(exit)) {
        const reply: Record<string, unknown> = {
          ...(includeJsonRpcVersion ? { jsonrpc: '2.0' } : {}),
          id,
          result: exit.value,
        };
        yield* writeLine(reply, method).pipe(Effect.ignore);
        return;
      }

      if (Cause.hasInterrupts(exit.cause)) {
        const found = Cause.findInterrupt(exit.cause);
        return yield* Effect.failCause(
          found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt(),
        );
      }

      const squashed = Cause.squash(exit.cause);
      const errObj =
        squashed instanceof JsonRpcServerRequestError
          ? {
              code: squashed.code,
              message: squashed.message,
              ...(squashed.data !== undefined ? { data: squashed.data } : {}),
            }
          : {
              code: -32603,
              message: squashed instanceof Error ? squashed.message : String(squashed),
            };
      const reply: Record<string, unknown> = {
        ...(includeJsonRpcVersion ? { jsonrpc: '2.0' } : {}),
        id,
        error: errObj,
      };
      yield* writeLine(reply, method).pipe(Effect.ignore);
    });

  // Strict FIFO dispatcher fiber processing all inbound messages in arrival order.
  const dispatcherFiber = yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const item = yield* Queue.take(queue);
        if (item.kind === 'eof') {
          // Give stderr a brief window to flush startup/crash diagnostics before failing pending calls.
          yield* Deferred.await(stderrDoneDeferred).pipe(
            Effect.timeoutOption(`${STDERR_DRAIN_WAIT_MS} millis`),
            Effect.ignore,
          );
          closed = true;
          closedReason = buildClosedError(item.error);
          failAllPending(closedReason);
          yield* Deferred.succeed(closedDeferred, undefined);
          return;
        }

        if (item.kind === 'notification') {
          if (options?.onNotification !== undefined) {
            const noteExit = yield* Effect.exit(options.onNotification(item.method, item.params));
            if (Exit.isFailure(noteExit) && Cause.hasInterrupts(noteExit.cause)) {
              return yield* Effect.failCause(noteExit.cause);
            }
          }
          continue;
        }

        if (item.kind === 'response') {
          const deferred = pending.get(item.idKey);
          if (deferred !== undefined) {
            pending.delete(item.idKey);
            if (item.error !== undefined) {
              Deferred.doneUnsafe(
                deferred,
                Effect.fail(
                  new JsonRpcError({
                    code: 'rpc_error',
                    message: item.error.message,
                    ...(item.error.code !== undefined ? { rpcCode: item.error.code } : {}),
                    ...(item.error.data !== undefined ? { rpcData: item.error.data } : {}),
                    sent: true,
                  }),
                ),
              );
            } else {
              Deferred.doneUnsafe(deferred, Effect.succeed(item.result));
            }
          }
          continue;
        }

        // Server-initiated request: run concurrently in client scope so long tool calls do not block reads.
        yield* Effect.forkIn(dispatchServerRequest(item.id, item.method, item.params), clientScope);
      }
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (!closed) {
            closed = true;
            if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
              const squashed = Cause.squash(exit.cause);
              closedReason = buildClosedError(
                new JsonRpcError({
                  code: 'protocol_error',
                  message: `JSON-RPC dispatcher terminated unexpectedly: ${squashed instanceof Error ? squashed.message : String(squashed)}`,
                  cause: squashed,
                }),
              );
            } else {
              closedReason = closedReason ?? buildClosedError();
            }
            failAllPending(closedReason);
            Deferred.doneUnsafe(closedDeferred, Effect.void);
          }
        }),
      ),
    ),
    clientScope,
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      stdout.off('data', onStdoutData);
      stdout.off('end', onStdoutEnd);
      stdout.off('close', onStdoutEnd);
      stdout.off('error', onStdoutError);
      if (stderr !== null) {
        stderr.off('data', onStderrData);
        stderr.off('end', onStderrDone);
        stderr.off('close', onStderrDone);
        stderr.off('error', onStderrDone);
      }
      stdin.off('error', onStdinError);
      closed = true;
      const err = closedReason ?? buildClosedError();
      failAllPending(err);
      Deferred.doneUnsafe(closedDeferred, Effect.void);
      yield* Fiber.interrupt(dispatcherFiber).pipe(Effect.ignore);
    }),
  );

  const request = Effect.fn('StdioJsonRpcClient.request')(function* (
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Effect.fn.Return<unknown, JsonRpcError> {
    if (closed) {
      return yield* new JsonRpcError({
        code: 'closed',
        method,
        sent: false,
        message: closedReason?.message ?? 'JSON-RPC stdio transport is closed',
      });
    }

    const id = ++nextId;
    const key = idToKey(id);
    const replyDeferred = yield* Deferred.make<unknown, JsonRpcError>();
    pending.set(key, replyDeferred);

    const payload: Record<string, unknown> = {
      ...(includeJsonRpcVersion ? { jsonrpc: '2.0' } : {}),
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const cleanupPending = Effect.sync(() => {
      pending.delete(key);
    });

    return yield* Effect.gen(function* () {
      yield* writeLine(payload, method);

      const awaitReply = Deferred.await(replyDeferred).pipe(
        Effect.mapError((err) =>
          err.method === undefined
            ? new JsonRpcError({
                code: err.code,
                method,
                message: `${method}: ${err.message}`,
                ...(err.rpcCode !== undefined ? { rpcCode: err.rpcCode } : {}),
                ...(err.rpcData !== undefined ? { rpcData: err.rpcData } : {}),
                ...(err.sent !== undefined ? { sent: err.sent } : { sent: true }),
                ...(err.cause !== undefined ? { cause: err.cause } : {}),
              })
            : err,
        ),
      );

      if (timeoutMs === undefined) {
        return yield* awaitReply;
      }

      const resultOption = yield* awaitReply.pipe(Effect.timeoutOption(`${Math.max(1, Math.round(timeoutMs))} millis`));
      if (Option.isNone(resultOption)) {
        return yield* new JsonRpcError({
          code: 'timeout',
          method,
          sent: true,
          message: `JSON-RPC request "${method}" timed out after ${timeoutMs}ms`,
        });
      }
      return resultOption.value;
    }).pipe(Effect.ensuring(cleanupPending));
  });

  const notify = Effect.fn('StdioJsonRpcClient.notify')(function* (
    method: string,
    params?: unknown,
  ): Effect.fn.Return<void, JsonRpcError> {
    const payload: Record<string, unknown> = {
      ...(includeJsonRpcVersion ? { jsonrpc: '2.0' } : {}),
      method,
      ...(params !== undefined ? { params } : {}),
    };
    yield* writeLine(payload, method);
  });

  const closeStdin: Effect.Effect<void> = Effect.sync(() => {
    try {
      if (!stdin.destroyed && !stdin.writableEnded) {
        stdin.end();
      }
    } catch {
      // Ignore close errors during shutdown.
    }
  });

  return {
    request,
    notify,
    closeStdin,
    closed: Deferred.await(closedDeferred),
    stderrTail: Effect.sync(getStderrTail),
  };
});
