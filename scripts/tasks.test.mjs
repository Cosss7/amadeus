import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const parent = path.resolve(tmpdir());
  const root = mkdtempSync(path.join(parent, 'amadeus-tasks-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('amadeus-tasks-'));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, 'scripts'));
  for (const name of ['tasks.mjs', 'go-test-failures.mjs', 'offline-environment.mjs']) {
    if (existsSync(new URL(name, import.meta.url))) {
      copyFileSync(new URL(name, import.meta.url), path.join(root, 'scripts', name));
    }
  }
  const write = (name, content) => {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const run = (task, { environment = {}, args = [] } = {}) => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/tasks.mjs'), task, ...args], {
      cwd: parent,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
      env: { ...process.env, ...environment, NODE_TEST_CONTEXT: undefined },
    });
    if (result.error) throw result.error;
    return result;
  };
  return { root, write, run };
}

test('web build replaces stale embedded assets and preserves the last build on failure', (t) => {
  const { root, write, run } = fixture(t);
  write('services/amadeusd/cmd/control-plane/web/assets/stale.js', 'old asset');
  write(
    'apps/web/build.mjs',
    `import { mkdir, writeFile } from 'node:fs/promises';
await mkdir(new URL('./dist/assets/', import.meta.url), { recursive: true });
await writeFile(new URL('./dist/index.html', import.meta.url), 'new index');
await writeFile(new URL('./dist/assets/app.js', import.meta.url), 'new asset');
`,
  );
  const built = run('build:web');
  assert.equal(built.status, 0, built.stderr);
  assert.equal(existsSync(path.join(root, 'services/amadeusd/cmd/control-plane/web/assets/stale.js')), false);
  assert.equal(
    readFileSync(path.join(root, 'services/amadeusd/cmd/control-plane/web/index.html'), 'utf8'),
    'new index',
  );
  assert.equal(
    readFileSync(path.join(root, 'services/amadeusd/cmd/control-plane/web/assets/app.js'), 'utf8'),
    'new asset',
  );

  write('apps/web/build.mjs', 'process.exit(7);\n');
  const failed = run('build:web');
  assert.equal(failed.status, 7, failed.stderr);
  assert.equal(
    readFileSync(path.join(root, 'services/amadeusd/cmd/control-plane/web/index.html'), 'utf8'),
    'new index',
  );
  assert.equal(
    readFileSync(path.join(root, 'services/amadeusd/cmd/control-plane/web/assets/app.js'), 'utf8'),
    'new asset',
  );
});

const realSentinels = {
  AMADEUS_ENGINE: 'dsh',
  AMADEUS_DSH_ACCEPTANCE_CONFIG: 'offline-test://must-not-open-acceptance-config',
  AMADEUS_DSH_ACCEPTANCE_TOOLS: '1',
  AMADEUS_DSH_BIN: 'offline-test://must-not-launch-dsh',
  AMADEUS_REAL_DSH_CONFIG: 'offline-test://must-not-open-real-runner-config',
  AMADEUS_OFFLINE_SENTINEL: 'ordinary-environment-preserved',
};

test('Go test tasks pass only offline engine settings into each controlled module', (t) => {
  const { write, run } = fixture(t);
  for (const directory of ['packages/protocol', 'packages/startup', 'services/amadeusd']) {
    write(directory + '/go.mod', 'module example.test/offline\n\ngo 1.24.0\n');
    write(
      directory + '/offline_test.go',
      `package offline
import ("os"; "strings"; "testing")
func TestOfflineEnvironment(t *testing.T) {
  if os.Getenv("AMADEUS_ENGINE") != "fake" { t.Errorf("real engine leaked into Go test child") }
  for _, key := range []string{"AMADEUS_DSH_ACCEPTANCE_CONFIG", "AMADEUS_DSH_ACCEPTANCE_TOOLS", "AMADEUS_DSH_BIN", "AMADEUS_REAL_DSH_CONFIG"} {
    if _, set := os.LookupEnv(key); set { t.Errorf("real acceptance switch leaked: %s", key) }
  }
  if os.Getenv("AMADEUS_OFFLINE_SENTINEL") != "ordinary-environment-preserved" { t.Error("ordinary environment was lost") }
  if !strings.HasSuffix(os.Getenv("PATH"), ${JSON.stringify(process.env.PATH ?? '')}) { t.Error("ordinary PATH was lost") }
}
`,
    );
  }
  const result = run('test:go', {
    environment: { ...realSentinels, GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const directory of ['packages/protocol', 'packages/startup', 'services/amadeusd']) {
    assert.ok(result.stdout.includes('-C ' + directory + ' test'), result.stdout);
  }
});

test('Node test task isolates inherited real switches and forwards targeted test arguments', (t) => {
  const { write, run } = fixture(t);
  write('package.json', '{"type":"module"}');
  write(
    'offline.test.mjs',
    `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('offline environment case', () => {
  assert.equal(process.env.AMADEUS_ENGINE, 'fake');
  for (const name of ['AMADEUS_DSH_ACCEPTANCE_CONFIG', 'AMADEUS_DSH_ACCEPTANCE_TOOLS', 'AMADEUS_DSH_BIN', 'AMADEUS_REAL_DSH_CONFIG']) {
    assert.equal(process.env[name], undefined, name);
  }
  assert.equal(process.env.AMADEUS_OFFLINE_SENTINEL, 'ordinary-environment-preserved');
  assert.equal(process.env.PATH, ${JSON.stringify(process.env.PATH)});
});
test('unselected case', () => assert.fail('test name filter was not forwarded'));
`,
  );
  const result = run('test:node', {
    environment: realSentinels,
    args: ['--test-name-pattern=offline environment case'],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /offline environment case/);
});

test('clean removes only build outputs, preserves project data, and can run twice', (t) => {
  const { root, write, run } = fixture(t);
  for (const name of [
    '.build/control-plane',
    'services/amadeusd/cmd/control-plane/web/index.html',
    'apps/web/dist/index.html',
  ]) {
    write(name, 'build output');
  }
  const preserved = [
    '.amadeus/control-plane.db',
    'services/amadeusd/cmd/control-plane/main.go',
    'apps/web/src/main.tsx',
  ];
  for (const name of preserved) write(name, 'preserve');

  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run('clean');
    assert.equal(result.status, 0, result.stderr);
    for (const name of ['.build', 'services/amadeusd/cmd/control-plane/web', 'apps/web/dist']) {
      assert.equal(existsSync(path.join(root, name)), false, name);
    }
    for (const name of preserved) assert.equal(readFileSync(path.join(root, name), 'utf8'), 'preserve', name);
  }
});
