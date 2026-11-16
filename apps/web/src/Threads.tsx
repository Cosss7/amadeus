import { useEffect, useRef, useState, type FormEvent } from 'react';
import Markdown from 'react-markdown';
import { api, type PostView, type ProjectView, type ThreadDetail, type ThreadSummary } from './api.ts';
import { currentRoute, threadURL, type Route } from './thread-route.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const formatTime = (value: string) =>
  new Date(value).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

interface PostDraft {
  body: string;
  version: number;
  clientId: string | null;
  pending: boolean;
  error: string;
}
const emptyDraft: PostDraft = { body: '', version: 0, clientId: null, pending: false, error: '' };
interface NewThreadDraft extends PostDraft {
  title: string;
  projectId: string;
}
const emptyThreadDraft: NewThreadDraft = { ...emptyDraft, title: '', projectId: '' };
type UpdateDraft = (update: (draft: PostDraft) => PostDraft) => void;

function ThreadList() {
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let loading = false;
    let controller: AbortController | undefined;
    const load = async () => {
      if (loading) return;
      loading = true;
      const requestController = new AbortController();
      controller = requestController;
      const timeout = setTimeout(() => requestController.abort(), 10_000);
      try {
        const next = await api.threads(requestController.signal);
        if (active) {
          setThreads(next);
          setError('');
        }
      } catch (cause) {
        if (active) setError(message(cause));
      } finally {
        clearTimeout(timeout);
        requestController.abort();
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      active = false;
      clearInterval(timer);
      controller?.abort();
    };
  }, []);

  return (
    <div className="thread-container">
      <div className="page-heading">
        <h1>Threads</h1>
        <a className="button primary" href="#threads/new">
          新建 Thread
        </a>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {threads === null ? (
        !error && (
          <p className="empty" role="status">
            正在读取 Thread…
          </p>
        )
      ) : threads.length === 0 ? (
        <p className="empty">还没有 Thread</p>
      ) : (
        <ul className="thread-list">
          {threads.map((thread) => (
            <li key={thread.id}>
              <a className="thread-link" href={threadURL(thread.id)}>
                <div className="thread-row-heading">
                  <h2>{thread.title}</h2>
                  <time dateTime={thread.lastPost.createdAt}>{formatTime(thread.lastPost.createdAt)}</time>
                </div>
                <span className="thread-project">{thread.projectName}</span>
                <p className="thread-excerpt">{thread.lastPost.excerpt}</p>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function NewThread({
  projects,
  draft,
  updateDraft,
  onCreated,
}: {
  projects: ProjectView[];
  draft: NewThreadDraft;
  updateDraft: (update: (draft: NewThreadDraft) => NewThreadDraft) => void;
  onCreated: (id: string) => void;
}) {
  const submitting = useRef(false);
  const edit = (key: 'title' | 'projectId' | 'body', value: string) =>
    updateDraft((current) => ({ ...current, [key]: value, version: current.version + 1, clientId: null, error: '' }));
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || draft.pending) return;
    if (!draft.title.trim() || !draft.projectId || !draft.body.trim()) {
      updateDraft((current) => ({ ...current, error: '请填写标题、项目和首条 Post' }));
      return;
    }
    submitting.current = true;
    const clientId = draft.clientId ?? crypto.randomUUID();
    updateDraft((current) => ({ ...current, clientId, pending: true, error: '' }));
    try {
      const created = await api.createThread({
        clientId,
        title: draft.title.trim(),
        projectId: draft.projectId,
        body: draft.body,
      });
      updateDraft(() => ({ ...emptyThreadDraft }));
      onCreated(created.thread.id);
    } catch (cause) {
      updateDraft((current) => ({ ...current, pending: false, error: message(cause) }));
    } finally {
      submitting.current = false;
    }
  };
  return (
    <div className="thread-container">
      <a className="back-link" href="#threads">
        返回 Threads
      </a>
      <h1>新建 Thread</h1>
      <form className="create-form thread-create" onSubmit={(event) => void submit(event)}>
        <fieldset disabled={draft.pending}>
          <label htmlFor="thread-title">标题</label>
          <input
            id="thread-title"
            name="title"
            value={draft.title}
            required
            autoComplete="off"
            onChange={(event) => edit('title', event.target.value)}
          />
          <label htmlFor="thread-project">项目</label>
          <select
            id="thread-project"
            name="projectId"
            value={draft.projectId}
            required
            onChange={(event) => edit('projectId', event.target.value)}
          >
            <option value="">选择项目</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          {projects.length === 0 && (
            <p className="field-status">
              <a href="#projects">先添加项目</a>
            </p>
          )}
          <label htmlFor="thread-body">首条 Post</label>
          <textarea
            id="thread-body"
            name="body"
            value={draft.body}
            required
            rows={9}
            onChange={(event) => edit('body', event.target.value)}
          />
          <button className="primary" type="submit" disabled={projects.length === 0}>
            {draft.pending ? '创建中…' : '创建 Thread'}
          </button>
        </fieldset>
        {draft.error && (
          <p className="error" role="alert">
            {draft.error}
          </p>
        )}
      </form>
    </div>
  );
}

function ThreadPage({ id, draft, updateDraft }: { id: string; draft: PostDraft; updateDraft: UpdateDraft }) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const active = useRef(false);
  const submitting = useRef(false);
  useEffect(() => {
    let alive = true;
    active.current = true;
    let loading = false;
    let controller: AbortController | undefined;
    const load = async () => {
      if (loading) return;
      loading = true;
      const startedAtRevision = revision.current;
      const requestController = new AbortController();
      controller = requestController;
      const timeout = setTimeout(() => requestController.abort(), 10_000);
      try {
        const next = await api.thread(id, requestController.signal);
        if (alive && startedAtRevision === revision.current) {
          setDetail(next);
          setError('');
        }
      } catch (cause) {
        if (alive && startedAtRevision === revision.current) setError(message(cause));
      } finally {
        clearTimeout(timeout);
        requestController.abort();
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      active.current = false;
      clearInterval(timer);
      controller?.abort();
    };
  }, [id]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || draft.pending) return;
    if (!draft.body.trim()) {
      updateDraft((current) => ({ ...current, error: '请输入回复内容' }));
      return;
    }
    submitting.current = true;
    const clientId = draft.clientId ?? crypto.randomUUID();
    const submittedVersion = draft.version;
    updateDraft((current) => ({ ...current, clientId, pending: true, error: '' }));
    try {
      const post = await api.createPost(id, clientId, draft.body);
      if (active.current) {
        revision.current++;
        setDetail(
          (current) =>
            current && {
              ...current,
              posts: [...current.posts.filter((item) => item.id !== post.id), post].sort(
                (left, right) => left.sequence - right.sequence,
              ),
            },
        );
      }
      updateDraft((current) =>
        current.version === submittedVersion
          ? { ...emptyDraft, version: current.version + 1 }
          : { ...current, pending: false },
      );
    } catch (cause) {
      updateDraft((current) => ({
        ...current,
        pending: false,
        error: current.version === submittedVersion ? message(cause) : current.error,
      }));
    } finally {
      submitting.current = false;
    }
  };

  return (
    <div className="thread-container">
      <a className="back-link" href="#threads">
        返回 Threads
      </a>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!detail ? (
        !error && (
          <p className="empty" role="status">
            正在读取 Thread…
          </p>
        )
      ) : (
        <>
          <header className="thread-heading">
            <span className="thread-project">{detail.project.name}</span>
            <h1>{detail.thread.title}</h1>
          </header>
          <section className="post-list" aria-label="Posts">
            {detail.posts.map((post: PostView) => (
              <article className="post" key={post.id} id={`post-${post.id}`}>
                <header className="post-heading">
                  <strong>{post.author.name}</strong>
                  <time dateTime={post.createdAt}>{formatTime(post.createdAt)}</time>
                </header>
                <div className="post-body">
                  <Markdown skipHtml>{post.body}</Markdown>
                </div>
              </article>
            ))}
          </section>
          <form className="post-composer" onSubmit={(event) => void submit(event)}>
            <label htmlFor="post-body">回复</label>
            <textarea
              id="post-body"
              name="body"
              value={draft.body}
              required
              rows={6}
              onChange={(event) => {
                const body = event.target.value;
                updateDraft((current) => ({
                  ...current,
                  body,
                  version: current.version + 1,
                  clientId: null,
                  error: '',
                }));
              }}
            />
            <div className="composer-actions">
              <button className="primary" type="submit" disabled={draft.pending}>
                {draft.pending ? '发布中…' : '发布 Post'}
              </button>
            </div>
            {draft.error && (
              <p className="error" role="alert">
                {draft.error}
              </p>
            )}
          </form>
        </>
      )}
    </div>
  );
}

export function ThreadPages({ route, projects }: { route: Route; projects: ProjectView[] }) {
  const [newDraft, setNewDraft] = useState<NewThreadDraft>({ ...emptyThreadDraft });
  const [postDrafts, setPostDrafts] = useState<Record<string, PostDraft>>({});
  if (route.kind === 'threads') return <ThreadList />;
  if (route.kind === 'newThread')
    return (
      <NewThread
        projects={projects}
        draft={newDraft}
        updateDraft={setNewDraft}
        onCreated={(id) => {
          if (currentRoute().kind === 'newThread') window.location.hash = threadURL(id);
        }}
      />
    );
  if (route.kind === 'thread') {
    const id = route.id;
    return (
      <ThreadPage
        key={id}
        id={id}
        draft={postDrafts[id] ?? emptyDraft}
        updateDraft={(update) => setPostDrafts((current) => ({ ...current, [id]: update(current[id] ?? emptyDraft) }))}
      />
    );
  }
  if (route.kind === 'notFound')
    return (
      <div className="thread-container">
        <h1>页面不存在</h1>
        <a href="#threads">返回 Threads</a>
      </div>
    );
  return null;
}
