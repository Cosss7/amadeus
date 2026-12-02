import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentExecutionConfig,
  AgentView,
  MentionInput,
  PostView,
  ProjectView,
  ThreadDetail,
  WorkView,
} from '../../packages/contract/src/index.ts';
import { freePort } from '../loopback-port.ts';
import { offlineEnvironment } from '../offline-environment.ts';
import { resolveExecutable, type RealDshAcceptanceConfig, type RealDshScenarioSpec } from './config.ts';
import {
  readNativeHistory,
  userMessageSpans,
  verifyNativeInputs,
  verifyNativeRun,
  type NativeHistoryRecord,
  type VerifiablePost,
  type VerifiablePostOperation,
  type VerifiableRun,
} from './native.ts';

export interface OwnedChildProcess {
  readonly label: string;
  readonly child: ChildProcess;
  output: string;
  error: NodeJS.ErrnoException | undefined;
  controlError: Error | undefined;
  expectedExit: boolean;
  assertLive: () => void;
}

export interface RunTableRow {
  readonly id: string;
  readonly work_id: string;
  readonly thread_id: string;
  readonly session_id: string;
  readonly workspace_id: string | null;
  readonly status: string;
  readonly os_pgid: number | null;
  readonly native_session_id: string | null;
  readonly terminal_output: string | null;
  readonly failure_code: string | null;
  readonly failure_message: string | null;
  readonly published_post_id: string | null;
  readonly released_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SessionTableRow {
  readonly id: string;
  readonly kind: 'worker' | 'router';
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly registered_agent_id: string | null;
  readonly driver_id: string;
  readonly config_json: string;
  readonly native_session_id: string | null;
}

export interface WorkTableRow {
  readonly id: string;
  readonly thread_id: string;
  readonly post_id: string;
  readonly kind: 'worker' | 'router' | 'worker_preparation';
  readonly thread_agent_id: string | null;
  readonly session_id: string;
  readonly sequence: number;
  readonly state: string;
  readonly diagnostic_phase: string | null;
  readonly diagnostic_message: string | null;
}

export interface PostTableRow {
  readonly id: string;
  readonly thread_id: string;
  readonly sequence: number;
  readonly author_kind: string;
  readonly author_id: string;
  readonly author_name: string;
  readonly current_body: string;
}

export interface AgentPostOperationRow {
  readonly run_id: string;
  readonly request_id: string;
  readonly payload_fingerprint: string;
  readonly response_json: string;
  readonly created_at: string;
}

export interface HarnessCounts {
  readonly expectedDriverInputs: number;
  readonly actualDriverInputs: number | null;
  readonly confirmedSubmittedInputs?: number | undefined;
  readonly completedInputs?: number | undefined;
  readonly dispatches?: number | undefined;
}

export interface HarnessLifecycle {
  start: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export function processAlive(pid: number): boolean {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'expected a positive native process PID');
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export function launchProcess(
  label: string,
  executable: string,
  args: readonly string[],
  directory: string,
  secrets: readonly string[] = [],
  options: { readonly managed?: boolean | undefined; readonly env?: NodeJS.ProcessEnv | undefined } = {},
): OwnedChildProcess {
  const redact = (value: string) => secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), value);
  const child = spawn(executable, args, {
    cwd: directory,
    env: options.env,
    windowsHide: true,
    stdio: [options.managed ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const owned: OwnedChildProcess = {
    label,
    child,
    output: '',
    error: undefined,
    controlError: undefined,
    expectedExit: false,
    assertLive() {
      if (owned.error) throw new Error(`${label} could not start (${owned.error.code ?? 'spawn error'})`);
      if (owned.controlError) throw new Error(`${label} private control channel failed`);
      if (!owned.expectedExit && (owned.child.exitCode !== null || owned.child.signalCode !== null)) {
        throw new Error(`${label} exited unexpectedly; inspect its private acceptance log`);
      }
    },
  };
  child.once('error', (error: NodeJS.ErrnoException) => {
    owned.error = error;
  });
  child.stdin?.on('error', (error: Error) => {
    owned.controlError = error;
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (data: Buffer | string) => {
      owned.output += redact(data.toString('utf8'));
    });
  }
  return owned;
}

async function waitExit(owned: OwnedChildProcess, milliseconds: number): Promise<boolean> {
  const end = Date.now() + milliseconds;
  while (owned.child.exitCode === null && owned.child.signalCode === null && !owned.error) {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return true;
}

export async function stopProcess(
  owned: OwnedChildProcess | undefined,
  beforeStop?: () => Promise<void>,
): Promise<void> {
  if (!owned) return;
  owned.expectedExit = true;
  if (owned.error) return;
  const failures: unknown[] = [];
  let forced = false;
  if (owned.child.exitCode === null && owned.child.signalCode === null) {
    if (beforeStop) {
      try {
        await beforeStop();
      } catch (error) {
        failures.push(error);
        forced = true;
        owned.child.kill();
      }
    } else {
      owned.child.kill();
    }
    if (!(await waitExit(owned, 12_000))) {
      forced = true;
      owned.child.kill();
      if (!(await waitExit(owned, 3_000))) {
        failures.push(new Error(`${owned.label} did not exit after acceptance cleanup`));
      } else {
        failures.push(new Error(`${owned.label} required forced termination; its native cleanup was not confirmed`));
      }
    }
  }
  if (beforeStop && !forced && owned.child.exitCode !== 0) {
    failures.push(
      new Error(`${owned.label} graceful shutdown failed (exit ${owned.child.exitCode ?? owned.child.signalCode})`),
    );
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Owned process cleanup failed');
}

export async function withHarness<T extends HarnessLifecycle, R>(
  harness: T,
  work: (harness: T) => Promise<R>,
): Promise<R> {
  let failure: unknown;
  try {
    await harness.start();
    return await work(harness);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await harness.cleanup();
    } catch (error) {
      if (failure) throw new AggregateError([failure, error], 'Acceptance and cleanup failed');
      throw error;
    }
  }
}

export interface LocalDaemonYamlConfig {
  addr: string;
  database: string;
  execution: {
    maxConcurrent: number;
    roots: string[];
    gitBin: string;
    workspaceRoot: string;
  };
  drivers: {
    dsh: {
      command: string[];
      home: string;
      profile: string;
      provider: string;
    };
  };
}

export class Harness implements HarnessLifecycle {
  readonly root: string;
  readonly directory: string;
  readonly config: RealDshAcceptanceConfig;
  readonly scenario: RealDshScenarioSpec;
  readonly git: string;
  readonly signal: AbortSignal | undefined;
  readonly repository: string;
  readonly database: string;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly cliEntry: string;
  readonly processes: OwnedChildProcess[] = [];
  readonly threads = new Set<string>();

  localConfig!: LocalDaemonYamlConfig;
  base = '';
  addr = '';
  baseRevision = '';
  daemonPid: number | undefined;
  appRunning = false;
  agents: AgentView[] = [];
  project: ProjectView | undefined;
  nativeInputs: number | undefined;

  constructor(
    root: string,
    directory: string,
    config: RealDshAcceptanceConfig,
    scenario: RealDshScenarioSpec,
    git: string,
    signal?: AbortSignal,
  ) {
    this.root = root;
    this.directory = directory;
    this.config = config;
    this.scenario = scenario;
    this.git = git;
    this.signal = signal;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.repository = path.join(directory, 'repository');
    this.database = path.join(directory, 'projects.db');
    this.stateDir = path.join(directory, 'state');
    this.workspaceRoot = path.join(directory, 'workspaces');
    this.cliEntry = path.join(root, 'apps', 'cli', 'src', 'main.ts');
  }

  private daemonEnv(): NodeJS.ProcessEnv {
    return {
      ...offlineEnvironment(),
      AMADEUS_STATE_DIR: this.stateDir,
    };
  }

  queryTable<T>(table: 'runs' | 'works' | 'sessions' | 'posts' | 'agent_post_operations' | 'thread_workspaces'): T[] {
    const db = new DatabaseSync(this.database, { readOnly: true });
    try {
      return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as unknown as T[];
    } finally {
      db.close();
    }
  }

  runs(): RunTableRow[] {
    return this.queryTable<RunTableRow>('runs');
  }

  works(): WorkTableRow[] {
    return this.queryTable<WorkTableRow>('works');
  }

  sessions(): SessionTableRow[] {
    return this.queryTable<SessionTableRow>('sessions');
  }

  posts(): PostTableRow[] {
    return this.queryTable<PostTableRow>('posts');
  }

  postOperations(): VerifiablePostOperation[] {
    return this.queryTable<AgentPostOperationRow>('agent_post_operations').map((row) => ({
      requestId: row.request_id,
      response: JSON.parse(row.response_json) as VerifiablePostOperation['response'],
    }));
  }

  nonce(): string {
    return randomBytes(16).toString('hex');
  }

  write(name: string, value: unknown): void {
    writeFileSync(path.join(this.directory, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  }

  assertLive(): void {
    this.signal?.throwIfAborted();
  }

  async wait<T>(
    probe: () => Promise<T | undefined | false> | T | undefined | false,
    description: string,
    timeout = this.config.timeoutMs,
  ): Promise<T> {
    const end = Date.now() + timeout;
    for (;;) {
      this.assertLive();
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() >= end) throw new Error(`Timed out: ${description}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async api<T = unknown>(endpoint: string, body?: unknown, method = 'POST'): Promise<T> {
    this.signal?.throwIfAborted();
    const signals = [AbortSignal.timeout(10_000), ...(this.signal ? [this.signal] : [])];
    const headers = new Headers();
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(this.base + endpoint, {
      signal: AbortSignal.any(signals),
      headers,
      ...(body === undefined ? {} : { method, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Acceptance API ${endpoint} returned ${response.status}`);
    return (await response.json()) as T;
  }

  async startApp(): Promise<void> {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const configPath = path.join(this.directory, 'amadeusd.yaml');
    this.write('amadeusd.yaml', this.localConfig);
    const up = launchProcess(
      `amadeus-up-${this.processes.length}`,
      process.execPath,
      [this.cliEntry, 'up', '--config', configPath],
      this.root,
      [],
      { env: this.daemonEnv() },
    );
    up.expectedExit = true;
    this.processes.push(up);
    this.appRunning = true;
    const exited = await waitExit(up, 35_000);
    if (!exited) {
      await stopProcess(up);
      throw new Error('amadeus up timed out');
    }
    assert.equal(up.child.exitCode, 0, `amadeus up failed: ${up.output}`);
    const health = await this.api<{ readonly ok: boolean; readonly pid: number }>('/health');
    assert.equal(health.ok, true);
    this.daemonPid = health.pid;
  }

  async start(): Promise<void> {
    mkdirSync(this.repository);
    const runGit = (...args: string[]) =>
      execFileSync(this.git, ['-c', 'core.longpaths=true', '-C', this.repository, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: {
          ...process.env,
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_TERMINAL_PROMPT: '0',
        },
      }).trim();
    runGit('init', '-q', '--template=');
    const hooks = path.join(this.repository, '.git', 'disabled-hooks');
    mkdirSync(hooks, { recursive: true });
    runGit('config', 'core.hooksPath', hooks);
    runGit('config', 'core.autocrlf', 'false');
    writeFileSync(path.join(this.repository, '.gitignore'), '.amadeus/\n');
    writeFileSync(path.join(this.repository, 'README.md'), '# Isolated real dsh acceptance\n');
    runGit('add', '-f', '.gitignore', 'README.md');
    runGit(
      '-c',
      'user.name=Amadeus Acceptance',
      '-c',
      'user.email=acceptance@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Create isolated acceptance baseline',
    );
    this.baseRevision = runGit('rev-parse', 'HEAD');

    const port = await freePort();
    this.addr = `127.0.0.1:${port}`;
    this.base = `http://${this.addr}`;
    const [program, ...args] = this.config.dsh.command;
    const executable = resolveExecutable(program!);
    assert.ok(executable, 'dsh.command executable was not found');
    const resolvedArgs = [...args];
    if (
      /^(node(?:\.exe)?|nodejs)$/i.test(path.basename(executable)) &&
      resolvedArgs[0] &&
      !resolvedArgs[0].startsWith('-')
    ) {
      resolvedArgs[0] = path.resolve(resolvedArgs[0]);
    }
    this.localConfig = {
      addr: this.addr,
      database: this.database,
      execution: {
        maxConcurrent: 1,
        roots: [this.directory],
        gitBin: this.git,
        workspaceRoot: this.workspaceRoot,
      },
      drivers: {
        dsh: {
          ...this.config.dsh,
          command: [path.resolve(executable), ...resolvedArgs],
        },
      },
    };
    await this.startApp();
    const { model, options } = this.config.agents[0];
    await this.api(
      '/api/router-agent',
      {
        driverId: 'dsh',
        model,
        ...(options?.reasoningEffort !== undefined ? { options: { reasoningEffort: options.reasoningEffort } } : {}),
      },
      'PUT',
    );
    this.agents = [];
    for (const agent of this.config.agents) {
      this.agents.push(
        await this.api<AgentView>('/api/agents', {
          name: agent.name,
          driverId: 'dsh',
          model: agent.model,
          ...(agent.options?.reasoningEffort !== undefined
            ? { options: { reasoningEffort: agent.options.reasoningEffort } }
            : {}),
        }),
      );
    }
    this.project = await this.api<ProjectView>('/api/projects', {
      name: this.scenario.name,
      path: this.repository,
    });
  }

  async create(title: string, body: string, mention?: MentionInput): Promise<ThreadDetail> {
    assert.ok(this.project, 'Project must be initialized before creating a thread');
    const detail = await this.api<ThreadDetail>('/api/threads', {
      clientId: randomUUID(),
      title,
      projectId: this.project.id,
      body,
      ...(mention !== undefined ? { mention } : {}),
    });
    this.threads.add(detail.thread.id);
    return detail;
  }

  post(threadId: string, body: string, mention?: MentionInput): Promise<PostView> {
    return this.api<PostView>(`/api/threads/${threadId}/posts`, {
      clientId: randomUUID(),
      body,
      ...(mention !== undefined ? { mention } : {}),
    });
  }

  detail(threadId: string): Promise<ThreadDetail> {
    return this.api<ThreadDetail>(`/api/threads/${threadId}`);
  }

  async complete(
    work: WorkView,
  ): Promise<{ readonly detail: ThreadDetail; readonly work: WorkView; readonly reply: PostView }> {
    const settled = await this.wait(async () => {
      const detail = await this.detail(work.threadId);
      const triggerPost = detail.posts.find((p) => p.work?.id === work.id);
      const currentWork = triggerPost?.work;
      if (!currentWork) return undefined;
      if (currentWork.state === 'failed' || currentWork.state === 'interrupted') {
        throw new Error(`Driver work failed (${currentWork.diagnostic?.message ?? currentWork.state})`);
      }
      if (currentWork.state === 'completed' && !currentWork.canStop && !currentWork.cleanupPending) {
        const triggerIndex = detail.posts.findIndex((p) => p.id === triggerPost.id);
        const reply = detail.posts
          .slice(triggerIndex + 1)
          .filter((p) => p.author.id === currentWork.threadAgentId)
          .at(-1);
        if (reply) {
          return { detail, work: currentWork, reply };
        }
      }
      return undefined;
    }, 'native work and final Post');

    assert.equal(settled.detail.workspace?.state, 'ready');
    assert.equal(settled.detail.workspace?.baseCommit, this.baseRevision);
    return settled;
  }

  async verifyNative(): Promise<Map<string, readonly NativeHistoryRecord[]>> {
    await this.stopApp();
    const runs = this.runs();
    const sessions = this.sessions();
    const works = this.works();
    const posts = this.posts();
    const workspaces = this.queryTable<{ readonly id: string; readonly cwd: string | null }>('thread_workspaces');

    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const workById = new Map(works.map((w) => [w.id, w]));
    const postById = new Map<string, VerifiablePost>(
      posts.map((p) => [p.id, { id: p.id, body: p.current_body, authorId: p.author_id }]),
    );
    const workspaceById = new Map(workspaces.map((ws) => [ws.id, ws]));

    const byNativeId = new Map<string, RunTableRow[]>();
    for (const run of runs) {
      const nativeId = run.native_session_id ?? sessionById.get(run.session_id)?.native_session_id;
      assert.ok(nativeId, 'all executed work must retain a native handle');
      const group = byNativeId.get(nativeId) ?? [];
      group.push(run);
      byNativeId.set(nativeId, group);
    }

    const spans = new Map<string, readonly NativeHistoryRecord[]>();
    let actualDriverInputs = 0;

    for (const [nativeId, group] of byNativeId) {
      const firstSession = sessionById.get(group[0]!.session_id);
      const isRouter = firstSession?.kind === 'router';
      const records = isRouter
        ? readNativeHistory(path.join(this.workspaceRoot, 'router-history'), nativeId, true)
        : readNativeHistory(this.config.dsh.home, nativeId, false);

      const routerSessionCwd = path.join(this.workspaceRoot, 'router', group[0]!.id);
      const verifiableRuns: VerifiableRun[] = group.map((run) => {
        const session = sessionById.get(run.session_id);
        const work = workById.get(run.work_id);
        const parsedConfig = session ? (JSON.parse(session.config_json) as AgentExecutionConfig) : { driverId: 'dsh' };
        const ws = run.workspace_id ? workspaceById.get(run.workspace_id) : undefined;
        return {
          id: run.id,
          status: run.status,
          role: session?.kind === 'router' ? 'router' : 'worker',
          cwd: isRouter ? routerSessionCwd : (ws?.cwd ?? undefined),
          threadAgentId: work?.thread_agent_id ?? undefined,
          publishedPostId: run.published_post_id ?? undefined,
          terminalOutput: run.terminal_output ?? undefined,
          config: parsedConfig,
        };
      });

      actualDriverInputs += verifyNativeInputs(records, verifiableRuns);
      const sessionSpans = userMessageSpans(records);
      verifiableRuns.forEach((vRun, idx) => {
        const span = sessionSpans[idx]!;
        spans.set(
          vRun.id,
          verifyNativeRun(
            records,
            span,
            vRun,
            vRun.publishedPostId ? postById.get(vRun.publishedPostId) : undefined,
            this.config.dsh.provider,
          ),
        );
      });
    }

    assert.equal(actualDriverInputs, this.scenario.expectedDriverInputs);
    this.nativeInputs = actualDriverInputs;
    this.write('native-evidence.json', {
      actualDriverInputs,
      nativeSessions: byNativeId.size,
      verifiedRunIds: [...spans.keys()],
      finalTextAndConfigurationVerified: true,
    });
    return spans;
  }

  async stopApp(): Promise<void> {
    if (!this.appRunning) return;
    const down = launchProcess(
      `amadeus-down-${this.processes.length}`,
      process.execPath,
      [this.cliEntry, 'down', '--addr', this.addr],
      this.root,
      [],
      { env: this.daemonEnv() },
    );
    down.expectedExit = true;
    this.processes.push(down);
    const exited = await waitExit(down, 30_000);
    if (!exited) {
      await stopProcess(down);
      throw new Error('amadeus down timed out');
    }
    assert.equal(down.child.exitCode, 0, `amadeus down failed: ${down.output}`);
    this.appRunning = false;
  }

  async restart(): Promise<void> {
    await this.stopApp();
    await this.startApp();
  }

  counts(): HarnessCounts {
    try {
      const runs = this.runs();
      return {
        expectedDriverInputs: this.scenario.expectedDriverInputs,
        actualDriverInputs: this.nativeInputs ?? null,
        confirmedSubmittedInputs: runs.filter((run) => run.status !== 'claimed').length,
        completedInputs: runs.filter((run) => run.status === 'completed').length,
        dispatches: runs.length,
      };
    } catch {
      return { expectedDriverInputs: this.scenario.expectedDriverInputs, actualDriverInputs: null };
    }
  }

  async cleanup(): Promise<void> {
    const failures: unknown[] = [];
    try {
      await this.stopApp();
    } catch (error) {
      failures.push(error);
    }
    for (const owned of this.processes) {
      writeFileSync(path.join(this.directory, owned.label + '.log'), owned.output, { mode: 0o600 });
    }
    for (const table of ['runs', 'works', 'sessions', 'posts', 'agent_post_operations'] as const) {
      try {
        this.write(table + '.json', this.queryTable(table));
      } catch {
        /* Startup can fail before a database exists. */
      }
    }
    this.write(
      'processes.json',
      this.processes.map((owned) => ({
        label: owned.label,
        pid: owned.child.pid,
        exitCode: owned.child.exitCode,
        signalCode: owned.child.signalCode,
        spawnError: owned.error?.code,
      })),
    );
    if (failures.length) throw new AggregateError(failures, 'Acceptance cleanup was incomplete');
  }
}
