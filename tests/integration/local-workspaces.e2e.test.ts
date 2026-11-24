import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { participantMention, registeredMention, work, type Detail } from './execution-fixture.ts';
import { fixture, freePort, json, waitFor } from './helpers.ts';

test('本地普通目录按 Thread 隔离文件，接续时保留原工作区和改动', async (t) => {
  const env = fixture(t, 'local-directories');
  const directory = path.join(env.directory, 'ordinary-project');
  mkdirSync(directory);
  const { base, nodeId } = await env.startApp(await freePort());
  const project = await json<{ id: string }>(base, '/api/projects', {
    name: '普通目录',
    location: { nodeId, path: directory, useExistingRepository: true },
  });
  const agent = await json<{ id: string }>(base, '/api/agents', { name: 'helper', engineId: 'fake', nodeId });
  const create = (title: string) =>
    json<Detail>(base, '/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title,
      body: '@helper 请在此 Thread 开始。',
      mention: registeredMention(agent),
    });
  const settled = (original: Detail, replies: number) =>
    waitFor(async () => {
      const detail = await json<Detail>(base, `/api/threads/${original.thread.id}`);
      return detail.posts.filter((post) => post.author.kind === 'agent').length === replies ? detail : undefined;
    }, '本机 Agent 发布正式回复');
  const first = await create('第一项');
  const second = await create('第二项');
  const [firstDone, secondDone] = await Promise.all([settled(first, 1), settled(second, 1)]);
  const firstDirectory = firstDone.workspaces[0]?.cwd;
  const secondDirectory = secondDone.workspaces[0]?.cwd;
  assert.ok(firstDirectory && secondDirectory);
  assert.notEqual(firstDirectory, secondDirectory);
  const locations = [firstDirectory, secondDirectory].map((item) => path.relative(directory, item));
  for (const location of locations) {
    assert.ok(location && location !== '..' && !path.isAbsolute(location) && !location.startsWith('..' + path.sep));
  }
  writeFileSync(path.join(firstDirectory, 'draft.txt'), 'keep this work');
  assert.equal(existsSync(path.join(secondDirectory, 'draft.txt')), false);

  const original = work(first.posts[0]!);
  await json(base, `/api/threads/${first.thread.id}/posts`, {
    clientId: randomUUID(),
    body: `@${original.participantName} 继续。`,
    mention: participantMention(original),
  });
  const continued = await settled(first, 2);
  assert.equal(continued.workspaces[0]?.cwd, firstDirectory);
  assert.equal(readFileSync(path.join(firstDirectory, 'draft.txt'), 'utf8'), 'keep this work');
  assert.ok(
    continued.posts
      .filter((post) => post.author.kind === 'agent')
      .every((post) => post.author.id === original.participantId),
  );
});
