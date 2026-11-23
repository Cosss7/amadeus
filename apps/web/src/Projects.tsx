import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  APIError,
  type NodeView,
  type ProjectLocation,
  type ProjectLocationInput,
  type ProjectMember,
  type ProjectView,
  type StateView,
  type WorkspaceAPI,
} from './api.ts';
import { NodeOptions } from './Nodes.tsx';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface LocationDraft {
  path: string;
  useExistingRepository: boolean;
}

const emptyLocation: LocationDraft = { path: '', useExistingRepository: false };

function locationInput(draft: LocationDraft, hasRemote: boolean): ProjectLocationInput {
  const path = draft.path.trim();
  return {
    ...(path ? { path } : {}),
    ...(hasRemote && path && draft.useExistingRepository ? { useExistingRepository: true } : {}),
  };
}

function LocationFields({
  id,
  draft,
  hasRemote,
  onChange,
}: {
  id: string;
  draft: LocationDraft;
  hasRemote: boolean;
  onChange: (draft: LocationDraft) => void;
}) {
  return (
    <>
      <label htmlFor={id}>工作目录</label>
      <input
        id={id}
        name="path"
        value={draft.path}
        placeholder="使用节点默认目录"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          const path = event.target.value;
          onChange({ path, useExistingRepository: Boolean(path.trim()) && draft.useExistingRepository });
        }}
      />
      {hasRemote && draft.path.trim() && (
        <label className="location-option">
          <input
            type="checkbox"
            name="useExistingRepository"
            checked={draft.useExistingRepository}
            onChange={(event) => onChange({ ...draft, useExistingRepository: event.target.checked })}
          />
          复用此目录中的 Git 仓库
        </label>
      )}
    </>
  );
}

export function ProjectForm({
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
  const [nodeId, setNodeId] = useState('');
  const [location, setLocation] = useState(emptyLocation);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const hasRemote = Boolean(remoteRepository.trim());
  const automaticNodeId = hasRemote && state.nodes.length === 1 ? (state.nodes[0]?.id ?? '') : '';
  const selectedNodeId = nodeId || automaticNodeId;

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
        ...(hasRemote ? { remoteRepository: remoteRepository.trim() } : {}),
        ...(selectedNodeId ? { location: { nodeId: selectedNodeId, ...locationInput(location, hasRemote) } } : {}),
      });
      onCreated(project);
      setName('');
      setRemoteRepository('');
      setNodeId('');
      setLocation(emptyLocation);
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
        {state.nodes.length > 0 && (
          <details>
            <summary>本地工作目录</summary>
            <label htmlFor="project-node">节点</label>
            <select
              id="project-node"
              name="nodeId"
              value={selectedNodeId}
              onChange={(event) => setNodeId(event.target.value)}
            >
              {!automaticNodeId && <option value="">稍后设置</option>}
              <NodeOptions nodes={state.nodes} />
            </select>
            {selectedNodeId && (
              <LocationFields id="project-path" draft={location} hasRemote={hasRemote} onChange={setLocation} />
            )}
          </details>
        )}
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

