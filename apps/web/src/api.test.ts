import {
  BadRequestError,
  ConflictError,
  DriverUnavailableError,
  ForbiddenError,
  NotFoundError,
  RouterAgentRequiredError,
  type AgentView,
  type PostRevisionView,
  type PostView,
  type ProjectDirectoryView,
  type ProjectView,
  type RouterAgentView,
  type StateView,
  type ThreadDetail,
  type ThreadSummary,
  type ThreadView,
  type WorkspaceView,
  type WorkView,
} from '@amadeus/contract';
import { describe, expect, it } from '@effect/vitest';
import * as Schema from 'effect/Schema';
import { APIError, createWorkspaceAPI } from './api.ts';
import { parseRoute } from './thread-route.ts';
import { decodeViewChangeEvent } from './workspace-changes.ts';

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly cache: RequestCache | undefined;
  readonly credentials: RequestCredentials | undefined;
  readonly headers: Record<string, string>;
  readonly bodyText: string | undefined;
}

type MockRouteHandler = (req: CapturedRequest, signal: AbortSignal | null | undefined) => Promise<Response> | Response;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function createMockFetch(handler: MockRouteHandler): {
  readonly fetch: typeof globalThis.fetch;
  readonly calls: Array<CapturedRequest>;
} {
  const calls: Array<CapturedRequest> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    let bodyText: string | undefined;
    if (typeof init?.body === 'string') {
      bodyText = init.body;
    } else if (init?.body instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(init.body);
    } else if (init?.body instanceof ArrayBuffer) {
      bodyText = new TextDecoder().decode(new Uint8Array(init.body));
    }
    const captured: CapturedRequest = {
      url,
      method,
      cache: init?.cache,
      credentials: init?.credentials,
      headers,
      bodyText,
    };
    calls.push(captured);
    return await handler(captured, init?.signal);
  }) as typeof globalThis.fetch;

  return { fetch: mockFetch, calls };
}

const BASE_URL = 'http://127.0.0.1:7801';
const NOW = '2026-12-02T12:00:00.000Z';

const sampleProjectDirectory: ProjectDirectoryView = {
  path: '/repo/demo',
  commandId: 'cmd-dir-1',
  state: 'ready',
  resolvedPath: '/repo/demo',
};

const sampleProject: ProjectView = {
  id: 'proj-1',
  name: 'Demo Project',
  createdAt: NOW,
  directory: sampleProjectDirectory,
};

const sampleAgent: AgentView = {
  id: 'agt-1',
  name: 'WorkerA',
  driverId: 'fake',
  model: 'fake-model',
  options: { reasoningEffort: 'high' },
  createdAt: NOW,
};

const sampleRouter: RouterAgentView = {
  id: 'christina',
  name: 'Christina',
  config: { driverId: 'fake', model: 'fake-router' },
};

