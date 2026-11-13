import { useCallback, useEffect, useRef, useState } from 'react';
import { api, COLUMNS, type AgentView, type BoardView, type CardView, type StateView } from './api.ts';
import { ApprovalBanner } from './ApprovalBanner.tsx';
import { CardDetail, type DetailOrigin } from './CardDetail.tsx';
import { prefetchThread } from './thread-cache.ts';
import { blockedDependencies, elapsed, feedbackNote, isActive, ownerName, runLabel } from './presentation.ts';

export function App() {
  const [state, setState] = useState<StateView | null>(null);
  const [connected, setConnected] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [board, setBoard] = useState<BoardView | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detailOrigin, setDetailOrigin] = useState<DetailOrigin | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [boardError, setBoardError] = useState(false);
  const [draft, setDraft] = useState('');
  const [description, setDescription] = useState('');
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [mobileColumn, setMobileColumn] = useState<CardView['status']>('todo');
  const boardRef = useRef<HTMLElement>(null);
  const descriptionRef = useRef<HTMLDetailsElement>(null);
  const updating = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    let alive = true;
    let loading = false;
    const load = async (): Promise<void> => {
      if (loading) return;
      loading = true;
      try {
        const next = await api.state();
        if (!alive) return;
        setState(next);
        setConnected(true);
        setProjectId((current) => current ?? next.projects[0]?.id ?? null);
      } catch {
        if (alive) setConnected(false);
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (projectId === null) return;
    let alive = true;
    let loading = false;
    const load = async (): Promise<void> => {
      if (loading || updating.current) return;
      loading = true;
      const currentRevision = revision.current;
      try {
        const [next, directory] = await Promise.all([api.board(projectId), api.agents(projectId)]);
        if (alive && currentRevision === revision.current) {
          setBoard(next);
          setAgents(directory);
          setBoardError(false);
        }
      } catch {
        if (alive && currentRevision === revision.current) setBoardError(true);
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [projectId]);

  const act = useCallback(
    async (fn: () => Promise<unknown>): Promise<boolean> => {
      if (projectId === null || updating.current) return false;
      updating.current = true;
      revision.current += 1;
      setBusy(true);
      setError(null);
      try {
        await fn();
        setBoard(await api.board(projectId));
        setBoardError(false);
        return true;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        updating.current = false;
        revision.current += 1;
        setBusy(false);
      }
    },
    [projectId],
  );

  const switchProject = (id: string): void => {
    if (id === projectId) return;
    revision.current += 1;
    setProjectId(id);
    setSelected(null);
    setDetailOrigin(null);
    setBoard(null);
    setAgents([]);
    setBoardError(false);
    setError(null);
    setDraft('');
    setDescription('');
    setMobileColumn('todo');
    boardRef.current?.scrollTo({ left: 0 });
  };
  const createProject = async (): Promise<void> => {
    const name = window.prompt('项目名称')?.trim();
    if (!name || updating.current) return;
    updating.current = true;
    setBusy(true);
    setError(null);
    try {
      const created = await api.createProject(name);
      setState(await api.state());
      switchProject(created.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      updating.current = false;
      setBusy(false);
    }
  };
  const project = state?.projects.find((item) => item.id === projectId) ?? null;
  const cards = board?.cards ?? [];
  const approvals = board?.approvals ?? [];
  const selectedCard = cards.find((card) => card.id === selected) ?? null;
  const disabled = busy || !connected || boardError;
  const openCard = (id: string, trigger?: HTMLElement): void => {
    prefetchThread(projectId!, id);
    const source =
      trigger ?? [...document.querySelectorAll<HTMLElement>('.board .card')].find((card) => card.dataset.taskId === id);
    const rect = source?.getBoundingClientRect();
    setDetailOrigin(
      rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right > 0 &&
        rect.bottom > 0 &&
        rect.left < window.innerWidth &&
        rect.top < window.innerHeight
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : null,
    );
    setSelected(id);
    setError(null);
  };
  const nodeReady = (id: string): boolean => state?.nodes.some((node) => node.id === id && node.ready) ?? false;
  const ready = agents.length > 0 && agents.every((agent) => nodeReady(agent.nodeId));
  const connectionText = !connected ? (state === null ? '正在连接…' : '连接已断开') : ready ? '执行就绪' : '执行未就绪';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">Tina</div>
        <nav className="projects" aria-label="项目">
          {(state?.projects ?? []).map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={busy}
              className={item.id === projectId ? 'tab active' : 'tab'}
              aria-current={item.id === projectId ? 'page' : undefined}
              onClick={() => switchProject(item.id)}
            >
              {item.name}
            </button>
          ))}
          <button type="button" className="tab" disabled={busy || !connected} onClick={() => void createProject()}>
            ＋项目
          </button>
        </nav>
        <details className="connection">
          <summary className={ready && connected ? 'status online' : 'status offline'}>{connectionText}</summary>
          <div className="connection-panel">
            <p>{connected ? '控制面已连接' : '显示上次记录，正在重新连接'}</p>
            {agents.map((agent) => (
              <p key={agent.id}>
                {agent.name} · {state?.nodes.find((node) => node.id === agent.nodeId)?.name ?? '未绑定节点'} ·{' '}
                {nodeReady(agent.nodeId) ? '就绪' : '未就绪'}
              </p>
            ))}
            {state && <p className="muted">Tina {state.version}</p>}
          </div>
        </details>
      </header>
      {selectedCard === null && error && (
        <div className="banner error" role="alert">
          {error}
        </div>
      )}
      {boardError && selectedCard === null && (
        <div className="banner error" role="alert">
          看板暂时无法更新，正在重试。
        </div>
      )}
      {approvals.length > 0 && (
        <section className="approvals" aria-label="待批计划">
          {approvals.map((approval) => (
            <ApprovalBanner
              key={approval.id}
              approval={approval}
              busy={disabled}
              onOpenTask={() => openCard(approval.taskId!)}
              onDecide={(decision, note) => act(() => api.decidePlan(projectId!, approval.id, decision, note))}
            />
          ))}
        </section>
      )}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          const title = draft.trim();
          if (!title) return;
          void act(async () => {
            await api.createCard(projectId!, title, description.trim());
            setDraft('');
            setDescription('');
            if (descriptionRef.current) descriptionRef.current.open = false;
          });
        }}
      >
        <div className="composer-main">
          <input
            aria-label="任务标题"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={project === null ? '先创建一个项目' : `在「${project.name}」建一张卡`}
            disabled={project === null || disabled}
          />
          <button type="submit" disabled={project === null || disabled || !draft.trim()}>
            建卡
          </button>
        </div>
        {project && (
          <details ref={descriptionRef} className="composer-description">
            <summary>补充说明</summary>
            <textarea
              aria-label="任务说明"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={3}
              disabled={disabled}
            />
          </details>
        )}
      </form>
      <nav className="column-tabs" aria-label="看板状态">
        {COLUMNS.map((column) => (
          <button
            key={column.key}
            type="button"
            className={column.key === mobileColumn ? 'active' : ''}
            aria-current={column.key === mobileColumn ? 'true' : undefined}
            aria-controls={`column-${column.key}`}
            onClick={() => {
              setMobileColumn(column.key);
              const section = document.getElementById(`column-${column.key}`);
              const container = boardRef.current;
              if (section && container)
                container.scrollTo({
                  left:
                    section.getBoundingClientRect().left -
                    container.getBoundingClientRect().left +
                    container.scrollLeft,
                  behavior: 'smooth',
                });
            }}
          >
            {column.label}
            <span className="count">{cards.filter((card) => card.status === column.key).length}</span>
          </button>
        ))}
      </nav>
      <main
        className="board"
        ref={boardRef}
        aria-label="任务看板"
        onScroll={(event) => {
          const container = event.currentTarget;
          const closest = COLUMNS.reduce(
            (best, column) => {
              const distance = Math.abs(
                (document.getElementById(`column-${column.key}`)?.getBoundingClientRect().left ?? 0) -
                  container.getBoundingClientRect().left,
              );
              return distance < best.distance ? { key: column.key, distance } : best;
            },
            { key: 'todo' as CardView['status'], distance: Infinity },
          );
          setMobileColumn(closest.key);
        }}
      >
        {COLUMNS.map((column) => (
          <section
            key={column.key}
            id={`column-${column.key}`}
            className="column"
            aria-labelledby={`heading-${column.key}`}
          >
            <h2 id={`heading-${column.key}`}>
              {column.label}
              <span className="count">{cards.filter((card) => card.status === column.key).length}</span>
            </h2>
            {cards
              .filter((card) => card.status === column.key)
              .map((card) => {
                const blockers = blockedDependencies(card, cards);
                const active = card.runs.find(isActive);
                const pendingPlan = approvals.some((item) => item.taskId === card.id);
                const note = feedbackNote(card);
                const attention =
                  card.status === 'review' || pendingPlan || card.runs.some((run) => run.needsReconciliation);
                return (
                  <button
                    key={card.id}
                    type="button"
                    className={card.id === selected ? 'card selected' : 'card'}
                    data-task-id={card.id}
                    onPointerEnter={() => prefetchThread(projectId!, card.id)}
                    onFocus={() => prefetchThread(projectId!, card.id)}
                    onClick={(event) => openCard(card.id, event.currentTarget)}
                  >
                    <span className="card-top">
                      <span className="card-title">{card.title}</span>
                      {attention && (
                        <span className="attention-dot" role="img" aria-label="需要处理" title="需要处理" />
                      )}
                    </span>
                    <span className="card-meta">
                      <span className="assignee">{ownerName(card, agents)}</span>
                      {active?.startedAt && <time dateTime={active.startedAt}>{elapsed(active.startedAt)}</time>}
                    </span>
                    {active && active.state !== 'running' && (
                      <span className="card-note">{runLabel(active.state)}</span>
                    )}
                    {!active && card.runs.at(-1)?.state === 'failed' && <span className="card-blocker">执行失败</span>}
                    {pendingPlan && <span className="card-note">计划待批</span>}
                    {blockers.length > 0 && (
                      <span className="card-blocker">等待 {blockers.map((item) => item.title).join('、')} 验收</span>
                    )}
                    {!active && note && card.status === 'todo' && !pendingPlan && (
                      <span className="card-note">退回：{note}</span>
                    )}
                    {!active &&
                      (card.status === 'review' || !note) &&
                      card.latestReport?.state === 'blocked' &&
                      card.status !== 'done' && <span className="card-blocker">{card.latestReport.summary}</span>}
                    {card.runs.some((run) => run.needsReconciliation) && (
                      <span className="card-blocker">执行结果待核查</span>
                    )}
                  </button>
                );
              })}
          </section>
        ))}
      </main>
      {board && cards.length === 0 && <p className="empty-project">写下一件要做的事，创建第一张卡。</p>}
      {!board && project && !boardError && (
        <p className="empty-project" role="status">
          正在加载看板…
        </p>
      )}
      {selectedCard && (
        <CardDetail
          key={selectedCard.id}
          card={selectedCard}
          origin={detailOrigin}
          cards={cards}
          projectId={projectId!}
          agents={agents}
          nodes={state?.nodes ?? []}
          approval={approvals.find((item) => item.taskId === selectedCard.id) ?? null}
          busy={disabled}
          error={error ?? (boardError ? '看板暂时无法更新，正在重试。' : null)}
          onClose={() => setSelected(null)}
          onOpenCard={openCard}
          onPlan={() => act(() => api.requestPlan(projectId!, selectedCard.id))}
          onDecidePlan={(id, decision, note) => act(() => api.decidePlan(projectId!, id, decision, note))}
          onDispatch={(resume) => act(() => api.dispatch(projectId!, selectedCard.id, resume))}
          onAssign={(id) => act(() => api.assign(projectId!, selectedCard.id, id))}
          onCancel={(id) => act(() => api.cancel(projectId!, id))}
          onReconcile={(id) => act(() => api.reconcile(projectId!, id))}
          onReview={(reportId, decision, note) =>
            act(() => api.review(projectId!, selectedCard.id, reportId, decision, note))
          }
        />
      )}
    </div>
  );
}
