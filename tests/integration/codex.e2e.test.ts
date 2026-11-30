import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { registeredMention, work, type Detail, type Post } from './execution-fixture.ts';
import { initializeRepository } from './git.ts';
import { configureRouterAgent, fixture, freePort, json, response, stop, waitFor } from './helpers.ts';

const catalogFixture = String.raw`
const choice = (model, efforts, isDefault = false) => ({
  id: 'catalog-entry-' + model,
  model,
  displayName: model,
  isDefault,
  supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
});
const modelPage = ({ cursor } = {}, selected) => {
  if (!cursor) {
    return { data: [choice(selected, ['low', 'high'], true)], nextCursor: 'second-model-page' };
  }
  assert.equal(cursor, 'second-model-page');
  return { data: [choice(selected + '-config-default', ['medium'])], nextCursor: null };
};
`;

const server = String.raw`import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
${catalogFixture}

const historyFile = path.join(process.env.CODEX_HOME, 'fixture-history.json');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const catalogUnavailable = process.argv[2] === 'catalog-unavailable';
let initialized = false;
let discovering = false;
let history;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  const notify = (method, params) => send({ method, params });
  switch (method) {
    case 'initialize':
      reply({ userAgent: 'offline-app-server' });
      break;
    case 'initialized':
      initialized = true;
      break;
    case 'model/list':
      assert.ok(initialized);
      discovering = true;
      if (catalogUnavailable) {
        send({ id, error: { code: -32603, message: 'fixture catalog unavailable' } });
      } else {
        reply(modelPage(params, 'fixture-model'));
      }
      break;
    case 'config/read':
      assert.ok(discovering);
      reply({ config: catalogUnavailable ? {} : { model: 'fixture-model-config-default' } });
      break;
    case 'thread/start':
      assert.ok(initialized);
      assert.equal(discovering, false);
      assert.equal(existsSync(historyFile), false);
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.model, 'fixture-model');
      assert.equal(params.dynamicTools, undefined);
      history = { id: randomUUID(), cwd: params.cwd, turns: 0 };
      reply({ thread: { id: history.id } });
      break;
    case 'thread/resume':
      assert.ok(initialized);
      assert.equal(discovering, false);
      history = JSON.parse(readFileSync(historyFile, 'utf8'));
      assert.equal(params.threadId, history.id);
      assert.equal(params.cwd, history.cwd);
      assert.equal(history.turns, 1);
      assert.equal(readFileSync('tracked.txt', 'utf8'), 'codex progress\n');
      reply({ thread: { id: history.id } });
      break;
    case 'turn/start': {
      assert.equal(params.threadId, history.id);
      assert.equal(params.cwd, history.cwd);
      assert.equal(params.effort, 'high');
      assert.equal(params.sandboxPolicy.type, 'workspaceWrite');
      assert.deepEqual(params.sandboxPolicy.writableRoots, [params.cwd]);
      assert.equal(params.sandboxPolicy.excludeTmpdirEnvVar, true);
      assert.equal(params.sandboxPolicy.excludeSlashTmp, true);
      assert.ok(process.env.AMADEUS_INVOCATION_FILE);
      const expected = history.turns ? '继续刚才的工作。' : '在工作区写入进度。';
      assert.ok(params.input[0].text.includes(expected));
      history.turns++;
      writeFileSync(historyFile, JSON.stringify(history));
      writeFileSync('tracked.txt', 'codex progress\n');
      const turnId = randomUUID();
      const turn = { id: turnId, status: 'inProgress' };
      const item = (phase, text) =>
        notify('item/completed', {
          threadId: history.id,
          turnId,
          item: { id: randomUUID(), type: 'agentMessage', phase, text },
        });
      notify('turn/started', { threadId: history.id, turn });
      reply({ turn });
      item('commentary', '中间动态');
      item('final_answer', history.turns === 1 ? '已保存进度。' : '已接续原生会话。');
      notify('turn/completed', { threadId: history.id, turn: { id: turnId, status: 'completed' } });
      break;
    }
    default:
      throw new Error('unexpected method: ' + method);
  }
}
`;

