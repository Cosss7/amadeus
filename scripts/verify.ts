import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { offlineEnvironment } from './offline-environment.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

class StepError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

function runStep(
  command: string,
  args: readonly string[],
  options: { readonly quiet: boolean; readonly env: NodeJS.ProcessEnv },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: options.env,
      stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
    });
    const output: string[] = [];
    if (options.quiet) {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => output.push(chunk));
      child.stderr?.on('data', (chunk: string) => output.push(chunk));
    }
    child.on('error', (error) => {
      reject(new StepError(error.message, 1));
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const exitCode = code ?? 1;
      const summary = signal ? `exited with signal ${signal}` : `exited with code ${exitCode}`;
      const detail = output.join('').trim();
      reject(new StepError(detail ? `${detail}\n${summary}` : summary, exitCode));
    });
  });
}

const args = process.argv.slice(2);
const verbose = args.length === 1 && args[0] === '--verbose';

if (args.length > 0 && !verbose) {
  console.error('Usage: pnpm verify [--verbose]');
  process.exitCode = 2;
} else {
  const quiet = !verbose;
  const env = offlineEnvironment();
  const node = (...nodeArgs: string[]) => runStep(process.execPath, nodeArgs, { quiet, env });

  const checks: readonly (readonly [string, () => Promise<void>])[] = [
    ['format:check', () => node('scripts/format.ts', '--check')],
    ['docs:check', () => node('scripts/check-docs.ts')],
    ['typecheck', () => node('node_modules/typescript/bin/tsc', '-p', 'tsconfig.json')],
    ['build:web', () => node('scripts/build-web.ts')],
    ['test', () => node('node_modules/vitest/vitest.mjs', 'run')],
  ];

  for (const [name, check] of checks) {
    console.log(`[verify] ${name}`);
    try {
      await check();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`FAIL ${name}\n${message}`);
      process.exitCode = error instanceof StepError ? error.exitCode : 1;
      break;
    }
  }

  if (!process.exitCode) {
    console.log('[verify] 全部检查通过。');
  }
}
