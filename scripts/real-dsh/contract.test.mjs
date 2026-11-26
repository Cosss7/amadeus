import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArguments, preflight, scenarios, validateConfiguration } from './config.mjs';
import { Harness, launchProcess, processAlive, stopProcess, withHarness } from './harness.mjs';
import {
  nativeSpan,
  readNativeHistory,
  verifyNativeInputs,
  verifyNativeRun,
  verifyPostingFeedback,
} from './native.mjs';
import { nodeToolCommand, runScenario } from './scenarios.mjs';
import { runSelectedScenarios } from './main.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const entry = path.join(root, 'scripts', 'real-dsh', 'main.mjs');

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'amadeus-real-dsh-contract-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(directory, { recursive: true, force: true });
  });
  const home = path.join(directory, 'native');
  mkdirSync(home);
  const program = path.join(directory, 'must-not-start.mjs');
  const marker = path.join(directory, 'engine-started');
  writeFileSync(program, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'started');`);
  const config = {
    dsh: { command: [process.execPath, program], home, profile: 'offline-fixture', provider: 'offline-fixture' },
    agents: [
      { name: 'dsh', model: 'offline-fixture', options: { reasoningEffort: 'off' } },
      { name: 'helper', model: 'offline-fixture', options: { reasoningEffort: 'high' } },
    ],
    shell: { kind: 'bash', executable: process.execPath },
  };
  const filename = path.join(directory, 'explicit-config.json');
  writeFileSync(filename, JSON.stringify(config));
  return { directory, home, marker, config, filename };
}

test('real entry requires explicit configuration even with inherited legacy opt-in variables', () => {
  const result = spawnSync(process.execPath, [entry], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      AMADEUS_DSH_ACCEPTANCE_CONFIG: '/must-not-read-private-config',
      AMADEUS_DSH_ACCEPTANCE_TOOLS: '1',
    },
  });
  assert.equal(result.status, 2);
  const output = JSON.parse(result.stdout);
  assert.equal(output.engineStarted, false);
  assert.match(output.error, /explicit --config/);
  assert.doesNotMatch(result.stdout, /ENOENT|must-not-read-private-config/);
});

test('listing has no live dependency and describes Amadeus input counts', () => {
  const result = spawnSync(process.execPath, [entry, '--list'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(
    output.scenarios.map((item) => [item.name, item.expectedEngineInputs]),
    [
      ['collaboration', 8],
      ['posting', 3],
      ['stop-resume', 3],
    ],
  );
  assert.match(output.unit, /additional model API requests/);
  assert.deepEqual(output.scenarios, scenarios);
});

test('arguments reject ambiguous or unknown requests before live work', () => {
  for (const argv of [
    [],
    ['--check'],
    ['--scenario', 'missing', '--config', 'file'],
    ['--config'],
    ['--list', '--check'],
    ['--config', 'one', '--config', 'two'],
    ['--automatic-retry'],
  ])
    assert.throws(() => parseArguments(argv));
  assert.deepEqual(parseArguments(['--', '--config', 'external.json', '--scenario', 'posting', '--check']), {
    mode: 'check',
    scenario: 'posting',
    config: 'external.json',
  });
});

test('configuration accepts only explicit noncredential fields and independent registrations', (t) => {
  const env = fixture(t);
  assert.equal(validateConfiguration(env.config).timeoutMs, 120000);
  assert.throws(
    () => validateConfiguration({ ...env.config, credentials: 'must-not-print-secret' }),
    /unsupported fields/,
  );
  assert.throws(
    () => validateConfiguration({ ...env.config, dsh: { ...env.config.dsh, token: 'must-not-print-secret' } }),
    /unsupported fields/,
  );
  assert.throws(
    () => validateConfiguration({ ...env.config, dsh: { ...env.config.dsh, home: 'relative' } }),
    /absolute/,
  );
  assert.throws(
    () => validateConfiguration({ ...env.config, agents: [env.config.agents[0], env.config.agents[0]] }),
    /names must differ/,
  );
  assert.throws(
    () =>
      validateConfiguration({
        ...env.config,
        shell: { kind: 'pwsh', executable: path.join(env.directory, 'powershell.exe') },
      }),
    /PowerShell 5.1/,
  );
});

test('acceptance configuration rejects the retired output limit', (t) => {
  const env = fixture(t);
  env.config.agents[0].options = { maxTokens: 100, reasoningEffort: 'off' };
  assert.throws(() => validateConfiguration(env.config), /agent.options has unsupported fields/);
});

test('independent configuration comparison distinguishes explicit effort from the engine default', (t) => {
  const env = fixture(t);
  delete env.config.agents[0].options;
  env.config.agents[1].options = {};
  assert.throws(() => validateConfiguration(env.config), /different model\/options/);
  env.config.agents[0].model = ' ' + env.config.agents[0].model + ' ';
  assert.throws(() => validateConfiguration(env.config), /different model\/options/);
  env.config.agents[1].options.reasoningEffort = 'off';
  assert.equal(validateConfiguration(env.config).agents[1].options.reasoningEffort, 'off');
});

test('registration names follow the product Unicode letters and numbers rule', (t) => {
  const env = fixture(t);
  env.config.agents[0].name = '助手';
  assert.equal(validateConfiguration(env.config).agents[0].name, '助手');
  env.config.agents[0].name = '助手@';
  assert.throws(() => validateConfiguration(env.config), /valid registration name/);
  env.config.agents[0].name = '助'.repeat(65);
  assert.throws(() => validateConfiguration(env.config), /valid registration name/);
});

test('preflight checks files without launching the configured program or reading credentials', (t) => {
  const env = fixture(t);
  // An unreadable credential-shaped path must not be inspected by the preflight.
  mkdirSync(path.join(env.home, '.credentials.yaml'));
  mkdirSync(path.join(env.directory, '.build'));
  const extension = process.platform === 'win32' ? '.exe' : '';
  writeFileSync(path.join(env.directory, '.build', 'amadeusd' + extension), 'not executed');
  const result = preflight(validateConfiguration(env.config), env.directory);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  const checked = spawnSync(process.execPath, [entry, '--config', env.filename, '--check'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok([0, 2].includes(checked.status), checked.stderr);
  assert.equal(JSON.parse(checked.stdout).engineStarted, false);
  assert.equal(existsSync(env.marker), false);
});

test('preflight reports a missing node script without executing it', (t) => {
  const env = fixture(t);
  env.config.dsh.command[1] = path.join(env.directory, 'missing.mjs');
  assert.ok(preflight(env.config, env.directory).issues.includes('dsh.command script argument was not found'));
  assert.equal(existsSync(env.marker), false);
});

test('shared lifecycle cleans up after both startup and scenario failures', async () => {
  for (const failAt of ['start', 'work']) {
    const calls = [];
    const harness = {
      async start() {
        calls.push('start');
        if (failAt === 'start') throw new Error('start failed');
      },
      async cleanup() {
        calls.push('cleanup');
      },
    };
    await assert.rejects(
      withHarness(harness, async () => {
        calls.push('work');
        throw new Error('work failed');
      }),
      /failed/,
    );
    assert.deepEqual(calls, failAt === 'start' ? ['start', 'cleanup'] : ['start', 'work', 'cleanup']);
  }
  const primary = new Error('work failed');
  const cleanup = new Error('cleanup failed');
  await assert.rejects(
    withHarness(
      {
        async start() {},
        async cleanup() {
          throw cleanup;
        },
      },
      async () => {
        throw primary;
      },
    ),
    (error) => error instanceof AggregateError && error.errors[0] === primary && error.errors[1] === cleanup,
  );
});

test('owned mock process is observed, redacted and stopped; launch errors are immediate', async (t) => {
  const env = fixture(t);
  const child = launchProcess(
    'offline-mock',
    process.execPath,
    ['-e', 'console.log("private-token");setInterval(()=>{},1000)'],
    env.directory,
    ['private-token'],
  );
  t.after(() => stopProcess(child));
  const end = Date.now() + 3000;
  while (!child.output.includes('[redacted]')) {
    child.assertLive();
    assert.ok(Date.now() < end, 'offline mock did not start');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(processAlive(child.child.pid), true);
  assert.ok(!child.output.includes('private-token'));
  await stopProcess(child);
  assert.equal(processAlive(child.child.pid), false);
  const missing = launchProcess('missing', path.join(env.directory, 'missing-executable'), [], env.directory);
  await new Promise((resolve) => missing.child.once('error', resolve));
  assert.throws(() => missing.assertLive(), /could not start \(ENOENT\)/);
  await stopProcess(missing);
});

test('a failing shutdown hook still terminates its actual owned mock process', async (t) => {
  const env = fixture(t);
  const child = launchProcess('hook-failure', process.execPath, ['-e', 'setInterval(()=>{},1000)'], env.directory);
  t.after(() => stopProcess(child));
  const failure = new Error('the private stop request could not be sent');
  await assert.rejects(
    stopProcess(child, async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(processAlive(child.child.pid), false);
});

test('graceful node shutdown requires exit zero and cleanup failure stops remaining scenarios', async (t) => {
  const env = fixture(t);
  const children = [];
  t.after(async () => {
    for (const child of children) await stopProcess(child);
  });
  const started = [];
  const results = await runSelectedScenarios({
    selected: [{ name: 'first' }, { name: 'must-not-start' }],
    createHarness: ({ name }) => ({
      async start() {
        started.push(name);
        this.node = launchProcess(
          'nonzero-node',
          process.execPath,
          ['-e', 'setTimeout(()=>process.exit(7),30)'],
          env.directory,
        );
        children.push(this.node);
      },
      async cleanup() {
        await stopProcess(this.node, async () => {});
      },
      counts() {
        return { actualEngineInputs: 0 };
      },
    }),
    runScenario: { async first() {} },
    withHarness,
  });
  assert.deepEqual(started, ['first']);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'failed');
  assert.match(results[0].error, /graceful shutdown failed \(exit 7\)/);
  assert.ok(children.every((child) => !processAlive(child.child.pid)));
});

function nativeFixture(t) {
  const env = fixture(t);
  const nativeId = 'acceptance-native';
  const directory = path.join(env.home, 'sessions', 'encoded-cwd', nativeId);
  mkdirSync(directory, { recursive: true });
  const frozen = `<execution_context>\n${JSON.stringify({ workingDirectory: env.directory })}\n</execution_context>`;
  const run = {
    id: 'run',
    dispatch: {
      input: frozen,
      execution: { agentId: 'thread-agent-1' },
      config: { model: 'offline-fixture', options: { reasoningEffort: 'off' } },
    },
    result: { state: 'completed', output: 'raw final text' },
  };
  const post = { body: run.result.output, author: { id: 'thread-agent-1' } };
  const records = [
    { id: nativeId, cwd: env.directory },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: frozen }] } },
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
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: run.result.output }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  const historyFile = path.join(directory, 'session.v4.jsonl');
  writeFileSync(historyFile, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return { ...env, nativeId, run, post, records, historyFile };
}

test('native evidence isolates this session and checks actual inputs, config and final text', (t) => {
  const env = nativeFixture(t);
  const unrelated = path.join(env.home, 'sessions', 'unrelated');
  mkdirSync(unrelated);
  writeFileSync(path.join(unrelated, 'session.v4.jsonl'), 'malformed unrelated history must not be read');
  const records = readNativeHistory(env.home, env.nativeId);
  assert.equal(verifyNativeInputs(records, [env.run]), 1);
  assert.equal(verifyNativeRun(records, env.run, env.post, 'offline-fixture').length, 5);
  assert.throws(() => nativeSpan(records, { dispatch: { input: 'unsubmitted input' } }), /exactly equal/);
  assert.throws(
    () => verifyNativeRun(records, env.run, { ...env.post, body: 'changed post' }, 'offline-fixture'),
    /raw final text/,
  );
  assert.throws(() => verifyNativeRun(records, env.run, env.post, 'wrong-provider'));
  const emptyLast = structuredClone(records);
  emptyLast.splice(emptyLast.length - 1, 0, { type: 'assistant/message', data: { message: { content: [] } } });
  assert.throws(() => verifyNativeRun(emptyLast, env.run, env.post, 'offline-fixture'), /final text/);
});

test('native evidence checks explicit reasoning effort and accepts defaults supplied by dsh', (t) => {
  const env = nativeFixture(t);
  const header = env.records.find((record) => record.type === 'request/header').data.header.config;
  header.maxTokens = 32768;
  header.reasoningEffort = 'high';
  assert.throws(() => verifyNativeRun(env.records, env.run, env.post, 'offline-fixture'));
  delete env.run.dispatch.config.options;
  verifyNativeRun(env.records, env.run, env.post, 'offline-fixture');
});

test('native evidence verifies Christina preparation without expecting a public reply', (t) => {
  const { records, run } = nativeFixture(t);
  run.dispatch.input = JSON.stringify({ task: 'prepare_worker_context' });
  Object.assign(run.dispatch.config, { role: 'router', cwd: records[0].cwd });
  records[1].data.content[0].text = run.dispatch.input;
  assert.equal(verifyNativeInputs(records, [run]), 1);
  assert.equal(verifyNativeRun(records, run, undefined, 'offline-fixture').length, 5);
  assert.throws(
    () => verifyNativeRun(records, { ...run, finalPostId: 'unexpected-post' }, undefined, 'offline-fixture'),
    /no final Post/,
  );
});

test('native evidence reads the final on-disk history after graceful shutdown', async (t) => {
  const env = nativeFixture(t);
  const completeHistory = readFileSync(env.historyFile);
  writeFileSync(env.historyFile, '{"incomplete"');
  env.run.result.handle = { nativeId: env.nativeId };
  env.run.finalPostId = 'final-post';
  const harness = new Harness(root, path.join(env.directory, 'harness'), env.config, { expectedEngineInputs: 1 });
  harness.runs = () => [env.run];
  harness.bodies = (table) => {
    assert.equal(table, 'post');
    return [{ ...env.post, id: env.run.finalPostId }];
  };
  harness.stopApp = async () => {
    await Promise.resolve();
    writeFileSync(env.historyFile, completeHistory);
  };
  const spans = await harness.verifyNative();
  assert.equal(spans.get(env.run.id).at(-1).type, 'turn/end');
  assert.equal(harness.counts().actualEngineInputs, 1);
});

test('posting evidence requires the actual tool error before the next correction call', () => {
  const call = (id) => ({
    type: 'tool/call',
    data: { callId: id, arguments: { command: `amadeusd post --id ${id}` } },
  });
  const result = {
    type: 'tool/result',
    data: {
      message: {
        toolCallId: 'invalid-op',
        content: [{ type: 'text', text: '{"failure":{"code":"invalid_argument"}}' }],
      },
    },
  };
  const assistant = {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'correcting after the error' }] } },
  };
  const span = [call('progress-op'), call('invalid-op'), result, assistant, call('corrected-op'), call('question-op')];
  const operations = [
    { request: { body: '@amadeus-missing-target continue' }, result: { failure: { code: 'invalid_argument' } } },
  ];
  verifyPostingFeedback(span, operations);
  assert.throws(() => verifyPostingFeedback([span[0], span[1], span[4], result, span[5]], operations), /return before/);
  assert.throws(
    () => verifyPostingFeedback([span[0], span[1], result, span[4], span[5]], operations),
    /model must respond/,
  );
});

test('counts distinguish verified native inputs from observations and model API calls', () => {
  const fixture = {
    scenario: { expectedEngineInputs: 2 },
    runs: () => [
      { inputAccepted: true, result: { state: 'cancelled' } },
      { started: true, result: { state: 'completed' } },
    ],
  };
  const unverified = Harness.prototype.counts.call(fixture);
  assert.equal(unverified.actualEngineInputs, null);
  assert.equal(unverified.confirmedSubmittedInputs, 2);
  assert.equal(unverified.completedInputs, 1);
  assert.equal(Harness.prototype.counts.call({ ...fixture, nativeInputs: 2 }).actualEngineInputs, 2);
});

test('native tool command keeps executable and program quoted for either shell', () => {
  const program = 'console.log("a b")';
  assert.equal(
    nodeToolCommand({ shell: { kind: 'pwsh' } }, program, '/tool path/node'),
    `& '/tool path/node' -e '${program}'`,
  );
  assert.equal(
    nodeToolCommand({ shell: { kind: 'bash' } }, program, '/tool path/node'),
    `'/tool path/node' -e '${program}'`,
  );
  assert.match(nodeToolCommand({ shell: { kind: 'pwsh' } }, "console.log('quoted')", '/node'), /''quoted''/);
});

test('the native Windows command passes JavaScript quotes through one PowerShell session', (t) => {
  if (process.platform !== 'win32') return t.skip('requires PowerShell on Windows');
  const env = fixture(t);
  const script = path.join(env.directory, 'command.ps1');
  const program = `require("node:fs").writeFileSync("retained.txt", "a 'quoted' value")`;
  writeFileSync(script, nodeToolCommand({ shell: { kind: 'pwsh' } }, program) + '\n');
  const result = spawnSync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], {
    cwd: env.directory,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error?.code === 'ENOENT') return t.skip('PowerShell 7 is unavailable');
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(readFileSync(path.join(env.directory, 'retained.txt'), 'utf8'), "a 'quoted' value");
});

test('each real scenario first Post passes actual publication rules with its engine disabled', async (t) => {
  const extension = process.platform === 'win32' ? '.exe' : '';
  if (!existsSync(path.join(root, '.build', 'amadeusd' + extension))) {
    t.skip('build amadeusd to check real API publication without the configured engine');
    return;
  }
  const env = fixture(t);
  const config = validateConfiguration(env.config);
  const checked = preflight(config, root);
  assert.equal(checked.status, 'ready', JSON.stringify(checked));
  const harness = new Harness(root, path.join(env.directory, 'harness'), config, scenarios[0], checked.git);
  const startApp = harness.startApp.bind(harness);
  harness.startApp = () => {
    // dsh registrations stay valid but unavailable, so their work cannot leave the queue.
    harness.localConfig.execution.dsh.command = [];
    return startApp();
  };
  await withHarness(harness, async () => {
    const create = harness.create.bind(harness);
    for (const scenario of scenarios) {
      const reached = new Error('first Post accepted; stop before any execution');
      harness.create = async (title, body, mention) => {
        const created = await create(title, body, mention);
        assert.equal(created.posts[0].mention.id, mention.id);
        assert.equal(created.posts[0].work.state, 'queued');
        assert.equal(created.threadAgents.length, 1);
        throw reached;
      };
      await assert.rejects(runScenario[scenario.name](harness), (error) => error === reached);
    }
    assert.equal(harness.runs().length, 0);
    assert.equal(existsSync(env.marker), false);
  });
});
