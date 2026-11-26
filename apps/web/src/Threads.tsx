import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import Markdown from 'react-markdown';
import {
  type AgentView,
  type PostView,
  type ProjectView,
  type RouterAgentView,
  type ThreadChanges,
  type ThreadDetail,
  type ThreadView,
  type WorkspaceAPI,
  type WorkspaceView,
  type WorkView,
} from './api.ts';
import { PostComposerField, type PostContent } from './PostComposerField.tsx';
import { currentRoute, threadURL, type Route } from './thread-route.ts';
import { useLiveSnapshot } from './use-live-snapshot.ts';
import type { SubscribeWorkspaceChanges } from './workspace-changes.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const formatTime = (value: string) =>
  new Date(value).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function focusPost(postId: string) {
  const post = document.getElementById(`post-${postId}`);
  post?.scrollIntoView();
  post?.focus({ preventScroll: true });
}

function followPostLink(event: MouseEvent<HTMLAnchorElement>, postId: string) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (window.location.hash === event.currentTarget.hash) {
    event.preventDefault();
    focusPost(postId);
  }
}

interface PostDraft extends PostContent {
  replyTo: { id: string; name: string } | null;
  version: number;
  clientId: string | null;
  pending: boolean;
  error: string;
}
const emptyDraft: PostDraft = {
  body: '',
  mention: null,
  replyTo: null,
  version: 0,
  clientId: null,
  pending: false,
  error: '',
};
interface NewThreadDraft extends PostDraft {
  title: string;
  tags: string;
  projectId: string;
}
const emptyThreadDraft: NewThreadDraft = { ...emptyDraft, title: '', tags: '', projectId: '' };
type UpdateDraft = (update: (draft: PostDraft) => PostDraft) => void;

function editDraft<T extends PostDraft>(current: T, content: Partial<T>): T {
  return { ...current, ...content, version: current.version + 1, clientId: null, error: '' };
}

function mentionInput(draft: PostDraft) {
  const mention = draft.mention;
  return mention ? { kind: mention.kind, id: mention.id } : undefined;
}

