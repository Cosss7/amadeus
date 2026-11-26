import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export async function postRevisionsRegression(browser) {
  const { database, project, routerAgent, request, evaluate, route, wait, click, record } = browser;
  const originalBody = '原始协作记录。';
  const editedBody = 'Christina 更正后的协作记录。';
  const {
    thread,
    posts: [original],
  } = await request('/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '浏览器回归：Post 版本',
    body: originalBody,
  });
  const threadPath = '/api/threads/' + thread.id;
  await request(threadPath + '/posts', { clientId: randomUUID(), body: '普通回复。' });

  const editedAt = new Date().toISOString();
  const editor = { kind: 'agent', id: routerAgent.id, name: routerAgent.name };
  // The service tests exercise the Router tool. Seed its resulting revision for the browser contract.
  const store = new DatabaseSync(database);
  try {
    store.exec('pragma busy_timeout=3000');
    store
      .prepare('insert into post_revision(post_id,content,created_at,editor) values(?,?,?,?)')
      .run(original.id, editedBody, editedAt, JSON.stringify(editor));
  } finally {
    store.close();
  }

  const threadHash = '#threads/' + thread.id;
  const summary = '#post-' + original.id + ' .post-revisions summary';
  const readVersions = () =>
    wait(async () => {
      const versions = await evaluate(`[...document.querySelectorAll('.post-revision-list > li')].map(item => ({
        author: item.querySelector('.post-revision-heading span').textContent,
        createdAt: item.querySelector('time').dateTime,
        body: item.querySelector('.post-body').textContent.trim(),
      }))`);
      return versions.length === 2 ? versions : undefined;
    }, 'original and latest Post versions');
  const expected = [
    { author: original.author.name, createdAt: original.createdAt, body: originalBody },
    { author: routerAgent.name, createdAt: editedAt, body: editedBody },
  ];

  await route(threadHash);
  await wait(
    () => evaluate(`document.querySelector(${JSON.stringify(summary)})?.textContent === '由 Christina 编辑'`),
    'edited Post marker',
  );
  assert.equal(await evaluate(`document.querySelector('.post > .post-body').textContent.trim()`), editedBody);
  assert.equal(await evaluate(`document.querySelectorAll('.post-revisions').length`), 1);
  await click(summary);
  assert.deepEqual(await readVersions(), expected);

  await request(threadPath + '/close', {});
  await route('#threads');
  await wait(() => evaluate(`document.querySelector('h1')?.textContent === 'Threads'`), 'return to Thread list');
  await route(threadHash);
  await wait(
    () => evaluate(`document.querySelector('.thread-heading .status')?.textContent === '已关闭'`),
    'closed Thread with edited Post',
  );
  assert.equal(await evaluate(`Boolean(document.querySelector('.post-revision-list'))`), false);
  await click(summary);
  assert.deepEqual(await readVersions(), expected);
  record('read-edited-post-versions-in-open-and-closed-thread', { threadId: thread.id, postId: original.id });
}
