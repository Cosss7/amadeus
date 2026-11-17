import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Publish bytes into the owner's runtime directory without copying source file labels. */
export function stageExecutable(repository: string, source: string, storage: string): string {
  const bytes = readFileSync(source);
  const repositoryKey = digest(realpathSync(repository).toLowerCase()).slice(0, 24);
  const contentKey = digest(bytes);
  const directory = path.join(storage, repositoryKey, contentKey);
  const destination = path.join(directory, path.basename(source));
  const validate = () => {
    const stat = lstatSync(destination);
    if (!stat.isFile() || stat.isSymbolicLink() || digest(readFileSync(destination)) !== contentKey)
      throw new Error(`Amadeus runtime executable differs from its content identity: ${destination}`);
  };
  mkdirSync(directory, { recursive: true });
  if (existsSync(destination)) {
    validate();
    return destination;
  }
  const temporary = path.join(directory, `.${path.basename(source)}.${randomUUID()}.tmp`);
  try {
    // A new file inherits the runtime directory's label; only bytes, not source
    // security metadata, are published into this runtime snapshot.
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o700, flush: true });
    try {
      renameSync(temporary, destination);
    } catch (error) {
      // Another CLI may have published this exact version while we wrote it.
      if (!existsSync(destination)) throw error;
    }
    validate();
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return destination;
}

function checkWindowsLauncher(): void {
  const executable = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'whoami.exe');
  let groups: string;
  try {
    groups = execFileSync(executable, ['/groups', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (cause) {
    throw new Error('Cannot determine the Windows integrity level of the Amadeus launcher.', { cause });
  }
  const identity = groups.match(/S-1-16-(\d+)/);
  if (!identity) throw new Error('The Windows integrity level of the Amadeus launcher is missing.');
  if (Number(identity[1]) < 8192)
    throw new Error(
      `Amadeus launcher has Windows Low integrity (${identity[0]}). Start amadeus up from a normal user terminal; the launcher cannot raise its own integrity level.`,
    );
}

export function runtimeExecutables(repository: string, sources: readonly string[]): string[] {
  if (process.platform !== 'win32') return [...sources];
  checkWindowsLauncher();
  const local = process.env.LOCALAPPDATA;
  if (!local || !path.isAbsolute(local))
    throw new Error('Windows LOCALAPPDATA must identify an absolute user directory.');
  const storage = path.join(local, 'Amadeus', 'runtime');
  try {
    return sources.map((source) => stageExecutable(repository, source, storage));
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error('Cannot prepare Amadeus executables in the local user runtime directory: ' + detail, { cause });
  }
}

export function checkRuntimeNode(binary: string): void {
  if (process.platform !== 'win32') return;
  try {
    execFileSync(binary, ['-check-environment'], {
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (cause) {
    const diagnostic = cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr).trim() : '';
    throw new Error(`Amadeus runtime execution identity check failed${diagnostic ? ': ' + diagnostic : '.'}`, {
      cause,
    });
  }
}
