import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  api,
  COLUMNS,
  type AgentView,
  type ApprovalView,
  type CardView,
  type ReportView,
  type StateView,
} from './api.ts';
import { ApprovalBanner, FeedbackForm } from './ApprovalBanner.tsx';
import { TaskThread } from './TaskThread.tsx';
import { Delivery } from './Delivery.tsx';
import { cachedThread } from './thread-cache.ts';
import {
  blockedDependencies,
  elapsed,
  feedbackNote,
  isActive,
  ownerName,
  reportLabel,
  runLabel,
} from './presentation.ts';

export interface DetailOrigin {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Props {
  card: CardView;
  origin: DetailOrigin | null;
  cards: CardView[];
  projectId: string;
  agents: AgentView[];
  nodes: StateView['nodes'];
  approval: ApprovalView | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onOpenCard: (id: string) => void;
  onPlan: () => Promise<boolean>;
  onDecidePlan: (id: string, decision: 'approved' | 'rejected', note?: string) => Promise<boolean>;
  onDispatch: (resume?: string) => Promise<boolean>;
  onAssign: (id: string) => Promise<boolean>;
  onCancel: (id: string) => Promise<boolean>;
  onReconcile: (id: string) => Promise<boolean>;
  onReview: (reportId: string, decision: 'approved' | 'rejected', note?: string) => Promise<boolean>;
}

export function CardDetail(props: Props) {
  const { card, busy, onClose, origin } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [historyId, setHistoryId] = useState('');
  const [history, setHistory] = useState<{ id: string; report: ReportView | null } | null>(null);
  const [historyError, setHistoryError] = useState('');
  const [rejectReportId, setRejectReportId] = useState('');
  const [initialThread] = useState(() => cachedThread(props.projectId, card.id));
  const [threadReady, setThreadReady] = useState(Boolean(initialThread));
  const [openingDone, setOpeningDone] = useState(false);
  const contentReady = Boolean(initialThread) || (threadReady && openingDone);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    let active = true;
    setOpeningDone(false);
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.showModal();
    const target = dialog.getBoundingClientRect();
    const transform = origin
      ? `translate(${origin.left + origin.width / 2 - target.left - target.width / 2}px, ${origin.top + origin.height / 2 - target.top - target.height / 2}px) scale(${origin.width / target.width}, ${origin.height / target.height})`
      : 'scale(0.98)';
    const opening = dialog.animate(
      [
        { transform, opacity: 0.2 },
        { transform: 'translate(0, 0) scale(1)', opacity: 1 },
      ],
      { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'backwards' },
    );
    void opening.finished.then(
      () => {
        if (active) setOpeningDone(true);
      },
      () => {},
    );
    return () => {
      active = false;
      opening.cancel();
      dialog.close();
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus({ preventScroll: true });
    };
  }, [origin]);
  useEffect(() => {
    if (!historyId) return;
    let alive = true;
    setHistory(null);
    setHistoryError('');
    void api
      .run(props.projectId, historyId)
      .then((value) => {
        if (alive) setHistory({ id: historyId, report: value.report });
      })
      .catch((error: unknown) => {
        if (alive) setHistoryError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      alive = false;
    };
  }, [historyId, props.projectId]);

  const viewingHistory = historyId !== '';
  const report = viewingHistory ? (history?.id === historyId ? history.report : null) : card.latestReport;
  const active = card.runs.find(isActive);
  const unresolved = card.runs.filter((run) => run.needsReconciliation);
  const dependencies = blockedDependencies(card, props.cards);
  const canPlan = card.kind === 'demand' && !card.planApproved && !active && !props.approval && unresolved.length === 0;
  const canDispatch =
    card.kind === 'task' && card.planApproved && card.status !== 'done' && !active && unresolved.length === 0;
  const canReview = !viewingHistory && card.kind === 'task' && card.status === 'review' && !active && report !== null;
  const latest = card.runs.at(-1);
  const note = feedbackNote(card);
  const rejectedReport =
    card.latestReview?.state === 'rejected' && card.latestReview.payload.reportId === card.latestReport?.id;
  const assignee = props.agents.find((agent) => agent.id === card.assigneeId);
  const canResume =
    canDispatch &&
    latest?.handle &&
    latest.agentId === assignee?.id &&
    latest.handle.engineId === assignee.engineId &&
    latest.handle.metadata?.resume !== 'false';

  return (
    <dialog
      ref={dialogRef}
      className="detail"
      aria-labelledby="detail-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          onClose();
      }}
    >
      <header className="detail-header">
        <h3 id="detail-title">{card.title}</h3>
        <button
          type="button"
          className="ghost detail-close"
          aria-label="关闭任务详情"
          title="关闭任务详情"
          onClick={onClose}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
            <path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
        </button>
      </header>
      <div
        className="detail-body"
        data-ready={contentReady}
        data-cached={Boolean(initialThread)}
        aria-busy={!threadReady}
      >
        {!contentReady && openingDone && !threadReady && (
          <div className="detail-skeleton" role="status" aria-label="正在读取任务内容">
            <span />
            <span />
            <span />
            <span />
          </div>
        )}
        <div className="detail-content" inert={!contentReady} aria-hidden={!contentReady}>
          <p className="detail-status">
            {COLUMNS.find((column) => column.key === card.status)?.label} · {ownerName(card, props.agents)}
          </p>
          {props.error && (
            <p className="banner error" role="alert">
              {props.error}
            </p>
          )}
          {active && (
            <section className="execution-status" aria-label="当前执行">
              <div className="run-head">
                <span className={`pill ${active.state}`}>{runLabel(active.state)}</span>
                {active.startedAt && <span className="muted">{elapsed(active.startedAt)}</span>}
              </div>
              {active.cancellation && <p className="muted">正在确认取消结果</p>}
              <div className="run-actions">
                <button
                  type="button"
                  disabled={busy || !!active.cancellation}
                  onClick={() => void props.onCancel(active.id)}
                >
                  {active.state === 'queued' ? '撤回排队' : '请求取消'}
                </button>
              </div>
            </section>
          )}
          {unresolved.map((run) => (
            <section key={run.id} className="banner error">
              <p>{run.diagnostic || '执行或清理结果尚未确认，请核查工作目录和外部状态。'}</p>
              <button type="button" disabled={busy} onClick={() => void props.onReconcile(run.id)}>
                核查执行结果
              </button>
            </section>
          ))}
          {!active && latest?.state === 'failed' && card.kind === 'demand' && !props.approval && (
            <p className="banner error" role="alert">
              {latest.error || '拆分任务未能完成，请查看执行记录。'}
            </p>
          )}
          {dependencies.length > 0 && (
            <ul className="dependency-list">
              {dependencies.map((dep) => (
                <li key={dep.id}>
                  等待{' '}
                  <button
                    type="button"
                    className="dependency-link"
                    disabled={busy}
                    onClick={() => props.onOpenCard(dep.id)}
                  >
                    {dep.title}
                  </button>{' '}
                  验收
                </li>
              ))}
            </ul>
          )}
          <TaskThread
            projectId={props.projectId}
            taskId={card.id}
            agents={props.agents}
            busy={busy}
            canOpenReports={card.kind === 'task'}
            latestReportId={card.latestReport?.id ?? null}
            onSettled={setThreadReady}
            {...(props.approval ? { currentApprovalId: props.approval.id } : {})}
            onOpenReport={(runId) => {
              setHistoryId(runId === card.latestReport?.runId ? '' : runId);
              setRejectReportId('');
              requestAnimationFrame(() => document.getElementById(`task-report-${card.id}`)?.scrollIntoView());
            }}
            onOpenPlan={() => document.getElementById(`task-plan-${card.id}`)?.scrollIntoView()}
            onCancel={props.onCancel}
            onReconcile={props.onReconcile}
          />
          {note && !viewingHistory && (
            <section className="feedback" aria-label="修改意见">
              <strong>{card.kind === 'demand' || rejectedReport ? '修改意见' : '本次修改要求'}</strong>
              <p>{note}</p>
            </section>
          )}
          {props.approval && (
            <div id={`task-plan-${card.id}`}>
              <ApprovalBanner
                key={props.approval.id}
                approval={props.approval}
                busy={busy}
                onDecide={(decision, feedback) => props.onDecidePlan(props.approval!.id, decision, feedback)}
              />
            </div>
          )}

          {card.kind === 'task' && (card.runs.length > 0 || report) && (
            <section id={`task-report-${card.id}`} aria-label="交付报告">
              <div className="report-head">
                <h4>{viewingHistory ? '历史报告' : '当前交付'}</h4>
                {card.runs.length > 1 && (
                  <select
                    aria-label="报告版本"
                    value={historyId}
                    onChange={(event) => {
                      setHistoryId(event.target.value);
                      setRejectReportId('');
                      setHistoryError('');
                    }}
                  >
                    <option value="">当前报告</option>
                    {card.runs.slice(0, -1).map((run, index) => (
                      <option key={run.id} value={run.id}>
                        第 {index + 1} 次 · {runLabel(run.state)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {historyError && (
                <p className="banner error" role="alert">
                  {historyError}
                </p>
              )}
              {report ? (
                <Report report={report} projectId={props.projectId} />
              ) : (
                <p className="muted" role="status">
                  {viewingHistory && !historyError && history?.id !== historyId
                    ? '正在加载报告…'
                    : active
                      ? '执行结束后交付报告。'
                      : '此次执行没有报告。'}
                </p>
              )}
              {viewingHistory && (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setHistoryId('');
                    setHistoryError('');
                  }}
                >
                  返回当前报告
                </button>
              )}
            </section>
          )}

          {!viewingHistory && (
            <div className="detail-actions">
              {canPlan && (
                <button type="button" className="primary" disabled={busy} onClick={() => void props.onPlan()}>
                  {note ? '重新拆分任务' : '拆分任务'}
                </button>
              )}
              {canReview && report && (
                <>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || rejectReportId === report.id}
                    onClick={() => void props.onReview(report.id, 'approved')}
                  >
                    验收通过
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy || rejectReportId === report.id}
                    onClick={() => setRejectReportId(report.id)}
                  >
                    打回
                  </button>
                </>
              )}
              {canDispatch && !canReview && (
                <button
                  type="button"
                  className="primary"
                  disabled={busy || dependencies.length > 0}
                  onClick={() => void props.onDispatch()}
                >
                  {rejectedReport ? '按修改意见重做' : card.runs.length > 0 ? '重新执行' : '开始执行'}
                </button>
              )}
              {canDispatch && (canReview || canResume) && (
                <details className="retry-options">
                  <summary>其他执行方式</summary>
                  {canReview && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy || dependencies.length > 0}
                      onClick={() => void props.onDispatch()}
                    >
                      重新执行
                    </button>
                  )}
                  {canResume && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy || dependencies.length > 0}
                      onClick={() => void props.onDispatch(latest.id)}
                    >
                      恢复会话继续执行
                    </button>
                  )}
                </details>
              )}
            </div>
          )}
          {canReview && report && rejectReportId === report.id && (
            <FeedbackForm
              key={report.id}
              id={`review-note-${card.id}`}
              busy={busy}
              onCancel={() => setRejectReportId('')}
              onSubmit={async (feedback) => {
                const saved = await props.onReview(report.id, 'rejected', feedback);
                if (saved) setRejectReportId('');
                return saved;
              }}
            />
          )}
          <details className="task-context" open={card.runs.length === 0}>
            <summary>任务要求与负责人</summary>
            {card.description && <pre className="description">{card.description}</pre>}
            {card.kind === 'task' && (
              <label>
                负责人
                <select
                  aria-label="执行 Agent"
                  disabled={busy || !!active}
                  value={card.assigneeId ?? ''}
                  onChange={(event) => void props.onAssign(event.target.value)}
                >
                  {!props.agents.some((agent) => agent.id === card.assigneeId) && (
                    <option value={card.assigneeId ?? ''}>{card.assigneeId ?? '选择负责人'}</option>
                  )}
                  {props.agents
                    .filter((agent) => agent.role === 'worker')
                    .map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name} ·{' '}
                        {props.nodes.some((node) => node.id === agent.nodeId && node.ready) ? '就绪' : '未就绪'}
                      </option>
                    ))}
                </select>
              </label>
            )}
          </details>
          {card.runs.length > 0 && (
            <details className="execution-history">
              <summary>执行记录 · {card.runs.length}</summary>
              <ol className="runs">
                {card.runs.map((run, index) => (
                  <li key={run.id}>
                    <div className="run-head">
                      <strong>第 {index + 1} 次</strong>
                      <span className={`pill ${run.state}`}>{runLabel(run.state)}</span>
                    </div>
                    {(run.startedAt || run.endedAt) && (
                      <p className="run-meta">
                        {run.startedAt ? new Date(run.startedAt).toLocaleString() : '未开始'}
                        {run.endedAt && ` → ${new Date(run.endedAt).toLocaleString()}`}
                      </p>
                    )}
                    {run.error && <p>{run.error}</p>}
                    <details className="diagnostics">
                      <summary>诊断信息</summary>
                      <p>
                        执行：<code>{run.id}</code>
                      </p>
                      <p>
                        节点：<code>{run.nodeId}</code>
                      </p>
                      {run.cancellation && (
                        <p>
                          取消状态：{run.cancellation.state} · {run.cancellation.admission ?? '等待回执'}
                        </p>
                      )}
                      {run.stop && (
                        <p>
                          停止方式：{run.stop.mode} · 主进程：{run.stop.root} · 工具进程：{run.stop.workload} ·{' '}
                          {run.stop.sessionUsable ? '会话可继续' : '续跑需恢复会话'}
                        </p>
                      )}
                      {run.stop?.detail && <p>{run.stop.detail}</p>}
                    </details>
                  </li>
                ))}
              </ol>
            </details>
          )}
          <details className="diagnostics">
            <summary>任务标识</summary>
            <code>{card.id}</code>
          </details>
        </div>
      </div>
    </dialog>
  );
}