const sampleState: StateView = {
  projects: [sampleProject],
  drivers: [
    {
      id: 'fake',
      defaultName: 'Fake',
      available: true,
      reason: '',
      models: [{ id: 'fake-model', reasoningEfforts: ['low', 'high'] }],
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
  agents: [sampleAgent],
  routerAgent: sampleRouter,
};

const sampleWork: WorkView = {
  id: 'wrk-1',
  threadId: 'thr-1',
  postId: 'pst-1',
  threadAgentId: 'ta-1',
  threadAgentName: 'WorkerA',
  sessionId: 'ses-1',
  sequence: 1,
  state: 'queued',
  canStop: true,
  createdAt: NOW,
};

const samplePost: PostView = {
  id: 'pst-1',
  threadId: 'thr-1',
  sequence: 1,
  author: { kind: 'user', id: 'user', name: 'You' },
  body: 'Hello world',
  createdAt: NOW,
  mention: { kind: 'registered_agent', id: 'agt-1', name: 'WorkerA' },
  work: sampleWork,
};

const sampleWorkspace: WorkspaceView = {
  id: 'ws-1',
  threadId: 'thr-1',
  projectId: 'proj-1',
  commandId: 'cmd-ws-1',
  state: 'ready',
  kind: 'git_worktree',
  cwd: '/workspaces/thr-1',
  baseCommit: 'abc1234',
  createdAt: NOW,
  updatedAt: NOW,
};

const sampleThread: ThreadView = {
  id: 'thr-1',
  projectId: 'proj-1',
  title: 'Test Thread',
  tags: ['backend'],
  createdAt: NOW,
};

const sampleThreadSummary: ThreadSummary = {
  ...sampleThread,
  projectName: 'Demo Project',
  lastPost: {
    id: 'pst-1',
    excerpt: 'Hello world',
    author: { kind: 'user', id: 'user', name: 'You' },
    createdAt: NOW,
  },
};

const sampleThreadDetail: ThreadDetail = {
  thread: sampleThread,
  project: sampleProject,
  posts: [samplePost],
  threadAgents: [
    {
      id: 'ta-1',
      threadId: 'thr-1',
      registeredAgentId: 'agt-1',
      name: 'WorkerA',
      sessionId: 'ses-1',
      createdAt: NOW,
    },
  ],
  workspace: sampleWorkspace,
};

const sampleRevisions: readonly PostRevisionView[] = [
  {
    revision: 1,
    body: 'Original body',
    author: { kind: 'user', id: 'user', name: 'You' },
    createdAt: NOW,
  },
  {
    revision: 2,
    body: 'Edited body',
    author: { kind: 'agent', id: 'christina', name: 'Christina' },
    createdAt: NOW,
  },
];

describe('Web contract HttpApiClient (createWorkspaceAPI)', () => {
  it('calls every AmadeusApi endpoint with no-store, same-origin, and typed payloads/responses', async () => {
    const routes: Record<string, (req: CapturedRequest) => Response> = {
      'GET /api/state': () => jsonResponse(sampleState, 200),
      'PUT /api/router-agent': () => jsonResponse(sampleRouter, 200),
      'POST /api/agents': () => jsonResponse(sampleAgent, 201),
      'POST /api/projects': () => jsonResponse(sampleProject, 201),
      'PUT /api/projects/proj-1/directory': () => jsonResponse(sampleProjectDirectory, 200),
      'POST /api/projects/proj-1/directory/retry': () => jsonResponse(sampleProjectDirectory, 200),
      'GET /api/threads': () => jsonResponse([sampleThreadSummary], 200),
      'POST /api/threads': () => jsonResponse(sampleThreadDetail, 201),
      'GET /api/threads/thr-1': () => jsonResponse(sampleThreadDetail, 200),
      'PATCH /api/threads/thr-1': () => jsonResponse({ ...sampleThread, title: 'Renamed', tags: ['v2'] }, 200),
      'POST /api/threads/thr-1/close': () => jsonResponse({ ...sampleThread, closedAt: NOW }, 200),
      'POST /api/threads/thr-1/reopen': () => jsonResponse(sampleThread, 200),
      'GET /api/threads/thr-1/posts/pst-1/revisions': () => jsonResponse(sampleRevisions, 200),
      'POST /api/threads/thr-1/posts': () => jsonResponse(samplePost, 201),
      'POST /api/threads/thr-1/workspace/retry': () => jsonResponse(sampleWorkspace, 200),
      'POST /api/threads/thr-1/works/wrk-1/cancel': () =>
        jsonResponse({ ...sampleWork, state: 'cancelled', canStop: false }, 200),
      'POST /api/threads/thr-1/works/wrk-1/stop': () =>
        jsonResponse(
          {
            ...sampleWork,
            state: 'stopping',
            canStop: false,
            diagnostic: { phase: 'stop', message: 'Stopping' },
          },
          200,
        ),
    };

    const { fetch, calls } = createMockFetch((req) => {
      const pathname = new URL(req.url).pathname;
      const key = `${req.method} ${pathname}`;
      const handler = routes[key];
      if (handler === undefined) {
        return jsonResponse(Schema.encodeSync(NotFoundError)(new NotFoundError({ message: `No route: ${key}` })), 404);
      }
      return handler(req);
    });

    const api = createWorkspaceAPI({ baseUrl: BASE_URL, fetch });

    expect(await api.state()).toEqual(sampleState);
    expect(await api.saveRouterAgent({ driverId: 'fake', model: 'fake-router' })).toEqual(sampleRouter);
    expect(
      await api.createAgent({
        name: 'WorkerA',
        driverId: 'fake',
        model: 'fake-model',
        options: { reasoningEffort: 'high' },
      }),
    ).toEqual(sampleAgent);
    expect(await api.createProject({ name: 'Demo Project', path: '/repo/demo' })).toEqual(sampleProject);
    expect(await api.saveProjectDirectory('proj-1', '/repo/demo')).toEqual(sampleProjectDirectory);
    expect(await api.retryProjectDirectory('proj-1', 'cmd-dir-1')).toEqual(sampleProjectDirectory);
    expect(await api.threads()).toEqual([sampleThreadSummary]);
    expect(
      await api.createThread({
        clientId: 'cid-1',
        title: 'Test Thread',
        tags: ['backend'],
        projectId: 'proj-1',
        body: 'Hello world',
        mention: { kind: 'registered_agent', id: 'agt-1' },
      }),
    ).toEqual(sampleThreadDetail);
    expect(await api.thread('thr-1')).toEqual(sampleThreadDetail);
    expect(await api.updateThread('thr-1', { title: 'Renamed', tags: ['v2'] })).toEqual({
      ...sampleThread,
      title: 'Renamed',
      tags: ['v2'],
    });
    expect(await api.closeThread('thr-1')).toEqual({ ...sampleThread, closedAt: NOW });
    expect(await api.reopenThread('thr-1')).toEqual(sampleThread);
    expect(await api.postRevisions('thr-1', 'pst-1')).toEqual(sampleRevisions);
    expect(
      await api.createPost('thr-1', {
        clientId: 'cid-post-1',
        body: 'Hello world',
        mention: { kind: 'registered_agent', id: 'agt-1' },
      }),
    ).toEqual(samplePost);
    expect(await api.retryWorkspace('thr-1', 'cmd-ws-1')).toEqual(sampleWorkspace);
    expect(await api.cancelWork('thr-1', 'wrk-1')).toEqual({
      ...sampleWork,
      state: 'cancelled',
      canStop: false,
    });
    expect(await api.stopWork('thr-1', 'wrk-1')).toEqual({
      ...sampleWork,
      state: 'stopping',
      canStop: false,
      diagnostic: { phase: 'stop', message: 'Stopping' },
    });

    expect(calls).toHaveLength(17);
    for (const call of calls) {
      expect(call.cache).toBe('no-store');
      expect(call.credentials).toBe('same-origin');
      expect(call.headers['x-amadeus-request']).toBe('1');
      expect(call.headers['traceparent']).toBeUndefined();
      expect(call.headers['b3']).toBeUndefined();
    }

    const bodyByRoute = new Map(calls.map((call) => [`${call.method} ${new URL(call.url).pathname}`, call.bodyText]));
    expect(JSON.parse(bodyByRoute.get('PUT /api/router-agent')!)).toEqual({
      driverId: 'fake',
      model: 'fake-router',
    });
    expect(JSON.parse(bodyByRoute.get('POST /api/agents')!)).toEqual({
      name: 'WorkerA',
      driverId: 'fake',
      model: 'fake-model',
      options: { reasoningEffort: 'high' },
    });
    expect(JSON.parse(bodyByRoute.get('POST /api/projects')!)).toEqual({
      name: 'Demo Project',
      path: '/repo/demo',
    });
    expect(JSON.parse(bodyByRoute.get('PUT /api/projects/proj-1/directory')!)).toEqual({
      path: '/repo/demo',
    });
    expect(JSON.parse(bodyByRoute.get('POST /api/projects/proj-1/directory/retry')!)).toEqual({
      commandId: 'cmd-dir-1',
    });
    expect(JSON.parse(bodyByRoute.get('POST /api/threads')!)).toEqual({
      clientId: 'cid-1',
      title: 'Test Thread',
      tags: ['backend'],
      projectId: 'proj-1',
      body: 'Hello world',
      mention: { kind: 'registered_agent', id: 'agt-1' },
    });
    expect(JSON.parse(bodyByRoute.get('PATCH /api/threads/thr-1')!)).toEqual({
      title: 'Renamed',
      tags: ['v2'],
    });
    expect(JSON.parse(bodyByRoute.get('POST /api/threads/thr-1/posts')!)).toEqual({
      clientId: 'cid-post-1',
      body: 'Hello world',
      mention: { kind: 'registered_agent', id: 'agt-1' },
    });
    expect(JSON.parse(bodyByRoute.get('POST /api/threads/thr-1/workspace/retry')!)).toEqual({
      commandId: 'cmd-ws-1',
    });

    // Bodyless POST endpoints must send no body (`undefined`).
    expect(bodyByRoute.get('POST /api/threads/thr-1/close')).toBeUndefined();
    expect(bodyByRoute.get('POST /api/threads/thr-1/reopen')).toBeUndefined();
    expect(bodyByRoute.get('POST /api/threads/thr-1/works/wrk-1/cancel')).toBeUndefined();
    expect(bodyByRoute.get('POST /api/threads/thr-1/works/wrk-1/stop')).toBeUndefined();
  });

  it('maps contract TaggedErrors and undeclared HTTP errors into APIError with status, code, and message', async () => {
    const errorCases: ReadonlyArray<{
      readonly label: string;
      readonly call: (api: ReturnType<typeof createWorkspaceAPI>) => Promise<unknown>;
      readonly status: number;
      readonly body: unknown;
      readonly expectedCode: string | undefined;
      readonly expectedMessage: string;
    }> = [
      {
        label: '400 BadRequestError',
        call: (api) => api.createProject({ name: 'Bad', path: '/bad' }),
        status: 400,
        body: Schema.encodeSync(BadRequestError)(new BadRequestError({ message: 'Invalid project path' })),
        expectedCode: 'invalid_argument',
        expectedMessage: 'Invalid project path',
      },
      {
        label: '403 RouterAgentRequiredError',
        call: (api) => api.createProject({ name: 'Demo', path: '/demo' }),
        status: 403,
        body: Schema.encodeSync(RouterAgentRequiredError)(
          new RouterAgentRequiredError({ message: 'Configure Christina first' }),
        ),
        expectedCode: 'router_agent_required',
        expectedMessage: 'Configure Christina first',
      },
      {
        label: '403 ForbiddenError on write',
        call: (api) => api.saveRouterAgent({ driverId: 'fake' }),
        status: 403,
        body: Schema.encodeSync(ForbiddenError)(new ForbiddenError({ message: 'Cross-origin write rejected' })),
        expectedCode: 'forbidden',
        expectedMessage: 'Cross-origin write rejected',
      },
      {
        label: '403 ForbiddenError undeclared on GET /api/state',
        call: (api) => api.state(),
        status: 403,
        body: Schema.encodeSync(ForbiddenError)(
          new ForbiddenError({ message: 'Host header must be a loopback address' }),
        ),
        expectedCode: 'forbidden',
        expectedMessage: 'Host header must be a loopback address',
      },
      {
        label: '404 NotFoundError',
        call: (api) => api.thread('missing-thread'),
        status: 404,
        body: Schema.encodeSync(NotFoundError)(new NotFoundError({ message: 'Thread "missing-thread" not found' })),
        expectedCode: 'not_found',
        expectedMessage: 'Thread "missing-thread" not found',
      },
      {
        label: '409 ConflictError',
        call: (api) => api.closeThread('thr-1'),
        status: 409,
        body: Schema.encodeSync(ConflictError)(new ConflictError({ message: 'Active work in progress' })),
        expectedCode: 'conflict',
        expectedMessage: 'Active work in progress',
      },
      {
        label: '409 DriverUnavailableError',
        call: (api) => api.createAgent({ name: 'Codex', driverId: 'codex' }),
        status: 409,
        body: Schema.encodeSync(DriverUnavailableError)(
          new DriverUnavailableError({ message: 'Driver codex is offline' }),
        ),
        expectedCode: 'driver_unavailable',
        expectedMessage: 'Driver codex is offline',
      },
      {
        label: '413 PayloadTooLarge undeclared JSON error',
        call: (api) => api.createPost('thr-1', { clientId: 'c1', body: 'big' }),
        status: 413,
        body: { _tag: 'PayloadTooLarge', code: 'payload_too_large', message: 'Request body exceeds 1 MiB' },
        expectedCode: 'payload_too_large',
        expectedMessage: 'Request body exceeds 1 MiB',
      },
    ];

    for (const testCase of errorCases) {
      const { fetch } = createMockFetch(() => jsonResponse(testCase.body, testCase.status));
      const api = createWorkspaceAPI({ baseUrl: BASE_URL, fetch });

      let caught: unknown;
      try {
        await testCase.call(api);
      } catch (error) {
        caught = error;
      }

      expect(caught, testCase.label).toBeInstanceOf(APIError);
      const apiError = caught as APIError;
      expect(apiError.status, testCase.label).toBe(testCase.status);
      expect(apiError.message, testCase.label).toBe(testCase.expectedMessage);
      expect(apiError.code, testCase.label).toBe(testCase.expectedCode);
    }

    // Plain-text 500 fallback
    const { fetch: fetch500 } = createMockFetch(() => new Response('Internal Server Error', { status: 500 }));
    const api500 = createWorkspaceAPI({ baseUrl: BASE_URL, fetch: fetch500 });
    await expect(api500.state()).rejects.toMatchObject({
      name: 'APIError',
      status: 500,
      message: '请求失败（500）',
    });

    // Network transport failure preserves underlying Error without misclassifying as 404
    const { fetch: fetchOffline } = createMockFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    const apiOffline = createWorkspaceAPI({ baseUrl: BASE_URL, fetch: fetchOffline });
    await expect(apiOffline.state()).rejects.toThrow('Failed to fetch');
  });

  it('percent-encodes path parameters via HttpApiClient', async () => {
    const { fetch, calls } = createMockFetch(() => jsonResponse(sampleRevisions, 200));
    const api = createWorkspaceAPI({ baseUrl: BASE_URL, fetch });

    await api.postRevisions('thr/special 1', 'pst#2');

    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe('/api/threads/thr%2Fspecial%201/posts/pst%232/revisions');
  });

  it('aborts in-flight requests cleanly via AbortSignal and enforces request timeouts', async () => {
    // 1. Pre-aborted signal does not invoke fetch.
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Aborted before start', 'AbortError'));
    const { fetch: unusedFetch, calls: unusedCalls } = createMockFetch(() => jsonResponse(sampleState));
    const apiPre = createWorkspaceAPI({ baseUrl: BASE_URL, fetch: unusedFetch });
    await expect(apiPre.state(preAborted.signal)).rejects.toThrow('Aborted before start');
    expect(unusedCalls).toHaveLength(0);

    // 2. Aborting while in-flight propagates abort to the underlying fetch signal.
    let fetchAborted = false;
    const { fetch: hangingFetch } = createMockFetch(
      (_req, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              fetchAborted = true;
              reject(new DOMException('Fetch aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );

    const apiAbort = createWorkspaceAPI({ baseUrl: BASE_URL, fetch: hangingFetch });
    const controller = new AbortController();
    const pending = apiAbort.thread('thr-1', controller.signal);
    setTimeout(() => controller.abort(new DOMException('User cancelled', 'AbortError')), 15);
    await expect(pending).rejects.toThrow('User cancelled');
    expect(fetchAborted).toBe(true);

    // 3. Timeout aborts underlying fetch and rejects with APIError(408).
    let timedOutFetchAborted = false;
    const { fetch: slowFetch } = createMockFetch(
      (_req, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              timedOutFetchAborted = true;
              reject(new DOMException('Timed out', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    const apiTimeout = createWorkspaceAPI({ baseUrl: BASE_URL, fetch: slowFetch, timeoutMs: 40 });
    let timeoutErr: unknown;
    try {
      await apiTimeout.state();
    } catch (error) {
      timeoutErr = error;
    }
    expect(timeoutErr).toBeInstanceOf(APIError);
    expect((timeoutErr as APIError).status).toBe(408);
    expect((timeoutErr as APIError).code).toBe('timeout');
    expect(timedOutFetchAborted).toBe(true);

    // 4. Timeout also bounds reading an undeclared-status error response body.
    const { fetch: slowErrorBodyFetch } = createMockFetch(
      () =>
        new Response(
          new ReadableStream({
            start() {
              // Never closes or enqueues.
            },
          }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        ),
    );
    const apiBodyTimeout = createWorkspaceAPI({ baseUrl: BASE_URL, fetch: slowErrorBodyFetch, timeoutMs: 40 });
    let bodyTimeoutErr: unknown;
    try {
      await apiBodyTimeout.state();
    } catch (error) {
      bodyTimeoutErr = error;
    }
    expect(bodyTimeoutErr).toBeInstanceOf(APIError);
    expect((bodyTimeoutErr as APIError).status).toBe(408);
    expect((bodyTimeoutErr as APIError).code).toBe('timeout');
  });
});

describe('Thread route parsing (parseRoute)', () => {
  it('accepts valid thread/post routes and rejects dot-segment traversal paths', () => {
    expect(parseRoute('#threads/thr-1')).toEqual({ kind: 'thread', id: 'thr-1' });
    expect(parseRoute('#threads/thr-1/posts/pst-1')).toEqual({ kind: 'thread', id: 'thr-1', postId: 'pst-1' });
    expect(parseRoute('#threads/.')).toEqual({ kind: 'notFound' });
    expect(parseRoute('#threads/..')).toEqual({ kind: 'notFound' });
    expect(parseRoute('#threads/%2e')).toEqual({ kind: 'notFound' });
    expect(parseRoute('#threads/%2e%2e')).toEqual({ kind: 'notFound' });
    expect(parseRoute('#threads/thr-1/posts/.')).toEqual({ kind: 'notFound' });
    expect(parseRoute('#threads/thr-1/posts/..')).toEqual({ kind: 'notFound' });
  });
});

describe('SSE ViewChangeEvent decoding (decodeViewChangeEvent)', () => {
  it('decodes valid ViewChangeEvent JSON payloads', () => {
    const decoded = decodeViewChangeEvent(JSON.stringify({ directory: true, threads: false, threadIds: ['thr-1'] }));
    expect(decoded).toEqual({
      directory: true,
      threads: false,
      threadIds: ['thr-1'],
    });
  });

  it('safely returns undefined for invalid JSON or non-conforming payloads', () => {
    expect(decodeViewChangeEvent('{not valid json')).toBeUndefined();
    expect(decodeViewChangeEvent('null')).toBeUndefined();
    expect(decodeViewChangeEvent('{}')).toBeUndefined();
    // Legacy Go payload shape using `state` instead of `directory`
    expect(decodeViewChangeEvent(JSON.stringify({ state: true, threads: false, threadIds: [] }))).toBeUndefined();
    // Wrong field types
    expect(decodeViewChangeEvent(JSON.stringify({ directory: 'yes', threads: false, threadIds: [] }))).toBeUndefined();
    expect(
      decodeViewChangeEvent(JSON.stringify({ directory: true, threads: false, threadIds: [123] })),
    ).toBeUndefined();
  });
});
