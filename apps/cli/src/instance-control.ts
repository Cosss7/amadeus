import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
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
  readonly launcherBootId?: string | null | undefined;
  readonly launcherStartTime?: string | null | undefined;
  readonly servicePid: number;
  readonly startedAt: string;
}

export interface LauncherProcessIdentity {
  readonly bootId: string | null;
  readonly startTime: string | null;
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

const WIN32_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WIN32_ERROR_ACCESS_DENIED = 5;
const WIN32_ERROR_INVALID_PARAMETER = 87;

interface Win32ProcessIdentityApi {
  readonly OpenProcess: (desiredAccess: number, inheritHandle: number, processId: number) => unknown;
  readonly GetProcessTimes: (
    processHandle: unknown,
    creationTime: Buffer,
    exitTime: Buffer,
    kernelTime: Buffer,
    userTime: Buffer,
  ) => number;
  readonly CloseHandle: (handle: unknown) => number;
  readonly GetLastError: () => number;
  readonly SetLastError: (errorCode: number) => void;
}

let cachedWin32IdentityApi: Win32ProcessIdentityApi | null | undefined;
let cachedHostBootId: string | undefined;

function getWin32ProcessIdentityApi(): Win32ProcessIdentityApi | null {
  if (process.platform !== 'win32') {
    return null;
  }
  if (cachedWin32IdentityApi !== undefined) {
    return cachedWin32IdentityApi;
  }
  try {
    const cliRequire = createRequire(import.meta.url);
    let koffi: { load: (name: string) => { func: (sig: string) => (...args: never[]) => unknown } };
    try {
      koffi = cliRequire('koffi') as typeof koffi;
    } catch {
      const serverRequire = createRequire(cliRequire.resolve('@amadeus/server'));
      const execRequire = createRequire(serverRequire.resolve('@amadeus/execution'));
      koffi = execRequire('koffi') as typeof koffi;
    }
    const kernel32 = koffi.load('kernel32.dll');
    cachedWin32IdentityApi = {
      OpenProcess: kernel32.func(
        'void* __stdcall OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)',
      ) as Win32ProcessIdentityApi['OpenProcess'],
      GetProcessTimes: kernel32.func(
        'int __stdcall GetProcessTimes(void* hProcess, void* lpCreationTime, void* lpExitTime, void* lpKernelTime, void* lpUserTime)',
      ) as Win32ProcessIdentityApi['GetProcessTimes'],
      CloseHandle: kernel32.func('int __stdcall CloseHandle(void* hObject)') as Win32ProcessIdentityApi['CloseHandle'],
      GetLastError: kernel32.func('uint32 __stdcall GetLastError()') as Win32ProcessIdentityApi['GetLastError'],
      SetLastError: kernel32.func(
        'void __stdcall SetLastError(uint32 dwErrCode)',
      ) as Win32ProcessIdentityApi['SetLastError'],
    };
    return cachedWin32IdentityApi;
  } catch {
    cachedWin32IdentityApi = null;
    return null;
  }
}

function execDarwinCommand(
  primaryBin: string,
  fallbackBin: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): string {
  const options = {
    encoding: 'utf8' as const,
    timeout: 1_500,
    stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
    ...(env !== undefined ? { env } : {}),
  };
  try {
    return execFileSync(primaryBin, [...args], options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return execFileSync(fallbackBin, [...args], options);
    }
    throw error;
  }
}

function parseLinuxProcStatField(statContent: string, oneBasedField: number): string | null {
  const closeParen = statContent.lastIndexOf(')');
  if (closeParen < 0) {
    return null;
  }
  const rest = statContent.slice(closeParen + 1).trim();
  if (rest.length === 0) {
    return null;
  }
  const fields = rest.split(/\s+/);
  const index = oneBasedField - 3;
  if (index < 0 || index >= fields.length) {
    return null;
  }
  const value = fields[index]?.trim() ?? '';
  return value.length > 0 ? value : null;
}

function getHostBootId(): string | null {
  if (cachedHostBootId !== undefined) {
    return cachedHostBootId;
  }
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (raw.length > 0) {
        cachedHostBootId = raw;
        return raw;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const raw = execDarwinCommand('/usr/sbin/sysctl', 'sysctl', ['-n', 'kern.bootsessionuuid']).trim();
      if (raw.length > 0) {
        cachedHostBootId = raw;
        return raw;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

type PidInspectionOutcome =
  | { readonly state: 'dead' }
  | { readonly state: 'access_denied' }
  | { readonly state: 'alive'; readonly startTime: string | null };

function inspectPidIdentity(pid: number): PidInspectionOutcome {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { state: 'dead' };
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return { state: 'dead' };
    }
    if (code === 'EPERM') {
      return { state: 'access_denied' };
    }
  }

  if (process.platform === 'win32') {
    const api = getWin32ProcessIdentityApi();
    if (api === null) {
      return { state: 'alive', startTime: null };
    }
    api.SetLastError(0);
    const handle = api.OpenProcess(WIN32_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid >>> 0);
    if (handle === null) {
      const errCode = api.GetLastError();
      if (errCode === WIN32_ERROR_INVALID_PARAMETER || !isProcessAlive(pid)) {
        return { state: 'dead' };
      }
      if (errCode === WIN32_ERROR_ACCESS_DENIED) {
        return { state: 'access_denied' };
      }
      return { state: 'alive', startTime: null };
    }
    try {
      const creationBuf = Buffer.alloc(8);
      const exitBuf = Buffer.alloc(8);
      const kernelBuf = Buffer.alloc(8);
      const userBuf = Buffer.alloc(8);
      const ok = api.GetProcessTimes(handle, creationBuf, exitBuf, kernelBuf, userBuf);
      if (ok === 0) {
        return isProcessAlive(pid) ? { state: 'alive', startTime: null } : { state: 'dead' };
      }
      const exitTicks = (BigInt(exitBuf.readUInt32LE(4)) << 32n) | BigInt(exitBuf.readUInt32LE(0));
      if (exitTicks !== 0n) {
        return { state: 'dead' };
      }
      const creationTicks = (BigInt(creationBuf.readUInt32LE(4)) << 32n) | BigInt(creationBuf.readUInt32LE(0));
      return { state: 'alive', startTime: creationTicks.toString(10) };
    } finally {
      api.CloseHandle(handle);
    }
  }

  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const starttime = parseLinuxProcStatField(raw, 22);
      return {
        state: 'alive',
        startTime: starttime !== null && /^\d+$/.test(starttime) ? starttime : null,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') {
        return isProcessAlive(pid) ? { state: 'alive', startTime: null } : { state: 'dead' };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return { state: 'access_denied' };
      }
      return { state: 'alive', startTime: null };
    }
  }

