import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const reporter = new URL('./failure-reporter.mjs', import.meta.url).href;

function runFixture(t, files) {
  const parent = path.resolve(tmpdir());
  const directory = mkdtempSync(path.join(parent, 'amadeus-failure-reporter-'));
  t.after(() => {
    assert.equal(path.dirname(directory), parent);
    assert.ok(path.basename(directory).startsWith('amadeus-failure-reporter-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const names = Object.entries(files).map(([name, source]) => {
    const filename = path.join(directory, name);
    writeFileSync(filename, source);
    return filename;
  });
  const result = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, ...names], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  if (result.error) throw result.error;
  return { ...result, output: result.stdout + result.stderr };
}

test('failure reporter is silent for successful, skipped, and TODO tests including their logs', (t) => {
  const result = runFixture(t, {
    'passing.test.mjs': `import { test } from 'node:test';
test('passing case', t => { console.log('passing stdout'); console.error('passing stderr'); t.diagnostic('passing diagnostic'); });
test.skip('skipped case', () => {});
test.todo('TODO case', () => { throw new Error('expected TODO failure'); });
`,
  });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.output, '');
});

test('failure reporter shows failed subtest diagnostics without sibling logs or duplicate parents', (t) => {
  const result = runFixture(t, {
    'passing.test.mjs': `import { test } from 'node:test'; test('unrelated pass', () => console.log('unrelated passing log'));`,
    'failing.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('parent suite', async t => {
  await t.test('successful sibling', t => { console.log('sibling stdout'); console.error('sibling stderr'); t.diagnostic('sibling diagnostic'); });
  await t.test('failing child', t => {
    console.log('failure stdout'); console.error('failure stderr'); t.diagnostic('failure diagnostic');
    assert.deepEqual({ value: 'actual value' }, { value: 'expected value' });
  });
});
`,
  });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FAIL failing child/);
  assert.match(result.output, /failing\.test\.mjs:\d+:\d+/);
  assert.match(result.output, /actual value/);
  assert.match(result.output, /expected value/);
  assert.match(result.output, /AssertionError/);
  assert.match(result.output, /at TestContext/);
  assert.match(result.output, /failure diagnostic/);
  assert.doesNotMatch(
    result.output,
    /FAIL parent suite|successful sibling|unrelated pass|unrelated passing log|sibling stdout|sibling stderr|sibling diagnostic|failure stdout|failure stderr/,
  );
});

test('failure reporter retains module loading failures and abrupt process exits', (t) => {
  const result = runFixture(t, {
    'load.test.mjs': `import './missing-module.mjs';`,
    'exit.test.mjs': `console.error('fatal before exit'); process.exit(9);`,
  });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /missing-module\.mjs/);
  assert.match(result.output, /fatal before exit/);
  assert.match(result.output, /exitCode: 9/);
});

test('failure reporter separates diagnostics for passing and failing cases declared at the same location', (t) => {
  const result = runFixture(t, {
    'factory.test.mjs': `import { test } from 'node:test';
for (const fails of [false, true]) {
  test(fails ? 'failed factory case' : 'successful factory case', t => {
    t.diagnostic(fails ? 'failed factory diagnostic' : 'successful factory diagnostic');
    if (fails) throw new Error('factory failure');
  });
}
`,
  });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FAIL failed factory case/);
  assert.match(result.output, /failed factory diagnostic/);
  assert.doesNotMatch(result.output, /successful factory case|successful factory diagnostic/);
});

test('failure reporter retains unhandled errors raised after an otherwise passing test', (t) => {
  const result = runFixture(t, {
    'late.test.mjs': `import { test } from 'node:test';
test('otherwise passing', () => { setTimeout(() => { throw new Error('late unhandled error'); }, 10); });
`,
  });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /late unhandled error/);
  assert.match(result.output, /FAIL /);
});
