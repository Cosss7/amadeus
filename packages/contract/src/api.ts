import * as Schema from 'effect/Schema';
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from 'effect/http-api';
import {
  BadRequestError,
  ConflictError,
  DriverUnavailableError,
  ForbiddenError,
  NotFoundError,
  RouterAgentRequiredError,
  UnauthorizedToolError,
} from './errors.ts';
import {
  AgentExecutionConfig,
  AgentView,
  CreateAgentInput,
  CreatePostInput,
  CreateProjectInput,
  CreateThreadInput,
  HealthView,
  PostRevisionView,
  PostView,
  ProjectDirectoryView,
  ProjectView,
  RetryCommandInput,
  RouterAgentView,
  RouterToolInput,
  RouterToolResponse,
  SetProjectDirectoryInput,
  StateView,
  ThreadDetail,
  ThreadSummary,
  ThreadView,
  UpdateThreadInput,
  WorkerPostInput,
  WorkerPostResponse,
  WorkerReadThreadQuery,
  WorkerReadThreadResponse,
  WorkspaceView,
  WorkView,
} from './models.ts';

export class ToolAuthMiddleware extends HttpApiMiddleware.Service<ToolAuthMiddleware>()(
  '@amadeus/contract/ToolAuthMiddleware',
  {
    security: {
      bearer: HttpApiSecurity.bearer,
    },
    error: UnauthorizedToolError,
    requiredForClient: false,
  },
) {}

export class SystemGroup extends HttpApiGroup.make('system').add(
  HttpApiEndpoint.get('health', '/health', {
    success: HealthView,
  }),
) {}

export class DirectoryGroup extends HttpApiGroup.make('directory').add(
  HttpApiEndpoint.get('getState', '/api/state', {
    success: StateView,
  }),
  HttpApiEndpoint.get('listAgents', '/api/agents', {
    success: Schema.Array(AgentView),
  }),
  HttpApiEndpoint.post('createAgent', '/api/agents', {
    payload: CreateAgentInput,
    success: AgentView.pipe(HttpApiSchema.status(201)),
    error: [BadRequestError, ForbiddenError, ConflictError, DriverUnavailableError],
  }),
  HttpApiEndpoint.put('setRouterAgent', '/api/router-agent', {
    payload: AgentExecutionConfig,
    success: RouterAgentView,
    error: [BadRequestError, ForbiddenError, ConflictError, DriverUnavailableError],
  }),
  HttpApiEndpoint.get('listProjects', '/api/projects', {
    success: Schema.Array(ProjectView),
  }),
  HttpApiEndpoint.post('createProject', '/api/projects', {
    payload: CreateProjectInput,
    success: ProjectView.pipe(HttpApiSchema.status(201)),
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, ConflictError],
  }),
  HttpApiEndpoint.get('getProjectDirectory', '/api/projects/:id/directory', {
    params: { id: Schema.String },
    success: ProjectDirectoryView,
    error: [NotFoundError],
  }),
  HttpApiEndpoint.put('setProjectDirectory', '/api/projects/:id/directory', {
    params: { id: Schema.String },
    payload: SetProjectDirectoryInput,
    success: ProjectDirectoryView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.post('retryProjectDirectory', '/api/projects/:id/directory/retry', {
    params: { id: Schema.String },
    payload: RetryCommandInput,
    success: ProjectDirectoryView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
) {}

export class ThreadsGroup extends HttpApiGroup.make('threads').add(
  HttpApiEndpoint.get('listThreads', '/api/threads', {
    success: Schema.Array(ThreadSummary),
  }),
  HttpApiEndpoint.post('createThread', '/api/threads', {
    payload: CreateThreadInput,
    success: ThreadDetail.pipe(HttpApiSchema.status(201)),
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.get('getThread', '/api/threads/:id', {
    params: { id: Schema.String },
    success: ThreadDetail,
    error: [NotFoundError],
  }),
  HttpApiEndpoint.patch('updateThread', '/api/threads/:id', {
    params: { id: Schema.String },
    payload: UpdateThreadInput,
    success: ThreadView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.post('closeThread', '/api/threads/:id/close', {
    params: { id: Schema.String },
    success: ThreadView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.post('reopenThread', '/api/threads/:id/reopen', {
    params: { id: Schema.String },
    success: ThreadView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.get('listPostRevisions', '/api/threads/:id/posts/:postId/revisions', {
    params: { id: Schema.String, postId: Schema.String },
    success: Schema.Array(PostRevisionView),
    error: [NotFoundError],
  }),
  HttpApiEndpoint.post('createPost', '/api/threads/:id/posts', {
    params: { id: Schema.String },
    payload: CreatePostInput,
    success: PostView.pipe(HttpApiSchema.status(201)),
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.post('retryWorkspace', '/api/threads/:id/workspace/retry', {
    params: { id: Schema.String },
    payload: RetryCommandInput,
    success: WorkspaceView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.post('cancelWork', '/api/threads/:id/works/:workId/cancel', {
    params: { id: Schema.String, workId: Schema.String },
    success: WorkView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
  HttpApiEndpoint.post('stopWork', '/api/threads/:id/works/:workId/stop', {
    params: { id: Schema.String, workId: Schema.String },
    success: WorkView,
    error: [BadRequestError, ForbiddenError, RouterAgentRequiredError, NotFoundError, ConflictError],
  }),
) {}

export class InternalToolsGroup extends HttpApiGroup.make('internalTools')
  .add(
    HttpApiEndpoint.post('workerPost', '/internal/tools/worker/post', {
      payload: WorkerPostInput,
      success: WorkerPostResponse,
      error: [BadRequestError, ForbiddenError, NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.get('workerReadThread', '/internal/tools/worker/read-thread', {
      query: WorkerReadThreadQuery,
      success: WorkerReadThreadResponse,
      error: [BadRequestError, ForbiddenError, NotFoundError],
    }),
    HttpApiEndpoint.post('routerInvoke', '/internal/tools/router/invoke', {
      payload: RouterToolInput,
      success: RouterToolResponse,
      error: [BadRequestError, ForbiddenError, NotFoundError, ConflictError],
    }),
  )
  .middleware(ToolAuthMiddleware) {}

export class AmadeusApi extends HttpApi.make('amadeus')
  .add(SystemGroup)
  .add(DirectoryGroup)
  .add(ThreadsGroup)
  .add(InternalToolsGroup)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .annotate(HttpApi.HeadersParseOptions, {})
  .annotate(HttpApi.SuccessParseOptions, {})
  .annotate(HttpApi.ErrorParseOptions, {}) {}
