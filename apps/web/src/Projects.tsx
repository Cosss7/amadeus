import { useEffect, useRef, useState, type FormEvent } from 'react';
import { APIError, type ProjectLocation, type ProjectView, type StateView, type WorkspaceAPI } from './api.ts';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const localLocation = (path: string) => ({ path: path.trim(), useExistingRepository: true });

function DirectoryField({ id, path, onChange }: { id: string; path: string; onChange: (path: string) => void }) {
  return (
    <>
      <label htmlFor={id}>本地目录</label>
      <input
        id={id}
        name="path"
        value={path}
        placeholder="目录的绝对路径"
        required
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
    </>
  );
}

export function ProjectForm({
  api,
  nodeId,
  onCreated,
}: {
  api: WorkspaceAPI;
  nodeId: string;
  onCreated: (project: ProjectView) => void;
}) {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !name.trim() || !path.trim()) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const project = await api.createProject({ name: name.trim(), location: { nodeId, ...localLocation(path) } });
      onCreated(project);
      setName('');
      setPath('');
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
        <DirectoryField id="project-path" path={path} onChange={setPath} />
        <button className="primary" type="submit" disabled={!name.trim() || !path.trim()}>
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

function ProjectLocationForm({
  api,
  projectId,
  nodeId,
  location,
  onChanged,
}: {
  api: WorkspaceAPI;
  projectId: string;
  nodeId: string;
  location: ProjectLocation | undefined;
  onChanged: (location: ProjectLocation) => void;
}) {
  const [edited, setEdited] = useState<string | null>(null);
  const [pending, setPending] = useState<'save' | 'retry' | null>(null);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const path = edited ?? location?.path ?? '';
  const canSave = Boolean(path.trim()) && path.trim() !== location?.path;

  const change = async (action: 'save' | 'retry') => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(action);
    setError('');
    try {
      const updated =
        action === 'retry' && location
          ? await api.retryProjectLocation(projectId, nodeId, location.commandId)
          : await api.saveProjectLocation(projectId, nodeId, localLocation(path));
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
    queued: '等待准备',
    preparing: '正在准备目录',
    ready: '目录已就绪',
    failed: location?.failure?.message || '目录准备失败',
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void change('save');
      }}
    >
      <fieldset disabled={pending !== null}>
        <DirectoryField
          id="location-path"
          path={path}
          onChange={(value) => {
            setEdited(value);
            setError('');
          }}
        />
        <div className="location-actions">
          <button className="primary" disabled={!canSave}>
            {pending === 'save' ? '保存中…' : '保存目录'}
          </button>
          {location?.state === 'failed' && !canSave && (
            <button type="button" onClick={() => void change('retry')}>
              {pending === 'retry' ? '重试中…' : '重试准备'}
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
          {location.state === 'ready' && location.resolvedPath && location.resolvedPath !== path && (
            <code>{location.resolvedPath}</code>
          )}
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

function ProjectDirectory({ api, project, nodeId }: { api: WorkspaceAPI; project: ProjectView; nodeId: string }) {
  const [location, setLocation] = useState<ProjectLocation | null | undefined>(undefined);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const projectId = project.id;

  useEffect(() => {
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
          setLocation(next.find((item) => item.nodeId === nodeId) ?? null);
          setError('');
        }
      } catch (cause) {
        if (active && startedAt === revision.current) {
          if (cause instanceof APIError && cause.status === 404) setLocation(undefined);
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
  }, [api, nodeId, projectId]);

  const locationChanged = (updated: ProjectLocation) => {
    revision.current++;
    setLocation((current) => {
      const stage = { queued: 0, preparing: 1, ready: 2, failed: 2 };
      // A poll may observe later preparation progress before the write response arrives.
      if (current?.commandId === updated.commandId && stage[current.state] >= stage[updated.state]) return current;
      return updated;
    });
  };

  return (
    <section className="project-settings" id="project-locations" aria-labelledby="project-locations-heading">
      <h2 id="project-locations-heading">{project.name}的工作目录</h2>
      {location === undefined ? (
        !error && <p role="status">正在读取工作目录…</p>
      ) : (
        <ProjectLocationForm
          api={api}
          projectId={projectId}
          nodeId={nodeId}
          location={location ?? undefined}
          onChanged={locationChanged}
        />
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export function Projects({ api, state }: { api: WorkspaceAPI; state: StateView }) {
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
              <th>工作目录</th>
            </tr>
          </thead>
          <tbody>
            {state.projects.map((project) => {
              const open = selected?.id === project.id;
              return (
                <tr key={project.id}>
                  <td className="name-cell">{project.name}</td>
                  <td>
                    <button
                      type="button"
                      className="project-locations-toggle"
                      aria-label={`${project.name}的工作目录`}
                      aria-expanded={open}
                      aria-controls={open ? 'project-locations' : undefined}
                      onClick={() => setSelectedId(open ? null : project.id)}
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
      {selected && <ProjectDirectory key={selected.id} api={api} project={selected} nodeId={state.defaultNodeId} />}
    </>
  );
}
