import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatGoFailures } from './go-test-failures.mjs';
import { offlineEnvironment } from './offline-environment.mjs';

export const root = fileURLToPath(new URL('..', import.meta.url));

export function run(command, args, { capture = false, quiet = false, env = process.env, formatFailure } = {}) {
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
        const summary = `${command} ${args.join(' ')} ${signal ? `stopped by ${signal}` : `exited with ${code}`}`;
        const details = (formatFailure ? formatFailure(output) : output) + stderr;
        const lines = [details.trimEnd(), signal && summary].filter(Boolean);
        const error = new Error(lines.join('\n') || summary);
        error.exitCode = code ?? 1;
        reject(error);
      }
    });
  });
}

export function runGoTests(quiet = false) {
  return run('go', ['test', ...(quiet ? ['-json'] : []), './...'], {
    quiet,
    env: offlineEnvironment(),
    formatFailure: formatGoFailures,
  });
}

export function runNodeTests(args = [], quiet = false) {
  return run(
    process.execPath,
    ['--test', ...(quiet ? ['--test-reporter=./scripts/failure-reporter.mjs'] : []), ...args],
    { quiet, env: offlineEnvironment() },
  );
}
