import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatGoFailures } from './go-test-failures.mjs';
import { offlineEnvironment } from './offline-environment.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function run(command, args, { capture = false, quiet = false, env = process.env } = {}) {
  if (!quiet) console.log(`[amadeus] ${command} ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      windowsHide: true,
      env,
    });
    let output = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      reject(new Error(`Could not start ${command}: ${error.message}`, { cause: error }));
    });
    child.once('close', (code, signal) => {
      if (code === 0) resolve(output);
      else {
        const error = new Error(
          `${command} ${args.join(' ')} ${signal ? `stopped by ${signal}` : `exited with ${code}`}`,
        );
        error.exitCode = code ?? 1;
        error.stdout = output;
        error.stderr = stderr;
        reject(error);
      }
    });
  });
}

function isInside(directory, target) {
  const relative = path.relative(directory, target);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function outputPath(name) {
  const target = path.resolve(root, name);
  if (!isInside(root, target)) throw new Error(`Output must be inside the repository: ${target}`);

  const repository = await realpath(root);
  // Check the nearest existing path so a missing output cannot escape
  // through a symlink or junction in one of its parents.
  for (let entry = target; ; entry = path.dirname(entry)) {
    try {
      const resolved = await realpath(entry);
      if (resolved !== repository && !isInside(repository, resolved)) {
        throw new Error(`Output must be inside the repository: ${resolved}`);
      }
      if (resolved === repository && path.relative(root, entry)) {
        throw new Error(`Output resolves to the repository itself: ${target}`);
      }
      return target;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function removeOutput(name) {
  const target = await outputPath(name);
  await rm(target, { recursive: true, force: true });
}

async function buildWeb() {
  const buildDirectory = await outputPath('.build');
  const output = await outputPath('services/amadeusd/web');
  await mkdir(buildDirectory, { recursive: true });
  const staging = await mkdtemp(path.join(buildDirectory, 'web-'));
  const candidate = path.join(staging, 'bundle');
  const previous = path.join(staging, 'previous');
  let keepBackup = false;
  try {
    let env = process.env;
    if (process.platform === 'win32') {
      // Native build tools can run at the workspace's integrity level.
      // Give them a temporary directory under the same workspace.
      const temporary = path.join(staging, 'tmp');
      await mkdir(temporary);
      env = { ...process.env, TMP: temporary, TEMP: temporary };
    }
    await run(process.execPath, ['apps/web/build.mjs', candidate], { env });

    let hadPrevious = true;
    try {
      await rename(output, previous);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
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
          throw new AggregateError(
            [error, rollbackError],
            `Could not restore the embedded Web build. Its backup is at ${previous}: ${rollbackError.message}`,
          );
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) await removeOutput(staging);
  }
}

async function build() {
  await buildWeb();
  await mkdir(path.join(root, '.build'), { recursive: true });
  const extension = (await run('go', ['env', 'GOEXE'], { capture: true })).trim();
  await run('go', ['build', '-o', path.join(root, '.build', 'amadeusd' + extension), './services/amadeusd']);
}

async function testGo(quiet = false) {
  try {
    await run('go', ['test', ...(quiet ? ['-json'] : []), './...'], {
      quiet,
      env: offlineEnvironment(),
    });
  } catch (error) {
    if (quiet) {
      const output = formatGoFailures(error.stdout ?? '') + (error.stderr ?? '');
      if (output) {
        process.stderr.write(output.endsWith('\n') ? output : output + '\n');
        error.reported = true;
      }
    }
    throw error;
  }
}

async function testNode(_quiet, args = []) {
  await run(process.execPath, ['--test', ...args], { env: offlineEnvironment() });
}

async function clean() {
  for (const name of ['.build', 'services/amadeusd/web']) await removeOutput(name);
}

const tasks = new Map([
  ['build', build],
  ['build:web', buildWeb],
  ['test:go', testGo],
  ['test:node', testNode],
  ['clean', clean],
]);

try {
  const task = tasks.get(process.argv[2]);
  const quiet = process.argv[2] === 'test:go' && process.argv.length === 4 && process.argv[3] === '--quiet';
  const nodeTest = process.argv[2] === 'test:node';
  if (!task || (!nodeTest && process.argv.length !== 3 && !quiet)) {
    throw new Error(`Usage: node scripts/tasks.mjs <${[...tasks.keys()].join('|')}> [--quiet for test:go]`);
  }
  await task(quiet, nodeTest ? process.argv.slice(3) : []);
} catch (error) {
  if (!error.reported) console.error(`[amadeus] ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
}
