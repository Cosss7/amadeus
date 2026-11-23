import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkRuntimeNode, runtimeExecutables } from '../../apps/cli/src/runtime.ts';
import { openSession, provisionAccount } from '../session-fixture.ts';
import { resolveExecutable } from './config.mjs';
import { readNativeHistory, verifyNativeInputs, verifyNativeRun } from './native.mjs';

export function processAlive(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'expected a positive native process PID');
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export function launchProcess(label, executable, args, directory, secrets = [], managed = false) {
  const redact = (value) => secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), value);
  const owned = { label, output: '', error: undefined, expectedExit: false };
  owned.child = spawn(executable, args, {
    cwd: directory,
    windowsHide: true,
    stdio: [managed ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  owned.child.once('error', (error) => {
    owned.error = error;
  });
  owned.child.stdin?.on('error', (error) => {
    owned.controlError = error;
  });
  for (const stream of [owned.child.stdout, owned.child.stderr])
    stream?.on('data', (data) => {
      owned.output += redact(data.toString('utf8'));
    });
  owned.assertLive = () => {
    if (owned.error) throw new Error(`${label} could not start (${owned.error.code ?? 'spawn error'})`);
    if (owned.controlError) throw new Error(`${label} private control channel failed`);
    if (!owned.expectedExit && (owned.child.exitCode !== null || owned.child.signalCode !== null))
      throw new Error(`${label} exited unexpectedly; inspect its private acceptance log`);
  };
  return owned;
}

async function waitExit(owned, milliseconds) {
  const end = Date.now() + milliseconds;
  while (owned.child.exitCode === null && owned.child.signalCode === null && !owned.error) {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return true;
}

export async function stopProcess(owned, beforeStop) {
  if (!owned) return;
  owned.expectedExit = true;
  if (owned.error) return;
  const failures = [];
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
    } else owned.child.kill();
    if (!(await waitExit(owned, 12000))) {
      forced = true;
      owned.child.kill();
      if (!(await waitExit(owned, 3000)))
        failures.push(new Error(`${owned.label} did not exit after acceptance cleanup`));
      else failures.push(new Error(`${owned.label} required forced termination; its native cleanup was not confirmed`));
    }
  }
  if (beforeStop && !forced && owned.child.exitCode !== 0)
    failures.push(
      new Error(`${owned.label} graceful shutdown failed (exit ${owned.child.exitCode ?? owned.child.signalCode})`),
    );
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Owned process cleanup failed');
}

export async function withHarness(harness, work) {
  let failure;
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

export class Harness {
  constructor(root, directory, config, scenario, git, signal) {
    Object.assign(this, { root, directory, config, scenario, git, signal });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.repository = path.join(directory, 'repository');
    this.controlDatabase = path.join(directory, 'control.db');
    this.nodeDatabase = path.join(directory, 'amadeusd.db');
    this.token = randomBytes(32).toString('hex');
    this.nodeId = 'real-dsh-' + randomUUID();
    this.processes = [];
    this.threads = new Set();
    this.nativeInputs = undefined;
  }

  bodies(table, node = false) {
    assert.ok(
      ['execution_run', 'session', 'post', 'agent_post_operation', 'work_stop', 'command', 'agent_post'].includes(
        table,
      ),
    );
    const database = new DatabaseSync(node ? this.nodeDatabase : this.controlDatabase, { readOnly: true });
    try {
      return database
        .prepare(`select body from ${table} order by rowid`)
        .all()
        .map((row) => JSON.parse(String(row.body)));
    } finally {
      database.close();
    }
  }

  runs() {
    return this.bodies('execution_run');
  }
  commands() {
    return this.bodies('command', true).filter((command) => command.kind === 'dispatch');
  }
  nonce() {
    return randomBytes(16).toString('hex');
  }

  write(name, value) {
    const text = JSON.stringify(
      value,
      (_key, item) => (typeof item === 'string' ? item.split(this.token).join('[redacted]') : item),
      2,
    );
    writeFileSync(path.join(this.directory, name), text + '\n', { mode: 0o600 });
  }

  assertLive() {
    this.signal?.throwIfAborted();
    this.control?.assertLive();
    this.node?.assertLive();
    if (this.project) {
      const runs = this.runs();
      assert.ok(
        runs.length <= this.scenario.expectedEngineInputs,
        'unexpected extra engine input; this runner does not rerun failed scenarios',
      );
      assert.ok(
        runs.every((run) => !run.feedbackFor && !run.publicationFailure),
        'unexpected product correction would issue an additional engine input',
      );
    }
  }

  async wait(probe, description, timeout = this.config.timeoutMs) {
    const end = Date.now() + timeout;
    for (;;) {
      this.assertLive();
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() >= end) throw new Error(`Timed out: ${description}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async api(endpoint, body) {
    this.signal?.throwIfAborted();
    const signals = [AbortSignal.timeout(10000), ...(this.signal ? [this.signal] : [])];
    const headers = new Headers();
    if (this.cookie) headers.set('cookie', this.cookie);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(this.base + endpoint, {
      signal: AbortSignal.any(signals),
      headers,
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Acceptance API ${endpoint} returned ${response.status}`);
    return response.json();
  }

  async startControl() {
    this.control = launchProcess(
      `control-${this.processes.length}`,
      this.executables[0],
      ['-resolved', '-addr', `127.0.0.1:${this.port}`, '-db', this.controlDatabase],
      this.root,
      [this.token],
    );
    this.processes.push(this.control);
    await this.wait(
      async () => {
        try {
          return (await this.api('/health')).ok;
        } catch {
          return undefined;
        }
      },
      'control-plane startup',
      15000,
    );
  }

  async startNode() {
    this.node = launchProcess(
      `amadeusd-${this.processes.length}`,
      this.executables[1],
      ['-managed'],
      this.root,
      [this.token],
      true,
    );
    this.processes.push(this.node);
    this.node.child.stdin.write(JSON.stringify({ type: 'start', node: this.localConfig }) + '\n');
    await this.wait(
      async () => {
        const state = await this.api('/api/state');
        return state.nodes.some(
          (node) =>
            node.id === this.nodeId && node.ready && node.projects.some((project) => project.id === this.project.id),
        );
      },
      'amadeusd readiness',
      15000,
    );
  }

  async start() {
    mkdirSync(this.repository);
    const git = (...args) =>
      execFileSync(this.git, ['-c', 'core.longpaths=true', '-C', this.repository, ...args], {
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
    git('init', '-q', '--template=');
    const hooks = path.join(this.repository, '.git', 'disabled-hooks');
    mkdirSync(hooks, { recursive: true });
    git('config', 'core.hooksPath', hooks);
    git('config', 'core.autocrlf', 'false');
    writeFileSync(path.join(this.repository, '.gitignore'), '.amadeus/\n');
    writeFileSync(path.join(this.repository, 'README.md'), '# Isolated real dsh acceptance\n');
    git('add', '-f', '.gitignore', 'README.md');
    git(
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
    this.baseRevision = git('rev-parse', 'HEAD');
    const extension = process.platform === 'win32' ? '.exe' : '';
    this.executables = runtimeExecutables(
      this.root,
      ['control-plane', 'amadeusd'].map((name) => path.join(this.root, '.build', name + extension)),
    );
    checkRuntimeNode(this.executables[1]);
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    this.base = `http://127.0.0.1:${this.port}`;
    await this.startControl();
    const account = provisionAccount(
      this.executables[0],
      this.root,
      this.controlDatabase,
      'manual-acceptance',
      '验收用户',
    );
    ({ cookie: this.cookie } = await openSession(this.base, account));
    await this.api('/api/nodes/enroll', { nodeId: this.nodeId, name: 'Manual real dsh acceptance', token: this.token });
    this.project = await this.api('/api/projects', {
      name: this.scenario.name,
      repository: this.repository,
      nodeId: this.nodeId,
    });
    this.agents = [];
    for (const agent of this.config.agents)
      this.agents.push(await this.api('/api/agents', { ...agent, engineId: 'dsh' }));
    this.localConfig = {
      nodeId: this.nodeId,
      name: 'Manual real dsh acceptance',
      token: this.token,
      url: this.base.replace('http:', 'ws:') + '/ws/amadeusd',
      database: this.nodeDatabase,
      maxConcurrent: 1,
      roots: [this.directory],
      projects: [{ id: this.project.id, repository: this.repository }],
      autoProjects: false,
      engine: 'dsh',
      gitBin: this.git,
      dsh: {
        ...this.config.dsh,
        model: 'deepseek-flash',
        command: [resolveExecutable(this.config.dsh.command[0]), ...this.config.dsh.command.slice(1)],
      },
    };
    await this.startNode();
  }

  async create(title, body) {
    const detail = await this.api('/api/threads', { clientId: randomUUID(), title, projectId: this.project.id, body });
    this.threads.add(detail.thread.id);
    return detail;
  }
  post(threadId, body) {
    return this.api(`/api/threads/${threadId}/posts`, { clientId: randomUUID(), body });
  }
  detail(threadId) {
    return this.api(`/api/threads/${threadId}`);
  }

  async complete(work) {
    const run = await this.wait(() => {
      const run = this.runs().find((item) => item.workId === work.id);
      if (run?.state === 'failed') throw new Error(`Engine work failed (${run.failure?.code ?? 'unknown'})`);
      return run?.result?.state === 'completed' && run.finalPostId && !run.nodeHeld && !run.threadHeld
        ? run
        : undefined;
    }, 'native work and final Post');
    const detail = await this.detail(run.threadId);
    const post = detail.posts.find((item) => item.id === run.finalPostId);
    assert.equal(post?.body, run.result.output);
    assert.equal(post.author.id, run.dispatch.execution.agentId);
    const command = this.commands().find((item) => item.commandId === run.dispatch.commandId);
    assert.equal(JSON.parse(command.fingerprint).payload.input, run.dispatch.input);
    assert.equal(command.workspace.cwd, detail.workspace.cwd);
    assert.equal(run.result.handle.nativeId, command.handle.nativeId);
    assert.equal(detail.workspace.baseRevision, this.baseRevision);
    return run;
  }

  verifyNative() {
    const runs = this.runs();
    const posts = this.bodies('post');
    const ids = [
      ...new Set(
        runs.map(
          (run) =>
            run.result?.handle?.nativeId ??
            this.bodies('session').find((session) => session.id === run.dispatch.execution.sessionId)?.handle?.nativeId,
        ),
      ),
    ];
    const spans = new Map();
    let actualEngineInputs = 0;
    for (const nativeId of ids) {
      assert.ok(nativeId, 'all executed work must retain a native handle');
      const group = runs.filter(
        (run) =>
          (run.result?.handle?.nativeId ??
            this.bodies('session').find((session) => session.id === run.dispatch.execution.sessionId)?.handle
              ?.nativeId) === nativeId,
      );
      const records = readNativeHistory(this.config.dsh.home, nativeId);
      actualEngineInputs += verifyNativeInputs(records, group);
      for (const run of group)
        spans.set(
          run.id,
          verifyNativeRun(
            records,
            run,
            posts.find((post) => post.id === run.finalPostId),
            this.config.dsh.provider,
          ),
        );
    }
    assert.equal(actualEngineInputs, this.scenario.expectedEngineInputs);
    this.nativeInputs = actualEngineInputs;
    this.write('native-evidence.json', {
      actualEngineInputs,
      nativeSessions: ids.length,
      verifiedRunIds: [...spans.keys()],
      finalTextAndConfigurationVerified: true,
    });
    return spans;
  }

  async stopNode() {
    await stopProcess(this.node, async () => {
      this.node.child.stdin.end('{"type":"stop"}\n');
    });
  }

  async restart() {
    await this.stopNode();
    await stopProcess(this.control);
    await this.startControl();
    await this.startNode();
  }

  counts() {
    try {
      const runs = this.runs();
      return {
        expectedEngineInputs: this.scenario.expectedEngineInputs,
        actualEngineInputs: this.nativeInputs ?? null,
        confirmedSubmittedInputs: runs.filter((run) => run.inputAccepted || run.started).length,
        completedInputs: runs.filter((run) => run.result?.state === 'completed').length,
        dispatches: runs.length,
      };
    } catch {
      return { expectedEngineInputs: this.scenario.expectedEngineInputs, actualEngineInputs: null };
    }
  }

  async cleanup() {
    const failures = [];
    try {
      await this.stopNode();
    } catch (error) {
      failures.push(error);
    }
    try {
      await stopProcess(this.control);
    } catch (error) {
      failures.push(error);
    }
    for (const owned of this.processes)
      writeFileSync(path.join(this.directory, owned.label + '.log'), owned.output, { mode: 0o600 });
    for (const [table, node] of [
      ['execution_run', false],
      ['session', false],
      ['post', false],
      ['agent_post_operation', false],
      ['work_stop', false],
      ['command', true],
      ['agent_post', true],
    ]) {
      try {
        this.write((node ? 'node-' : '') + table + '.json', this.bodies(table, node));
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
