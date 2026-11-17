import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function fixture(t, failure, environment = {}) {
  const parent = path.resolve(tmpdir());
  const root = mkdtempSync(path.join(parent, 'amadeus-verify-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('amadeus-verify-'));
    rmSync(root, { recursive: true, force: true });
  });
  const write = (name, source) => {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, source);
  };
  write('package.json', '{"type":"module"}');
  write('settings.json', JSON.stringify({ failure }));
  write(
    'stage.mjs',
    `import { appendFileSync, readFileSync } from 'node:fs';
export const settings = JSON.parse(readFileSync(new URL('./settings.json', import.meta.url), 'utf8'));
export function stage(name, terminate = true) {
  appendFileSync(new URL('./stages.jsonl', import.meta.url), JSON.stringify({ name, args: process.argv.slice(2), environment: {
    engine: process.env.AMADEUS_ENGINE,
    acceptance: process.env.AMADEUS_DSH_ACCEPTANCE_CONFIG,
    tools: process.env.AMADEUS_DSH_ACCEPTANCE_TOOLS,
    dsh: process.env.AMADEUS_DSH_BIN,
    real: process.env.AMADEUS_REAL_DSH_CONFIG,
    ordinary: process.env.AMADEUS_OFFLINE_SENTINEL,
    path: process.env.PATH,
  } }) + '\\n');
  console.log(name + ' stdout');
  console.error(name + ' stderr');
  if (terminate && settings.failure === name) process.exit(9);
}
`,
  );
  write('scripts/format.mjs', `import { stage } from '../stage.mjs'; stage('format:check');`);
  write('scripts/check-docs.mjs', `import { stage } from '../stage.mjs'; stage('docs:check');`);
  write('scripts/tasks.mjs', `import { stage } from '../stage.mjs'; stage(process.argv[2]);`);
  write('node_modules/typescript/package.json', '{"type":"module"}');
  write('node_modules/typescript/bin/tsc', `import { stage } from '../../../stage.mjs'; stage('typecheck');`);
  write(
    'behavior.test.mjs',
    `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settings, stage } from './stage.mjs';
test('node case', () => { stage('test:node', false); assert.notEqual(settings.failure, 'test:node', 'node failure details'); });
`,
  );
  for (const name of ['verify.mjs', 'failure-reporter.mjs', 'offline-environment.mjs']) {
    if (existsSync(new URL(name, import.meta.url))) {
      copyFileSync(new URL(name, import.meta.url), path.join(root, 'scripts', name));
    }
  }
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/verify.mjs'), ...args], {
      cwd: parent,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ...environment, NODE_TEST_CONTEXT: undefined },
    });
    if (result.error) throw result.error;
    return { ...result, output: result.stdout + result.stderr };
  };
  const stages = () =>
    existsSync(path.join(root, 'stages.jsonl'))
      ? readFileSync(path.join(root, 'stages.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      : [];
  return { run, stages };
}

const names = ['format:check', 'docs:check', 'build', 'typecheck', 'test:go', 'test:node'];

test('verify reports progress and overall success while hiding successful check details', (t) => {
  const { run, stages } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.output);
  assert.equal(result.stdout, names.map((name) => `[verify] ${name}\n`).join('') + '[verify] 全部检查通过。\n');
  assert.equal(result.stderr, '');
  assert.deepEqual(
    stages().map((stage) => stage.name),
    names,
  );
  assert.deepEqual(stages().find((stage) => stage.name === 'test:go').args, ['test:go', '--quiet']);
});

test('verbose verification streams successful checks and ordinary test output', (t) => {
  const { run, stages } = fixture(t);
  const result = run('--verbose');
  assert.equal(result.status, 0, result.output);
  for (const name of names) {
    assert.ok(result.output.includes(`${name} stdout`), name);
    assert.ok(result.output.includes(`${name} stderr`), name);
  }
  assert.match(result.output, /node case/);
  assert.match(result.output, /全部检查通过。/);
  assert.deepEqual(stages().find((stage) => stage.name === 'test:go').args, ['test:go']);
});

test('failed checks retain both output streams and exit code without successful checks or later stages', (t) => {
  const { run, stages } = fixture(t, 'typecheck');
  const result = run();
  assert.equal(result.status, 9, result.output);
  assert.match(result.output, /FAIL typecheck/);
  assert.match(result.output, /typecheck stdout/);
  assert.match(result.output, /typecheck stderr/);
  assert.doesNotMatch(result.output, /format:check stdout|docs:check stderr|build stdout/);
  assert.doesNotMatch(result.output, /全部检查通过|\[verify\] test:go|\[verify\] test:node/);
  assert.deepEqual(
    stages().map((stage) => stage.name),
    names.slice(0, 4),
  );
});

test('Node case failures are reported with diagnostics and make verification fail', (t) => {
  const { run, stages } = fixture(t, 'test:node');
  const result = run();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FAIL node case/);
  assert.match(result.output, /node failure details/);
  assert.doesNotMatch(result.output, /format:check stdout|docs:check stderr|build stdout/);
  assert.doesNotMatch(result.output, /全部检查通过/);
  assert.deepEqual(
    stages().map((stage) => stage.name),
    names,
  );
});

test('unsupported verification arguments fail before running checks', (t) => {
  const { run, stages } = fixture(t);
  const result = run('--unknown');
  assert.equal(result.status, 2, result.output);
  assert.match(result.output, /Usage: pnpm verify \[--verbose\]/);
  assert.doesNotMatch(result.output, /全部检查通过/);
  assert.deepEqual(stages(), []);
});

test('verification isolates every child from real acceptance switches while preserving ordinary environment', (t) => {
  const { run, stages } = fixture(t, undefined, {
    AMADEUS_ENGINE: 'dsh',
    AMADEUS_DSH_ACCEPTANCE_CONFIG: 'offline-test://must-not-open-acceptance-config',
    AMADEUS_DSH_ACCEPTANCE_TOOLS: '1',
    AMADEUS_DSH_BIN: 'offline-test://must-not-launch-dsh',
    AMADEUS_REAL_DSH_CONFIG: 'offline-test://must-not-open-real-runner-config',
    AMADEUS_OFFLINE_SENTINEL: 'ordinary-environment-preserved',
  });
  const result = run();
  assert.equal(result.status, 0, result.output);
  assert.equal(stages().length, names.length);
  for (const stage of stages()) {
    assert.deepEqual(
      stage.environment,
      {
        engine: 'fake',
        ordinary: 'ordinary-environment-preserved',
        path: process.env.PATH,
      },
      stage.name,
    );
  }
});
