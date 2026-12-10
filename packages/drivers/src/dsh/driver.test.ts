import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCollaborationToolsForRole } from '@amadeus/contract';
import { DriverError, ProcessSupervisor } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { resolveDshOptions } from './config.ts';
import { makeDshDriver } from './driver.ts';
import { discoverDshProfiles } from './profiles.ts';

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'amadeus-dsh-test-'))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

function createMockDshScript(dir: string): string {
  const scriptPath = join(dir, 'mock-dsh.mjs');
  const script = `
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const profileIdx = args.indexOf('--profile');
const profile = profileIdx >= 0 ? args[profileIdx + 1] : '';
const patchIdx = args.indexOf('--patch');
const patchFile = patchIdx >= 0 ? args[patchIdx + 1] : '';

// Catalog discovery mode
if (process.env.AMADEUS_DSH_CATALOG_FILE) {
  const filename = process.env.AMADEUS_DSH_CATALOG_FILE;
  const payload = {
    provider: process.env.AMADEUS_DSH_CATALOG_PROVIDER || 'deepseek-official',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', reasoningEfforts: ['low', 'high'] },
      { id: 'deepseek-reasoner', reasoningEfforts: ['high'] },
    ],
  };
  writeFileSync(filename + '.tmp', JSON.stringify(payload));
  renameSync(filename + '.tmp', filename);
  process.exit(0);
}

const logFile = process.env.MOCK_DSH_LOG;
function log(entry) {
  if (logFile) {
    const prev = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    writeFileSync(logFile, prev + JSON.stringify(entry) + '\\n');
  }
}

const rl = createInterface({ input: process.stdin });
let sessionId = '';
let lastPrompt = '';
let pendingWaitId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ method: msg.method, params: msg.params, profile, patchFile, dshHome: process.env.DSH_HOME });

  if (msg.method === 'initialize') {
    // When collaboration tool patch is passed, verify patch files & write ready marker unless suppressed.
    if (patchFile) {
      const patchDir = dirname(patchFile);
      const hasTool = existsSync(join(patchDir, 'amadeus-tools.mjs'));
      const hasPatch = existsSync(patchFile);
      const invFile = process.env.AMADEUS_INVOCATION_FILE || '';
      const inv = invFile && existsSync(invFile) ? JSON.parse(readFileSync(invFile, 'utf8')) : null;
      log({
        patchCheck: {
          home: process.env.DSH_HOME || '',
          patchDir,
          hasTool,
          hasPatch,
          endpoint: inv?.endpoint,
          credential: inv?.credential,
          toolNames: Array.isArray(inv?.tools) ? inv.tools.map((t) => t.name) : [],
        },
      });
      if (process.env.MOCK_DSH_SKIP_READY !== '1' && process.env.AMADEUS_TOOLS_READY_FILE) {
        writeFileSync(process.env.AMADEUS_TOOLS_READY_FILE, 'ready');
      }
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === 'session/resume') {
    if (!msg.params?.sessionId) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'session/resume requires a non-empty sessionId' } });
      return;
    }
    sessionId = msg.params.sessionId;
    send({ jsonrpc: '2.0', id: msg.id, result: { resumed: true } });
    return;
  }

  if (msg.method === 'session/working-directory/get') {
    sessionId = msg.params.sessionId;
    send({ jsonrpc: '2.0', id: msg.id, result: { cwd: process.cwd() } });
    return;
  }

  if (msg.method === 'session/prompt') {
    lastPrompt = msg.params.contentBlocks?.[0]?.text ?? '';
    send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'msg-1' } });
    return;
  }

  if (msg.method === 'session/wait') {
    if (lastPrompt.includes('WAIT_FOREVER')) {
      pendingWaitId = msg.id;
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId, event: { type: 'turn/start', data: {} } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        sessionId,
        event: {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'dsh-reply:' + lastPrompt }] } },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    setTimeout(() => process.exit(0), 10);
    return;
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('@amadeus/drivers DshDriver', () => {
  it.live('enforces config/env precedence and rejects retired sdk-minimal deployment profile', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fakeBin = join(dir, 'custom-dsh.mjs');
        writeFileSync(fakeBin, '', 'utf8');

        // Env overrides YAML values
        const resolved = yield* resolveDshOptions({
          command: ['node', './yaml-entry.mjs'],
          profile: 'yaml-profile',
          provider: 'yaml-provider',
          home: './yaml-home',
          configDir: dir,
          workingDir: dir,
          disableAutoDiscovery: true,
          env: {
            AMADEUS_DSH_PROFILE: 'env-profile',
            AMADEUS_DSH_PROVIDER: 'env-provider',
            AMADEUS_DSH_BIN: fakeBin,
            AMADEUS_DSH_HOME: join(dir, 'env-home'),
          },
        });

        expect(resolved.profile).toBe('env-profile');
        expect(resolved.provider).toBe('env-provider');
        expect(resolved.home).toBe(join(dir, 'env-home'));
        expect(resolved.entryScript).toBe(fakeBin);
        expect(resolved.command[1]).toBe(fakeBin);

        // DSH_HOME fallback when AMADEUS_DSH_HOME is absent
        const fallbackHome = yield* resolveDshOptions({
          workingDir: dir,
          disableAutoDiscovery: true,
          env: { DSH_HOME: join(dir, 'dsh-env-home') },
        });
        expect(fallbackHome.home).toBe(join(dir, 'dsh-env-home'));

        // Rejects sdk-minimal in deployment config
        const retiredErr = yield* Effect.flip(
          resolveDshOptions({
            profile: 'sdk-minimal',
            disableAutoDiscovery: true,
            env: {},
          }),
        );
        expect(retiredErr).toBeInstanceOf(DriverError);
        expect(retiredErr.code).toBe('invalid_config');

        // Rejects path-traversal and disallowed profile names in deployment config
        for (const badProfile of ['../evil', 'web', 'headless']) {
          const badErr = yield* Effect.flip(
            resolveDshOptions({
              profile: badProfile,
              disableAutoDiscovery: true,
              env: {},
            }),
          );
          expect(badErr).toBeInstanceOf(DriverError);
          expect(badErr.code).toBe('invalid_config');
        }
      }),
    ),
  );

  it.live('discovers read-only SDK profiles and rejects sdk-minimal for new registrations only', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;
        const profilesDir = join(dir, 'profiles');
        mkdirSync(join(profilesDir, 'custom-bundle'), { recursive: true });
        writeFileSync(
          join(profilesDir, 'custom-bundle', 'package.json'),
          JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-app'] } } }),
        );

        mkdirSync(join(profilesDir, 'custom-patch'), { recursive: true });
        writeFileSync(join(profilesDir, 'custom-patch', 'package.json'), JSON.stringify({ name: 'custom-patch' }));
        writeFileSync(
          join(profilesDir, 'custom-patch', 'cordis.patch.yml'),
          '- insert:\n    - id: rpc\n      name: "@deepseek-ai/dsh-sdk-jsonrpc-server"\n',
        );

        mkdirSync(join(profilesDir, 'web-only'), { recursive: true });
        writeFileSync(
          join(profilesDir, 'web-only', 'package.json'),
          JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app'] } } }),
        );

        mkdirSync(join(profilesDir, 'sdk-minimal'), { recursive: true });
        writeFileSync(
          join(profilesDir, 'sdk-minimal', 'package.json'),
          JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-minimal'] } } }),
        );

        const discovered = discoverDshProfiles(dir, 'sdk');
        expect(discovered).toContain('sdk');
        expect(discovered).toContain('custom-bundle');
        expect(discovered).toContain('custom-patch');
        expect(discovered).not.toContain('web-only');
        expect(discovered).not.toContain('sdk-minimal');

        const driver = yield* makeDshDriver(supervisor, {
          home: dir,
          disableAutoDiscovery: true,
          env: {},
        });

        // New registration rejects sdk-minimal
        const regErr = yield* Effect.flip(
          driver.validateConfig({ driverId: 'dsh', options: { profile: 'sdk-minimal' } }),
        );
        expect(regErr.code).toBe('invalid_config');

        // Existing legacy execution allows sdk-minimal
        yield* driver.validateConfig(
          { driverId: 'dsh', options: { profile: 'sdk-minimal' } },
          { allowLegacyProfile: true },
        );

        // Selectable SDK profiles pass validation; unknown profiles fail
        yield* driver.validateConfig({ driverId: 'dsh', options: { profile: 'custom-bundle' } });
        const unknownProfileErr = yield* Effect.flip(
          driver.validateConfig({ driverId: 'dsh', options: { profile: 'unknown-profile' } }),
        );
        expect(unknownProfileErr.code).toBe('invalid_config');
      }).pipe(Effect.provide(ProcessSupervisor.layer)),
    ),
  );

  it.live('runs catalog discovery, worker create/resume/stop, and Christina patch cleanup on user home', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;
        const mockScript = createMockDshScript(dir);
        const homeDir = join(dir, 'dsh-home');
        const workDir = join(dir, 'workspace');
        const logFile = join(dir, 'dsh-events.jsonl');
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });
        writeFileSync(join(homeDir, '.credentials.yaml'), 'token: secret-cred\n', 'utf8');
        writeFileSync(join(homeDir, '.env'), 'FOO=bar\n', 'utf8');

        const driver = yield* makeDshDriver(supervisor, {
          command: [process.execPath, mockScript],
          home: homeDir,
          disableAutoDiscovery: true,
          env: { ...process.env, MOCK_DSH_LOG: logFile },
        });

        // 1. Startup probe & catalog discovery
        const probed = yield* driver.probe;
        expect(probed.available).toBe(true);
        expect(probed.catalog.defaultModel).toBe('deepseek-chat');
        expect(probed.catalog.modelsByProfile?.['sdk']).toEqual([
          { id: 'deepseek-chat', reasoningEfforts: ['low', 'high'] },
          { id: 'deepseek-reasoner', reasoningEfforts: ['high'] },
        ]);

        // Reasoning effort validation against catalog
        const effortErr = yield* Effect.flip(
          driver.validateConfig({
            driverId: 'dsh',
            model: 'deepseek-reasoner',
            options: { reasoningEffort: 'low' },
          }),
        );
        expect(effortErr.code).toBe('invalid_config');

        // 2. First turn (with systemInstructions prepended on initial session creation)
        const hooks: Array<string> = [];
        const createOutcome = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-create',
              logicalSessionId: 'sess-w1',
              cwd: workDir,
              prompt: 'hello dsh worker',
              systemInstructions: 'You are coder-alpha.',
              executionConfig: { driverId: 'dsh', model: 'deepseek-chat', options: { reasoningEffort: 'high' } },
            },
            {
              onSessionOpened: () => Effect.sync(() => void hooks.push('opened')),
              onInputAccepted: () => Effect.sync(() => void hooks.push('accepted')),
              onTerminalOutput: (out) => Effect.sync(() => void hooks.push(`output:${out}`)),
            },
            yield* Deferred.make<void>(),
          ),
        );
        expect(createOutcome.status).toBe('completed');
        expect(createOutcome.output).toContain('<system_instructions>');
        expect(createOutcome.output).toContain('You are coder-alpha.');
        expect(createOutcome.output).toContain('hello dsh worker');
        expect(createOutcome.nativeSessionId).toBeTruthy();
        expect(hooks[0]).toBe('opened');
        expect(hooks[1]).toBe('accepted');

        // 3. Resume turn (does not re-prepend systemInstructions)
        const resumeOutcome = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-resume',
              logicalSessionId: 'sess-w1',
              cwd: workDir,
              nativeSessionId: createOutcome.nativeSessionId,
              prompt: 'second turn',
              systemInstructions: 'You are coder-alpha.',
              executionConfig: { driverId: 'dsh' },
            },
            {},
            yield* Deferred.make<void>(),
          ),
        );
        expect(resumeOutcome.status).toBe('completed');
        expect(resumeOutcome.nativeSessionId).toBe(createOutcome.nativeSessionId);
        expect(resumeOutcome.output).toBe('dsh-reply:second turn');

        // 4. Stop during session/wait
        const stopSignal = yield* Deferred.make<void>();
        const acceptedDeferred = yield* Deferred.make<void>();
        const stopFiber = yield* Effect.forkChild(
          Effect.scoped(
            driver.executeTurn(
              {
                runId: 'run-stop',
                logicalSessionId: 'sess-w2',
                cwd: workDir,
                prompt: 'WAIT_FOREVER',
                executionConfig: { driverId: 'dsh' },
              },
              {
                onInputAccepted: () => Deferred.succeed(acceptedDeferred, undefined).pipe(Effect.asVoid),
              },
              stopSignal,
            ),
          ),
        );
        yield* Deferred.await(acceptedDeferred);
        yield* Deferred.succeed(stopSignal, undefined);
        const stopOutcome = yield* Fiber.join(stopFiber);
        expect(stopOutcome.status).toBe('stopped');

        // 5. Generic tool patch runs directly on user DSH_HOME with scoped --patch cleanup on scope exit
        const routerTools = getCollaborationToolsForRole('router');
        const routerOutcome = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-router',
              logicalSessionId: 'sess-router',
              cwd: workDir,
              prompt: 'route project',
              executionConfig: { driverId: 'dsh', options: { profile: 'sdk' } },
              tools: routerTools,
              toolEndpoint: 'http://127.0.0.1:4100/internal/tools/invoke',
              toolCredential: 'ephemeral-router-token',
            },
            {},
            yield* Deferred.make<void>(),
          ),
        );
        expect(routerOutcome.status).toBe('completed');
        expect(routerOutcome.output).toBe('dsh-reply:route project');

        const logLines = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const patchCheckEntry = logLines.find((entry) => 'patchCheck' in entry);
        expect(patchCheckEntry).toBeDefined();
        const patchCheck = patchCheckEntry!['patchCheck'] as {
          home: string;
          patchDir: string;
          hasTool: boolean;
          hasPatch: boolean;
          endpoint: string;
          credential: string;
          toolNames: Array<string>;
        };
        expect(patchCheck.home).toBe(homeDir);
        expect(patchCheck.hasTool).toBe(true);
        expect(patchCheck.hasPatch).toBe(true);
        expect(patchCheck.endpoint).toBe('http://127.0.0.1:4100/internal/tools/invoke');
        expect(patchCheck.credential).toBe('ephemeral-router-token');
        expect(patchCheck.toolNames).toEqual(routerTools.map((t) => t.name));
        // Scoped temp patch dir must be deleted once Scope exits!
        expect(existsSync(patchCheck.patchDir)).toBe(false);

        // 6. Fails cleanly if ready marker is missing when collaboration tools are provided
        const readyMissingErr = yield* Effect.flip(
          Effect.scoped(
            driver.executeTurn(
              {
                runId: 'run-router-unready',
                logicalSessionId: 'sess-router-2',
                cwd: workDir,
                prompt: 'should fail',
                executionConfig: { driverId: 'dsh' },
                tools: getCollaborationToolsForRole('worker'),
                toolEndpoint: 'http://127.0.0.1:4100/internal/tools/invoke',
                toolCredential: 'token-2',
                env: { MOCK_DSH_SKIP_READY: '1' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          ),
        );
        expect(readyMissingErr.code).toBe('session_open_failed');
        expect(readyMissingErr.message).toContain('ready marker');
      }).pipe(Effect.provide(ProcessSupervisor.layer)),
    ),
  );

  it.live('amadeus-tools.mjs registers declared tools, rejects reserved fields, and validates loopback URLs', () =>
    withTempDir((dir) =>
      Effect.tryPromise(async () => {
        const receivedRequests: Array<{ auth: string | undefined; body: unknown }> = [];
        const server = createServer((req, res) => {
          const chunks: Array<Buffer> = [];
          req.on('data', (chunk: Buffer) => chunks.push(chunk));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            receivedRequests.push({ auth: req.headers.authorization, body });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ threads: [] }));
          });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address();
        if (address === null || typeof address === 'string') {
          throw new Error('Failed to bind test server');
        }

        const declaredTools = getCollaborationToolsForRole('router');
        const invocationFile = join(dir, 'invocation.json');
        const readyFile = join(dir, 'ready');
        const writeInvocation = (endpoint: string) => {
          writeFileSync(
            invocationFile,
            JSON.stringify({ endpoint, credential: 'cred-123', tools: declaredTools }),
            'utf8',
          );
        };
        writeInvocation(`http://127.0.0.1:${address.port}/internal/tools/invoke`);

        const prevInv = process.env['AMADEUS_INVOCATION_FILE'];
        const prevReady = process.env['AMADEUS_TOOLS_READY_FILE'];
        process.env['AMADEUS_INVOCATION_FILE'] = invocationFile;
        process.env['AMADEUS_TOOLS_READY_FILE'] = readyFile;

        try {
          const toolModuleUrl = new URL('../../assets/dsh/amadeus-tools.mjs', import.meta.url);
          const amadeusToolsModule = (await import(toolModuleUrl.href)) as {
            apply: (ctx: unknown) => void;
          };

          const registered = new Map<
            string,
            { execute: (args: unknown, exec?: { callId?: string; signal?: AbortSignal }) => Promise<unknown> }
          >();
          let agentCreatedHandler: ((event: { agent: unknown }) => void) | undefined;

          const ctx = {
            on: (event: string, handler: (payload: { agent: unknown }) => void) => {
              if (event === 'agent/created') {
                agentCreatedHandler = handler;
              }
            },
            tools: {
              schemas: () => [...registered.keys()].map((name) => ({ name })),
            },
          };

          amadeusToolsModule.apply(ctx);
          expect(readFileSync(readyFile, 'utf8')).toBe('ready');

          agentCreatedHandler?.({
            agent: {
              ctx: {
                tools: {
                  register: (tool: {
                    name: string;
                    execute: (args: unknown, exec?: { callId?: string; signal?: AbortSignal }) => Promise<unknown>;
                  }) => {
                    registered.set(tool.name, tool);
                  },
                },
              },
            },
          });

          const listThreads = registered.get('list_threads')!;
          // Forged reserved fields MUST throw synchronously before hitting the server.
          expect(() =>
            listThreads.execute({ action: 'reopen_thread', threadId: 'th-1', operationId: 'forged' }, {}),
          ).toThrow(/reserved fields/);
          expect(receivedRequests).toHaveLength(0);

          // Valid call without cancellation signal succeeds cleanly.
          const result = await listThreads.execute({}, {});
          expect(result).toEqual({ threads: [] });
          expect(receivedRequests).toEqual([
            {
              auth: 'Bearer cred-123',
              body: { action: 'list_threads' },
            },
          ]);

          // Verify full loopback host support (localhost, 127.0.0.2, [::1]) and reject non-loopback / non-http / userinfo.
          for (const [idx, url] of [
            `http://localhost:${address.port}/internal/tools/invoke`,
            `http://127.0.0.2:${address.port}/internal/tools/invoke`,
            `http://[::1]:${address.port}/internal/tools/invoke`,
          ].entries()) {
            const loopReadyFile = join(dir, `ready-loop-${idx}`);
            writeInvocation(url);
            process.env['AMADEUS_TOOLS_READY_FILE'] = loopReadyFile;
            amadeusToolsModule.apply(ctx);
            expect(readFileSync(loopReadyFile, 'utf8')).toBe('ready');
          }

          for (const [idx, badUrl] of [
            `https://127.0.0.1:${address.port}/internal/tools/invoke`,
            `http://user:pass@127.0.0.1:${address.port}/internal/tools/invoke`,
            `http://192.168.1.10:${address.port}/internal/tools/invoke`,
            `http://example.com:${address.port}/internal/tools/invoke`,
          ].entries()) {
            writeInvocation(badUrl);
            process.env['AMADEUS_TOOLS_READY_FILE'] = join(dir, `ready-bad-${idx}`);
            expect(() => amadeusToolsModule.apply(ctx)).toThrow(/loopback HTTP executor endpoint/);
          }
        } finally {
          if (prevInv === undefined) delete process.env['AMADEUS_INVOCATION_FILE'];
          else process.env['AMADEUS_INVOCATION_FILE'] = prevInv;
          if (prevReady === undefined) delete process.env['AMADEUS_TOOLS_READY_FILE'];
          else process.env['AMADEUS_TOOLS_READY_FILE'] = prevReady;
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }),
    ),
  );

  if (process.platform === 'win32') {
    it.live('auto-discovers custom dsh.cmd wrapper on Windows while ignoring extensionless shims', () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const supervisor = yield* ProcessSupervisor;
          const binDir = join(dir, 'cli-bin');
          const homeDir = join(dir, 'dsh-home');
          const workDir = join(dir, 'workspace');
          mkdirSync(binDir, { recursive: true });
          mkdirSync(homeDir, { recursive: true });
          mkdirSync(workDir, { recursive: true });

          const mockScript = createMockDshScript(dir);
          // Extensionless Unix shim alongside custom Windows .cmd wrapper (like DeepSeek Harness desktop app).
          writeFileSync(join(binDir, 'dsh'), '#!/bin/sh\necho should-not-run\n', 'utf8');
          writeFileSync(
            join(binDir, 'dsh.cmd'),
            [
              '@echo off',
              'setlocal DisableDelayedExpansion',
              `"${process.execPath}" "${mockScript}" %*`,
              'exit /b %errorlevel%',
            ].join('\r\n'),
            'utf8',
          );

          const driver = yield* makeDshDriver(supervisor, {
            home: homeDir,
            env: {
              ...process.env,
              PATH: binDir,
              PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS',
            },
          });

          const probed = yield* driver.probe;
          expect(probed.available).toBe(true);
          expect(probed.catalog.defaultModel).toBe('deepseek-chat');

          const outcome = yield* Effect.scoped(
            driver.executeTurn(
              {
                runId: 'run-win-dsh-cmd',
                logicalSessionId: 'sess-win-dsh-cmd',
                cwd: workDir,
                prompt: 'via windows dsh.cmd',
                executionConfig: { driverId: 'dsh' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          );
          expect(outcome.status).toBe('completed');
          expect(outcome.output).toBe('dsh-reply:via windows dsh.cmd');
        }).pipe(Effect.provide(ProcessSupervisor.layer)),
      ),
    );
  }
});
