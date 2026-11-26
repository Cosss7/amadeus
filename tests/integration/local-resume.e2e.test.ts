import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { registeredMention, work, type Detail, type Post } from './execution-fixture.ts';
import { gitExecutable, initializeRepository } from './git.ts';
import {
  configureRouterAgent,
  fixture,
  freePort,
  json,
  sendNodeControl,
  stop,
  waitFor,
  waitForApp,
} from './helpers.ts';

const firstPrompt = '在工作区保存这次进度。';
const nextPrompt = '读取已有进度后继续。';
const firstReply = '@你，进度已经保存在工作区。可以继续吗？';
const nextReply = '已从本机历史和工作区恢复进度。';
const progress = 'uncommitted progress\n';

const sdk = `import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const historyFile = path.join(process.env.DSH_HOME, 'history.json');
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let history;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/resume') {
    if (!params.sessionId) {
      send({ id, error: { code: -32602, message: 'session/resume requires a non-empty sessionId string' } });
      continue;
    }
    history = JSON.parse(readFileSync(historyFile, 'utf8'));
    assert.equal(params.sessionId, history.sessionId);
    assert.deepEqual(history.prompts, [${JSON.stringify(firstPrompt)}]);
    assert.equal(process.cwd(), history.cwd);
    history.resumedSessionId = params.sessionId;
  }
  if (method === 'session/working-directory/get') {
    send({ id, result: { cwd: process.cwd() } });
    continue;
  }
  if (method === 'session/prompt') {
    const prompt = params.contentBlocks[0].text;
    const tag = prompt.indexOf('<trigger_post ');
    const start = prompt.indexOf('>\\n', tag) + 2;
    const end = prompt.indexOf('\\n</trigger_post>', start);
    assert.ok(tag >= 0 && start > tag && end > start, 'expected trigger Post in the Worker prompt');
    const body = prompt.slice(start, end);
    const resuming = history?.resumedSessionId !== undefined;
    if (resuming) {
      assert.equal(params.sessionId, history.resumedSessionId);
      assert.equal(body, ${JSON.stringify(nextPrompt)});
      assert.equal(readFileSync('tracked.txt', 'utf8'), ${JSON.stringify(progress)});
    } else {
      assert.equal(existsSync(historyFile), false, 'a fresh session would discard the previous turn');
      assert.equal(body, ${JSON.stringify(firstPrompt)});
      history = { sessionId: params.sessionId, cwd: process.cwd(), prompts: [] };
      writeFileSync('tracked.txt', ${JSON.stringify(progress)});
    }
    history.prompts.push(body);
    writeFileSync(historyFile, JSON.stringify(history));
    send({ id, result: { messageId: 'accepted' } });
    const event = (type, data) => send({ method: 'session.event', params: { sessionId: params.sessionId, event: { type, data } } });
    event('assistant/message', { message: { content: [{ type: 'text', text: resuming ? ${JSON.stringify(nextReply)} : ${JSON.stringify(firstReply)} }] } });
    event('turn/end', { reason: { kind: 'completed' } });
    continue;
  }
  send({ id, result: {} });
  if (method === 'shutdown') break;
}
`;

