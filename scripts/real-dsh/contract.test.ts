import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArguments, preflight, scenarios, validateConfiguration } from './config.ts';
import {
  Harness,
  launchProcess,
  processAlive,
  stopProcess,
  withHarness,
  type OwnedChildProcess,
  type RunTableRow,
} from './harness.ts';
import { runSelectedScenarios } from './main.ts';
import {
  readNativeHistory,
  userMessageSpans,
  verifyNativeInputs,
  verifyNativeRun,
  verifyPostingFeedback,
  type NativeHistoryRecord,
  type VerifiablePost,
  type VerifiablePostOperation,
  type VerifiableRun,
} from './native.ts';
import { nodeToolCommand } from './scenarios.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const entry = path.join(root, 'scripts', 'real-dsh', 'main.ts');

const cleanupFns: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
});

function createFixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'amadeus-real-dsh-contract-'));
  cleanupFns.push(() => {
    expect(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep)).toBe(true);
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const home = path.join(directory, 'native');
  mkdirSync(home);
  const program = path.join(directory, 'must-not-start.mjs');
  const marker = path.join(directory, 'driver-started');
  writeFileSync(
    program,
    `import{writeFileSync}from'node:fs';if(!process.env.AMADEUS_DSH_CATALOG_FILE)writeFileSync(${JSON.stringify(marker)},'started');`,
  );
  const config = {
    dsh: { command: [process.execPath, program], home, profile: 'offline-fixture', provider: 'offline-fixture' },
    agents: [
      { name: 'dsh', model: 'offline-fixture', options: { reasoningEffort: 'off' } },
      { name: 'helper', model: 'offline-fixture', options: { reasoningEffort: 'high' } },
    ],
    shell: { kind: 'bash' as const, executable: process.execPath },
  };
  const filename = path.join(directory, 'explicit-config.json');
  writeFileSync(filename, JSON.stringify(config));
  return { directory, home, marker, config, filename };
}

function createNativeFixture() {
  const env = createFixture();
  const nativeId = 'acceptance-native';
  const directory = path.join(env.home, 'sessions', 'encoded-cwd', nativeId);
  mkdirSync(directory, { recursive: true });
  const promptText = 'Prompt sent to native dsh session';
  const run: VerifiableRun = {
    id: 'run-1',
    status: 'completed',
    role: 'worker',
    cwd: env.directory,
    threadAgentId: 'thread-agent-1',
    publishedPostId: 'post-1',
    terminalOutput: 'raw final text',
    config: { model: 'offline-fixture', options: { reasoningEffort: 'off' } },
  };
  const post: VerifiablePost = { id: 'post-1', body: 'raw final text', authorId: 'thread-agent-1' };
  const records: NativeHistoryRecord[] = [
    { id: nativeId, cwd: env.directory },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: promptText }] } },
    {
      type: 'user/message',
      data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'SDK context' }] },
    },
    {
      type: 'request/header',
      data: {
        header: {
          config: { provider: 'offline-fixture', model: 'offline-fixture', reasoningEffort: 'off' },
        },
      },
    },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'raw final text' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  const historyFile = path.join(directory, 'session.v4.jsonl');
  writeFileSync(historyFile, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return { ...env, nativeId, run, post, records, historyFile };
}

