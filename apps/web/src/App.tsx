import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentView, EngineView, RouterAgentView, WorkspaceAPI } from './api.ts';
import { ProjectForm, Projects } from './Projects.tsx';
import { ThreadPages } from './Threads.tsx';
import { currentRoute, type Route } from './thread-route.ts';
import { useLiveSnapshot } from './use-live-snapshot.ts';
import { useWorkspaceChanges } from './workspace-changes.ts';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function EngineStatus({ engine }: { engine: EngineView | undefined }) {
  return (
    <span className={`status ${engine?.available ? 'available' : ''}`}>
      {engine?.available ? '可用' : engine?.reason || '引擎不可用'}
    </span>
  );
}

function AgentForm({ api, engines, onCreated }: { api: WorkspaceAPI; engines: EngineView[]; onCreated: () => void }) {
  const initialEngine = engines.find((engine) => engine.available) ?? engines[0];
  const [engineId, setEngineId] = useState(initialEngine?.id ?? '');
  const [name, setName] = useState(initialEngine?.defaultName ?? '');
  const [selectedProfile, setSelectedProfile] = useState('');
  const [modelChoice, setModelChoice] = useState('');
  const [modelName, setModelName] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const engine = engines.find((item) => item.id === engineId);
  const profiles = engine?.profiles ?? [];
  const hasProfiles = profiles.length > 0;
  const defaultProfile = profiles.find((item) => item === engine?.defaultProfile) ?? profiles[0] ?? '';
  const profile = selectedProfile || defaultProfile;
  const profileAvailable = profiles.includes(profile);
  const models = engine?.modelsByProfile?.[profile] ?? engine?.models ?? [];
  const showModelList = models.length > 0;
  const useModelName = !showModelList || modelChoice === 'custom';
  const selectedModel = models.find((item) => modelChoice === `model:${item.id}`);
  const model = useModelName ? modelName.trim() : (selectedModel?.id ?? '');
  const modelInfo = models.find((item) => item.id === (model || engine?.defaultModel));
  const supportsReasoningEffort = engine?.supportsReasoningEffort;
  const effort = reasoningEffort.trim();
  const selectedEffort =
    supportsReasoningEffort && (!modelInfo || modelInfo.reasoningEfforts.includes(effort)) ? effort : '';
  const canRegister = Boolean(engine && (!hasProfiles || profileAvailable) && (modelChoice !== 'custom' || model));

  const resetModel = (choice = '') => {
    setModelChoice(choice);
    setModelName('');
    setReasoningEffort('');
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !canRegister) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const options: Record<string, unknown> = {};
      if (hasProfiles) options.profile = profile;
      if (selectedEffort) options.reasoningEffort = selectedEffort;
      const agent = await api.createAgent({
        name: name.trim(),
        engineId,
        ...(model ? { model } : {}),
        ...(Object.keys(options).length ? { options } : {}),
      });
      onCreated();
      setName('');
      setSelectedProfile('');
      resetModel();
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
            setSelectedProfile('');
            resetModel();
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
        {hasProfiles && (
          <>
            <label htmlFor="agent-profile">Profile</label>
            <select
              id="agent-profile"
              name="profile"
              value={profile}
              required
              onChange={(event) => {
                setSelectedProfile(event.target.value);
                resetModel();
              }}
            >
              {!profileAvailable && (
                <option value={profile} disabled>
                  {profile ? `${profile}（不可用）` : '暂无可选 profile'}
                </option>
              )}
              {profiles.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </>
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
        {showModelList && (
          <>
            <label htmlFor="agent-model">模型</label>
            <select
              id="agent-model"
              value={selectedModel || modelChoice === 'custom' ? modelChoice : ''}
              onChange={(event) => resetModel(event.target.value)}
            >
              <option value="">{engine?.defaultModel ? `默认（${engine.defaultModel}）` : '引擎默认'}</option>
              {models.map((item) => (
                <option key={item.id} value={`model:${item.id}`}>
                  {item.id}
                </option>
              ))}
              <option value="custom">自定义模型</option>
            </select>
          </>
        )}
        {useModelName && (
          <>
            <label htmlFor="agent-model-name">{showModelList ? '模型名称' : '模型'}</label>
            <input
              id="agent-model-name"
              name="model"
              value={modelName}
              placeholder={showModelList ? undefined : engine?.defaultModel || '引擎默认'}
              required={showModelList}
              autoComplete="off"
              onChange={(event) => {
                setModelName(event.target.value);
                setReasoningEffort('');
              }}
            />
          </>
        )}
        {supportsReasoningEffort && modelInfo && modelInfo.reasoningEfforts.length > 0 && (
          <>
            <label htmlFor="agent-reasoning">推理强度</label>
            <select
              id="agent-reasoning"
              name="reasoningEffort"
              value={selectedEffort}
              onChange={(event) => setReasoningEffort(event.target.value)}
            >
              <option value="">引擎默认</option>
              {modelInfo.reasoningEfforts.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </>
        )}
        {supportsReasoningEffort && !modelInfo && (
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
          </>
        )}
        <button className="primary" type="submit" disabled={!canRegister}>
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

function RouterAgentForm({
  api,
  routerAgent,
  agents,
  refresh,
}: {
  api: WorkspaceAPI;
  routerAgent: RouterAgentView;
  agents: AgentView[];
  refresh: () => Promise<boolean>;
}) {
  const [selection, setSelection] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const registeredAgentId = selection ?? routerAgent.registeredAgentId ?? '';
  const changed = Boolean(registeredAgentId && registeredAgentId !== routerAgent.registeredAgentId);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !changed) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saved = await api.saveRouterAgent(registeredAgentId);
      if (await refresh()) setSelection(null);
      setNotice(`已配置 ${saved.name}`);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <form className="create-form router-agent-settings" onSubmit={(event) => void submit(event)}>
      <h2>{routerAgent.name}</h2>
      <fieldset disabled={saving || !agents.length}>
        <label htmlFor="router-agent-registration">执行 Agent</label>
        <select
          id="router-agent-registration"
          value={registeredAgentId}
          required
          onChange={(event) => {
            setSelection(event.target.value);
            setError('');
            setNotice('');
          }}
        >
          <option value="">{agents.length ? '选择已注册的 Agent' : '请先注册 Agent'}</option>
          {agents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name}
            </option>
          ))}
        </select>
        <button className="primary" type="submit" disabled={!changed}>
          {saving ? '保存中…' : '保存'}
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

export function App({ api }: { api: WorkspaceAPI }) {
  const [route, setRoute] = useState<Route>(currentRoute);
  const { subscribe, streamError } = useWorkspaceChanges();
  const { snapshot: directory, error, refresh } = useLiveSnapshot(subscribe, 'state', api.state);
  const connectionError = error || streamError;
  const directoryChanged = () => void refresh();

  useEffect(() => {
    const changePage = () => setRoute(currentRoute());
    window.addEventListener('hashchange', changePage);
    return () => window.removeEventListener('hashchange', changePage);
  }, []);

  const settingsPage = route.kind === 'projects' || route.kind === 'agents' ? route.kind : null;
  const threadSection = route.kind === 'threads' || route.kind === 'newThread' || route.kind === 'thread';
  const routerAgent = directory?.routerAgent;
  const configuredRouter = routerAgent?.registeredAgentId ? routerAgent : undefined;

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
        {routerAgent && !configuredRouter && (threadSection || settingsPage === 'projects') && (
          <p className={threadSection ? 'configuration-required thread-container' : 'configuration-required'}>
            <a href="#agents">配置 {routerAgent.name}</a> 后可操作项目和 Thread。
          </p>
        )}
        <ThreadPages
          api={api}
          subscribe={subscribe}
          route={route}
          projects={directory?.projects ?? []}
          agents={directory?.agents ?? []}
          routerAgent={configuredRouter}
        />
        {settingsPage && (
          <>
            <h1>{settingsPage === 'projects' ? '项目' : 'Agent'}</h1>
            {!directory ? (
              <p className="empty" role="status">
                正在读取配置…
              </p>
            ) : (
              <div className="workspace">
                {settingsPage === 'projects' ? (
                  <>
                    <section className="collection" aria-label="项目列表">
                      <Projects
                        api={api}
                        projects={directory.projects}
                        canEdit={Boolean(configuredRouter)}
                        refresh={refresh}
                      />
                    </section>
                    {configuredRouter && <ProjectForm api={api} onCreated={directoryChanged} />}
                  </>
                ) : (
                  <>
                    <div className="collection">
                      {routerAgent && (
                        <RouterAgentForm
                          api={api}
                          routerAgent={routerAgent}
                          agents={directory.agents}
                          refresh={refresh}
                        />
                      )}
                      <section aria-label="已注册 Agent">
                        <Agents agents={directory.agents} engines={directory.engines} />
                      </section>
                    </div>
                    <AgentForm api={api} engines={directory.engines} onCreated={directoryChanged} />
                  </>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
