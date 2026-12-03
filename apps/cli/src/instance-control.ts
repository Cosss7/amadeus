import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HealthView } from '@amadeus/contract';

export class InstanceControlError extends Error {
  readonly code: 'already_running' | 'unowned_service' | 'control_failed' | 'timeout' | 'invalid_argument';

  constructor(code: InstanceControlError['code'], message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'InstanceControlError';
    this.code = code;
  }
}

export interface InstanceRecord {
  readonly version: 1;
  readonly repoRoot: string;
  readonly serviceOrigin: string;
  readonly controlOrigin: string;
  readonly controlToken: string;
  readonly launcherPid: number;
  readonly servicePid: number;
  readonly startedAt: string;
}

export interface StartInstanceControlOptions {
  readonly repoRoot: string;
  readonly serviceOrigin: string;
  readonly servicePid: number;
  readonly onStop: () => Promise<void>;
  readonly stateDir?: string | undefined;
  readonly launcherPid?: number | undefined;
}

export interface InstanceControlHandle {
  readonly stateFile: string;
  readonly record: InstanceRecord;
  readonly controlOrigin: string;
  readonly controlToken: string;
  readonly cleanup: () => Promise<void>;
}

export interface StopInstanceOptions {
  readonly repoRoot: string;
  readonly serviceOrigin: string;
  readonly stateDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface StopInstanceResult {
  readonly status: 'stopped' | 'already_stopped';
  readonly serviceOrigin: string;
  readonly servicePid?: number | undefined;
}

export function resolveStateDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = override?.trim() || env['AMADEUS_STATE_DIR']?.trim();
  if (raw && raw.length > 0) {
    return resolve(raw);
  }
  return join(homedir(), '.amadeus', 'instances');
}

export function normalizeRepoRoot(repoRoot: string): string {
  let canonical: string;
  try {
    canonical = realpathSync(repoRoot);
  } catch {
    canonical = resolve(repoRoot);
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function normalizeServiceOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch (cause) {
    throw new InstanceControlError('invalid_argument', `Invalid service origin "${rawOrigin}"`, { cause });
  }
  if (url.protocol !== 'http:') {
    throw new InstanceControlError('invalid_argument', `Service origin "${rawOrigin}" must use http://`);
  }
  return url.origin.toLowerCase();
}

export function instanceKeyFor(repoRoot: string, serviceOrigin: string): string {
  const normalizedRoot = normalizeRepoRoot(repoRoot);
  const normalizedOrigin = normalizeServiceOrigin(serviceOrigin);
  return createHash('sha256').update(`${normalizedRoot}\0${normalizedOrigin}`, 'utf8').digest('hex');
}

export function stateFilePathFor(repoRoot: string, serviceOrigin: string, stateDir?: string): string {
  const dir = resolveStateDir(stateDir);
  return join(dir, `${instanceKeyFor(repoRoot, serviceOrigin)}.json`);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (authHeader === undefined) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) {
    return false;
  }
  const candidate = Buffer.from(match[1] ?? '', 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (candidate.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(candidate, expected);
}

async function readInstanceRecord(stateFile: string): Promise<InstanceRecord | undefined> {
  try {
    const raw = await readFile(stateFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<InstanceRecord>;
    if (
      parsed.version !== 1 ||
      typeof parsed.repoRoot !== 'string' ||
      typeof parsed.serviceOrigin !== 'string' ||
      typeof parsed.controlOrigin !== 'string' ||
      typeof parsed.controlToken !== 'string' ||
      typeof parsed.launcherPid !== 'number' ||
      typeof parsed.servicePid !== 'number' ||
      typeof parsed.startedAt !== 'string'
    ) {
      return undefined;
    }
    return parsed as InstanceRecord;
  } catch {
    return undefined;
  }
}

async function claimInstanceRecordAtomically(stateFile: string, record: InstanceRecord): Promise<void> {
  const dir = resolve(stateFile, '..');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(record, null, 2)}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(stateFile, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }

      const existing = await readInstanceRecord(stateFile);
      if (existing === undefined) {
        // Another launcher may be in the middle of writing the file; give it a brief moment then treat as running.
        await delay(50);
        const rechecked = await readInstanceRecord(stateFile);
        if (rechecked !== undefined) {
          if (await probeControlStatus(rechecked, 1_000)) {
            throw new InstanceControlError(
              'already_running',
              `Amadeus is already running for this workspace at ${record.serviceOrigin} (pid ${rechecked.servicePid})`,
            );
          }
          if (rechecked.launcherPid !== process.pid && isProcessAlive(rechecked.launcherPid)) {
            throw new InstanceControlError(
              'already_running',
              `Another Amadeus launcher (pid ${rechecked.launcherPid}) is already starting at ${record.serviceOrigin}`,
            );
          }
          await removeStateFileIfOwned(stateFile, rechecked.controlToken);
          continue;
        }
        throw new InstanceControlError(
          'already_running',
          `Amadeus instance state file already exists for ${record.serviceOrigin}`,
        );
      }

      const alive = await probeControlStatus(existing, 1_000);
      if (alive || (existing.launcherPid !== process.pid && isProcessAlive(existing.launcherPid))) {
        throw new InstanceControlError(
          'already_running',
          `Amadeus is already running for this workspace at ${record.serviceOrigin} (pid ${existing.servicePid})`,
        );
      }

      // Confirmed stale record from a dead launcher -> remove only if still matching its token and retry claim.
      await removeStateFileIfOwned(stateFile, existing.controlToken);
    }
  }

  throw new InstanceControlError(
    'already_running',
    `Amadeus is already running for this workspace at ${record.serviceOrigin}`,
  );
}

