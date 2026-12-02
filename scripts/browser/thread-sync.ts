import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PostView, ThreadDetail } from '../../packages/contract/src/index.ts';
import type { BrowserContext } from './harness.ts';

export async function threadSyncRegression({
  base,
  project,
  request,
  command,
  evaluate,
  route,
  heading,
  wait,
  restart,
  record,
}: BrowserContext): Promise<void> {
  const instrumentation = await command<{ readonly identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const sync = window.__threadSync = { streams: 0, opens: 0, changes: 0, reads: 0 };
      window.EventSource = class extends EventSource {
        constructor(...args) {
          super(...args);
          sync.streams++;
          this.addEventListener('open', () => sync.opens++);
          this.addEventListener('change', event => {
            sync.changes++;
            if (sync.ignoreChanges) event.stopImmediatePropagation();
          });
        }
      };
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const { pathname } = new URL(rawUrl, location.origin);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        const read = !method || method === 'GET';
        if (!read) return original(input, init);
        sync.reads++;
        const hold = sync.holdRead === pathname;
        if (hold) sync.holdRead = null;
        const response = await original(input, init);
        if (hold) await new Promise(resolve => { sync.releaseRead = resolve; });
        return response;
      };
    })()`,
  });
  await command('Page.navigate', { url: base + '/?thread-sync#threads' });
  await wait(
    () =>
      evaluate<boolean>(
        `window.__threadSync?.opens === 1 && Boolean(document.querySelector('.thread-list, .thread-container .empty:not([role])'))`,
      ),
    'initial Thread list subscription',
  );
  await command('Page.removeScriptToEvaluateOnNewDocument', instrumentation);

  const { thread } = await request<ThreadDetail>('/api/threads', {
    clientId: randomUUID(),
    projectId: project.id,
    title: '浏览器回归：Thread 同步',
    body: '从外部客户端创建。',
  });
  const threadPath = '/api/threads/' + thread.id;
  const post = (body: string) => request<PostView>(threadPath + '/posts', { clientId: randomUUID(), body });
  const rendered = (id: string) =>
    evaluate<boolean>(`Boolean(document.getElementById(${JSON.stringify('post-' + id)}))`);

  await wait(
    () =>
      evaluate<boolean>(
        `Array.from(document.querySelectorAll('.thread-link')).some(link => link.hash === ${JSON.stringify('#threads/' + thread.id)})`,
      ),
    'external Thread creation updates the open list',
  );
  await route('#threads/' + thread.id);
  await wait(async () => (await heading()) === thread.title, 'switch to the new Thread');
  assert.equal(await evaluate<number>('window.__threadSync.streams'), 1);
  const readsBeforeIdle = await evaluate<number>('window.__threadSync.reads');
  await delay(2_250);
  assert.equal(
    await evaluate<number>('window.__threadSync.reads'),
    readsBeforeIdle,
    'Idle Web UI fetches no snapshots',
  );

  await evaluate(`window.__threadSync.holdRead = ${JSON.stringify(threadPath)}`);
  const first = await post('刷新开始前发送的外部 Post。');
  await wait(() => evaluate<boolean>('Boolean(window.__threadSync.releaseRead)'), 'first notified read held');
  const changesBefore = await evaluate<number>('window.__threadSync.changes');
  const second = await post('刷新在途时发送的外部 Post。');
  await wait(
    () => evaluate<boolean>(`window.__threadSync.changes > ${changesBefore}`),
    'second notification while reading',
  );
  await evaluate('window.__threadSync.releaseRead()');
  await wait(() => rendered(second.id), 'in-flight change triggers a follow-up read');
  assert.equal(await rendered(first.id), true);

  await evaluate('window.__threadSync.ignoreChanges = true');
  const changesBeforeGap = await evaluate<number>('window.__threadSync.changes');
  const missed = await post('重连后补读这条外部 Post。');
  await wait(
    () => evaluate<boolean>(`window.__threadSync.changes > ${changesBeforeGap}`),
    'notification missed by the page',
  );
  assert.equal(await rendered(missed.id), false);
  await evaluate('window.__threadSync.ignoreChanges = false');
  await restart();
  await wait(() => evaluate<boolean>('window.__threadSync.opens > 1'), 'SSE reconnects after the daemon restarts');
  await wait(() => rendered(missed.id), 'reconnect reads the current Thread snapshot');
  record('thread-sync', { externalListUpdate: true, idleReads: 0, inFlightChange: true, reconnectSnapshot: true });
}
