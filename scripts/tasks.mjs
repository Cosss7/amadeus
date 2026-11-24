import { spawn } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatGoFailures } from './go-test-failures.mjs';
import { offlineEnvironment } from './offline-environment.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const goModules = ['packages/protocol', 'packages/startup', 'services/amadeusd'];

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

async function removeOutput(name) {
  const target = path.resolve(root, name);
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Output must be inside the repository: ${target}`);
  }
  console.log(`[amadeus] Remove ${target}`);
  await rm(target, { recursive: true, force: true });
}

async function buildWeb() {
  await run(process.execPath, ['apps/web/build.mjs']);
  await removeOutput('services/amadeusd/cmd/control-plane/web');
  await cp(path.join(root, 'apps/web/dist'), path.join(root, 'services/amadeusd/cmd/control-plane/web'), {
    recursive: true,
  });
}

async function build() {
  await buildWeb();
  await mkdir(path.join(root, '.build'), { recursive: true });
  const extension = (await run('go', ['env', 'GOEXE'], { capture: true })).trim();
  for (const [name, target] of [
    ['control-plane', './cmd/control-plane'],
    ['amadeusd', '.'],
  ]) {
    await run('go', ['-C', 'services/amadeusd', 'build', '-o', path.join(root, '.build', name + extension), target]);
  }
}

async function testGo(quiet = false) {
  for (const module of goModules) {
    try {
      await run('go', ['-C', module, 'test', ...(quiet ? ['-json'] : []), './...'], {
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
}

async function testNode(_quiet, args = []) {
  await run(process.execPath, ['--test', ...args], { env: offlineEnvironment() });
}

async function clean() {
  for (const name of ['.build', 'services/amadeusd/cmd/control-plane/web', 'apps/web/dist']) await removeOutput(name);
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
