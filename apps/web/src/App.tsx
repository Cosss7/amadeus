import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentExecutionConfig, AgentView, DriverCatalogEntry, RouterAgentView, WorkspaceAPI } from './api.ts';
import { ProjectForm, Projects } from './Projects.tsx';
import { ThreadPages } from './Threads.tsx';
import { currentRoute, type Route } from './thread-route.ts';
import { useLiveSnapshot } from './use-live-snapshot.ts';
import { useWorkspaceChanges } from './workspace-changes.ts';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function DriverStatus({ driver }: { driver: DriverCatalogEntry | undefined }) {
  return (
    <span className={`status ${driver?.available ? 'available' : ''}`}>
      {driver?.available ? '可用' : driver?.reason || '驱动不可用'}
    </span>
  );
}

type AgentFormDraft = {
  driverId: string;
  profile?: string | undefined;
  modelName: string;
  customModel?: boolean | undefined;
  reasoningEffort: string;
};

function AgentForm({
  api,
  drivers,
  routerAgent,
  refresh,
}: {
  api: WorkspaceAPI;
  drivers: readonly DriverCatalogEntry[];
  routerAgent?: RouterAgentView;
  refresh: () => Promise<boolean>;
}) {
  const selectableDrivers = drivers.filter((driver) => driver.available);
  const initialDriver = selectableDrivers[0];
  const savedConfig = routerAgent?.config;
  const savedProfile = savedConfig?.options?.profile;
  const savedEffort = savedConfig?.options?.reasoningEffort;
  const initialValues: AgentFormDraft = {
    driverId: savedConfig?.driverId ?? initialDriver?.id ?? '',
    ...(savedProfile !== undefined ? { profile: savedProfile } : {}),
    modelName: savedConfig?.model ?? '',
    reasoningEffort: savedEffort ?? '',
  };
  const [name, setName] = useState(initialDriver?.defaultName ?? '');
  const [draft, setDraft] = useState<AgentFormDraft | null>(routerAgent ? null : initialValues);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const fieldId = routerAgent ? 'router-agent' : 'agent';
  const values = draft ?? initialValues;
  const { driverId, modelName, reasoningEffort } = values;
  const driver = drivers.find((item) => item.id === driverId);
  const canConfigure = Boolean(driver?.available);
  const profiles = driver?.profiles ?? [];
  const hasProfiles = profiles.length > 0;
  const defaultProfile = profiles.find((item) => item === driver?.defaultProfile) ?? profiles[0] ?? '';
  const profile = values.profile ?? defaultProfile;
  const profileAvailable = profiles.includes(profile);
  const models = driver?.modelsByProfile?.[profile] ?? driver?.models ?? [];
  const defaultModel =
    driver?.defaultModelsByProfile?.[profile] ?? (profile === defaultProfile ? driver?.defaultModel : undefined);
  const showModelList = models.length > 0;
  const model = modelName.trim();
  const customModel = values.customModel ?? Boolean(model && !models.some((item) => item.id === model));
  const useModelName = !showModelList || customModel;
  const modelInfo = models.find((item) => item.id === (model || defaultModel));
  const supportsReasoningEffort = driver?.supportsReasoningEffort;
  const effort = reasoningEffort.trim();
  const selectedEffort =
    supportsReasoningEffort && (!modelInfo || modelInfo.reasoningEfforts.includes(effort)) ? effort : '';
  const changed =
    !savedConfig ||
    savedConfig.driverId !== driverId ||
    (hasProfiles && (savedProfile ?? '') !== profile) ||
    (savedConfig.model ?? '') !== model ||
    (savedEffort ?? '') !== selectedEffort;
  const canSave = Boolean(
    canConfigure &&
    (Boolean(routerAgent) || Boolean(name.trim())) &&
    (!hasProfiles || profileAvailable) &&
    (!showModelList || !customModel || model) &&
    changed,
  );

  const edit = (changes: Partial<AgentFormDraft>) => {
    setDraft({ ...values, ...changes });
    setError('');
    setNotice('');
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !canSave || (!routerAgent && !name.trim())) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const options = {
        ...(hasProfiles ? { profile } : {}),
        ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}),
      };
      const config: AgentExecutionConfig = {
        driverId,
        ...(model ? { model } : {}),
        ...(hasProfiles || selectedEffort ? { options } : {}),
      };
      if (routerAgent) {
        const saved = await api.saveRouterAgent(config);
        if (await refresh()) setDraft(null);
        setNotice(`已配置 ${saved.name}`);
      } else {
        const agent = await api.createAgent({ name: name.trim(), ...config });
        void refresh();
        setName('');
        setDraft({ driverId, modelName: '', reasoningEffort: '' });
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
        <label htmlFor={`${fieldId}-driver`}>驱动</label>
        <select
          id={`${fieldId}-driver`}
          name="driverId"
          value={driverId}
          required
          onChange={(event) => {
            const nextId = event.target.value;
            if (!routerAgent && (!name || name === driver?.defaultName)) {
              setName(drivers.find((item) => item.id === nextId)?.defaultName ?? '');
            }
            edit({ driverId: nextId, profile: undefined, modelName: '', customModel: undefined, reasoningEffort: '' });
          }}
        >
          {!canConfigure && (
            <option value={driverId} disabled>
              {driverId || '暂无可选驱动'}
            </option>
          )}
          {selectableDrivers.map((item) => (
            <option key={item.id} value={item.id}>
              {item.id}
            </option>
          ))}
        </select>
        {driverId && (
          <div className="field-status">
            <DriverStatus driver={driver} />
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
              <option value="">{defaultModel ? `默认（${defaultModel}）` : '驱动默认'}</option>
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
              placeholder={showModelList ? undefined : defaultModel || '驱动默认'}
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
              <option value="">驱动默认</option>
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
              placeholder="驱动默认"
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

function Agents({ agents, drivers }: { agents: readonly AgentView[]; drivers: readonly DriverCatalogEntry[] }) {
  if (!agents.length) return <p className="empty">还没有注册 Agent</p>;
  return (
    <div className="table-scroll">
      <table className="agents-table">
        <thead>
          <tr>
            <th>注册名</th>
            <th>驱动</th>
            <th>配置</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => {
            const driver = drivers.find((item) => item.id === agent.driverId);
            return (
              <tr key={agent.id}>
                <td className="name-cell">{agent.name}</td>
                <td>{agent.driverId}</td>
                <td>
                  <span>{agent.model || '驱动默认'}</span>
                  {Object.entries(agent.options ?? {}).map(([key, value]) => (
                    <span className="option-value" key={key}>
                      {key}: {String(value)}
                    </span>
                  ))}
                </td>
                <td>
                  <DriverStatus driver={driver} />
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
  const { snapshot: directory, error, refresh } = useLiveSnapshot(subscribe, 'directory', api.state);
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
                          drivers={directory.routerDrivers}
                          refresh={refresh}
                        />
                      )}
                      <section aria-label="已注册 Agent">
                        <Agents agents={directory.agents} drivers={directory.drivers} />
                      </section>
                    </div>
                    <AgentForm api={api} drivers={directory.drivers} refresh={refresh} />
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
