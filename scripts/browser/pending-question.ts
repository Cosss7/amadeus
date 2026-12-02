import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AgentView, MentionInput, ThreadDetail } from '../../packages/contract/src/index.ts';
import type { BrowserContext } from './harness.ts';

export async function pendingQuestionRegression(browser: BrowserContext): Promise<void> {
  const { click, evaluate, fill, layout, project, record, request, route, afterStop, submit, wait } = browser;
  const agent = await request<AgentView>('/api/agents', {
    name: 'asker',
    driverId: 'fake',
    model: 'test/handoff/你',
  });
  const create = (title: string, mention?: MentionInput) =>
    request<ThreadDetail>('/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title,
      body: '确认接下来的工作。',
      mention,
    });

  const first = await create('需要回答的 Thread', { kind: 'registered_agent', id: agent.id });
  const firstPath = '/api/threads/' + first.thread.id;
  const question = await wait(async () => {
    const detail = await request<ThreadDetail>(firstPath);
    return detail.posts.find((post) => post.needsReply);
  }, 'Agent asks the local user for a reply');
  assert.equal(question.work, undefined);
  await request(firstPath + '/posts', { clientId: randomUUID(), body: '这里还有一条与问题无关的补充。' });
  const second = await create('有最新动态的 Thread');

  const questionLink = `#threads/${first.thread.id}/posts/${question.id}`;
  const firstCard = '.thread-list .thread-link';
  const firstCardLink = () =>
    evaluate<string | null>(`document.querySelector(${JSON.stringify(firstCard)})?.getAttribute('href') ?? null`);
  await route('#threads');
  await wait(async () => (await firstCardLink()) === questionLink, 'pending question above the more recent Thread');
  const cardText = await evaluate<string>(`document.querySelector(${JSON.stringify(firstCard)}).textContent`);
  assert.ok(cardText.includes('待处理') && cardText.includes(question.body));
  await click(firstCard);

  const article = '#post-' + question.id;
  const answerButton = `${article} .answer-question`;
  await wait(
    () =>
      evaluate<boolean>(`(() => {
      const post = document.querySelector(${JSON.stringify(article)});
      const bounds = post?.getBoundingClientRect();
      return Boolean(bounds && document.activeElement === post && bounds.top < innerHeight && bounds.bottom > 0);
    })()`),
    'direct link brings the original question into view',
  );
  await click(answerButton);
  assert.equal(await evaluate<string | undefined>(`document.activeElement?.id`), 'post-body');
  await layout('pending-question-reply');
  await click('.post-composer .selected-mention a');
  assert.equal(await evaluate<string | undefined>(`document.activeElement?.id`), 'post-' + question.id);
  await click(answerButton);
  await click('[aria-label="移除回答目标"]');
  assert.ok(await evaluate<boolean>(`document.querySelector(${JSON.stringify(answerButton)}) !== null`));
  await click(answerButton);
  await fill('#post-body', '可以继续，请采用第一种方案。');
  await submit('.post-composer');

  const answer = await wait(async () => {
    const detail = await request<ThreadDetail>(firstPath);
    const reply = detail.posts.find((post) => post.replyToPostId === question.id);
    assert.notEqual(reply?.work?.state, 'failed', JSON.stringify(reply?.work?.diagnostic));
    if (reply?.work?.state !== 'completed') return undefined;
    assert.ok(!detail.posts.find((post) => post.id === question.id)?.needsReply);
    return reply;
  }, 'answer is published, clears the question, and finishes with the original thread agent');

  assert.equal(answer.work?.threadAgentId, question.author.id);
  const firstWorkId = first.posts[0]?.work?.id;
  const answerWorkId = answer.work?.id;
  assert.ok(firstWorkId && answerWorkId);

  afterStop((readRuns) => {
    const threadRuns = readRuns(first.thread.id);
    const original = threadRuns.find((run) => run.work_id === firstWorkId);
    const resumed = threadRuns.find((run) => run.work_id === answerWorkId);
    assert.ok(original?.native_session_id, 'Expected original native_session_id');
    assert.equal(original.session_id, resumed?.session_id);
    assert.equal(original.native_session_id, resumed?.native_session_id);
  });

  await request(`/api/threads/${second.thread.id}/posts`, { clientId: randomUUID(), body: '再次更新普通讨论。' });
  await route('#threads');
  await wait(
    async () => (await firstCardLink()) === `#threads/${second.thread.id}`,
    'recent activity order after answering',
  );
  assert.equal(
    await evaluate<boolean>(
      `Array.from(document.querySelectorAll(${JSON.stringify(firstCard)})).some(link => link.getAttribute('href') === ${JSON.stringify(questionLink)})`,
    ),
    false,
  );
  record('pending-question-priority-and-native-resume', { questionId: question.id, answerId: answer.id });
}
