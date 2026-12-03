import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  AMADEUS_VERSION,
  AmadeusApi,
  ForbiddenError,
  ToolAuthMiddleware,
  UnauthorizedToolError,
} from '@amadeus/contract';
import { CollaborationService, ViewChangeBus } from '@amadeus/domain';
import { isPathWithinRoot, ToolTokenRegistry, type ToolTokenGrant } from '@amadeus/execution';
import { ByteSize, Cause, Context, Deferred, Effect, Layer, Redacted, Stream } from 'effect';
import { HttpIncomingMessage, HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApiBuilder, HttpApiError } from 'effect/http-api';
import { isLoopbackHost } from './config.ts';

export const MAX_REQUEST_BODY_BYTES = 1_048_576; // 1 MiB
export const MAX_INTERNAL_TOOL_BODY_BYTES = 2_097_152; // 2 MiB
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;

export const AMADEUS_ROUTER_CONFIG = {
  caseSensitive: true,
  useSemicolonDelimiter: false,
  decodeStaticPath: false,
} as const;

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TEXT_ENCODER = new TextEncoder();

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

export interface AmadeusHttpOptions {
  readonly webDistDir: string;
  readonly sseKeepaliveMs?: number | undefined;
  readonly sseShutdownSignal?: Deferred.Deferred<void> | undefined;
  readonly getBoundPort?: (() => number | undefined) | undefined;
  readonly isShuttingDown?: (() => boolean) | undefined;
}

const CurrentToolGrant = Context.Reference<ToolTokenGrant | undefined>('@amadeus/server/CurrentToolGrant', {
  defaultValue: () => undefined,
});

interface ParsedRequestPath {
  readonly malformed: boolean;
  readonly normalizedDecodedPath: string;
  readonly isApi: boolean;
  readonly isInternal: boolean;
  readonly isApiOrInternal: boolean;
  readonly isInternalTool: boolean;
  readonly isNoStore: boolean;
  readonly hasNonCanonicalNamespacePrefix: boolean;
}

function stripTrailingSlashesExceptRoot(pathname: string): string {
  if (pathname.length <= 1) {
    return pathname;
  }
  return pathname.replace(/\/+$/, '') || '/';
}

function parseRequestPath(rawUrl: string): ParsedRequestPath {
  let endIndex = rawUrl.length;
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex !== -1 && queryIndex < endIndex) {
    endIndex = queryIndex;
  }
  const hashIndex = rawUrl.indexOf('#');
  if (hashIndex !== -1 && hashIndex < endIndex) {
    endIndex = hashIndex;
  }

  const rawBeforeQuery = rawUrl.slice(0, endIndex);
  const rawWithSlash = rawBeforeQuery.startsWith('/') ? rawBeforeQuery : `/${rawBeforeQuery}`;
  const collapsedRawPath = rawWithSlash.replace(/\/{2,}/g, '/');

  const rawSemiIndex = rawWithSlash.indexOf(';');
  const rawBeforeSemi = rawSemiIndex === -1 ? rawWithSlash : rawWithSlash.slice(0, rawSemiIndex);

  let decodedFull: string;
  let decodedBeforeSemi: string;
  try {
    decodedFull = decodeURIComponent(rawWithSlash);
    decodedBeforeSemi = rawSemiIndex === -1 ? decodedFull : decodeURIComponent(rawBeforeSemi);
  } catch {
    return {
      malformed: true,
      normalizedDecodedPath: '',
      isApi: false,
      isInternal: false,
      isApiOrInternal: false,
      isInternalTool: false,
      isNoStore: true,
      hasNonCanonicalNamespacePrefix: false,
    };
  }

  const normalizedDecodedPath = (decodedFull.startsWith('/') ? decodedFull : `/${decodedFull}`).replace(/\/{2,}/g, '/');

  const decodedSemiIndex = decodedBeforeSemi.indexOf(';');
  const truncatedDecoded = decodedSemiIndex === -1 ? decodedBeforeSemi : decodedBeforeSemi.slice(0, decodedSemiIndex);
  const collapsedDecoded = (truncatedDecoded.startsWith('/') ? truncatedDecoded : `/${truncatedDecoded}`).replace(
    /\/{2,}/g,
    '/',
  );
  const lowerDecodedPath = stripTrailingSlashesExceptRoot(collapsedDecoded).toLowerCase();

  const isApi = lowerDecodedPath === '/api' || lowerDecodedPath.startsWith('/api/');
  const isInternal = lowerDecodedPath === '/internal' || lowerDecodedPath.startsWith('/internal/');
  const isApiOrInternal = isApi || isInternal;
  const isNoStore = lowerDecodedPath === '/health' || isApiOrInternal;

  const hasCanonicalApiPrefix = collapsedRawPath === '/api' || collapsedRawPath.startsWith('/api/');
  const hasCanonicalInternalPrefix = collapsedRawPath === '/internal' || collapsedRawPath.startsWith('/internal/');
  const hasNonCanonicalNamespacePrefix =
    (isApi && !hasCanonicalApiPrefix) || (isInternal && !hasCanonicalInternalPrefix);

  const isInternalTool = collapsedRawPath.startsWith('/internal/tools/') && !hasNonCanonicalNamespacePrefix;

  return {
    malformed: false,
    normalizedDecodedPath,
    isApi,
    isInternal,
    isApiOrInternal,
    isInternalTool,
    isNoStore,
    hasNonCanonicalNamespacePrefix,
  };
}

