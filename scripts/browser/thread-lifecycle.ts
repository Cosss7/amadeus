import assert from 'node:assert/strict';
import type { ThreadDetail, ThreadSummary } from '../../packages/contract/src/index.ts';
import type { BrowserContext } from './harness.ts';

export async function threadLifecycleRegression(browser: BrowserContext): Promise<void> {
  const { project, request, evaluate, fill, select, submit, route, heading, wait, value, record } = browser;
  const title = '浏览器回归：Thread 生命周期';
  const renamed = '浏览器回归：已更新标题';
  const draft = '重开后继续这条讨论。';
  const clickAction = (name: string) =>
    evaluate<void>(
      `[...document.querySelectorAll('.thread-actions button')].find(button => button.textContent === ${JSON.stringify(name)}).click()`,
    );
  const detailTags = () =>
    evaluate<string[]>(`[...document.querySelectorAll('.thread-heading .thread-tag')].map(tag => tag.textContent)`);

  await route('#threads/new');
  await wait(() => evaluate<boolean>(`Boolean(document.querySelector('#thread-tags'))`), 'new Thread tags');
  await fill('#thread-title', title);
  await select('#thread-project', project.id);
  await fill('#thread-tags', '需求\n待验收');
  await fill('#thread-body', '原有讨论记录。');
  await submit('.thread-create');
  await wait(async () => (await heading()) === title, 'created Thread with tags');
  assert.deepEqual(await detailTags(), ['需求', '待验收']);

  const thread = (await request<ThreadSummary[]>('/api/threads')).find((entry) => entry.title === title);
  assert.ok(thread, 'Expected created thread in /api/threads');
  const threadPath = '/api/threads/' + thread.id;
  const threadHash = '#threads/' + thread.id;
  await clickAction('编辑 Thread');
  await fill('#edit-thread-title', renamed);
  await fill('#edit-thread-tags', '已验收');
  await submit('.thread-edit');
  await wait(async () => (await heading()) === renamed, 'saved Thread title');
  assert.deepEqual(await detailTags(), ['已验收']);

  await fill('#post-body', draft);
  await clickAction('关闭 Thread');
  await wait(
    () => evaluate<boolean>(`document.querySelector('.thread-heading .status')?.textContent === '已关闭'`),
    'closed Thread status',
  );
  assert.equal(await evaluate<boolean>(`Boolean(document.querySelector('.post-composer'))`), false);
  assert.match(await evaluate<string>(`document.querySelector('.post-list').innerText`), /原有讨论记录/);
  const rejected = await evaluate<{
    readonly status: number;
    readonly result: { readonly code?: string };
  }>(`(async () => {
    const response = await fetch(${JSON.stringify(threadPath + '/posts')}, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: crypto.randomUUID(), body: '关闭后尝试发帖。' }),
    });
    return { status: response.status, result: await response.json() };
  })()`);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.result.code, 'conflict');
  assert.equal((await request<ThreadDetail>(threadPath)).posts.length, 1);

  const card = `.thread-link[href="${threadHash}"]`;
  await route('#threads');
  const listing = await wait(
    () => evaluate<string | undefined>(`document.querySelector(${JSON.stringify(card)})?.innerText`),
    'closed Thread remains in the list',
  );
  assert.ok(listing.includes(renamed) && listing.includes('已验收') && listing.includes('已关闭'));

  await route(threadHash);
  await wait(async () => (await heading()) === renamed, 'closed Thread detail');
  await clickAction('重新打开 Thread');
  await wait(
    () => evaluate<boolean>(`Boolean(document.querySelector('#post-body'))`),
    'reply restored after reopening',
  );
  assert.equal(await value('#post-body'), draft);
  await submit('.post-composer');
  const reopened = await wait(async () => {
    const detail = await request<ThreadDetail>(threadPath);
    return detail.posts.length === 2 ? detail : undefined;
  }, 'new Post in reopened Thread');
  assert.equal(reopened.thread.closedAt, undefined);
  assert.equal(reopened.posts[1]?.body, draft);
  record('edit-close-and-reopen-thread', { threadId: thread.id });
}
