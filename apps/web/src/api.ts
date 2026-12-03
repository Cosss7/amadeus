import {
  AmadeusApi,
  BadRequestError,
  ConflictError,
  DriverUnavailableError,
  ForbiddenError,
  NotFoundError,
  RouterAgentRequiredError,
  UnauthorizedToolError,
  type AgentExecutionConfig,
  type AgentView,
  type CreateAgentInput,
  type CreatePostInput,
  type CreateProjectInput,
  type CreateThreadInput,
  type PostRevisionView,
  type PostView,
  type ProjectDirectoryView,
  type ProjectView,
  type RouterAgentView,
  type StateView,
  type ThreadDetail,
  type ThreadSummary,
  type ThreadView,
  type UpdateThreadInput,
  type WorkspaceView,
  type WorkView,
} from '@amadeus/contract';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

export type {
  AgentExecutionConfig,
  AgentView,
  CreateAgentInput,
  CreatePostInput,
  CreateProjectInput,
  CreateThreadInput,
  DriverCatalogEntry,
  DriverOptions,
  FailureInfo,
  MentionInput,
  MentionTargetKind,
  MentionView,
  MentionViewKind,
  ModelOption,
  PostAuthor,
  PostAuthorKind,
  PostPreview,
  PostRevisionView,
  PostView,
  ProjectDirectoryState,
  ProjectDirectoryView,
  ProjectView,
  RetryCommandInput,
  RouterAgentView,
  SetProjectDirectoryInput,
  StateView,
  ThreadAgentView,
  ThreadDetail,
  ThreadSummary,
  ThreadView,
  UpdateThreadInput,
  ViewChangeEvent,
  WorkDiagnostic,
  WorkDiagnosticPhase,
  WorkspaceKind,
  WorkspaceState,
  WorkspaceView,
  WorkState,
  WorkView,
} from '@amadeus/contract';

const DEFAULT_TIMEOUT_MS = 10_000;

export class APIError extends Error {
  readonly status: number;
  readonly code?: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'APIError';
    this.status = status;
    if (code !== undefined) {
      this.code = code;
    }
  }
}

export interface WorkspaceAPIOptions {
  readonly baseUrl?: string | URL | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractBodyError(body: unknown): {
  readonly message?: string | undefined;
  readonly code?: string | undefined;
} {
  if (!isRecord(body)) return {};
  const nested = isRecord(body['error']) ? body['error'] : undefined;
  const rawMessage = typeof body['message'] === 'string' ? body['message'] : nested?.['message'];
  const rawCode = typeof body['code'] === 'string' ? body['code'] : nested?.['code'];
  return {
    message: typeof rawMessage === 'string' && rawMessage.length > 0 ? rawMessage : undefined,
    code: typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : undefined,
  };
}

function mapContractError(error: unknown): APIError | undefined {
  if (error instanceof BadRequestError) return new APIError(400, error.message, error.code);
  if (error instanceof UnauthorizedToolError) return new APIError(401, error.message, error.code);
  if (error instanceof ForbiddenError) return new APIError(403, error.message, error.code);
  if (error instanceof RouterAgentRequiredError) return new APIError(403, error.message, error.code);
  if (error instanceof NotFoundError) return new APIError(404, error.message, error.code);
  if (error instanceof ConflictError) return new APIError(409, error.message, error.code);
  if (error instanceof DriverUnavailableError) return new APIError(409, error.message, error.code);
  return undefined;
}

function toClientError(error: unknown): Effect.Effect<Error> {
  const contractError = mapContractError(error);
  if (contractError !== undefined) {
    return Effect.succeed(contractError);
  }

  if (Cause.isTimeoutError(error)) {
    return Effect.succeed(new APIError(408, '请求超时', 'timeout'));
  }

  if (HttpClientError.isHttpClientError(error)) {
    const response = error.response;
    if (response !== undefined) {
      return response.json.pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.map((body) => {
          const { message, code } = extractBodyError(body);
          return new APIError(response.status, message ?? `请求失败（${response.status}）`, code);
        }),
      );
    }
    if (error.reason._tag === 'TransportError' && error.reason.cause instanceof Error) {
      return Effect.succeed(error.reason.cause);
    }
    return Effect.succeed(new APIError(0, error.message, error.reason._tag));
  }

  if (Schema.isSchemaError(error)) {
    return Effect.succeed(new APIError(0, error.message, 'schema_error'));
  }

  if (error instanceof Error) {
    return Effect.succeed(error);
  }

  return Effect.succeed(new Error(String(error)));
}

