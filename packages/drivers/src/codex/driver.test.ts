import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { RouterToolInput } from '@amadeus/contract';
import { ProcessSupervisor } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { makeCodexDriver } from './driver.ts';
import {
  buildCodexRouterSessionConfig,
  CODEX_ROUTER_TOOL_DEFINITIONS,
  CODEX_WORKER_TOOL_DEFINITIONS,
  handleCodexDynamicToolCall,
  handleCodexWorkerToolCall,
} from './router.ts';

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'amadeus-codex-test-'))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

function createMockCodexScript(dir: string): string {
  const scriptPath = join(dir, 'mock-codex.mjs');
  const script = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.MOCK_CODEX_LOG;
function log(entry) {
  if (logFile) {
    const prev = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    writeFileSync(logFile, prev + JSON.stringify(entry) + '\\n');
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = createInterface({ input: process.stdin });
let threadId = '';
let turnCounter = 0;
let activeTurnId = '';
const serverReplies = new Map();

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Response to server-initiated request
  if (msg.method === undefined && msg.id !== undefined) {
    log({ serverReply: msg });
    const handler = serverReplies.get(msg.id);
    if (handler) {
      serverReplies.delete(msg.id);
      handler(msg);
    }
    return;
  }

  log({
    method: msg.method,
    params: msg.params,
    hasJsonRpc: 'jsonrpc' in msg,
    envInvocationFile: process.env.AMADEUS_INVOCATION_FILE ?? null,
    envPath: process.env.PATH ?? process.env.Path ?? '',
  });

  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock-codex' } } });
    return;
  }

  if (msg.method === 'initialized') {
    return;
  }

  if (msg.method === 'model/list') {
    if (!msg.params?.cursor) {
      send({
        id: msg.id,
        result: {
          data: [
            {
              model: 'gpt-5-codex',
              hidden: false,
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            },
            { model: 'hidden-model', hidden: true, isDefault: false, supportedReasoningEfforts: [] },
          ],
          nextCursor: 'page-2',
        },
      });
    } else {
      send({
        id: msg.id,
        result: {
          data: [
            {
              model: 'gpt-5-mini',
              hidden: false,
              isDefault: false,
              supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
            },
          ],
          nextCursor: '',
        },
      });
    }
    return;
  }

  if (msg.method === 'config/read') {
    send({
      id: msg.id,
      result: {
        config: {
          model: 'gpt-5-codex',
          mcp_servers: {
            github: { command: 'gh-mcp' },
            filesystem: { command: 'fs-mcp' },
          },
        },
      },
    });
    return;
  }

  if (msg.method === 'thread/start') {
    threadId = 'codex-thread-1';
    send({ id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === 'thread/resume') {
    threadId = msg.params.threadId;
    send({ id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === 'turn/start') {
    turnCounter++;
    activeTurnId = 'turn-' + turnCounter;
    const text = msg.params.input?.[0]?.text ?? '';
    send({ id: msg.id, result: { turn: { id: activeTurnId, status: 'inProgress' } } });
    send({
      method: 'turn/started',
      params: { threadId, turn: { id: activeTurnId, status: 'inProgress' } },
    });

    if (text.includes('WAIT_FOR_STOP')) {
      return;
    }

    if (text.includes('SILENT_COMPLETE')) {
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
      });
      return;
    }

    if (text.includes('TEST_WORKER_TOOLS')) {
      serverReplies.set('wtool-1', (reply1) => {
        serverReplies.set('wtool-2', (reply2) => {
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId: activeTurnId,
              item: {
                type: 'agentMessage',
                phase: 'final_answer',
                text: 'worker-tools:' + JSON.stringify({ postOk: reply1.result?.success, readOk: reply2.result?.success }),
              },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
          });
        });
        send({
          id: 'wtool-2',
          method: 'item/tool/call',
          params: {
            threadId,
            turnId: activeTurnId,
            callId: 'wcall-read-1',
            tool: 'read_thread',
            arguments: { afterSequence: 1 },
          },
        });
      });
      send({
        id: 'wtool-1',
        method: 'item/tool/call',
        params: {
          threadId,
          turnId: activeTurnId,
          callId: 'wcall-post-1',
          tool: 'post',
          arguments: { body: 'intermediate update from offline codex worker' },
        },
      });
      return;
    }

    if (text.includes('TEST_ROUTER_TOOLS')) {
      // 1. Valid dynamic tool call
      serverReplies.set('tool-1', (reply1) => {
        // 2. Stale turnId tool call -> must be rejected with activity_inactive
        serverReplies.set('tool-stale', (reply2) => {
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId: activeTurnId,
              item: {
                type: 'agentMessage',
                phase: 'final_answer',
                text: 'router-done:' + JSON.stringify({ ok: reply1.result?.success, stale: reply2.result?.success }),
              },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
          });
        });
        send({
          id: 'tool-stale',
          method: 'item/tool/call',
          params: {
            threadId,
            turnId: 'turn-old-999',
            callId: 'call-stale',
            tool: 'list_threads',
            arguments: {},
          },
        });
      });

      send({
        id: 'tool-1',
        method: 'item/tool/call',
        params: {
          threadId,
          turnId: activeTurnId,
          callId: 'call-op-42',
          tool: 'publish_post',
          arguments: { threadId: 'th-1', body: 'hello from codex christina' },
        },
      });
      return;
    }

    if (text.includes('REQUEST_APPROVAL')) {
      serverReplies.set('approve-1', (reply) => {
        send({
          method: 'item/completed',
          params: {
            threadId,
            turnId: activeTurnId,
            item: { type: 'agentMessage', text: 'approval:' + reply.result?.decision },
          },
        });
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
        });
      });
      send({
        id: 'approve-1',
        method: 'item/commandExecution/requestApproval',
        params: { command: 'rm -rf /' },
      });
      return;
    }

    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId: activeTurnId,
        item: { type: 'agentMessage', phase: 'commentary', text: 'thinking...' },
      },
    });
    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId: activeTurnId,
        item: { type: 'agentMessage', phase: 'final_answer', text: 'codex-reply:' + text },
      },
    });
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
    });
    return;
  }

  if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: {} });
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: activeTurnId, status: 'interrupted' } },
    });
    return;
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('@amadeus/drivers CodexDriver', () => {
  it.live('discovers paginated model catalog, executes worker turn + threadId resume, and declines approvals', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;
        const mockScript = createMockCodexScript(dir);
        const codexHome = join(dir, 'codex-home');
        const workDir = join(dir, 'work');
        const logFile = join(dir, 'codex-worker.jsonl');
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const driver = yield* makeCodexDriver(supervisor, {
          command: [process.execPath, mockScript],
          home: codexHome,
          networkAccess: true,
          disableAutoDiscovery: true,
          env: { ...process.env, MOCK_CODEX_LOG: logFile },
        });

        // 1. Probe & paginated catalog discovery
        const probed = yield* driver.probe;
        expect(probed.available).toBe(true);
        expect(probed.worker.defaultModel).toBe('gpt-5-codex');
        expect(probed.worker.models).toEqual([
          { id: 'gpt-5-codex', reasoningEfforts: ['low', 'high'] },
          { id: 'gpt-5-mini', reasoningEfforts: ['medium'] },
        ]);

        // Reject unsupported profile option & unsupported reasoning effort
        const profileErr = yield* Effect.flip(
          driver.validateConfig('worker', { driverId: 'codex', options: { profile: 'sdk' } }),
        );
        expect(profileErr.code).toBe('invalid_config');

        const effortErr = yield* Effect.flip(
          driver.validateConfig('worker', {
            driverId: 'codex',
            model: 'gpt-5-mini',
            options: { reasoningEffort: 'high' },
          }),
        );
        expect(effortErr.code).toBe('invalid_config');

        // 2. Worker turn (thread/start)
        const hooks: Array<string> = [];
        const turn1 = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-c1',
              role: 'worker',
              logicalSessionId: 'sess-c1',
              cwd: workDir,
              prompt: 'fix bug',
              executionConfig: { driverId: 'codex', model: 'gpt-5-codex', options: { reasoningEffort: 'high' } },
              env: { AMADEUS_INVOCATION_FILE: '/tmp/inv.json' },
            },
            {
              onSessionOpened: (info) => Effect.sync(() => void hooks.push(`opened:${info.nativeSessionId}`)),
              onInputAccepted: () => Effect.sync(() => void hooks.push('accepted')),
              onTerminalOutput: (out) => Effect.sync(() => void hooks.push(`output:${out}`)),
            },
            yield* Deferred.make<void>(),
          ),
        );
        expect(turn1.status).toBe('completed');
        expect(turn1.nativeSessionId).toBe('codex-thread-1');
        expect(turn1.output).toBe('codex-reply:fix bug');
        expect(hooks).toEqual(['opened:codex-thread-1', 'accepted', 'output:codex-reply:fix bug']);

        // 3. Resume existing Codex threadId + approval decline
        const turn2 = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-c2',
              role: 'worker',
              logicalSessionId: 'sess-c1',
              cwd: workDir,
              nativeSessionId: turn1.nativeSessionId,
              prompt: 'REQUEST_APPROVAL',
              executionConfig: { driverId: 'codex' },
            },
            {},
            yield* Deferred.make<void>(),
          ),
        );
        expect(turn2.status).toBe('completed');
        expect(turn2.nativeSessionId).toBe('codex-thread-1');
        expect(turn2.output).toBe('approval:decline');

        const logLines = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        // Codex RPC omits "jsonrpc" header cleanly.
        expect(logLines.some((entry) => entry['method'] === 'initialize' && entry['hasJsonRpc'] === false)).toBe(true);
        const resumeCall = logLines.find((entry) => entry['method'] === 'thread/resume');
        expect(resumeCall?.['params']).toMatchObject({ threadId: 'codex-thread-1', excludeTurns: true });
        const startTurnCall = logLines.find((entry) => entry['method'] === 'turn/start');
        expect((startTurnCall?.['params'] as Record<string, unknown>)?.['sandboxPolicy']).toMatchObject({
          type: 'workspaceWrite',
          networkAccess: true,
        });
      }).pipe(Effect.provide(ProcessSupervisor.layer)),
    ),
  );

  it.live('runs Christina mode with MCP disabling, 9 dynamic tools, stale turnId rejection, and stop interrupt', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;
        const mockScript = createMockCodexScript(dir);
        const codexHome = join(dir, 'codex-home');
        const workDir = join(dir, 'router-work');
        const logFile = join(dir, 'codex-router.jsonl');
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const driver = yield* makeCodexDriver(supervisor, {
          command: [process.execPath, mockScript],
          home: codexHome,
          disableAutoDiscovery: true,
          env: { ...process.env, MOCK_CODEX_LOG: logFile },
        });

        const invokedTools: Array<{ input: RouterToolInput; operationId?: string | undefined }> = [];

        const routerOutcome = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-r1',
              role: 'router',
              logicalSessionId: 'sess-r1',
              cwd: workDir,
              prompt: 'TEST_ROUTER_TOOLS',
              executionConfig: { driverId: 'codex' },
              routerToolInvoker: (input, operationId) =>
                Effect.sync(() => {
                  invokedTools.push({ input, operationId });
                  return { postId: 'post-99' };
                }),
            },
            {},
            yield* Deferred.make<void>(),
          ),
        );

        expect(routerOutcome.status).toBe('completed');
        expect(routerOutcome.output).toBe('router-done:{"ok":true,"stale":false}');
        // Only the valid active-turn call reached routerToolInvoker; stale turnId was rejected!
        expect(invokedTools).toHaveLength(1);
        expect(invokedTools[0]?.operationId).toBe('call-op-42');
        expect(invokedTools[0]?.input).toEqual({
          action: 'publish_post',
          operationId: 'call-op-42',
          threadId: 'th-1',
          body: 'hello from codex christina',
        });

        const logLines = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);

        // Verify initialize requested experimentalApi
        const initCall = logLines.find((entry) => entry['method'] === 'initialize');
        expect(initCall?.['params']).toMatchObject({ capabilities: { experimentalApi: true } });

        // Verify thread/start disabled EVERY inherited MCP server + shell/web/apps/hooks + registered all 9 tools
        const threadStart = logLines.find((entry) => entry['method'] === 'thread/start');
        const threadParams = threadStart?.['params'] as Record<string, unknown>;
        expect(threadParams['sandbox']).toBe('read-only');
        expect((threadParams['dynamicTools'] as Array<unknown>).length).toBe(CODEX_ROUTER_TOOL_DEFINITIONS.length);
        expect(CODEX_ROUTER_TOOL_DEFINITIONS).toHaveLength(9);
        expect(threadParams['config']).toMatchObject({
          mcp_servers: {
            github: { enabled: false },
            filesystem: { enabled: false },
          },
          web_search: 'disabled',
          'features.shell_tool': false,
          'features.apps': false,
          'features.plugins': false,
          'features.hooks': false,
          'features.multi_agent': false,
        });

        // Verify stale tool call received activity_inactive error payload
        const staleReply = logLines.find(
          (entry) => (entry['serverReply'] as Record<string, unknown> | undefined)?.['id'] === 'tool-stale',
        );
        const staleResult = (
          staleReply?.['serverReply'] as { result: { success: boolean; contentItems: Array<{ text: string }> } }
        ).result;
        expect(staleResult.success).toBe(false);
        expect(staleResult.contentItems[0]?.text).toContain('activity_inactive');

        // Verify stop sends turn/interrupt and returns status: 'stopped'
        const stopSignal = yield* Deferred.make<void>();
        const accepted = yield* Deferred.make<void>();
        const stopFiber = yield* Effect.forkChild(
          Effect.scoped(
            driver.executeTurn(
              {
                runId: 'run-r-stop',
                role: 'router',
                logicalSessionId: 'sess-r2',
                cwd: workDir,
                prompt: 'WAIT_FOR_STOP',
                executionConfig: { driverId: 'codex' },
                routerToolInvoker: () => Effect.succeed({}),
              },
              {
                onInputAccepted: () => Deferred.succeed(accepted, undefined).pipe(Effect.asVoid),
              },
              stopSignal,
            ),
          ),
        );
        yield* Deferred.await(accepted);
        yield* Deferred.succeed(stopSignal, undefined);
        const stopOutcome = yield* Fiber.join(stopFiber);
        expect(stopOutcome.status).toBe('stopped');
      }).pipe(Effect.provide(ProcessSupervisor.layer)),
    ),
  );

  it.live(
    'rejects reserved action/operationId keys in dynamic tool args and validates mcp_servers in config/read',
    () =>
      Effect.gen(function* () {
        let invokerCalled = false;
        const forgedResult = yield* handleCodexDynamicToolCall(
          {
            threadId: 'codex-thread-1',
            turnId: 'turn-1',
            callId: 'call-1',
            tool: 'list_threads',
            arguments: { action: 'reopen_thread', threadId: 'th-1', operationId: 'forged' },
          },
          { isActiveTurn: (tid, turn) => tid === 'codex-thread-1' && turn === 'turn-1' },
          () =>
            Effect.sync(() => {
              invokerCalled = true;
              return { ok: true };
            }),
        );

        expect(invokerCalled).toBe(false);
        expect(forgedResult.success).toBe(false);
        expect(forgedResult.contentItems[0]?.text).toContain('invalid_argument');
        expect(forgedResult.contentItems[0]?.text).toContain('reserved fields');

        // Unknown excess properties on dynamic router tool input MUST be rejected!
        const excessArgResult = yield* handleCodexDynamicToolCall(
          {
            threadId: 'codex-thread-1',
            turnId: 'turn-1',
            callId: 'call-2',
            tool: 'publish_post',
            arguments: { threadId: 'th-1', body: 'hi', unexpectedExtraField: true },
          },
          { isActiveTurn: (tid, turn) => tid === 'codex-thread-1' && turn === 'turn-1' },
          () =>
            Effect.sync(() => {
              invokerCalled = true;
              return { ok: true };
            }),
        );
        expect(invokerCalled).toBe(false);
        expect(excessArgResult.success).toBe(false);
        expect(excessArgResult.contentItems[0]?.text).toContain('invalid_argument');

        // config/read with empty mcp_servers: {} succeeds
        const emptyMcpConfig = yield* buildCodexRouterSessionConfig(
          {
            request: () => Effect.succeed({ config: { mcp_servers: {} } }),
            notify: () => Effect.void,
            closeStdin: Effect.void,
            closed: Effect.void,
            stderrTail: Effect.succeed(''),
          },
          '/tmp/router',
          1_000,
        );
        expect(emptyMcpConfig['mcp_servers']).toEqual({});

        // config/read missing mcp_servers fails cleanly
        const missingMcpErr = yield* Effect.flip(
          buildCodexRouterSessionConfig(
            {
              request: () => Effect.succeed({ config: { model: 'gpt-5' } }),
              notify: () => Effect.void,
              closeStdin: Effect.void,
              closed: Effect.void,
              stderrTail: Effect.succeed(''),
            },
            '/tmp/router',
            1_000,
          ),
        );
        expect(missingMcpErr.code).toBe('session_open_failed');
        expect(missingMcpErr.message).toContain('MCP servers');
      }),
  );

  it.live('exposes Worker dynamic tools under offline sandbox and permits silent turn completion', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const supervisor = yield* ProcessSupervisor;
        const mockScript = createMockCodexScript(dir);
        const codexHome = join(dir, 'codex-home');
        const workDir = join(dir, 'worker-work');
        const logFile = join(dir, 'codex-worker-tools.jsonl');
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        // Default networkAccess is false!
        const driver = yield* makeCodexDriver(supervisor, {
          command: [process.execPath, mockScript],
          home: codexHome,
          disableAutoDiscovery: true,
          env: { ...process.env, MOCK_CODEX_LOG: logFile },
        });
        expect(driver.workerCollaborationMode).toBe('dynamic_tools');

        const fakeBinDir = join(dir, 'fake-worker-bin');
        mkdirSync(fakeBinDir, { recursive: true });

        const workerCalls: Array<unknown> = [];
        const outcome = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-wtools',
              role: 'worker',
              logicalSessionId: 'sess-wtools',
              threadId: 'thr-offline-1',
              cwd: workDir,
              prompt: 'TEST_WORKER_TOOLS',
              executionConfig: { driverId: 'codex' },
              workerBinDir: fakeBinDir,
              env: {
                AMADEUS_RUN_ID: 'run-wtools',
                AMADEUS_THREAD_ID: 'thr-offline-1',
                AMADEUS_PROJECT_ID: 'proj-1',
                AMADEUS_INVOCATION_FILE: join(dir, 'should-not-be-injected.json'),
              },
              workerToolInvoker: (input) =>
                Effect.sync(() => {
                  workerCalls.push(input);
                  if (input.action === 'post') {
                    return {
                      post: {
                        id: 'post-w1',
                        threadId: 'thr-offline-1',
                        sequence: 2,
                        author: { kind: 'agent', id: 'ta-1', name: 'coder-alpha' },
                        body: input.body,
                        createdAt: new Date().toISOString(),
                      },
                    };
                  }
                  return {
                    thread: {
                      id: 'thr-offline-1',
                      projectId: 'proj-1',
                      title: 'Offline thread',
                      createdAt: new Date().toISOString(),
                    },
                    posts: [],
                    threadAgents: [],
                    hasMore: false,
                  };
                }),
            },
            {},
            yield* Deferred.make<void>(),
          ),
        );

        expect(outcome.status).toBe('completed');
        expect(outcome.output).toBe('worker-tools:{"postOk":true,"readOk":true}');
        expect(workerCalls).toEqual([
          { action: 'post', requestId: 'wcall-post-1', body: 'intermediate update from offline codex worker' },
          { action: 'read_thread', threadId: 'thr-offline-1', afterSequence: 1 },
        ]);

        const logLines = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const initCall = logLines.find((entry) => entry['method'] === 'initialize');
        expect(initCall?.['params']).toMatchObject({ capabilities: { experimentalApi: true } });
        const startCall = logLines.find((entry) => entry['method'] === 'thread/start');
        const startParams = startCall?.['params'] as Record<string, unknown>;
        expect(startParams['dynamicTools']).toEqual(CODEX_WORKER_TOOL_DEFINITIONS);
        // Under offline sandbox (!networkAccess && hasWorkerDynamicTools), neither childEnv nor
        // shell_environment_policy.set may expose AMADEUS_INVOCATION_FILE or workerBinDir!
        expect(startCall?.['envInvocationFile']).toBeNull();
        expect(String(startCall?.['envPath'] ?? '')).not.toContain(fakeBinDir);
        const startShellPolicy = (
          startParams['config'] as { 'shell_environment_policy.set'?: Record<string, string> } | undefined
        )?.['shell_environment_policy.set'];
        expect(startShellPolicy?.['AMADEUS_INVOCATION_FILE']).toBeUndefined();
        expect(startShellPolicy?.['PATH'] ?? '').not.toContain(fakeBinDir);
        const turnStart = logLines.find((entry) => entry['method'] === 'turn/start');
        expect((turnStart?.['params'] as Record<string, unknown>)['sandboxPolicy']).toMatchObject({
          type: 'workspaceWrite',
          networkAccess: false,
        });

        // Reject reserved field or unknown tool in Worker dynamic tool handler
        const badWorkerCall = yield* handleCodexWorkerToolCall(
          {
            threadId: 't1',
            turnId: 'u1',
            callId: 'c1',
            tool: 'post',
            arguments: { action: 'read_thread', body: 'x' },
          },
          { isActiveTurn: () => true },
          'thr-1',
          () => Effect.die('should not run'),
        );
        expect(badWorkerCall.success).toBe(false);
        expect(badWorkerCall.contentItems[0]?.text).toContain('reserved field');

        // Silent completion (e.g. Christina after prepare_worker_context or close_thread(finalBody)) succeeds with output: undefined!
        const silentOutcome = yield* Effect.scoped(
          driver.executeTurn(
            {
              runId: 'run-silent',
              role: 'router',
              logicalSessionId: 'sess-silent',
              cwd: workDir,
              prompt: 'SILENT_COMPLETE',
              executionConfig: { driverId: 'codex' },
              routerToolInvoker: () => Effect.succeed({}),
            },
            {},
            yield* Deferred.make<void>(),
          ),
        );
        expect(silentOutcome.status).toBe('completed');
        expect(silentOutcome.output).toBeUndefined();
      }).pipe(Effect.provide(ProcessSupervisor.layer)),
    ),
  );

  if (process.platform === 'win32') {
    it.live('auto-discovers npm codex.cmd on Windows while ignoring extensionless shims and discovers models', () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const supervisor = yield* ProcessSupervisor;
          const shOnlyDir = join(dir, 'sh-only');
          const npmBinDir = join(dir, 'npm-bin');
          const pkgBinDir = join(npmBinDir, 'node_modules', '@openai', 'codex', 'bin');
          const codexHome = join(dir, 'codex-home');
          const workDir = join(dir, 'work');
          mkdirSync(shOnlyDir, { recursive: true });
          mkdirSync(pkgBinDir, { recursive: true });
          mkdirSync(codexHome, { recursive: true });
          mkdirSync(workDir, { recursive: true });

          // Earlier PATH dir has only extensionless POSIX shim + PowerShell script.
          writeFileSync(join(shOnlyDir, 'codex'), '#!/bin/sh\necho should-not-run\n', 'utf8');
          writeFileSync(join(shOnlyDir, 'codex.ps1'), 'Write-Output "should-not-run"\n', 'utf8');

          // Later PATH dir mirrors npm global install: extensionless codex + codex.cmd + codex.ps1.
          const mockScript = createMockCodexScript(pkgBinDir);
          writeFileSync(join(npmBinDir, 'codex'), '#!/bin/sh\necho should-not-run\n', 'utf8');
          writeFileSync(join(npmBinDir, 'codex.ps1'), 'Write-Output "should-not-run"\n', 'utf8');
          writeFileSync(
            join(npmBinDir, 'codex.cmd'),
            [
              '@ECHO off',
              'GOTO start',
              ':find_dp0',
              'SET dp0=%~dp0',
              'EXIT /b',
              ':start',
              'SETLOCAL',
              'CALL :find_dp0',
              '',
              'IF EXIST "%dp0%\\node.exe" (',
              '  SET "_prog=%dp0%\\node.exe"',
              ') ELSE (',
              '  SET "_prog=node"',
              '  SET PATHEXT=%PATHEXT:;.JS;=;%',
              ')',
              '',
              `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\${basename(mockScript)}" %*`,
            ].join('\r\n'),
            'utf8',
          );

          // 1. Only sh-only dir on PATH -> unavailable (never misreports extensionless script as available).
          const missingDriver = yield* makeCodexDriver(supervisor, {
            home: codexHome,
            env: { PATH: shOnlyDir, PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1' },
          });
          const missingProbe = yield* missingDriver.probe;
          expect(missingProbe.available).toBe(false);

          // 2. sh-only before npm-bin -> skips extensionless codex, unwraps codex.cmd, discovers full catalog & runs turn!
          const nodeDir = dirname(process.execPath);
          const driver = yield* makeCodexDriver(supervisor, {
            home: codexHome,
            env: {
              ...process.env,
              PATH: `${shOnlyDir};${npmBinDir};${nodeDir}`,
              PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1',
            },
          });
          const probed = yield* driver.probe;
          expect(probed.available).toBe(true);
          expect(probed.worker.defaultModel).toBe('gpt-5-codex');
          expect(probed.worker.models).toEqual([
            { id: 'gpt-5-codex', reasoningEfforts: ['low', 'high'] },
            { id: 'gpt-5-mini', reasoningEfforts: ['medium'] },
          ]);

          const outcome = yield* Effect.scoped(
            driver.executeTurn(
              {
                runId: 'run-win-shim',
                role: 'worker',
                logicalSessionId: 'sess-win-shim',
                cwd: workDir,
                prompt: 'via windows codex.cmd',
                executionConfig: { driverId: 'codex' },
              },
              {},
              yield* Deferred.make<void>(),
            ),
          );
          expect(outcome.status).toBe('completed');
          expect(outcome.output).toBe('codex-reply:via windows codex.cmd');
        }).pipe(Effect.provide(ProcessSupervisor.layer)),
      ),
    );
  }
});