function parseTags(text: string) {
  return text
    .split('\n')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function TagsField({ id, text, onChange }: { id: string; text: string; onChange: (text: string) => void }) {
  return (
    <>
      <label htmlFor={id}>标签</label>
      <textarea
        id={id}
        rows={2}
        value={text}
        placeholder="每行一个标签"
        onChange={(event) => onChange(event.target.value)}
      />
    </>
  );
}

function ThreadLabels({ thread }: { thread: ThreadView }) {
  if (!thread.closedAt && !thread.tags?.length) return null;
  return (
    <div className="thread-labels">
      {thread.closedAt && <span className="status">已关闭</span>}
      {thread.tags?.map((tag) => (
        <span className="thread-tag" key={tag}>
          {tag}
        </span>
      ))}
    </div>
  );
}

function WorkspaceFeedback({
  workspace,
  onRetry,
}: {
  workspace: WorkspaceView;
  onRetry: ((commandId: string) => Promise<void>) | undefined;
}) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<{ commandId: string; message: string } | null>(null);
  const submitting = useRef(false);
  if (workspace.state === 'ready') return null;
  const failed = workspace.state === 'failed';
  const feedback = workspace.locationFailure
    ? `项目目录准备失败：${workspace.locationFailure.message}`
    : failed
      ? `工作区准备失败${workspace.failure?.message ? `：${workspace.failure.message}` : ''}`
      : workspace.state === 'preparing'
        ? '正在准备工作区'
        : '工作区等待准备';
  const retry = async () => {
    if (submitting.current || !failed || !onRetry) return;
    submitting.current = true;
    setRetrying(true);
    setError(null);
    try {
      await onRetry(workspace.commandId);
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
        {feedback}
      </span>
      {workspace.locationFailure && <a href="#projects">查看项目工作目录</a>}
      {failed && onRetry && (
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

function queuedWorkLabels(detail: ThreadDetail | null) {
  const labels = new Map<string, string>();
  if (!detail) return labels;

  const queued: WorkView[] = [];
  let firstQueuedSequence = Infinity;
  let blockingWork = false;
  let cleanupPending = false;
  for (const { work } of detail.posts) {
    if (!work) continue;
    if (work.state === 'queued') {
      queued.push(work);
      firstQueuedSequence = Math.min(firstQueuedSequence, work.sequence);
    } else if (work.cleanupPending && !work.routerAgentId) {
      cleanupPending = true;
    } else if (
      work.cleanupPending ||
      work.canStop ||
      !['completed', 'cancelled', 'failed', 'interrupted'].includes(work.state)
    ) {
      blockingWork = true;
    }
  }
  if (!queued.length) return labels;

  const unreadyNodes = new Set(
    detail.workspaces?.filter((workspace) => workspace.state !== 'ready').map((workspace) => workspace.nodeId),
  );
  for (const work of queued) {
    let label = '等待处理';
    if (!work.routerAgentId && work.nodeId && unreadyNodes.has(work.nodeId)) {
      label = '等待工作区准备';
    } else if (cleanupPending) {
      label = '等待工作区释放';
    } else if (blockingWork || work.sequence > firstQueuedSequence) {
      label = '等待前一项工作结束';
    }
    labels.set(work.id, label);
  }
  return labels;
}

function WorkFeedback({
  work,
  queuedLabel,
  onChange,
}: {
  work: WorkView;
  queuedLabel: string;
  onChange: ((workId: string, action: 'cancel' | 'stop') => Promise<void>) | undefined;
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
    unknown: work.inputAccepted ? '结果待核实' : '提交待核实',
    failed: '工作失败',
    interrupted: '执行已中断，结果未确认',
    stopping: '停止待确认',
    cancelled: work.stopId ? '已停止' : '已取消',
  };
  const label = [labels[work.state], work.cleanupPending && work.state !== 'stopping' && '清理待确认']
    .filter(Boolean)
    .join('，');
  if (!label) return null;
  const failed = work.state === 'failed' || work.state === 'interrupted';
  const diagnostic = work.diagnostic?.message;
  const act = async (action: 'cancel' | 'stop') => {
    if (submitting.current || !onChange) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      await onChange(work.id, action);
    } catch (cause) {
      setError(message(cause));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };
  return (
    <div className="post-work work-feedback">
      <span className={failed ? 'error' : 'status'} role={failed ? 'alert' : undefined}>
        {work.threadAgentName} {label}
        {diagnostic && diagnostic !== label ? `：${diagnostic}` : ''}
      </span>
      {onChange && work.state === 'queued' && (
        <button
          type="button"
          disabled={pending}
          aria-label={`取消 ${work.threadAgentName} 的排队工作`}
          onClick={() => void act('cancel')}
        >
          {pending ? '取消中…' : '取消'}
        </button>
      )}
      {onChange && work.canStop && work.state !== 'queued' && work.state !== 'stopping' && (
        <button
          type="button"
          disabled={pending}
          aria-label={`停止 ${work.threadAgentName} 的当前工作`}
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

function ThreadList({
  api,
  subscribe,
  canCreate,
}: {
  api: WorkspaceAPI;
  subscribe: SubscribeWorkspaceChanges;
  canCreate: boolean;
}) {
  const { snapshot: threads, error } = useLiveSnapshot(subscribe, 'threads', api.threads);

  return (
    <div className="thread-container">
      <div className="page-heading">
        <h1>Threads</h1>
        {canCreate && (
          <a className="button primary" href="#threads/new">
            新建 Thread
          </a>
        )}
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
          {threads.map((thread) => {
            const question = thread.closedAt ? undefined : thread.pendingQuestion;
            const preview = question ?? thread.lastPost;
            return (
              <li key={thread.id}>
                <a className="thread-link" href={threadURL(thread.id, question?.id)}>
                  <div className="thread-row-heading">
                    <h2>{thread.title}</h2>
                    <time dateTime={preview.createdAt}>{formatTime(preview.createdAt)}</time>
                  </div>
                  <span className="thread-project">{thread.projectName}</span>
                  <ThreadLabels thread={thread} />
                  <p className="thread-excerpt">
                    {question && <strong className="thread-pending">待处理</strong>}
                    {preview.excerpt}
                  </p>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function NewThread({
  api,
  projects,
  agents,
  routerAgent,
  draft,
  updateDraft,
  onCreated,
}: {
  api: WorkspaceAPI;
  projects: ProjectView[];
  agents: AgentView[];
  routerAgent: RouterAgentView;
  draft: NewThreadDraft;
  updateDraft: (update: (draft: NewThreadDraft) => NewThreadDraft) => void;
  onCreated: (id: string) => void;
}) {
  const submitting = useRef(false);
  const project = projects.find((item) => item.id === draft.projectId);
  const edit = (content: Partial<NewThreadDraft>) => updateDraft((current) => editDraft(current, content));
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || draft.pending) return;
    if (!draft.title.trim() || !draft.projectId || !draft.body.trim()) {
      updateDraft((current) => ({ ...current, error: '请填写标题、项目和首条 Post' }));
      return;
    }
    submitting.current = true;
    const clientId = draft.clientId ?? crypto.randomUUID();
    const mention = mentionInput(draft);
    const tags = parseTags(draft.tags);
    updateDraft((current) => ({ ...current, clientId, pending: true, error: '' }));
    try {
      const created = await api.createThread({
        clientId,
        title: draft.title.trim(),
        ...(tags.length ? { tags } : {}),
        projectId: draft.projectId,
        body: draft.body,
        ...(mention ? { mention } : {}),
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
            onChange={(event) => edit({ title: event.target.value })}
          />
          <label htmlFor="thread-project">项目</label>
          <select
            id="thread-project"
            name="projectId"
            value={draft.projectId}
            required
            onChange={(event) => edit({ projectId: event.target.value })}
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
          <TagsField id="thread-tags" text={draft.tags} onChange={(tags) => edit({ tags })} />
          <PostComposerField
            id="thread-body"
            label="首条 Post"
            rows={9}
            content={draft}
            canMention={Boolean(project)}
            agents={agents}
            routerAgent={routerAgent}
            onEdit={edit}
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

function ThreadManagement({
  api,
  thread,
  refresh,
}: {
  api: WorkspaceAPI;
  thread: ThreadView;
  refresh: () => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<{ title?: string; tags?: string } | null>(null);
  const [pending, setPending] = useState<'edit' | 'close' | 'reopen' | null>(null);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const savedTags = thread.tags?.join('\n') ?? '';
  const title = draft?.title ?? thread.title;
  const tags = draft?.tags ?? savedTags;
  const updatedTags = parseTags(tags);
  const changes: ThreadChanges = {};
  if (title.trim() !== thread.title) changes.title = title.trim();
  if (updatedTags.join('\n') !== savedTags) changes.tags = updatedTags;
  const canSave = Boolean(title.trim() && Object.keys(changes).length);

  const change = async (action: 'edit' | 'close' | 'reopen') => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(action);
    setError('');
    try {
      if (action === 'edit') {
        await api.updateThread(thread.id, changes);
        setDraft(null);
      } else if (action === 'close') {
        await api.closeThread(thread.id);
      } else {
        await api.reopenThread(thread.id);
      }
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      submitting.current = false;
      setPending(null);
    }
  };

  const statusAction = thread.closedAt ? 'reopen' : 'close';
  const statusLabel = thread.closedAt ? '重新打开 Thread' : '关闭 Thread';

  return (
    <>
      {draft === null ? (
        <div className="thread-actions">
          <button
            type="button"
            disabled={pending !== null}
            onClick={() => {
              setError('');
              setDraft({});
            }}
          >
            编辑 Thread
          </button>
          <button type="button" disabled={pending !== null} onClick={() => void change(statusAction)}>
            {pending === 'close' ? '关闭中…' : pending === 'reopen' ? '重新打开中…' : statusLabel}
          </button>
        </div>
      ) : (
        <form
          className="thread-edit"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void change('edit');
          }}
        >
          <fieldset disabled={pending !== null}>
            <label htmlFor="edit-thread-title">标题</label>
            <input
              id="edit-thread-title"
              value={title}
              required
              autoComplete="off"
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
            <TagsField id="edit-thread-tags" text={tags} onChange={(tags) => setDraft({ ...draft, tags })} />
            <div className="thread-actions">
              <button className="primary" type="submit" disabled={!canSave}>
                {pending === 'edit' ? '保存中…' : '保存'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraft(null);
                  setError('');
                }}
              >
                取消编辑
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function PostRevisionList({
  api,
  subscribe,
  threadId,
  postId,
}: {
  api: WorkspaceAPI;
  subscribe: SubscribeWorkspaceChanges;
  threadId: string;
  postId: string;
}) {
  const read = useCallback(
    (signal: AbortSignal) => api.postRevisions(threadId, postId, signal),
    [api, threadId, postId],
  );
  const { snapshot: revisions, error } = useLiveSnapshot(subscribe, { threadId }, read);

  return (
    <>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {revisions ? (
        <ol className="post-revision-list">
          {revisions.map((revision, index) => (
            <li key={index}>
              <div className="post-revision-heading">
                {index === 0 && <strong>原始版本</strong>}
                <span>{revision.author.name}</span>
                <time dateTime={revision.createdAt}>{formatTime(revision.createdAt)}</time>
              </div>
              <div className="post-body">
                <Markdown skipHtml>{revision.body}</Markdown>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        !error && (
          <p className="status" role="status">
            正在读取版本…
          </p>
        )
      )}
    </>
  );
}

function PostRevisionHistory({
  api,
  subscribe,
  post,
}: {
  api: WorkspaceAPI;
  subscribe: SubscribeWorkspaceChanges;
  post: PostView;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="post-revisions" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>由 {post.editedBy?.name ?? 'Christina'} 编辑</summary>
      {open && <PostRevisionList api={api} subscribe={subscribe} threadId={post.threadId} postId={post.id} />}
    </details>
  );
}

function ThreadPage({
  api,
  subscribe,
  id,
  postId,
  agents,
  routerAgent,
  draft,
  updateDraft,
}: {
  api: WorkspaceAPI;
  subscribe: SubscribeWorkspaceChanges;
  id: string;
  postId: string | undefined;
  agents: AgentView[];
  routerAgent: RouterAgentView | undefined;
  draft: PostDraft;
  updateDraft: UpdateDraft;
}) {
  const read = useCallback((signal: AbortSignal) => api.thread(id, signal), [api, id]);
  const { snapshot: detail, error, refresh } = useLiveSnapshot(subscribe, { threadId: id }, read);
  const queuedLabels = useMemo(() => queuedWorkLabels(detail), [detail]);
  const submitting = useRef(false);
  const { replyTo } = draft;
  const canReply = !detail?.thread.closedAt;
  const targetPostId = postId && detail?.posts.some((post) => post.id === postId) ? postId : undefined;

  useEffect(() => {
    if (targetPostId) focusPost(targetPostId);
  }, [targetPostId]);

  const answer = (post: PostView) => {
    updateDraft((current) =>
      current.replyTo?.id === post.id
        ? current
        : editDraft(current, { replyTo: { id: post.id, name: post.author.name }, mention: null }),
    );
    document.getElementById('post-body')?.focus();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!routerAgent || !canReply || submitting.current || draft.pending) return;
    if (!draft.body.trim()) {
      updateDraft((current) => ({ ...current, error: '请输入回复内容' }));
      return;
    }
    submitting.current = true;
    const clientId = draft.clientId ?? crypto.randomUUID();
    const submittedVersion = draft.version;
    updateDraft((current) => ({ ...current, clientId, pending: true, error: '' }));
    try {
      const mention = mentionInput(draft);
      await api.createPost(id, {
        clientId,
        body: draft.body,
        ...(replyTo ? { replyToPostId: replyTo.id } : mention ? { mention } : {}),
      });
      void refresh();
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

  const retryWorkspace = async (commandId: string) => {
    await api.retryWorkspace(id, commandId);
    await refresh();
  };

  const changeWork = async (workId: string, action: 'cancel' | 'stop') => {
    try {
      await (action === 'cancel' ? api.cancelWork : api.stopWork)(id, workId);
    } catch (cause) {
      void refresh();
      throw cause;
    }
    await refresh();
  };
  const workspaces = detail?.workspaces ?? [];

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
            <ThreadLabels thread={detail.thread} />
            {routerAgent && <ThreadManagement api={api} thread={detail.thread} refresh={refresh} />}
          </header>
          <section className="post-list" aria-label="Posts">
            {detail.posts.map((post: PostView, index) => {
              const { work, replyToPostId, mention } = post;
              const showMention =
                post.author.kind === 'user' ||
                (post.author.id === routerAgent?.id &&
                  (mention?.kind === 'registered_agent' || mention?.kind === 'thread_agent'));
              return (
                <article className="post" key={post.id} id={`post-${post.id}`} tabIndex={-1}>
                  <header className="post-heading">
                    <strong>{post.author.name}</strong>
                    <time dateTime={post.createdAt}>{formatTime(post.createdAt)}</time>
                  </header>
                  <div className="post-body">
                    {showMention &&
                      mention &&
                      (replyToPostId ? (
                        <a
                          className="post-mention"
                          href={threadURL(id, replyToPostId)}
                          onClick={(event) => followPostLink(event, replyToPostId)}
                        >
                          回答 @{mention.name}
                        </a>
                      ) : (
                        <span className="post-mention" aria-label={`提及 ${mention.name}`}>
                          @{mention.name}
                        </span>
                      ))}
                    <Markdown skipHtml>{post.body}</Markdown>
                  </div>
                  {post.editedAt && <PostRevisionHistory api={api} subscribe={subscribe} post={post} />}
                  {routerAgent && canReply && post.needsReply && (
                    <button type="button" className="answer-question" onClick={() => answer(post)}>
                      回答
                    </button>
                  )}
                  {index === 0 &&
                    workspaces.map((workspace) => (
                      <WorkspaceFeedback
                        key={workspace.nodeId}
                        workspace={workspace}
                        onRetry={routerAgent ? retryWorkspace : undefined}
                      />
                    ))}
                  {work && (
                    <WorkFeedback
                      work={work}
                      queuedLabel={queuedLabels.get(work.id) ?? ''}
                      onChange={routerAgent ? changeWork : undefined}
                    />
                  )}
                </article>
              );
            })}
          </section>
          {routerAgent && canReply && (
            <form className="post-composer" onSubmit={(event) => void submit(event)}>
              {replyTo && (
                <div className="selected-mention">
                  <a href={threadURL(id, replyTo.id)} onClick={(event) => followPostLink(event, replyTo.id)}>
                    回答 @{replyTo.name}
                  </a>
                  <button
                    type="button"
                    aria-label="移除回答目标"
                    onClick={() => {
                      updateDraft((current) => editDraft(current, { replyTo: null }));
                      document.getElementById('post-body')?.focus();
                    }}
                  >
                    ×
                  </button>
                </div>
              )}
              <PostComposerField
                id="post-body"
                label="回复"
                rows={6}
                content={draft}
                canMention={!replyTo}
                agents={agents}
                routerAgent={routerAgent}
                threadAgents={detail.threadAgents}
                onEdit={(content) => updateDraft((current) => editDraft(current, content))}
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
          )}
        </>
      )}
    </div>
  );
}

export function ThreadPages({
  api,
  subscribe,
  route,
  projects,
  agents,
  routerAgent,
}: {
  api: WorkspaceAPI;
  subscribe: SubscribeWorkspaceChanges;
  route: Route;
  projects: ProjectView[];
  agents: AgentView[];
  routerAgent: RouterAgentView | undefined;
}) {
  const [newDraft, setNewDraft] = useState<NewThreadDraft>({ ...emptyThreadDraft });
  const [postDrafts, setPostDrafts] = useState<Record<string, PostDraft>>({});
  if (route.kind === 'threads') return <ThreadList api={api} subscribe={subscribe} canCreate={Boolean(routerAgent)} />;
  if (route.kind === 'newThread')
    return routerAgent ? (
      <NewThread
        api={api}
        projects={projects}
        agents={agents}
        routerAgent={routerAgent}
        draft={newDraft}
        updateDraft={setNewDraft}
        onCreated={(id) => {
          if (currentRoute().kind === 'newThread') window.location.hash = threadURL(id);
        }}
      />
    ) : (
      <div className="thread-container">
        <a className="back-link" href="#threads">
          返回 Threads
        </a>
        <h1>新建 Thread</h1>
      </div>
    );
  if (route.kind === 'thread') {
    const id = route.id;
    return (
      <ThreadPage
        api={api}
        subscribe={subscribe}
        key={id}
        id={id}
        postId={route.postId}
        agents={agents}
        routerAgent={routerAgent}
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
