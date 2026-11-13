import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedThread, invalidateThread, loadThread, rememberThread } from './thread-cache.ts';
import type { ThreadView } from './api.ts';

test('Thread 重开后的迟到响应和错误不能覆盖已确认消息，请求去重且项目缓存隔离', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const outcome of ['success', 'failure']) {
      const projectId = `project-${outcome}`;
      const taskId = 'same-task';
      const before: ThreadView = { projectId, taskId, entries: [], messages: [] };
      rememberThread(before);
      let resolve!: (response: Response) => void;
      let reject!: (cause: Error) => void;
      let requests = 0;
      globalThis.fetch = () => {
        requests++;
        return new Promise<Response>((done, failed) => {
          resolve = done;
          reject = failed;
        });
      };
      const pending = loadThread(projectId, taskId);
      assert.equal(loadThread(projectId, taskId), pending);
      assert.equal(requests, 1);
      invalidateThread(projectId, taskId);
      const confirmed: ThreadView = {
        ...before,
        entries: [
          {
            id: 'confirmed-message',
            kind: 'message',
            actor: 'human:local',
            createdAt: '2026-11-13T00:00:00Z',
            text: '已确认保存的修改意见',
          },
        ],
      };
      rememberThread(confirmed);
      if (outcome === 'success') resolve(new Response(JSON.stringify(before)));
      else reject(new Error('旧请求在消息确认后失败'));
      assert.deepEqual(await pending, confirmed);
      assert.deepEqual(cachedThread(projectId, taskId), confirmed);
      assert.equal(cachedThread(`other-${outcome}`, taskId), null);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
