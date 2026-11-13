import { useEffect, useRef, useState } from 'react';
import { api, type AgentView, type ThreadMessage, type ThreadView } from './api.ts';
import { isActive } from './presentation.ts';
import { cachedThread, invalidateThread, loadThread, rememberThread } from './thread-cache.ts';

interface Props {
  projectId: string;
  taskId: string;
  agents: AgentView[];
  busy: boolean;
  canOpenReports: boolean;
  latestReportId: string | null;
  onSettled: (ready: boolean) => void;
  currentApprovalId?: string;
  onOpenReport: (runId: string) => void;
  onOpenPlan: () => void;
  onCancel: (runId: string) => Promise<boolean>;
  onReconcile: (runId: string) => Promise<boolean>;
}

function entryId(id: string): string {
  return `thread-entry-${id}`;
}

function excerpt(text: string): string {
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

const stateLabel: Record<ThreadMessage['state'], string> = {
  saved: '已记录',
  waiting: '等待回应',
  queued: '等待回应',
  dispatched: '正在启动',
  running: '正在回应',
  completed: '已回应',
  failed: '回应失败',
  cancelled: '已取消',
  unknown: '结果待核查',
};

export function TaskThread(props: Props) {
  const [thread, setThread] = useState<ThreadView | null>(() => cachedThread(props.projectId, props.taskId));
  const [loadError, setLoadError] = useState('');
  const [sendError, setSendError] = useState('');
  const [text, setText] = useState('');
  const [agentId, setAgentId] = useState('');
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState('');
  const alive = useRef(false);
  const mutation = useRef(false);
  const revision = useRef(0);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const pendingSend = useRef<{ clientId: string; text: string; agentId: string } | null>(null);
  const retryIds = useRef(new Map<string, string>());
  const composer = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    alive.current = true;
    let active = true;
    let loading = false;
    const load = async (): Promise<void> => {
      if (loading || mutation.current) return;
      loading = true;
      const version = revision.current;
      try {
        const next = await loadThread(props.projectId, props.taskId);
        if (active && version === revision.current) {
          setThread(next);
          setLoadError('');
          props.onSettled(true);
        }
      } catch (cause) {
        if (active && version === revision.current) {
          setLoadError(
            cause instanceof Error && cause.name === 'TimeoutError'
              ? '协作记录读取超时'
              : cause instanceof Error
                ? cause.message
                : '协作记录暂时无法更新',
          );
          props.onSettled(true);
        }
      } finally {
        loading = false;
      }
    };
    refresh.current = load;
    void load();
    const timer = setInterval(() => void load(), 1000);
    return () => {
      active = false;
      alive.current = false;
      clearInterval(timer);
      refresh.current = async () => {};
    };
  }, [props.projectId, props.taskId, props.onSettled]);

  const saveMessage = (message: ThreadMessage): void => {
    const current = cachedThread(props.projectId, props.taskId) ??
      thread ?? { projectId: props.projectId, taskId: props.taskId, messages: [], entries: [] };
    const messages = current.messages.some((item) => item.id === message.id)
      ? current.messages.map((item) => (item.id === message.id ? message : item))
      : [...current.messages, message];
    const entries = current.entries.some((entry) => entry.id === message.id)
      ? current.entries
      : [
          ...current.entries,
          {
            id: message.id,
            kind: 'message' as const,
            actor: message.actor,
            createdAt: message.createdAt,
            text: message.text,
          },
        ];
    const next = { ...current, messages, entries };
    rememberThread(next);
    if (alive.current) setThread(next);
  };

  const send = async (): Promise<void> => {
    const content = text.trim();
    if (!content || mutation.current || props.busy) return;
    if (pendingSend.current?.text !== content || pendingSend.current.agentId !== agentId) {
      pendingSend.current = { clientId: crypto.randomUUID(), text: content, agentId };
    }
    const request = pendingSend.current;
    mutation.current = true;
    invalidateThread(props.projectId, props.taskId);
    revision.current++;
    setSending(true);
    setSendError('');
    try {
      const message = await api.sendMessage(
        props.projectId,
        props.taskId,
        request.clientId,
        request.text,
        request.agentId || undefined,
      );
      saveMessage(message);
      if (!alive.current) return;
      setText('');
      pendingSend.current = null;
      composer.current?.focus();
    } catch (cause) {
      if (alive.current) setSendError(cause instanceof Error ? cause.message : '消息发送失败');
    } finally {
      mutation.current = false;
      revision.current++;
      if (alive.current) {
        setSending(false);
        void refresh.current();
      }
    }
  };

  const retry = async (messageId: string): Promise<void> => {
    if (mutation.current || props.busy) return;
    const clientId = retryIds.current.get(messageId) ?? crypto.randomUUID();
    retryIds.current.set(messageId, clientId);
    mutation.current = true;
    invalidateThread(props.projectId, props.taskId);
    revision.current++;
    setRetrying(messageId);
    setSendError('');
    try {
      const message = await api.retryMessage(props.projectId, props.taskId, messageId, clientId);
      saveMessage(message);
      if (!alive.current) return;
      retryIds.current.delete(messageId);
    } catch (cause) {
      if (alive.current) setSendError(cause instanceof Error ? cause.message : '重试失败');
    } finally {
      mutation.current = false;
      revision.current++;
      if (alive.current) {
        setRetrying('');
        void refresh.current();
      }
    }
  };

  const author = (id: string): string =>
    props.agents.find((agent) => agent.id === id || agent.role === id)?.name ??
    (id === 'human:local' ? '你' : id === 'control-plane' ? '系统' : id);
  const messages = new Map(thread?.messages.map((message) => [message.id, message]));
  const entries = new Map(thread?.entries.map((entry) => [entry.id, entry]));
  const disabled = props.busy || sending || retrying !== '';

  return (
    <section className="task-thread" aria-label="任务 Thread">
      <h4>协作记录</h4>
      {loadError && (
        <p className="thread-load-error" role="status">
          {loadError}，正在重试。
        </p>
      )}
      {thread && thread.entries.length === 0 && <p className="muted">在这里补充要求或向 Agent 提问。</p>}
      <ol className="thread-entries">
        {(thread?.entries ?? []).map((entry) => {
          const message = messages.get(entry.id);
          const attempt = message?.attempts.at(-1);
          const origin = entry.replyTo ? entries.get(entry.replyTo) : undefined;
          const contextEntryIds =
            entry.contextEntryIds ?? (message?.replyEntryId ? undefined : attempt?.contextEntryIds);
          const awaitingReconciliation =
            message?.state === 'unknown' || (!!attempt?.needsReconciliation && !isActive(attempt));
          return (
            <li key={entry.id} id={entryId(entry.id)} className={`thread-entry ${entry.kind}`} tabIndex={-1}>
              <div className="thread-entry-head">
                <strong>{author(entry.actor)}</strong>
                <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                {entry.kind === 'plan' && <span className="thread-kind">计划</span>}
                {entry.kind === 'report' && (
                  <span className="thread-kind">
                    {props.canOpenReports
                      ? entry.reportId === props.latestReportId
                        ? '当前交付'
                        : '历史交付'
                      : '计划报告'}
                  </span>
                )}
                {entry.kind === 'review' && <span className="thread-kind">人工决定</span>}
              </div>
              {entry.replyTo && (
                <a className="thread-reply" href={`#${encodeURIComponent(entryId(entry.replyTo))}`}>
                  回应：{origin ? excerpt(origin.text) : '原消息'}
                </a>
              )}
              {message?.agentId && <p className="thread-mention">@{author(message.agentId)}</p>}
              <p className="thread-entry-text">{entry.text}</p>
              {message && (
                <div className={`thread-message-status ${message.state}`}>
                  {message.replyEntryId ? (
                    <a href={`#${encodeURIComponent(entryId(message.replyEntryId))}`}>{stateLabel[message.state]}</a>
                  ) : (
                    <span>{stateLabel[message.state]}</span>
                  )}
                  {message.waitingReason && <span>{message.waitingReason}</span>}
                  {attempt?.error && !message.waitingReason && <span>{attempt.error}</span>}
                  {awaitingReconciliation && attempt && (
                    <button
                      type="button"
                      className="dependency-link"
                      disabled={disabled}
                      onClick={() => void props.onReconcile(attempt.id)}
                    >
                      核查回应结果
                    </button>
                  )}
                  {attempt && isActive(attempt) && !awaitingReconciliation && (
                    <button
                      type="button"
                      className="dependency-link"
                      disabled={disabled || !!attempt.cancellation}
                      onClick={() => void props.onCancel(attempt.id)}
                    >
                      {attempt.cancellation ? '正在确认取消' : attempt.state === 'queued' ? '撤回回应' : '取消回应'}
                    </button>
                  )}
                  {['failed', 'cancelled'].includes(message.state) && !awaitingReconciliation && (
                    <button
                      type="button"
                      className="dependency-link"
                      disabled={disabled}
                      onClick={() => void retry(message.id)}
                    >
                      {retrying === message.id ? '正在重试…' : '重试回应'}
                    </button>
                  )}
                </div>
              )}
              {props.canOpenReports && entry.reportId && entry.runId && (
                <button
                  type="button"
                  className="dependency-link thread-source"
                  onClick={() => props.onOpenReport(entry.runId!)}
                >
                  查看交付记录
                </button>
              )}
              {entry.kind === 'plan' && entry.approvalId && entry.approvalId === props.currentApprovalId && (
                <button type="button" className="dependency-link thread-source" onClick={props.onOpenPlan}>
                  查看待批计划
                </button>
              )}
              {(contextEntryIds?.length ?? 0) > 0 && (
                <details className="thread-context">
                  <summary>使用的背景 · {contextEntryIds!.length} 条</summary>
                  <ul>
                    {contextEntryIds!.map((id) => {
                      const context = entries.get(id);
                      return (
                        <li key={id}>
                          {context ? (
                            <a href={`#${encodeURIComponent(entryId(id))}`}>
                              {author(context.actor)}：{excerpt(context.text)}
                            </a>
                          ) : (
                            <span>{id}</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
              {message && message.attempts.length > 1 && (
                <details className="thread-context">
                  <summary>回应记录 · {message.attempts.length} 次</summary>
                  <ol>
                    {message.attempts.map((run, index) => (
                      <li key={run.id}>
                        第 {index + 1} 次 ·{' '}
                        {run.state === 'completed'
                          ? '已回应'
                          : run.state === 'failed'
                            ? '回应失败'
                            : run.state === 'cancelled'
                              ? '已取消'
                              : '处理中'}
                        {run.error && <p>{run.error}</p>}
                      </li>
                    ))}
                  </ol>
                </details>
              )}
              {(entry.runId || entry.approvalId || entry.reportId) && (
                <details className="thread-context">
                  <summary>来源记录</summary>
                  {entry.runId && (
                    <p>
                      执行：<code>{entry.runId}</code>
                    </p>
                  )}
                  {entry.approvalId && (
                    <p>
                      审批：<code>{entry.approvalId}</code>
                    </p>
                  )}
                  {entry.reportId && (
                    <p>
                      报告：<code>{entry.reportId}</code>
                    </p>
                  )}
                </details>
              )}
            </li>
          );
        })}
      </ol>
      <form
        className="thread-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={composer}
          aria-label="消息"
          placeholder="补充要求、提问或记录决定…"
          rows={3}
          value={text}
          disabled={sending}
          onChange={(event) => setText(event.target.value)}
        />
        <div className="thread-composer-actions">
          <select
            aria-label="@Agent"
            value={agentId}
            disabled={sending}
            onChange={(event) => setAgentId(event.target.value)}
          >
            <option value="">仅记录</option>
            {props.agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                @{agent.name}
              </option>
            ))}
          </select>
          <button type="submit" className="primary" disabled={disabled || !text.trim()}>
            {sending ? '正在发送…' : '发送'}
          </button>
        </div>
        {sendError && (
          <p className="thread-send-error" role="alert">
            {sendError}
          </p>
        )}
      </form>
    </section>
  );
}
