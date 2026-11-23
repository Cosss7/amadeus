import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import Markdown from 'react-markdown';
import {
  APIError,
  type AgentView,
  type NodeView,
  type ParticipantView,
  type PostView,
  type ProjectView,
  type ThreadDetail,
  type ThreadSummary,
  type WorkspaceAPI,
  type WorkspaceView,
  type WorkView,
} from './api.ts';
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

function newerWorkspace(current: WorkspaceView, incoming: WorkspaceView, retriedCommandId?: string) {
  // 控制面使用 UTC RFC3339Nano；补齐小数位，保留同一毫秒内的状态顺序。
  const updatedAt = (workspace: WorkspaceView) =>
    workspace.updatedAt.replace(
      /(?:\.(\d+))?Z$/,
      (_match, fraction: string | undefined) => `.${(fraction ?? '').padEnd(9, '0')}Z`,
    );
  if (current.commandId !== incoming.commandId) {
    if (current.commandId === retriedCommandId) return incoming;
    if (incoming.commandId === retriedCommandId) return current;
    return updatedAt(incoming) > updatedAt(current) ? incoming : current;
  }
  const stage = { queued: 0, preparing: 1, ready: 2, failed: 2 };
  if (stage[incoming.state] !== stage[current.state])
    return stage[incoming.state] > stage[current.state] ? incoming : current;
  // Directory preparation can fail or be retried independently of the workspace.
  return updatedAt(incoming) >= updatedAt(current) ? incoming : current;
}

