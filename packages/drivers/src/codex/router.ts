import { RouterToolInput } from '@amadeus/contract';
import { DriverError, type RouterToolInvoker, type WorkerToolInput, type WorkerToolInvoker } from '@amadeus/execution';
import { Cause, Effect, Exit, Option, Predicate, Schema } from 'effect';
import type { StdioJsonRpcClient } from '../json-rpc.ts';

const ROUTER_TOOL_CALL_TIMEOUT_MS = 20_000;

export interface CodexDynamicToolDefinition {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

interface InternalToolDefinition extends CodexDynamicToolDefinition {
  readonly scoped: boolean;
  readonly writes: boolean;
}

function nonemptyTextSchema(): Record<string, unknown> {
  return { type: 'string', minLength: 1 };
}

function threadTagsSchema(): Record<string, unknown> {
  return { type: 'array', items: nonemptyTextSchema() };
}

function objectSchema(properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required: [...required] } : {}),
  };
}

function mentionSchema(...kinds: readonly string[]): Record<string, unknown> {
  return objectSchema(
    {
      kind: { type: 'string', enum: [...kinds] },
      id: nonemptyTextSchema(),
    },
    ['kind', 'id'],
  );
}

function workerContextProperties(): Record<string, unknown> {
  const postSchema = objectSchema(
    {
      postId: nonemptyTextSchema(),
      revision: { type: 'integer', minimum: 1 },
    },
    ['postId', 'revision'],
  );
  return {
    posts: {
      type: 'array',
      items: postSchema,
      description: 'Post IDs and revisions returned by read_thread.',
    },
    note: nonemptyTextSchema(),
  };
}

function defineRouterTool(
  name: string,
  description: string,
  scoped: boolean,
  writes: boolean,
  properties: Record<string, unknown> = {},
  required: readonly string[] = [],
): InternalToolDefinition {
  const mergedProperties: Record<string, unknown> = { ...properties };
  const mergedRequired = [...required];
  if (scoped) {
    mergedProperties['threadId'] = nonemptyTextSchema();
    mergedRequired.push('threadId');
  }
  return {
    type: 'function',
    name,
    description,
    inputSchema: objectSchema(mergedProperties, mergedRequired),
    scoped,
    writes,
  };
}

const INTERNAL_ROUTER_TOOLS: readonly InternalToolDefinition[] = [
  defineRouterTool('list_threads', 'List Threads and registered Worker Agents in the current project.', false, false),
  defineRouterTool(
    'read_thread',
    'Read posts and their revisions and find existing Workers in a Thread. Use nextAfterSequence from the result to read the next page.',
    true,
    false,
    { afterSequence: { type: 'integer', minimum: 0 } },
  ),
  defineRouterTool(
    'prepare_worker_context',
    'During preparation for a new Worker, submit relevant posts and a brief note. Use an empty object for no additions. The triggering Post is already included.',
    false,
    true,
    workerContextProperties(),
  ),
  defineRouterTool(
    'create_thread',
    'Create a Thread with its first Post. A registered Agent mention assigns a new Worker.',
    false,
    true,
    {
      title: nonemptyTextSchema(),
      body: nonemptyTextSchema(),
      tags: threadTagsSchema(),
      mention: mentionSchema('registered_agent'),
      workerContext: objectSchema(workerContextProperties()),
    },
    ['title', 'body'],
  ),
  defineRouterTool(
    'update_thread',
    "Change a Thread's title or replace its tags. Include at least one change.",
    true,
    true,
    {
      title: nonemptyTextSchema(),
      tags: threadTagsSchema(),
    },
  ),
  defineRouterTool(
    'publish_post',
    'Publish a Post. A registered Agent mention assigns a new Worker. An existing Thread Agent mention continues its session in the target Thread.',
    true,
    true,
    {
      body: nonemptyTextSchema(),
      mention: mentionSchema('registered_agent', 'thread_agent'),
      workerContext: objectSchema(workerContextProperties()),
    },
    ['body'],
  ),
  defineRouterTool(
    'edit_post',
    'Edit the body of a published Post. Its original author, history and mentions are preserved.',
    true,
    true,
    {
      postId: nonemptyTextSchema(),
      body: nonemptyTextSchema(),
    },
    ['postId', 'body'],
  ),
  defineRouterTool(
    'close_thread',
    'Close a Thread. To close the Thread that triggered this turn, pass your final reply as finalBody.',
    true,
    true,
    {
      finalBody: nonemptyTextSchema(),
    },
  ),
  defineRouterTool('reopen_thread', 'Reopen a Thread so it can receive Posts again.', true, true),
];

