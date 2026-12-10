import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { ROUTER_AGENT_ID } from '../../packages/domain/src/index.ts';
import { offlineEnvironment } from '../../packages/server/src/index.ts';
import {
  createGitRepo,
  openSseStream,
  runApi,
  startTestDaemon,
  waitFor,
  withTempDir,
  type SseClientHandle,
} from './helpers.ts';

async function createMockCodexStdioScript(dir: string): Promise<string> {
  const scriptPath = join(dir, 'mock-codex-e2e.mjs');
  const script = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.MOCK_CODEX_E2E_LOG;
function log(entry) {
  if (logFile) {
    appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = createInterface({ input: process.stdin });
let threadId = '';
let isRouterSession = false;
let turnCounter = 0;
let activeTurnId = '';
let threadSeq = 0;
const serverReplies = new Map();

function callTool(id, tool, callId, args) {
  return new Promise((resolve) => {
    serverReplies.set(id, resolve);
    send({
      id,
      method: 'item/tool/call',
      params: {
        threadId,
        turnId: activeTurnId,
        callId,
        tool,
        arguments: args,
      },
    });
  });
}

async function handleLine(line) {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === undefined && msg.id !== undefined) {
    log({ serverReply: msg });
    const resolver = serverReplies.get(msg.id);
    if (resolver) {
      serverReplies.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  log({ method: msg.method, params: msg.params, cwd: process.cwd() });

  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock-codex-e2e' } } });
    return;
  }

  if (msg.method === 'initialized') {
    return;
  }

  if (msg.method === 'model/list') {
    send({
      id: msg.id,
      result: {
        data: [
          {
            model: 'gpt-5-codex-e2e',
            hidden: false,
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          },
          {
            model: 'gpt-5-mini-e2e',
            hidden: false,
            isDefault: false,
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
          },
        ],
        nextCursor: '',
      },
    });
    return;
  }

  if (msg.method === 'config/read') {
    send({
      id: msg.id,
      result: {
        config: {
          model: 'gpt-5-codex-e2e',
          mcp_servers: {
            github: { command: 'gh-mcp' },
            postgres: { command: 'pg-mcp' },
          },
        },
      },
    });
    return;
  }

  if (msg.method === 'thread/start') {
    threadSeq += 1;
    isRouterSession =
      Array.isArray(msg.params?.dynamicTools) &&
      msg.params.dynamicTools.some((tool) => tool?.name === 'list_threads');
    threadId = (isRouterSession ? 'codex-router-thread-' : 'codex-worker-thread-') + process.pid + '-' + threadSeq;
    send({ id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === 'thread/resume') {
    threadId = msg.params.threadId;
    isRouterSession = typeof threadId === 'string' && threadId.startsWith('codex-router-thread-');
    send({ id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === 'turn/start') {
    turnCounter += 1;
    activeTurnId = 'codex-turn-' + turnCounter;
    const text = msg.params.input?.[0]?.text ?? '';
    send({ id: msg.id, result: { turn: { id: activeTurnId, status: 'inProgress' } } });
    send({
      method: 'turn/started',
      params: { threadId, turn: { id: activeTurnId, status: 'inProgress' } },
    });

    if (isRouterSession && text.includes('prepare_worker_context')) {
      const prepReply = await callTool('call-prep', 'prepare_worker_context', 'op-codex-prep-1', {
        note: 'Codex Christina prepared context',
      });
      send({
        method: 'item/completed',
        params: {
          threadId,
          turnId: activeTurnId,
          item: {
            type: 'agentMessage',
            phase: 'final_answer',
            text: 'Codex prep done: ' + Boolean(prepReply.result?.success),
          },
        },
      });
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
      });
      return;
    }

    if (isRouterSession) {
      const listReply = await callTool('call-list', 'list_threads', 'op-list', {});
      const listPayload = JSON.parse(listReply.result?.contentItems?.[0]?.text ?? '{}');
      const existingCount = Array.isArray(listPayload.threads) ? listPayload.threads.length : -1;

      const createReply = await callTool('call-create', 'create_thread', 'op-codex-create-1', {
        title: 'Codex Router Spawned Thread',
        body: 'Created by Codex Christina via dynamic tool after listing ' + existingCount + ' threads',
        tags: ['codex-e2e'],
      });
      const createdPayload = JSON.parse(createReply.result?.contentItems?.[0]?.text ?? '{}');
      const spawnedId = createdPayload.thread?.id ?? 'unknown';

      const publishReply = await callTool('call-pub', 'publish_post', 'op-codex-pub-1', {
        threadId: spawnedId,
        body: 'Follow-up post published by Codex Christina dynamic tool',
      });

      send({
        method: 'item/completed',
        params: {
          threadId,
          turnId: activeTurnId,
          item: {
            type: 'agentMessage',
            phase: 'final_answer',
            text:
              'Codex Christina completed: listed=' +
              existingCount +
              ' created=' +
              spawnedId +
              ' pubOk=' +
              Boolean(publishReply.result?.success),
          },
        },
      });
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurnId, status: 'completed' } },
      });
      return;
    }

    // Worker turn
    const replyText = 'Codex worker completed in threadId=' + threadId + ' cwd=' + process.cwd();
    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId: activeTurnId,
        item: { type: 'agentMessage', phase: 'final_answer', text: replyText },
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
  }
}

rl.on('line', (line) => {
  void handleLine(line).catch((err) => {
    process.stderr.write(String(err?.stack || err) + '\\n');
    process.exit(1);
  });
});
`;
  await writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

async function createMockDshStdioScript(dir: string): Promise<string> {
  const scriptPath = join(dir, 'mock-dsh-e2e.mjs');
  const script = `
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const profileIdx = args.indexOf('--profile');
const profile = profileIdx >= 0 ? args[profileIdx + 1] : '';

// 1. Catalog discovery mode (invoked during daemon startup probe)
if (process.env.AMADEUS_DSH_CATALOG_FILE) {
  const filename = process.env.AMADEUS_DSH_CATALOG_FILE;
  const payload =
    profile === 'amadeus-router'
      ? {
          provider: process.env.AMADEUS_DSH_CATALOG_PROVIDER || 'deepseek-official',
          defaultModel: 'deepseek-router-e2e',
          models: [{ id: 'deepseek-router-e2e', reasoningEfforts: ['medium', 'high'] }],
        }
      : {
          provider: process.env.AMADEUS_DSH_CATALOG_PROVIDER || 'deepseek-official',
          defaultModel: 'deepseek-chat-e2e',
          models: [
            { id: 'deepseek-chat-e2e', reasoningEfforts: ['low', 'high'] },
            { id: 'deepseek-reasoner-e2e', reasoningEfforts: ['high'] },
          ],
        };
  writeFileSync(filename + '.tmp', JSON.stringify(payload), 'utf8');
  renameSync(filename + '.tmp', filename);
  process.exit(0);
}

const logFile = process.env.MOCK_DSH_E2E_LOG;
function log(entry) {
  if (logFile) {
    appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = createInterface({ input: process.stdin });
let sessionId = '';
let lastPrompt = '';
const registeredTools = new Map();

async function handleLine(line) {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({
    method: msg.method,
    params: msg.params,
    profile,
    dshHome: process.env.DSH_HOME,
    historyRoot: process.env.AMADEUS_ROUTER_HISTORY_ROOT,
  });

  if (msg.method === 'initialize') {
    if (profile === 'amadeus-router') {
      const home = process.env.DSH_HOME || '';
      const toolPath = join(home, 'profiles', 'amadeus-router', 'router-tool.mjs');
      const hasCreds = existsSync(join(home, '.credentials.yaml'));
      const hasEnv = existsSync(join(home, '.env'));
      const hasTool = existsSync(toolPath);
      const hasPatch = existsSync(join(home, 'profiles', 'amadeus-router', 'cordis.patch.yml'));

      // Dynamically import and execute the REAL router-tool.mjs staged into the isolated temp home!
      const routerToolMod = await import(pathToFileURL(toolPath).href);
      let onAgentCreated;
      const fakeCtx = {
        on: (event, handler) => {
          if (event === 'agent/created') {
            onAgentCreated = handler;
          }
        },
        tools: {
          schemas: () => [...registeredTools.keys()].map((name) => ({ name })),
        },
      };
      routerToolMod.apply(fakeCtx);
      onAgentCreated?.({
        agent: {
          ctx: {
            tools: {
              restrict: () => {},
              register: (tool) => {
                registeredTools.set(tool.name, tool);
              },
            },
          },
        },
      });

      log({
        routerTempHomeCheck: {
          home,
          hasCreds,
          hasEnv,
          hasTool,
          hasPatch,
          registeredToolCount: registeredTools.size,
        },
      });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === 'session/resume') {
    if (!msg.params?.sessionId) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'session/resume requires a non-empty sessionId' },
      });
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
    send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'dsh-msg-1' } });
    return;
  }

  if (msg.method === 'session/wait') {
    send({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId, event: { type: 'turn/start', data: {} } },
    });

    let replyText = 'dsh worker reply for session=' + sessionId;

    if (profile === 'amadeus-router') {
      if (lastPrompt.includes('prepare_worker_context')) {
        const prepTool = registeredTools.get('prepare_worker_context');
        await prepTool.execute(
          { note: 'dsh Christina prepared context over real HTTP' },
          { callId: 'dsh-prep-' + sessionId },
        );
        replyText = 'dsh Christina preparation complete';
      } else {
        const listTool = registeredTools.get('list_threads');
        const listResult = await listTool.execute({}, {});
        const existingCount = Array.isArray(listResult.threads) ? listResult.threads.length : -1;

        const createTool = registeredTools.get('create_thread');
        const created = await createTool.execute(
          {
            title: 'dsh Router HTTP Tool Thread',
            body: 'Created via real router-tool.mjs HTTP POST after listing ' + existingCount + ' threads',
            tags: ['dsh-e2e'],
          },
          { callId: 'dsh-create-op-1' },
        );
        const createdThreadId = created.thread?.id ?? 'unknown';

        const publishTool = registeredTools.get('publish_post');
        await publishTool.execute(
          {
            threadId: createdThreadId,
            body: 'Published via real router-tool.mjs HTTP POST',
          },
          { callId: 'dsh-pub-op-1' },
        );

        replyText = 'dsh Christina HTTP tools done: listed=' + existingCount + ' created=' + createdThreadId;
      }
    }

    send({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        sessionId,
        event: {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: replyText }] } },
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
  }
}

