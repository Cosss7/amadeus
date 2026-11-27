import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { registeredMention, work, type Detail, type Post } from './execution-fixture.ts';
import { initializeRepository } from './git.ts';
import { configureRouterAgent, fixture, freePort, json, stop, waitFor } from './helpers.ts';

const server = String.raw`import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const historyFile = path.join(process.env.CODEX_HOME, 'fixture-history.json');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
let initialized = false;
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
    case 'thread/start':
      assert.ok(initialized);
      assert.equal(existsSync(historyFile), false);
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.model, 'fixture-model');
      history = { id: randomUUID(), cwd: params.cwd, turns: 0 };
      reply({ thread: { id: history.id } });
      break;
    case 'thread/resume':
      assert.ok(initialized);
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
          model: 'fixture-model',
          models: { 'fixture-model': ['high'] },
        },
      },
    });

  const initial = await start();
  const { base } = initial;
  const { engines, routerEngines } = await json<{
    engines: Array<{ id: string; available: boolean; models?: unknown[] }>;
    routerEngines: Array<{ id: string }>;
  }>(base, '/api/state');
  const codex = engines.find(({ id }) => id === 'codex');
  assert.equal(codex?.available, true);
  assert.deepEqual(codex?.models, [{ id: 'fixture-model', reasoningEfforts: ['high'] }]);
  assert.equal(
    routerEngines.some(({ id }) => id === 'codex'),
    false,
  );
  await configureRouterAgent(base);
  const worker = await json<{ id: string }>(base, '/api/agents', {
    engineId: 'codex',
    name: 'codex',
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
  const completed = (postId: string, log: () => string) =>
    waitFor(
      async () => {
        const detail = await json<Detail>(base, endpoint);
        const input = detail.posts.find(({ id }) => id === postId);
        assert.ok(input);
        const activity = work(input);
        assert.notEqual(activity.state, 'failed', JSON.stringify(activity.failure) + log());
        return activity.state === 'completed' ? detail : undefined;
      },
      () => 'Codex work did not finish: ' + log(),
    );
  const first = await completed(created.posts[0]!.id, initial.log);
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
  const second = await completed(followup.id, restarted.log);
  assert.equal(work(followup).sessionId, participant.sessionId);
  assert.deepEqual(second.threadAgents, first.threadAgents);
  assert.deepEqual(second.workspace, first.workspace);
  assert.equal(second.posts.at(-1)?.body, '已接续原生会话。');
  assert.equal(second.posts.at(-1)?.author.id, participant.id);
  assert.equal(history().id, nativeID);
  assert.equal(history().turns, 2);
});
