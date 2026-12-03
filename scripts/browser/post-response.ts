import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PostView, ThreadDetail, WorkState } from '../../packages/contract/src/index.ts';
import type { BrowserContext } from './harness.ts';
import { selectMention } from './mentions.ts';

export async function postResponseRegression({
  project,
  agents,
  base,
  request,
  command,
  evaluate,
  fill,
  wait,
  screenshot,
  record,
}: BrowserContext): Promise<void> {
  const cases: readonly (readonly [string, 'helper' | 'failer' | 'waiting', WorkState])[] = [
    ['completed', 'helper', 'completed'],
    ['failed', 'failer', 'failed'],
    ['stopped', 'waiting', 'cancelled'],
  ];

  for (const [name, agentKey, state] of cases) {
    const targetAgent = agents[agentKey];
    const detail = await request<ThreadDetail>('/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: `Delayed response: ${name}`,
      body: '普通协作背景。',
    });
    assert.equal(detail.workspace, undefined);
    const threadPath = '/api/threads/' + detail.thread.id;
    await command('Page.navigate', { url: base + '/#threads/' + detail.thread.id });
    await selectMention({ evaluate }, wait, 'registered_agent', targetAgent.id);

    await evaluate(`(() => {
      const original = window.fetch.bind(window);
      const gate = window.__regression = {
        holdReads: false,
        readRequests: 0,
        readResolvers: [],
        restore: () => { window.fetch = original; },
      };
      window.fetch = async (input, init = {}) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(rawUrl, location.origin);
        const method = init.method ?? (input instanceof Request ? input.method : 'GET');
        const response = await original(input, init);
        if (url.pathname === ${JSON.stringify(threadPath + '/posts')} && method === 'POST' && response.ok) {
          const text = await response.text();
          gate.post = JSON.parse(text);
          await new Promise(resolve => gate.releasePost = () => { gate.holdReads = true; resolve(); });
          return new Response(text, { status: response.status, headers: response.headers });
        }
        if (url.pathname === ${JSON.stringify(threadPath)} && gate.holdOldRead) {
          gate.holdOldRead = false;
          const old = await response.json();
          old.posts = old.posts.map(post => post.id === gate.post.id ? gate.post : post);
          await new Promise(resolve => {
            init.signal?.addEventListener('abort', () => { gate.oldReadCancelled = true; }, { once: true });
            gate.releaseOldRead = resolve;
          });
          return new Response(JSON.stringify(old), { status: response.status, headers: response.headers });
        }
        if (url.pathname === ${JSON.stringify(threadPath)} && gate.holdReads) {
          const text = await response.text();
          gate.readRequests++;
          await new Promise(resolve => gate.readResolvers.push(resolve));
          return new Response(text, { status: response.status, headers: response.headers });
        }
        return response;
      };
    })()`);

    assert.ok(
      (await evaluate<string>(`document.querySelector('.selected-mention').textContent`)).includes('@' + agentKey),
    );
    await fill('#post-body', '本轮用于验证旧响应不会覆盖新的工作状态。');
    await evaluate(`document.querySelector('.post-composer').requestSubmit()`);
    await wait(() => evaluate<boolean>(`Boolean(window.__regression.post)`), name + ' saved response held');
    const held = await evaluate<PostView>(`window.__regression.post`);
    assert.equal(held.work?.state, 'queued', name + ' freezes the original queued response');
    assert.equal(held.mention?.id, targetAgent.id);

    const selector = '#post-' + held.id;
    const draft = name + '：这是一份后来输入、尚未提交的新草稿。';
    await fill('#post-body', draft);

    if (name === 'stopped') {
      await wait(
        () =>
          evaluate<boolean>(
            `Array.from(document.querySelectorAll(${JSON.stringify(selector + ' button')})).some(button => button.textContent === '停止')`,
          ),
        'running Work stop action',
      );
      await evaluate(
        `Array.from(document.querySelectorAll(${JSON.stringify(selector + ' button')})).find(button => button.textContent === '停止').click()`,
      );
    }

    await wait(async () => {
      const work = (await request<ThreadDetail>(threadPath)).posts.find((post) => post.id === held.id)?.work;
      return work?.state === state && !work.canStop;
    }, name + ' persisted terminal state and resource release');

    await wait(
      () =>
        evaluate<boolean>(`(() => {
        const post = document.querySelector(${JSON.stringify(selector)});
        return Boolean(post) && ${
          name === 'completed'
            ? `!post.querySelector('.post-work') && document.querySelectorAll('.post').length === 3`
            : `post.innerText.includes(${JSON.stringify(name === 'failed' ? '工作失败' : '已停止')})`
        };
      })()`),
      name + ' newer state rendered before original POST returns',
    );

    const before = await evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    await screenshot(name + '-before-old-response');

    if (name === 'completed') {
      await evaluate(`window.__regression.holdOldRead = true`);
      await request(threadPath + '/posts', { clientId: randomUUID(), body: '从另一个客户端触发详情刷新。' });
      await wait(() => evaluate<boolean>(`Boolean(window.__regression.releaseOldRead)`), 'older detail read held');
    }

    await evaluate(`window.__regression.releasePost()`);
    await wait(
      () =>
        evaluate<boolean>(
          `window.__regression.readRequests > 0 && !document.querySelector('.post-composer button[type="submit"]').disabled`,
        ),
      name + ' response applied with refresh blocked',
    );

    if (name === 'completed') {
      assert.equal(await evaluate<boolean>(`window.__regression.oldReadCancelled`), true);
      await evaluate(`window.__regression.releaseOldRead()`);
    }

    await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const after = await evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    await screenshot(name + '-after-old-response');
    assert.equal(after, before, name + ': old queued Post response replaced a newer Work state');
    assert.equal(
      await evaluate<string>(`document.querySelector('#post-body').value`),
      draft,
      name + ': old request cleared a newer draft',
    );
    const metrics = await evaluate<{ readonly width: number; readonly document: number; readonly body: number }>(
      `({ width: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth })`,
    );
    assert.ok(metrics.document <= metrics.width && metrics.body <= metrics.width, JSON.stringify(metrics));
    await evaluate(
      `window.__regression.holdReads = false; window.__regression.readResolvers.forEach(resolve => resolve()); window.__regression.restore()`,
    );
    record('post-response-' + name, { state, draftPreserved: true, viewport: 375 });
  }
}
