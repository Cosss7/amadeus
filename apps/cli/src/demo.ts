import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { freePort } from '../../../scripts/loopback-port.ts';
import { offlineEnvironment } from '../../../scripts/offline-environment.ts';
import { stopInstance } from './instance-control.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
mkdirSync(path.join(root, '.build'), { recursive: true });
const directory = mkdtempSync(path.join(root, '.build', 'demo-'));
const repository = path.join(directory, 'repository');
mkdirSync(repository);
function git(cwd: string, ...args: string[]): string {
  let executable = process.env.AMADEUS_GIT_BIN;
  if (executable && !path.isAbsolute(executable))
    throw new Error('AMADEUS_GIT_BIN must be an absolute executable path');
  if (!executable && process.platform === 'win32') {
    const candidate = path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd', 'git.exe');
    if (existsSync(candidate)) executable = candidate;
  }
  return execFileSync(executable || 'git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}
git(repository, 'init', '-q', '--template=');
git(repository, 'config', 'core.autocrlf', 'false');
const hooks = path.join(repository, '.git', 'disabled-hooks');
mkdirSync(hooks, { recursive: true });
git(repository, 'config', 'core.hooksPath', hooks);
writeFileSync(path.join(repository, 'README.md'), '# Amadeus workspace demo\n');
writeFileSync(path.join(repository, '.gitignore'), '.amadeus/\n');
git(repository, 'add', '-f', 'README.md', '.gitignore');
git(
  repository,
  '-c',
  'user.name=Amadeus Demo',
  '-c',
  'user.email=demo@example.invalid',
  '-c',
  'commit.gpgsign=false',
  'commit',
  '-qm',
  'Create isolated Git baseline for the Amadeus demo',
);
const baseRevision = git(repository, 'rev-parse', 'HEAD');
const configPath = path.join(directory, 'config.yaml');
const db = path.join(directory, 'projects.db');
const port = process.env.AMADEUS_PORT || (await freePort());
const base = `http://127.0.0.1:${port}`;
writeFileSync(configPath, '{}\n', { mode: 0o600 });
let log = '';
let failure: Error | undefined;
const child = spawn(
  process.execPath,
  [
    path.join(root, 'apps/cli/src/main.ts'),
    'up',
    '--addr',
    `127.0.0.1:${port}`,
    '--db',
    db,
    '--config',
    configPath,
    '--work-dir',
    repository,
  ],
  { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: offlineEnvironment() },
);
child.on('error', (error) => {
  failure = error;
});
child.stdout.on('data', (data: Buffer) => {
  log += data.toString();
});
child.stderr.on('data', (data: Buffer) => {
  log += data.toString();
});
async function request(endpoint: string, body?: unknown, method = 'POST'): Promise<any> {
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(base + endpoint, {
    headers,
    signal: AbortSignal.timeout(3000),
    ...(body === undefined ? {} : { method, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${endpoint}: ${response.status} ${await response.text()}`);
  return await response.json();
}
const deadline = Date.now() + 20_000;
async function wait<T>(label: string, probe: () => Promise<T | undefined>): Promise<T> {
  for (;;) {
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Demo launcher exited with ${child.signalCode ?? child.exitCode}`);
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Demo timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

let evidence: object | undefined;
try {
  await wait('owned service startup', async () => log.includes(`Amadeus: ${base}\n`) || undefined);
  const nodeId = await wait('execution readiness', async () => {
    const state = await request('/api/state');
    if (state.engines.some((engine: { id: string; available: boolean }) => engine.id === 'dsh' && engine.available))
      throw new Error('The demo requires dsh to be unavailable');
    return state.nodes.some((item: any) => item.id === state.defaultNodeId && item.ready)
      ? (state.defaultNodeId as string)
      : undefined;
  });
  const agent = await request('/api/agents', { name: 'fake', engineId: 'fake' });
  await request('/api/router-agent', { registeredAgentId: agent.id }, 'PUT');
  const project = await request('/api/projects', {
    name: 'Amadeus 演示项目',
    path: repository,
  });
  await wait('project directory', async () => {
    const location = await request(`/api/projects/${project.id}/directory`);
    if (location?.state === 'failed') throw new Error(location.failure.message);
    return location?.state === 'ready' ? true : undefined;
  });
  const created = await request('/api/threads', {
    clientId: randomUUID(),
    title: '在本机项目中接续协作',
    projectId: project.id,
    body: '读取这条 Thread 的背景并给出回复。',
    mention: { kind: 'registered_agent', id: agent.id },
  });
  const endpoint = `/api/threads/${created.thread.id}`;
  const waitForReply = (workId: string) =>
    wait('Agent reply', async () => {
      const detail = await request(endpoint);
      const work = detail.posts.find((item: any) => item.work?.id === workId)?.work;
      if (work?.state === 'failed') throw new Error(work.failure?.message || 'Fake execution failed');
      return work?.state === 'completed' ? detail : undefined;
    });
  const invited = created.posts[0].work;
  await waitForReply(invited.id);
  const resumed = await request(endpoint + '/posts', {
    clientId: randomUUID(),
    body: '请在原会话继续处理补充信息。',
    mention: { kind: 'thread_agent', id: invited.threadAgentId },
  });
  const thread = await waitForReply(resumed.work.id);
  const workspace = thread.workspaces.find((item: any) => item.nodeId === nodeId);
  const database = new DatabaseSync(db, { readOnly: true });
  try {
    const runs = database
      .prepare(
        `select execution_run.body from execution_run join work on work.id=execution_run.work_id
         where execution_run.thread_id=? and work.post_id is not null order by execution_run.rowid`,
      )
      .all(thread.thread.id)
      .map((row) => {
        const run = JSON.parse(String(row.body));
        return {
          workId: run.workId,
          nativeId: run.result?.handle?.nativeId,
          resumeNativeId: run.dispatch.resume?.nativeId,
          output: run.result?.output,
          finalPostId: run.finalPostId,
        };
      });
    evidence = {
      base,
      database: db,
      repository,
      project,
      agent,
      thread,
      runs,
      baseRevision,
      worktreeRevision: git(workspace.cwd, 'rev-parse', 'HEAD'),
      worktreeBaseline: readFileSync(path.join(workspace.cwd, 'README.md'), 'utf8'),
    };
  } finally {
    database.close();
  }
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
} finally {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit');
    try {
      if ((await stopInstance(root, base, 10_000, child.pid)) !== 'stopped')
        throw new Error('The demo launcher did not confirm a formal stop');
    } catch (error) {
      console.error(String(error));
      process.exitCode = 1;
      child.kill();
    }
    const timeout = setTimeout(() => child.kill(), 5000);
    try {
      await closed;
    } finally {
      clearTimeout(timeout);
    }
  } else if (evidence) {
    console.error('Demo launcher exited before a formal stop could be requested');
    process.exitCode = 1;
  }
  if (child.exitCode !== 0 || child.signalCode !== null) {
    console.error(`Demo launcher exited with ${child.signalCode ?? child.exitCode}`);
    process.exitCode = 1;
  }
  if (process.exitCode) console.error(log);
}
if (!process.exitCode && evidence) {
  console.log(JSON.stringify(evidence));
  console.log(`本机项目已完成发帖与原会话接续，演示实例已停止。项目数据库：${db}`);
}