export const CODEX_ROUTER_TOOL_DEFINITIONS: readonly CodexDynamicToolDefinition[] = INTERNAL_ROUTER_TOOLS.map(
  ({ type, name, description, inputSchema }) => ({ type, name, description, inputSchema }),
);

export const CODEX_WORKER_TOOL_DEFINITIONS: readonly CodexDynamicToolDefinition[] = [
  {
    type: 'function',
    name: 'post',
    description:
      'Publish an intermediate Post to the current Thread. Include at most one @mention. Provide requestId for idempotent retries (defaults to the tool call ID).',
    inputSchema: objectSchema(
      {
        body: nonemptyTextSchema(),
        requestId: nonemptyTextSchema(),
      },
      ['body'],
    ),
  },
  {
    type: 'function',
    name: 'read_thread',
    description:
      'Read a page of Posts and existing Workers in a Thread within the current project. Defaults to the current Thread when threadId is omitted. Pass nextAfterSequence as afterSequence to read the next page.',
    inputSchema: objectSchema({
      threadId: nonemptyTextSchema(),
      afterSequence: { type: 'integer', minimum: 0 },
    }),
  },
];

const WORKER_TOOL_NAMES = new Set<string>(CODEX_WORKER_TOOL_DEFINITIONS.map((tool) => tool.name));

const ROUTER_TOOL_BY_NAME = new Map<string, InternalToolDefinition>(
  INTERNAL_ROUTER_TOOLS.map((tool) => [tool.name, tool]),
);

export const buildCodexRouterSessionConfig = Effect.fn('CodexRouter.buildSessionConfig')(function* (
  client: StdioJsonRpcClient,
  cwd: string,
  timeoutMs: number,
): Effect.fn.Return<Record<string, unknown>, DriverError> {
  const response = yield* client.request('config/read', { cwd }, timeoutMs).pipe(
    Effect.mapError(
      (err) =>
        new DriverError({
          code: err.code === 'timeout' ? 'timeout' : 'session_open_failed',
          phase: 'prepare',
          message: `Codex config/read failed: ${err.message}`,
          cause: err,
        }),
    ),
  );

  if (!Predicate.isObject(response) || Array.isArray(response)) {
    return yield* new DriverError({
      code: 'session_open_failed',
      phase: 'prepare',
      message: 'Codex config/read did not report the MCP servers configuration',
    });
  }

  const configObj = (response as Record<string, unknown>)['config'];
  if (!Predicate.isObject(configObj) || Array.isArray(configObj)) {
    return yield* new DriverError({
      code: 'session_open_failed',
      phase: 'prepare',
      message: 'Codex config/read did not report the MCP servers configuration',
    });
  }

  const mcpServers = (configObj as Record<string, unknown>)['mcp_servers'];
  if (!Predicate.isObject(mcpServers) || Array.isArray(mcpServers)) {
    return yield* new DriverError({
      code: 'session_open_failed',
      phase: 'prepare',
      message: 'Codex config/read did not report the MCP servers configuration',
    });
  }

  // Disable every inherited MCP server explicitly so user's global Codex config stays untouched.
  const disabledServers: Record<string, { readonly enabled: false }> = {};
  for (const serverName of Object.keys(mcpServers as Record<string, unknown>)) {
    disabledServers[serverName] = { enabled: false };
  }

  return {
    mcp_servers: disabledServers,
    web_search: 'disabled',
    'agents.enabled': false,
    'features.shell_tool': false,
    'features.shell_snapshot': false,
    'features.apps': false,
    'features.plugins': false,
    'features.view_image': false,
    'features.browser_use': false,
    'features.computer_use': false,
    'features.apply_patch_freeform': false,
    'features.hooks': false,
    'features.multi_agent': false,
    'features.multi_agent_v2': false,
    'features.request_permissions_tool': false,
    'features.memories': false,
    'features.goals': false,
    'features.code_mode.enabled': false,
  };
});

