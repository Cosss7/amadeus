import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const parent = path.resolve(tmpdir());
  const root = mkdtempSync(path.join(parent, 'tina-tasks-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('tina-tasks-'));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, 'scripts'));
  copyFileSync(new URL('./tasks.mjs', import.meta.url), path.join(root, 'scripts/tasks.mjs'));
  copyFileSync(new URL('./go-test-failures.mjs', import.meta.url), path.join(root, 'scripts/go-test-failures.mjs'));
  const write = (name, content) => {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const run = (task) => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/tasks.mjs'), task], {
      cwd: parent,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.error) throw result.error;
    return result;
  };
  return { root, write, run };
}

test('web build replaces stale embedded assets and preserves the last build on failure', (t) => {
  const { root, write, run } = fixture(t);
  write('services/control-plane/web/assets/stale.js', 'old asset');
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
  assert.equal(existsSync(path.join(root, 'services/control-plane/web/assets/stale.js')), false);
  assert.equal(readFileSync(path.join(root, 'services/control-plane/web/index.html'), 'utf8'), 'new index');
  assert.equal(readFileSync(path.join(root, 'services/control-plane/web/assets/app.js'), 'utf8'), 'new asset');

  write('apps/web/build.mjs', 'process.exit(7);\n');
  const failed = run('build:web');
  assert.equal(failed.status, 7, failed.stderr);
  assert.equal(readFileSync(path.join(root, 'services/control-plane/web/index.html'), 'utf8'), 'new index');
  assert.equal(readFileSync(path.join(root, 'services/control-plane/web/assets/app.js'), 'utf8'), 'new asset');
});

test('clean removes only build outputs, preserves project data, and can run twice', (t) => {
  const { root, write, run } = fixture(t);
  for (const name of ['.build/control-plane', 'services/control-plane/web/index.html', 'apps/web/dist/index.html']) {
    write(name, 'build output');
  }
  const preserved = ['.tina/control-plane.db', 'services/control-plane/main.go', 'apps/web/src/main.tsx'];
  for (const name of preserved) write(name, 'preserve');

  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run('clean');
    assert.equal(result.status, 0, result.stderr);
    for (const name of ['.build', 'services/control-plane/web', 'apps/web/dist']) {
      assert.equal(existsSync(path.join(root, name)), false, name);
    }
    for (const name of preserved) assert.equal(readFileSync(path.join(root, name), 'utf8'), 'preserve', name);
  }
});