const routerServer = String.raw`import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
${catalogFixture}

const historyFile = path.join(process.env.CODEX_HOME, 'router-history.json');
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => {
  const line = await lines.next();
  return line.done ? undefined : JSON.parse(line.value);
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => send({ method, params });
const assertRouterConfig = ({ sandbox, config }) => {
  assert.equal(sandbox, 'read-only');
  assert.equal(config.mcp_servers['custom.inherited'].enabled, false);
  assert.equal(config['features.shell_tool'], false);
  assert.equal(config['features.browser_use'], false);
  assert.equal(config['features.computer_use'], false);
  assert.equal(config['shell_environment_policy.set'], undefined);
};
let history;
let routerExecution = false;
for (let message; (message = await receive());) {
  const { id, method, params } = message;
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      routerExecution = params.capabilities?.experimentalApi === true;
      reply({ userAgent: 'offline-router-app-server' });
      break;
    case 'initialized':
      break;
    case 'model/list':
      assert.equal(routerExecution, false);
      reply(modelPage(params, 'fixture-router'));
      break;
    case 'config/read':
      reply({ config: { model: 'fixture-router-config-default', mcp_servers: { 'custom.inherited': { enabled: true } } } });
      break;
    case 'thread/start':
      assert.equal(routerExecution, true);
      assert.equal(existsSync(historyFile), false);
      assert.equal(params.model, 'fixture-router');
      assertRouterConfig(params);
      assert.ok(params.dynamicTools.some(({ name, type }) => name === 'prepare_worker_context' && type === 'function'));
      history = { id: randomUUID(), turns: 0 };
      reply({ thread: { id: history.id } });
      break;
    case 'thread/resume':
      assert.equal(routerExecution, true);
      history = JSON.parse(readFileSync(historyFile, 'utf8'));
      assert.equal(params.threadId, history.id);
      assert.equal(history.turns, 1);
      assertRouterConfig(params);
      reply({ thread: { id: history.id } });
      break;
    case 'turn/start': {
      assert.equal(params.threadId, history.id);
      assert.equal(params.effort, 'high');
      assert.equal(params.sandboxPolicy.type, 'readOnly');
      assert.equal(params.sandboxPolicy.networkAccess, false);
      const { triggerPost } = JSON.parse(params.input[0].text);
      const threadId = history.id;
      const turnId = randomUUID();
      const turn = { id: turnId, status: 'inProgress' };
      const call = async (tool, args, callId = randomUUID(), success = true) => {
        const requestId = randomUUID();
        send({
          id: requestId,
          method: 'item/tool/call',
          params: { threadId, turnId, callId, tool, arguments: args },
        });
        const response = await receive();
        assert.equal(response.id, requestId);
        assert.equal(response.result.success, success, JSON.stringify(response));
        assert.equal(response.result.contentItems[0].type, 'inputText');
        return JSON.parse(response.result.contentItems[0].text);
      };
      notify('turn/started', { threadId, turn });
      reply({ turn });
      if (!history.turns) {
        const discussionList = await call('list_threads', {});
        const background = discussionList.threads.find(({ title }) => title === '待跟进的讨论');
        assert.ok(background);
        assert.ok(!discussionList.threads.some(({ title }) => title === '其他项目的讨论'));
        const discussion = await call('read_thread', { threadId: background.id });
        assert.equal(discussion.posts[0].body, '需要读取的背景。');
        const args = { title: '新建跟进讨论', body: '基于已读取的背景。' };
        const operation = randomUUID();
        const created = await call('create_thread', args, operation);
        assert.deepEqual(await call('create_thread', args, operation), created);
        history.followup = created.thread.id;
      } else {
        const denied = await call('update_thread', { threadId: triggerPost.body, title: '越权修改' }, randomUUID(), false);
        assert.equal(denied.failure.code, 'forbidden');
        const updated = await call('update_thread', { threadId: history.followup, title: '已更新的跟进讨论' });
        assert.equal(updated.id, history.followup);
      }
      history.turns++;
      writeFileSync(historyFile, JSON.stringify(history));
      notify('item/completed', {
        threadId,
        turnId,
        item: {
          id: randomUUID(),
          type: 'agentMessage',
          phase: 'final_answer',
          text: history.turns === 1 ? '已创建跟进讨论。' : '已更新跟进讨论。',
        },
      });
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      break;
    }
    default:
      throw new Error('unexpected method: ' + method);
  }
}
`;

interface CatalogEngine {
  id: string;
  available: boolean;
  defaultModel?: string;
  models?: Array<{ id: string; reasoningEfforts: string[] }>;
}

interface EngineCatalogs {
  engines: CatalogEngine[];
  routerEngines: CatalogEngine[];
}

