import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { freePort } from '../loopback-port.ts';
import { offlineEnvironment } from '../offline-environment.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chromeExecutable() {
  const configured = process.env.AMADEUS_CHROME_BIN;
  if (configured && (!path.isAbsolute(configured) || !existsSync(configured) || !statSync(configured).isFile()))
    throw new Error('AMADEUS_CHROME_BIN must be an absolute path to an existing Chrome executable.');
  if (configured) return configured;
  const candidates =
    process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map((directory) => path.join(directory, 'Google/Chrome/Application/chrome.exe'))
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : (process.env.PATH || '')
            .split(path.delimiter)
            .flatMap((directory) =>
              ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].map((name) =>
                path.join(directory, name),
              ),
            );
  const executable = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!executable) throw new Error('Chrome was not found. Set AMADEUS_CHROME_BIN to its absolute executable path.');
  return executable;
}

export async function runBrowserRegression(check) {
  const chromePath = chromeExecutable();
  const extension = process.platform === 'win32' ? '.exe' : '';
  const source = path.join(root, '.build', 'amadeusd' + extension);
  if (!existsSync(source)) throw new Error(`Missing ${source}. Run pnpm build before pnpm test:browser.`);
  const { initializeRepository } = await import(pathToFileURL(path.join(root, 'tests/integration/git.ts')));
  const cli = path.join(root, 'apps/cli/src/main.ts');
  const directory = mkdtempSync(path.join(root, '.build', 'browser-regression-'));
  const repository = path.join(directory, 'local project');
  initializeRepository(repository);
  const database = path.join(directory, 'projects.db');
  const dshEntry = path.join(directory, 'offline dsh.mjs');
  const reviewProfile = path.join(directory, 'dsh-home', 'profiles', 'review-sdk');
  mkdirSync(reviewProfile, { recursive: true });
  writeFileSync(
    path.join(reviewProfile, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-app'] } } }),
  );
  const config = path.join(directory, 'config.yaml');
  const configContents = `execution:
  maxConcurrent: 1
engines:
  dsh:
    home: dsh-home
`;
  writeFileSync(config, configContents);
  const address = '127.0.0.1:' + (await freePort());
  const base = 'http://' + address;
  const children = [];
  const results = [];
  const exceptions = [];
  const screenshots = [];
  const pending = new Map();
  let socket;
  let cdp;
  let command;
  let evaluate;
  let app;
  let chrome;
  let failure;
  let appStarts = 0;

  const launch = (label, executable, args, env = offlineEnvironment()) => {
    const child = spawn(executable, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const owned = { label, executable, child, log: '', failure: undefined, expectedExit: false };
    child.once('error', (error) => {
      owned.failure = new Error(`Cannot start ${executable}: ${error.message}`);
    });
    for (const stream of [child.stdout, child.stderr])
      stream?.on('data', (data) => {
        owned.log = (owned.log + data.toString()).slice(-256_000);
      });
    owned.closed = new Promise((resolve) => child.once('close', resolve));
    children.push(owned);
    return owned;
  };
  const hasExited = (owned) => owned.child.exitCode !== null || owned.child.signalCode !== null || owned.failure;
  const waitForExit = async (owned, timeout = 10_000) => {
    if (hasExited(owned)) return;
    let timer;
    try {
      await Promise.race([
        owned.closed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${owned.label} did not exit: ${owned.log}`)), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const wait = async (probe, label, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (const owned of children) {
        if (owned.failure) throw owned.failure;
        if (hasExited(owned) && !owned.expectedExit)
          throw new Error(`${owned.label} exited before ${label}: ${owned.log}`);
      }
      const value = await probe();
      if (value) return value;
      await delay(60);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  };
  const request = async (endpoint, body) => {
    const response = await fetch(base + endpoint, {
      signal: AbortSignal.timeout(3000),
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    assert.ok(response.ok, `${endpoint}: HTTP ${response.status} ${await response.clone().text()}`);
    return response.json();
  };
  const screenshot = async (name) => {
    const { data } = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const filename = path.join(directory, name + '.png');
    writeFileSync(filename, Buffer.from(data, 'base64'));
    screenshots.push(filename);
  };
  const startApp = async () => {
    assert.ok(!app || hasExited(app), 'The previous local instance must stop first.');
    app = launch(
      'amadeus-up-' + ++appStarts,
      process.execPath,
      [cli, 'up', '--addr', address, '--config', config, '--db', database, '--work-dir', directory],
      { ...offlineEnvironment(), AMADEUS_DSH_BIN: dshEntry },
    );
    await wait(async () => {
      try {
        const response = await fetch(base + '/health', { signal: AbortSignal.timeout(700) });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    }, 'local Amadeus health');
    const state = await request('/api/state');
    assert.equal(state.engines.find((engine) => engine.id === 'dsh')?.available, existsSync(dshEntry));
  };
  const stopApp = async () => {
    if (!app || hasExited(app)) return;
    app.expectedExit = true;
    const down = launch('amadeus-down-' + appStarts, process.execPath, [cli, 'down', '--addr', address]);
    down.expectedExit = true;
    await waitForExit(down, 30_000);
    assert.equal(down.child.exitCode, 0, down.log);
    await waitForExit(app);
    assert.equal(app.child.exitCode, 0, app.log);
    assert.equal(readFileSync(config, 'utf8'), configContents);
  };
  const restart = async () => {
    await stopApp();
    await startApp();
  };
  const record = (name, evidence = {}) => {
    results.push({ name, ...evidence });
    console.log('PASS browser: ' + name);
  };

  try {
    await startApp();
    const profile = path.join(directory, 'chrome-profile');
    mkdirSync(profile);
    chrome = launch('Chrome', chromePath, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      '--user-data-dir=' + profile,
      'about:blank',
    ]);
    const endpoint = await wait(async () => {
      try {
        const [port, pathname] = readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
        return port && pathname ? `ws://127.0.0.1:${port}${pathname}` : undefined;
      } catch {
        return undefined;
      }
    }, 'Chrome DevTools endpoint');
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools connection timed out.')), 8000);
      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('Cannot connect to Chrome DevTools.'));
        },
        { once: true },
      );
    });
    let next = 0;
    const rejectPending = (error) => {
      for (const item of pending.values()) item.reject(error);
      pending.clear();
    };
    socket.addEventListener('close', () => rejectPending(new Error('Chrome DevTools disconnected.')));
    socket.addEventListener('error', () => rejectPending(new Error('Chrome DevTools transport failed.')));
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const item = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) item?.reject(new Error(JSON.stringify(message.error)));
        else item?.resolve(message.result);
      } else if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params);
    });
    cdp = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('DevTools timed out: ' + method));
        }, 8000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const createPage = async () => {
      const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
      const call = (method, params) => cdp(method, params, sessionId);
      await call('Runtime.enable');
      await call('Page.enable');
      const read = async (expression) => {
        const result = await call('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        });
        if (result.exceptionDetails)
          throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      };
      const fill = async (selector, value) => {
        await read(
          `document.querySelector(${JSON.stringify(selector)}).focus(); document.querySelector(${JSON.stringify(selector)}).select()`,
        );
        await call('Input.insertText', { text: value });
      };
      const select = (selector, value) =>
        read(
          `(() => {const element = document.querySelector(${JSON.stringify(selector)}); element.value = ${JSON.stringify(value)}; element.dispatchEvent(new Event('change', { bubbles: true }));})()`,
        );
      return { command: call, evaluate: read, fill, select };
    };
    const primary = await createPage();
    ({ command, evaluate } = primary);
    await command('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      mobile: true,
      deviceScaleFactor: 1,
    });
    await command('Page.navigate', { url: base + '/#projects' });
    await wait(
      () => evaluate(`document.querySelector('.configuration-required a')?.textContent === '配置 Christina'`),
      'projects require a Christina configuration',
    );
    assert.equal(await evaluate(`Boolean(document.querySelector('#project-name'))`), false);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('nav a'), (link) => link.hash)`), [
      '#threads',
      '#projects',
      '#agents',
    ]);
    assert.equal(await evaluate(`Boolean(document.querySelector('input[type="password"]'))`), false);
    await evaluate(`location.hash = 'threads/new'`);
    await wait(
      () => evaluate(`document.querySelector('h1')?.textContent === '新建 Thread'`),
      'the unconfigured instance can navigate to the new Thread page',
    );
    assert.equal(await evaluate(`Boolean(document.querySelector('#thread-title'))`), false);

    await evaluate(`document.querySelector('.configuration-required a').click()`);
    await wait(() => evaluate(`Boolean(document.querySelector('#agent-name'))`), 'local Agent form');
    assert.deepEqual(await request('/api/agents'), []);
    const engineOptions = (selector) =>
      evaluate(`[...document.querySelector(${JSON.stringify(selector)}).options].map(option => option.value).sort()`);
    assert.deepEqual(await engineOptions('#router-agent-engine'), ['fake']);
    assert.deepEqual(await engineOptions('#agent-engine'), ['fake']);
    record('only-discovered-engines-are-selectable');

    writeFileSync(
      dshEntry,
      `import { renameSync, writeFileSync } from 'node:fs';
