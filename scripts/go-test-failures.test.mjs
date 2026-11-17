import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { formatGoFailures } from './go-test-failures.mjs';

const stream = (...events) => events.map((event) => JSON.stringify(event)).join('\n') + '\n';

function fixture(t) {
  const parent = path.resolve(tmpdir());
  const root = mkdtempSync(path.join(parent, 'amadeus-go-failures-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('amadeus-go-failures-'));
    rmSync(root, { recursive: true, force: true });
  });
  const write = (name, content) => {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write('go.mod', 'module example.test/failures\n\ngo 1.24.0\n');
  return { root, write };
}

test('real Go output retains failed cases, nested diagnostics, init panic, and compiler errors', (t) => {
  const { root, write } = fixture(t);
  write(
    'cases/cases_test.go',
    `package cases
import "testing"
func TestPassing(t *testing.T) { t.Log("passing-only marker") }
func TestFailing(t *testing.T) {
    t.Log("failing context")
    t.Error("failure marker")
}
func TestParent(t *testing.T) {
    t.Run("passed", func(t *testing.T) { t.Log("passed-child marker") })
    t.Run("failed", func(t *testing.T) { t.Error("nested-failure marker") })
}
func TestParallelPass(t *testing.T) { t.Parallel(); t.Log("parallel-pass marker") }
func TestParallelFail(t *testing.T) { t.Parallel(); t.Error("parallel-failure marker") }
`,
  );
  write(
    'success/success_test.go',
    `package success
import "testing"
func TestSuccess(t *testing.T) { t.Log("successful-package marker") }
`,
  );
  write('broken/broken.go', 'package broken\nvar _ = unknownSymbol\n');
  write(
    'initpanic/init_test.go',
    `package initpanic
import "testing"
func init() { panic("init-panic marker") }
func TestUnreachable(t *testing.T) {}
`,
  );
  const result = spawnSync('go', ['test', '-json', '-count=1', './...'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' },
  });
  if (result.error) throw result.error;
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  const output = formatGoFailures(result.stdout);
  for (const marker of [
    'example.test/failures/cases TestFailing',
    'failing context',
    'failure marker',
    'TestParent/failed',
    'nested-failure marker',
    'TestParallelFail',
    'parallel-failure marker',
    'example.test/failures/broken',
    'unknownSymbol',
    'init-panic marker',
  ]) {
    assert.ok(output.includes(marker), `${marker}\n${output}\n${result.stderr}`);
  }
  for (const marker of [
    'TestPassing',
    'passing-only marker',
    'TestParent/passed',
    'passed-child marker',
    'TestParallelPass',
    'parallel-pass marker',
    'example.test/failures/success',
    'successful-package marker',
    '=== RUN',
    '=== PAUSE',
    '=== CONT',
    '--- PASS:',
  ]) {
    assert.equal(output.includes(marker), false, `${marker}\n${output}`);
  }
});

test('a panic before a test result retains its name and stack without passing siblings', () => {
  const output = formatGoFailures(
    stream(
      { Action: 'output', Package: 'pkg', Test: 'TestPass', Output: 'successful output\n' },
      { Action: 'pass', Package: 'pkg', Test: 'TestPass' },
      { Action: 'run', Package: 'pkg', Test: 'TestPanic' },
      { Action: 'output', Package: 'pkg', Test: 'TestPanic', Output: 'panic: failure\n\ngoroutine 1\n  case.go:8\n' },
      { Action: 'fail', Package: 'pkg' },
    ),
  );
  assert.match(output, /FAIL pkg TestPanic\npanic: failure\n\ngoroutine 1\n  case.go:8/);
  assert.doesNotMatch(output, /TestPass|successful output/);
});

test('build events use ImportPath and retain diagnostics even when the test package differs', () => {
  const output = formatGoFailures(
    stream(
      {
        Action: 'build-output',
        ImportPath: 'pkg/internal [pkg.test]',
        Output: '# pkg/internal\nsource.go:2: bad name\n',
      },
      { Action: 'build-fail', ImportPath: 'pkg/internal [pkg.test]' },
      { Action: 'fail', Package: 'pkg', FailedBuild: 'pkg/internal [pkg.test]' },
    ),
  );
  assert.match(output, /FAIL pkg\/internal \[pkg.test\]\n# pkg\/internal\nsource.go:2: bad name/);
  assert.match(output, /FAIL pkg\n/);
});

test('successful packages are silent and non-JSON diagnostics survive', () => {
  const success = stream(
    { Action: 'output', Package: 'pkg', Test: 'TestPass', Output: 'log output\n' },
    { Action: 'pass', Package: 'pkg', Test: 'TestPass' },
    { Action: 'output', Package: 'pkg', Output: 'PASS\nok\tpkg\t0.1s\n' },
    { Action: 'pass', Package: 'pkg' },
  );
  assert.equal(formatGoFailures(success), '');
  assert.equal(formatGoFailures(success + 'go: toolchain unavailable\n'), 'go: toolchain unavailable\n');
});