const assertCodexCatalog = (engines: CatalogEngine[], selected: string) => {
  const codex = engines.find(({ id }) => id === 'codex');
  assert.equal(codex?.available, true);
  assert.equal(codex.defaultModel, selected + '-config-default');
  assert.deepEqual(Object.fromEntries(codex.models?.map(({ id, reasoningEfforts }) => [id, reasoningEfforts]) ?? []), {
    [selected]: ['low', 'high'],
    [selected + '-config-default']: ['medium'],
  });
};

const completedWork = (base: string, threadId: string, postId: string, log: () => string) =>
  waitFor(
    async () => {
      const detail = await json<Detail>(base, `/api/threads/${threadId}`);
      const input = detail.posts.find(({ id }) => id === postId);
      assert.ok(input);
      const activity = work(input);
      assert.notEqual(activity.state, 'failed', JSON.stringify(activity.failure) + log());
      return activity.state === 'completed' ? detail : undefined;
    },
    () => 'Codex work did not finish: ' + log(),
  );

test('Codex Worker 把最终回复发到 Thread，并在本机重启后接续同一原生会话与工作区', async (t) => {
  const env = fixture(t, 'codex-worker');
  const repository = path.join(env.directory, 'project');
  initializeRepository(repository);
  const home = path.join(env.directory, 'codex history');
  mkdirSync(home);
  const script = path.join(env.directory, 'offline codex app server.mjs');
  writeFileSync(script, server);
  const port = await freePort();
  const start = () =>
    env.startApp(port, undefined, {
      engines: {
        codex: {
          command: [process.execPath, script],
          home,
        },
      },
    });

  const initial = await start();
  const { base } = initial;
  const { engines, routerEngines } = await json<EngineCatalogs>(base, '/api/state');
  assertCodexCatalog(engines, 'fixture-model');
  assertCodexCatalog(routerEngines, 'fixture-model');
  await configureRouterAgent(base);
  const invalid = await response(base, '/api/agents', {
    name: 'codex',
    engineId: 'codex',
    options: { reasoningEffort: 'high' },
  });
  assert.equal(invalid.status, 400);
  const worker = await json<{ id: string }>(base, '/api/agents', {
    engineId: 'codex',
    name: 'codex',
    model: 'fixture-model',
    options: { reasoningEffort: 'high' },
  });
  const project = await json<{ id: string }>(base, '/api/projects', { name: 'Codex Worker', path: repository });
  const created = await json<Detail>(base, '/api/threads', {
    clientId: randomUUID(),
    title: 'Codex 工作与接续',
    projectId: project.id,
    body: '在工作区写入进度。',
    mention: registeredMention(worker),
  });
  const endpoint = '/api/threads/' + created.thread.id;
  const first = await completedWork(base, created.thread.id, created.posts[0]!.id, initial.log);
  assert.deepEqual(
    first.posts.map(({ body }) => body),
    ['在工作区写入进度。', '已保存进度。'],
  );
  const participant = first.threadAgents[0];
  assert.ok(participant && first.workspace?.cwd);
  assert.equal(readFileSync(path.join(first.workspace.cwd, 'tracked.txt'), 'utf8'), 'codex progress\n');
  assert.equal(readFileSync(path.join(repository, 'tracked.txt'), 'utf8'), 'committed baseline\n');
  const history = () => JSON.parse(readFileSync(path.join(home, 'fixture-history.json'), 'utf8'));
  const nativeID = history().id;

  await stop(initial);
  const restarted = await start();
  const followup = await json<Post>(base, endpoint + '/posts', {
    clientId: randomUUID(),
    body: '继续刚才的工作。',
    mention: { kind: 'thread_agent', id: participant.id },
  });
  const second = await completedWork(base, created.thread.id, followup.id, restarted.log);
  assert.equal(work(followup).sessionId, participant.sessionId);
  assert.deepEqual(second.threadAgents, first.threadAgents);
  assert.deepEqual(second.workspace, first.workspace);
  assert.equal(second.posts.at(-1)?.body, '已接续原生会话。');
  assert.equal(second.posts.at(-1)?.author.id, participant.id);
  assert.equal(history().id, nativeID);
  assert.equal(history().turns, 2);
});

