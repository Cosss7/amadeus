import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentExecutionConfig, AgentView, EngineView, RouterAgentView, WorkspaceAPI } from './api.ts';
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

type AgentFormDraft = {
  engineId: string;
  profile?: string | undefined;
  modelName: string;
  customModel?: boolean | undefined;
  reasoningEffort: string;
};

function AgentForm({
  api,
  engines,
  routerAgent,
  refresh,
}: {
  api: WorkspaceAPI;
  engines: EngineView[];
  routerAgent?: RouterAgentView;
  refresh: () => Promise<boolean>;
}) {
  const selectableEngines = engines.filter((engine) => engine.available);
  const initialEngine = selectableEngines[0];
  const savedConfig = routerAgent?.config;
  const savedEffort = savedConfig?.options?.reasoningEffort;
  const initialValues: AgentFormDraft = {
    engineId: savedConfig?.engineId ?? initialEngine?.id ?? '',
    modelName: savedConfig?.model ?? '',
    reasoningEffort: typeof savedEffort === 'string' ? savedEffort : '',
  };
  const [name, setName] = useState(initialEngine?.defaultName ?? '');
  const [draft, setDraft] = useState<AgentFormDraft | null>(routerAgent ? null : initialValues);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const fieldId = routerAgent ? 'router-agent' : 'agent';
  const values = draft ?? initialValues;
  const { engineId, modelName, reasoningEffort } = values;
  const engine = engines.find((item) => item.id === engineId);
  const canConfigure = Boolean(engine?.available);
  const profiles = engine?.profiles ?? [];
  const hasProfiles = profiles.length > 0;
  const defaultProfile = profiles.find((item) => item === engine?.defaultProfile) ?? profiles[0] ?? '';
  const profile = values.profile ?? defaultProfile;
  const profileAvailable = profiles.includes(profile);
  const models = engine?.modelsByProfile?.[profile] ?? engine?.models ?? [];
  const defaultModel =
    engine?.defaultModelsByProfile?.[profile] ?? (profile === defaultProfile ? engine?.defaultModel : undefined);
  const showModelList = models.length > 0;
  const model = modelName.trim();
  const customModel = values.customModel ?? Boolean(model && !models.some((item) => item.id === model));
  const useModelName = !showModelList || customModel;
  const modelInfo = models.find((item) => item.id === (model || defaultModel));
  const supportsReasoningEffort = engine?.supportsReasoningEffort;
  const effort = reasoningEffort.trim();
  const selectedEffort =
    supportsReasoningEffort && (!modelInfo || modelInfo.reasoningEfforts.includes(effort)) ? effort : '';
  const changed =
    !savedConfig ||
    savedConfig.engineId !== engineId ||
    (savedConfig.model ?? '') !== model ||
    (savedEffort ?? '') !== selectedEffort;
  const canSave = Boolean(
    canConfigure && (!hasProfiles || profileAvailable) && (!showModelList || !customModel || model) && changed,
  );

  const edit = (changes: Partial<AgentFormDraft>) => {
    setDraft({ ...values, ...changes });
    setError('');
    setNotice('');
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !canSave) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const options: Record<string, unknown> = {};
      if (hasProfiles) options.profile = profile;
      if (selectedEffort) options.reasoningEffort = selectedEffort;
      const config: AgentExecutionConfig = {
        engineId,
        ...(model ? { model } : {}),
        ...(Object.keys(options).length ? { options } : {}),
      };
      if (routerAgent) {
        const saved = await api.saveRouterAgent(config);
        if (await refresh()) setDraft(null);
        setNotice(`已配置 ${saved.name}`);
      } else {
        const agent = await api.createAgent({ name: name.trim(), ...config });
        void refresh();
        setName('');
        setDraft({ engineId, modelName: '', reasoningEffort: '' });
        setNotice(`已注册 ${agent.name}`);
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <form
      className={routerAgent ? 'create-form router-agent-settings' : 'create-form'}
      onSubmit={(event) => void submit(event)}
    >
      <h2>{routerAgent?.name ?? '注册 Agent'}</h2>
      <fieldset disabled={saving}>
        <label htmlFor={`${fieldId}-engine`}>引擎</label>
        <select
          id={`${fieldId}-engine`}
          name="engineId"
          value={engineId}
          required
          onChange={(event) => {
            const nextId = event.target.value;
            if (!routerAgent && (!name || name === engine?.defaultName)) {
              setName(engines.find((item) => item.id === nextId)?.defaultName ?? '');
            }
            edit({ engineId: nextId, profile: undefined, modelName: '', customModel: undefined, reasoningEffort: '' });
          }}
        >
          {!canConfigure && (
            <option value={engineId} disabled>
              {engineId || '暂无可选引擎'}
            </option>
          )}
          {selectableEngines.map((item) => (
            <option key={item.id} value={item.id}>
              {item.id}
            </option>
          ))}
        </select>
        {engineId && (
          <div className="field-status">
            <EngineStatus engine={engine} />
          </div>
        )}
        {hasProfiles && (
          <>
            <label htmlFor={`${fieldId}-profile`}>Profile</label>
            <select
              id={`${fieldId}-profile`}
              name="profile"
              value={profile}
              required
              disabled={!canConfigure}
              onChange={(event) =>
                edit({ profile: event.target.value, modelName: '', customModel: undefined, reasoningEffort: '' })
              }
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
        {!routerAgent && (
          <>
            <label htmlFor="agent-name">注册名</label>
            <input
              id="agent-name"
              name="name"
              value={name}
              required
              maxLength={64}
              disabled={!canConfigure}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
            />
          </>
        )}
        {showModelList && (
          <>
            <label htmlFor={`${fieldId}-model`}>模型</label>
            <select
              id={`${fieldId}-model`}
              value={customModel ? 'custom' : model ? `model:${model}` : ''}
              disabled={!canConfigure}
              onChange={(event) => {
                const choice = event.target.value;
                edit({
                  modelName: choice.startsWith('model:') ? choice.slice('model:'.length) : '',
                  customModel: choice === 'custom',
                  reasoningEffort: '',
                });
              }}
            >
              <option value="">{defaultModel ? `默认（${defaultModel}）` : '引擎默认'}</option>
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
            <label htmlFor={`${fieldId}-model-name`}>{showModelList ? '模型名称' : '模型'}</label>
            <input
              id={`${fieldId}-model-name`}
              name="model"
              value={modelName}
              placeholder={showModelList ? undefined : defaultModel || '引擎默认'}
              required={showModelList}
              disabled={!canConfigure}
              autoComplete="off"
              onChange={(event) => edit({ modelName: event.target.value, reasoningEffort: '' })}
            />
          </>
        )}
        {supportsReasoningEffort && modelInfo && modelInfo.reasoningEfforts.length > 0 && (
          <>
            <label htmlFor={`${fieldId}-reasoning`}>推理强度</label>
            <select
              id={`${fieldId}-reasoning`}
              name="reasoningEffort"
              value={selectedEffort}
              disabled={!canConfigure}
              onChange={(event) => edit({ reasoningEffort: event.target.value })}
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
            <label htmlFor={`${fieldId}-reasoning`}>推理强度</label>
            <input
              id={`${fieldId}-reasoning`}
              name="reasoningEffort"
              value={reasoningEffort}
              disabled={!canConfigure}
              placeholder="引擎默认"
              autoComplete="off"
              onChange={(event) => edit({ reasoningEffort: event.target.value })}
            />
          </>
        )}
        <button className="primary" type="submit" disabled={!canSave}>
          {saving ? '保存中…' : routerAgent ? '保存' : '注册 Agent'}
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
  const configuredRouter = routerAgent?.config ? routerAgent : undefined;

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
                        <AgentForm
                          api={api}
                          routerAgent={routerAgent}
                          engines={directory.routerEngines}
                          refresh={refresh}
                        />
                      )}
                      <section aria-label="已注册 Agent">
                        <Agents agents={directory.agents} engines={directory.engines} />
                      </section>
                    </div>
                    <AgentForm api={api} engines={directory.engines} refresh={refresh} />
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
