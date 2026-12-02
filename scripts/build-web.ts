import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function isInside(directory: string, target: string): boolean {
  const rel = path.relative(directory, target);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function outputPath(name: string): Promise<string> {
  const target = path.resolve(ROOT, name);
  if (!isInside(ROOT, target)) throw new Error(`Output must be inside the repository: ${target}`);

  const repository = await realpath(ROOT);
  // Check the nearest existing path so a missing output cannot escape
  // through a symlink or junction in one of its parents.
  for (let entry = target; ; entry = path.dirname(entry)) {
    try {
      const resolved = await realpath(entry);
      if (resolved !== repository && !isInside(repository, resolved)) {
        throw new Error(`Output must be inside the repository: ${resolved}`);
      }
      if (resolved === repository && path.relative(ROOT, entry)) {
        throw new Error(`Output resolves to the repository itself: ${target}`);
      }
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

async function removeOutput(name: string): Promise<void> {
  const target = await outputPath(name);
  await rm(target, { recursive: true, force: true });
}

function runCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        const reason = signal ? `signal ${signal}` : `exit code ${code ?? 1}`;
        reject(new Error(`${command} ${args.join(' ')} failed with ${reason}`));
      }
    });
  });
}

export async function buildWeb(): Promise<void> {
  const buildDirectory = await outputPath('.build');
  const output = await outputPath('.build/web');
  await mkdir(buildDirectory, { recursive: true });
  const staging = await mkdtemp(path.join(buildDirectory, 'web-staging-'));
  const candidate = path.join(staging, 'bundle');
  const previous = path.join(staging, 'previous');
  let keepBackup = false;
  try {
    let env: NodeJS.ProcessEnv = process.env;
    if (process.platform === 'win32') {
      const temporary = path.join(staging, 'tmp');
      await mkdir(temporary);
      env = { ...process.env, TMP: temporary, TEMP: temporary };
    }
    await runCommand(process.execPath, ['apps/web/build.mjs', candidate], env);

    let hadPrevious = true;
    try {
      await rename(output, previous);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      hadPrevious = false;
    }
    try {
      await rename(candidate, output);
    } catch (error) {
      if (hadPrevious) {
        try {
          await rename(previous, output);
        } catch (rollbackError) {
          keepBackup = true;
          const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new AggregateError(
            [error, rollbackError],
            `Could not restore the Web build. Its backup is at ${previous}: ${message}`,
          );
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) await removeOutput(staging);
  }
}

export async function cleanBuild(): Promise<void> {
  await removeOutput('.build');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 0) {
      await buildWeb();
    } else if (args.length === 1 && args[0] === '--clean') {
      await cleanBuild();
    } else {
      throw new Error('Usage: node scripts/build-web.ts [--clean]');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[amadeus] ${message}`);
    process.exitCode = 1;
  }
}
