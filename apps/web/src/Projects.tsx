import { useRef, useState, type FormEvent } from 'react';
import type { ProjectDirectoryView, ProjectView, WorkspaceAPI } from './api.ts';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

export function ProjectForm({ api, onCreated }: { api: WorkspaceAPI; onCreated: () => void }) {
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
      const project = await api.createProject({ name: name.trim(), path: path.trim() });
      onCreated();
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

function ProjectDirectoryForm({
  api,
  project,
  refresh,
}: {
  api: WorkspaceAPI;
  project: ProjectView;
  refresh: () => Promise<boolean>;
}) {
  const directory = project.directory;
  const [edited, setEdited] = useState<string | null>(null);
  const [pending, setPending] = useState<'save' | 'retry' | null>(null);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const path = edited ?? directory?.path ?? '';
  const canSave = Boolean(path.trim()) && path.trim() !== directory?.path;

  const change = async (action: 'save' | 'retry') => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(action);
    setError('');
    try {
      if (action === 'retry' && directory) {
        await api.retryProjectDirectory(project.id, directory.commandId);
      } else {
        await api.saveProjectDirectory(project.id, path.trim());
      }
      if (await refresh()) setEdited(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setPending(null);
    }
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
          {directory?.state === 'failed' && !canSave && (
            <button type="button" onClick={() => void change('retry')}>
              {pending === 'retry' ? '重试中…' : '重试准备'}
            </button>
          )}
        </div>
      </fieldset>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function DirectorySummary({ directory }: { directory: ProjectDirectoryView | undefined }) {
  if (!directory) return <span className="status">尚未设置</span>;
  const labels = {
    queued: '等待准备',
    preparing: '正在准备目录',
    ready: '目录已就绪',
    failed: directory.failure?.message || '目录准备失败',
  };
  return (
    <div className="location-feedback">
      <code>{directory.resolvedPath || directory.path}</code>
      <span className={directory.state === 'failed' ? 'error' : 'status'}>{labels[directory.state]}</span>
    </div>
  );
}

export function Projects({
  api,
  projects,
  canEdit,
  refresh,
}: {
  api: WorkspaceAPI;
  projects: readonly ProjectView[];
  canEdit: boolean;
  refresh: () => Promise<boolean>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = canEdit ? projects.find((project) => project.id === selectedId) : undefined;
  if (!projects.length) return <p className="empty">还没有项目</p>;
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
            {projects.map((project) => {
              const open = selected?.id === project.id;
              return (
                <tr key={project.id}>
                  <td className="name-cell">{project.name}</td>
                  <td>
                    <DirectorySummary directory={project.directory} />
                    {canEdit && (
                      <button
                        type="button"
                        className="project-locations-toggle"
                        aria-label={`${project.name}的工作目录`}
                        aria-expanded={open}
                        aria-controls={open ? 'project-locations' : undefined}
                        onClick={() => setSelectedId(open ? null : project.id)}
                      >
                        编辑
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selected && (
        <section className="project-settings" id="project-locations" aria-labelledby="project-locations-heading">
          <h2 id="project-locations-heading">{selected.name}的工作目录</h2>
          <ProjectDirectoryForm key={selected.id} api={api} project={selected} refresh={refresh} />
        </section>
      )}
    </>
  );
}
