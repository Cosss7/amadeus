import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Scope } from 'effect';
import { DriverError } from './driver.ts';

export const DEFAULT_WORKER_CLI_ENTRY = fileURLToPath(new URL('../../../apps/cli/src/main.ts', import.meta.url));

export interface WorkerInvocationPayload {
  readonly apiBaseUrl: string;
  readonly credential: string;
  readonly runId: string;
  readonly threadId: string;
  readonly projectId: string;
}

function escapePosixSingleQuoted(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeWinCmdQuoted(value: string): string {
  return value.replace(/%/g, '%%').replace(/"/g, '""');
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'run';
}

async function writeFileIfChanged(
  filePath: string,
  content: string,
  options: { readonly mode: number; readonly executable?: boolean | undefined },
): Promise<void> {
  try {
    const existing = await readFile(filePath, 'utf8');
    if (existing === content) {
      if (options.executable && process.platform !== 'win32') {
        await chmod(filePath, options.mode).catch(() => {});
      }
      return;
    }
  } catch {
    // File does not exist yet or cannot be read; write fresh below.
  }

  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, content, { mode: options.mode });
  if (options.executable && process.platform !== 'win32') {
    await chmod(tmpPath, options.mode);
  }
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    // If another concurrent worker wrote the exact same file concurrently, verify content before failing.
    try {
      const existing = await readFile(filePath, 'utf8');
      if (existing === content) {
        return;
      }
    } catch {
      // Fall through to rethrow original error.
    }
    throw error;
  }
}

export async function ensureWorkerCliShimBinAsync(
  workspaceStorageRoot: string,
  cliEntryPath: string = DEFAULT_WORKER_CLI_ENTRY,
): Promise<string> {
  const binDir = join(resolve(workspaceStorageRoot), 'bin');
  await mkdir(binDir, { recursive: true, mode: 0o700 });

  const nodeExec = process.execPath;
  const resolvedEntry = resolve(cliEntryPath);

  const posixNode = process.platform === 'win32' ? nodeExec.replace(/\\/g, '/') : nodeExec;
  const posixEntry = process.platform === 'win32' ? resolvedEntry.replace(/\\/g, '/') : resolvedEntry;
  const shContent = `#!/bin/sh\nexec '${escapePosixSingleQuoted(posixNode)}' '${escapePosixSingleQuoted(posixEntry)}' "$@"\n`;

  await writeFileIfChanged(join(binDir, 'amadeus'), shContent, { mode: 0o700, executable: true });

  if (process.platform === 'win32') {
    const cmdContent = `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${escapeWinCmdQuoted(nodeExec)}" "${escapeWinCmdQuoted(resolvedEntry)}" %*\r\n`;
    await writeFileIfChanged(join(binDir, 'amadeus.cmd'), cmdContent, { mode: 0o700 });
  }

  return binDir;
}

export const ensureWorkerCliShimBin = Effect.fn('WorkerShim.ensureBin')(function* (
  workspaceStorageRoot: string,
  cliEntryPath?: string,
): Effect.fn.Return<string, DriverError> {
  return yield* Effect.tryPromise({
    try: () => ensureWorkerCliShimBinAsync(workspaceStorageRoot, cliEntryPath),
    catch: (cause) =>
      new DriverError({
        code: 'session_open_failed',
        phase: 'prepare',
        message: `Failed to prepare Worker CLI shim bin directory: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });
});

export const acquireScopedWorkerInvocationFile = Effect.fn('WorkerShim.acquireInvocationFile')(function* (
  workspaceStorageRoot: string,
  payload: WorkerInvocationPayload,
): Effect.fn.Return<string, DriverError, Scope.Scope> {
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const dir = join(resolve(workspaceStorageRoot), 'invocations');
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const filePath = join(dir, `${sanitizeSegment(payload.runId)}-${randomUUID()}.json`);
        await writeFile(filePath, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
        return filePath;
      },
      catch: (cause) =>
        new DriverError({
          code: 'session_open_failed',
          phase: 'prepare',
          message: `Failed to create Worker invocation credential file: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    }),
    (filePath) =>
      Effect.tryPromise({
        try: () => rm(filePath, { force: true, maxRetries: 5, retryDelay: 20 }),
        catch: () => undefined,
      }).pipe(Effect.ignore),
  );
});

export function prependPathEntry(currentPath: string | undefined, binDir: string): string {
  if (currentPath === undefined || currentPath.length === 0) {
    return binDir;
  }
  const normalizedBin = process.platform === 'win32' ? binDir.toLowerCase() : binDir;
  const firstEntry = currentPath.split(delimiter)[0] ?? '';
  const normalizedFirst = process.platform === 'win32' ? firstEntry.toLowerCase() : firstEntry;
  if (normalizedFirst === normalizedBin) {
    return currentPath;
  }
  return `${binDir}${delimiter}${currentPath}`;
}

export function findEnvValue(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  if (process.platform !== 'win32') {
    return env[targetKey];
  }
  const lower = targetKey.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

export function mergeProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides?: Readonly<Record<string, string | undefined>>,
  prependBinDir?: string,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const caseInsensitive = process.platform === 'win32';
  const keyMap = new Map<string, string>();

  const setKey = (key: string, value: string | undefined) => {
    if (value === undefined) {
      return;
    }
    if (caseInsensitive) {
      const lower = key.toLowerCase();
      const existingKey = keyMap.get(lower);
      if (existingKey !== undefined && existingKey !== key) {
        delete result[existingKey];
      }
      const canonicalKey = existingKey ?? key;
      keyMap.set(lower, canonicalKey);
      result[canonicalKey] = value;
    } else {
      result[key] = value;
    }
  };

  for (const [key, value] of Object.entries(baseEnv)) {
    setKey(key, value);
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      setKey(key, value);
    }
  }

  if (prependBinDir !== undefined && prependBinDir.length > 0) {
    const pathKey = caseInsensitive ? (keyMap.get('path') ?? 'PATH') : 'PATH';
    const currentPath = result[pathKey];
    result[pathKey] = prependPathEntry(currentPath, prependBinDir);
  }

  return result;
}
