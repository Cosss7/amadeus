import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentView, EngineView, NodeView, ProjectView, SessionView, StateView, WorkspaceAPI } from './api.ts';
import { NodeOptions, NodeSettings, type NodeConfiguration } from './Nodes.tsx';
import { ProjectForm, Projects } from './Projects.tsx';
import { ThreadPages } from './Threads.tsx';
import { currentRoute, type Route } from './thread-route.ts';

interface Directory {
  state: StateView;
  engines: EngineView[];
  agents: AgentView[];
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Environment({ node, engineId }: { node: NodeView | undefined; engineId: string }) {
  const engine = node?.engines.find((item) => item.id === engineId);
  const available = node?.ready && engine?.available;
  return (
    <span className={`status ${available ? 'available' : ''}`}>
      {available ? '可用' : !node?.online ? '节点离线' : engine?.diagnostic || '引擎不可用'}
    </span>
  );
}

function AgentForm({
  api,
  engines,
  nodes,
  onCreated,
}: {
  api: WorkspaceAPI;
  engines: EngineView[];
  nodes: NodeView[];
  onCreated: (agent: AgentView) => void;
}) {
  const initialEngine = engines.find((engine) => engine.id === 'dsh') ?? engines[0];
  const [engineId, setEngineId] = useState(initialEngine?.id ?? '');
  const [nodeId, setNodeId] = useState('');
  const [name, setName] = useState(initialEngine?.defaultName ?? '');
  const [model, setModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const engine = engines.find((item) => item.id === engineId);
  const selectedNode = nodes.find((item) => item.id === nodeId) ?? (nodes.length === 1 ? nodes[0] : undefined);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !selectedNode) return;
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
        nodeId: selectedNode.id,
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
        <label htmlFor="agent-node">节点</label>
        <select
          id="agent-node"
          name="nodeId"
          value={selectedNode?.id ?? ''}
          required
          disabled={nodes.length === 0}
          onChange={(event) => setNodeId(event.target.value)}
        >
          {nodes.length !== 1 && <option value="">选择节点</option>}
          <NodeOptions nodes={nodes} />
        </select>
        {nodes.length === 0 && (
          <a className="field-status" href="#nodes">
            先注册节点
          </a>
        )}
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
        {selectedNode && (
          <div className="field-status">
            <Environment node={selectedNode} engineId={engineId} />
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
        <button className="primary" type="submit" disabled={nodes.length === 0}>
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

function Agents({ agents, nodes }: { agents: AgentView[]; nodes: NodeView[] }) {
  if (!agents.length) return <p className="empty">还没有注册 Agent</p>;
  return (
    <div className="table-scroll">
      <table className="agents-table">
        <thead>
          <tr>
            <th>注册名</th>
            <th>引擎</th>
            <th>配置</th>
            <th>执行环境</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => {
            const node = nodes.find((item) => item.id === agent.nodeId);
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
                  <span>{node?.name ?? agent.nodeId}</span>
                  <div>
                    <Environment node={node} engineId={agent.engineId} />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function App({
  api,
  account,
  logout,
  signingOut,
  logoutError,
}: {
  api: WorkspaceAPI;
  account: SessionView;
  logout: () => void;
  signingOut: boolean;
  logoutError: string;
}) {
  const [route, setRoute] = useState<Route>(currentRoute);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [nodeConfiguration, setNodeConfiguration] = useState<NodeConfiguration | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const revision = useRef(0);

  useEffect(() => {
    const changePage = () => setRoute(currentRoute());
    window.addEventListener('hashchange', changePage);
    return () => window.removeEventListener('hashchange', changePage);
  }, []);

  useEffect(() => {
    if (nodeConfiguration) return () => URL.revokeObjectURL(nodeConfiguration.href);
  }, [nodeConfiguration]);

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
  const nodeRegistered = (node: NodeView, configuration: NodeConfiguration) => {
    revision.current++;
    setNodeConfiguration(configuration);
    setDirectory(
      (current) =>
        current && {
          ...current,
          state: { ...current.state, nodes: [...current.state.nodes.filter((item) => item.id !== node.id), node] },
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
          <a href="#nodes" aria-current={route.kind === 'nodes' ? 'page' : undefined}>
            节点
          </a>
        </nav>
        <div className="account-controls">
          <span className={`connection ${connectionError ? 'error' : ''}`}>
            {connectionError ? '连接中断' : directory ? '已连接' : '连接中…'}
          </span>
          <span id="account-display-name" className="account-name">
            {account.displayName}
          </span>
          <button id="logout-button" type="button" disabled={signingOut} onClick={logout}>
            {signingOut ? '退出中…' : '退出'}
          </button>
        </div>
      </header>
      <main>
        {logoutError && (
          <p className="error connection-error" role="alert">
            {logoutError}
          </p>
        )}
        {connectionError && (
          <p className="error connection-error" role="alert">
            {connectionError}
          </p>
        )}
        <ThreadPages
          api={api}
          userId={account.userId}
          route={route}
          projects={directory?.state.projects ?? []}
          agents={directory?.agents ?? []}
          nodes={directory?.state.nodes ?? null}
        />
        {route.kind === 'nodes' && (
          <>
            <h1>节点</h1>
            {directory ? (
              <NodeSettings
                api={api}
                nodes={directory.state.nodes}
                download={nodeConfiguration}
                onRegistered={nodeRegistered}
              />
            ) : (
              <p className="empty" role="status">
                正在读取节点…
              </p>
            )}
          </>
        )}
        {settingsPage && (
          <>
            <h1>{settingsPage === 'projects' ? '项目' : 'Agent'}</h1>
            {!directory ? (
              <p className="empty" role="status">
                正在读取配置…
              </p>
            ) : (
              <div className="workspace">
                <section className="collection" aria-label={settingsPage === 'projects' ? '项目列表' : '已注册 Agent'}>
                  {settingsPage === 'projects' ? (
                    <Projects api={api} state={directory.state} userId={account.userId} />
                  ) : (
                    <Agents agents={directory.agents} nodes={directory.state.nodes} />
                  )}
                </section>
                {settingsPage === 'projects' ? (
                  <ProjectForm api={api} state={directory.state} onCreated={projectCreated} />
                ) : (
                  <AgentForm
                    api={api}
                    engines={directory.engines}
                    nodes={directory.state.nodes}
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
