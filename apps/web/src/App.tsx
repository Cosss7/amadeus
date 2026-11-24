import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentView, EngineView, ProjectView, StateView, WorkspaceAPI } from './api.ts';
import { ProjectForm, Projects } from './Projects.tsx';
import { ThreadPages } from './Threads.tsx';
import { currentRoute, type Route } from './thread-route.ts';

interface Directory {
  state: StateView;
  engines: EngineView[];
  agents: AgentView[];
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function EngineStatus({ engine }: { engine: EngineView | undefined }) {
  return (
    <span className={`status ${engine?.available ? 'available' : ''}`}>
      {engine?.available ? '可用' : engine?.reason || '引擎不可用'}
    </span>
  );
}

function AgentForm({
  api,
  engines,
  nodeId,
  onCreated,
}: {
  api: WorkspaceAPI;
  engines: EngineView[];
  nodeId: string;
  onCreated: (agent: AgentView) => void;
}) {
  const initialEngine = engines.find((engine) => engine.id === 'dsh') ?? engines[0];
  const [engineId, setEngineId] = useState(initialEngine?.id ?? '');
  const [name, setName] = useState(initialEngine?.defaultName ?? '');
  const [model, setModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const engine = engines.find((item) => item.id === engineId);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !nodeId) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const options: Record<string, unknown> = {};
      if (engineId === 'dsh') {
        if (reasoningEffort.trim()) options.reasoningEffort = reasoningEffort.trim();
        if (maxTokens.trim()) {
          const value = Number(maxTokens);
          if (!Number.isSafeInteger(value) || value <= 0) throw new Error('最大输出 Token 必须是正整数');
          options.maxTokens = value;
        }
      }
      const agent = await api.createAgent({
        name: name.trim(),
        engineId,
        nodeId,
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(Object.keys(options).length ? { options } : {}),
      });
      onCreated(agent);
      setName('');
      setModel('');
      setReasoningEffort('');
      setMaxTokens('');
      setNotice(`已注册 ${agent.name}`);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <form className="create-form" onSubmit={(event) => void submit(event)}>
      <h2>注册 Agent</h2>
      <fieldset disabled={saving}>
        <label htmlFor="agent-engine">引擎</label>
        <select
          id="agent-engine"
          name="engineId"
          value={engineId}
          required
          onChange={(event) => {
            const next = engines.find((item) => item.id === event.target.value);
            if (!name || name === engine?.defaultName) setName(next?.defaultName ?? '');
            setEngineId(event.target.value);
            setModel('');
            setReasoningEffort('');
            setMaxTokens('');
            setError('');
            setNotice('');
          }}
        >
          {engines.map((item) => (
            <option key={item.id} value={item.id}>
              {item.id}
            </option>
          ))}
        </select>
        {engine && (
          <div className="field-status">
            <EngineStatus engine={engine} />
          </div>
        )}
        <label htmlFor="agent-name">注册名</label>
        <input
          id="agent-name"
          name="name"
          value={name}
          required
          maxLength={64}
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
        />
        <details>
          <summary>模型与选项</summary>
          <label htmlFor="agent-model">模型</label>
          <input
            id="agent-model"
            name="model"
            value={model}
            placeholder="引擎默认"
            autoComplete="off"
            onChange={(event) => setModel(event.target.value)}
          />
          {engineId === 'dsh' && (
            <>
              <label htmlFor="agent-reasoning">推理强度</label>
              <input
                id="agent-reasoning"
                name="reasoningEffort"
                value={reasoningEffort}
                placeholder="引擎默认"
                autoComplete="off"
                onChange={(event) => setReasoningEffort(event.target.value)}
              />
              <label htmlFor="agent-max-tokens">最大输出 Token</label>
              <input
                id="agent-max-tokens"
                name="maxTokens"
                type="number"
                min="1"
                step="1"
                value={maxTokens}
                placeholder="引擎默认"
                onChange={(event) => setMaxTokens(event.target.value)}
              />
            </>
          )}
        </details>
        <button className="primary" type="submit" disabled={!nodeId || !engine}>
          {saving ? '保存中…' : '注册 Agent'}
        </button>
      </fieldset>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
    </form>
  );
}