export interface CodexToolCallResult {
  readonly success: boolean;
  readonly contentItems: ReadonlyArray<{ readonly type: 'inputText'; readonly text: string }>;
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

export interface ActiveCodexTurnState {
  readonly isActiveTurn: (threadId: string, turnId: string) => boolean;
}

const decodeRouterToolInput = Schema.decodeUnknownEffect(RouterToolInput, { onExcessProperty: 'error' });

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

export const handleCodexDynamicToolCall = Effect.fn('CodexRouter.handleDynamicToolCall')(function* (
  params: unknown,
  state: ActiveCodexTurnState,
  invoker: RouterToolInvoker,
): Effect.fn.Return<CodexToolCallResult> {
  if (!Predicate.isObject(params) || Array.isArray(params)) {
    return makeToolFailure('invalid_argument', 'Thread tool arguments must be an object');
  }

  const record = params as Record<string, unknown>;
  const threadId = typeof record['threadId'] === 'string' ? record['threadId'] : '';
  const turnId = typeof record['turnId'] === 'string' ? record['turnId'] : '';
  const callId = typeof record['callId'] === 'string' ? record['callId'] : '';
  const toolName = typeof record['tool'] === 'string' ? record['tool'] : '';
  const namespace = typeof record['namespace'] === 'string' ? record['namespace'] : '';
  const rawArguments = record['arguments'];

  if (!Predicate.isObject(rawArguments) || Array.isArray(rawArguments)) {
    return makeToolFailure('invalid_argument', 'Thread tool arguments must be an object');
  }

  if (!state.isActiveTurn(threadId, turnId)) {
    return makeToolFailure('activity_inactive', 'the tool call does not belong to the current Codex turn');
  }

  if (namespace.length > 0) {
    return makeToolFailure('invalid_argument', 'unsupported Christina tool');
  }

  const definition = ROUTER_TOOL_BY_NAME.get(toolName);
  if (definition === undefined) {
    return makeToolFailure('invalid_argument', 'unsupported Christina tool');
  }

  const argsRecord = rawArguments as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(argsRecord, 'action') ||
    Object.prototype.hasOwnProperty.call(argsRecord, 'operationId')
  ) {
    return makeToolFailure(
      'invalid_argument',
      'Thread tool arguments must not contain reserved fields (action, operationId)',
    );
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

  const decodedExit = yield* Effect.exit(decodeRouterToolInput(candidatePayload));
  if (Exit.isFailure(decodedExit)) {
    if (Cause.hasInterrupts(decodedExit.cause)) {
      const found = Cause.findInterrupt(decodedExit.cause);
      return yield* Effect.failCause(
        found._tag === 'Success' ? Cause.interrupt(found.success.fiberId) : Cause.interrupt(),
      );
    }
    return makeToolFailure('invalid_argument', 'invalid Thread tool arguments');
  }

  const invokeOptExit = yield* Effect.exit(
    invoker(decodedExit.value, operationId).pipe(Effect.timeoutOption(`${ROUTER_TOOL_CALL_TIMEOUT_MS} millis`)),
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
    return makeToolFailure('unavailable', 'the Thread tool result is unavailable');
  }

  if (Option.isNone(invokeOptExit.value)) {
    return makeToolFailure('timeout', 'the Thread tool invocation timed out');
  }

  return makeToolSuccess(invokeOptExit.value.value);
});

export const handleCodexWorkerToolCall = Effect.fn('CodexWorker.handleDynamicToolCall')(function* (
  params: unknown,
  state: ActiveCodexTurnState,
  defaultThreadId: string | undefined,
  invoker: WorkerToolInvoker,
): Effect.fn.Return<CodexToolCallResult> {
  if (!Predicate.isObject(params) || Array.isArray(params)) {
    return makeToolFailure('invalid_argument', 'Worker tool arguments must be an object');
  }

  const record = params as Record<string, unknown>;
  const threadId = typeof record['threadId'] === 'string' ? record['threadId'] : '';
  const turnId = typeof record['turnId'] === 'string' ? record['turnId'] : '';
  const callId = typeof record['callId'] === 'string' ? record['callId'] : '';
  const toolName = typeof record['tool'] === 'string' ? record['tool'] : '';
  const namespace = typeof record['namespace'] === 'string' ? record['namespace'] : '';
  const rawArguments = record['arguments'];

  if (!Predicate.isObject(rawArguments) || Array.isArray(rawArguments)) {
    return makeToolFailure('invalid_argument', 'Worker tool arguments must be an object');
  }

  if (!state.isActiveTurn(threadId, turnId)) {
    return makeToolFailure('activity_inactive', 'the tool call does not belong to the current Codex turn');
  }

  if (namespace.length > 0 || !WORKER_TOOL_NAMES.has(toolName)) {
    return makeToolFailure('invalid_argument', 'unsupported Worker tool');
  }

  const argsRecord = rawArguments as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(argsRecord, 'action')) {
    return makeToolFailure('invalid_argument', 'Worker tool arguments must not contain reserved field "action"');
  }

  let input: WorkerToolInput;
  if (toolName === 'post') {
    for (const key of Object.keys(argsRecord)) {
      if (key !== 'body' && key !== 'requestId') {
        return makeToolFailure('invalid_argument', `Unknown argument "${key}" for post tool`);
      }
    }
    const rawBody = argsRecord['body'];
    if (typeof rawBody !== 'string' || rawBody.trim().length === 0) {
      return makeToolFailure('invalid_argument', 'Post body must be a non-empty string');
    }
    const rawRequestId = argsRecord['requestId'];
    if (rawRequestId !== undefined && (typeof rawRequestId !== 'string' || rawRequestId.trim().length === 0)) {
      return makeToolFailure('invalid_argument', 'requestId must be a non-empty string when provided');
    }
    const effectiveRequestId = (typeof rawRequestId === 'string' ? rawRequestId : callId).trim();
    if (effectiveRequestId.length === 0) {
      return makeToolFailure('invalid_argument', 'a requestId or tool call ID is required');
    }
    input = { action: 'post', requestId: effectiveRequestId, body: rawBody };
  } else {
    for (const key of Object.keys(argsRecord)) {
      if (key !== 'threadId' && key !== 'afterSequence') {
        return makeToolFailure('invalid_argument', `Unknown argument "${key}" for read_thread tool`);
      }
    }
    const rawThreadId = argsRecord['threadId'];
    if (rawThreadId !== undefined && (typeof rawThreadId !== 'string' || rawThreadId.trim().length === 0)) {
      return makeToolFailure('invalid_argument', 'threadId must be a non-empty string when provided');
    }
    const effectiveThreadId = (typeof rawThreadId === 'string' ? rawThreadId : (defaultThreadId ?? '')).trim();
    if (effectiveThreadId.length === 0) {
      return makeToolFailure('invalid_argument', 'threadId is required');
    }
    const rawAfter = argsRecord['afterSequence'];
    let afterSequence: number | undefined;
    if (rawAfter !== undefined) {
      if (typeof rawAfter !== 'number' || !Number.isSafeInteger(rawAfter) || rawAfter < 0) {
        return makeToolFailure('invalid_argument', 'afterSequence must be a safe non-negative integer');
      }
      afterSequence = rawAfter;
    }
    input = {
      action: 'read_thread',
      threadId: effectiveThreadId,
      ...(afterSequence !== undefined ? { afterSequence } : {}),
    };
  }

  const invokeOptExit = yield* Effect.exit(
    invoker(input).pipe(Effect.timeoutOption(`${ROUTER_TOOL_CALL_TIMEOUT_MS} millis`)),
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
    return makeToolFailure('unavailable', 'the Worker tool result is unavailable');
  }

  if (Option.isNone(invokeOptExit.value)) {
    return makeToolFailure('timeout', 'the Worker tool invocation timed out');
  }

  return makeToolSuccess(invokeOptExit.value.value);
});