function extractMediaType(rawContentType: string | undefined): string | undefined {
  if (rawContentType === undefined) {
    return undefined;
  }
  const semi = rawContentType.indexOf(';');
  const media = (semi === -1 ? rawContentType : rawContentType.slice(0, semi)).trim().toLowerCase();
  return media;
}

interface ParsedHostHeader {
  readonly host: string;
  readonly port: number | undefined;
  readonly normalizedHostHeader: string;
}

function parseLoopbackHostHeader(rawHeader: string | undefined): ParsedHostHeader | undefined {
  if (rawHeader === undefined) {
    return undefined;
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  let host: string;
  let portStr: string | undefined;

  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1) {
      return undefined;
    }
    host = trimmed.slice(1, closeBracket);
    if (host !== '::1') {
      return undefined;
    }
    const rest = trimmed.slice(closeBracket + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) {
        return undefined;
      }
      portStr = rest.slice(1);
    }
  } else {
    const colon = trimmed.indexOf(':');
    if (colon === -1) {
      host = trimmed;
    } else {
      if (trimmed.indexOf(':', colon + 1) !== -1) {
        return undefined;
      }
      host = trimmed.slice(0, colon);
      portStr = trimmed.slice(colon + 1);
    }
  }

  if (!isLoopbackHost(host)) {
    return undefined;
  }

  let port: number | undefined;
  if (portStr !== undefined) {
    if (!/^(0|[1-9][0-9]{0,4})$/.test(portStr)) {
      return undefined;
    }
    const parsedPort = Number(portStr);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      return undefined;
    }
    port = parsedPort;
  }

  const formattedHost = host === '::1' ? '[::1]' : host.toLowerCase();
  return {
    host,
    port,
    normalizedHostHeader: port !== undefined ? `${formattedHost}:${port}` : formattedHost,
  };
}

function isAllowedLoopbackOrigin(
  rawOrigin: string,
  parsedHost: ParsedHostHeader,
  boundPort: number | undefined,
): boolean {
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0 || trimmed === 'null') {
    return false;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') {
    return false;
  }
  const originHostname =
    url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  if (!isLoopbackHost(originHostname)) {
    return false;
  }
  if (url.host.toLowerCase() !== parsedHost.normalizedHostHeader) {
    return false;
  }
  if (boundPort !== undefined && boundPort > 0) {
    const effectiveOriginPort = url.port.length > 0 ? Number(url.port) : 80;
    if (effectiveOriginPort !== boundPort) {
      return false;
    }
  }
  return true;
}

function badRequestJsonResponse(message: string, noStore: boolean): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      _tag: 'BadRequestError',
      code: 'invalid_argument',
      message,
    },
    {
      status: 400,
      ...(noStore ? { headers: { 'cache-control': 'no-store' } } : {}),
    },
  );
}

function forbiddenJsonResponse(message: string, noStore: boolean): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      _tag: 'ForbiddenError',
      code: 'forbidden',
      message,
    },
    {
      status: 403,
      ...(noStore ? { headers: { 'cache-control': 'no-store' } } : {}),
    },
  );
}

function notFoundJsonResponse(noStore: boolean): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      _tag: 'NotFoundError',
      code: 'not_found',
      message: 'Not found',
    },
    {
      status: 404,
      ...(noStore ? { headers: { 'cache-control': 'no-store' } } : {}),
    },
  );
}

