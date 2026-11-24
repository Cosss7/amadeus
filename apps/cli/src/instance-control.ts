import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

interface InstanceRecord {
  version: 1;
  id: string;
  pid: number;
  repository: string;
  base: string;
  address: string;
  token: string;
}

export interface InstanceControl {
  close(): Promise<void>;
}

function repositoryPath(root: string): string {
  const resolved = realpathSync(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function addressKey(base: string): string {
  const url = new URL(base);
  const host = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? 'loopback' : url.hostname;
  return `${url.protocol}//${host}:${url.port || '80'}`;
}

export function instanceFile(root: string, base: string): string {
  const key = createHash('sha256').update(addressKey(base)).digest('hex');
  return path.join(root, '.amadeus', 'instances', key + '.json');
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

function readInstance(root: string, base: string): InstanceRecord | undefined {
  const filename = instanceFile(root, base);
  let raw: unknown;
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error('Local Amadeus instance record must be a regular file.');
    raw = JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return undefined;
    throw new Error(`Cannot read the local Amadeus instance record${code ? ` (${code})` : ''}: ${filename}`, {
      cause: error,
    });
  }
  const record = raw as Partial<InstanceRecord> | null;
  let address: URL;
  try {
    address = new URL(record?.address ?? '');
    if (
      record?.version !== 1 ||
      typeof record.id !== 'string' ||
      !record.id ||
      !Number.isSafeInteger(record.pid) ||
      Number(record.pid) <= 0 ||
      record.repository !== repositoryPath(root) ||
      typeof record.base !== 'string' ||
      addressKey(record.base) !== addressKey(base) ||
      typeof record.token !== 'string' ||
      record.token.length < 32 ||
      address.protocol !== 'http:' ||
      address.hostname !== '127.0.0.1' ||
      !address.port ||
      address.origin !== record.address
    )
      throw new Error('Invalid record');
  } catch {
    throw new Error(`Invalid local Amadeus instance record: ${filename}`);
  }
  return record as InstanceRecord;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH');
  }
}

async function request(record: InstanceRecord, action: 'status' | 'stop'): Promise<void> {
  const response = await fetch(record.address + '/' + action, {
    method: action === 'stop' ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + record.token, 'x-amadeus-instance': record.id },
    signal: AbortSignal.timeout(1000),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Local Amadeus launcher rejected the instance credentials.');
  }
  const payload = (await response.json()) as { id?: string; state?: string };
  if (payload.id !== record.id || !['running', 'stopping'].includes(payload.state ?? ''))
    throw new Error('Local Amadeus launcher identity does not match the instance record.');
}

async function serviceIsReachable(base: string): Promise<boolean> {
  try {
    const response = await fetch(base + '/health', { signal: AbortSignal.timeout(500), redirect: 'error' });
    await response.body?.cancel();
    return true;
  } catch (error) {
    // An HTTP response of any status belongs to a service that we must not stop
    // without an authenticated launcher record.
    if (error && typeof error === 'object' && 'cause' in error) {
      const cause = error.cause;
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ECONNREFUSED') return false;
    }
    throw new Error(`Cannot determine whether a service is running at ${base}.`);
  }
}

/** The operation stays synchronous so no network or child shutdown holds this lock. */
async function withInstanceLock<T>(root: string, base: string, operation: () => T): Promise<T> {
  const filename = instanceFile(root, base) + '.lock';
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 2000;
  let descriptor: number;
  for (;;) {
    try {
      descriptor = openSync(filename, 'wx', 0o600);
      break;
    } catch (error) {
      const code = errorCode(error);
      const windowsSharing = process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY');
      if (code !== 'EEXIST' && !windowsSharing) throw error;
      if (Date.now() >= deadline) {
        if (code !== 'EEXIST')
          throw new Error(`Cannot acquire the Amadeus instance registry lock (${code}): ${filename}`, {
            cause: error,
          });
        throw new Error(
          `The Amadeus instance registry is locked: ${filename}. If a launcher crashed, inspect its state before manually removing this lock.`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid }) + '\n');
    return operation();
  } finally {
    closeSync(descriptor);
    unlinkSync(filename);
  }
}

async function removeOwnedRecord(root: string, base: string, id: string): Promise<void> {
  await withInstanceLock(root, base, () => {
    const record = readInstance(root, base);
    if (record?.id === id) unlinkSync(instanceFile(root, base));
    else if (record) throw new Error('Local Amadeus instance ownership changed during shutdown.');
  });
}

/** Register a stop channel for the children owned by this exact CLI process. */
export async function startInstanceControl(
  root: string,
  base: string,
  onStop: () => Promise<void>,
): Promise<InstanceControl> {
  const id = randomUUID();
  const token = randomBytes(32).toString('hex');
  let stopRequested = false;
  const server = createServer({ requestTimeout: 3000, headersTimeout: 3000 }, (incoming, response) => {
    incoming.resume();
    response.setHeader('connection', 'close');
    response.setHeader('content-type', 'application/json');
    if (incoming.headers.authorization !== 'Bearer ' + token || incoming.headers['x-amadeus-instance'] !== id) {
      response.writeHead(403).end(JSON.stringify({ error: 'Invalid instance credentials' }));
      return;
    }
    if (incoming.method === 'GET' && incoming.url === '/status') {
      response.end(JSON.stringify({ id, state: stopRequested ? 'stopping' : 'running' }));
      return;
    }
    if (incoming.method !== 'POST' || incoming.url !== '/stop') {
      response.writeHead(404).end(JSON.stringify({ error: 'Unknown instance operation' }));
      return;
    }
    response.writeHead(202).end(JSON.stringify({ id, state: 'stopping' }));
    if (!stopRequested) {
      stopRequested = true;
      setImmediate(() => {
        void onStop().catch((error: unknown) => {
          console.error('[amadeus] Instance shutdown failed: ' + String(error));
        });
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  let closePromise: Promise<void> | undefined;
  const closeServer = (): Promise<void> => {
    closePromise ??= new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    return closePromise;
  };
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer();
    throw new Error('Cannot determine the local Amadeus stop address.');
  }
  const record: InstanceRecord = {
    version: 1,
    id,
    pid: process.pid,
    repository: repositoryPath(root),
    base,
    address: `http://127.0.0.1:${address.port}`,
    token,
  };
  const filename = instanceFile(root, base);
  try {
    const previous = await withInstanceLock(root, base, () => {
      const previous = readInstance(root, base);
      if (previous && processExists(previous.pid)) return previous;
      if (previous) unlinkSync(filename);
      writeFileSync(filename, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      return undefined;
    });
    if (previous) {
      try {
        await request(previous, 'status');
      } catch {
        throw new Error(
          `The instance record for ${base} names a live process, but its launcher cannot be authenticated. Refusing to replace the record.`,
        );
      }
      throw new Error(
        `An Amadeus launcher is already registered for ${base}; use amadeus down --addr ${new URL(base).host}.`,
      );
    }
  } catch (error) {
    await closeServer();
    throw error;
  }
  return {
    async close() {
      await closeServer();
      await removeOwnedRecord(root, base, id);
    },
  };
}

/** Request the owning launcher to stop, and require its confirmed cleanup. */
export async function stopInstance(
  root: string,
  base: string,
  timeoutMs = 30_000,
  expectedPid?: number,
): Promise<'stopped' | 'not-running'> {
  const deadline = Date.now() + timeoutMs;
  const record = await withInstanceLock(root, base, () => readInstance(root, base));
  if (!record) {
    if (await serviceIsReachable(base))
      throw new Error(
        `A service is running at ${base}, but this checkout has no authenticated stop record. Stop its original launcher; an older amadeus up may need Ctrl+C.`,
      );
    return 'not-running';
  }
  if (expectedPid !== undefined && record.pid !== expectedPid)
    throw new Error(`The Amadeus launcher at ${base} does not match the expected process.`);
  try {
    await request(record, 'status');
  } catch {
    // A concurrent down or Ctrl+C can close the channel while this request is
    // in flight. Give the owner's close callback a turn to remove its record.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const current = await withInstanceLock(root, base, () => readInstance(root, base));
    if (current?.id === record.id)
      throw new Error(
        `The registered Amadeus launcher at ${base} is unavailable or does not match its record; child-process cleanup cannot be confirmed.`,
      );
    while (Date.now() < deadline) {
      if (!processExists(record.pid)) return 'stopped';
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for the Amadeus launcher to exit at ${base}; cleanup has not been confirmed.`);
  }
  try {
    await request(record, 'stop');
  } catch {
    // The launcher can finish before the acknowledgement arrives. Confirmation
    // below still requires removal of its own record and an exited owner.
  }
  while (Date.now() < deadline) {
    // The owner removes its record before exiting. Observe exit first so the
    // registry read cannot predate that cleanup.
    const ownerExited = !processExists(record.pid);
    const current = await withInstanceLock(root, base, () => readInstance(root, base));
    if (ownerExited) {
      if (current?.id !== record.id) return 'stopped';
      throw new Error(
        `The Amadeus launcher exited without confirming cleanup at ${base}; its instance record has been retained.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for Amadeus to stop at ${base}; cleanup has not been confirmed.`);
}