test('重启单机应用后，回答待处理问题可用本机历史和原工作区接续', async (t) => {
  const env = fixture(t, 'local-resume');
  const repository = path.join(env.directory, 'project');
  initializeRepository(repository);
  const home = path.join(env.directory, 'offline dsh history');
  mkdirSync(home);
  const sdkFile = path.join(env.directory, 'offline dsh.mjs');
  writeFileSync(sdkFile, sdk);
  const port = await freePort();
  const addr = `127.0.0.1:${port}`;
  const base = `http://${addr}`;

  const start = async () => {
    const child = env.launch(env.binary('amadeusd'), ['-managed'], { controlPipe: true });
    await sendNodeControl(child, {
      type: 'start',
      config: {
        addr,
        database: path.join(env.directory, 'projects.db'),
        execution: {
          roots: [repository],
          maxConcurrent: 1,
          gitBin: gitExecutable(),
          dsh: { command: [process.execPath, sdkFile], home },
        },
      },
    });
    await waitForApp(base, child);
    const nodeId = await waitFor(async () => {
      const state = await json<{ defaultNodeId: string; nodes: Array<{ ready: boolean }> }>(base, '/api/state');
      return state.nodes.some((node) => node.ready) ? state.defaultNodeId : undefined;
    }, child.log);
    return { child, nodeId };
  };

  const initial = await start();
  const agent = await json<{ id: string }>(base, '/api/agents', {
    name: 'worker',
    engineId: 'dsh',
  });
  await configureRouterAgent(base, agent);
  const project = await json<{ id: string }>(base, '/api/projects', {
    name: '本地项目',
    path: repository,
  });
  const created = await json<Detail>(base, '/api/threads', {
    clientId: randomUUID(),
    title: '跨重启接续',
    projectId: project.id,
    body: firstPrompt,
    mention: registeredMention(agent),
  });
  const endpoint = `/api/threads/${created.thread.id}`;
  const settled = (postId: string) =>
    waitFor(async () => {
      const detail = await json<Detail>(base, endpoint);
      const post = detail.posts.find((post) => post.id === postId);
      assert.ok(post);
      const execution = work(post);
      assert.notEqual(execution.state, 'failed', JSON.stringify(execution.failure));
      return execution.state === 'completed' ? detail : undefined;
    }, `完成 Post ${postId} 对应的工作`);
  const before = await settled(created.posts[0]!.id);
  const [threadAgent] = before.threadAgents;
  const [workspace] = before.workspaces;
  assert.ok(threadAgent);
  assert.ok(workspace?.cwd);
  assert.deepEqual(
    before.posts.map((post) => post.body),
    [firstPrompt, firstReply],
  );
  const question = before.posts[1]!;
  assert.equal(question.needsReply, true);
  assert.equal(readFileSync(path.join(workspace.cwd, 'tracked.txt'), 'utf8'), progress);
  assert.equal(readFileSync(path.join(repository, 'tracked.txt'), 'utf8'), 'committed baseline\n');

  await stop(initial.child);
  assert.equal(initial.child.child.exitCode, 0, initial.child.log());
  const restarted = await start();
  assert.equal(restarted.nodeId, initial.nodeId);
  const restored = await json<Detail>(base, endpoint);
  assert.deepEqual(restored, before);
  const [summary] = await json<Array<{ id: string; pendingQuestion?: { id: string } }>>(base, '/api/threads');
  assert.equal(summary?.id, created.thread.id);
  assert.equal(summary?.pendingQuestion?.id, question.id);

  const followup = await json<Post>(base, endpoint + '/posts', {
    clientId: randomUUID(),
    body: nextPrompt,
    replyToPostId: question.id,
  });
  const after = await settled(followup.id);
  assert.equal(followup.replyToPostId, question.id);
  assert.equal(work(followup).sessionId, threadAgent.sessionId);
  assert.deepEqual(after.threadAgents, [threadAgent]);
  assert.deepEqual(after.workspaces, [workspace]);
  assert.deepEqual(
    after.posts.map((post) => post.body),
    [firstPrompt, firstReply, nextPrompt, nextReply],
  );
  assert.deepEqual(after.posts[0], before.posts[0]);
  assert.equal(after.posts[1]?.needsReply, undefined);
  assert.deepEqual(
    after.posts.filter((post) => post.author.kind === 'agent').map((post) => [post.author.id, post.body]),
    [
      [threadAgent.id, firstReply],
      [threadAgent.id, nextReply],
    ],
  );
  const history = JSON.parse(readFileSync(path.join(home, 'history.json'), 'utf8'));
  assert.ok(history.sessionId);
  assert.equal(history.resumedSessionId, history.sessionId);
  assert.deepEqual(history.prompts, [firstPrompt, nextPrompt]);
  await stop(restarted.child);
  assert.equal(restarted.child.child.exitCode, 0, restarted.child.log());
});
