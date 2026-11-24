import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfiguration, parseArguments, preflight, scenarios, selectedScenarios } from './config.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

export async function runSelectedScenarios({ selected, createHarness, runScenario, withHarness, onResult }) {
  const results = [];
  for (const scenario of selected) {
    const harness = createHarness(scenario);
    let result;
    try {
      await withHarness(harness, () => runScenario[scenario.name](harness));
      result = { scenario: scenario.name, status: 'passed', ...harness.counts() };
    } catch (error) {
      result = { scenario: scenario.name, status: 'failed', error: error.message, ...harness.counts() };
    }
    results.push(result);
    await onResult?.(result, harness);
    if (result.status !== 'passed') break;
  }
  return results;
}

export async function main(argv, output = console.log) {
  let options;
  let started = false;
  try {
    options = parseArguments(argv);
    if (options.mode === 'help') {
      output(
        'Usage: pnpm test:real:dsh --config FILE [--scenario collaboration|posting|stop-resume|all] [--check]\n       pnpm test:real:dsh --list',
      );
      return 0;
    }
    if (options.mode === 'list') {
      output(
        JSON.stringify({ scenarios, unit: 'Amadeus engine inputs; tool loops can make additional model API requests' }),
      );
      return 0;
    }
    const config = loadConfiguration(options.config);
    const selected = selectedScenarios(options.scenario);
    const expectedEngineInputs = selected.reduce((total, item) => total + item.expectedEngineInputs, 0);
    if (options.mode === 'run') {
      const build = spawnSync(process.execPath, ['scripts/tasks.mjs', 'build'], {
        cwd: root,
        stdio: ['ignore', process.stderr, 'inherit'],
        windowsHide: true,
      });
      if (build.error) throw build.error;
      if (build.status !== 0) throw new Error(`Build failed (${build.signal ?? build.status})`);
    }
    const ready = preflight(config, root);
    if (options.mode === 'check' || ready.status !== 'ready') {
      output(
        JSON.stringify({ ...ready, engineStarted: false, expectedEngineInputs, credentialOrModelAccessChecked: false }),
      );
      return ready.status === 'ready' ? 0 : 2;
    }
    const { Harness, withHarness } = await import('./harness.mjs');
    const { runScenario } = await import('./scenarios.mjs');
    mkdirSync(path.join(root, '.build'), { recursive: true });
    const directory = mkdtempSync(path.join(root, '.build', 'real-dsh-'));
    const controller = new AbortController();
    const interrupted = () => controller.abort(new Error('Manual real dsh acceptance interrupted'));
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);
    const results = [];
    started = true;
    output(
      JSON.stringify({
        status: 'starting',
        directory,
        expectedEngineInputs,
        scenarios: selected.map((item) => item.name),
        automaticScenarioRetries: 0,
      }),
    );
    try {
      await runSelectedScenarios({
        selected,
        createHarness: (scenario) =>
          new Harness(root, path.join(directory, scenario.name), config, scenario, ready.git, controller.signal),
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
            expectedEngineInputs,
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
        ...(started ? {} : { engineStarted: false }),
        error: error.message,
      }),
    );
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
