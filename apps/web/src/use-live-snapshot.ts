import { useEffect, useRef, useState } from 'react';
import { APIError } from './api.ts';
import type { SubscribeWorkspaceChanges } from './workspace-changes.ts';

export type SnapshotResource = 'directory' | 'threads' | { readonly threadId: string };
type CompleteRefresh = (success: boolean) => void;

const inactive = async () => false;

export function useLiveSnapshot<T>(
  subscribe: SubscribeWorkspaceChanges,
  resource: SnapshotResource,
  read: (signal: AbortSignal) => Promise<T>,
) {
  const [snapshot, setSnapshot] = useState<T | null>(null);
  const [error, setError] = useState('');
  const refresh = useRef(inactive);
  const collection = typeof resource === 'string' ? resource : undefined;
  const threadId = typeof resource === 'object' ? resource.threadId : undefined;

  useEffect(() => {
    let request: AbortController | undefined;
    let refreshQueued = false;
    let waiters: CompleteRefresh[] = [];
    let readTimer: number | undefined;
    let retryTimer: number | undefined;
    let retryDelay = 250;

    const load = async () => {
      const controller = new AbortController();
      request = controller;
      const completing = waiters;
      waiters = [];
      const timeout = window.setTimeout(() => controller.abort(new APIError(408, '请求超时', 'timeout')), 10_000);
      let success = false;
      let retryable = false;
      try {
        const next = await read(controller.signal);
        controller.signal.throwIfAborted();
        if (request === controller) {
          setSnapshot(next);
          setError('');
          success = true;
        }
      } catch (cause) {
        if (request === controller) {
          const notFound = threadId !== undefined && cause instanceof APIError && cause.status === 404;
          if (notFound) setSnapshot(null);
          setError(cause instanceof Error ? cause.message : String(cause));
          retryable = !notFound;
        }
      } finally {
        window.clearTimeout(timeout);
      }

      for (const complete of completing) complete(success);
      if (request !== controller) return;
      request = undefined;
      if (!retryable) retryDelay = 250;
      if (refreshQueued) {
        refreshQueued = false;
        schedule(0);
      } else if (retryable) {
        retryTimer = window.setTimeout(() => schedule(0), retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10_000);
      }
    };

    const schedule = (delay: number) => {
      if (readTimer !== undefined) return;
      readTimer = window.setTimeout(() => {
        readTimer = undefined;
        void load();
      }, delay);
    };

    const invalidate = (immediate: boolean, force = false) => {
      window.clearTimeout(retryTimer);
      if (request && !force) {
        refreshQueued = true;
        return;
      }
      if (force) {
        request?.abort();
        request = undefined;
        refreshQueued = false;
      }
      if (immediate) {
        window.clearTimeout(readTimer);
        readTimer = undefined;
      }
      schedule(immediate ? 0 : 25);
    };

    refresh.current = () =>
      new Promise<boolean>((resolve) => {
        waiters.push(resolve);
        invalidate(true, true);
      });

    const unsubscribe = subscribe((change) => {
      if (
        !change ||
        (collection !== undefined && change[collection]) ||
        (threadId !== undefined && change.threadIds.includes(threadId))
      ) {
        invalidate(!change);
      }
    });

    return () => {
      unsubscribe();
      refresh.current = inactive;
      window.clearTimeout(readTimer);
      window.clearTimeout(retryTimer);
      request?.abort();
      request = undefined;
      for (const complete of waiters) complete(false);
    };
  }, [subscribe, collection, threadId, read]);

  return { snapshot, error, refresh: () => refresh.current() };
}
