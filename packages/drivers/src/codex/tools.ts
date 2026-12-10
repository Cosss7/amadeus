import { CollaborationToolInput, type CollaborationToolDefinition } from '@amadeus/contract';
import { DriverError, type CollaborationToolInvoker } from '@amadeus/execution';
import { Cause, Effect, Exit, Option, Predicate, Schema } from 'effect';

const TOOL_CALL_TIMEOUT_MS = 20_000;

export interface CodexDynamicToolDefinition {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface CodexToolCallResult {
  readonly success: boolean;
  readonly contentItems: ReadonlyArray<{ readonly type: 'inputText'; readonly text: string }>;
}

export interface ActiveCodexTurnState {
  readonly isActiveTurn: (threadId: string, turnId: string) => boolean;
}

export function toCodexDynamicTools(
  tools: ReadonlyArray<CollaborationToolDefinition>,
): readonly CodexDynamicToolDefinition[] {
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

function makeToolFailure(code: string, message: string): CodexToolCallResult {
  return {
    success: false,
    contentItems: [
      {
        type: 'inputText',
        text: JSON.stringify({ failure: { code, message } }),
      },
    ],
  };
}

function makeToolSuccess(payload: unknown): CodexToolCallResult {
  return {
    success: true,
    contentItems: [
      {
        type: 'inputText',
        text: JSON.stringify(payload),
      },
    ],
  };
}

const decodeToolInput = Schema.decodeUnknownEffect(CollaborationToolInput, { onExcessProperty: 'error' });

function extractDriverFailureCode(err: DriverError): string {
  const cause = err.cause;
  if (Predicate.isObject(cause) && !Array.isArray(cause)) {
    const code = (cause as Record<string, unknown>)['code'];
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return err.code === 'invalid_config' ? 'invalid_argument' : err.code;
}

export const handleCodexDynamicToolCall = Effect.fn('CodexTools.handleDynamicToolCall')(function* (
  params: unknown,
  state: ActiveCodexTurnState,
  allowedTools: ReadonlyArray<CollaborationToolDefinition>,
  invoker: CollaborationToolInvoker,
): Effect.fn.Return<CodexToolCallResult> {
  if (!Predicate.isObject(params) || Array.isArray(params)) {
    return makeToolFailure('invalid_argument', 'Tool arguments must be an object');
  }

  const record = params as Record<string, unknown>;
  const threadId = typeof record['threadId'] === 'string' ? record['threadId'] : '';
  const turnId = typeof record['turnId'] === 'string' ? record['turnId'] : '';
  const callId = typeof record['callId'] === 'string' ? record['callId'] : '';
  const toolName = typeof record['tool'] === 'string' ? record['tool'] : '';
  const namespace = typeof record['namespace'] === 'string' ? record['namespace'] : '';
  const rawArguments = record['arguments'];

  if (!Predicate.isObject(rawArguments) || Array.isArray(rawArguments)) {
    return makeToolFailure('invalid_argument', 'Tool arguments must be an object');
  }

  if (!state.isActiveTurn(threadId, turnId)) {
    return makeToolFailure('activity_inactive', 'the tool call does not belong to the current Codex turn');
  }

  if (namespace.length > 0) {
    return makeToolFailure('invalid_argument', 'unsupported collaboration tool');
  }

  const definition = allowedTools.find((tool) => tool.name === toolName);
  if (definition === undefined) {
    return makeToolFailure('invalid_argument', `unsupported collaboration tool "${toolName}"`);
  }

  const argsRecord = rawArguments as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(argsRecord, 'action') ||
    Object.prototype.hasOwnProperty.call(argsRecord, 'operationId')
  ) {
    return makeToolFailure('invalid_argument', 'Tool arguments must not contain reserved fields (action, operationId)');
  }

  let operationId: string | undefined;
  if (definition.writes) {
    operationId = callId.trim();
    if (operationId.length === 0) {
      return makeToolFailure('invalid_argument', 'a tool call ID is required');
    }
  }

  const candidatePayload: Record<string, unknown> = {
    ...argsRecord,
    action: definition.name,
    ...(operationId !== undefined ? { operationId } : {}),
  };

  const decodedExit = yield* Effect.exit(decodeToolInput(candidatePayload));
  if (Exit.isFailure(decodedExit)) {
    if (Cause.hasInterrupts(decodedExit.cause)) {
      const found = Cause.findInterrupt(decodedExit.cause);
      return yield* Effect.failCause(
        found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt(),
      );
    }
    return makeToolFailure('invalid_argument', 'invalid collaboration tool arguments');
  }

  const invokeOptExit = yield* Effect.exit(
    invoker(decodedExit.value).pipe(Effect.timeoutOption(`${TOOL_CALL_TIMEOUT_MS} millis`)),
  );

  if (Exit.isFailure(invokeOptExit)) {
    if (Cause.hasInterrupts(invokeOptExit.cause)) {
      const found = Cause.findInterrupt(invokeOptExit.cause);
      return yield* Effect.failCause(
        found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt(),
      );
    }
    const squashed = Cause.squash(invokeOptExit.cause);
    if (squashed instanceof DriverError) {
      return makeToolFailure(extractDriverFailureCode(squashed), squashed.message);
    }
    return makeToolFailure('unavailable', 'the collaboration tool result is unavailable');
  }

  if (Option.isNone(invokeOptExit.value)) {
    return makeToolFailure('timeout', 'the collaboration tool invocation timed out');
  }

  return makeToolSuccess(invokeOptExit.value.value);
});
