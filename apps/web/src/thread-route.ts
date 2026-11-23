export type Route =
  | { kind: 'threads' }
  | { kind: 'newThread' }
  | { kind: 'thread'; id: string }
  | { kind: 'projects' }
  | { kind: 'agents' }
  | { kind: 'nodes' }
  | { kind: 'notFound' };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '');
  if (!path || path === 'threads') return { kind: 'threads' };
  if (path === 'threads/new') return { kind: 'newThread' };
  if (path === 'projects' || path === 'agents' || path === 'nodes') return { kind: path };
  const match = /^threads\/([^/]+)$/.exec(path);
  if (match?.[1]) {
    try {
      const id = decodeURIComponent(match[1]);
      if (id && !/[\s/#?]/.test(id)) return { kind: 'thread', id };
    } catch {
      return { kind: 'notFound' };
    }
  }
  return { kind: 'notFound' };
}

export const currentRoute = () => parseRoute(window.location.hash);
export const threadURL = (id: string) => `#threads/${encodeURIComponent(id)}`;
