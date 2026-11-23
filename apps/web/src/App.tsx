import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  AgentView,
  EngineView,
  NodeView,
  ProjectMember,
  ProjectView,
  SessionView,
  StateView,
  WorkspaceAPI,
} from './api.ts';
import { NodeSettings, type NodeConfiguration } from './Nodes.tsx';
import { ThreadPages } from './Threads.tsx';
import { currentRoute, type Route } from './thread-route.ts';

interface Directory {
  state: StateView;
  engines: EngineView[];
  agents: AgentView[];
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Environment({ engine }: { engine: EngineView | undefined }) {
  const available = engine?.available ?? false;
  return (
    <span className={`status ${available ? 'available' : ''}`}>
      {available ? '可用' : engine?.reason || '引擎未登记'}
    </span>
  );
}

function AgentForm({
  api,
  engines,
  onCreated,
}: {
  api: WorkspaceAPI;
  engines: EngineView[];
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
    if (submitting.current) return;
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
        <div className="field-status">
          <Environment engine={engine} />
        </div>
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
        <button className="primary" type="submit">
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

function ProjectForm({
  api,
  state,
  onCreated,
}: {
  api: WorkspaceAPI;
  state: StateView;
  onCreated: (project: ProjectView) => void;
}) {
  const [name, setName] = useState('');
  const [remoteRepository, setRemoteRepository] = useState('');
  const [repository, setRepository] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const defaultNode = state.nodes.find((node) => node.id === state.defaultNodeId);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const project = await api.createProject({
        name: name.trim(),
        ...(remoteRepository.trim() ? { remoteRepository: remoteRepository.trim() } : {}),
        ...(repository.trim() ? { repository: repository.trim() } : {}),
        ...(repository.trim() && nodeId.trim() ? { nodeId: nodeId.trim() } : {}),
      });
      onCreated(project);
      setName('');
      setRemoteRepository('');
      setRepository('');
      setNodeId('');
      setNotice(`已创建 ${project.name}`);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <form className="create-form" onSubmit={(event) => void submit(event)}>
      <h2>新增项目</h2>
      <fieldset disabled={saving}>
        <label htmlFor="project-name">项目名称</label>
        <input
          id="project-name"
          name="name"
          value={name}
          required
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
        />
        <label htmlFor="project-remote">远程仓库地址</label>
        <input
          id="project-remote"
          name="remoteRepository"
          value={remoteRepository}
          placeholder="选填"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setRemoteRepository(event.target.value)}
        />
        <details>
          <summary>本地执行</summary>
          <label htmlFor="project-repository">本地 Git 仓库路径</label>
          <input
            id="project-repository"
            name="repository"
            value={repository}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setRepository(event.target.value)}
          />
          <label htmlFor="project-node">执行位置</label>
          <input
            id="project-node"
            name="nodeId"
            list="execution-nodes"
            value={nodeId}
            disabled={!repository.trim()}
            placeholder={defaultNode ? `${defaultNode.name}（默认）` : '填写节点 ID'}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setNodeId(event.target.value)}
          />
          <datalist id="execution-nodes">
            {state.nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.name}
              </option>
            ))}
          </datalist>
        </details>
        <button className="primary" type="submit">
          {saving ? '保存中…' : '新增项目'}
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

function ProjectMembers({ api, project, userId }: { api: WorkspaceAPI; project: ProjectView; userId: string }) {
  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [login, setLogin] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const projectId = project.id;
  useEffect(() => {
    const controller = new AbortController();
    void api.projectMembers(projectId, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])).then(
      (result) => {
        if (!controller.signal.aborted) setMembers(result);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      },
    );
    return () => controller.abort();
  }, [api, projectId]);

  const addMember = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !login.trim()) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    try {
      const member = await api.addProjectMember(projectId, login.trim());
      setMembers((current) =>
        current?.some((item) => item.userId === member.userId) ? current : [...(current ?? []), member],
      );
      setLogin('');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <section className="project-members" id="project-members" aria-labelledby="project-members-heading">
      <h2 id="project-members-heading">{project.name}的成员</h2>
      {members ? (
        <>
          <ul>
            {members.map((member) => (
              <li key={member.userId}>
                {member.displayName} <span className="status">({member.login})</span>
              </li>
            ))}
          </ul>
          {userId === project.creatorId && (
            <form onSubmit={(event) => void addMember(event)}>
              <label htmlFor="project-member-login">成员登录名</label>
              <div className="project-member-fields">
                <input
                  id="project-member-login"
                  name="login"
                  value={login}
                  required
                  disabled={saving}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(event) => setLogin(event.target.value)}
                />
                <button type="submit" disabled={saving}>
                  {saving ? '正在添加…' : '添加成员'}
                </button>
              </div>
            </form>
          )}
        </>
      ) : (
        !error && <p role="status">正在读取成员…</p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function Projects({ api, state, userId }: { api: WorkspaceAPI; state: StateView; userId: string }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = state.projects.find((project) => project.id === selectedId);
  if (!state.projects.length) return <p className="empty">还没有项目</p>;
  return (
    <>
      <div className="table-scroll">
        <table className="projects-table">
          <thead>
            <tr>
              <th>项目</th>
              <th>Git 仓库</th>
              <th>执行位置</th>
            </tr>
          </thead>
          <tbody>
            {state.projects.map((project) => {
              const node = state.nodes.find((item) => item.id === project.nodeId);
              const authorized = node?.projects.some(
                (grant) => grant.id === project.id && grant.repository === project.repository,
              );
              const reason = !node?.online
                ? '节点离线'
                : !node.ready
                  ? '等待登记'
                  : !authorized
                    ? '仓库未授权'
                    : '已授权';
              return (
                <tr key={project.id}>
                  <td className="name-cell">
                    {project.name}
                    <button
                      type="button"
                      className="project-members-toggle"
                      aria-label={`${project.name}的成员`}
                      aria-expanded={selected?.id === project.id}
                      aria-controls={selected?.id === project.id ? 'project-members' : undefined}
                      onClick={() => setSelectedId((current) => (current === project.id ? null : project.id))}
                    >
                      成员
                    </button>
                  </td>
                  <td className="repository">
                    {project.remoteRepository && <div>{project.remoteRepository}</div>}
                    {project.repository && <div>{project.repository}</div>}
                  </td>
                  <td>
                    {project.nodeId && (
                      <>
                        <span>{node?.name ?? project.nodeId}</span>
                        <span className={`status line-status ${node?.ready && authorized ? 'available' : ''}`}>
                          {reason}
                        </span>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selected && <ProjectMembers key={selected.id} api={api} project={selected} userId={userId} />}
    </>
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
            <th>执行环境</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => (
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
                <Environment engine={engines.find((engine) => engine.id === agent.engineId)} />
              </td>
            </tr>
          ))}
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
                    <Agents agents={directory.agents} engines={directory.engines} />
                  )}
                </section>
                {settingsPage === 'projects' ? (
                  <ProjectForm api={api} state={directory.state} onCreated={projectCreated} />
                ) : (
                  <AgentForm api={api} engines={directory.engines} onCreated={agentCreated} />
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