async function removeStateFileIfOwned(stateFile: string, controlToken: string): Promise<void> {
  const current = await readInstanceRecord(stateFile);
  if (current === undefined || current.controlToken === controlToken) {
    await rm(stateFile, { force: true }).catch(() => {});
  }
}

export async function probeServiceHealth(serviceOrigin: string, timeoutMs = 1_500): Promise<HealthView | undefined> {
  try {
    const res = await fetch(`${normalizeServiceOrigin(serviceOrigin)}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return undefined;
    }
    const json = (await res.json()) as Partial<HealthView>;
    if (json.ok === true && typeof json.version === 'string' && typeof json.pid === 'number') {
      return json as HealthView;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function isHealthEndpointResponding(serviceOrigin: string, timeoutMs = 1_500): Promise<boolean> {
  try {
    await fetch(`${normalizeServiceOrigin(serviceOrigin)}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Any HTTP response (including 5xx) proves a listener is already bound at serviceOrigin.
    return true;
  } catch {
    return false;
  }
}

async function probeControlStatus(record: InstanceRecord, timeoutMs = 1_500): Promise<boolean> {
  try {
    const res = await fetch(`${record.controlOrigin}/status`, {
      method: 'GET',
      headers: { authorization: `Bearer ${record.controlToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function startInstanceControl(options: StartInstanceControlOptions): Promise<InstanceControlHandle> {
  const normalizedRoot = normalizeRepoRoot(options.repoRoot);
  const normalizedOrigin = normalizeServiceOrigin(options.serviceOrigin);
  const stateFile = stateFilePathFor(normalizedRoot, normalizedOrigin, options.stateDir);

  const controlToken = randomBytes(32).toString('hex');
  const launcherPid = options.launcherPid ?? process.pid;

  let stopPromise: Promise<void> | undefined;
  let cleanedUp = false;

  let server!: http.Server;

  const closeServer = (): Promise<void> =>
    new Promise((resolve) => {
      try {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      } catch {
        resolve();
      }
    });

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    await removeStateFileIfOwned(stateFile, controlToken);
    await closeServer();
  };

  server = http.createServer((req, res) => {
    if (!verifyBearerToken(req.headers.authorization, controlToken)) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/status') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          ok: true,
          repoRoot: normalizedRoot,
          serviceOrigin: normalizedOrigin,
          launcherPid,
          servicePid: options.servicePid,
          stopping: stopPromise !== undefined,
        }),
      );
      return;
    }

    if (req.method === 'POST' && urlPath === '/stop') {
      if (stopPromise === undefined) {
        stopPromise = (async () => {
          try {
            await options.onStop();
          } finally {
            await removeStateFileIfOwned(stateFile, controlToken);
          }
        })();
      }

      stopPromise.then(
        () => {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: true, stopped: true }), () => {
            if (!cleanedUp) {
              cleanedUp = true;
              void closeServer();
            }
          });
        },
        (error: unknown) => {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        },
      );
      return;
    }

    res.statusCode = 404;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    await closeServer();
    throw new InstanceControlError('control_failed', 'Failed to determine bound port for instance control server');
  }

  const controlOrigin = `http://127.0.0.1:${addr.port}`;
  const record: InstanceRecord = {
    version: 1,
    repoRoot: normalizedRoot,
    serviceOrigin: normalizedOrigin,
    controlOrigin,
    controlToken,
    launcherPid,
    servicePid: options.servicePid,
    startedAt: new Date().toISOString(),
  };

  try {
    await claimInstanceRecordAtomically(stateFile, record);
  } catch (error) {
    await closeServer();
    throw error;
  }

  return {
    stateFile,
    record,
    controlOrigin,
    controlToken,
    cleanup,
  };
}

async function waitForLauncherAndStateCleanup(
  stateFile: string,
  record: InstanceRecord,
  deadline: number,
): Promise<void> {
  while (Date.now() < deadline) {
    const remainingRecord = await readInstanceRecord(stateFile);
    const stateGone = remainingRecord === undefined || remainingRecord.controlToken !== record.controlToken;
    const launcherDone = record.launcherPid === process.pid || !isProcessAlive(record.launcherPid);
    if (stateGone && launcherDone) {
      return;
    }
    await delay(25);
  }
  throw new InstanceControlError(
    'timeout',
    `Timed out waiting for Amadeus launcher (pid ${record.launcherPid}) to finish shutting down`,
  );
}

export async function stopInstance(options: StopInstanceOptions): Promise<StopInstanceResult> {
  const normalizedRoot = normalizeRepoRoot(options.repoRoot);
  const normalizedOrigin = normalizeServiceOrigin(options.serviceOrigin);
  const stateFile = stateFilePathFor(normalizedRoot, normalizedOrigin, options.stateDir);
  const timeoutMs = options.timeoutMs ?? 20_000;
  const deadline = Date.now() + timeoutMs;

  const maxStopAttempts = 2;
  for (let attempt = 0; attempt < maxStopAttempts; attempt += 1) {
    const remainingBudget = deadline - Date.now();
    if (remainingBudget <= 0) {
      throw new InstanceControlError('timeout', `Timed out stopping Amadeus at ${normalizedOrigin}`);
    }

    const record = await readInstanceRecord(stateFile);
    if (record === undefined) {
      break;
    }

    let stopConfirmed = false;
    let controlUnreachable = false;

    try {
      const res = await fetch(`${record.controlOrigin}/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${record.controlToken}` },
        signal: AbortSignal.timeout(Math.max(100, remainingBudget)),
      });
      if (res.ok) {
        stopConfirmed = true;
      } else if (res.status === 401) {
        throw new InstanceControlError(
          'unowned_service',
          `Instance control channel at ${record.controlOrigin} rejected launcher credentials`,
        );
      } else {
        const text = await res.text().catch(() => '');
        throw new InstanceControlError(
          'control_failed',
          `Instance control stop failed with HTTP ${res.status}: ${text}`,
        );
      }
    } catch (error) {
      if (error instanceof InstanceControlError) {
        throw error;
      }
      // Control server closed concurrently (e.g. concurrent `down` finished just before us,
      // or stale record from a crashed launcher).
      controlUnreachable = true;
    }

    if (stopConfirmed) {
      await waitForLauncherAndStateCleanup(stateFile, record, deadline);
      return {
        status: 'stopped',
        serviceOrigin: normalizedOrigin,
        servicePid: record.servicePid,
      };
    }

    if (controlUnreachable) {
      // Wait briefly in case a concurrent `down` is actively finishing cleanup.
      const graceDeadline = Math.min(deadline, Date.now() + 3_000);
      let shouldRetry = false;
      while (Date.now() < graceDeadline) {
        const current = await readInstanceRecord(stateFile);
        if (current === undefined || current.controlToken !== record.controlToken) {
          // State file was removed by a concurrent stop; still wait for launcher exit before returning.
          await waitForLauncherAndStateCleanup(stateFile, record, deadline);
          break;
        }
        if (current.launcherPid !== process.pid && !isProcessAlive(current.launcherPid)) {
          await removeStateFileIfOwned(stateFile, current.controlToken);
          break;
        }
        if (
          attempt + 1 < maxStopAttempts &&
          (await probeControlStatus(current, Math.min(300, Math.max(50, graceDeadline - Date.now()))))
        ) {
          shouldRetry = true;
          break;
        }
        await delay(50);
      }

      if (shouldRetry) {
        continue;
      }

      const afterGrace = await readInstanceRecord(stateFile);
      if (afterGrace !== undefined && afterGrace.controlToken === record.controlToken) {
        if (afterGrace.launcherPid === process.pid || !isProcessAlive(afterGrace.launcherPid)) {
          await removeStateFileIfOwned(stateFile, afterGrace.controlToken);
        } else {
          throw new InstanceControlError(
            'timeout',
            `Timed out waiting for Amadeus launcher (pid ${afterGrace.launcherPid}) to respond or exit`,
          );
        }
      }
      break;
    }
  }

  // No owned instance is registered anymore. Verify no unowned service is responding at serviceOrigin/health.
  const probeTimeout = Math.min(1_500, Math.max(200, deadline - Date.now()));
  const responding = await isHealthEndpointResponding(normalizedOrigin, probeTimeout);
  if (responding) {
    throw new InstanceControlError(
      'unowned_service',
      `Refusing to stop service at ${normalizedOrigin}: a service responded at /health but is not owned by this workspace launcher`,
    );
  }

  return {
    status: 'already_stopped',
    serviceOrigin: normalizedOrigin,
  };
}
