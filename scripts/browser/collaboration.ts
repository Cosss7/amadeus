import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentView,
  MentionInput,
  PostView,
  ProjectView,
  ThreadDetail,
  ThreadSummary,
  ThreadView,
} from '../../packages/contract/src/index.ts';
import { git, initializeRepository, type BrowserContext } from './harness.ts';
import { mentionButton, removeMention, selectMention } from './mentions.ts';

export async function routerMentionRegression(browser: BrowserContext): Promise<void> {
  const { project, routerAgent, request, evaluate, fill, select, submit, route, heading, wait, record } = browser;
  const title = '浏览器回归：Christina';
  await route('#threads/new');
  await wait(() => evaluate<boolean>(`Boolean(document.querySelector('#thread-title'))`), 'new Thread form');
  await fill('#thread-title', title);
  await select('#thread-project', project.id);
  await fill('#thread-body', '请帮我协调这一项工作。');
  await selectMention(browser, wait, 'router_agent', routerAgent.id);
  assert.equal(
    await evaluate<string>(`document.querySelector('.selected-mention span').textContent.trim()`),
    '@Christina',
  );
  await submit();
  await wait(async () => (await heading()) === title, 'Thread created with a Christina mention');
  const thread = (await request<ThreadSummary[]>('/api/threads')).find((entry) => entry.title === title);
  assert.ok(thread, 'Expected Christina thread in /api/threads');
  const threadPath = '/api/threads/' + thread.id;
  const read = () => request<ThreadDetail>(threadPath);
  const first = await wait(async () => {
    const detail = await read();
    return detail.posts[0]?.work?.state === 'completed' ? detail : undefined;
  }, 'Christina replies to the first Post');
  assert.equal(first.posts[0]?.mention?.kind, 'router_agent');
  assert.equal(first.posts[0]?.mention?.id, routerAgent.id);
  assert.equal(first.posts[0]?.work?.routerAgentId, routerAgent.id);
  assert.deepEqual(first.threadAgents, []);

  await fill('#post-body', '请补充下一步安排。');
  await selectMention(browser, wait, 'router_agent', routerAgent.id);
  await submit('.post-composer');
  const reply = await wait(async () => {
    const detail = await read();
    return detail.posts[2]?.work?.state === 'completed' ? detail : undefined;
  }, 'Christina replies to the follow-up Post');
  assert.equal(reply.posts[2]?.work?.sessionId, first.posts[0]?.work?.sessionId);
  assert.equal(reply.posts[3]?.author.id, routerAgent.id);
  assert.equal(reply.posts[3]?.author.name, 'Christina');
  assert.deepEqual(reply.threadAgents, []);
  record('mention-christina-on-first-post-and-reply', { threadId: thread.id });
}

