import assert from 'node:assert/strict';
import fs, {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { instanceFile, startInstanceControl, stopInstance } from './instance-control.ts';

async function launcher(t: TestContext, onStop = async () => {}) {
  const parent = path.resolve(os.tmpdir());
  const root = mkdtempSync(path.join(parent, 'amadeus-instance-test-'));
  const base = 'http://127.0.0.1:7801';
  const control = await startInstanceControl(root, base, onStop);
  t.after(async () => {
    try {
      await control.close();
    } finally {
      assert.equal(path.dirname(path.resolve(root)), parent);
      assert.ok(path.basename(root).startsWith('amadeus-instance-test-'));
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, base, filename: instanceFile(root, base) };
}

function mockExitedOwner(t: TestContext, cleanup: () => void = () => {}) {
  return t.mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    assert.equal(pid, process.pid);
    assert.equal(signal, 0);
    cleanup();
    throw Object.assign(new Error('The owner has exited'), { code: 'ESRCH' });
  });
}

test('stop accepts cleanup completed while the owner exit is being observed', async (t) => {
  const owner = await launcher(t);
  const kill = mockExitedOwner(t, () => unlinkSync(owner.filename));

  assert.equal(await stopInstance(owner.root, owner.base), 'stopped');
  assert.equal(kill.mock.callCount(), 1);
  assert.equal(existsSync(owner.filename), false);
});

test('scoped stop leaves another launcher running at the same address', async (t) => {
  const onStop = t.mock.fn(async () => {});
  const owner = await launcher(t, onStop);

  await assert.rejects(stopInstance(owner.root, owner.base, 1000, process.pid + 1), /expected process/);
  assert.equal(onStop.mock.callCount(), 0);
  assert.equal(existsSync(owner.filename), true);
});

test('stop rejects an exited owner whose cleanup record is still retained', async (t) => {
  const owner = await launcher(t);
  const kill = mockExitedOwner(t);

  await assert.rejects(stopInstance(owner.root, owner.base), /exited without confirming cleanup/);
  assert.equal(kill.mock.callCount(), 1);
  assert.equal(existsSync(owner.filename), true);
});

test('stop waits for a registry writer to finish publishing its record', async (t) => {
  const owner = await launcher(t);
  const contents = readFileSync(owner.filename, 'utf8');
  const lock = owner.filename + '.lock';
  const descriptor = openSync(lock, 'wx', 0o600);
  writeFileSync(owner.filename, '{');
  const writer = new Promise<void>((resolve, reject) => {
    setImmediate(() => {
      try {
        writeFileSync(owner.filename, contents);
        closeSync(descriptor);
        unlinkSync(lock);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  mockExitedOwner(t, () => unlinkSync(owner.filename));

  try {
    assert.equal(await stopInstance(owner.root, owner.base), 'stopped');
    assert.equal(existsSync(lock), false);
  } finally {
    await writer;
  }
});

test('stop rejects a genuinely damaged record without disclosing its JSON', async (t) => {
  const owner = await launcher(t);
  const contents = readFileSync(owner.filename, 'utf8');
  writeFileSync(owner.filename, '{"token":"private-fixture-value"');
  try {
    await assert.rejects(stopInstance(owner.root, owner.base), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Cannot read the local Amadeus instance record/);
      assert.doesNotMatch(error.message, /private-fixture-value/);
      assert.ok(error.cause instanceof SyntaxError);
      return true;
    });
    assert.equal(existsSync(owner.filename), true);
    assert.equal(existsSync(owner.filename + '.lock'), false, 'a damaged record must not retain its reader lock');
  } finally {
    writeFileSync(owner.filename, contents);
  }
});

test('stop preserves a record read permission error instead of treating it as absent', async (t) => {
  const owner = await launcher(t);
  const denied = Object.assign(new Error('private-fixture-value'), { code: 'EPERM' });
  const original = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === owner.filename) throw denied;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(stopInstance(owner.root, owner.base), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Cannot read the local Amadeus instance record.*EPERM/);
      assert.doesNotMatch(error.message, /private-fixture-value/);
      assert.equal(error.cause, denied);
      return true;
    });
    assert.equal(existsSync(owner.filename), true);
    assert.equal(existsSync(owner.filename + '.lock'), false, 'a read permission error must release its reader lock');
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const code of ['EPERM', 'EBUSY']) {
  test(`stop retries a transient Windows registry lock ${code}`, { skip: process.platform !== 'win32' }, async (t) => {
    const owner = await launcher(t);
    const lock = owner.filename + '.lock';
    const original = fs.openSync;
    let attempts = 0;
    const open = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]) === lock && ++attempts === 1)
        throw Object.assign(new Error('transient registry lock sharing violation'), { code });
      return original(...args);
    });
    syncBuiltinESMExports();
    mockExitedOwner(t, () => unlinkSync(owner.filename));
    try {
      assert.equal(await stopInstance(owner.root, owner.base), 'stopped');
      assert.ok(attempts >= 2, 'the lock should be acquired after its transient sharing violation');
      assert.equal(existsSync(lock), false, 'a successful reader must release the registry lock');
    } finally {
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test(
  'stop reports a persistent Windows registry lock permission error at its existing deadline',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const owner = await launcher(t);
    const lock = owner.filename + '.lock';
    const denied = Object.assign(new Error('registry lock remains inaccessible'), { code: 'EPERM' });
    const original = fs.openSync;
    let now = 1000;
    let attempts = 0;
    const clock = t.mock.method(Date, 'now', () => now);
    const open = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]) === lock) {
        attempts++;
        now += 2000;
        throw denied;
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    mockExitedOwner(t, () => unlinkSync(owner.filename));
    try {
      await assert.rejects(stopInstance(owner.root, owner.base), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /registry.*EPERM/);
        assert.equal(error.cause, denied);
        return true;
      });
      assert.equal(attempts, 1, 'the existing two-second deadline must bound lock acquisition');
      assert.equal(existsSync(owner.filename), true);
      assert.equal(existsSync(lock), false);
    } finally {
      open.mock.restore();
      clock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);
