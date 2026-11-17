import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { offlineEnvironment } from './offline-environment.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const verbose = args.length === 1 && args[0] === '--verbose';

function check(name, args) {
  console.log(`[verify] ${name}`);
  return new Promise((resolve) => {
    const output = [];
    let launchError;
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: verbose ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: offlineEnvironment(),
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding('utf8').on('data', (chunk) => output.push(chunk));
    }
    child.once('error', (error) => {
      launchError = error;
    });
    child.once('close', (code, signal) => {
      if (code === 0 && !launchError) return resolve(0);
      console.error(`FAIL ${name}`);
      const log = output.join('');
      if (log) process.stderr.write(log.endsWith('\n') ? log : log + '\n');
      if (launchError) console.error(launchError.message);
      if (signal) console.error(`Stopped by ${signal}`);
      if (!verbose && !log && !launchError && !signal) console.error(`Exited with ${code}`);
      resolve(code ?? 1);
    });
  });
}

if (args.length && !verbose) {
  console.error('Usage: pnpm verify [--verbose]');
  process.exitCode = 2;
} else {
  const checks = [
    ['format:check', ['scripts/format.mjs', '--check']],
    ['docs:check', ['scripts/check-docs.mjs']],
    ['build', ['scripts/tasks.mjs', 'build']],
    ['typecheck', ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json']],
    ['test:go', ['scripts/tasks.mjs', 'test:go', ...(verbose ? [] : ['--quiet'])]],
    ['test:node', ['--test', ...(verbose ? [] : ['--test-reporter=./scripts/failure-reporter.mjs'])]],
  ];
  for (const [name, command] of checks) {
    const code = await check(name, command);
    if (code !== 0) {
      process.exitCode = code;
      break;
    }
  }
  if (!process.exitCode) console.log('[verify] 全部检查通过。');
}