export async function collaborationRegression(browser: BrowserContext): Promise<void> {
  const {
    base,
    directory,
    project,
    agents,
    restart,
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
    afterStop,
  } = browser;

  const read = (thread: Pick<ThreadView, 'id'>) => request<ThreadDetail>('/api/threads/' + thread.id);
  const target = (agentKey: 'helper' | 'failer' | 'waiting'): MentionInput => ({
    kind: 'registered_agent',
    id: agents[agentKey].id,
  });
  const post = (thread: Pick<ThreadView, 'id'>, body: string, mention?: MentionInput) =>
    request<PostView>('/api/threads/' + thread.id + '/posts', { clientId: randomUUID(), body, mention });
  const article = (item: Pick<PostView, 'id'>) => '#post-' + item.id;
  const articleContains = (item: Pick<PostView, 'id'>, text: string) =>
    evaluate<boolean>(
      `Boolean(document.querySelector(${JSON.stringify(article(item))})?.innerText.includes(${JSON.stringify(text)}))`,
    );
  const open = async (thread: Pick<ThreadView, 'id' | 'title'>) => {
    await route('#threads/' + thread.id);
    await wait(
      async () =>
        (await heading()) === thread.title &&
        (await evaluate<boolean>(`Boolean(document.querySelector('#post-body'))`)),
      'Thread ' + thread.title,
    );
  };
  const rendered = (detail: ThreadDetail) =>
    wait(
      () => evaluate<boolean>(`document.querySelectorAll('.post').length === ${detail.posts.length}`),
      'all formal Posts rendered',
    );
  const done = (detail: ThreadDetail) => detail.posts.every((item) => !item.work || item.work.state === 'completed');
  const choose = async ({ kind, id }: MentionInput, text: string) => {
    await fill('#post-body', text);
    await selectMention(browser, wait, kind, id);
    await submit('.post-composer');
  };
  const chooseAndFinish = async (thread: Pick<ThreadView, 'id'>, mentionTarget: MentionInput, text: string) => {
    const before = await read(thread);
    await choose(mentionTarget, text);
    const detail = await wait(async () => {
      const current = await read(thread);
      return current.posts.length === before.posts.length + 2 && done(current) ? current : undefined;
    }, 'invited or resumed Work completed');
    await rendered(detail);
    await wait(
      () => evaluate<boolean>(`document.querySelectorAll('.post-work').length === 0`),
      'completed Work statuses removed',
    );
    return detail;
  };

  await command('Page.navigate', { url: base + '/#threads/new' });
  await wait(
    () =>
      evaluate<boolean>(
        `Array.from(document.querySelectorAll('#thread-project option')).some(option => option.value === ${JSON.stringify(project.id)})`,
      ),
    'new Thread project',
  );

  const title = '浏览器回归：邀请和会话接续';
  await fill('#thread-title', title);
  await select('#thread-project', project.id);
  const markdown =
    '联系 dev@example.com，保留普通项目背景。\n\n- 一起阅读 Thread\n- 继续原会话\n\n```js\nconst mention = "@waiting";\n```\n\n';
  await fill('#thread-body', markdown);
  await command('Input.insertText', { text: '@' });
  await wait(
    () => evaluate<boolean>(`Boolean(document.querySelector('.mention-options'))`),
    'typing @ opens candidates',
  );
  assert.deepEqual(
    await evaluate<string[]>(
      `[...document.querySelectorAll('.mention-options [role="group"]')].map(group => group.ariaLabel)`,
    ),
    ['邀请注册 Agent'],
  );
  await selectMention(browser, wait, 'registered_agent', agents.helper.id, true);
  const initialBody = await value('#thread-body');
  assert.equal(initialBody, markdown);
  assert.match(await evaluate<string>(`document.querySelector('.selected-mention').textContent`), /@helper/);
  await submit();
  await wait(
    async () =>
      (await heading()) === title && (await evaluate<boolean>(`Boolean(document.querySelector('#post-body'))`)),
    'UI-created Thread',
  );

  const thread = (await request<ThreadSummary[]>('/api/threads')).find((entry) => entry.title === title);
  assert.ok(thread, 'Expected collaboration thread in /api/threads');
  let detail = await wait(async () => {
    const current = await read(thread);
    return current.posts.length === 2 && done(current) ? current : undefined;
  }, 'first invited thread agent replies');
  await rendered(detail);
  assert.equal(detail.posts[0]?.body, initialBody);
  assert.equal(detail.posts[0]?.mention?.id, agents.helper.id);
  assert.equal(await evaluate<string>(`document.querySelector('.post-mention').textContent`), '@helper');
  assert.equal(detail.posts[0]?.author.kind, 'user');
  assert.equal(detail.posts[0]?.author.id, 'local-user');
  assert.equal(
    await evaluate<string>(`document.querySelector('.post-heading strong').textContent`),
    detail.posts[0]?.author.name,
  );
  assert.ok(await evaluate<boolean>(`Boolean(document.querySelector('.post-heading time').dateTime)`));
  const firstPostSelector = article(detail.posts[0]!);
  assert.equal(
    await evaluate<number>(
      `document.querySelectorAll(${JSON.stringify(firstPostSelector + ' .post-body ul li')}).length`,
    ),
    2,
  );
  assert.ok(
    await evaluate<boolean>(
      `document.querySelector(${JSON.stringify(firstPostSelector + ' .post-body pre code')}).textContent.includes('@waiting')`,
    ),
  );

  const original = detail.threadAgents[0];
  assert.ok(original, 'Expected first ThreadAgent');
  const originalWorkId = detail.posts[0]?.work?.id;
  assert.ok(originalWorkId, 'Expected first post work id');
  assert.equal(detail.posts[1]?.author.name, original.name);

  const sameName = await request<AgentView>('/api/agents', { name: original.name, driverId: 'fake' });
  detail = await chooseAndFinish(thread, { kind: 'registered_agent', id: sameName.id }, '请选择同名注册以创建新会话。');
  const invited = detail.threadAgents.find((threadAgent) => threadAgent.id !== original.id);
  assert.ok(invited, 'Expected second independent ThreadAgent');
  assert.notEqual(invited.sessionId, original.sessionId);
  assert.notEqual(invited.name, original.name);
  const invitedWorkId = detail.posts.at(-2)?.work?.id;
  assert.ok(invitedWorkId, 'Expected invited work id');
  assert.equal(invited.registeredAgentId, sameName.id);

  await evaluate(`document.querySelector(${JSON.stringify(mentionButton)}).click()`);
  assert.deepEqual(
    await evaluate<string[]>(
      `[...document.querySelectorAll('.mention-options [role="group"]')].map(group => group.ariaLabel)`,
    ),
    ['本 Thread 的 Agent', '邀请注册 Agent'],
  );
  assert.equal(
    await evaluate<number>(
      `[...document.querySelectorAll('.mention-options button')].filter(button => button.textContent.trim().split(' ')[0] === ${JSON.stringify('@' + original.name)}).length`,
    ),
    2,
  );
  await evaluate(`document.querySelector(${JSON.stringify(mentionButton)}).click()`);

  detail = await chooseAndFinish(thread, { kind: 'thread_agent', id: original.id }, '继续最初绑定的工作会话。');
  const resumed = detail.posts.at(-2);
  assert.ok(resumed?.work, 'Expected resumed work');
  const resumedWorkId = resumed.work.id;
  assert.equal(resumed.work.sessionId, original.sessionId);
  assert.equal(detail.posts.at(-1)?.author.name, original.name);
  assert.ok(detail.posts.at(-1)?.body.includes('turn 2'), 'Expected resumed fake session turn 2');
  assert.equal(detail.threadAgents.length, 2);

  const comparison = (
    await request<ThreadDetail>('/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: '浏览器回归：另一条 Thread',
      body: '保留另一条 Thread 的交流背景。',
    })
  ).thread;

  const ordinary = '@helper 普通交流仍可包含 dev@example.com 和 `@helper`。\n\n```text\n' + 'x'.repeat(180) + '\n```';
  const previousCount = detail.posts.length;
  await fill('#post-body', ordinary);
  await selectMention(browser, wait, 'registered_agent', agents.helper.id);
  await evaluate(`document.querySelector(${JSON.stringify(removeMention)}).click()`);
  assert.equal(await value('#post-body'), ordinary);
  await submit('.post-composer');
  detail = await wait(async () => {
    const current = await read(thread);
    return current.posts.length === previousCount + 1 ? current : undefined;
  }, 'ordinary Post without a Work');
  assert.equal(detail.posts.at(-1)?.work, undefined);
  assert.equal(detail.threadAgents.length, 2);
  await rendered(detail);
  await layout('collaboration-posts');

  await route('#threads');
  const summary = (await request<ThreadSummary[]>('/api/threads'))[0];
  assert.ok(summary, 'Expected latest thread summary');
  assert.equal(summary.id, thread.id);
  assert.equal(summary.lastPost.id, detail.posts.at(-1)?.id);
  await wait(
    () =>
      evaluate<boolean>(
        `document.querySelector('.thread-link')?.getAttribute('href') === ${JSON.stringify('#threads/' + thread.id)} && document.querySelector('.thread-excerpt')?.textContent === ${JSON.stringify(summary.lastPost.excerpt)}`,
      ),
    'list uses the latest formal Post summary and order',
  );
  await layout('collaboration-list');
  record('create-invite-resume-and-formal-post-list', {
    threadId: thread.id,
    threadAgents: 2,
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
  await wait(() => evaluate<boolean>(`Boolean(document.querySelector('#thread-title'))`), 'new Thread validation form');
  const beforeInvalid = await request<ThreadSummary[]>('/api/threads');
  const rejectedTitle = '非法邀请不能留下空 Thread';
  await fill('#thread-title', rejectedTitle);
  await select('#thread-project', project.id);

  // Intercept Effect FetchHttpClient (passes URL objects & Uint8Array bodies) to simulate stale mention target.
  const redirectMention = (endpoint: string) =>
    evaluate<void>(`(() => {
      window.__restoreRedirectMention?.();
      const fetchOriginal = window.fetch.bind(window);
      window.__restoreRedirectMention = () => {
        window.fetch = fetchOriginal;
        delete window.__restoreRedirectMention;
      };
      window.fetch = (input, init = {}) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init.method ?? (input instanceof Request ? input.method : 'GET');
        if (new URL(rawUrl, location.origin).pathname === ${JSON.stringify(endpoint)} && method === 'POST') {
          const bodyText = typeof init.body === 'string'
            ? init.body
            : init.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : init.body instanceof ArrayBuffer
                ? new TextDecoder().decode(new Uint8Array(init.body))
                : String(init.body ?? '');
          const data = JSON.parse(bodyText);
          data.mention = { kind: 'registered_agent', id: 'missing-registration' };
          const encoded = new TextEncoder().encode(JSON.stringify(data));
          return fetchOriginal(input, { ...init, body: encoded });
        }
        return fetchOriginal(input, init);
      };
    })()`);
  const restoreRedirectMention = () => evaluate<void>(`window.__restoreRedirectMention?.()`);

  const draft = '目标不再可用时保留草稿。';
  await fill('#thread-body', draft);
  await selectMention(browser, wait, 'registered_agent', agents.helper.id);
  await redirectMention('/api/threads');
  try {
    await submit();
    await wait(
      () => evaluate<boolean>(`Boolean(document.querySelector('main [role="alert"]'))`),
      'invalid initial mention rejected',
    );
  } finally {
    await restoreRedirectMention();
  }
  assert.equal(await value('#thread-title'), rejectedTitle);
  assert.equal(await value('#thread-project'), project.id);
  assert.equal(await value('#thread-body'), draft);
  assert.match(await evaluate<string>(`document.querySelector('.selected-mention').textContent`), /@helper/);
  assert.deepEqual(
    (await request<ThreadSummary[]>('/api/threads')).map((item) => item.id),
    beforeInvalid.map((item) => item.id),
  );
  await layout('invalid-create');

  await open(comparison);
  assert.equal(await value('#post-body'), draftB);
  const beforeReply = await read(comparison);
  const replyDraft = '保留这份提交失败的正文。';
  await fill('#post-body', replyDraft);
  await selectMention(browser, wait, 'registered_agent', agents.helper.id);
  await redirectMention('/api/threads/' + comparison.id + '/posts');
  try {
    await submit('.post-composer');
    await wait(
      () => evaluate<boolean>(`Boolean(document.querySelector('.post-composer [role="alert"]'))`),
      'invalid reply mention rejected',
    );
  } finally {
    await restoreRedirectMention();
  }
  assert.equal(await value('#post-body'), replyDraft);
  assert.match(await evaluate<string>(`document.querySelector('.selected-mention').textContent`), /@helper/);
  const afterReply = await read(comparison);
  assert.deepEqual(afterReply.posts, beforeReply.posts);
  assert.deepEqual(afterReply.threadAgents, beforeReply.threadAgents);
  await open(thread);
  assert.equal(await value('#post-body'), draftA);
  await open(comparison);
  assert.equal(await value('#post-body'), replyDraft);
  record('invalid-mention-retains-target-and-thread-draft', {
    noOrphanThread: true,
    rejectedInputPreserved: true,
    draftsScopedToThread: true,
  });

  const awaitingRepository = path.join(directory, 'waiting-repository');
  mkdirSync(awaitingRepository);
  git(awaitingRepository, 'init', '-q', '--template=');
  const awaitingProject = await request<ProjectView>('/api/projects', {
    name: '浏览器等待原因回归',
    path: awaitingRepository,
  });
  const waitingDetail = await request<ThreadDetail>('/api/threads', {
    clientId: randomUUID(),
    projectId: awaitingProject.id,
    title: '浏览器回归：等待、取消和停止',
    body: '保持当前工作，直到明确停止。',
    mention: target('waiting'),
  });
  const waitingThread = waitingDetail.thread;
  const current = waitingDetail.posts[0];
  assert.ok(current, 'Expected initial post on waitingThread');
  await open(waitingThread);
  await wait(() => articleContains(current, '等待工作区准备'), 'an unprepared workspace explains queued Work');
  await wait(
    async () => (await read(waitingThread)).workspace?.state === 'failed',
    'empty Git repository cannot provide a Thread base revision',
  );
  const workDraft = '等待、取消和停止期间仍保留这份新草稿。';
  await fill('#post-body', workDraft);
  initializeRepository(awaitingRepository);
  await wait(
    () => evaluate<boolean>(`Boolean(document.querySelector('.workspace-feedback button'))`),
    'failed workspace displays a retry action',
  );
  await evaluate(`document.querySelector('.workspace-feedback button').click()`);
  await wait(async () => {
    const currentDetail = await read(waitingThread);
    return currentDetail.workspace?.state === 'ready' && currentDetail.posts[0]?.work?.state === 'running';
  }, 'retried workspace begins current Work');

  const cancelled = await post(waitingThread, '仅取消这一项排队工作。', target('helper'));
  const kept = await post(waitingThread, '保留这一项，等待原工作确认停止。', target('helper'));
  await wait(() => articleContains(kept, '等待前一项工作结束'), 'later Work explains prior unfinished Work');
  assert.ok(await articleContains(current, '正在处理'));
  const lastBeforeCancel = (await request<ThreadSummary[]>('/api/threads')).find(
    (item) => item.id === waitingThread.id,
  )?.lastPost;

  await evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(article(cancelled) + ' button')})).find(button => button.textContent === '取消').click()`,
  );
  await wait(() => articleContains(cancelled, '已取消'), 'one queued Work canceled');
  assert.equal((await read(waitingThread)).posts.find((item) => item.id === kept.id)?.work?.state, 'queued');
  assert.deepEqual(
    (await request<ThreadSummary[]>('/api/threads')).find((item) => item.id === waitingThread.id)?.lastPost,
    lastBeforeCancel,
    'cancel state must not replace the latest formal Post',
  );
  await layout('queued-work-and-single-cancel');

  await evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(article(current) + ' button')})).find(button => button.textContent === '停止').click()`,
  );
  let settled = await wait(async () => {
    const currentDetail = await read(waitingThread);
    return currentDetail.posts[0]?.work?.state === 'cancelled' &&
      currentDetail.posts.find((item) => item.id === kept.id)?.work?.state === 'completed'
      ? currentDetail
      : undefined;
  }, 'stopped current Work releases the retained queued Work');
  await wait(() => articleContains(current, '已停止'), 'confirmed stop stays on original Post');
  await wait(
    () =>
      evaluate<boolean>(
        `document.querySelector(${JSON.stringify(article(kept))})?.querySelectorAll('.post-work').length === 0`,
      ),
    'successful Work temporary feedback removed',
  );
  assert.equal(settled.posts.find((item) => item.id === cancelled.id)?.work?.state, 'cancelled');
  assert.equal(
    settled.posts.filter((item) => item.author.id === current.work?.threadAgentId).length,
    0,
    'stop does not fabricate a final reply',
  );

  const failed = await post(waitingThread, '明确失败后保留原因。', target('failer'));
  settled = await wait(async () => {
    const currentDetail = await read(waitingThread);
    const work = currentDetail.posts.find((item) => item.id === failed.id)?.work;
    return work?.state === 'failed' && !work.canStop ? currentDetail : undefined;
  }, 'failed Work and cleanup settled');
  const failedWork = settled.posts.find((item) => item.id === failed.id)?.work;
  assert.equal(failedWork?.diagnostic?.phase, 'execute');
  assert.ok(failedWork?.diagnostic?.message);
  await wait(
    () => articleContains(failed, `工作失败：${failedWork.diagnostic!.message}`),
    'failed Work shows the execution diagnosis',
  );
  assert.equal(settled.posts.filter((item) => item.author.id === failed.work?.threadAgentId).length, 0);
  assert.equal(await value('#post-body'), workDraft);
  await layout('stopped-completed-and-failed');
  record('waiting-reasons-success-failure-cancel-and-stop', {
    workspaceWait: true,
    priorWorkWait: true,
    singleCancel: true,
    confirmedStop: true,
    failedReasonRetained: true,
    draftPreserved: true,
  });

  const beforeRestart = await read(thread);
  const { workspace } = beforeRestart;
  assert.ok(workspace, 'Expected persisted workspace on thread');
  await restart();
  const persistedThreadHash = '#threads/' + thread.id;
  await command('Page.navigate', { url: base + '/' + persistedThreadHash });
  await wait(
    async () => (await evaluate<string>('location.hash')) === persistedThreadHash,
    'persisted Thread URL before reload',
  );
  const beforeReload = await evaluate<number>('performance.timeOrigin');
  await command('Page.reload');
  await wait(
    async () =>
      (await evaluate<number>('performance.timeOrigin')) !== beforeReload && (await heading()) === thread.title,
    'persisted Thread opens directly after restart',
  );
  await rendered(beforeRestart);
  assert.deepEqual(await read(thread), beforeRestart);

  await choose({ kind: 'thread_agent', id: original.id }, '继续重启前的工作。');
  const afterRestart = await wait(async () => {
    const currentDetail = await read(thread);
    return currentDetail.posts.length === beforeRestart.posts.length + 1 &&
      currentDetail.posts.at(-1)?.work?.state === 'failed'
      ? currentDetail
      : undefined;
  }, 'restarting an in-memory driver reports that its original session cannot be resumed');
  const attempt = afterRestart.posts.at(-1)?.work;
  assert.ok(attempt, 'Expected failed restart attempt work');
  assert.equal(attempt.sessionId, original.sessionId);
  assert.deepEqual(afterRestart.threadAgents, beforeRestart.threadAgents);
  assert.deepEqual(afterRestart.workspace, workspace);
  const restartAttemptPost = afterRestart.posts.at(-1);
  assert.ok(restartAttemptPost);
  await wait(() => articleContains(restartAttemptPost, '工作失败'), 'unavailable session is visible');

  // A fresh invitation can use the persisted worktree after the app restarts.
  await choose(target('helper'), '在保留的工作区中开始新会话。');
  await wait(async () => {
    const currentDetail = await read(thread);
    return (
      currentDetail.posts.length === afterRestart.posts.length + 2 &&
      currentDetail.posts.at(-2)?.work?.state === 'completed'
    );
  }, 'new Agent work finishes after restart');
  assert.deepEqual((await read(thread)).workspace, workspace);
  record('local-thread-and-workspace-persist-after-restart', { originalSessionIdentityRetained: true });

  afterStop((readRuns) => {
    const threadRuns = readRuns(thread.id);
    const originalRun = threadRuns.find((run) => run.work_id === originalWorkId);
    const invitedRun = threadRuns.find((run) => run.work_id === invitedWorkId);
    const resumedRun = threadRuns.find((run) => run.work_id === resumedWorkId);
    const restartRun = threadRuns.find((run) => run.work_id === attempt.id);

    assert.ok(originalRun?.native_session_id, 'original run must persist native_session_id');
    assert.ok(invitedRun?.native_session_id, 'invited run must persist native_session_id');
    assert.notEqual(invitedRun.native_session_id, originalRun.native_session_id);
    assert.equal(resumedRun?.session_id, original.sessionId);
    assert.equal(resumedRun?.native_session_id, originalRun.native_session_id);
    assert.equal(restartRun?.session_id, original.sessionId);
    assert.equal(restartRun?.status, 'failed');
  });
}
