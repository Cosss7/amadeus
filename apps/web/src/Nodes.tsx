import { useRef, useState, type FormEvent } from 'react';
import type { NodeRegistration, NodeView, WorkspaceAPI } from './api.ts';

export interface NodeConfiguration {
  filename: string;
  href: string;
}

export function NodeOptions({ nodes }: { nodes: NodeView[] }) {
  return nodes.map((node) => (
    <option key={node.id} value={node.id}>
      {node.name}
      {nodes.some((other) => other.id !== node.id && other.name === node.name) ? `（${node.id}）` : ''}
      {!node.online ? ' · 离线' : ''}
    </option>
  ));
}

function registrationFile(node: NodeRegistration): NodeConfiguration {
  const url = new URL('/ws/amadeusd', window.location.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const yaml = [
    'node:',
    `  nodeId: ${JSON.stringify(node.nodeId)}`,
    `  name: ${JSON.stringify(node.name)}`,
    `  url: ${JSON.stringify(url.href)}`,
    `  token: ${JSON.stringify(node.token)}`,
    `  database: ${JSON.stringify(`.amadeus/amadeusd-${node.nodeId}.db`)}`,
    '',
  ].join('\n');
  return {
    filename: `amadeusd-${node.nodeId}.yaml`,
    href: URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' })),
  };
}

function NodeDirectory({ nodes }: { nodes: NodeView[] }) {
  if (!nodes.length) return <p className="empty">还没有注册节点</p>;
  return (
    <div className="table-scroll">
      <table className="nodes-table">
        <thead>
          <tr>
            <th>名称</th>
            <th>连接</th>
            <th>引擎</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => (
            <tr key={node.id}>
              <td className="name-cell">{node.name}</td>
              <td>
                <span className={`status ${node.ready ? 'available' : ''}`}>
                  {node.ready ? '就绪' : node.online ? '正在登记' : '离线'}
                </span>
              </td>
              <td>
                {node.engines.map((engine) => (
                  <span className={`status line-status ${engine.available ? 'available' : ''}`} key={engine.id}>
                    {engine.id}（{engine.available ? '可用' : '不可用'}）
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NodeForm({
  api,
  download,
  onRegistered,
}: {
  api: WorkspaceAPI;
  download: NodeConfiguration | null;
  onRegistered: (node: NodeView, configuration: NodeConfiguration) => void;
}) {
  const submitting = useRef(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !name.trim()) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    try {
      const node = await api.registerNode(name.trim());
      onRegistered(
        {
          id: node.nodeId,
          name: node.name,
          ready: false,
          online: false,
          lastSeenAt: '',
          version: '',
          engines: [],
        },
        registrationFile(node),
      );
      setName('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <form className="create-form" onSubmit={(event) => void submit(event)}>
      <h2>注册节点</h2>
      <fieldset disabled={saving}>
        <label htmlFor="node-name">节点名称</label>
        <input
          id="node-name"
          name="name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          autoComplete="off"
        />
        <button className="primary" type="submit">
          {saving ? '注册中…' : '注册'}
        </button>
      </fieldset>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {download && (
        <div className="node-configuration" role="status">
          <a href={download.href} download={download.filename}>
            下载节点配置
          </a>
          <p>
            在执行机器运行 <code>amadeusd -config {download.filename}</code>。
          </p>
        </div>
      )}
    </form>
  );
}

export function NodeSettings({
  api,
  nodes,
  download,
  onRegistered,
}: {
  api: WorkspaceAPI;
  nodes: NodeView[];
  download: NodeConfiguration | null;
  onRegistered: (node: NodeView, configuration: NodeConfiguration) => void;
}) {
  return (
    <div className="workspace">
      <section className="collection" aria-label="已注册节点">
        <NodeDirectory nodes={nodes} />
      </section>
      <NodeForm api={api} download={download} onRegistered={onRegistered} />
    </div>
  );
}
