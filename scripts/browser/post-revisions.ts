import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ThreadDetail } from '../../packages/contract/src/index.ts';
import type { BrowserContext } from './harness.ts';

interface RenderedVersion {
  readonly author: string;
  readonly createdAt: string;
  readonly body: string;
}

export async function postRevisionsRegression(browser: BrowserContext): Promise<void> {
  const { project, routerAgent, request, evaluate, route, wait, click, record } = browser;
  const originalBody = '原始协作记录。';
  const editedBody = 'Christina 更正后的协作记录。';

  const created = await request<ThreadDetail>('/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '浏览器回归：Post 版本',
    body: originalBody,
  });
  const { thread } = created;
  const original = created.posts[0];
  assert.ok(original, 'Expected initial post in created thread');

  const threadPath = '/api/threads/' + thread.id;
  // Drive Christina's real `edit_post` Router tool end-to-end via the offline fake driver directive.
  await request(threadPath + '/posts', {
    clientId: randomUUID(),
    body: `[fake:edit_post postId=${original.id}]${editedBody}`,
    mention: { kind: 'router_agent', id: routerAgent.id },
  });

  const afterEdit = await wait(async () => {
    const detail = await request<ThreadDetail>(threadPath);
    const first = detail.posts[0];
    const triggerWork = detail.posts[1]?.work;
    if (
      first?.editedAt !== undefined &&
      triggerWork?.state === 'completed' &&
      !triggerWork.canStop &&
      !triggerWork.cleanupPending
    ) {
      return detail;
    }
    return undefined;
  }, 'Christina edits the original Post via router tool');

  const editedAt = afterEdit.posts[0]?.editedAt;
  assert.ok(editedAt, 'Expected editedAt timestamp on revised Post');

  const threadHash = '#threads/' + thread.id;
  const summary = '#post-' + original.id + ' .post-revisions summary';
  const readVersions = () =>
    wait(async () => {
      const versions = await evaluate<
        RenderedVersion[]
      >(`[...document.querySelectorAll('.post-revision-list > li')].map(item => ({
        author: item.querySelector('.post-revision-heading span').textContent,
        createdAt: item.querySelector('time').dateTime,
        body: item.querySelector('.post-body').textContent.trim(),
      }))`);
      return versions.length === 2 ? versions : undefined;
    }, 'original and latest Post versions');

  const expected: RenderedVersion[] = [
    { author: original.author.name, createdAt: original.createdAt, body: originalBody },
    { author: routerAgent.name, createdAt: editedAt, body: editedBody },
  ];

  await route(threadHash);
  await wait(
    () => evaluate<boolean>(`document.querySelector(${JSON.stringify(summary)})?.textContent === '由 Christina 编辑'`),
    'edited Post marker',
  );
  assert.equal(
    await evaluate<string>(
      `document.querySelector(${JSON.stringify(`#post-${original.id} > .post-body`)}).textContent.trim()`,
    ),
    editedBody,
  );
  assert.equal(await evaluate<number>(`document.querySelectorAll('.post-revisions').length`), 1);
  await click(summary);
  assert.deepEqual(await readVersions(), expected);

  await request(threadPath + '/close', {});
  await route('#threads');
  await wait(
    () => evaluate<boolean>(`document.querySelector('h1')?.textContent === 'Threads'`),
    'return to Thread list',
  );
  await route(threadHash);
  await wait(
    () => evaluate<boolean>(`document.querySelector('.thread-heading .status')?.textContent === '已关闭'`),
    'closed Thread with edited Post',
  );
  assert.equal(await evaluate<boolean>(`Boolean(document.querySelector('.post-revision-list'))`), false);
  await click(summary);
  assert.deepEqual(await readVersions(), expected);
  record('read-edited-post-versions-in-open-and-closed-thread', { threadId: thread.id, postId: original.id });
}
