import { run, runGoTests, runNodeTests } from './commands.mjs';
import { offlineEnvironment } from './offline-environment.mjs';

const args = process.argv.slice(2);
const verbose = args.length === 1 && args[0] === '--verbose';

if (args.length && !verbose) {
  console.error('Usage: pnpm verify [--verbose]');
  process.exitCode = 2;
} else {
  const quiet = !verbose;
  const options = { quiet, env: offlineEnvironment() };
  const script = (...args) => run(process.execPath, args, options);
  const checks = [
    ['format:check', () => script('scripts/format.mjs', '--check')],
    ['docs:check', () => script('scripts/check-docs.mjs')],
    ['build', () => script('scripts/tasks.mjs', 'build')],
    ['typecheck', () => script('node_modules/typescript/bin/tsc', '-p', 'tsconfig.json')],
    ['test:go', () => runGoTests(quiet)],
    ['test:node', () => runNodeTests([], quiet)],
  ];
  for (const [name, check] of checks) {
    console.log(`[verify] ${name}`);
    try {
      await check();
    } catch (error) {
      console.error(`FAIL ${name}
${error.message}`);
      process.exitCode = error.exitCode ?? 1;
      break;
    }
  }
  if (!process.exitCode) console.log('[verify] 全部检查通过。');
}
