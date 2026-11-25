import { useCallback, useEffect, useRef, useState } from 'react';

interface WorkspaceChange {
  state?: boolean;
  threads?: boolean;
  threadIds?: string[];
}

type Listener = (change?: WorkspaceChange) => void;
export type SubscribeWorkspaceChanges = (listener: Listener) => () => void;

export function useWorkspaceChanges() {
  const listeners = useRef(new Set<Listener>());
  const hasConnected = useRef(false);
  const [streamError, setStreamError] = useState('');

  const subscribe = useCallback<SubscribeWorkspaceChanges>((listener) => {
    const subscriptions = listeners.current;
    subscriptions.add(listener);
    if (hasConnected.current) listener();
    return () => {
      subscriptions.delete(listener);
    };
  }, []);

  useEffect(() => {
    let source: EventSource;
    let retry: number | undefined;
    let retryDelay = 500;

    const publish = (change?: WorkspaceChange) => {
      for (const listener of listeners.current) listener(change);
    };

    const connect = () => {
      source = new EventSource('/api/events');
      source.onopen = () => {
        hasConnected.current = true;
        retryDelay = 500;
        setStreamError('');
        publish();
      };
      source.addEventListener('change', (event: MessageEvent<string>) => {
        publish(JSON.parse(event.data) as WorkspaceChange);
      });
      source.onerror = () => {
        setStreamError('实时更新连接中断，正在重连…');
        // A failed connection may close permanently instead of using EventSource's native retry.
        if (source.readyState === EventSource.CLOSED) {
          retry = window.setTimeout(connect, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 10_000);
        }
      };
    };

    connect();
    return () => {
      hasConnected.current = false;
      window.clearTimeout(retry);
      source.close();
    };
  }, []);

  return { subscribe, streamError };
}
