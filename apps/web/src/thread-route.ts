export type Route =
  | { kind: 'threads' }
  | { kind: 'newThread' }
  | { kind: 'thread'; id: string; postId?: string }
  | { kind: 'projects' }
  | { kind: 'agents' }
  | { kind: 'notFound' };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '');
  if (!path || path === 'threads') return { kind: 'threads' };
  if (path === 'threads/new') return { kind: 'newThread' };
  if (path === 'projects' || path === 'agents') return { kind: path };
  const match = /^threads\/([^/]+)(?:\/posts\/([^/]+))?$/.exec(path);
  if (match?.[1]) {
    try {
      const id = decodeURIComponent(match[1]);
      const postId = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
      const isValidSegment = (segment: string) =>
        Boolean(segment) && segment !== '.' && segment !== '..' && !/[\s/#?]/.test(segment);
      if (isValidSegment(id) && (postId === undefined || isValidSegment(postId))) {
        return postId === undefined ? { kind: 'thread', id } : { kind: 'thread', id, postId };
      }
    } catch {
      return { kind: 'notFound' };
    }
  }
  return { kind: 'notFound' };
}

export const currentRoute = () => parseRoute(window.location.hash);
export const threadURL = (id: string, postId?: string) =>
  `#threads/${encodeURIComponent(id)}${postId ? `/posts/${encodeURIComponent(postId)}` : ''}`;