function WorkspaceFeedback({
  workspace,
  nodes,
  showNodeName,
  onRetry,
}: {
  workspace: WorkspaceView;
  nodes: NodeView[] | null;
  showNodeName: boolean;
  onRetry: (nodeId: string, commandId: string) => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<{ commandId: string; message: string } | null>(null);
  const submitting = useRef(false);
  if (workspace.state === 'ready') return null;
  const node = nodes?.find((item) => item.id === workspace.nodeId);
  const offline = nodes !== null && !node?.online;
  const failed = workspace.state === 'failed';
  const feedback = workspace.locationFailure
    ? `项目目录准备失败：${workspace.locationFailure.message}`
    : failed
      ? `工作区准备失败${workspace.failure?.message ? `：${workspace.failure.message}` : ''}`
      : workspace.state === 'preparing'
        ? offline
          ? '执行节点离线，等待工作区准备结果'
          : '正在准备工作区'
        : offline
          ? '执行节点离线，等待准备工作区'
          : node && !node.ready
            ? '等待执行节点就绪后准备工作区'
            : '工作区等待准备';
  const retry = async () => {
    if (submitting.current || !failed) return;
    submitting.current = true;
    setRetrying(true);
    setError(null);
    try {
      await onRetry(workspace.nodeId, workspace.commandId);
    } catch (cause) {
      setError({ commandId: workspace.commandId, message: message(cause) });
    } finally {
      submitting.current = false;
      setRetrying(false);
    }
  };
  return (
    <div className="workspace-feedback">
      <span
        className={`status ${failed || workspace.locationFailure ? 'error' : ''}`}
        role={failed || workspace.locationFailure ? 'alert' : 'status'}
      >
        {showNodeName && node && `${node.name} · `}
        {feedback}
      </span>
      {workspace.locationFailure && <a href="#projects">查看项目工作目录</a>}
      {failed && (
        <button type="button" disabled={retrying} onClick={() => void retry()}>
          {retrying ? '正在重试…' : '重试准备'}
        </button>
      )}
      {failed && error?.commandId === workspace.commandId && (
        <p className="error" role="alert">
          {error.message}
        </p>
      )}
    </div>
  );
}

function queuedWorkLabel(work: WorkView, detail: ThreadDetail, nodes: NodeView[] | null) {
  const node = nodes?.find((item) => item.id === work.nodeId);
  const workspace = detail.workspaces?.find((item) => item.nodeId === work.nodeId);
  if (node && !node.online) return '等待执行节点连接';
  if (workspace && workspace.state !== 'ready') return '等待工作区准备';
  const blockingWork = detail.posts.some((post) => {
    const earlier = post.work;
    return (
      earlier &&
      earlier.id !== work.id &&
      (earlier.state !== 'queued' ||
        (earlier.sequence < work.sequence && nodes?.some((item) => item.id === earlier.nodeId && item.ready))) &&
      earlier.state !== 'completed' &&
      earlier.state !== 'cancelled' &&
      (earlier.state !== 'failed' || earlier.canStop)
    );
  });
  return blockingWork ? '等待前一项工作结束' : '等待处理';
}

function WorkFeedback({
  work,
  canManage,
  queuedLabel,
  nodeOnline,
  onCancel,
  onStop,
}: {
  work: WorkView;
  canManage: boolean;
  queuedLabel: string;
  nodeOnline: boolean | null;
  onCancel: (workId: string) => Promise<void>;
  onStop: (workId: string) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const labels: Partial<Record<WorkView['state'], string>> = {
    queued: queuedLabel,
    dispatching: '正在处理',
    running: '正在处理',
    correcting: '正在处理',
    awaiting_post: '正在处理',
    unknown: '执行状态待核实',
    failed: '工作失败',
    stopping: nodeOnline === false ? '等待节点连接后停止' : '停止待确认',
    cancelled: work.stopId ? '已停止' : '已取消',
  };
  const label = labels[work.state];
  if (!label) return null;
  const act = async (action: 'cancel' | 'stop') => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      await (action === 'cancel' ? onCancel : onStop)(work.id);
    } catch (cause) {
      setError(message(cause));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };
  return (
    <div className="post-work work-feedback">
      <span
        className={work.state === 'failed' ? 'error' : 'status'}
        role={work.state === 'failed' ? 'alert' : undefined}
      >
        {work.participantName} {label}
        {work.state === 'failed' && work.failure?.message ? `：${work.failure.message}` : ''}
      </span>
      {canManage && work.state === 'queued' && (
        <button
          type="button"
          disabled={pending}
          aria-label={`取消 ${work.participantName} 的排队工作`}
          onClick={() => void act('cancel')}
        >
          {pending ? '取消中…' : '取消'}
        </button>
      )}
      {canManage && work.canStop && work.state !== 'queued' && work.state !== 'stopping' && (
        <button
          type="button"
          disabled={pending}
          aria-label={`停止 ${work.participantName} 的当前工作`}
          onClick={() => void act('stop')}
        >
          {pending ? '停止中…' : '停止'}
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function MentionPicker({
  agents,
  participants = [],
  body,
  textareaRef,
  onInsert,
}: {
  agents: AgentView[];
  participants?: ParticipantView[];
  body: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onInsert: (body: string) => void;
}) {
  const available = agents.length > 0 || participants.length > 0;
  return (
    <select
      className="mention-picker"
      aria-label="提及对象"
      value=""
      disabled={!available}
      onChange={(event) => {
        const selected = event.target.value;
        const name = selected.startsWith('agent:')
          ? agents.find((agent) => agent.id === selected.slice(6))?.name
          : participants.find((participant) => participant.id === selected.slice(12))?.name;
        if (!name) return;
        const textarea = textareaRef.current;
        const start = textarea?.selectionStart ?? body.length;
        const end = textarea?.selectionEnd ?? body.length;
        const before = body.slice(0, start);
        const after = body.slice(end);
        const token = `${before && !/\s$/.test(before) ? ' ' : ''}@${name}${/^\s/.test(after) ? '' : ' '}`;
        onInsert(before + token + after);
        requestAnimationFrame(() => {
          if (textarea?.isConnected) {
            textarea.focus();
            textarea.setSelectionRange(start + token.length, start + token.length);
          }
        });
      }}
    >
      <option value="">{available ? '插入 @' : '暂无可提及对象'}</option>
      {participants.length > 0 && (
        <optgroup label="继续已有参与者">
          {participants.map((participant) => (
            <option key={participant.id} value={`participant:${participant.id}`}>
              @{participant.name}
            </option>
          ))}
        </optgroup>
      )}
      {agents.length > 0 && (
        <optgroup label="邀请注册 Agent">
          {agents.map((agent) => (
            <option key={agent.id} value={`agent:${agent.id}`}>
              @{agent.name} · {agent.engineId}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

function ThreadList({ api }: { api: WorkspaceAPI }) {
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
  }, [api]);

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
  api,
  projects,
  agents,
  draft,
  updateDraft,
  onCreated,
}: {
  api: WorkspaceAPI;
  projects: ProjectView[];
  agents: AgentView[];
  draft: NewThreadDraft;
  updateDraft: (update: (draft: NewThreadDraft) => NewThreadDraft) => void;
  onCreated: (id: string) => void;
}) {
  const submitting = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const project = projects.find((item) => item.id === draft.projectId);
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
          <div className="post-label-row">
            <label htmlFor="thread-body">首条 Post</label>
            {project && agents.length > 0 && (
              <MentionPicker
                agents={agents}
                body={draft.body}
                textareaRef={textareaRef}
                onInsert={(body) => edit('body', body)}
              />
            )}
          </div>
          <textarea
            ref={textareaRef}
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

function ThreadPage({
  api,
  id,
  userId,
  agents,
  nodes,
  draft,
  updateDraft,
}: {
  api: WorkspaceAPI;
  id: string;
  userId: string;
  agents: AgentView[];
  nodes: NodeView[] | null;
  draft: PostDraft;
  updateDraft: UpdateDraft;
}) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const active = useRef(false);
  const submitting = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    active.current = true;
    let loading = false;
    let controller: AbortController | undefined;
    let latestRequest = 0;
    const load = async (force = false) => {
      if (loading && !force) return;
      if (force) controller?.abort();
      loading = true;
      const request = ++latestRequest;
      const startedAtRevision = revision.current;
      const requestController = new AbortController();
      controller = requestController;
      const timeout = setTimeout(() => requestController.abort(), 10_000);
      try {
        const next = await api.thread(id, requestController.signal);
        if (alive && request === latestRequest && startedAtRevision === revision.current) {
          setDetail((current) => ({
            ...next,
            workspaces: (next.workspaces ?? []).map((incoming) => {
              const previous = current?.workspaces?.find((item) => item.nodeId === incoming.nodeId);
              return previous ? newerWorkspace(previous, incoming) : incoming;
            }),
          }));
          setError('');
        }
      } catch (cause) {
        if (alive && request === latestRequest && startedAtRevision === revision.current) {
          if (cause instanceof APIError && cause.status === 404) setDetail(null);
          setError(message(cause));
        }
      } finally {
        clearTimeout(timeout);
        requestController.abort();
        if (request === latestRequest) loading = false;
      }
    };
    refresh.current = () => void load(true);
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      active.current = false;
      refresh.current = () => {};
      clearInterval(timer);
      controller?.abort();
    };
  }, [api, id]);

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
              posts: current.posts.some((item) => item.id === post.id)
                ? current.posts
                : [...current.posts, post].sort((left, right) => left.sequence - right.sequence),
            },
        );
        refresh.current();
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

  const retryWorkspace = async (nodeId: string, commandId: string) => {
    const workspace = await api.retryWorkspace(id, nodeId, commandId);
    if (active.current) {
      revision.current++;
      setDetail((current) =>
        current?.workspaces
          ? {
              ...current,
              workspaces: current.workspaces.map((item) =>
                item.nodeId === workspace.nodeId ? newerWorkspace(item, workspace, commandId) : item,
              ),
            }
          : current,
      );
      refresh.current();
    }
  };

  const changeWork = async (workId: string, action: 'cancel' | 'stop') => {
    try {
      const work = await (action === 'cancel' ? api.cancelWork : api.stopWork)(id, workId);
      if (active.current) {
        revision.current++;
        setDetail((current) =>
          current?.thread.id === work.threadId
            ? {
                ...current,
                posts: current.posts.map((post) => {
                  if (post.work?.id !== work.id) return post;
                  if (post.work.state === 'completed' && work.state !== 'completed') return post;
                  if (
                    work.state === 'stopping' &&
                    (post.work.state === 'cancelled' || (post.work.state === 'failed' && post.work.stopId))
                  )
                    return post;
                  return { ...post, work };
                }),
              }
            : current,
        );
      }
    } finally {
      if (active.current) refresh.current();
    }
  };

  const workspaces = detail?.workspaces ?? [];
  const isCreator = detail?.thread.creatorId === userId;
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
            {detail.posts.map((post: PostView, index) => {
              const work = post.work;
              const node = work && nodes?.find((item) => item.id === work.nodeId);
              return (
                <article className="post" key={post.id} id={`post-${post.id}`}>
                  <header className="post-heading">
                    <strong>{post.author.name}</strong>
                    <time dateTime={post.createdAt}>{formatTime(post.createdAt)}</time>
                  </header>
                  <div className="post-body">
                    <Markdown skipHtml>{post.body}</Markdown>
                  </div>
                  {index === 0 &&
                    isCreator &&
                    workspaces.map((workspace) => (
                      <WorkspaceFeedback
                        key={workspace.nodeId}
                        workspace={workspace}
                        nodes={nodes}
                        showNodeName={workspaces.length > 1}
                        onRetry={retryWorkspace}
                      />
                    ))}
                  {work && (
                    <WorkFeedback
                      work={work}
                      canManage={work.initiatorId === userId}
                      queuedLabel={queuedWorkLabel(work, detail, nodes)}
                      nodeOnline={node?.online ?? null}
                      onCancel={(workId) => changeWork(workId, 'cancel')}
                      onStop={(workId) => changeWork(workId, 'stop')}
                    />
                  )}
                </article>
              );
            })}
          </section>
          <form className="post-composer" onSubmit={(event) => void submit(event)}>
            <div className="post-label-row">
              <label htmlFor="post-body">回复</label>
              {isCreator && agents.length > 0 && (
                <MentionPicker
                  agents={agents}
                  participants={detail.participants}
                  body={draft.body}
                  textareaRef={textareaRef}
                  onInsert={(body) =>
                    updateDraft((current) => ({
                      ...current,
                      body,
                      version: current.version + 1,
                      clientId: null,
                      error: '',
                    }))
                  }
                />
              )}
            </div>
            <textarea
              ref={textareaRef}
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

export function ThreadPages({
  api,
  userId,
  route,
  projects,
  agents,
  nodes,
}: {
  api: WorkspaceAPI;
  userId: string;
  route: Route;
  projects: ProjectView[];
  agents: AgentView[];
  nodes: NodeView[] | null;
}) {
  const [newDraft, setNewDraft] = useState<NewThreadDraft>({ ...emptyThreadDraft });
  const [postDrafts, setPostDrafts] = useState<Record<string, PostDraft>>({});
  if (route.kind === 'threads') return <ThreadList api={api} />;
  if (route.kind === 'newThread')
    return (
      <NewThread
        api={api}
        projects={projects}
        agents={agents}
        draft={newDraft}
        updateDraft={setNewDraft}
        onCreated={(id) => {
          if (!api.signal.aborted && currentRoute().kind === 'newThread') window.location.hash = threadURL(id);
        }}
      />
    );
  if (route.kind === 'thread') {
    const id = route.id;
    return (
      <ThreadPage
        api={api}
        key={id}
        id={id}
        userId={userId}
        agents={agents}
        nodes={nodes}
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
