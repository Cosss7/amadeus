import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { HttpApi, HttpApiClient, OpenApi } from 'effect/http-api';
import {
  AgentExecutionConfig,
  AmadeusApi,
  AMADEUS_VERSION,
  BadRequestError,
  ConflictError,
  CreateAgentInput,
  CreatePostInput,
  CreateProjectInput,
  CreateThreadInput,
  DriverOptions,
  DriverUnavailableError,
  ForbiddenError,
  HealthView,
  MentionInput,
  NotFoundError,
  RetryCommandInput,
  RouterAgentRequiredError,
  RouterToolInput,
  SetProjectDirectoryInput,
  StateView,
  ThreadDetail,
  ToolAuthMiddleware,
  UnauthorizedToolError,
  UpdateThreadInput,
  ViewChangeEvent,
  WorkerContextPostRef,
  WorkerReadThreadQuery,
  WorkerReadThreadResponse,
} from './index.ts';

describe('@amadeus/contract schemas & errors', () => {
  it('round-trips key collaboration and state DTOs', () => {
    const stateInput = {
      projects: [
        {
          id: 'proj_1',
          name: 'Amadeus',
          createdAt: '2026-12-02T00:00:00.000Z',
          directory: {
            path: '/workspace/amadeus',
            commandId: 'cmd_dir_1',
            state: 'ready' as const,
            resolvedPath: '/workspace/amadeus',
          },
        },
      ],
      drivers: [
        {
          id: 'fake',
          defaultName: 'Fake',
          available: true,
          reason: '',
          models: [{ id: 'fake-model', reasoningEfforts: ['medium', 'high'] }],
          supportsReasoningEffort: true,
        },
      ],
      routerDrivers: [
        {
          id: 'fake',
          defaultName: 'Fake',
          available: true,
          reason: '',
        },
      ],
      agents: [
        {
          id: 'agent_1',
          name: 'WorkerA',
          driverId: 'fake',
          model: 'fake-model',
          options: { reasoningEffort: 'high' },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      routerAgent: {
        id: 'router',
        name: 'Christina',
        config: {
          driverId: 'fake',
          model: 'fake-model',
        },
      },
    };

    const decodedState = Schema.decodeUnknownSync(StateView)(stateInput);
    expect(Schema.encodeSync(StateView)(decodedState)).toEqual(stateInput);

    const threadDetailInput = {
      thread: {
        id: 'thread_1',
        projectId: 'proj_1',
        title: 'M1 contract verification',
        tags: ['m1', 'effect-v4'],
        createdAt: '2026-12-02T00:00:00.000Z',
      },
      project: stateInput.projects[0]!,
      posts: [
        {
          id: 'post_1',
          threadId: 'thread_1',
          sequence: 1,
          author: { kind: 'user' as const, id: 'local_user', name: '你' },
          body: 'Please verify the schemas.',
          createdAt: '2026-12-02T00:00:00.000Z',
          mention: { kind: 'registered_agent' as const, id: 'agent_1', name: 'WorkerA' },
          work: {
            id: 'work_1',
            threadId: 'thread_1',
            postId: 'post_1',
            threadAgentId: 'ta_1',
            threadAgentName: 'WorkerA',
            sessionId: 'sess_1',
            sequence: 1,
            state: 'running' as const,
            diagnostic: { phase: 'execute' as const, message: 'running turn' },
            inputAccepted: true,
            canStop: true,
            createdAt: '2026-12-02T00:00:00.000Z',
          },
        },
      ],
      threadAgents: [
        {
          id: 'ta_1',
          threadId: 'thread_1',
          registeredAgentId: 'agent_1',
          name: 'WorkerA',
          sessionId: 'sess_1',
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      workspace: {
        id: 'ws_1',
        threadId: 'thread_1',
        projectId: 'proj_1',
        commandId: 'cmd_ws_1',
        state: 'ready' as const,
        kind: 'git_worktree' as const,
        cwd: '/workspace/.amadeus/worktrees/thread_1',
        baseCommit: '0123456789abcdef',
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:01.000Z',
      },
    };

    const decodedDetail = Schema.decodeUnknownSync(ThreadDetail)(threadDetailInput);
    expect(Schema.encodeSync(ThreadDetail)(decodedDetail)).toEqual(threadDetailInput);

    const viewChange = Schema.decodeUnknownSync(ViewChangeEvent)({
      directory: true,
      threads: false,
      threadIds: ['thread_1'],
    });
    expect(viewChange).toEqual({ directory: true, threads: false, threadIds: ['thread_1'] });

    const createThread = Schema.decodeUnknownSync(CreateThreadInput)({
      clientId: 'client_1',
      title: 'Hello',
      projectId: 'proj_1',
      body: 'World',
    });
    expect(createThread.title).toBe('Hello');

    const readResp = Schema.decodeUnknownSync(WorkerReadThreadResponse)({
      thread: threadDetailInput.thread,
      posts: [
        {
          id: 'post_1',
          sequence: 1,
          revision: 1,
          author: { kind: 'user', id: 'local_user', name: '你' },
          body: 'Initial body',
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      threadAgents: threadDetailInput.threadAgents,
      hasMore: false,
    });
    expect(readResp.posts[0]?.revision).toBe(1);
    expect(AMADEUS_VERSION).toBe('0.1.0');

    const health = Schema.decodeUnknownSync(HealthView)({
      ok: true,
      version: AMADEUS_VERSION,
      pid: 12345,
    });
    expect(health).toEqual({ ok: true, version: AMADEUS_VERSION, pid: 12345 });
  });

  it('enforces NonEmptyString and numeric bounds on input schemas', () => {
    expect(() => Schema.decodeUnknownSync(DriverOptions)({ profile: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(DriverOptions)({ reasoningEffort: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(AgentExecutionConfig)({ driverId: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(CreateAgentInput)({ name: '', driverId: 'fake' })).toThrow();
    expect(() => Schema.decodeUnknownSync(CreateAgentInput)({ name: 'A', driverId: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(CreateProjectInput)({ name: '', path: '/repo' })).toThrow();
    expect(() => Schema.decodeUnknownSync(CreateProjectInput)({ name: 'P', path: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(SetProjectDirectoryInput)({ path: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(RetryCommandInput)({ commandId: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(MentionInput)({ kind: 'registered_agent', id: '' })).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(CreateThreadInput)({
        clientId: '',
        title: 'T',
        projectId: 'p1',
        body: 'B',
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(CreateThreadInput)({
        clientId: 'c1',
        title: 'T',
        projectId: 'p1',
        body: 'B',
        tags: [''],
      }),
    ).toThrow();
    expect(() => Schema.decodeUnknownSync(UpdateThreadInput)({ title: '' })).toThrow();
    expect(() => Schema.decodeUnknownSync(UpdateThreadInput)({ tags: ['ok', ''] })).toThrow();
    expect(() => Schema.decodeUnknownSync(CreatePostInput)({ clientId: 'c1', body: '' })).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(CreatePostInput)({ clientId: 'c1', body: 'hi', replyToPostId: '' }),
    ).toThrow();

    // Numeric bounds: afterSequence >= 0 (decoded from URL query string), revision >= 1
    expect(Schema.decodeUnknownSync(WorkerReadThreadQuery)({ threadId: 't1', afterSequence: '0' })).toEqual({
      threadId: 't1',
      afterSequence: 0,
    });
    expect(Schema.decodeUnknownSync(WorkerReadThreadQuery)({ threadId: 't1', afterSequence: '5' })).toEqual({
      threadId: 't1',
      afterSequence: 5,
    });
    expect(Schema.encodeSync(WorkerReadThreadQuery)({ threadId: 't1', afterSequence: 5 })).toEqual({
      threadId: 't1',
      afterSequence: '5',
    });
    expect(() => Schema.decodeUnknownSync(WorkerReadThreadQuery)({ threadId: 't1', afterSequence: '-1' })).toThrow();
    expect(() => Schema.decodeUnknownSync(WorkerReadThreadQuery)({ threadId: 't1', afterSequence: '1.5' })).toThrow();
    expect(() => Schema.decodeUnknownSync(WorkerReadThreadQuery)({ threadId: 't1', afterSequence: 'abc' })).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(RouterToolInput)({ action: 'read_thread', threadId: 't1', afterSequence: -1 }),
    ).toThrow();

    expect(Schema.decodeUnknownSync(WorkerContextPostRef)({ postId: 'p1', revision: 1 })).toEqual({
      postId: 'p1',
      revision: 1,
    });
    expect(() => Schema.decodeUnknownSync(WorkerContextPostRef)({ postId: 'p1', revision: 0 })).toThrow();
    expect(() => Schema.decodeUnknownSync(WorkerContextPostRef)({ postId: 'p1', revision: -2 })).toThrow();
  });

  it('decodes all 9 Christina RouterToolInput union variants and rejects invalid payloads', () => {
    const decodeRouterTool = Schema.decodeUnknownSync(RouterToolInput);

    const validInputs = [
      { action: 'list_threads' },
      { action: 'read_thread', threadId: 't_1', afterSequence: 0 },
      {
        action: 'prepare_worker_context',
        operationId: 'op_1',
        posts: [{ postId: 'p_1', revision: 1 }],
        note: 'Focus on the schema tests.',
      },
      {
        action: 'create_thread',
        operationId: 'op_2',
        title: 'Follow-up',
        body: 'Start work',
        tags: ['backend'],
        mention: { kind: 'registered_agent', id: 'agent_1' },
        workerContext: { note: 'Keep scope tight' },
      },
      {
        action: 'update_thread',
        operationId: 'op_3',
        threadId: 't_1',
        title: 'Renamed',
        tags: ['updated'],
      },
      {
        action: 'publish_post',
        operationId: 'op_4',
        threadId: 't_1',
        body: 'Status update',
        mention: { kind: 'thread_agent', id: 'ta_1' },
      },
      {
        action: 'edit_post',
        operationId: 'op_5',
        threadId: 't_1',
        postId: 'p_1',
        body: 'Edited body',
      },
      {
        action: 'close_thread',
        operationId: 'op_6',
        threadId: 't_1',
        finalBody: 'Closing with summary.',
      },
      {
        action: 'reopen_thread',
        operationId: 'op_7',
        threadId: 't_1',
      },
    ];

    for (const input of validInputs) {
      const decoded = decodeRouterTool(input);
      expect(decoded).toEqual(input);
    }

    expect(() => decodeRouterTool({ action: 'unknown_tool' })).toThrow();
    expect(() => decodeRouterTool({ action: 'edit_post', operationId: 'op_x', threadId: 't_1' })).toThrow();
    expect(() =>
      decodeRouterTool({
        action: 'create_thread',
        operationId: 'op_y',
        title: 'Invalid mention',
        body: 'body',
        mention: { kind: 'thread_agent', id: 'ta_1' },
      }),
    ).toThrow();
  });

  it.effect('populates TaggedError codes and HTTP status annotations', () =>
    Effect.gen(function* () {
      const cases = [
        [BadRequestError, new BadRequestError({ message: 'bad' }), 'invalid_argument', 400],
        [UnauthorizedToolError, new UnauthorizedToolError({ message: 'unauth' }), 'unauthorized', 401],
        [ForbiddenError, new ForbiddenError({ message: 'forbidden' }), 'forbidden', 403],
        [
          RouterAgentRequiredError,
          new RouterAgentRequiredError({ message: 'no router' }),
          'router_agent_required',
          403,
        ],
        [NotFoundError, new NotFoundError({ message: 'missing' }), 'not_found', 404],
        [ConflictError, new ConflictError({ message: 'conflict' }), 'conflict', 409],
        [DriverUnavailableError, new DriverUnavailableError({ message: 'offline' }), 'driver_unavailable', 409],
      ] as const;

      for (const [ErrorSchema, instance, expectedCode, expectedStatus] of cases) {
        expect(instance.code).toBe(expectedCode);
        expect(ErrorSchema.ast.annotations?.httpApiStatus).toBe(expectedStatus);

        const encoded = Schema.encodeSync(ErrorSchema)(instance as never);
        expect(encoded).toEqual({
          _tag: instance._tag,
          code: expectedCode,
          message: instance.message,
        });
      }

      const caught = yield* Effect.fail(new RouterAgentRequiredError({ message: 'Configure Christina first' })).pipe(
        Effect.catchTag('RouterAgentRequiredError', (err) => Effect.succeed(`${err.code}:${err.message}`)),
      );
      expect(caught).toBe('router_agent_required:Configure Christina first');
    }),
  );

  it.effect('derives a typed HttpApiClient and OpenAPI spec with ToolAuthMiddleware', () =>
    Effect.gen(function* () {
      // Browser clients only need FetchHttpClient (ToolAuthMiddleware has requiredForClient: false).
      const client = yield* HttpApiClient.make(AmadeusApi, { baseUrl: 'http://127.0.0.1:4311' });

      expect(typeof client.system.health).toBe('function');
      expect(typeof client.directory.getState).toBe('function');
      expect(typeof client.directory.createAgent).toBe('function');
      expect(typeof client.directory.setRouterAgent).toBe('function');
      expect(typeof client.directory.createProject).toBe('function');
      expect(typeof client.directory.retryProjectDirectory).toBe('function');
      expect(typeof client.threads.listThreads).toBe('function');
      expect(typeof client.threads.createThread).toBe('function');
      expect(typeof client.threads.createPost).toBe('function');
      expect(typeof client.threads.listPostRevisions).toBe('function');
      expect(typeof client.threads.cancelWork).toBe('function');
      expect(typeof client.threads.stopWork).toBe('function');
      expect(typeof client.internalTools.workerPost).toBe('function');
      expect(typeof client.internalTools.workerReadThread).toBe('function');
      expect(typeof client.internalTools.routerInvoke).toBe('function');

      // ToolAuthMiddleware is attached to all internal tool endpoints and declares bearer security.
      const internalEndpoints = Object.values(AmadeusApi.groups.internalTools.endpoints);
      for (const endpoint of internalEndpoints) {
        expect(endpoint.middlewares.has(ToolAuthMiddleware as never)).toBe(true);
      }
      expect(ToolAuthMiddleware.security.bearer._tag).toBe('Http');
      expect(ToolAuthMiddleware.security.bearer.scheme).toBe('Bearer');
      expect(ToolAuthMiddleware.requiredForClient).toBe(false);

      const urls = HttpApiClient.urlBuilder(AmadeusApi, { baseUrl: 'http://127.0.0.1:4311' });
      expect(urls.system.health()).toBe('http://127.0.0.1:4311/health');
      expect(urls.directory.getProjectDirectory({ params: { id: 'p1' } })).toBe(
        'http://127.0.0.1:4311/api/projects/p1/directory',
      );
      expect(urls.threads.listPostRevisions({ params: { id: 't1', postId: 'post1' } })).toBe(
        'http://127.0.0.1:4311/api/threads/t1/posts/post1/revisions',
      );
      expect(urls.internalTools.workerReadThread({ query: { threadId: 't1', afterSequence: 3 } })).toBe(
        'http://127.0.0.1:4311/internal/tools/worker/read-thread?threadId=t1&afterSequence=3',
      );

      const spec = OpenApi.fromApi(AmadeusApi);
      expect(spec.paths['/api/agents']?.post?.responses?.['201']).toBeDefined();
      expect(spec.paths['/api/agents']?.post?.responses?.['403']).toBeDefined();
      expect(spec.paths['/api/router-agent']?.put?.responses?.['403']).toBeDefined();
      expect(spec.paths['/api/projects']?.post?.responses?.['201']).toBeDefined();
      expect(spec.paths['/api/threads']?.post?.responses?.['201']).toBeDefined();
      expect(spec.paths['/api/threads/{id}/posts']?.post?.responses?.['201']).toBeDefined();
      expect(spec.paths['/internal/tools/worker/post']?.post?.responses?.['401']).toBeDefined();
      expect(spec.paths['/internal/tools/worker/read-thread']?.get?.responses?.['401']).toBeDefined();
      expect(spec.paths['/internal/tools/router/invoke']?.post?.responses?.['401']).toBeDefined();
      expect(spec.paths['/internal/tools/router/invoke']?.post?.security).toBeDefined();

      // Request body/query/params stay strict while headers/success/error responses strip excess fields cleanly.
      expect(Option.getOrUndefined(Context.getOption(AmadeusApi.annotations, HttpApi.ParseOptions))).toEqual({
        onExcessProperty: 'error',
      });
      expect(Option.getOrUndefined(Context.getOption(AmadeusApi.annotations, HttpApi.HeadersParseOptions))).toEqual({});
      expect(Option.getOrUndefined(Context.getOption(AmadeusApi.annotations, HttpApi.SuccessParseOptions))).toEqual({});
      expect(Option.getOrUndefined(Context.getOption(AmadeusApi.annotations, HttpApi.ErrorParseOptions))).toEqual({});

      const stubHttpClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ ok: true, version: AMADEUS_VERSION, pid: 42, extraServerField: 'ignored' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          ),
        ),
      );
      const stubClient = yield* HttpApiClient.make(AmadeusApi, { baseUrl: 'http://127.0.0.1:4311' }).pipe(
        Effect.provideService(HttpClient.HttpClient, stubHttpClient),
      );
      const decodedHealth = yield* stubClient.system.health();
      expect(decodedHealth).toEqual({ ok: true, version: AMADEUS_VERSION, pid: 42 });
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
});