test('Codex Christina 读写同项目讨论，并在重启后从另一条 Thread 接续', async (t) => {
  const env = fixture(t, 'codex-router');
  const home = path.join(env.directory, 'codex history');
  mkdirSync(home);
  const script = path.join(env.directory, 'offline codex router app server.mjs');
  writeFileSync(script, routerServer);
  const port = await freePort();
  const start = () =>
    env.startApp(port, undefined, {
      engines: {
        codex: {
          command: [process.execPath, script],
          home,
          networkAccess: true,
        },
      },
    });
  const initial = await start();
  const { base } = initial;
  const { routerEngines } = await json<EngineCatalogs>(base, '/api/state');
  assertCodexCatalog(routerEngines, 'fixture-router');
  const config = { engineId: 'codex', model: 'fixture-router', options: { reasoningEffort: 'high' } };
  const router = await configureRouterAgent(base, config);
  assert.deepEqual(router.config, config);
  assert.deepEqual(await json(base, '/api/agents'), []);
  const createProject = (name: string, folder: string) => {
    const directory = path.join(env.directory, folder);
    mkdirSync(directory);
    return json<{ id: string }>(base, '/api/projects', { name, path: directory });
  };
  const project = await createProject('当前项目', 'current');
  const otherProject = await createProject('其他项目', 'other');
  const mention = { kind: 'router_agent', id: router.id };
  const createThread = (projectId: string, title: string, body: string, mentionsRouter = false) =>
    json<Detail>(base, '/api/threads', {
      clientId: randomUUID(),
      projectId,
      title,
      body,
      mention: mentionsRouter ? mention : undefined,
    });
  const background = await createThread(project.id, '待跟进的讨论', '需要读取的背景。');
  const other = await createThread(otherProject.id, '其他项目的讨论', '不应被修改。');
  const request = await createThread(project.id, '请 Christina 跟进', '请读取背景并创建跟进讨论。', true);
  const input = request.posts[0]!;
  const finished = await completedWork(base, request.thread.id, input.id, initial.log);
  assert.equal(finished.posts.at(-1)?.author.id, router.id);
  assert.equal(finished.posts.at(-1)?.body, '已创建跟进讨论。');
  assert.equal(finished.workspace, undefined);
  const history = () => JSON.parse(readFileSync(path.join(home, 'router-history.json'), 'utf8'));
  const { id: nativeId, followup } = history();
  const created = await json<Detail>(base, `/api/threads/${followup}`);
  assert.equal(created.thread.projectId, project.id);
  assert.equal(created.posts[0]?.author.id, router.id);
  assert.equal(created.posts[0]?.body, '基于已读取的背景。');
  const threads = await json<Array<Detail['thread']>>(base, '/api/threads');
  assert.equal(threads.filter(({ title }) => title === '新建跟进讨论').length, 1);

  await stop(initial);
  const restarted = await start();
  const requestUpdate = await json<Post>(base, `/api/threads/${background.thread.id}/posts`, {
    clientId: randomUUID(),
    body: other.thread.id,
    mention,
  });
  const continued = await completedWork(base, background.thread.id, requestUpdate.id, restarted.log);
  assert.equal(work(requestUpdate).sessionId, work(input).sessionId);
  assert.equal(continued.posts.at(-1)?.author.id, router.id);
  assert.equal(continued.posts.at(-1)?.body, '已更新跟进讨论。');
  assert.equal((await json<Detail>(base, `/api/threads/${followup}`)).thread.title, '已更新的跟进讨论');
  assert.equal((await json<Detail>(base, `/api/threads/${other.thread.id}`)).thread.title, '其他项目的讨论');
  assert.equal(history().id, nativeId);
  assert.equal(history().turns, 2);
});

test('Codex 模型目录查询失败时仍可注册手动配置', async (t) => {
  const env = fixture(t, 'codex-catalog-unavailable');
  const home = path.join(env.directory, 'codex history');
  mkdirSync(home);
  const script = path.join(env.directory, 'offline codex app server.mjs');
  writeFileSync(script, server);
  const { base } = await env.startApp(await freePort(), undefined, {
    engines: { codex: { command: [process.execPath, script, 'catalog-unavailable'], home } },
  });
  const { engines, routerEngines } = await json<EngineCatalogs>(base, '/api/state');
  for (const catalog of [engines, routerEngines]) {
    const codex = catalog.find(({ id }) => id === 'codex');
    assert.equal(codex?.available, true);
    assert.deepEqual(codex.models ?? [], []);
    assert.equal(codex.defaultModel, undefined);
  }
  const config = { engineId: 'codex', model: 'manual-model', options: { reasoningEffort: 'high' } };
  const worker = await json<typeof config & { name: string }>(base, '/api/agents', { name: 'codex', ...config });
  assert.equal(worker.name, 'codex');
  assert.equal(worker.model, config.model);
  assert.deepEqual(worker.options, config.options);
  assert.deepEqual((await configureRouterAgent(base, config)).config, config);
});
