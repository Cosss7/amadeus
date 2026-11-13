import { api, type ThreadView } from './api.ts';

interface Entry {
  data: ThreadView | null;
  generation: number;
  loadedAt: number;
  pending?: { generation: number; promise: Promise<ThreadView> };
}

const entries = new Map<string, Entry>();

function entry(projectId: string, taskId: string): Entry {
  const key = JSON.stringify([projectId, taskId]);
  const current = entries.get(key) ?? { data: null, generation: 0, loadedAt: 0 };
  entries.delete(key);
  entries.set(key, current);
  if (entries.size > 32) entries.delete(entries.keys().next().value!);
  return current;
}

export function cachedThread(projectId: string, taskId: string): ThreadView | null {
  return entry(projectId, taskId).data;
}

export function invalidateThread(projectId: string, taskId: string): void {
  entry(projectId, taskId).generation++;
}

export function rememberThread(thread: ThreadView): void {
  const current = entry(thread.projectId, thread.taskId);
  current.generation++;
  current.data = thread;
  current.loadedAt = Date.now();
}

export function loadThread(projectId: string, taskId: string): Promise<ThreadView> {
  const current = entry(projectId, taskId);
  const generation = current.generation;
  if (current.pending?.generation === generation) return current.pending.promise;
  const promise = api
    .thread(projectId, taskId)
    .then(
      (next) => {
        const latest = entry(projectId, taskId);
        if (latest !== current || current.generation !== generation)
          return latest.data ?? loadThread(projectId, taskId);
        current.data = next;
        current.loadedAt = Date.now();
        return next;
      },
      (cause: unknown) => {
        const latest = entry(projectId, taskId);
        if (latest !== current || current.generation !== generation)
          return latest.data ?? loadThread(projectId, taskId);
        throw cause;
      },
    )
    .finally(() => {
      if (current.pending?.promise === promise) delete current.pending;
    });
  current.pending = { generation, promise };
  return promise;
}

export function prefetchThread(projectId: string, taskId: string): void {
  const current = entry(projectId, taskId);
  if (current.data && Date.now() - current.loadedAt < 5000) return;
  void loadThread(projectId, taskId).catch(() => {});
}
