/** Persisted task discussions use the real HTTP/WS dispatch path with an offline engine. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXE = process.platform === 'win32' ? '.exe' : '';

interface Run {
  id: string;
  state: string;
  purpose: string;
  sessionId: string;
  needsReconciliation: boolean;
  contextEntryIds?: string[];
  stop?: { activityStopped: boolean; root: string; workload: string };
}
interface ThreadMessage {
  id: string;
  text: string;
  agentId?: string;
  state: string;
  waitingReason: string;
  attempts: Run[];
  replyEntryId?: string;
}
interface ThreadEntry {
  id: string;
  kind: string;
  text: string;
  actor: string;
  replyTo?: string;
  runId?: string;
  reportId?: string;
  approvalId?: string;
}
interface Thread {
  projectId: string;
  taskId: string;
  entries: ThreadEntry[];
  messages: ThreadMessage[];
}
interface Card {
  id: string;
  status: string;
  runs: Run[];
  latestReport: { id: string; summary: string } | null;
  latestReview: { id: string } | null;
}
interface Board {
  cards: Card[];
  approvals: Array<{ id: string }>;
}
interface Agent {
  id: string;
  name: string;
  role: string;
  projectId: string;
  engineId: string;
}
interface Child {
  process: ChildProcess;
  error: Error | null;
  log: string;
  stopped: boolean;
}

test('任务 Thread 跨会话衔接、忙碌排队、重启去重及讨论与业务隔离', async (t) => {
  mkdirSync(path.join(ROOT, '.build'), { recursive: true });
  const directory = mkdtempSync(path.join(ROOT, '.build', 'thread-e2e-'));
  const database = path.join(directory, 'control.db');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const children: Child[] = [];
  const boot = (name: string, args: string[]): Child => {
    const process = spawn(path.join(ROOT, '.build', name + EXE), args, {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const child: Child = { process, error: null, log: '', stopped: false };
    children.push(child);
    process.on('error', (error) => {
      child.error = error;
    });
    process.stderr!.on('data', (chunk: Buffer) => {
      child.log += chunk.toString('utf8');
    });
    return child;
  };
  const stop = async (child: Child): Promise<void> => {
    child.stopped = true;
    if (child.process.pid === undefined || child.process.exitCode !== null || child.process.signalCode !== null) return;
    const exited = once(child.process, 'exit');
    child.process.kill();
    await exited;
  };
  t.after(async () => {
    for (const child of [...children].reverse()) await stop(child);
    assert.ok(path.resolve(directory).startsWith(path.resolve(ROOT, '.build') + path.sep));
    rmSync(directory, { recursive: true, force: true });
  });
  const logs = () => children.map((child) => child.log).join('\n');
  const waitFor = async <T>(probe: () => Promise<T | undefined>, label: string): Promise<T> => {
    const end = Date.now() + 15_000;
    for (;;) {
      for (const child of children) {
        if (child.error) throw child.error;
        if (!child.stopped && (child.process.exitCode !== null || child.process.signalCode !== null)) {
          throw new Error(`${label}: child exited\n${logs()}`);
        }
      }
      const result = await probe();
      if (result !== undefined) return result;
      if (Date.now() >= end) throw new Error(`${label}\n${logs()}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  const request = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
    const response = await fetch(base + url, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    assert.ok(response.ok, `${method} ${url}: ${response.status} ${await response.clone().text()}`);
    return (await response.json()) as T;
  };
  const startControl = async () => {
    const child = boot('control-plane', ['-addr', `127.0.0.1:${port}`, '-db', database]);
    await waitFor(
      async () =>
        fetch(base + '/health')
          .then((response) => (response.ok ? true : undefined))
          .catch(() => undefined),
      'control-plane startup',
    );
    return child;
  };
  const sql = <T>(query: string, parameter?: string): T => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return (parameter === undefined ? db.prepare(query).get() : db.prepare(query).get(parameter)) as T;
    } finally {
      db.close();
    }
  };
  const inputFor = (runId: string): string => {
    const row = sql<{ body: string }>('select body from execution_request where run_id=?', runId);
    const job = JSON.parse(row.body) as { dispatch?: { input: string } };
    assert.ok(job.dispatch, 'dispatch must be frozen before the discussion starts');
    return job.dispatch.input;
  };
  let control = await startControl();
  const projectId = 'proj-website';
  const agents = await request<Agent[]>('GET', `/api/projects/${projectId}/agents`);
  const router = agents.find((agent) => agent.role === 'router')!;
  const worker = agents.find((agent) => agent.role === 'worker')!;
  assert.ok(router && worker);
  const nodeId = 'thread-node';
  const token = randomBytes(32).toString('hex');
  await request('POST', '/api/nodes/enroll', { nodeId, name: nodeId, token });
  const configure = (agent: Agent, delayMs: number) =>
    request('PUT', `/api/projects/${projectId}/agents/${agent.id}`, {
      name: agent.name,
      engineId: 'fake',
      nodeId,
      cwd: ROOT,
      options: { delayMs },
    });
  await configure(router, 800);
  await configure(worker, 100);
  const config = path.join(directory, 'tinad.json');
  writeFileSync(
    config,
    JSON.stringify({
      nodeId,
      name: nodeId,
      url: `ws://127.0.0.1:${port}/ws/tinad`,
      token,
      database: path.join(directory, 'tinad.db'),
      maxConcurrent: 2,
      roots: [ROOT],
      agents: agents.map((agent) => ({ id: agent.id, projectId, role: agent.role, engineId: 'fake' })),
    }),
    { mode: 0o600 },
  );
  const memory = '本项目只处理本地任务，保留接口兼容性 ' + randomUUID();
  await request('PUT', `/api/projects/${projectId}/memory`, { text: memory });
  const task = await request<Card>('POST', '/api/cards', { projectId, title: '在同一 Thread 继续讨论' });
  const thread = (taskId = task.id) => request<Thread>('GET', `/api/tasks/${taskId}/thread?project=${projectId}`);
  const board = () => request<Board>('GET', `/api/board?project=${projectId}`);
  const message = (taskId: string, text: string, agentId?: string, clientId = randomUUID()) =>
    request<ThreadMessage>('POST', `/api/tasks/${taskId}/messages`, { projectId, clientId, text, agentId });
  const waitMessage = (taskId: string, messageId: string, state: string) =>
    waitFor(async () => {
      const current = (await thread(taskId)).messages.find((item) => item.id === messageId);
      return current?.state === state ? current : undefined;
    }, `${messageId}: ${state}`);
  const waitClean = (taskId: string, messageId: string) =>
    waitFor(async () => {
      const current = (await thread(taskId)).messages.find((item) => item.id === messageId);
      const run = current?.attempts.at(-1);
      return run?.stop?.activityStopped && run.stop.root !== 'unknown' && run.stop.workload !== 'unknown'
        ? current
        : undefined;
    }, `${messageId}: confirmed cleanup`);

  const backgroundText = '沿用之前确认的 A 方案 ' + randomUUID();
  const backgroundKey = randomUUID();
  const background = await message(task.id, backgroundText, undefined, backgroundKey);
  const repeated = await message(task.id, backgroundText, undefined, backgroundKey);
  assert.equal(repeated.id, background.id, 'retrying a saved message must return its original identity');
  assert.equal(background.state, 'saved');
  assert.equal(background.attempts.length, 0, 'a plain message must not start an Agent');
  const changed = await fetch(`${base}/api/tasks/${task.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, clientId: backgroundKey, text: '不能覆盖已保存的消息' }),
  });
  assert.equal(changed.status, 409, 'reusing an idempotency key with a new message must conflict');
  const outside = (await request<Agent[]>('GET', '/api/projects/proj-mobile/agents'))[0]!;
  const rejected = await fetch(`${base}/api/tasks/${task.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, clientId: randomUUID(), text: '跨项目提及应拒绝', agentId: outside.id }),
  });
  assert.ok(rejected.status >= 400 && rejected.status < 500);
  const first = await message(task.id, '请根据已有决定提出建议 ' + randomUUID(), router.id);
  assert.equal(first.state, 'waiting');
  assert.ok(first.waitingReason, 'offline messages need an actionable waiting reason');
  await stop(control);
  control = await startControl();
  let current = await thread();
  assert.deepEqual(
    current.messages.map((item) => item.id),
    [background.id, first.id],
  );
  assert.equal(current.messages.find((item) => item.id === first.id)?.state, 'waiting');

  boot('tinad', ['-config', config]);
  const running = await waitMessage(task.id, first.id, 'running');
  const firstRun = running.attempts.at(-1)!;
  assert.equal(firstRun.purpose, 'discussion');
  const secondText = '补充要求：交付时明确剩余问题 ' + randomUUID();
  const second = await message(task.id, secondText, router.id);
  assert.equal(second.state, 'waiting', 'a busy task must preserve the new request without starting it');
  assert.equal(second.attempts.length, 0);
  const later = await message(task.id, '响应开始后的新背景 ' + randomUUID());
  const completedSecond = await waitMessage(task.id, second.id, 'completed');
  current = await thread();
  const completedFirst = current.messages.find((item) => item.id === first.id)!;
  assert.equal(completedFirst.state, 'completed');
  assert.equal(completedFirst.attempts.length, 1);
  assert.equal(completedSecond.attempts.length, 1);
  const firstReply = current.entries.find((entry) => entry.kind === 'response' && entry.replyTo === first.id);
  const secondReply = current.entries.find((entry) => entry.kind === 'response' && entry.replyTo === second.id);
  assert.ok(firstReply && secondReply);
  assert.equal(firstReply.actor, router.id);
  assert.equal(completedFirst.replyEntryId, firstReply.id);
  assert.equal(completedSecond.replyEntryId, secondReply.id);
  const secondRun = completedSecond.attempts[0]!;
  assert.notEqual(firstRun.sessionId, secondRun.sessionId, 'the next response is a fresh work session');
  assert.ok(secondRun.contextEntryIds?.includes(background.id));
  assert.ok(secondRun.contextEntryIds?.includes(firstReply.id));
  assert.ok(secondRun.contextEntryIds?.includes(second.id));
  assert.ok(secondRun.contextEntryIds?.includes(later.id));
  const firstInput = inputFor(firstRun.id);
  const secondInput = inputFor(secondRun.id);
  assert.ok(firstInput.includes(backgroundText) && firstInput.includes(memory));
  assert.ok(
    !firstInput.includes(secondText) && !firstInput.includes(later.text),
    'a dispatched context must stay frozen',
  );
  assert.ok(
    secondInput.includes(secondText) && secondInput.includes(later.text) && secondInput.includes(firstReply.text),
  );
  let taskView = (await board()).cards.find((card) => card.id === task.id)!;
  assert.equal(taskView.status, 'todo', 'discussion must not move a business task');
  assert.equal(taskView.runs.length, 0, 'discussion attempts must not replace business attempts');
  assert.equal(taskView.latestReport, null);
  assert.equal(sql<{ n: number }>('select count(*) as n from report').n, 0);
  assert.equal(sql<{ n: number }>('select count(*) as n from approval').n, 0);

  await waitClean(task.id, second.id);
  await configure(router, 100);
  const plan = await request<{ run: Run }>('POST', '/api/plans', { projectId, taskId: task.id });
  const planned = await waitFor(async () => {
    const current = await board();
    return current.approvals.length === 1 ? current : undefined;
  }, 'plan after discussion');
  assert.ok(inputFor(plan.run.id).includes(secondText), 'business planning must inherit the Thread background');
  const planThread = await thread();
  assert.ok(planThread.entries.some((entry) => entry.kind === 'plan' && entry.approvalId === planned.approvals[0]!.id));
  const approved = await request<{ tasks: Card[] }>('POST', `/api/plans/${planned.approvals[0]!.id}/decide`, {
    projectId,
    decision: 'approved',
    note: '继续沿用讨论中确认的背景',
  });
  const workerTask = approved.tasks[0]!;
  const workerNote = await message(workerTask.id, '实现时保留兼容性 ' + randomUUID());
  const dispatched = await request<{ run: Run }>('POST', `/api/tasks/${workerTask.id}/dispatch`, { projectId });
  taskView = await waitFor(async () => {
    const current = (await board()).cards.find((card) => card.id === workerTask.id);
    return current?.status === 'review' ? current : undefined;
  }, 'worker delivery after saved Thread message');
  assert.ok(inputFor(dispatched.run.id).includes(workerNote.text));
  assert.ok(taskView.latestReport);
  const deliveredReportId = taskView.latestReport.id;
  const workerThread = await thread(workerTask.id);
  assert.ok(
    workerThread.entries.some((entry) => entry.kind === 'report' && entry.reportId === taskView.latestReport!.id),
  );
  await request('POST', `/api/tasks/${workerTask.id}/review`, {
    projectId,
    reportId: taskView.latestReport.id,
    decision: 'approved',
    note: '接受当前交付',
  });
  taskView = (await board()).cards.find((card) => card.id === workerTask.id)!;
  assert.equal(taskView.status, 'done');
  assert.ok(
    (await thread(workerTask.id)).entries.some(
      (entry) => entry.kind === 'review' && entry.approvalId === taskView.latestReview?.id,
    ),
  );

  const afterReview = await message(workerTask.id, '验收后的补充讨论', worker.id);
  await waitMessage(workerTask.id, afterReview.id, 'completed');
  await waitClean(workerTask.id, afterReview.id);
  const done = (await board()).cards.find((card) => card.id === workerTask.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.latestReport?.id, deliveredReportId);
  assert.equal(done.runs.length, 1, 'discussion after acceptance cannot manufacture a new delivery');

  await configure(worker, -1);
  const cancelledMessage = await message(workerTask.id, '取消后重试这次回应', worker.id);
  const cancellable = await waitMessage(workerTask.id, cancelledMessage.id, 'running');
  await request('POST', `/api/runs/${cancellable.attempts.at(-1)!.id}/cancel`, { projectId });
  await waitMessage(workerTask.id, cancelledMessage.id, 'cancelled');
  await waitClean(workerTask.id, cancelledMessage.id);
  await configure(worker, 100);
  const retryKey = randomUUID();
  await request('POST', `/api/tasks/${workerTask.id}/messages/${cancelledMessage.id}/retry`, {
    projectId,
    clientId: retryKey,
  });
  const retried = await waitMessage(workerTask.id, cancelledMessage.id, 'completed');
  assert.equal(retried.attempts.length, 2, 'retry creates a separate attempt without replacing the cancelled one');
  assert.equal(retried.attempts[0]!.state, 'cancelled');
  const retryAgain = await request<ThreadMessage>(
    'POST',
    `/api/tasks/${workerTask.id}/messages/${cancelledMessage.id}/retry`,
    {
      projectId,
      clientId: retryKey,
    },
  );
  assert.equal(retryAgain.attempts.length, 2, 'a lost retry response cannot trigger a third attempt');
  await waitClean(workerTask.id, cancelledMessage.id);
  const beforeRestart = await thread(workerTask.id);
  await stop(control);
  control = await startControl();
  const restored = await thread(workerTask.id);
  assert.deepEqual(
    restored.entries.map((entry) => entry.id),
    beforeRestart.entries.map((entry) => entry.id),
  );
  assert.deepEqual(
    restored.messages.map((item) => [item.id, item.attempts.map((run) => run.id), item.replyEntryId]),
    beforeRestart.messages.map((item) => [item.id, item.attempts.map((run) => run.id), item.replyEntryId]),
  );
  await waitFor(async () => {
    const state = await request<{ nodes: Array<{ id: string; ready: boolean }> }>('GET', '/api/state');
    return state.nodes.some((node) => node.id === nodeId && node.ready) ? true : undefined;
  }, 'tinad reconnect after completed discussions');
  const afterReconnect = await thread(workerTask.id);
  assert.deepEqual(
    afterReconnect.entries.map((entry) => entry.id),
    restored.entries.map((entry) => entry.id),
  );
  assert.equal(
    sql<{ n: number }>('select count(*) as n from report').n,
    2,
    'only plan and worker runs produce reports',
  );
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
