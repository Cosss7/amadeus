import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeExecutables, stageExecutable } from './runtime.ts';

function fixture(t: { after: (cleanup: () => void) => void }): string {
  const parent = path.resolve(os.tmpdir());
  const directory = mkdtempSync(path.join(parent, 'tina-runtime-test-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), parent);
    assert.ok(path.basename(directory).startsWith('tina-runtime-test-'));
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

test('runtime snapshots remain unchanged while build outputs and other repositories advance', (t) => {
  const directory = fixture(t);
  const repository = path.join(directory, 'repository');
  const other = path.join(directory, 'other');
  mkdirSync(repository);
  mkdirSync(other);
  const source = path.join(repository, 'tinad.exe');
  const storage = path.join(directory, 'runtime');
  writeFileSync(source, 'first executable');
  const first = stageExecutable(repository, source, storage);
  assert.equal(stageExecutable(repository, source, storage), first);
  writeFileSync(source, 'rebuilt executable');
  const second = stageExecutable(repository, source, storage);
  assert.notEqual(first, second);
  assert.equal(readFileSync(first, 'utf8'), 'first executable');
  assert.equal(readFileSync(second, 'utf8'), 'rebuilt executable');
  assert.notEqual(stageExecutable(other, source, storage), second);
});

test('an altered cached executable is rejected before it can be launched', (t) => {
  const directory = fixture(t);
  const source = path.join(directory, 'tinad.exe');
  writeFileSync(source, 'expected executable');
  const executable = stageExecutable(directory, source, path.join(directory, 'runtime'));
  writeFileSync(executable, 'modified executable');
  assert.throws(() => stageExecutable(directory, source, path.join(directory, 'runtime')), /content identity/);
});

test('non-Windows launch retains existing build paths', { skip: process.platform === 'win32' }, () => {
  assert.deepEqual(runtimeExecutables('/repository', ['/repository/.build/tinad']), ['/repository/.build/tinad']);
});
