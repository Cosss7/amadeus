import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveConfig, type LocalConfig } from './local-node.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
mkdirSync(path.join(root, '.build'), { recursive: true });
const directory = mkdtempSync(path.join(root, '.build', 'demo-'));
const repository = path.join(directory, 'repository');
mkdirSync(repository);
function git(cwd: string, ...args: string[]): string {
  let executable = process.env.TINA_GIT_BIN;
  if (executable && !path.isAbsolute(executable)) throw new Error('TINA_GIT_BIN must be an absolute executable path');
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
writeFileSync(path.join(repository, 'README.md'), '# Tina workspace demo\n');
writeFileSync(path.join(repository, '.gitignore'), '.tina/\n');
git(repository, 'add', '-f', 'README.md', '.gitignore');
git(
  repository,
  '-c',
  'user.name=Tina Demo',
  '-c',
  'user.email=demo@example.invalid',
  '-c',
  'commit.gpgsign=false',
  'commit',
  '-qm',
  'Create isolated Git baseline for the Tina demo',
);
const baseRevision = git(repository, 'rev-parse', 'HEAD');
const configPath = path.join(directory, 'tinad.json');
const db = process.env.TINA_CONTROL_DB || path.join(directory, 'control-plane.db');
const port = process.env.TINA_PORT || '7801';
const base = `http://127.0.0.1:${port}`;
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
    '--node-config',
    configPath,
    '--work-dir',
    repository,
    '--engine',
    'fake',
  ],
  { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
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
async function request(endpoint: string, body?: unknown): Promise<any> {
  const response = await fetch(
    base + endpoint,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  if (!response.ok) throw new Error(`${endpoint}: ${response.status} ${await response.text()}`);
  return await response.json();
}
async function wait<T>(probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (failure) throw failure;
    if (child.exitCode !== null) throw new Error(log);
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Demo timeout\n' + log);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
try {
  await wait(async () => {
    try {
      return (await request('/api/state')).nodes.some((node: any) => node.ready) ? true : undefined;
    } catch {
      return undefined;
    }
  });
  await request('/api/agents', {
    name: 'dsh',
    engineId: 'dsh',
    model: 'deepseek-flash',
    options: { reasoningEffort: 'off', maxTokens: 4096 },
  });
  await request('/api/agents', {
    name: 'helper',
    engineId: 'dsh',
    model: 'deepseek-flash',
    options: { reasoningEffort: 'off', maxTokens: 8192 },
  });
  const project = await request('/api/projects', { name: 'Tina 演示项目', repository });
  const state = await wait(async () => {
    const state = await request('/api/state');
    return state.nodes.some((node: any) => node.ready && node.projects.some((item: any) => item.id === project.id))
      ? state
      : undefined;
  });
  const created = await request('/api/threads', {
    clientId: randomUUID(),
    title: '记录项目协作背景',
    projectId: project.id,
    body: '先记录这一轮工作背景。\n\n- 明确要解决的问题\n- 持续补充交流',
  });
  await request(`/api/threads/${created.thread.id}/posts`, {
    clientId: randomUUID(),
    body: '补充：下次打开这条 Thread 时，可以沿用这些背景继续交流。',
  });
  const post = (body: string) => request(`/api/threads/${created.thread.id}/posts`, { clientId: randomUUID(), body });
  const invited = await post('@dsh 分析这条 Thread 中记录的项目背景。');
  await post('@dsh 分析这条 Thread 中记录的项目背景。');
  await post(`@${invited.work.participantName} 根据补充信息继续分析。`);
  await post('@helper 从另一个角度检查这些背景。');
  const thread = await wait(async () => {
    const detail = await request(`/api/threads/${created.thread.id}`);
    if (detail.workspace.state === 'failed') throw new Error(detail.workspace.failure.message);
    return detail.workspace.state === 'ready' ? detail : undefined;
  });
  console.log(
    JSON.stringify({
      projects: state.projects,
      agents: await request('/api/agents'),
      nodes: state.nodes,
      threads: await request('/api/threads'),
      thread,
      queue: thread.posts.flatMap((post: any) => (post.work ? [post.work] : [])),
      workspaceEvidence: {
        repository,
        baseRevision,
        worktreeRevision: git(thread.workspace.cwd, 'rev-parse', 'HEAD'),
        content: readFileSync(path.join(thread.workspace.cwd, 'README.md'), 'utf8'),
      },
    }),
  );
  console.log('Thread 工作区已准备，邀请与接续已记录，工作已排队；控制面数据库：' + db);
} catch (error) {
  console.error(String(error) + '\n' + log);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as LocalConfig;
      config.stopping = true;
      saveConfig(configPath, config);
    } catch {
      child.kill();
    }
    const timeout = setTimeout(() => {
      child.kill();
    }, 10_000);
    await once(child, 'exit');
    clearTimeout(timeout);
  }
}