function payloadTooLargeResponse(
  noStore: boolean,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      _tag: 'PayloadTooLarge',
      code: 'payload_too_large',
      message: `Request body exceeds maximum size of ${maxBytes} bytes`,
    },
    {
      status: 413,
      headers: {
        connection: 'close',
        ...(noStore ? { 'cache-control': 'no-store' } : {}),
      },
    },
  );
}

function shuttingDownJsonResponse(): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      _tag: 'ServiceUnavailableError',
      code: 'shutting_down',
      message: 'Amadeus server is shutting down',
    },
    {
      status: 503,
      headers: {
        'cache-control': 'no-store',
        connection: 'close',
      },
    },
  );
}

// ---------------------------------------------------------------------------
// Tool Auth Middleware
// ---------------------------------------------------------------------------

export const ToolAuthMiddlewareLive: Layer.Layer<ToolAuthMiddleware, never, ToolTokenRegistry> = Layer.effect(
  ToolAuthMiddleware,
  Effect.gen(function* () {
    const tokenRegistry = yield* ToolTokenRegistry;
    return ToolAuthMiddleware.of({
      bearer: Effect.fn('ToolAuthMiddleware.bearer')(function* (httpEffect, { credential }) {
        const token = Redacted.value(credential);
        const grant = yield* tokenRegistry.verify(token);
        if (grant === undefined) {
          return yield* new UnauthorizedToolError({
            message: 'Missing, invalid, or revoked tool bearer token',
          });
        }
        return yield* Effect.provideService(httpEffect, CurrentToolGrant, grant);
      }),
    });
  }),
);

// ---------------------------------------------------------------------------
// HttpApi Group Handlers
// ---------------------------------------------------------------------------

const SystemHandlers = HttpApiBuilder.group(
  AmadeusApi,
  'system',
  Effect.fn(function* (handlers) {
    return handlers.handleAll({
      health: () =>
        Effect.succeed({
          ok: true as const,
          version: AMADEUS_VERSION,
          pid: process.pid,
        }),
    });
  }),
);

const DirectoryHandlers = HttpApiBuilder.group(
  AmadeusApi,
  'directory',
  Effect.fn(function* (handlers) {
    const collaboration = yield* CollaborationService;
    return handlers.handleAll({
      getState: () => collaboration.getState(),
      listAgents: () => collaboration.listAgents(),
      createAgent: ({ payload }) => collaboration.createAgent(payload),
      setRouterAgent: ({ payload }) => collaboration.setRouterAgent(payload),
      listProjects: () => collaboration.listProjects(),
      createProject: ({ payload }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.createProject(payload))),
      getProjectDirectory: ({ params }) => collaboration.getProjectDirectory(params.id),
      setProjectDirectory: ({ params, payload }) =>
        collaboration
          .requireRouterAgent()
          .pipe(Effect.andThen(collaboration.setProjectDirectory(params.id, payload.path))),
      retryProjectDirectory: ({ params, payload }) =>
        collaboration
          .requireRouterAgent()
          .pipe(Effect.andThen(collaboration.retryProjectDirectory(params.id, payload.commandId))),
    });
  }),
);

const ThreadsHandlers = HttpApiBuilder.group(
  AmadeusApi,
  'threads',
  Effect.fn(function* (handlers) {
    const collaboration = yield* CollaborationService;
    return handlers.handleAll({
      listThreads: () => collaboration.listThreads(),
      createThread: ({ payload }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.createThread(payload))),
      getThread: ({ params }) => collaboration.getThread(params.id),
      updateThread: ({ params, payload }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.updateThread(params.id, payload))),
      closeThread: ({ params }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.closeThread(params.id))),
      reopenThread: ({ params }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.reopenThread(params.id))),
      listPostRevisions: ({ params }) => collaboration.getPostRevisions(params.id, params.postId),
      createPost: ({ params, payload }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.createPost(params.id, payload))),
      retryWorkspace: ({ params, payload }) =>
        collaboration
          .requireRouterAgent()
          .pipe(Effect.andThen(collaboration.retryWorkspace(params.id, payload.commandId))),
      cancelWork: ({ params }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.cancelWork(params.id, params.workId))),
      stopWork: ({ params }) =>
        collaboration.requireRouterAgent().pipe(Effect.andThen(collaboration.stopWork(params.id, params.workId))),
    });
  }),
);

const requireToolGrant: Effect.Effect<ToolTokenGrant, ForbiddenError> = Effect.gen(function* () {
  const grant = yield* CurrentToolGrant;
  if (grant === undefined) {
    return yield* new ForbiddenError({ message: 'Missing authenticated tool grant' });
  }
  return grant;
});