let queue = Promise.resolve();
rl.on('line', (line) => {
  queue = queue.then(() => handleLine(line)).catch((err) => {
    process.stderr.write(String(err?.stack || err) + '\\n');
    process.exit(1);
  });
});
`;
  await writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

function readJsonlLog(logFile: string): Array<Record<string, unknown>> {
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('E2E Drivers over Real Stdio & YAML Config (Codex & dsh)', () => {
  it(
    'Codex E2E: exposes catalog in /api/state, resumes Worker threadId, uses workspace-write with networkAccess, and invokes Christina dynamic tools',
    { timeout: 45_000 },
    async () => {
      await withTempDir('amadeus-e2e-codex-', async (dir) => {
        const repoDir = await createGitRepo(join(dir, 'repo'));
        const codexHome = join(dir, 'codex-home');
        await mkdir(codexHome, { recursive: true });
        const mockCodex = await createMockCodexStdioScript(dir);
        const logFile = join(dir, 'codex-e2e.jsonl');

        const configPath = join(dir, 'config.yaml');
        await writeFile(
          configPath,
          [
            'addr: 127.0.0.1:0',
            `database: ${JSON.stringify(join(dir, 'codex.db'))}`,
            'execution:',
            '  roots:',
            `    - ${JSON.stringify(repoDir)}`,
            `  workspaceRoot: ${JSON.stringify(join(dir, 'workspaces'))}`,
            'drivers:',
            '  codex:',
            '    command:',
            `      - ${JSON.stringify(process.execPath)}`,
            `      - ${JSON.stringify(mockCodex)}`,
            `    home: ${JSON.stringify(codexHome)}`,
          ].join('\n'),
          'utf8',
        );

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          MOCK_CODEX_E2E_LOG: logFile,
        };

        const daemon = await startTestDaemon({ configFile: configPath, cwd: dir, env });
        let sse: SseClientHandle | undefined;
        try {
          sse = await openSseStream(daemon.handle.baseUrl);
          const { client } = daemon;

          // 1. Model catalog returned in GET /api/state!
          const state = await runApi(client.directory.getState());
          const codexWorkerCatalog = state.drivers.find((d) => d.id === 'codex');
          const codexRouterCatalog = state.routerDrivers.find((d) => d.id === 'codex');
          expect(codexWorkerCatalog).toMatchObject({
            id: 'codex',
            available: true,
            defaultModel: 'gpt-5-codex-e2e',
            models: [
              { id: 'gpt-5-codex-e2e', reasoningEfforts: ['low', 'high'] },
              { id: 'gpt-5-mini-e2e', reasoningEfforts: ['medium'] },
            ],
          });
          expect(codexRouterCatalog?.available).toBe(true);
          expect(codexRouterCatalog?.defaultModel).toBe('gpt-5-codex-e2e');

          // 2. Configure Christina & register Worker both on codex!
          await runApi(
            client.directory.setRouterAgent({
              payload: { driverId: 'codex', model: 'gpt-5-codex-e2e' },
            }),
          );
          const worker = await runApi(
            client.directory.createAgent({
              payload: {
                name: 'CodexWorker',
                driverId: 'codex',
                model: 'gpt-5-codex-e2e',
                options: { reasoningEffort: 'high' },
              },
            }),
          );
          const project = await runApi(
            client.directory.createProject({
              payload: { name: 'CodexProj', path: repoDir },
            }),
          );
          await waitFor(
            async () => {
              const d = await runApi(client.directory.getProjectDirectory({ params: { id: project.id } }));
              return d.state === 'ready' ? d : undefined;
            },
            { label: 'codex project directory ready' },
          );

          // 3. Worker Turn 1 (triggers Christina codex worker_preparation + Codex Worker thread/start).
          const created = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'codex-t1',
                title: 'Codex E2E Thread',
                projectId: project.id,
                body: 'Run codex worker turn 1',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );

          const afterTurn1 = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const w = d.posts[0]?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`Codex turn 1 failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'codex worker turn 1 completion' },
          );

          const turn1Reply = afterTurn1.posts.find((p) => p.author.kind === 'agent')!;
          const turn1ThreadIdMatch = /threadId=(\S+)/.exec(turn1Reply.body);
          expect(turn1ThreadIdMatch).not.toBeNull();
          const savedNativeThreadId = turn1ThreadIdMatch![1]!;
          const threadAgent = afterTurn1.threadAgents[0]!;

          // 4. Worker Turn 2 -> resumes the EXACT same Codex threadId!
          const followUp = await runApi(
            client.threads.createPost({
              params: { id: created.thread.id },
              payload: {
                clientId: 'codex-t1-p2',
                body: 'Resume same codex thread for turn 2',
                mention: { kind: 'thread_agent', id: threadAgent.id },
              },
            }),
          );

          const afterTurn2 = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const w = d.posts.find((p) => p.id === followUp.id)?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`Codex turn 2 failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'codex worker turn 2 resume completion' },
          );

          const turn2Reply = afterTurn2.posts[afterTurn2.posts.length - 1]!;
          expect(turn2Reply.body).toContain(`threadId=${savedNativeThreadId}`);

          // 5. Direct @Christina Codex turn -> invokes list_threads, create_thread, publish_post!
          const routerPost = await runApi(
            client.threads.createPost({
              params: { id: created.thread.id },
              payload: {
                clientId: 'codex-router-p3',
                body: '@Christina list threads and create a new coordination thread',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              },
            }),
          );

          const afterRouter = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const w = d.posts.find((p) => p.id === routerPost.id)?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`Codex Christina turn failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'codex Christina turn completion' },
          );

          const christinaReply = afterRouter.posts[afterRouter.posts.length - 1]!;
          expect(christinaReply.body).toContain('Codex Christina completed: listed=1');
          expect(christinaReply.body).toContain('pubOk=true');

          // Verify the dynamically created thread & published post actually persisted in SQLite & surfaced over HTTP + SSE!
          const allThreads = await runApi(client.threads.listThreads());
          const spawnedSummary = allThreads.find((t) => t.title === 'Codex Router Spawned Thread');
          expect(spawnedSummary).toBeDefined();

          const spawnedDetail = await runApi(client.threads.getThread({ params: { id: spawnedSummary!.id } }));
          expect(spawnedDetail.posts).toHaveLength(2);
          expect(spawnedDetail.posts[0]?.body).toContain('Created by Codex Christina via dynamic tool');
          expect(spawnedDetail.posts[1]?.body).toBe('Follow-up post published by Codex Christina dynamic tool');

          await sse.waitForEvent(
            (ev) => ev.threads === true && ev.threadIds.includes(spawnedSummary!.id),
            5_000,
            'SSE event for Codex Christina created thread',
          );

          // 6. Inspect mock Codex JSON-RPC log to verify protocol invariants!
          const logEntries = readJsonlLog(logFile);

          // Verify Worker Turn 1 received Christina's prepared context note in its prompt!
          const workerTurn1Start = logEntries.find(
            (e) =>
              e['method'] === 'turn/start' &&
              (e['params'] as Record<string, unknown> | undefined)?.['threadId'] === savedNativeThreadId,
          );
          expect(workerTurn1Start).toBeDefined();
          const workerTurn1Input = ((
            workerTurn1Start!['params'] as { readonly input?: ReadonlyArray<{ readonly text?: string }> }
          )['input'] ?? [])[0]?.text;
          expect(workerTurn1Input).toContain('Codex Christina prepared context');

          // Verify worker thread/resume used exact Turn 1 threadId!
          const workerResume = logEntries.find(
            (e) =>
              e['method'] === 'thread/resume' &&
              (e['params'] as Record<string, unknown> | undefined)?.['threadId'] === savedNativeThreadId,
          );
          expect(workerResume).toBeDefined();

          // Verify Christina thread/start uses workspace-write without overriding user config and registers all 9 tools
          const routerThreadStart = logEntries.find(
            (e) =>
              e['method'] === 'thread/start' &&
              Array.isArray((e['params'] as Record<string, unknown> | undefined)?.['dynamicTools']) &&
              ((e['params'] as Record<string, unknown>)['dynamicTools'] as Array<unknown>).length === 9,
          );
          expect(routerThreadStart).toBeDefined();
          const routerParams = routerThreadStart!['params'] as Record<string, unknown>;
          expect(routerParams['sandbox']).toBe('workspace-write');
          expect(routerParams['config']).toBeUndefined();
          expect((routerParams['dynamicTools'] as Array<unknown>).length).toBe(9);
        } finally {
          await sse?.close().catch(() => {});
          await daemon.stop();
        }
      });
    },
  );

  it(
    'dsh E2E: exposes catalog, resumes Worker session, runs Christina with real router-tool.mjs over loopback HTTP -> ToolAuth -> SQLite -> SSE, and cleans up isolated temp home',
    { timeout: 45_000 },
    async () => {
      await withTempDir('amadeus-e2e-dsh-', async (dir) => {
        const repoDir = await createGitRepo(join(dir, 'repo'));
        const dshHome = join(dir, 'dsh-home');
        await mkdir(dshHome, { recursive: true });
        await writeFile(join(dshHome, '.credentials.yaml'), 'token: e2e-secret\n', 'utf8');
        await writeFile(join(dshHome, '.env'), 'DSH_E2E=1\n', 'utf8');

        const mockDsh = await createMockDshStdioScript(dir);
        const logFile = join(dir, 'dsh-e2e.jsonl');

        const configPath = join(dir, 'config.yaml');
        await writeFile(
          configPath,
          [
            'addr: 127.0.0.1:0',
            `database: ${JSON.stringify(join(dir, 'dsh.db'))}`,
            'execution:',
            '  roots:',
            `    - ${JSON.stringify(repoDir)}`,
            `  workspaceRoot: ${JSON.stringify(join(dir, 'workspaces'))}`,
            'drivers:',
            '  dsh:',
            '    command:',
            `      - ${JSON.stringify(process.execPath)}`,
            `      - ${JSON.stringify(mockDsh)}`,
            `    home: ${JSON.stringify(dshHome)}`,
            '    profile: sdk',
            '    provider: deepseek-official',
          ].join('\n'),
          'utf8',
        );

        const env: NodeJS.ProcessEnv = {
          ...offlineEnvironment(),
          MOCK_DSH_E2E_LOG: logFile,
        };

        const daemon = await startTestDaemon({ configFile: configPath, cwd: dir, env });
        let sse: SseClientHandle | undefined;
        try {
          sse = await openSseStream(daemon.handle.baseUrl);
          const { client } = daemon;

          // 1. Verify dsh catalog discovery in GET /api/state!
          const state = await runApi(client.directory.getState());
          const dshWorkerCatalog = state.drivers.find((d) => d.id === 'dsh');
          const dshRouterCatalog = state.routerDrivers.find((d) => d.id === 'dsh');
          expect(dshWorkerCatalog).toMatchObject({
            id: 'dsh',
            available: true,
            defaultProfile: 'sdk',
            defaultModel: 'deepseek-chat-e2e',
          });
          expect(dshRouterCatalog).toMatchObject({
            id: 'dsh',
            available: true,
            defaultModel: 'deepseek-router-e2e',
          });

          // 2. Configure Christina & register Worker both on dsh!
          await runApi(
            client.directory.setRouterAgent({
              payload: { driverId: 'dsh', model: 'deepseek-router-e2e' },
            }),
          );
          const worker = await runApi(
            client.directory.createAgent({
              payload: {
                name: 'DshWorker',
                driverId: 'dsh',
                model: 'deepseek-chat-e2e',
                options: { profile: 'sdk', reasoningEffort: 'high' },
              },
            }),
          );
          const project = await runApi(
            client.directory.createProject({
              payload: { name: 'DshProj', path: repoDir },
            }),
          );
          await waitFor(
            async () => {
              const d = await runApi(client.directory.getProjectDirectory({ params: { id: project.id } }));
              return d.state === 'ready' ? d : undefined;
            },
            { label: 'dsh project directory ready' },
          );

          // 3. Worker Turn 1 (runs Christina dsh prep with real router-tool.mjs -> Worker dsh turn 1).
          const created = await runApi(
            client.threads.createThread({
              payload: {
                clientId: 'dsh-t1',
                title: 'dsh E2E Thread',
                projectId: project.id,
                body: 'Run dsh worker turn 1',
                mention: { kind: 'registered_agent', id: worker.id },
              },
            }),
          );

          const afterTurn1 = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const w = d.posts[0]?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`dsh turn 1 failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'dsh worker turn 1 completion' },
          );

          const turn1Reply = afterTurn1.posts.find((p) => p.author.kind === 'agent')!;
          const sessMatch = /session=(\S+)/.exec(turn1Reply.body);
          expect(sessMatch).not.toBeNull();
          const savedNativeSessionId = sessMatch![1]!;
          const threadAgent = afterTurn1.threadAgents[0]!;

          // 4. Worker Turn 2 -> resumes exact same native sessionId!
          const followUp = await runApi(
            client.threads.createPost({
              params: { id: created.thread.id },
              payload: {
                clientId: 'dsh-t1-p2',
                body: 'Resume dsh worker session',
                mention: { kind: 'thread_agent', id: threadAgent.id },
              },
            }),
          );

          const afterTurn2 = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const w = d.posts.find((p) => p.id === followUp.id)?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`dsh turn 2 failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'dsh worker turn 2 resume completion' },
          );

          const turn2Reply = afterTurn2.posts[afterTurn2.posts.length - 1]!;
          expect(turn2Reply.body).toContain(`session=${savedNativeSessionId}`);

          // 5. Direct @Christina dsh turn -> real router-tool.mjs posts over loopback HTTP to /internal/tools/router/invoke!
          const routerPost = await runApi(
            client.threads.createPost({
              params: { id: created.thread.id },
              payload: {
                clientId: 'dsh-router-p3',
                body: '@Christina coordinate via real router-tool.mjs HTTP endpoint',
                mention: { kind: 'router_agent', id: ROUTER_AGENT_ID },
              },
            }),
          );

          const afterRouter = await waitFor(
            async () => {
              const d = await runApi(client.threads.getThread({ params: { id: created.thread.id } }));
              const w = d.posts.find((p) => p.id === routerPost.id)?.work;
              if (w?.state === 'failed' || w?.state === 'interrupted') {
                throw new Error(`dsh Christina turn failed: ${w.diagnostic?.message ?? w.state}`);
              }
              return w?.state === 'completed' ? d : undefined;
            },
            { label: 'dsh Christina turn completion' },
          );

          const christinaReply = afterRouter.posts[afterRouter.posts.length - 1]!;
          expect(christinaReply.body).toContain('dsh Christina HTTP tools done: listed=1');

          // Verify real HTTP tool calls persisted to SQLite & triggered SSE!
          const allThreads = await runApi(client.threads.listThreads());
          const spawned = allThreads.find((t) => t.title === 'dsh Router HTTP Tool Thread');
          expect(spawned).toBeDefined();

          const spawnedDetail = await runApi(client.threads.getThread({ params: { id: spawned!.id } }));
          expect(spawnedDetail.posts).toHaveLength(2);
          expect(spawnedDetail.posts[0]?.body).toContain('Created via real router-tool.mjs HTTP POST');
          expect(spawnedDetail.posts[1]?.body).toBe('Published via real router-tool.mjs HTTP POST');

          await sse.waitForEvent(
            (ev) => ev.threads === true && ev.threadIds.includes(spawned!.id),
            5_000,
            'SSE event for dsh Christina created thread',
          );

          // 6. Verify mock dsh log: worker Turn 1 received Christina's prepared note, worker resumed exact sessionId,
          //    Christina ran with isolated temp home containing staged files + all 9 router tools, AND temp home was deleted!
          const logEntries = readJsonlLog(logFile);

          const workerTurn1PromptEntry = logEntries.find(
            (e) =>
              e['method'] === 'session/prompt' &&
              e['profile'] === 'sdk' &&
              (e['params'] as Record<string, unknown> | undefined)?.['sessionId'] === savedNativeSessionId,
          );
          expect(workerTurn1PromptEntry).toBeDefined();
          const workerTurn1Blocks = (
            workerTurn1PromptEntry!['params'] as { readonly contentBlocks?: ReadonlyArray<{ readonly text?: string }> }
          ).contentBlocks;
          expect(workerTurn1Blocks?.[0]?.text).toContain('dsh Christina prepared context over real HTTP');

          const workerResume = logEntries.find(
            (e) =>
              e['method'] === 'session/resume' &&
              e['profile'] === 'sdk' &&
              (e['params'] as Record<string, unknown> | undefined)?.['sessionId'] === savedNativeSessionId,
          );
          expect(workerResume).toBeDefined();

          const routerChecks = logEntries
            .filter((e) => 'routerTempHomeCheck' in e)
            .map(
              (e) =>
                e['routerTempHomeCheck'] as {
                  readonly home: string;
                  readonly hasCreds: boolean;
                  readonly hasEnv: boolean;
                  readonly hasTool: boolean;
                  readonly hasPatch: boolean;
                  readonly registeredToolCount: number;
                },
            );
          expect(routerChecks.length).toBeGreaterThanOrEqual(2); // prep turn + direct Christina turn
          for (const check of routerChecks) {
            expect(check.home).not.toBe(dshHome);
            expect(check.hasCreds).toBe(true);
            expect(check.hasEnv).toBe(true);
            expect(check.hasTool).toBe(true);
            expect(check.hasPatch).toBe(true);
            expect(check.registeredToolCount).toBe(9);
            // Isolated temp home MUST be cleaned up after turn completion!
            await waitFor(() => (!existsSync(check.home) ? true : undefined), {
              label: `temp router home cleanup (${check.home})`,
              timeoutMs: 5_000,
            });
          }
        } finally {
          await sse?.close().catch(() => {});
          await daemon.stop();
        }
      });
    },
  );
});
