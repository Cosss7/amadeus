import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AMADEUS_VERSION, AmadeusApi, NotFoundError } from '@amadeus/contract';
import {
  CollaborationService,
  DEFAULT_SCHEDULER_CONFIG,
  MAX_POST_BODY_BYTES,
  RunMentionTargets,
  RunMentionTargetsStore,
  Scheduler,
  SchedulerConfig,
  SchedulerWakeupLive,
} from '@amadeus/domain';
import { DriverRegistryLive, FakeDriverController } from '@amadeus/drivers';
import {
  Executor,
  ExecutorConfig,
  ProcessSupervisor,
  ToolTokenRegistry,
  WorkspaceManager,
  WorkspaceManagerConfig,
} from '@amadeus/execution';
import { NodeHttpServer } from '@effect/platform-node';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Layer } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { loadServerConfig, offlineEnvironment } from './config.ts';
import { startDaemon } from './daemon.ts';
import { AmadeusDbLive } from './db/sqlite.ts';
import { buildAmadeusHttpEffect, MAX_REQUEST_BODY_BYTES, type AmadeusHttpOptions } from './http.ts';

interface RawHttpResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
  readonly chunked?: boolean;
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      if (options.chunked) {
        const buf = typeof options.body === 'string' ? Buffer.from(options.body, 'utf8') : options.body;
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < buf.length; offset += chunkSize) {
          req.write(buf.subarray(offset, offset + chunkSize));
        }
        req.end();
      } else {
        req.end(options.body);
      }
    } else {
      req.end();
    }
  });
}