  if (process.platform === 'darwin') {
    try {
      const raw = execDarwinCommand('/bin/ps', 'ps', ['-o', 'lstart=', '-p', String(pid)], {
        ...process.env,
        LC_ALL: 'C',
        TZ: 'UTC',
      }).trim();
      if (raw.length === 0) {
        return isProcessAlive(pid) ? { state: 'alive', startTime: null } : { state: 'dead' };
      }
      return { state: 'alive', startTime: raw.replace(/\s+/g, ' ') };
    } catch {
      return isProcessAlive(pid) ? { state: 'alive', startTime: null } : { state: 'dead' };
    }
  }

  return { state: 'alive', startTime: null };
}

export function captureLauncherProcessIdentity(pid: number): LauncherProcessIdentity {
  const bootId = getHostBootId();
  const inspected = inspectPidIdentity(pid);
  return {
    bootId,
    startTime: inspected.state === 'alive' ? inspected.startTime : null,
  };
}

function classifyLauncherProcess(record: InstanceRecord): 'dead' | 'foreign_process' | 'same_or_unverified_live' {
  const recordedBootId =
    typeof record.launcherBootId === 'string' && record.launcherBootId.trim().length > 0
      ? record.launcherBootId.trim()
      : null;
  const recordedStartTime =
    typeof record.launcherStartTime === 'string' && record.launcherStartTime.trim().length > 0
      ? record.launcherStartTime.trim()
      : null;
  const hasRecordedIdentity = recordedBootId !== null || recordedStartTime !== null;

  if (!hasRecordedIdentity) {
    return isProcessAlive(record.launcherPid) ? 'same_or_unverified_live' : 'dead';
  }

  const inspected = inspectPidIdentity(record.launcherPid);
  if (inspected.state === 'dead') {
    return 'dead';
  }
  if (inspected.state === 'access_denied') {
    return 'foreign_process';
  }

  if (recordedBootId !== null) {
    const currentBootId = getHostBootId();
    if (currentBootId !== null && currentBootId !== recordedBootId) {
      return 'foreign_process';
    }
  }

  if (recordedStartTime !== null && inspected.startTime !== null && inspected.startTime !== recordedStartTime) {
    return 'foreign_process';
  }

  return 'same_or_unverified_live';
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
      (parsed.launcherBootId !== undefined &&
        parsed.launcherBootId !== null &&
        typeof parsed.launcherBootId !== 'string') ||
      (parsed.launcherStartTime !== undefined &&
        parsed.launcherStartTime !== null &&
        typeof parsed.launcherStartTime !== 'string') ||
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
          if (
            rechecked.launcherPid !== process.pid &&
            classifyLauncherProcess(rechecked) === 'same_or_unverified_live'
          ) {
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
      if (
        alive ||
        (existing.launcherPid !== process.pid && classifyLauncherProcess(existing) === 'same_or_unverified_live')
      ) {
        throw new InstanceControlError(
          'already_running',
          `Amadeus is already running for this workspace at ${record.serviceOrigin} (pid ${existing.servicePid})`,
        );
      }

      // Confirmed stale record from a dead or PID-recycled launcher -> remove without signaling PID and retry claim.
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
  const launcherIdentity = captureLauncherProcessIdentity(launcherPid);
  const record: InstanceRecord = {
    version: 1,
    repoRoot: normalizedRoot,
    serviceOrigin: normalizedOrigin,
    controlOrigin,
    controlToken,
    launcherPid,
    launcherBootId: launcherIdentity.bootId,
    launcherStartTime: launcherIdentity.startTime,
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
    const launcherDone =
      record.launcherPid === process.pid || classifyLauncherProcess(record) !== 'same_or_unverified_live';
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
  const timeoutMs = options.timeoutMs ?? 25_000;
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
        if (current.launcherPid !== process.pid && classifyLauncherProcess(current) !== 'same_or_unverified_live') {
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
        if (
          afterGrace.launcherPid === process.pid ||
          classifyLauncherProcess(afterGrace) !== 'same_or_unverified_live'
        ) {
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