function ProjectLocationForm({
  api,
  project,
  node,
  location,
  onChanged,
}: {
  api: WorkspaceAPI;
  project: ProjectView;
  node: NodeView;
  location: ProjectLocation | undefined;
  onChanged: (location: ProjectLocation) => void;
}) {
  const [edited, setEdited] = useState<LocationDraft | null>(null);
  const [pending, setPending] = useState<'save' | 'retry' | null>(null);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const hasRemote = Boolean(project.remoteRepository);
  const draft = edited ?? {
    path: location?.path ?? '',
    useExistingRepository: location?.useExistingRepository ?? false,
  };
  const input = locationInput(draft, hasRemote);
  const unchanged =
    Boolean(location) &&
    (input.path ?? '') === (location?.path ?? '') &&
    Boolean(input.useExistingRepository) === Boolean(location?.useExistingRepository);
  const saving = pending === 'save';
  const retrying = pending === 'retry';

  const change = async (action: 'save' | 'retry') => {
    if (submitting.current || (action === 'retry' && location?.state !== 'failed')) return;
    submitting.current = true;
    setPending(action);
    setError('');
    try {
      const updated =
        action === 'retry' && location
          ? await api.retryProjectLocation(project.id, node.id, location.commandId)
          : await api.saveProjectLocation(project.id, node.id, input);
      onChanged(updated);
      setEdited(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setPending(null);
    }
  };

  const labels = {
    queued: node.online ? '等待准备' : '等待节点连接',
    preparing: '正在准备目录',
    ready: '目录已就绪',
    failed: location?.failure?.message || '目录准备失败',
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!unchanged) void change('save');
      }}
    >
      <fieldset disabled={pending !== null}>
        <LocationFields
          id="location-path"
          draft={draft}
          hasRemote={hasRemote}
          onChange={(value) => {
            setEdited(value);
            setError('');
          }}
        />
        <div className="location-actions">
          <button className="primary" disabled={unchanged}>
            {saving ? '保存中…' : '保存目录'}
          </button>
          {location?.state === 'failed' && (
            <button type="button" onClick={() => void change('retry')}>
              {retrying ? '重试中…' : '重试准备'}
            </button>
          )}
        </div>
      </fieldset>
      {location && (
        <p
          className={location.state === 'failed' ? 'error' : 'location-feedback'}
          role={location.state === 'failed' ? 'alert' : 'status'}
        >
          {labels[location.state]}
          {location.state === 'ready' && location.resolvedPath && <code>{location.resolvedPath}</code>}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function ProjectLocations({ api, project, nodes }: { api: WorkspaceAPI; project: ProjectView; nodes: NodeView[] }) {
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? '');
  const [locations, setLocations] = useState<ProjectLocation[] | null>(null);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const projectId = project.id;
  const node = nodes.find((item) => item.id === nodeId) ?? nodes[0];
  const hasNodes = nodes.length > 0;

  useEffect(() => {
    if (!hasNodes) return;
    let active = true;
    let controller: AbortController | null = null;
    const load = async () => {
      if (controller) return;
      const startedAt = revision.current;
      controller = new AbortController();
      try {
        const next = await api.projectLocations(
          projectId,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        );
        if (active && startedAt === revision.current) {
          setLocations(next);
          setError('');
        }
      } catch (cause) {
        if (active && startedAt === revision.current) {
          if (cause instanceof APIError && (cause.status === 403 || cause.status === 404)) setLocations(null);
          setError(errorMessage(cause));
        }
      } finally {
        controller = null;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      active = false;
      clearInterval(timer);
      controller?.abort();
    };
  }, [api, hasNodes, projectId]);

  const locationChanged = (updated: ProjectLocation) => {
    revision.current++;
    setLocations((current) => {
      const existing = current?.find((item) => item.nodeId === updated.nodeId);
      // A poll may already have observed preparation progress while the write was in flight.
      const stage = { queued: 0, preparing: 1, ready: 2, failed: 2 };
      if (existing?.commandId === updated.commandId && stage[existing.state] >= stage[updated.state]) return current;
      return [...(current ?? []).filter((item) => item.nodeId !== updated.nodeId), updated];
    });
  };

  return (
    <section className="project-settings" id="project-locations" aria-labelledby="project-locations-heading">
      <h2 id="project-locations-heading">{project.name}的工作目录</h2>
      {node ? (
        <>
          <label htmlFor="location-node">节点</label>
          <select id="location-node" value={node.id} onChange={(event) => setNodeId(event.target.value)}>
            <NodeOptions nodes={nodes} />
          </select>
          {locations ? (
            <ProjectLocationForm
              key={node.id}
              api={api}
              project={project}
              node={node}
              location={locations.find((item) => item.nodeId === node.id)}
              onChanged={locationChanged}
            />
          ) : (
            !error && <p role="status">正在读取工作目录…</p>
          )}
        </>
      ) : (
        <a href="#nodes">先注册节点</a>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export function Projects({ api, state, userId }: { api: WorkspaceAPI; state: StateView; userId: string }) {
  const [panel, setPanel] = useState<{ projectId: string; kind: 'members' | 'locations' } | null>(null);
  const selected = state.projects.find((project) => project.id === panel?.projectId);
  const toggle = (projectId: string, kind: 'members' | 'locations') => {
    setPanel((current) => (current?.projectId === projectId && current.kind === kind ? null : { projectId, kind }));
  };
  if (!state.projects.length) return <p className="empty">还没有项目</p>;
  return (
    <>
      <div className="table-scroll">
        <table className="projects-table">
          <thead>
            <tr>
              <th>项目</th>
              <th>远程仓库</th>
              <th>工作目录</th>
            </tr>
          </thead>
          <tbody>
            {state.projects.map((project) => {
              const current = selected?.id === project.id ? panel?.kind : null;
              return (
                <tr key={project.id}>
                  <td className="name-cell">
                    {project.name}
                    <button
                      type="button"
                      className="project-members-toggle"
                      aria-label={`${project.name}的成员`}
                      aria-expanded={current === 'members'}
                      aria-controls={current === 'members' ? 'project-members' : undefined}
                      onClick={() => toggle(project.id, 'members')}
                    >
                      成员
                    </button>
                  </td>
                  <td className="repository">{project.remoteRepository}</td>
                  <td>
                    <button
                      type="button"
                      className="project-locations-toggle"
                      aria-label={`${project.name}的工作目录`}
                      aria-expanded={current === 'locations'}
                      aria-controls={current === 'locations' ? 'project-locations' : undefined}
                      onClick={() => toggle(project.id, 'locations')}
                    >
                      工作目录
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selected && panel?.kind === 'members' && (
        <ProjectMembers key={selected.id} api={api} project={selected} userId={userId} />
      )}
      {selected && panel?.kind === 'locations' && (
        <ProjectLocations key={selected.id} api={api} project={selected} nodes={state.nodes} />
      )}
    </>
  );
}