async function withTempServer<A>(
  fn: (ctx: {
    readonly dir: string;
    readonly webDir: string;
    readonly projectDir: string;
    readonly baseUrl: string;
    readonly port: number;
    readonly fakeController: FakeDriverController;
  }) => Promise<A>,
  options?: { readonly sseKeepaliveMs?: number },
): Promise<A> {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-http-test-'));
  const webDir = join(dir, 'web');
  const projectDir = join(dir, 'project');
  await mkdir(join(webDir, 'assets'), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(webDir, 'index.html'), '<!doctype html><html><body>Amadeus SPA</body></html>', 'utf8');
  await writeFile(join(webDir, 'assets', 'app.js'), 'console.log("amadeus");', 'utf8');

  const configPath = join(dir, 'config.yaml');
  await writeFile(
    configPath,
    [
      'addr: 127.0.0.1:0',
      'database: test.db',
      'execution:',
      '  roots:',
      '    - ./project',
      '  workspaceRoot: ./workspaces',
    ].join('\n'),
    'utf8',
  );

  const fakeController = new FakeDriverController();
  const env = {
    ...offlineEnvironment(),
    AMADEUS_WEB_DIR: webDir,
  };

  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* loadServerConfig({ configFile: configPath, cwd: dir, env });
          const handle = yield* startDaemon({
            config,
            fakeController,
            schedulerConfig: { pollIntervalMs: 25 },
            sseKeepaliveMs: options?.sseKeepaliveMs ?? 20_000,
          });
          return yield* Effect.promise(() =>
            fn({
              dir,
              webDir,
              projectDir,
              baseUrl: handle.baseUrl,
              port: handle.port,
              fakeController,
            }),
          );
        }),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('HTTP/SSE Server', () => {
  it('serves /health with no-store, enforces loopback Host and CSRF write protection', async () => {
    await withTempServer(async ({ baseUrl, port }) => {
      // 1. /health returns { ok: true, version, pid } and Cache-Control: no-store
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('cache-control')).toBe('no-store');
      const healthJson = (await healthRes.json()) as { ok: boolean; version: string; pid: number };
      expect(healthJson).toEqual({
        ok: true,
        version: AMADEUS_VERSION,
        pid: process.pid,
      });

      // 2. Non-loopback or malformed bracketed Host header rejected with 403
      const badHost = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/health',
        headers: { host: 'evil.example.com:7801' },
      });
      expect(badHost.status).toBe(403);
      expect(JSON.parse(badHost.body)).toMatchObject({ code: 'forbidden' });

      const bracketedLocalhost = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/health',
        headers: { host: `[localhost]:${port}` },
      });
      expect(bracketedLocalhost.status).toBe(403);

      const bracketedIpv4 = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/health',
        headers: { host: `[127.0.0.1]:${port}` },
      });
      expect(bracketedIpv4.status).toBe(403);

      // 2b. Wrong Host port or omitted Host port (defaults to 80) rejected even without Origin!
      const wrongHostPort = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/health',
        headers: { host: `127.0.0.1:${port === 65000 ? 65001 : port + 1}` },
      });
      expect(wrongHostPort.status).toBe(403);
      expect(JSON.parse(wrongHostPort.body)).toMatchObject({ code: 'forbidden' });

      const missingHostPort = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/health',
        headers: { host: '127.0.0.1' },
      });
      expect(missingHostPort.status).toBe(403);

      // 2c. Cross-site GET /api/* and GET /api/events SSE rejected with 403!
      const crossSiteSse = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/api/events',
        headers: {
          host: `127.0.0.1:${port}`,
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(crossSiteSse.status).toBe(403);
      expect(crossSiteSse.headers['cache-control']).toBe('no-store');

      const crossOriginApiGet = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/api/state',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: 'http://evil.example.com',
        },
      });
      expect(crossOriginApiGet.status).toBe(403);

      // 2d. Non-JSON form submission rejected unconditionally on writes (403)
      const formPost = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/threads/thr-1/close',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'a=1',
      });
      expect(formPost.status).toBe(403);

      // 2e. Browser bodyless POST without X-Amadeus-Request or application/json rejected (403)
      const bodylessBrowserPost = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/threads/thr-1/close',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: baseUrl,
          'sec-fetch-site': 'same-origin',
        },
      });
      expect(bodylessBrowserPost.status).toBe(403);

      // 2f. Strict contract schema rejects unknown/excess properties (e.g. options.maxTokens) with JSON 400 invalid_argument!
      const excessAgentOpts = await fetch(`${baseUrl}/api/agents`, {
        method: 'POST',
        headers: {
          origin: baseUrl,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'StrictWorker',
          driverId: 'fake',
          options: { maxTokens: 4096 },
        }),
      });
      expect(excessAgentOpts.status).toBe(400);
      expect(excessAgentOpts.headers.get('cache-control')).toBe('no-store');
      expect((await excessAgentOpts.json()) as Record<string, unknown>).toMatchObject({
        _tag: 'BadRequestError',
        code: 'invalid_argument',
      });

      const excessRouterField = await fetch(`${baseUrl}/api/router-agent`, {
        method: 'PUT',
        headers: {
          origin: baseUrl,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake', unknownField: true }),
      });
      expect(excessRouterField.status).toBe(400);
      expect((await excessRouterField.json()) as Record<string, unknown>).toMatchObject({
        code: 'invalid_argument',
      });

      // 3. Cross-origin or empty Origin header rejected on writes (403)
      const badOrigin = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: 'http://evil.example.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      expect(badOrigin.status).toBe(403);

      const emptyOrigin = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: '',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      expect(emptyOrigin.status).toBe(403);

      // 4. Different loopback port Origin rejected on writes (403)
      const wrongPortOrigin = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port === 65000 ? 65001 : port + 1}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      expect(wrongPortOrigin.status).toBe(403);

      // 5. Cross-site or empty Sec-Fetch-Site rejected on writes (403)
      const badFetchSite = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      expect(badFetchSite.status).toBe(403);

      const emptyFetchSite = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          'sec-fetch-site': '',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      expect(emptyFetchSite.status).toBe(403);

      // 6. Router gate blocks POST /api/projects before Christina is configured (403 router_agent_required)
      const beforeRouter = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: {
          origin: baseUrl,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Demo', path: '/tmp' }),
      });
      expect(beforeRouter.status).toBe(403);
      expect(beforeRouter.headers.get('cache-control')).toBe('no-store');
      expect((await beforeRouter.json()) as Record<string, unknown>).toMatchObject({
        code: 'router_agent_required',
      });

      // 7. Same-origin write succeeds with Cache-Control: no-store
      const setRouter = await fetch(`${baseUrl}/api/router-agent`, {
        method: 'PUT',
        headers: {
          origin: baseUrl,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      expect(setRouter.status).toBe(200);
      expect(setRouter.headers.get('cache-control')).toBe('no-store');
    });
  });

  it('enforces the 1 MiB request body limit for both Content-Length and chunked transfers', async () => {
    await withTempServer(async ({ port }) => {
      const oversized = JSON.stringify({ driverId: 'fake', extra: 'x'.repeat(MAX_REQUEST_BODY_BYTES + 1024) });

      // Content-Length rejection -> JSON 413 payload_too_large
      const resContentLength = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(oversized, 'utf8')),
        },
        body: oversized,
      });
      expect(resContentLength.status).toBe(413);
      expect(JSON.parse(resContentLength.body)).toMatchObject({
        _tag: 'PayloadTooLarge',
        code: 'payload_too_large',
      });

      // Chunked transfer rejection -> JSON 413 payload_too_large (not empty body!)
      const resChunked = await rawHttpRequest({
        port,
        method: 'PUT',
        path: '/api/router-agent',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: oversized,
        chunked: true,
      });
      expect(resChunked.status).toBe(413);
      expect(resChunked.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(resChunked.body)).toMatchObject({
        _tag: 'PayloadTooLarge',
        code: 'payload_too_large',
      });

      // Unified domain post body limit (MAX_POST_BODY_BYTES = 512 KiB) -> JSON 400 invalid_argument
      await fetch(`http://127.0.0.1:${port}/api/router-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ driverId: 'fake' }),
      });
      const hugePostRes = await fetch(`http://127.0.0.1:${port}/api/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'huge-post-1',
          projectId: 'proj-any',
          title: 'Oversized Post',
          body: 'a'.repeat(MAX_POST_BODY_BYTES + 1),
        }),
      });
      expect(hugePostRes.status).toBe(400);
      expect((await hugePostRes.json()) as Record<string, unknown>).toMatchObject({
        code: 'invalid_argument',
      });
    });
  });

  it('enforces ToolAuthMiddleware (401 on missing/invalid/revoked token, 200 on live run token)', async () => {
    await withTempServer(async ({ baseUrl, projectDir, fakeController }) => {
      // Missing bearer token -> 401
      const noToken = await fetch(`${baseUrl}/internal/tools/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'publish_post', operationId: 'r1', body: 'hi' }),
      });
      expect(noToken.status).toBe(401);

      // Invalid bearer token -> 401
      const badToken = await fetch(`${baseUrl}/internal/tools/invoke`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer invalid-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'publish_post', operationId: 'r1', body: 'hi' }),
      });
      expect(badToken.status).toBe(401);

      let capturedToken = '';
      let workerPostStatus = 0;
      let workerReadStatus = 0;
      let workerReadAfterSeqStatus = 0;
      let workerReadAfterSeqBodies: Array<string> = [];
      let workerReadNegativeSeqStatus = 0;
      let workerForbiddenListStatus = 0;
      const doneDeferred = Deferred.makeUnsafe<void>();

      fakeController.setDefaultHandler((ctx) =>
        Effect.gen(function* () {
          yield* ctx.emitSessionOpened();
          yield* ctx.emitInputAccepted();
          const isWorker = !(ctx.request.tools?.some((t) => t.name === 'list_threads') ?? false);
          if (isWorker) {
            const endpoint = ctx.request.toolEndpoint!;
            const token = ctx.request.toolCredential!;
            capturedToken = token;

            // Call POST /internal/tools/invoke (publish_post) over real HTTP using run-scoped token
            const postRes = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  action: 'publish_post',
                  operationId: 'req-http-1',
                  body: 'Progress update via HTTP tool',
                }),
              }),
            );
            workerPostStatus = postRes.status;

            // Call POST /internal/tools/invoke (read_thread) over real HTTP (defaults to current Thread)
            const readRes = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ action: 'read_thread' }),
              }),
            );
            workerReadStatus = readRes.status;

            // Call read_thread with afterSequence=1
            const readAfterRes = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ action: 'read_thread', afterSequence: 1 }),
              }),
            );
            workerReadAfterSeqStatus = readAfterRes.status;
            if (readAfterRes.ok) {
              const afterJson = (yield* Effect.promise(() => readAfterRes.json())) as {
                posts: Array<{ body: string }>;
              };
              workerReadAfterSeqBodies = afterJson.posts.map((p) => p.body);
            }

            // Negative afterSequence must be rejected (400)
            const readNegRes = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ action: 'read_thread', afterSequence: -1 }),
              }),
            );
            workerReadNegativeSeqStatus = readNegRes.status;

            // Worker calling router-only tool list_threads must be rejected (403)
            const forbiddenRes = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ action: 'list_threads' }),
              }),
            );
            workerForbiddenListStatus = forbiddenRes.status;

            Deferred.doneUnsafe(doneDeferred, Effect.runSyncExit(Effect.void));
            return { kind: 'reply' as const, text: 'Final worker reply' };
          }
          return { kind: 'reply' as const, text: 'Christina reply' };
        }),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpApiClient.make(AmadeusApi, { baseUrl });
          yield* client.directory.setRouterAgent({ payload: { driverId: 'fake' } });
          const worker = yield* client.directory.createAgent({
            payload: { name: 'ToolWorker', driverId: 'fake' },
          });
          const project = yield* client.directory.createProject({
            payload: { name: 'ToolProj', path: projectDir },
          });
          yield* client.threads.createThread({
            payload: {
              clientId: 'tool-thread-1',
              title: 'Tool Auth Test',
              projectId: project.id,
              body: 'Run worker tool',
              mention: { kind: 'registered_agent', id: worker.id },
            },
          });

          yield* Deferred.await(doneDeferred);

          // Wait until the worker run completes and releases (revoking the token)
          for (let i = 0; i < 100; i += 1) {
            const threads = yield* client.threads.listThreads();
            const detail = yield* client.threads.getThread({ params: { id: threads[0]!.id } });
            const hasFinalReply = detail.posts.some((p) => p.body === 'Final worker reply');
            const anyActive = detail.posts.some((p) => p.work && p.work.state !== 'completed');
            if (hasFinalReply && !anyActive) {
              break;
            }
            yield* Effect.sleep('25 millis');
          }
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      );

      expect(workerPostStatus).toBe(200);
      expect(workerReadStatus).toBe(200);
      expect(workerReadAfterSeqStatus).toBe(200);
      expect(workerReadAfterSeqBodies).toEqual(['Progress update via HTTP tool']);
      expect(workerReadNegativeSeqStatus).toBe(400);
      expect(workerForbiddenListStatus).toBe(403);
      expect(capturedToken.length).toBeGreaterThan(10);

      // Once run has finished, token is revoked -> 401
      const revoked = await fetch(`${baseUrl}/internal/tools/invoke`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${capturedToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'publish_post', operationId: 'req-after-revoke', body: 'Should fail' }),
      });
      expect(revoked.status).toBe(401);
    });
  });

  it('streams SSE /api/events with initial comment, post-commit changes, and keepalive', async () => {
    await withTempServer(
      async ({ baseUrl }) => {
        const abort = new AbortController();
        const res = await fetch(`${baseUrl}/api/events`, { signal: abort.signal });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('x-accel-buffering')).toBe('no');

        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const readUntil = async (predicate: (text: string) => boolean): Promise<string> => {
          const deadline = Date.now() + 5_000;
          while (!predicate(buffer)) {
            if (Date.now() > deadline) {
              throw new Error(`Timed out waiting for SSE chunk; received so far:\n${buffer}`);
            }
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
          }
          return buffer;
        };

        // 1. Initial connected comment arrives immediately
        await readUntil((text) => text.includes(': connected\n\n'));

        // 2. Trigger a committed state change -> SSE emits event: change with JSON ViewChangeEvent
        const putRes = await fetch(`${baseUrl}/api/router-agent`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ driverId: 'fake' }),
        });
        expect(putRes.status).toBe(200);

        await readUntil((text) => text.includes('event: change\ndata: ') && text.includes('"directory":true'));

        // 3. Keepalive comment arrives periodically
        await readUntil((text) => text.includes(': keepalive\n\n'));

        abort.abort();
        await reader.cancel().catch(() => {});
      },
      { sseKeepaliveMs: 120 },
    );
  });

  it('serves static Web UI assets, SPA fallback, blocks traversal, and returns JSON 404 for unknown /api/* and /internal/*', async () => {
    await withTempServer(async ({ baseUrl, port }) => {
      // Root -> index.html
      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      expect(await rootRes.text()).toContain('Amadeus SPA');

      // Direct static asset -> proper MIME type
      const jsRes = await fetch(`${baseUrl}/assets/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('javascript');
      expect(await jsRes.text()).toContain('console.log("amadeus")');

      // Unknown SPA route -> index.html fallback
      const spaRes = await fetch(`${baseUrl}/threads/thread_123`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('content-type')).toContain('text/html');
      expect(await spaRes.text()).toContain('Amadeus SPA');

      // Path traversal attempt -> NEVER returns config.yaml!
      const traversalRes = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/%2e%2e/config.yaml',
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(traversalRes.status).toBe(404);
      expect(traversalRes.body).not.toContain('database:');

      // Unknown /api/* -> JSON 404 (NEVER index.html)
      const api404 = await fetch(`${baseUrl}/api/does-not-exist`);
      expect(api404.status).toBe(404);
      expect(api404.headers.get('content-type')).toContain('application/json');
      expect(api404.headers.get('cache-control')).toBe('no-store');
      expect((await api404.json()) as Record<string, unknown>).toMatchObject({ code: 'not_found' });

      // Unknown POST /api/* -> JSON 404
      const apiPost404 = await fetch(`${baseUrl}/api/does-not-exist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(apiPost404.status).toBe(404);
      expect(apiPost404.headers.get('content-type')).toContain('application/json');

      // Duplicate-slash //api/missing -> JSON 404 with no-store (NEVER SPA index.html)
      const dupSlashApi404 = await rawHttpRequest({
        port,
        method: 'GET',
        path: '//api/missing',
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(dupSlashApi404.status).toBe(404);
      expect(dupSlashApi404.headers['content-type']).toContain('application/json');
      expect(dupSlashApi404.headers['cache-control']).toBe('no-store');
      expect(dupSlashApi404.body).not.toContain('Amadeus SPA');

      // Duplicate-slash //health -> Cache-Control: no-store
      const dupSlashHealth = await rawHttpRequest({
        port,
        method: 'GET',
        path: '//health',
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(dupSlashHealth.headers['cache-control']).toBe('no-store');

      // Unknown /internal/* -> JSON 404 (NEVER index.html)
      const internal404 = await fetch(`${baseUrl}/internal/unknown`);
      expect(internal404.status).toBe(404);
      expect(internal404.headers.get('content-type')).toContain('application/json');
      expect((await internal404.json()) as Record<string, unknown>).toMatchObject({ code: 'not_found' });

      // Percent-encoded /%61pi/* and /%69nternal/* -> JSON 404 (NEVER SPA index.html)
      const encodedApi404 = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/%61pi/missing',
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(encodedApi404.status).toBe(404);
      expect(encodedApi404.headers['content-type']).toContain('application/json');
      expect(encodedApi404.headers['cache-control']).toBe('no-store');
      expect(encodedApi404.body).not.toContain('Amadeus SPA');

      const encodedInternal404 = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/%69nternal/missing',
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(encodedInternal404.status).toBe(404);
      expect(encodedInternal404.headers['content-type']).toContain('application/json');
      expect(encodedInternal404.body).not.toContain('Amadeus SPA');
    });
  });

  it('forcibly closes stalled HTTP connections after shutdown grace period instead of hanging daemon teardown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'amadeus-http-stalled-'));
    const projectDir = join(dir, 'project');
    await mkdir(projectDir, { recursive: true });
    const configPath = join(dir, 'config.yaml');
    await writeFile(
      configPath,
      [
        'addr: 127.0.0.1:0',
        'database: stalled.db',
        'execution:',
        '  roots:',
        '    - ./project',
        '  workspaceRoot: ./workspaces',
      ].join('\n'),
      'utf8',
    );

    let socket: net.Socket | undefined;
    try {
      const elapsedMs = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* loadServerConfig({
              configFile: configPath,
              cwd: dir,
              env: offlineEnvironment(),
            });
            const handle = yield* startDaemon({
              config,
              fakeController: new FakeDriverController(),
              schedulerConfig: { pollIntervalMs: 25 },
              httpShutdownGraceMs: 250,
            });

            // Open a stalled half-sent HTTP POST request that never finishes sending its body!
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve, reject) => {
                  const s = net.connect({ host: '127.0.0.1', port: handle.port }, () => {
                    s.write(
                      `POST /api/agents HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n\r\n{`,
                    );
                    setTimeout(resolve, 60);
                  });
                  s.on('error', () => {
                    // Expected ECONNRESET once closeAllConnections destroys the socket.
                  });
                  s.once('error', reject);
                  socket = s;
                }),
            );

            const startedAt = Date.now();
            yield* handle.stop;
            return Date.now() - startedAt;
          }),
        ),
      );

      // Must force-close right after the 250ms grace window (well under 3 seconds).
      expect(elapsedMs).toBeLessThan(3_000);
    } finally {
      socket?.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('prevents cross-site bypasses via uppercase, percent-encoded, or semicolon paths and enforces canonical /api and /internal prefixes', async () => {
    await withTempServer(async ({ baseUrl, port }) => {
      // 1. Cross-site / cross-origin bypass attempts on uppercase, percent-encoded, and semicolon-delimited paths -> 403 + no-store
      const crossSiteCases: ReadonlyArray<{ readonly path: string; readonly headers: Record<string, string> }> = [
        { path: '/API/state', headers: { 'sec-fetch-site': 'cross-site' } },
        { path: '/%61pi/state', headers: { 'sec-fetch-site': 'cross-site' } },
        { path: '/API/events', headers: { 'sec-fetch-site': 'cross-site' } },
        { path: '/%61pi/events', headers: { 'sec-fetch-site': 'cross-site' } },
        { path: '/api/state;x=1', headers: { 'sec-fetch-site': 'cross-site' } },
        { path: '/api/events;x=1', headers: { 'sec-fetch-site': 'cross-site' } },
        { path: '/API/state', headers: { origin: 'http://evil.example.com' } },
        { path: '/%61pi/state', headers: { origin: 'http://evil.example.com' } },
        { path: '/api/state;x=1', headers: { origin: 'http://evil.example.com' } },
        { path: '/%2fapi/state', headers: { origin: 'http://evil.example.com' } },
      ];

      for (const tc of crossSiteCases) {
        const res = await rawHttpRequest({
          port,
          method: 'GET',
          path: tc.path,
          headers: {
            host: `127.0.0.1:${port}`,
            ...tc.headers,
          },
        });
        expect(res.status, `Expected 403 for cross-site GET ${tc.path}`).toBe(403);
        expect(res.headers['cache-control'], `Expected no-store for cross-site GET ${tc.path}`).toBe('no-store');
        expect(JSON.parse(res.body)).toMatchObject({
          _tag: 'ForbiddenError',
          code: 'forbidden',
        });
      }

      // Cross-site write to non-canonical /INTERNAL/tools/* or /%69nternal/tools/* MUST NOT be misclassified as isInternalTool
      for (const nonCanonicalInternal of ['/INTERNAL/tools/invoke', '/%69nternal/tools/invoke']) {
        const crossSiteInternal = await rawHttpRequest({
          port,
          method: 'POST',
          path: nonCanonicalInternal,
          headers: {
            host: `127.0.0.1:${port}`,
            origin: 'http://evil.example.com',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ action: 'publish_post', operationId: 'r1', body: 'hi' }),
        });
        expect(crossSiteInternal.status, `Expected 403 for cross-site POST ${nonCanonicalInternal}`).toBe(403);
        expect(crossSiteInternal.headers['cache-control']).toBe('no-store');
        expect(JSON.parse(crossSiteInternal.body)).toMatchObject({ code: 'forbidden' });
      }

      // 2. Same-origin / non-cross-site requests using non-canonical case, encoded prefixes, or semicolon params -> JSON 404 + no-store
      const sameOrigin404GetPaths = [
        '/API/state',
        '/%61pi/state',
        '/API/events',
        '/%61pi/events',
        '/api/state;x=1',
        '/api/events;x=1',
        '/api;x=1/state',
        '/%2fapi/state',
        '/api/STATE',
        '/api/%73tate',
      ];

      for (const path of sameOrigin404GetPaths) {
        const res = await rawHttpRequest({
          port,
          method: 'GET',
          path,
          headers: {
            host: `127.0.0.1:${port}`,
            origin: baseUrl,
            'sec-fetch-site': 'same-origin',
          },
        });
        expect(res.status, `Expected 404 for same-origin GET ${path}`).toBe(404);
        expect(res.headers['content-type']).toContain('application/json');
        expect(res.headers['cache-control'], `Expected no-store for same-origin GET ${path}`).toBe('no-store');
        expect(res.body).not.toContain('Amadeus SPA');
        expect(JSON.parse(res.body)).toMatchObject({
          _tag: 'NotFoundError',
          code: 'not_found',
        });
      }

      for (const postPath of ['/API/nonexistent', '/INTERNAL/tools/invoke', '/%69nternal/tools/invoke']) {
        const res = await rawHttpRequest({
          port,
          method: 'POST',
          path: postPath,
          headers: {
            host: `127.0.0.1:${port}`,
            'content-type': 'application/json',
          },
          body: '{}',
        });
        expect(res.status, `Expected 404 for POST ${postPath}`).toBe(404);
        expect(res.headers['content-type']).toContain('application/json');
        expect(res.headers['cache-control'], `Expected no-store for POST ${postPath}`).toBe('no-store');
        expect(JSON.parse(res.body)).toMatchObject({
          _tag: 'NotFoundError',
          code: 'not_found',
        });
      }

      // 3. Malformed percent-encoding rejected in global middleware with JSON 400 invalid_argument + no-store
      for (const badPath of ['/%E0%A4%A', '/api/%E0%A4%A']) {
        const res = await rawHttpRequest({
          port,
          method: 'GET',
          path: badPath,
          headers: { host: `127.0.0.1:${port}` },
        });
        expect(res.status, `Expected 400 for malformed path ${badPath}`).toBe(400);
        expect(res.headers['content-type']).toContain('application/json');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(JSON.parse(res.body)).toMatchObject({
          _tag: 'BadRequestError',
          code: 'invalid_argument',
        });
      }
    });
  });

  it('returns 503 shutting_down for external routes when isShuttingDown() is true while keeping /internal/tools/* reachable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'amadeus-http-shutdown-gate-'));
    const webDir = join(dir, 'web');
    const projectDir = join(dir, 'project');
    await mkdir(webDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(webDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>', 'utf8');

    let shuttingDown = false;
    let boundPort: number | undefined;
    let boundBaseUrl: string | undefined;

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fakeController = new FakeDriverController();
            const workerEntered = yield* Deferred.make<void>();
            const allowWorkerTools = yield* Deferred.make<void>();
            const workerFinishedTools = yield* Deferred.make<{
              readonly postStatus: number;
              readonly readStatus: number;
              readonly token: string;
            }>();

            fakeController.setDefaultHandler((ctx) =>
              Effect.gen(function* () {
                yield* ctx.emitSessionOpened();
                yield* ctx.emitInputAccepted();
                const isWorker = !(ctx.request.tools?.some((t) => t.name === 'list_threads') ?? false);
                if (isWorker) {
                  const endpoint = ctx.request.toolEndpoint!;
                  const token = ctx.request.toolCredential!;

                  yield* Deferred.succeed(workerEntered, undefined);
                  yield* Deferred.await(allowWorkerTools);

                  const postRes = yield* Effect.promise(() =>
                    fetch(endpoint, {
                      method: 'POST',
                      headers: {
                        authorization: `Bearer ${token}`,
                        'content-type': 'application/json',
                      },
                      body: JSON.stringify({
                        action: 'publish_post',
                        operationId: 'req-during-shutdown',
                        body: 'In-flight worker progress during shutdown',
                      }),
                    }),
                  );

                  const readRes = yield* Effect.promise(() =>
                    fetch(endpoint, {
                      method: 'POST',
                      headers: {
                        authorization: `Bearer ${token}`,
                        'content-type': 'application/json',
                      },
                      body: JSON.stringify({ action: 'read_thread' }),
                    }),
                  );

                  yield* Deferred.succeed(workerFinishedTools, {
                    postStatus: postRes.status,
                    readStatus: readRes.status,
                    token,
                  });
                  return { kind: 'reply' as const, text: 'Completed during grace window' };
                }
                return { kind: 'reply' as const, text: 'Router reply' };
              }),
            );

            const processSupervisorLayer = ProcessSupervisor.layer;
            const workspaceLayer = WorkspaceManager.layer.pipe(
              Layer.provide(
                Layer.succeed(WorkspaceManagerConfig, {
                  authorizedRoots: [projectDir],
                  workspaceStorageRoot: join(dir, 'workspaces'),
                }),
              ),
              Layer.provide(processSupervisorLayer),
            );
            const driverLayer = DriverRegistryLive({
              disableAutoDiscovery: true,
              enableFakeDriver: true,
              fakeController,
              dsh: { configDir: dir, workingDir: dir, env: offlineEnvironment(), disableAutoDiscovery: true },
              codex: { configDir: dir, workingDir: dir, env: offlineEnvironment(), disableAutoDiscovery: true },
            }).pipe(Layer.provide(processSupervisorLayer));

            const foundationLayer = Layer.mergeAll(
              AmadeusDbLive({ filename: ':memory:' }),
              processSupervisorLayer,
              workspaceLayer,
              driverLayer,
              ToolTokenRegistry.layer,
              Layer.succeed(RunMentionTargets, new RunMentionTargetsStore()),
              NodeHttpServer.layerHttpServices,
            );

            const executorConfigObj = {
              maxConcurrent: 2,
              get toolBaseUrl(): string | undefined {
                return boundBaseUrl;
              },
            };

            const executorLayer = Executor.layer.pipe(
              Layer.provide(Layer.succeed(ExecutorConfig, executorConfigObj)),
              Layer.provideMerge(foundationLayer),
            );

            const schedulerCfg = { ...DEFAULT_SCHEDULER_CONFIG, pollIntervalMs: 25 };
            const schedulerLayer = Scheduler.layer.pipe(
              Layer.provide(Layer.succeed(SchedulerConfig, schedulerCfg)),
              Layer.provideMerge(executorLayer),
            );

            const appServicesLayer = CollaborationService.layer.pipe(
              Layer.provide(SchedulerWakeupLive),
              Layer.provide(Layer.succeed(SchedulerConfig, schedulerCfg)),
              Layer.provideMerge(schedulerLayer),
            );

            const ctx = yield* Layer.build(appServicesLayer);
            const collaboration = yield* CollaborationService.pipe(Effect.provide(ctx));
            const scheduler = yield* Scheduler.pipe(Effect.provide(ctx));

            const httpOptions: AmadeusHttpOptions = {
              webDistDir: webDir,
              getBoundPort: () => boundPort,
              isShuttingDown: () => shuttingDown,
            };

            const httpEffect = yield* buildAmadeusHttpEffect(httpOptions).pipe(Effect.provide(ctx));
            const rawServer = http.createServer();
            const httpServer = yield* NodeHttpServer.make(() => rawServer, {
              host: '127.0.0.1',
              port: 0,
            });
            if (httpServer.address._tag !== 'InetAddressV4' && httpServer.address._tag !== 'InetAddressV6') {
              throw new Error('Expected InetAddress');
            }
            boundPort = httpServer.address.port;
            boundBaseUrl = `http://127.0.0.1:${boundPort}`;
            yield* httpServer.serve(httpEffect).pipe(Effect.provide(ctx));
            yield* scheduler.start;

            yield* collaboration.setRouterAgent({ driverId: 'fake' });
            const worker = yield* collaboration.createAgent({ name: 'GateWorker', driverId: 'fake' });
            const project = yield* collaboration.createProject({ name: 'GateProj', path: projectDir });

            // Wait until project directory binding becomes ready
            for (let i = 0; i < 100; i += 1) {
              const binding = yield* collaboration.getProjectDirectory(project.id);
              if (binding.state === 'ready') {
                break;
              }
              yield* Effect.sleep('25 millis');
            }

            yield* collaboration.createThread({
              clientId: 'gate-thread-1',
              projectId: project.id,
              title: 'Shutdown Gate Thread',
              body: 'Start worker before shutdown',
              mention: { kind: 'registered_agent', id: worker.id },
            });

            yield* Deferred.await(workerEntered);

            yield* Effect.promise(async () => {
              const port = boundPort!;

              // Before shutdown: /api/state returns 200
              const stateOk = await rawHttpRequest({
                port,
                method: 'GET',
                path: '/api/state',
                headers: { host: `127.0.0.1:${port}` },
              });
              expect(stateOk.status).toBe(200);

              // Flip shutdown gate ON while worker is in-flight!
              shuttingDown = true;

              // External /api/*, /health, and SPA GET / return 503 shutting_down + no-store + connection: close
              for (const extPath of ['/api/state', '/health', '/']) {
                const res = await rawHttpRequest({
                  port,
                  method: 'GET',
                  path: extPath,
                  headers: { host: `127.0.0.1:${port}` },
                });
                expect(res.status, `Expected 503 for ${extPath} during shutdown`).toBe(503);
                expect(res.headers['cache-control']).toBe('no-store');
                expect(res.headers['connection']).toBe('close');
                expect(JSON.parse(res.body)).toMatchObject({
                  _tag: 'ServiceUnavailableError',
                  code: 'shutting_down',
                  message: 'Amadeus server is shutting down',
                });
              }

              // Cross-site requests are STILL rejected with 403 before 503
              const crossSiteDuringShutdown = await rawHttpRequest({
                port,
                method: 'GET',
                path: '/api/state',
                headers: {
                  host: `127.0.0.1:${port}`,
                  origin: 'http://evil.example.com',
                },
              });
              expect(crossSiteDuringShutdown.status).toBe(403);
            });

            // Let in-flight worker invoke canonical /internal/tools/* while shuttingDown === true!
            yield* Deferred.succeed(allowWorkerTools, undefined);
            const toolResults = yield* Deferred.await(workerFinishedTools);
            expect(toolResults.postStatus).toBe(200);
            expect(toolResults.readStatus).toBe(200);

            // Non-canonical /INTERNAL/tools/* is NOT exempted during shutdown -> 503
            const nonCanonicalTool = yield* Effect.promise(() =>
              rawHttpRequest({
                port: boundPort!,
                method: 'POST',
                path: '/INTERNAL/tools/invoke',
                headers: {
                  host: `127.0.0.1:${boundPort!}`,
                  authorization: `Bearer ${toolResults.token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ action: 'read_thread' }),
              }),
            );
            expect(nonCanonicalTool.status).toBe(503);

            yield* scheduler.shutdown({ timeoutMs: 2_000 });
          }),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps strict excess-property rejection on AmadeusApi requests without failing on excess response fields', async () => {
    const mockHttpClient = HttpClient.make((request) => {
      if (request.url.endsWith('/health')) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                ok: true,
                version: AMADEUS_VERSION,
                pid: 1234,
                extraSuccessField: 'tolerated-on-response',
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            ),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              _tag: 'NotFoundError',
              code: 'not_found',
              message: 'Thread missing',
              extraErrorField: 'tolerated-on-error',
            }),
            {
              status: 404,
              headers: { 'content-type': 'application/json' },
            },
          ),
        ),
      );
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpApiClient.make(AmadeusApi, { baseUrl: 'http://127.0.0.1:7801' });

        // Success body with extra property decodes cleanly without SchemaError defect
        const health = yield* client.system.health();
        expect(health).toEqual({
          ok: true,
          version: AMADEUS_VERSION,
          pid: 1234,
        });

        // Error body with extra property decodes cleanly into typed NotFoundError
        const threadExit = yield* client.threads.getThread({ params: { id: 'missing' } }).pipe(Effect.exit);
        expect(Exit.isFailure(threadExit)).toBe(true);
        if (Exit.isFailure(threadExit)) {
          const err = Exit.findErrorOption(threadExit);
          expect(err._tag).toBe('Some');
          if (err._tag === 'Some') {
            expect(err.value).toBeInstanceOf(NotFoundError);
          }
        }
      }).pipe(Effect.provideService(HttpClient.HttpClient, mockHttpClient)),
    );
  });
});