const InternalToolsHandlers = HttpApiBuilder.group(
  AmadeusApi,
  'internalTools',
  Effect.fn(function* (handlers) {
    const collaboration = yield* CollaborationService;
    return handlers.handleAll({
      workerPost: ({ payload }) =>
        requireToolGrant.pipe(Effect.flatMap((grant) => collaboration.invokeWorkerPost(grant, payload))),
      workerReadThread: ({ query }) =>
        requireToolGrant.pipe(Effect.flatMap((grant) => collaboration.invokeWorkerReadThread(grant, query))),
      routerInvoke: ({ payload }) =>
        requireToolGrant.pipe(Effect.flatMap((grant) => collaboration.invokeRouterTool(grant, payload))),
    });
  }),
);

// ---------------------------------------------------------------------------
// SSE Route: GET /api/events
// ---------------------------------------------------------------------------

function makeSseRouteLayer(options: AmadeusHttpOptions) {
  const keepaliveMs = Math.max(100, Math.round(options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS));

  return HttpRouter.use(
    Effect.fn(function* (router) {
      const viewChangeBus = yield* ViewChangeBus;
      yield* router.add(
        'GET',
        '/api/events',
        Effect.sync(() => {
          const baseStream = Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* viewChangeBus.subscribeScoped;
              const initial = Stream.make(TEXT_ENCODER.encode(': connected\n\n'));
              const changes = Stream.fromSubscription(subscription).pipe(
                Stream.map((event) => TEXT_ENCODER.encode(`event: change\ndata: ${JSON.stringify(event)}\n\n`)),
              );
              const keepalives = Stream.tick(`${keepaliveMs} millis`).pipe(
                Stream.drop(1),
                Stream.map(() => TEXT_ENCODER.encode(': keepalive\n\n')),
              );
              const live = Stream.merge(changes, keepalives, { haltStrategy: 'left' });
              return Stream.concat(initial, live);
            }),
          );

          const guardedStream =
            options.sseShutdownSignal !== undefined
              ? Stream.interruptWhen(baseStream, Deferred.await(options.sseShutdownSignal))
              : baseStream;

          return HttpServerResponse.stream(guardedStream, {
            status: 200,
            contentType: 'text/event-stream; charset=utf-8',
            headers: {
              'cache-control': 'no-store',
              'x-accel-buffering': 'no',
            },
          });
        }),
      );
    }),
  );
}

// ---------------------------------------------------------------------------
// Static Web UI & SPA Fallback
// ---------------------------------------------------------------------------