const file = process.env.AMADEUS_DSH_CATALOG_FILE;
if (!file) throw new Error('dsh must never execute model work in the offline browser regression');
const profile = process.argv[process.argv.indexOf('--profile') + 1];
const entries = {
  sdk: { 'deepseek-flash': ['off', 'low', 'high', 'max'] },
  'review-sdk': { 'review-native-default': ['off', 'high'], 'deepseek-flash': ['low'], 'review-model': ['low'], 'plain-model': undefined },
  'amadeus-router': { 'router-model': ['high'] },
}[profile];
const models = Object.entries(entries).map(([id, reasoningEfforts]) => ({ id, reasoningEfforts }));
writeFileSync(file + '.tmp', JSON.stringify({ defaultModel: models[0].id, models }));
renameSync(file + '.tmp', file);
`,
    );
    await restart();
    await wait(
      () =>
        evaluate(
          `Boolean(document.querySelector('#router-agent-engine option[value="dsh"]') && document.querySelector('#agent-engine option[value="dsh"]'))`,
        ),
      'dsh appears in both Agent forms after restart',
    );
    assert.deepEqual(await engineOptions('#router-agent-engine'), ['dsh', 'fake']);
    assert.deepEqual(await engineOptions('#agent-engine'), ['dsh', 'fake']);
    await primary.select('#router-agent-engine', 'dsh');
    assert.equal(await evaluate(`Boolean(document.querySelector('#router-agent-profile'))`), false);
    assert.equal(await evaluate(`Boolean(document.querySelector('.router-agent-settings [name="name"]'))`), false);
    await primary.select('#router-agent-model', 'model:router-model');
    await primary.select('#router-agent-reasoning', 'high');
    const saveRouter = async () => {
      await evaluate(`document.querySelector('.router-agent-settings').requestSubmit()`);
      await wait(
        () => evaluate(`Boolean(document.querySelector('.router-agent-settings .notice'))`),
        'Christina configuration confirmed in the browser',
      );
      const { routerAgent } = await request('/api/state');
      return routerAgent;
    };
    const dshRouter = await saveRouter();
    assert.deepEqual(dshRouter.config, {
      engineId: 'dsh',
      model: 'router-model',
      options: { reasoningEffort: 'high' },
    });
    await primary.select('#router-agent-engine', 'fake');
    await primary.fill('#router-agent-model-name', 'test/router');
    const routerAgent = await saveRouter();
    assert.equal(routerAgent.id, dshRouter.id);
    assert.equal(routerAgent.name, 'Christina');
    assert.deepEqual(routerAgent.config, { engineId: 'fake', model: 'test/router' });
    assert.deepEqual(await request('/api/agents'), []);
    record('configure-christina-before-project-and-thread-writes', { routerAgentId: routerAgent.id });

    await primary.select('#agent-engine', 'fake');
    assert.equal(await evaluate(`Boolean(document.querySelector('#agent-profile'))`), false);
    await primary.select('#agent-engine', 'dsh');
    await wait(() => evaluate(`Boolean(document.querySelector('#agent-profile option[value="sdk"]'))`), 'dsh profiles');
    assert.deepEqual(await engineOptions('#agent-profile'), ['review-sdk', 'sdk']);
    assert.equal(await evaluate(`document.querySelector('#agent-profile').value`), 'sdk');
    const effortOptions = () =>
      evaluate(`[...document.querySelector('#agent-reasoning').options].map(option => option.value)`);
    assert.deepEqual(await effortOptions(), ['', 'off', 'low', 'high', 'max']);
    await primary.select('#agent-reasoning', 'max');
    await primary.select('#agent-profile', 'review-sdk');
    assert.equal(await evaluate(`document.querySelector('#agent-reasoning').value`), '');
    assert.equal(
      await evaluate(`document.querySelector('#agent-model option[value=""]').textContent`),
      '默认（review-native-default）',
    );
    assert.deepEqual(await effortOptions(), ['', 'off', 'high']);
    await primary.select('#agent-model', 'model:plain-model');
    assert.equal(await evaluate(`Boolean(document.querySelector('#agent-reasoning'))`), false);
    await primary.select('#agent-model', 'model:deepseek-flash');
    await primary.select('#agent-reasoning', 'low');
    await primary.select('#agent-model', 'model:review-model');
    assert.equal(await evaluate(`document.querySelector('#agent-reasoning').value`), '');
    assert.deepEqual(await effortOptions(), ['', 'low']);
    await primary.select('#agent-reasoning', 'low');
    assert.equal(await evaluate(`Boolean(document.querySelector('[name="maxTokens"]'))`), false);
    await primary.fill('#agent-name', 'sdk-agent');
    await evaluate(`document.querySelector('#agent-name').form.requestSubmit()`);
    await wait(
      () =>
        evaluate(
          `[...document.querySelectorAll('.agents-table tbody tr')].some(row => row.cells[0].textContent === 'sdk-agent' && row.cells[2].textContent.includes('review-model') && row.cells[2].textContent.includes('reasoningEffort: low'))`,
        ),
      'dsh registration displays the selected model and reasoning effort',
    );
    const dshAgent = (await request('/api/agents')).find((agent) => agent.name === 'sdk-agent');
    assert.equal(dshAgent?.model, 'review-model');
    assert.deepEqual(dshAgent.options, { profile: 'review-sdk', reasoningEffort: 'low' });
    await primary.select('#agent-engine', 'fake');
    assert.equal(await evaluate(`Boolean(document.querySelector('#agent-profile'))`), false);
    record('dsh-model-registration');

    unlinkSync(dshEntry);
    await restart();
    const { engines } = await request('/api/state');
    const reason = engines.find((engine) => engine.id === 'dsh')?.reason;
    assert.match(reason ?? '', /dsh entry script/);
    await wait(
      () =>
        evaluate(
          `[...document.querySelectorAll('.agents-table tbody tr')].some(row => row.cells[0].textContent === 'sdk-agent' && row.querySelector('.status')?.textContent === ${JSON.stringify(reason)})`,
        ),
      'the saved dsh Agent displays the missing entry script diagnostic',
    );
    assert.deepEqual(await engineOptions('#router-agent-engine'), ['fake']);
    assert.deepEqual(await engineOptions('#agent-engine'), ['fake']);
    record('registered-agent-displays-unavailable-engine');

    await primary.fill('#agent-name', 'helper');
    await evaluate(`document.querySelector('#agent-name').form.requestSubmit()`);
    const helper = await wait(async () => {
      const agents = await request('/api/agents');
      return agents.find((agent) => agent.name === 'helper');
    }, 'fake Agent registered');
    assert.equal(helper.engineId, 'fake');
    assert.equal(helper.options?.profile, undefined);
    await evaluate(`location.hash = 'projects'`);
    await wait(() => evaluate(`Boolean(document.querySelector('#project-name'))`), 'local project form');
    const name = 'Browser regression';
    await primary.fill('#project-name', name);
    await primary.fill('#project-path', repository);
    await evaluate(`document.querySelector('#project-name').form.requestSubmit()`);
    const project = await wait(async () => {
      const projects = await request('/api/projects');
      return projects.find((entry) => entry.name === name);
    }, 'project created directly from the local directory');
    const directoryPath = '/api/projects/' + project.id + '/directory';
    const location = await wait(async () => {
      const location = await request(directoryPath);
      return location?.state === 'ready' ? location : undefined;
    }, 'project directory ready');
    assert.equal(location.path, repository);
    const projectRow = 'tr:has(.project-locations-toggle)';
    await wait(
      () => evaluate(`document.querySelector(${JSON.stringify(projectRow)})?.textContent.includes('目录已就绪')`),
      'project directory status is visible before opening settings',
    );
    assert.equal(await evaluate(`document.querySelector('${projectRow} code').textContent`), location.resolvedPath);
    await evaluate(`document.querySelector('.project-locations-toggle').click()`);
    assert.equal(await evaluate(`document.querySelector('#location-path').value`), repository);

    const agents = { helper };
    for (const [name, model] of [
      ['failer', 'test/fail-once'],
      ['waiting', 'test/wait'],
    ]) {
      agents[name] = await request('/api/agents', { name, engineId: 'fake', model });
    }
    record('local-project-and-agent-without-sign-in');
    const browser = {
      root,
      directory,
      database,
      base,
      repository,
      project,
      routerAgent,
      agents,
      request,
      command,
      evaluate,
      fill: primary.fill,
      wait,
      screenshot,
      delay,
      route: (hash) => evaluate(`location.hash=${JSON.stringify(hash)}`),
      select: primary.select,
      click: (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`),
      value: (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).value`),
      submit: (selector = 'main form') =>
        evaluate(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`),
      heading: () => evaluate(`document.querySelector('main h1')?.textContent`),
      record,
      runs: (threadId) => {
        const store = new DatabaseSync(database, { readOnly: true });
        try {
          return store
            .prepare('select body from execution_run where thread_id=? order by rowid')
            .all(threadId)
            .map((row) => JSON.parse(String(row.body)));
        } finally {
          store.close();
        }
      },
      layout: async (name) => {
        for (const width of [375, 320]) {
          await command('Emulation.setDeviceMetricsOverride', {
            width,
            height: 812,
            mobile: true,
            deviceScaleFactor: 1,
          });
          await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
          const metrics = await evaluate(
            `({
              width: innerWidth,
              document: document.documentElement.scrollWidth,
              body: document.body.scrollWidth,
              navigation: [...document.querySelectorAll('.app-header nav a')].map(link => {
                const range = document.createRange();
                range.selectNodeContents(link);
                return {
                  label: link.textContent.trim(),
                  lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size,
                };
              }),
            })`,
          );
          assert.ok(
            metrics.document <= metrics.width && metrics.body <= metrics.width,
            JSON.stringify({ name, ...metrics }),
          );
          assert.ok(
            metrics.navigation.length > 0 && metrics.navigation.every((link) => link.lines === 1),
            JSON.stringify({ name, width, navigation: metrics.navigation }),
          );
          await screenshot(name + '-' + width);
        }
      },
      restart,
    };
    await check(browser);
    assert.deepEqual(exceptions, [], 'Unexpected browser runtime exceptions');
  } catch (error) {
    failure = error;
    if (evaluate) {
      try {
        writeFileSync(
          path.join(directory, 'failure-dom.json'),
          JSON.stringify(
            await evaluate(
              `({ url: location.href, text: document.body.innerText, draft: document.querySelector('#post-body')?.value })`,
            ),
            null,
            2,
          ),
        );
      } catch {
        /* Chrome may already have exited. */
      }
      try {
        await screenshot('failure');
      } catch {
        /* Preserve the DOM and process logs if Chrome no longer responds. */
      }
    }
  } finally {
    try {
      if (cdp && chrome && !hasExited(chrome)) await cdp('Browser.close');
    } catch {
      /* Process cleanup below also covers a broken DevTools connection. */
    }
    socket?.close();
    if (chrome && !hasExited(chrome)) {
      try {
        await waitForExit(chrome, 5000);
      } catch {
        chrome.child.kill();
      }
    }
    try {
      await stopApp();
    } catch (error) {
      failure ||= error;
      if (app && !hasExited(app)) app.child.kill();
    }
    for (const owned of children) {
      try {
        await waitForExit(owned);
      } catch (error) {
        failure ||= error;
      }
      writeFileSync(path.join(directory, owned.label.replace(/[^a-z0-9]/gi, '-') + '.log'), owned.log);
    }
    const processesStopped = children.every(hasExited);
    if (!processesStopped) failure ||= new Error('Browser regression did not stop every owned process.');
    const result = {
      status: failure ? 'failed' : 'passed',
      results,
      screenshots,
      exceptions,
      processesStopped,
      error: failure?.stack,
    };
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify(result, null, 2));
    console.log('Browser regression artifacts: ' + directory);
  }
  if (failure) throw failure;
}