describe('scripts/real-dsh acceptance contract (offline)', () => {
  it('requires explicit --config even with inherited legacy opt-in variables', () => {
    const result = spawnSync(process.execPath, [entry], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        AMADEUS_DSH_ACCEPTANCE_CONFIG: '/must-not-read-private-config',
        AMADEUS_DSH_ACCEPTANCE_TOOLS: '1',
      },
    });
    expect(result.status).toBe(2);
    const output = JSON.parse(result.stdout) as { driverStarted: boolean; error: string };
    expect(output.driverStarted).toBe(false);
    expect(output.error).toMatch(/explicit --config/);
    expect(result.stdout).not.toMatch(/ENOENT|must-not-read-private-config/);
  });

  it('lists scenarios with no live dependency and describes Amadeus input counts', () => {
    const result = spawnSync(process.execPath, [entry, '--list'], { encoding: 'utf8', windowsHide: true });
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { scenarios: typeof scenarios; unit: string };
    expect(output.scenarios.map((item) => [item.name, item.expectedDriverInputs])).toEqual([
      ['collaboration', 8],
      ['posting', 3],
      ['stop-resume', 3],
    ]);
    expect(output.unit).toMatch(/additional model API requests/);
    expect(output.scenarios).toEqual(scenarios);
  });

  it('rejects ambiguous or unknown CLI arguments before live work', () => {
    for (const argv of [
      [],
      ['--check'],
      ['--scenario', 'missing', '--config', 'file'],
      ['--config'],
      ['--list', '--check'],
      ['--config', 'one', '--config', 'two'],
      ['--automatic-retry'],
    ]) {
      expect(() => parseArguments(argv)).toThrow();
    }
    expect(parseArguments(['--', '--config', 'external.json', '--scenario', 'posting', '--check'])).toEqual({
      mode: 'check',
      scenario: 'posting',
      config: 'external.json',
    });
  });

  it('validates explicit noncredential fields and independent agent registrations', () => {
    const env = createFixture();
    expect(validateConfiguration(env.config).timeoutMs).toBe(120_000);
    expect(() => validateConfiguration({ ...env.config, credentials: 'secret' })).toThrow(/unsupported fields/);
    expect(() => validateConfiguration({ ...env.config, dsh: { ...env.config.dsh, token: 'secret' } })).toThrow(
      /unsupported fields/,
    );
    expect(() => validateConfiguration({ ...env.config, dsh: { ...env.config.dsh, home: 'relative' } })).toThrow(
      /absolute/,
    );
    expect(() =>
      validateConfiguration({ ...env.config, agents: [env.config.agents[0], env.config.agents[0]] }),
    ).toThrow(/names must differ/);
    expect(() =>
      validateConfiguration({
        ...env.config,
        shell: { kind: 'pwsh', executable: path.join(env.directory, 'powershell.exe') },
      }),
    ).toThrow(/PowerShell 5.1/);

    // Rejects retired output limit option.
    expect(() =>
      validateConfiguration({
        ...env.config,
        agents: [
          { ...env.config.agents[0], options: { maxTokens: 100, reasoningEffort: 'off' } },
          env.config.agents[1],
        ],
      }),
    ).toThrow(/agent.options has unsupported fields/);

    // Distinguishes explicit effort from driver default.
    expect(() =>
      validateConfiguration({
        ...env.config,
        agents: [
          { name: 'dsh', model: 'offline-fixture' },
          { name: 'helper', model: ' offline-fixture ', options: {} },
        ],
      }),
    ).toThrow(/different model\/options/);

    // Unicode registration name rule.
    expect(
      validateConfiguration({
        ...env.config,
        agents: [{ ...env.config.agents[0], name: '助手' }, env.config.agents[1]],
      }).agents[0].name,
    ).toBe('助手');
    expect(() =>
      validateConfiguration({
        ...env.config,
        agents: [{ ...env.config.agents[0], name: '助手@' }, env.config.agents[1]],
      }),
    ).toThrow(/valid registration name/);
    expect(() =>
      validateConfiguration({
        ...env.config,
        agents: [{ ...env.config.agents[0], name: '助'.repeat(65) }, env.config.agents[1]],
      }),
    ).toThrow(/valid registration name/);
  });

  it('preflights files without launching the configured program or reading credentials', () => {
    const env = createFixture();
    mkdirSync(path.join(env.home, '.credentials.yaml'));
    mkdirSync(path.join(env.directory, 'apps', 'cli', 'src'), { recursive: true });
    writeFileSync(path.join(env.directory, 'apps', 'cli', 'src', 'main.ts'), '');
    mkdirSync(path.join(env.directory, '.build', 'web'), { recursive: true });
    writeFileSync(path.join(env.directory, '.build', 'web', 'index.html'), '<html></html>');

    const result = preflight(validateConfiguration(env.config), env.directory);
    expect(result.status).toBe('ready');

    const checked = spawnSync(process.execPath, [entry, '--config', env.filename, '--check'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect([0, 2]).toContain(checked.status);
    expect((JSON.parse(checked.stdout) as { driverStarted: boolean }).driverStarted).toBe(false);
    expect(existsSync(env.marker)).toBe(false);

    const missingScriptConfig = validateConfiguration({
      ...env.config,
      dsh: { ...env.config.dsh, command: [process.execPath, path.join(env.directory, 'missing.mjs')] },
    });
    expect(preflight(missingScriptConfig, env.directory).issues).toContain('dsh.command script argument was not found');
    expect(existsSync(env.marker)).toBe(false);
  });

  it('cleans up harness lifecycle after both startup and scenario failures', async () => {
    for (const failAt of ['start', 'work'] as const) {
      const trace: string[] = [];
      const harness = {
        async start() {
          trace.push('start');
          if (failAt === 'start') throw new Error('start failed');
        },
        async cleanup() {
          trace.push('cleanup');
        },
      };
      await expect(
        withHarness(harness, async () => {
          trace.push('work');
          throw new Error('work failed');
        }),
      ).rejects.toThrow(/failed/);
      expect(trace).toEqual(failAt === 'start' ? ['start', 'cleanup'] : ['start', 'work', 'cleanup']);
    }

    const primary = new Error('work failed');
    const cleanupErr = new Error('cleanup failed');
    await expect(
      withHarness(
        {
          async start() {},
          async cleanup() {
            throw cleanupErr;
          },
        },
        async () => {
          throw primary;
        },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError && error.errors[0] === primary && error.errors[1] === cleanupErr,
    );
  });

  it('observes, redacts, and stops owned child processes and handles failing shutdown hooks', async () => {
    const env = createFixture();
    const child = launchProcess(
      'offline-mock',
      process.execPath,
      ['-e', 'console.log("private-token");setInterval(()=>{},1000)'],
      env.directory,
      ['private-token'],
    );
    cleanupFns.push(() => stopProcess(child));
    const end = Date.now() + 3_000;
    while (!child.output.includes('[redacted]')) {
      child.assertLive();
      expect(Date.now()).toBeLessThan(end);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(processAlive(child.child.pid!)).toBe(true);
    expect(child.output).not.toContain('private-token');
    await stopProcess(child);
    expect(processAlive(child.child.pid!)).toBe(false);

    const missing = launchProcess('missing', path.join(env.directory, 'missing-executable'), [], env.directory);
    await new Promise((resolve) => missing.child.once('error', resolve));
    expect(() => missing.assertLive()).toThrow(/could not start \(ENOENT\)/);
    await stopProcess(missing);

    const hooked = launchProcess('hook-failure', process.execPath, ['-e', 'setInterval(()=>{},1000)'], env.directory);
    cleanupFns.push(() => stopProcess(hooked));
    const failure = new Error('private stop failed');
    await expect(
      stopProcess(hooked, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(processAlive(hooked.child.pid!)).toBe(false);
  });

  it('requires exit zero on graceful shutdown and halts remaining scenarios on failure', async () => {
    const env = createFixture();
    const children: OwnedChildProcess[] = [];
    cleanupFns.push(async () => {
      for (const child of children) await stopProcess(child);
    });
    const started: string[] = [];
    const results = await runSelectedScenarios({
      selected: [{ name: 'collaboration' }, { name: 'posting' }],
      createHarness: ({ name }) => {
        let proc: OwnedChildProcess | undefined;
        return {
          async start() {
            started.push(name);
            proc = launchProcess(
              'nonzero-node',
              process.execPath,
              ['-e', 'setTimeout(()=>process.exit(7),30)'],
              env.directory,
            );
            children.push(proc);
          },
          async cleanup() {
            await stopProcess(proc, async () => {});
          },
          counts() {
            return { actualDriverInputs: 0 };
          },
        };
      },
      runScenario: { collaboration: async () => {} },
      withHarness,
    });
    expect(started).toEqual(['collaboration']);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.error).toMatch(/graceful shutdown failed \(exit 7\)/);
    expect(children.every((child) => !processAlive(child.child.pid!))).toBe(true);
  });

  it('verifies isolated native history inputs, config, router preparation, and posting feedback', () => {
    const env = createNativeFixture();
    const unrelated = path.join(env.home, 'sessions', 'unrelated');
    mkdirSync(unrelated);
    writeFileSync(path.join(unrelated, 'session.v4.jsonl'), 'malformed unrelated history must not be read');

    const records = readNativeHistory(env.home, env.nativeId);
    expect(verifyNativeInputs(records, [env.run])).toBe(1);
    const spans = userMessageSpans(records);
    expect(verifyNativeRun(records, spans[0]!, env.run, env.post, 'offline-fixture')).toHaveLength(5);
    expect(() =>
      verifyNativeRun(records, spans[0]!, env.run, { ...env.post, body: 'changed post' }, 'offline-fixture'),
    ).toThrow(/raw final text/);
    expect(() => verifyNativeRun(records, spans[0]!, env.run, env.post, 'wrong-provider')).toThrow();

    // Router preparation runs in <workspaceRoot>/router/<runId> and expects no final published post.
    const routerDir = path.join(env.directory, 'workspaces', 'router', 'run-1');
    const routerRecords: NativeHistoryRecord[] = [{ ...records[0]!, cwd: routerDir }, ...records.slice(1)];
    const routerRun: VerifiableRun = { ...env.run, role: 'router', cwd: routerDir, publishedPostId: undefined };
    expect(verifyNativeRun(routerRecords, spans[0]!, routerRun, undefined, 'offline-fixture')).toHaveLength(5);
    expect(() =>
      verifyNativeRun(routerRecords, spans[0]!, { ...routerRun, cwd: env.directory }, undefined, 'offline-fixture'),
    ).toThrow(/native cwd/);
    expect(() =>
      verifyNativeRun(
        routerRecords,
        spans[0]!,
        { ...routerRun, publishedPostId: 'unexpected' },
        undefined,
        'offline-fixture',
      ),
    ).toThrow(/no final Post/);

    // Posting tool feedback ordering: only the 3 succeeded calls persist in tool_operations,
    // while invalid-op is proven via native tool/result history before corrected-op.
    const call = (id: string): NativeHistoryRecord => ({
      type: 'tool/call',
      data: { callId: id, arguments: { operationId: id, body: `body-${id}` } },
    });
    const toolResult: NativeHistoryRecord = {
      type: 'tool/result',
      data: {
        message: {
          toolCallId: 'invalid-op',
          content: [{ type: 'text', text: '{"code":"invalid_argument"}' }],
        },
      },
    };
    const assistant: NativeHistoryRecord = {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'correcting after error' }] } },
    };
    const span = [
      call('progress-op'),
      call('invalid-op'),
      toolResult,
      assistant,
      call('corrected-op'),
      call('question-op'),
    ];
    const operations: VerifiablePostOperation[] = [
      { operationId: 'progress-op', response: { post: { id: 'p-1', body: '已读取 Thread 背景。' } } },
      { operationId: 'corrected-op', response: { post: { id: 'p-2', body: '已根据本轮工具错误修正。' } } },
      { operationId: 'question-op', response: { post: { id: 'p-3', body: '请选择蓝色或绿色。' } } },
    ];
    verifyPostingFeedback(span, operations);
    expect(() =>
      verifyPostingFeedback(span, [
        ...operations,
        { operationId: 'invalid-op', response: { code: 'invalid_argument' } },
      ]),
    ).toThrow(/invalid-op must not persist/);
    expect(() => verifyPostingFeedback([span[0]!, span[1]!, span[4]!, toolResult, span[5]!], operations)).toThrow(
      /return before/,
    );
    expect(() => verifyPostingFeedback([span[0]!, span[1]!, toolResult, span[4]!, span[5]!], operations)).toThrow(
      /model must respond/,
    );
  });

  it('distinguishes verified native inputs from observations and quotes shell commands', () => {
    const fakeRuns: RunTableRow[] = [
      {
        id: 'r1',
        work_id: 'w1',
        thread_id: 't1',
        session_id: 's1',
        workspace_id: null,
        status: 'stopped',
        os_pgid: null,
        native_session_id: 'n1',
        terminal_output: null,
        failure_code: null,
        failure_message: null,
        published_post_id: null,
        released_at: '2026-12-02T00:00:00Z',
        created_at: '2026-12-02T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      },
      {
        id: 'r2',
        work_id: 'w2',
        thread_id: 't1',
        session_id: 's1',
        workspace_id: null,
        status: 'completed',
        os_pgid: null,
        native_session_id: 'n1',
        terminal_output: 'ok',
        failure_code: null,
        failure_message: null,
        published_post_id: 'p2',
        released_at: '2026-12-02T00:00:01Z',
        created_at: '2026-12-02T00:00:01Z',
        updated_at: '2026-12-02T00:00:01Z',
      },
    ];
    const counts = Harness.prototype.counts.call({
      scenario: { name: 'posting', expectedDriverInputs: 2, description: '' },
      nativeInputs: undefined,
      runs: () => fakeRuns,
    });
    expect(counts.actualDriverInputs).toBeNull();
    expect(counts.confirmedSubmittedInputs).toBe(2);
    expect(counts.completedInputs).toBe(1);

    const program = 'console.log("a b")';
    expect(nodeToolCommand({ shell: { kind: 'pwsh', executable: '/pwsh' } }, program, '/tool path/node')).toBe(
      `& '/tool path/node' -e '${program}'`,
    );
    expect(nodeToolCommand({ shell: { kind: 'bash', executable: '/bash' } }, program, '/tool path/node')).toBe(
      `'/tool path/node' -e '${program}'`,
    );
    expect(nodeToolCommand({ shell: { kind: 'pwsh', executable: '/pwsh' } }, "console.log('quoted')", '/node')).toMatch(
      /''quoted''/,
    );
  });

  it('passes JavaScript quotes through pwsh on Windows when pwsh is available', () => {
    if (process.platform !== 'win32') return;
    const env = createFixture();
    const script = path.join(env.directory, 'command.ps1');
    const program = `require("node:fs").writeFileSync("retained.txt", "a 'quoted' value")`;
    writeFileSync(script, nodeToolCommand({ shell: { kind: 'pwsh', executable: 'pwsh.exe' } }, program) + '\n');
    const result = spawnSync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], {
      cwd: env.directory,
      encoding: 'utf8',
      windowsHide: true,
    });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
    expect(result.status).toBe(0);
    expect(readFileSync(path.join(env.directory, 'retained.txt'), 'utf8')).toBe("a 'quoted' value");
  });
});