function mimeTypeForFile(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

async function tryReadSafeFile(realRoot: string, candidatePath: string): Promise<Uint8Array | undefined> {
  try {
    const resolved = await realpath(candidatePath);
    if (!isPathWithinRoot(resolved, realRoot)) {
      return undefined;
    }
    const info = await stat(resolved);
    if (!info.isFile()) {
      return undefined;
    }
    const buffer = await readFile(resolved);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } catch {
    return undefined;
  }
}

function makeStaticUiHandler(webDistDir: string) {
  return Effect.fn('StaticUi.handle')(function* (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.fn.Return<HttpServerResponse.HttpServerResponse> {
    const parsedPath = parseRequestPath(request.url);
    if (parsedPath.malformed) {
      return badRequestJsonResponse('Malformed request path', true);
    }

    // Unknown /api/* and /internal/* paths MUST return JSON 404, NEVER index.html.
    if (parsedPath.isApiOrInternal) {
      return notFoundJsonResponse(true);
    }

    const normalizedDecodedPath = parsedPath.normalizedDecodedPath;
    if (normalizedDecodedPath.includes('\0') || normalizedDecodedPath.includes('\\')) {
      return notFoundJsonResponse(false);
    }

    const segments = normalizedDecodedPath.split('/').filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      return notFoundJsonResponse(false);
    }

    const realRoot = yield* Effect.tryPromise({
      try: () => realpath(webDistDir),
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));

    if (realRoot === undefined) {
      return notFoundJsonResponse(false);
    }

    // 1. Try direct asset match if a relative path was requested.
    if (segments.length > 0) {
      const candidatePath = join(realRoot, ...segments);
      const assetBytes = yield* Effect.promise(() => tryReadSafeFile(realRoot, candidatePath));
      if (assetBytes !== undefined) {
        const mimeType = mimeTypeForFile(candidatePath);
        return HttpServerResponse.uint8Array(assetBytes, {
          status: 200,
          contentType: mimeType,
          headers: mimeType.startsWith('text/html') ? { 'cache-control': 'no-cache' } : undefined,
        });
      }
    }

    // 2. Fall back to index.html for SPA routes when present.
    const indexPath = join(realRoot, 'index.html');
    const indexBytes = yield* Effect.promise(() => tryReadSafeFile(realRoot, indexPath));
    if (indexBytes !== undefined) {
      return HttpServerResponse.uint8Array(indexBytes, {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-cache' },
      });
    }

    return notFoundJsonResponse(false);
  });
}

function makeStaticUiRoutesLayer(webDistDir: string) {
  const handler = makeStaticUiHandler(webDistDir);
  return HttpRouter.addAll([HttpRouter.route('GET', '/', handler), HttpRouter.route('GET', '/*', handler)]);
}

// ---------------------------------------------------------------------------
// Security + Cache-Control + Body Limit Global Middleware
// ---------------------------------------------------------------------------

function extractRequestParseError(error: unknown): HttpServerError.RequestParseError | undefined {
  if (error instanceof HttpServerError.RequestParseError) {
    return error;
  }
  if (HttpServerError.isHttpServerError(error) && error.reason._tag === 'RequestParseError') {
    return error.reason;
  }
  return undefined;
}

function makeSecurityMiddleware(options: AmadeusHttpOptions) {
  return HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsedPath = parseRequestPath(request.url);
        const boundPort = options.getBoundPort?.();

        // 1. Loopback Host header validation (including listening port match even when Origin is absent).
        const parsedHost = parseLoopbackHostHeader(request.headers['host']);
        if (parsedHost === undefined) {
          return forbiddenJsonResponse('Host header must be a loopback address', parsedPath.isNoStore);
        }
        if (boundPort !== undefined && boundPort > 0) {
          const effectiveHostPort = parsedHost.port ?? 80;
          if (effectiveHostPort !== boundPort) {
            return forbiddenJsonResponse('Host header port does not match listening port', parsedPath.isNoStore);
          }
        }

        // 2. Reject malformed percent-encoding immediately before classification or routing.
        if (parsedPath.malformed) {
          return badRequestJsonResponse('Malformed request path', true);
        }

        // 3. Cross-origin browser protection for all /api/* routes (including GET /api/events SSE,
        //    non-canonical case/percent-encoded variants, and semicolon params) and all non-/internal/tools/* writes.
        const method = request.method.toUpperCase();
        const isInternalTool = parsedPath.isInternalTool;
        const isWrite = WRITE_METHODS.has(method);
        const secFetchSiteRaw = request.headers['sec-fetch-site'];
        const origin = request.headers['origin'];

        if (!isInternalTool && (parsedPath.isApi || isWrite)) {
          if (secFetchSiteRaw !== undefined) {
            const secFetchSite = secFetchSiteRaw.trim().toLowerCase();
            if (secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
              return forbiddenJsonResponse(
                `Cross-site request rejected (Sec-Fetch-Site: ${secFetchSite || '<empty>'})`,
                parsedPath.isNoStore,
              );
            }
          }

          if (origin !== undefined) {
            if (!isAllowedLoopbackOrigin(origin, parsedHost, boundPort)) {
              return forbiddenJsonResponse('Cross-origin request rejected (Origin mismatch)', parsedPath.isNoStore);
            }
          }
        }

        // 4. Shutdown gate: reject external intake with 503 while letting in-flight /internal/tools/* finish.
        if (options.isShuttingDown?.() === true && !isInternalTool) {
          return shuttingDownJsonResponse();
        }

        // 5. Reject non-canonical /api or /internal namespace spellings with JSON 404 + no-store.
        if (parsedPath.hasNonCanonicalNamespacePrefix) {
          return notFoundJsonResponse(true);
        }

        // 6. Defense-in-depth on non-/internal/tools/* writes: reject non-JSON form submissions and
        //    require either application/json or X-Amadeus-Request: 1 on browser-originated writes
        //    (covering bodyless POST endpoints like close/reopen/cancel/stop).
        if (!isInternalTool && isWrite) {
          const mediaType = extractMediaType(request.headers['content-type']);
          if (mediaType !== undefined && mediaType !== 'application/json') {
            return forbiddenJsonResponse(
              `Unsupported Content-Type "${mediaType || '<empty>'}" for write request`,
              parsedPath.isNoStore,
            );
          }

          const isBrowserRequest =
            origin !== undefined || secFetchSiteRaw !== undefined || request.headers['referer'] !== undefined;
          if (isBrowserRequest) {
            const hasCustomHeader = request.headers['x-amadeus-request']?.trim() === '1';
            if (mediaType !== 'application/json' && !hasCustomHeader) {
              return forbiddenJsonResponse(
                'Browser write request requires Content-Type: application/json or X-Amadeus-Request: 1',
                parsedPath.isNoStore,
              );
            }
          }
        }

        // 7. Enforce request body size limit early via Content-Length AND via MaxBodySize ref
        //    (wrapping both chunked BodyTooLarge and HttpApiSchemaError defects into structured JSON).
        const maxBodyBytes = isInternalTool ? MAX_INTERNAL_TOOL_BODY_BYTES : MAX_REQUEST_BODY_BYTES;
        const contentLengthHeader = request.headers['content-length'];
        if (contentLengthHeader !== undefined && contentLengthHeader.trim().length > 0) {
          const parsedLength = Number(contentLengthHeader.trim());
          if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
            return payloadTooLargeResponse(parsedPath.isNoStore, maxBodyBytes);
          }
        }

        const response = yield* httpEffect.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBodyBytes)),
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) {
              return Effect.failCause(cause);
            }
            const squashed = Cause.squash(cause);
            if (HttpApiError.HttpApiPayloadTooLarge.is(squashed)) {
              return Effect.succeed(payloadTooLargeResponse(parsedPath.isNoStore, maxBodyBytes));
            }
            const parseError = extractRequestParseError(squashed);
            if (parseError !== undefined) {
              if (parseError.reason === 'BodyTooLarge') {
                return Effect.succeed(payloadTooLargeResponse(parsedPath.isNoStore, maxBodyBytes));
              }
              return Effect.succeed(
                badRequestJsonResponse(
                  parseError.description ?? parseError.message ?? 'Invalid request body',
                  parsedPath.isNoStore,
                ),
              );
            }
            if (HttpApiError.HttpApiSchemaError.is(squashed)) {
              if (
                squashed.kind === 'Payload' ||
                squashed.kind === 'Params' ||
                squashed.kind === 'Query' ||
                squashed.kind === 'Headers'
              ) {
                return Effect.succeed(
                  badRequestJsonResponse(squashed.cause.message || 'Invalid request payload', parsedPath.isNoStore),
                );
              }
            }
            return Effect.failCause(cause);
          }),
        );

        // 8. Set Cache-Control: no-store on /api/*, /internal/*, and /health responses.
        if (parsedPath.isNoStore) {
          return HttpServerResponse.setHeader(response, 'cache-control', 'no-store');
        }
        return response;
      }),
    { global: true },
  );
}

