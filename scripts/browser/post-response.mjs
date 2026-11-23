import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function postResponseRegression({
  project,
  agents,
  base,
  request,
  command,
  evaluate,
  fill,
  select,
  wait,
  screenshot,
  record,
}) {
  for (const [name, agent, state] of [
    ['completed', 'helper', 'completed'],
    ['failed', 'failer', 'failed'],
    ['stopped', 'waiting', 'cancelled'],
  ]) {
    const detail = await request('/api/threads', {
      clientId: randomUUID(),
      projectId: project.id,
      title: `Delayed response: ${name}`,
      body: '普通协作背景。',
    });
    assert.deepEqual(detail.workspaces ?? [], []);
    const threadPath = '/api/threads/' + detail.thread.id;
    await command('Page.navigate', { url: base + '/#threads/' + detail.thread.id });
    const target = 'agent:' + agents[agent].id;
    await wait(
      () =>
        evaluate(
          `Array.from(document.querySelectorAll('.post-composer .mention-picker option')).some(option => option.value === ${JSON.stringify(target)})`,
        ),
      name + ' Agent in reply composer before preparation',
    );
    await evaluate(`(() => {
        const original = window.fetch.bind(window);
        const gate = window.__regression = { holdReads: false, readRequests: 0, readResolvers: [] };
        window.fetch = async (input, init = {}) => {
          const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
          const response = await original(input, init);
          if (url.pathname === ${JSON.stringify(threadPath + '/posts')} && init.method === 'POST' && response.ok) {
            const text = await response.text();
            gate.post = JSON.parse(text);
            await new Promise(resolve => gate.releasePost = () => { gate.holdReads = true; resolve(); });
            return new Response(text, { status: response.status, headers: response.headers });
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
    await select('.mention-picker', target);
    const mention = await evaluate(`document.querySelector('#post-body').value`);
    assert.equal(mention.trim(), '@' + agent);
    await fill('#post-body', mention + '本轮用于验证旧响应不会覆盖新的工作状态。');
    await evaluate(`document.querySelector('.post-composer').requestSubmit()`);
    await wait(() => evaluate(`Boolean(window.__regression.post)`), name + ' saved response held');
    const held = await evaluate(`window.__regression.post`);
    assert.equal(held.work.state, 'queued', name + ' freezes the original queued response');
    const selector = '#post-' + held.id;
    const draft = name + '：这是一份后来输入、尚未提交的新草稿。';
    await fill('#post-body', draft);
    if (name === 'stopped') {
      await wait(
        () =>
          evaluate(
            `Array.from(document.querySelectorAll(${JSON.stringify(selector + ' button')})).some(button => button.textContent === '停止')`,
          ),
        'running Work stop action',
      );
      await evaluate(
        `Array.from(document.querySelectorAll(${JSON.stringify(selector + ' button')})).find(button => button.textContent === '停止').click()`,
      );
    }
    await wait(async () => {
      const work = (await request(threadPath)).posts.find((post) => post.id === held.id)?.work;
      return work?.state === state && !work.canStop;
    }, name + ' persisted terminal state and resource release');
    await wait(
      () =>
        evaluate(`(() => {
        const post = document.querySelector(${JSON.stringify(selector)});
        return post && ${name === 'completed' ? `!post.querySelector('.post-work') && document.querySelectorAll('.post').length === 3` : `post.innerText.includes(${JSON.stringify(name === 'failed' ? '工作失败' : '已停止')})`};
      })()`),
      name + ' newer state rendered before original POST returns',
    );
    const before = await evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    await screenshot(name + '-before-old-response');
    await evaluate(`window.__regression.releasePost()`);
    await wait(
      () =>
        evaluate(
          `window.__regression.readRequests > 0 && !document.querySelector('.post-composer button[type="submit"]').disabled`,
        ),
      name + ' response applied with refresh blocked',
    );
    await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const after = await evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    await screenshot(name + '-after-old-response');
    assert.equal(after, before, name + ': old queued Post response replaced a newer Work state');
    assert.equal(
      await evaluate(`document.querySelector('#post-body').value`),
      draft,
      name + ': old request cleared a newer draft',
    );
    const metrics = await evaluate(
      `({ width: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth })`,
    );
    assert.ok(metrics.document <= metrics.width && metrics.body <= metrics.width, JSON.stringify(metrics));
    await evaluate(
      `window.__regression.holdReads = false; window.__regression.readResolvers.forEach(resolve => resolve())`,
    );
    record('post-response-' + name, { state, draftPreserved: true, viewport: 375 });
  }
}