export function createWorkspaceAPI(options?: WorkspaceAPIOptions) {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchDeps = Layer.mergeAll(
    Layer.succeed(FetchHttpClient.RequestInit, {
      cache: 'no-store',
      credentials: 'same-origin',
    }),
    ...(options?.fetch !== undefined ? [Layer.succeed(FetchHttpClient.Fetch, options.fetch)] : []),
  );
  const httpClientLayer = FetchHttpClient.layer.pipe(Layer.provide(fetchDeps));
  const client = Effect.runSync(
    HttpApiClient.make(AmadeusApi, {
      baseUrl: options?.baseUrl ?? '',
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader('x-amadeus-request', '1')),
    }).pipe(Effect.provide(httpClientLayer)),
  );

  async function run<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
    signal?.throwIfAborted();
    const guarded = effect.pipe(
      Effect.catch((error) => toClientError(error).pipe(Effect.flatMap(Effect.fail))),
      Effect.timeout(`${timeoutMs} millis`),
      Effect.catchIf(Cause.isTimeoutError, () => Effect.fail(new APIError(408, '请求超时', 'timeout'))),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
    const exit = await Effect.runPromiseExit(guarded, signal !== undefined ? { signal } : undefined);
    signal?.throwIfAborted();
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const squashed = Cause.squash(exit.cause);
    if (squashed instanceof Error) {
      throw squashed;
    }
    throw new Error(String(squashed));
  }

  return {
    state: (signal?: AbortSignal): Promise<StateView> => run(client.directory.getState(), signal),
    createAgent: (input: CreateAgentInput, signal?: AbortSignal): Promise<AgentView> =>
      run(client.directory.createAgent({ payload: input }), signal),
    saveRouterAgent: (config: AgentExecutionConfig, signal?: AbortSignal): Promise<RouterAgentView> =>
      run(client.directory.setRouterAgent({ payload: config }), signal),
    createProject: (input: CreateProjectInput, signal?: AbortSignal): Promise<ProjectView> =>
      run(client.directory.createProject({ payload: input }), signal),
    saveProjectDirectory: (projectId: string, path: string, signal?: AbortSignal): Promise<ProjectDirectoryView> =>
      run(client.directory.setProjectDirectory({ params: { id: projectId }, payload: { path } }), signal),
    retryProjectDirectory: (
      projectId: string,
      commandId: string,
      signal?: AbortSignal,
    ): Promise<ProjectDirectoryView> =>
      run(client.directory.retryProjectDirectory({ params: { id: projectId }, payload: { commandId } }), signal),
    threads: (signal?: AbortSignal): Promise<readonly ThreadSummary[]> => run(client.threads.listThreads(), signal),
    createThread: (input: CreateThreadInput, signal?: AbortSignal): Promise<ThreadDetail> =>
      run(client.threads.createThread({ payload: input }), signal),
    thread: (id: string, signal?: AbortSignal): Promise<ThreadDetail> =>
      run(client.threads.getThread({ params: { id } }), signal),
    updateThread: (id: string, changes: UpdateThreadInput, signal?: AbortSignal): Promise<ThreadView> =>
      run(client.threads.updateThread({ params: { id }, payload: changes }), signal),
    closeThread: (id: string, signal?: AbortSignal): Promise<ThreadView> =>
      run(client.threads.closeThread({ params: { id } }), signal),
    reopenThread: (id: string, signal?: AbortSignal): Promise<ThreadView> =>
      run(client.threads.reopenThread({ params: { id } }), signal),
    postRevisions: (threadId: string, postId: string, signal?: AbortSignal): Promise<readonly PostRevisionView[]> =>
      run(client.threads.listPostRevisions({ params: { id: threadId, postId } }), signal),
    createPost: (threadId: string, input: CreatePostInput, signal?: AbortSignal): Promise<PostView> =>
      run(client.threads.createPost({ params: { id: threadId }, payload: input }), signal),
    retryWorkspace: (threadId: string, commandId: string, signal?: AbortSignal): Promise<WorkspaceView> =>
      run(client.threads.retryWorkspace({ params: { id: threadId }, payload: { commandId } }), signal),
    cancelWork: (threadId: string, workId: string, signal?: AbortSignal): Promise<WorkView> =>
      run(client.threads.cancelWork({ params: { id: threadId, workId } }), signal),
    stopWork: (threadId: string, workId: string, signal?: AbortSignal): Promise<WorkView> =>
      run(client.threads.stopWork({ params: { id: threadId, workId } }), signal),
  };
}

export const workspaceAPI = createWorkspaceAPI();
export type WorkspaceAPI = ReturnType<typeof createWorkspaceAPI>;
