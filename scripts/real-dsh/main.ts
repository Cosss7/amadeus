import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfiguration,
  parseArguments,
  preflight,
  scenarios,
  selectedScenarios,
  type RealDshScenarioSpec,
} from './config.ts';
import type { HarnessCounts, HarnessLifecycle } from './harness.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

export interface ScenarioRunResult extends Partial<HarnessCounts> {
  readonly scenario: string;
  readonly status: 'passed' | 'failed';
  readonly error?: string | undefined;
}

export interface RunnableHarness extends HarnessLifecycle {
  counts: () => Partial<HarnessCounts>;
}

export async function runSelectedScenarios<H extends RunnableHarness>({
  selected,
  createHarness,
  runScenario,
  withHarness,
  onResult,
}: {
  readonly selected: readonly Pick<RealDshScenarioSpec, 'name'>[];
  readonly createHarness: (scenario: Pick<RealDshScenarioSpec, 'name'>) => H;
  readonly runScenario: Record<string, (harness: H) => Promise<void>>;
  readonly withHarness: <R>(harness: H, work: (harness: H) => Promise<R>) => Promise<R>;
  readonly onResult?: (result: ScenarioRunResult, harness: H) => void | Promise<void>;
}): Promise<ScenarioRunResult[]> {
  const results: ScenarioRunResult[] = [];
  for (const scenario of selected) {
    const harness = createHarness(scenario);
    let result: ScenarioRunResult;
    try {
      const runner = runScenario[scenario.name];
      if (!runner) throw new Error(`Missing scenario runner for ${scenario.name}`);
      await withHarness(harness, () => runner(harness));
      result = { scenario: scenario.name, status: 'passed', ...harness.counts() };
    } catch (error) {
      result = {
        scenario: scenario.name,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        ...harness.counts(),
      };
    }
    results.push(result);
    await onResult?.(result, harness);
    if (result.status !== 'passed') break;
  }
  return results;
}

export async function main(argv: readonly string[], output: (line: string) => void = console.log): Promise<number> {
  let started = false;
  try {
    const options = parseArguments(argv);
    if (options.mode === 'help') {
      output(
        'Usage: pnpm test:real:dsh --config FILE [--scenario collaboration|posting|stop-resume|all] [--check]\n       pnpm test:real:dsh --list',
      );
      return 0;
    }
    if (options.mode === 'list') {
      output(
        JSON.stringify({ scenarios, unit: 'Amadeus driver inputs; tool loops can make additional model API requests' }),
      );
      return 0;
    }
    const config = loadConfiguration(options.config!);
    const selected = selectedScenarios(options.scenario);
    const expectedDriverInputs = selected.reduce((total, item) => total + item.expectedDriverInputs, 0);
    if (options.mode === 'run') {
      const build = spawnSync(process.execPath, ['scripts/build-web.ts'], {
        cwd: root,
        stdio: ['ignore', process.stderr, 'inherit'],
        windowsHide: true,
      });
      if (build.error) throw build.error;
      if (build.status !== 0) throw new Error(`Web build failed (${build.signal ?? build.status})`);
    }
    const ready = preflight(config, root);
    if (options.mode === 'check' || ready.status !== 'ready') {
      output(
        JSON.stringify({ ...ready, driverStarted: false, expectedDriverInputs, credentialOrModelAccessChecked: false }),
      );
      return ready.status === 'ready' ? 0 : 2;
    }
    const { Harness, withHarness } = await import('./harness.ts');
    const { runScenario } = await import('./scenarios.ts');
    mkdirSync(path.join(root, '.build'), { recursive: true });
    const directory = mkdtempSync(path.join(root, '.build', 'real-dsh-'));
    const controller = new AbortController();
    const interrupted = () => controller.abort(new Error('Manual real dsh acceptance interrupted'));
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);
    const results: ScenarioRunResult[] = [];
    started = true;
    output(
      JSON.stringify({
        status: 'starting',
        directory,
        expectedDriverInputs,
        scenarios: selected.map((item) => item.name),
        automaticScenarioRetries: 0,
      }),
    );
    try {
      await runSelectedScenarios({
        selected,
        createHarness: (scenario) => {
          const fullSpec = selected.find((item) => item.name === scenario.name)!;
          return new Harness(
            root,
            path.join(directory, scenario.name),
            config,
            fullSpec,
            ready.git!,
            controller.signal,
          );
        },
        runScenario,
        withHarness,
        onResult: (result, harness) => {
          results.push(result);
          harness.write('result.json', result);
          output(JSON.stringify({ ...result, directory: harness.directory }));
        },
      });
    } finally {
      process.removeListener('SIGINT', interrupted);
      process.removeListener('SIGTERM', interrupted);
      writeFileSync(
        path.join(directory, 'result.json'),
        JSON.stringify(
          {
            expectedDriverInputs,
            results,
            status:
              results.length === selected.length && results.every((result) => result.status === 'passed')
                ? 'passed'
                : 'failed',
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      );
    }
    return results.length === selected.length && results.every((result) => result.status === 'passed') ? 0 : 1;
  } catch (error) {
    output(
      JSON.stringify({
        status: started ? 'failed' : 'not-started',
        ...(started ? {} : { driverStarted: false }),
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
