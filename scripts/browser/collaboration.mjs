import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { git, initializeRepository } from '../../tests/integration/git.ts';

export async function collaborationRegression(browser) {
  const {
    base,
    directory,
    project,
    agents,
    node,
    request,
    command,
    evaluate,
    fill,
    select,
    value,
    submit,
    route,
    heading,
    wait,
    layout,
    record,
    runs,
  } = browser;
  const read = (thread) => request('/api/threads/' + thread.id);
  const post = (thread, body) => request('/api/threads/' + thread.id + '/posts', { clientId: randomUUID(), body });
  const article = (item) => '#post-' + item.id;
  const articleContains = (item, text) =>
    evaluate(
      `Boolean(document.querySelector(${JSON.stringify(article(item))})?.innerText.includes(${JSON.stringify(text)}))`,
    );
  const open = async (thread) => {
    await route('#threads/' + thread.id);
    await wait(
      async () =>
        (await heading()) === thread.title && (await evaluate(`Boolean(document.querySelector('#post-body'))`)),
      'Thread ' + thread.title,
    );
  };
  const rendered = (detail) =>
    wait(
      () => evaluate(`document.querySelectorAll('.post').length === ${detail.posts.length}`),
      'all formal Posts rendered',
    );
  const done = (detail) => detail.posts.every((item) => !item.work || item.work.state === 'completed');
  const choose = async (target, text) => {
    await fill('#post-body', '');
    await select('.mention-picker', target);
    await fill('#post-body', (await value('#post-body')) + text);
    await submit('.post-composer');
  };
  const chooseAndFinish = async (thread, target, text) => {
    const before = await read(thread);
    await choose(target, text);
    const detail = await wait(async () => {
      const current = await read(thread);
      return current.posts.length === before.posts.length + 2 && done(current) ? current : undefined;
    }, 'invited or resumed Work completed');
    await rendered(detail);
    await wait(
      () => evaluate(`document.querySelectorAll('.post-work').length === 0`),
      'completed Work statuses removed',
    );
    return detail;
  };

  await command('Page.navigate', { url: base + '/#threads/new' });
  await wait(
    () =>
      evaluate(
        `Array.from(document.querySelectorAll('#thread-project option')).some(option => option.value === ${JSON.stringify(project.id)})`,
      ),
    'new Thread project',
  );
  const title = '浏览器回归：邀请和会话接续';
  await fill('#thread-title', title);
  await select('#thread-project', project.id);
  await wait(
    () =>
      evaluate(
        `Array.from(document.querySelectorAll('.mention-picker option')).some(option => option.value === ${JSON.stringify('agent:' + agents.helper.id)})`,
      ),
    'registered Agent for the selected project',
  );
  const markdown =
    '联系 dev@example.com，保留普通项目背景。\n\n- 一起阅读 Thread\n- 继续原会话\n\n```js\nconst mention = "@waiting";\n```\n\n';
  await fill('#thread-body', markdown);
  await select('.mention-picker', 'agent:' + agents.helper.id);
  const initialBody = await value('#thread-body');
  assert.ok(initialBody.includes('@helper'));
  assert.deepEqual(
    await evaluate(`Array.from(document.querySelectorAll('.mention-picker optgroup')).map(group => group.label)`),
    ['邀请注册 Agent'],
  );
  await submit();
  await wait(
    async () => (await heading()) === title && (await evaluate(`Boolean(document.querySelector('#post-body'))`)),
    'UI-created Thread',
  );
  const thread = (await request('/api/threads')).find((entry) => entry.title === title);
  assert.ok(thread);
  let detail = await wait(async () => {
    const current = await read(thread);
    return current.posts.length === 2 && done(current) ? current : undefined;
  }, 'first invited participant replies');
  await rendered(detail);
  assert.equal(detail.posts[0].body, initialBody);
  assert.equal(await evaluate(`document.querySelector('.post-heading strong').textContent`), browser.user.displayName);
  assert.ok(await evaluate(`Boolean(document.querySelector('.post-heading time').dateTime)`));
  assert.equal(await evaluate(`document.querySelectorAll('.post-body ul li').length`), 2);
  assert.ok(await evaluate(`document.querySelector('.post-body pre code').textContent.includes('@waiting')`));
  const original = detail.participants[0];
  const originalRun = runs(thread.id).find((run) => run.workId === detail.posts[0].work.id);
  assert.equal(detail.posts[1].author.name, original.name);
  detail = await chooseAndFinish(thread, 'agent:' + agents.helper.id, '请作为新的参与者工作。');
  const invited = detail.participants.find((participant) => participant.id !== original.id);
  assert.ok(invited);
  assert.notEqual(invited.sessionId, original.sessionId);
  assert.notEqual(invited.name, original.name);
  const invitedRun = runs(thread.id).find((run) => run.workId === detail.posts.at(-2).work.id);
  assert.notEqual(invitedRun.result.handle.nativeId, originalRun.result.handle.nativeId);
  assert.deepEqual(
    await evaluate(`Array.from(document.querySelectorAll('.mention-picker optgroup')).map(group => group.label)`),
    ['继续已有参与者', '邀请注册 Agent'],
  );
  detail = await chooseAndFinish(thread, 'participant:' + original.id, '继续最初绑定的工作会话。');
  const resumed = detail.posts.at(-2);
  const resumedRun = runs(thread.id).find((run) => run.workId === resumed.work.id);
  assert.equal(resumed.work.sessionId, original.sessionId);
  assert.equal(resumedRun.result.handle.nativeId, originalRun.result.handle.nativeId);
  assert.equal(detail.posts.at(-1).author.name, original.name);
  assert.equal(detail.participants.length, 2);
  const comparison = (
    await request('/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: '浏览器回归：另一条 Thread',
      body: '保留另一条 Thread 的交流背景。',
    })
  ).thread;
  const ordinary = '普通交流仍可包含 dev@example.com 和 `@helper`。\n\n```text\n' + 'x'.repeat(180) + '\n```';
  const previousCount = detail.posts.length;
  await fill('#post-body', ordinary);
  await submit('.post-composer');
  detail = await wait(async () => {
    const current = await read(thread);
    return current.posts.length === previousCount + 1 ? current : undefined;
  }, 'ordinary Post without a Work');
  assert.equal(detail.posts.at(-1).work, undefined);
  assert.equal(detail.participants.length, 2);
  await rendered(detail);
  await layout('collaboration-posts');
  await route('#threads');
  const summary = (await request('/api/threads'))[0];
  assert.equal(summary.id, thread.id);
  assert.equal(summary.lastPost.id, detail.posts.at(-1).id);
  await wait(
    () =>
      evaluate(
        `document.querySelector('.thread-link')?.getAttribute('href') === ${JSON.stringify('#threads/' + thread.id)} && document.querySelector('.thread-excerpt')?.textContent === ${JSON.stringify(summary.lastPost.excerpt)}`,
      ),
    'list uses the latest formal Post summary and order',
  );
  await layout('collaboration-list');
  record('create-invite-resume-and-formal-post-list', {
    threadId: thread.id,
    participants: 2,
    sameNativeOnResume: true,
    independentNativeOnInvite: true,
  });

  await open(thread);
  const draftA = '第一条 Thread 中尚未提交的独立草稿。';
  const draftB = '另一条 Thread 中尚未提交的独立草稿。';
  await fill('#post-body', draftA);
  await open(comparison);
  await fill('#post-body', draftB);
  await open(thread);
  assert.equal(await value('#post-body'), draftA);
  await route('#threads/new');
  await wait(() => evaluate(`Boolean(document.querySelector('#thread-title'))`), 'new Thread validation form');
  const beforeInvalid = await request('/api/threads');
  const rejectedTitle = '非法邀请不能留下空 Thread';
  await fill('#thread-title', rejectedTitle);
  await select('#thread-project', project.id);
  for (const body of ['@missing 目标不存在。', '@helper @waiting 一条 Post 包含两个实际提及。']) {
    await fill('#thread-body', body);
    await submit();
    await wait(
      () => evaluate(`Boolean(document.querySelector('main [role="alert"]'))`),
      'invalid initial Post rejected',
    );
    assert.equal(await value('#thread-title'), rejectedTitle);
    assert.equal(await value('#thread-project'), project.id);
    assert.equal(await value('#thread-body'), body);
    assert.deepEqual(
      (await request('/api/threads')).map((item) => item.id),
      beforeInvalid.map((item) => item.id),
    );
  }
  await layout('invalid-create');
  await open(comparison);
  assert.equal(await value('#post-body'), draftB);
  const beforeReply = await read(comparison);
  const multiple = '@helper @waiting 拒绝这条回复并保留正文。';
  await fill('#post-body', multiple);
  await submit('.post-composer');
  await wait(
    () => evaluate(`Boolean(document.querySelector('.post-composer [role="alert"]'))`),
    'multiple reply mentions rejected',
  );
  assert.equal(await value('#post-body'), multiple);
  const afterReply = await read(comparison);
  assert.deepEqual(afterReply.posts, beforeReply.posts);
  assert.deepEqual(afterReply.participants, beforeReply.participants);
  await open(thread);
  assert.equal(await value('#post-body'), draftA);
  await open(comparison);
  assert.equal(await value('#post-body'), multiple);
  record('invalid-create-multiple-mentions-and-thread-drafts', {
    noOrphanThread: true,
    rejectedInputPreserved: true,
    draftsScopedToThread: true,
  });

  const awaitingRepository = path.join(directory, 'waiting-repository');
  mkdirSync(awaitingRepository);
  git(awaitingRepository, 'init', '-q', '--template=');
  const awaitingProject = await request('/api/projects', {
    name: '浏览器等待原因回归',
    location: { nodeId: node.id, path: awaitingRepository, useExistingRepository: true },
  });
  const waitingDetail = await request('/api/threads', {
    clientId: randomUUID(),
    projectId: awaitingProject.id,
    title: '浏览器回归：等待、取消和停止',
    body: '@waiting 保持当前工作，直到明确停止。',
  });
  const waitingThread = waitingDetail.thread;
  const current = waitingDetail.posts[0];
  await open(waitingThread);
  await wait(
    () => articleContains(current, '等待工作区准备'),
    'online node with an unprepared workspace explains queued Work',
  );
  await wait(
    async () => (await read(waitingThread)).workspaces[0]?.state === 'failed',
    'empty Git repository cannot provide a Thread base revision',
  );
  const workDraft = '等待、取消和停止期间仍保留这份新草稿。';
  await fill('#post-body', workDraft);
  initializeRepository(awaitingRepository);
  await wait(
    () => evaluate(`Boolean(document.querySelector('.workspace-feedback button'))`),
    'failed workspace displays a retry action',
  );
  await evaluate(`document.querySelector('.workspace-feedback button').click()`);
  await wait(async () => {
    const value = await read(waitingThread);
    return value.workspaces[0]?.state === 'ready' && value.posts[0].work.state === 'running';
  }, 'retried workspace begins current Work');
  const cancelled = await post(waitingThread, '@helper 仅取消这一项排队工作。');
  const kept = await post(waitingThread, '@helper 保留这一项，等待原工作确认停止。');
  await wait(() => articleContains(kept, '等待前一项工作结束'), 'later Work explains prior unfinished Work');
  assert.ok(await articleContains(current, '正在处理'));
  const lastBeforeCancel = (await request('/api/threads')).find((item) => item.id === waitingThread.id).lastPost;
  await evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(article(cancelled) + ' button')})).find(button => button.textContent === '取消').click()`,
  );
  await wait(() => articleContains(cancelled, '已取消'), 'one queued Work canceled');
  assert.equal((await read(waitingThread)).posts.find((item) => item.id === kept.id).work.state, 'queued');
  assert.deepEqual(
    (await request('/api/threads')).find((item) => item.id === waitingThread.id).lastPost,
    lastBeforeCancel,
    'cancel state must not replace the latest formal Post',
  );
  await layout('queued-work-and-single-cancel');
  await evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(article(current) + ' button')})).find(button => button.textContent === '停止').click()`,
  );
  let settled = await wait(async () => {
    const value = await read(waitingThread);
    return value.posts[0].work.state === 'cancelled' &&
      value.posts.find((item) => item.id === kept.id).work.state === 'completed'
      ? value
      : undefined;
  }, 'stopped current Work releases the retained queued Work');
  await wait(() => articleContains(current, '已停止'), 'confirmed stop stays on original Post');
  await wait(
    () =>
      evaluate(`document.querySelector(${JSON.stringify(article(kept))})?.querySelectorAll('.post-work').length === 0`),
    'successful Work temporary feedback removed',
  );
  assert.equal(settled.posts.find((item) => item.id === cancelled.id).work.state, 'cancelled');
  assert.equal(
    settled.posts.filter((item) => item.author.id === current.work.participantId).length,
    0,
    'stop does not fabricate a final reply',
  );
  const failed = await post(waitingThread, '@failer 明确失败后保留原因。');
  settled = await wait(async () => {
    const value = await read(waitingThread);
    const work = value.posts.find((item) => item.id === failed.id)?.work;
    return work?.state === 'failed' && !work.canStop ? value : undefined;
  }, 'failed Work and cleanup settled');
  const failedWork = settled.posts.find((item) => item.id === failed.id).work;
  await wait(() => articleContains(failed, '工作失败'), 'failed Work feedback retained');
  assert.ok(await articleContains(failed, failedWork.failure.message));
  assert.equal(settled.posts.filter((item) => item.author.id === failed.work.participantId).length, 0);
  assert.equal(await value('#post-body'), workDraft);
  await layout('stopped-completed-and-failed');
  await node.stop();
  const offline = await post(waitingThread, '@helper 已有 ready 工作区，等待节点重新连接。');
  assert.equal((await read(waitingThread)).workspaces[0]?.state, 'ready');
  await wait(() => articleContains(offline, '等待执行节点连接'), 'ready workspace still explains offline queued Work');
  await layout('ready-workspace-offline');
  await evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(article(offline) + ' button')})).find(button => button.textContent === '取消').click()`,
  );
  await wait(() => articleContains(offline, '已取消'), 'offline queued Work canceled');
  assert.equal(await value('#post-body'), workDraft);
  await node.start();
  record('waiting-reasons-success-failure-cancel-and-stop', {
    workspaceWait: true,
    priorWorkWait: true,
    offlineReadyWorkspaceWait: true,
    singleCancel: true,
    confirmedStop: true,
    failedReasonRetained: true,
    draftPreserved: true,
  });
}