function Agents({ agents, engines }: { agents: AgentView[]; engines: EngineView[] }) {
  if (!agents.length) return <p className="empty">还没有注册 Agent</p>;
  return (
    <div className="table-scroll">
      <table className="agents-table">
        <thead>
          <tr>
            <th>注册名</th>
            <th>引擎</th>
            <th>配置</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => {
            const engine = engines.find((item) => item.id === agent.engineId);
            return (
              <tr key={agent.id}>
                <td className="name-cell">{agent.name}</td>
                <td>{agent.engineId}</td>
                <td>
                  <span>{agent.model || '引擎默认'}</span>
                  {Object.entries(agent.options ?? {}).map(([key, value]) => (
                    <span className="option-value" key={key}>
                      {key}: {String(value)}
                    </span>
                  ))}
                </td>
                <td>
                  <EngineStatus engine={engine} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function App({ api }: { api: WorkspaceAPI }) {
  const [route, setRoute] = useState<Route>(currentRoute);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const revision = useRef(0);

  useEffect(() => {
    const changePage = () => setRoute(currentRoute());
    window.addEventListener('hashchange', changePage);
    return () => window.removeEventListener('hashchange', changePage);
  }, []);

  useEffect(() => {
    let active = true;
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
        const [state, engines, agents] = await Promise.all([
          api.state(requestController.signal),
          api.engines(requestController.signal),
          api.agents(requestController.signal),
        ]);
        if (active && startedAtRevision === revision.current) {
          setDirectory({ state, engines, agents });
          setConnectionError('');
        }
      } catch (cause) {
        if (active && startedAtRevision === revision.current) setConnectionError(errorMessage(cause));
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

  const agentCreated = (agent: AgentView) => {
    revision.current++;
    setDirectory(
      (current) => current && { ...current, agents: [...current.agents.filter((item) => item.id !== agent.id), agent] },
    );
  };
  const projectCreated = (project: ProjectView) => {
    revision.current++;
    setDirectory(
      (current) =>
        current && {
          ...current,
          state: {
            ...current.state,
            projects: [...current.state.projects.filter((item) => item.id !== project.id), project],
          },
        },
    );
  };
  const settingsPage = route.kind === 'projects' || route.kind === 'agents' ? route.kind : null;
  const threadSection = route.kind === 'threads' || route.kind === 'newThread' || route.kind === 'thread';

  return (
    <div className="app">
      <header className="app-header">
        <a href="#threads" className="brand">
          Amadeus
        </a>
        <nav aria-label="主导航">
          <a href="#threads" aria-current={threadSection ? 'page' : undefined}>
            Threads
          </a>
          <a href="#projects" aria-current={settingsPage === 'projects' ? 'page' : undefined}>
            项目
          </a>
          <a href="#agents" aria-current={settingsPage === 'agents' ? 'page' : undefined}>
            Agent
          </a>
        </nav>
      </header>
      <main>
        {connectionError && (
          <p className="error connection-error" role="alert">
            {connectionError}
          </p>
        )}
        <ThreadPages
          api={api}
          route={route}
          projects={directory?.state.projects ?? []}
          agents={directory?.agents ?? []}
        />
        {settingsPage && (
          <>
            <h1>{settingsPage === 'projects' ? '项目' : 'Agent'}</h1>
            {!directory?.state.defaultNodeId ? (
              <p className="empty" role="status">
                正在读取配置…
              </p>
            ) : (
              <div className="workspace">
                <section className="collection" aria-label={settingsPage === 'projects' ? '项目列表' : '已注册 Agent'}>
                  {settingsPage === 'projects' ? (
                    <Projects api={api} state={directory.state} />
                  ) : (
                    <Agents agents={directory.agents} engines={directory.engines} />
                  )}
                </section>
                {settingsPage === 'projects' ? (
                  <ProjectForm api={api} nodeId={directory.state.defaultNodeId} onCreated={projectCreated} />
                ) : (
                  <AgentForm
                    api={api}
                    engines={directory.engines}
                    nodeId={directory.state.defaultNodeId}
                    onCreated={agentCreated}
                  />
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
