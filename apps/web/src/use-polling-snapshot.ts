import { useEffect, useRef, useState } from 'react';
import { APIError } from './api.ts';

const inactive = async () => false;

export function usePollingSnapshot<T>(read: (signal: AbortSignal) => Promise<T>, clearOnNotFound = false) {
  const [snapshot, setSnapshot] = useState<T | null>(null);
  const [error, setError] = useState('');
  const refresh = useRef(inactive);

  useEffect(() => {
    let pending: AbortController | undefined;
    const load = async (force = false) => {
      if (pending && !force) return false;
      const previous = pending;
      const request = new AbortController();
      pending = request;
      previous?.abort();
      const timeout = setTimeout(() => request.abort(), 10_000);
      try {
        const next = await read(request.signal);
        if (pending !== request) return false;
        request.signal.throwIfAborted();
        setSnapshot(next);
        setError('');
        return true;
      } catch (cause) {
        if (pending === request) {
          if (clearOnNotFound && cause instanceof APIError && cause.status === 404) setSnapshot(null);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
        return false;
      } finally {
        clearTimeout(timeout);
        if (pending === request) pending = undefined;
      }
    };
    refresh.current = () => load(true);
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      refresh.current = inactive;
      clearInterval(timer);
      const request = pending;
      pending = undefined;
      request?.abort();
    };
  }, [read, clearOnNotFound]);

  return { snapshot, error, refresh: () => refresh.current() };
}