// ---------------------------------------------------------------------------
// Composed Router Application Layer & HTTP Effect
// ---------------------------------------------------------------------------

export function makeAmadeusRouterLayer(options: AmadeusHttpOptions) {
  const ApiRoutes = HttpApiBuilder.layer(AmadeusApi).pipe(
    Layer.provide([SystemHandlers, DirectoryHandlers, ThreadsHandlers, InternalToolsHandlers]),
    Layer.provide(ToolAuthMiddlewareLive),
  );

  return Layer.mergeAll(
    ApiRoutes,
    makeSseRouteLayer(options),
    makeStaticUiRoutesLayer(options.webDistDir),
    makeSecurityMiddleware(options),
  ).pipe(Layer.provide(Layer.succeed(HttpRouter.RouterConfig, AMADEUS_ROUTER_CONFIG)));
}

export function buildAmadeusHttpEffect(options: AmadeusHttpOptions) {
  const routerLayer = makeAmadeusRouterLayer(options);
  return HttpRouter.toHttpEffect(routerLayer).pipe(
    Effect.provideService(HttpRouter.RouterConfig, AMADEUS_ROUTER_CONFIG),
    Effect.map((httpEffect) =>
      httpEffect.pipe(
        Effect.catchIf(
          (error): error is HttpServerError.HttpServerError =>
            HttpServerError.isHttpServerError(error) && error.reason._tag === 'RouteNotFound',
          (error) => {
            const parsedPath = parseRequestPath(error.request.url);
            if (parsedPath.malformed) {
              return Effect.succeed(badRequestJsonResponse('Malformed request path', true));
            }
            if (parsedPath.isApiOrInternal) {
              return Effect.succeed(notFoundJsonResponse(true));
            }
            return Effect.fail(error);
          },
        ),
      ),
    ),
  );
}