function Report({ report, projectId }: { report: ReportView; projectId: string }) {
  return (
    <div className="report">
      <div>
        <span className={`pill ${report.state}`}>{reportLabel(report.state)}</span>
        {report.generated && <span className="muted"> · 系统生成</span>}
      </div>
      <p className="report-summary">{report.summary}</p>
      {report.blockers.length > 0 && (
        <>
          <h5>阻塞</h5>
          <ul>
            {report.blockers.map((item, index) => (
              <li key={index}>{describe(item)}</li>
            ))}
          </ul>
        </>
      )}
      {report.decisions.length > 0 && (
        <>
          <h5>执行判断</h5>
          <ul>
            {report.decisions.map((item, index) => (
              <li key={index}>{describe(item)}</li>
            ))}
          </ul>
        </>
      )}
      {report.delivery && <Delivery delivery={report.delivery} projectId={projectId} runId={report.runId} />}
      {report.artifacts.length > 0 && (
        <>
          <h5>产物</h5>
          <ul>
            {report.artifacts.map((item, index) => (
              <li key={index}>{describeArtifact(item)}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function describe(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
}

function describeArtifact(item: unknown): string {
  if (typeof item === 'object' && item !== null) {
    const artifact = item as { path?: unknown; note?: unknown };
    const artifactPath = typeof artifact.path === 'string' ? artifact.path : describe(item);
    return typeof artifact.note === 'string' ? `${artifactPath} — ${artifact.note}` : artifactPath;
  }
  return describe(item);
}
