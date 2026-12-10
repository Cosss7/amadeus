import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
  AgentView,
  ProjectDirectoryView,
  ProjectView,
  RouterAgentView,
  StateView,
} from '../../packages/contract/src/index.ts';
import { freePort } from '../loopback-port.ts';
import { offlineEnvironment } from '../offline-environment.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cliEntry = path.join(root, 'apps', 'cli', 'src', 'main.ts');
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const GIT_ENV_STRIP = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(offlineEnvironment())) {
    if (value === undefined || GIT_ENV_STRIP.has(key.toUpperCase())) {
      continue;
    }
    env[key] = value;
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

export function git(repository: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.longpaths=true', '-C', repository, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: sanitizedGitEnv(),
  }).trim();
}

export function initializeRepository(repository: string): void {
  mkdirSync(repository, { recursive: true });
  git(repository, 'init', '-q', '--template=');
  const hooks = path.join(repository, '.git', 'disabled-hooks');
  mkdirSync(hooks, { recursive: true });
  git(repository, 'config', 'core.hooksPath', hooks);
  git(repository, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repository, '.gitignore'), '.amadeus/\n');
  writeFileSync(path.join(repository, 'README.md'), '# Browser regression repository\n');
  git(repository, 'add', '-f', '.gitignore', 'README.md');
  git(
    repository,
    '-c',
    'user.name=Amadeus Regression',
    '-c',
    'user.email=regression@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Initial browser regression commit',
  );
}

function chromeExecutable(): string {
  const configured = process.env['AMADEUS_CHROME_BIN'];
  if (configured && (!path.isAbsolute(configured) || !existsSync(configured) || !statSync(configured).isFile())) {
    throw new Error('AMADEUS_CHROME_BIN must be an absolute path to an existing Chrome executable.');
  }
  if (configured) return configured;
  const candidates =
    process.platform === 'win32'
      ? [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env['LOCALAPPDATA']]
          .filter((directory): directory is string => Boolean(directory))
          .map((directory) => path.join(directory, 'Google/Chrome/Application/chrome.exe'))
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : (process.env['PATH'] || '')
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

interface OwnedProcess {
  readonly label: string;
  readonly executable: string;
  readonly child: ChildProcess;
  log: string;
  failure: Error | undefined;
  expectedExit: boolean;
  closed: Promise<void>;
}

interface PendingCdp {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export interface PersistedRunRow {
  readonly id: string;
  readonly work_id: string;
  readonly thread_id: string;
  readonly session_id: string;
  readonly workspace_id: string | null;
  readonly status: string;
  readonly native_session_id: string | null;
  readonly terminal_output: string | null;
  readonly published_post_id: string | null;
  readonly released_at: string | null;
}

export type ReadRunsFn = (threadId: string) => ReadonlyArray<PersistedRunRow>;

export interface BrowserAgents {
  readonly helper: AgentView;
  readonly failer: AgentView;
  readonly waiting: AgentView;
  readonly [key: string]: AgentView;
}

export interface BrowserContext {
  readonly root: string;
  readonly directory: string;
  readonly database: string;
  readonly base: string;
  readonly repository: string;
  readonly project: ProjectView;
  readonly routerAgent: RouterAgentView;
  readonly agents: BrowserAgents;
  readonly request: <T = unknown>(endpoint: string, body?: unknown, method?: string) => Promise<T>;
  readonly command: <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>;
  readonly evaluate: <T = unknown>(expression: string) => Promise<T>;
  readonly fill: (selector: string, value: string) => Promise<void>;
  readonly select: (selector: string, value: string) => Promise<void>;
  readonly wait: <T>(
    probe: () => Promise<T | undefined | false> | T | undefined | false,
    label: string,
    timeout?: number,
  ) => Promise<T>;
  readonly screenshot: (name: string) => Promise<void>;
  readonly delay: (ms: number) => Promise<void>;
  readonly route: (hash: string) => Promise<void>;
  readonly click: (selector: string) => Promise<void>;
  readonly value: (selector: string) => Promise<string>;
  readonly submit: (selector?: string) => Promise<void>;
  readonly heading: () => Promise<string | undefined>;
  readonly record: (name: string, evidence?: Record<string, unknown>) => void;
  readonly afterStop: (check: (readRuns: ReadRunsFn) => void) => void;
  readonly layout: (name: string) => Promise<void>;
  readonly restart: () => Promise<void>;
}

export async function runBrowserRegression(check: (browser: BrowserContext) => Promise<void>): Promise<void> {
  const chromePath = chromeExecutable();
  const webIndex = path.join(root, '.build', 'web', 'index.html');
  if (!existsSync(webIndex)) {
    throw new Error(`Missing ${webIndex}. Run pnpm build before pnpm test:browser.`);
  }

  mkdirSync(path.join(root, '.build'), { recursive: true });
  const directory = mkdtempSync(path.join(root, '.build', 'browser-regression-'));
  const stateDir = path.join(directory, 'state');
  mkdirSync(stateDir, { recursive: true });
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
  const address = '127.0.0.1:' + String(await freePort());
  const configContents = `addr: ${address}
database: projects.db
execution:
  maxConcurrent: 1
  roots: ['.']
  workspaceRoot: workspaces
drivers:
  dsh:
    command: ${JSON.stringify([process.execPath, path.basename(dshEntry)])}
    home: dsh-home
`;
  writeFileSync(config, configContents);

  const base = 'http://' + address;
  const daemonEnv: NodeJS.ProcessEnv = {
    ...offlineEnvironment(),
    AMADEUS_ENABLE_FAKE_DRIVER: '1',
    AMADEUS_STATE_DIR: stateDir,
  };

  const children: OwnedProcess[] = [];
  const results: Array<Record<string, unknown>> = [];
  const exceptions: unknown[] = [];
  const screenshots: string[] = [];
  const afterStopChecks: Array<(readRuns: ReadRunsFn) => void> = [];
  const pending = new Map<number, PendingCdp>();

  let socket: WebSocket | undefined;
  let cdp: ((method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>) | undefined;
  let command:
    (<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>) | undefined;
  let evaluate: (<T = unknown>(expression: string) => Promise<T>) | undefined;
  let chrome: OwnedProcess | undefined;
  let failure: unknown;
  let appStarts = 0;
  let appRunning = false;

  const launch = (
    label: string,
    executable: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv = daemonEnv,
  ): OwnedProcess => {
    const child = spawn(executable, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const owned: OwnedProcess = {
      label,
      executable,
      child,
      log: '',
      failure: undefined,
      expectedExit: false,
      closed,
    };
    child.once('error', (error) => {
      owned.failure = new Error(`Cannot start ${executable}: ${error.message}`);
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (data: Buffer | string) => {
        owned.log = (owned.log + data.toString()).slice(-256_000);
      });
    }
    child.once('close', () => resolveClosed());
    children.push(owned);
    return owned;
  };

  const hasExited = (owned: OwnedProcess): boolean =>
    owned.child.exitCode !== null || owned.child.signalCode !== null || owned.failure !== undefined;

  const waitForExit = async (owned: OwnedProcess, timeout = 30_000): Promise<void> => {
    if (hasExited(owned)) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        owned.closed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${owned.label} did not exit: ${owned.log}`)), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const wait = async <T>(
    probe: () => Promise<T | undefined | false> | T | undefined | false,
    label: string,
    timeout = 20_000,
  ): Promise<T> => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (const owned of children) {
        if (owned.failure) throw owned.failure;
        if (hasExited(owned) && !owned.expectedExit) {
          throw new Error(`${owned.label} exited before ${label}: ${owned.log}`);
        }
      }
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      await delay(60);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  };

  const request = async <T = unknown>(endpoint: string, body?: unknown, method = 'POST'): Promise<T> => {
    const response = await fetch(base + endpoint, {
      signal: AbortSignal.timeout(5_000),
      ...(body === undefined
        ? {}
        : {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    assert.ok(response.ok, `${endpoint}: HTTP ${response.status} ${await response.clone().text()}`);
    return (await response.json()) as T;
  };

  const screenshot = async (name: string): Promise<void> => {
    assert.ok(command, 'DevTools command is unavailable');
    const { data } = await command<{ readonly data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    });
    const filename = path.join(directory, name + '.png');
    writeFileSync(filename, Buffer.from(data, 'base64'));
    screenshots.push(filename);
  };

  const startApp = async (): Promise<void> => {
    assert.ok(!appRunning, 'The previous local instance must stop first.');
    const up = launch('amadeus-up-' + String(++appStarts), process.execPath, [cliEntry, 'up', '--config', config]);
    up.expectedExit = true;
    appRunning = true;
    await waitForExit(up, 35_000);
    assert.equal(up.child.exitCode, 0, `amadeus up failed:\n${up.log}`);
    assert.ok(up.log.includes(`Amadeus is running at ${base}`), `Unexpected amadeus up output:\n${up.log}`);
    const state = await request<StateView>('/api/state');
    assert.equal(state.drivers.find((driver) => driver.id === 'dsh')?.available, existsSync(dshEntry));
  };

  const stopApp = async (): Promise<void> => {
    if (!appRunning) return;
    const down = launch('amadeus-down-' + String(appStarts), process.execPath, [cliEntry, 'down', '--addr', address]);
    down.expectedExit = true;
    await waitForExit(down, 30_000);
    assert.equal(down.child.exitCode, 0, `amadeus down failed:\n${down.log}`);
    appRunning = false;
    assert.equal(readFileSync(config, 'utf8'), configContents);
  };

  const restart = async (): Promise<void> => {
    await stopApp();
    await startApp();
  };

  const readRuns: ReadRunsFn = (threadId) => {
    const store = new DatabaseSync(database, { readOnly: true });
    try {
      return store
        .prepare(
          `SELECT id, work_id, thread_id, session_id, workspace_id, status, native_session_id,
                  terminal_output, published_post_id, released_at
             FROM runs
            WHERE thread_id = ?
            ORDER BY rowid`,
        )
        .all(threadId) as unknown as ReadonlyArray<PersistedRunRow>;
    } finally {
      store.close();
    }
  };

  const record = (name: string, evidence: Record<string, unknown> = {}): void => {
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
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools connection timed out.')), 8_000);
      socket!.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket!.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('Cannot connect to Chrome DevTools.'));
        },
        { once: true },
      );
    });

    let next = 0;
    const rejectPending = (error: Error): void => {
      for (const item of pending.values()) item.reject(error);
      pending.clear();
    };
    socket.addEventListener('close', () => rejectPending(new Error('Chrome DevTools disconnected.')));
    socket.addEventListener('error', () => rejectPending(new Error('Chrome DevTools transport failed.')));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        error?: unknown;
        result?: unknown;
        method?: string;
        params?: unknown;
      };
      if (message.id !== undefined) {
        const item = pending.get(message.id);
        pending.delete(message.id);
        if (message.error !== undefined) item?.reject(new Error(JSON.stringify(message.error)));
        else item?.resolve(message.result);
      } else if (message.method === 'Runtime.exceptionThrown') {
        exceptions.push(message.params);
      }
    });

    cdp = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('DevTools timed out: ' + method));
        }, 8_000);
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
        socket!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    const createPage = async () => {
      const { targetId } = (await cdp!('Target.createTarget', { url: 'about:blank' })) as { targetId: string };
      const { sessionId } = (await cdp!('Target.attachToTarget', { targetId, flatten: true })) as {
        sessionId: string;
      };
      const call = <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> =>
        cdp!(method, params, sessionId) as Promise<T>;
      await call('Runtime.enable');
      await call('Page.enable');
      const read = async <T = unknown>(expression: string): Promise<T> => {
        const result = await call<{
          readonly result: { readonly value: T };
          readonly exceptionDetails?: {
            readonly text?: string;
            readonly exception?: { readonly description?: string };
          };
        }>('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        });
        if (result.exceptionDetails) {
          throw new Error(
            result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Eval failed',
          );
        }
        return result.result.value;
      };
      const fill = async (selector: string, value: string): Promise<void> => {
        await read(
          `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.select(); })()`,
        );
        await call('Input.insertText', { text: value });
      };
      const select = async (selector: string, value: string): Promise<void> => {
        await read(
          `(() => { const element = document.querySelector(${JSON.stringify(selector)}); element.value = ${JSON.stringify(value)}; element.dispatchEvent(new Event('change', { bubbles: true })); })()`,
        );
      };
      return { command: call, evaluate: read, fill, select };
    };

    const primary = await createPage();
    const { command: pageCommand, evaluate: pageEvaluate } = primary;
    command = pageCommand;
    evaluate = pageEvaluate;

    await pageCommand('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      mobile: true,
      deviceScaleFactor: 1,
    });
    await pageCommand('Page.navigate', { url: base + '/#projects' });
    await wait(
      () =>
        pageEvaluate<boolean>(`document.querySelector('.configuration-required a')?.textContent === '配置 Christina'`),
      'projects require a Christina configuration',
    );
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('#project-name'))`), false);
    assert.deepEqual(
      await pageEvaluate<string[]>(`Array.from(document.querySelectorAll('nav a'), (link) => link.hash)`),
      ['#threads', '#projects', '#agents'],
    );
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('input[type="password"]'))`), false);

    await pageEvaluate(`location.hash = 'threads/new'`);
    await wait(
      () => pageEvaluate<boolean>(`document.querySelector('h1')?.textContent === '新建 Thread'`),
      'the unconfigured instance can navigate to the new Thread page',
    );
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('#thread-title'))`), false);

    await pageEvaluate(`document.querySelector('.configuration-required a').click()`);
    await wait(() => pageEvaluate<boolean>(`Boolean(document.querySelector('#agent-name'))`), 'local Agent form');
    assert.deepEqual(await request<AgentView[]>('/api/agents'), []);
    const driverOptions = (selector: string): Promise<string[]> =>
      pageEvaluate<string[]>(
        `[...document.querySelector(${JSON.stringify(selector)}).options].map(option => option.value).sort()`,
      );
    assert.deepEqual(await driverOptions('#router-agent-driver'), ['fake']);
    assert.deepEqual(await driverOptions('#agent-driver'), ['fake']);
    record('only-discovered-drivers-are-selectable');

    writeFileSync(
      dshEntry,
      `import { renameSync, writeFileSync } from 'node:fs';
const file = process.env.AMADEUS_DSH_CATALOG_FILE;
if (!file) throw new Error('dsh must never execute model work in the offline browser regression');
const profile = process.argv[process.argv.indexOf('--profile') + 1];
const entries = {
  sdk: { 'deepseek-flash': ['off', 'low', 'high', 'max'] },
  'review-sdk': { 'review-native-default': ['off', 'high'], 'deepseek-flash': ['low'], 'review-model': ['low'], 'plain-model': undefined },
}[profile];
const models = Object.entries(entries).map(([id, reasoningEfforts]) => ({ id, reasoningEfforts }));
writeFileSync(file + '.tmp', JSON.stringify({ defaultModel: models[0].id, models }));
renameSync(file + '.tmp', file);
`,
    );
    await restart();
    await wait(
      () =>
        pageEvaluate<boolean>(
          `Boolean(document.querySelector('#router-agent-driver option[value="dsh"]') && document.querySelector('#agent-driver option[value="dsh"]'))`,
        ),
      'dsh appears in both Agent forms after restart',
    );
    assert.deepEqual(await driverOptions('#router-agent-driver'), ['dsh', 'fake']);
    assert.deepEqual(await driverOptions('#agent-driver'), ['dsh', 'fake']);

    await primary.select('#router-agent-driver', 'dsh');
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('#router-agent-profile'))`), true);
    assert.equal(
      await pageEvaluate<boolean>(`Boolean(document.querySelector('.router-agent-settings [name="name"]'))`),
      false,
    );
    await primary.select('#router-agent-profile', 'review-sdk');
    await primary.select('#router-agent-model', 'model:review-native-default');
    await primary.select('#router-agent-reasoning', 'high');
    const saveRouter = async (): Promise<RouterAgentView> => {
      await pageEvaluate(`document.querySelector('.router-agent-settings').requestSubmit()`);
      await wait(
        () => pageEvaluate<boolean>(`Boolean(document.querySelector('.router-agent-settings .notice'))`),
        'Christina configuration confirmed in the browser',
      );
      const { routerAgent } = await request<StateView>('/api/state');
      return routerAgent;
    };
    const dshRouter = await saveRouter();
    assert.deepEqual(dshRouter.config, {
      driverId: 'dsh',
      model: 'review-native-default',
      options: { profile: 'review-sdk', reasoningEffort: 'high' },
    });

    await primary.select('#router-agent-driver', 'fake');
    if (await pageEvaluate<boolean>(`Boolean(document.querySelector('#router-agent-model'))`)) {
      await primary.select('#router-agent-model', 'custom');
    }
    await primary.fill('#router-agent-model-name', 'test/router');
    const routerAgent = await saveRouter();
    assert.equal(routerAgent.id, dshRouter.id);
    assert.equal(routerAgent.name, 'Christina');
    assert.deepEqual(routerAgent.config, { driverId: 'fake', model: 'test/router' });
    assert.deepEqual(await request<AgentView[]>('/api/agents'), []);
    record('configure-christina-before-project-and-thread-writes', { routerAgentId: routerAgent.id });

    await primary.select('#agent-driver', 'fake');
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('#agent-profile'))`), false);
    await primary.select('#agent-driver', 'dsh');
    await wait(
      () => pageEvaluate<boolean>(`Boolean(document.querySelector('#agent-profile option[value="sdk"]'))`),
      'dsh profiles',
    );
    assert.deepEqual(await driverOptions('#agent-profile'), ['review-sdk', 'sdk']);
    assert.equal(await pageEvaluate<string>(`document.querySelector('#agent-profile').value`), 'sdk');
    const effortOptions = (): Promise<string[]> =>
      pageEvaluate<string[]>(`[...document.querySelector('#agent-reasoning').options].map(option => option.value)`);
    assert.deepEqual(await effortOptions(), ['', 'off', 'low', 'high', 'max']);
    await primary.select('#agent-reasoning', 'max');
    await primary.select('#agent-profile', 'review-sdk');
    assert.equal(await pageEvaluate<string>(`document.querySelector('#agent-reasoning').value`), '');
    assert.equal(
      await pageEvaluate<string>(`document.querySelector('#agent-model option[value=""]').textContent`),
      '默认（review-native-default）',
    );
    assert.deepEqual(await effortOptions(), ['', 'off', 'high']);
    await primary.select('#agent-model', 'model:plain-model');
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('#agent-reasoning'))`), false);
    await primary.select('#agent-model', 'model:deepseek-flash');
    await primary.select('#agent-reasoning', 'low');
    await primary.select('#agent-model', 'model:review-model');
    assert.equal(await pageEvaluate<string>(`document.querySelector('#agent-reasoning').value`), '');
    assert.deepEqual(await effortOptions(), ['', 'low']);
    await primary.select('#agent-reasoning', 'low');
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('[name="maxTokens"]'))`), false);
    await primary.fill('#agent-name', 'sdk-agent');
    await pageEvaluate(`document.querySelector('#agent-name').form.requestSubmit()`);
    await wait(
      () =>
        pageEvaluate<boolean>(
          `[...document.querySelectorAll('.agents-table tbody tr')].some(row => row.cells[0].textContent === 'sdk-agent' && row.cells[2].textContent.includes('review-model') && row.cells[2].textContent.includes('reasoningEffort: low'))`,
        ),
      'dsh registration displays the selected model and reasoning effort',
    );
    const dshAgent = (await request<AgentView[]>('/api/agents')).find((agent) => agent.name === 'sdk-agent');
    assert.equal(dshAgent?.model, 'review-model');
    assert.deepEqual(dshAgent?.options, { profile: 'review-sdk', reasoningEffort: 'low' });
    await primary.select('#agent-driver', 'fake');
    assert.equal(await pageEvaluate<boolean>(`Boolean(document.querySelector('#agent-profile'))`), false);
    record('dsh-model-registration');

    unlinkSync(dshEntry);
    await restart();
    const { drivers } = await request<StateView>('/api/state');
    const reason = drivers.find((driver) => driver.id === 'dsh')?.reason ?? '';
    assert.match(reason, /dsh entry script/);
    await wait(
      () =>
        pageEvaluate<boolean>(
          `[...document.querySelectorAll('.agents-table tbody tr')].some(row => row.cells[0].textContent === 'sdk-agent' && row.querySelector('.status')?.textContent === ${JSON.stringify(reason)})`,
        ),
      'the saved dsh Agent displays the missing entry script diagnostic',
    );
    assert.deepEqual(await driverOptions('#router-agent-driver'), ['fake']);
    assert.deepEqual(await driverOptions('#agent-driver'), ['fake']);
    record('registered-agent-displays-unavailable-driver');

    await primary.fill('#agent-name', 'helper');
    await pageEvaluate(`document.querySelector('#agent-name').form.requestSubmit()`);
    const helper = await wait(async () => {
      const registered = await request<AgentView[]>('/api/agents');
      return registered.find((agent) => agent.name === 'helper');
    }, 'fake Agent registered');
    assert.equal(helper.driverId, 'fake');
    assert.equal(helper.options?.profile, undefined);

    await pageEvaluate(`location.hash = 'projects'`);
    await wait(() => pageEvaluate<boolean>(`Boolean(document.querySelector('#project-name'))`), 'local project form');
    const name = 'Browser regression';
    await primary.fill('#project-name', name);
    await primary.fill('#project-path', repository);
    await pageEvaluate(`document.querySelector('#project-name').form.requestSubmit()`);
    const project = await wait(async () => {
      const projects = await request<ProjectView[]>('/api/projects');
      return projects.find((entry) => entry.name === name);
    }, 'project created directly from the local directory');

    const directoryPath = '/api/projects/' + project.id + '/directory';
    const location = await wait(async () => {
      const current = await request<ProjectDirectoryView>(directoryPath);
      return current.state === 'ready' ? current : undefined;
    }, 'project directory ready');
    assert.equal(location.path, repository);
    const projectRow = 'tr:has(.project-locations-toggle)';
    await wait(
      () =>
        pageEvaluate<boolean>(
          `document.querySelector(${JSON.stringify(projectRow)})?.textContent.includes('目录已就绪')`,
        ),
      'project directory status is visible before opening settings',
    );
    assert.equal(
      await pageEvaluate<string>(`document.querySelector('${projectRow} code').textContent`),
      location.resolvedPath,
    );
    await pageEvaluate(`document.querySelector('.project-locations-toggle').click()`);
    assert.equal(await pageEvaluate<string>(`document.querySelector('#location-path').value`), repository);

    const failer = await request<AgentView>('/api/agents', {
      name: 'failer',
      driverId: 'fake',
      model: 'test/fail-once',
    });
    const waiting = await request<AgentView>('/api/agents', {
      name: 'waiting',
      driverId: 'fake',
      model: 'test/wait',
    });
    const agents: BrowserAgents = { helper, failer, waiting };
    record('local-project-and-agent-without-sign-in');

    const browser: BrowserContext = {
      root,
      directory,
      database,
      base,
      repository,
      project,
      routerAgent,
      agents,
      request,
      command: pageCommand,
      evaluate: pageEvaluate,
      fill: primary.fill,
      select: primary.select,
      wait,
      screenshot,
      delay,
      route: (hash) => pageEvaluate<void>(`location.hash=${JSON.stringify(hash)}`),
      click: (selector) => pageEvaluate<void>(`document.querySelector(${JSON.stringify(selector)}).click()`),
      value: (selector) => pageEvaluate<string>(`document.querySelector(${JSON.stringify(selector)}).value`),
      submit: (selector = 'main form') =>
        pageEvaluate<void>(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`),
      heading: () => pageEvaluate<string | undefined>(`document.querySelector('main h1')?.textContent ?? undefined`),
      record,
      afterStop: (fn) => {
        afterStopChecks.push(fn);
      },
      layout: async (layoutName) => {
        for (const width of [375, 320]) {
          await pageCommand('Emulation.setDeviceMetricsOverride', {
            width,
            height: 812,
            mobile: true,
            deviceScaleFactor: 1,
          });
          await pageEvaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
          const metrics = await pageEvaluate<{
            readonly width: number;
            readonly document: number;
            readonly body: number;
            readonly navigation: ReadonlyArray<{ readonly label: string; readonly lines: number }>;
          }>(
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
            JSON.stringify({ name: layoutName, ...metrics }),
          );
          assert.ok(
            metrics.navigation.length > 0 && metrics.navigation.every((link) => link.lines === 1),
            JSON.stringify({ name: layoutName, width, navigation: metrics.navigation }),
          );
          await screenshot(layoutName + '-' + String(width));
        }
      },
      restart,
    };

    await check(browser);
    assert.deepEqual(exceptions, [], 'Unexpected browser runtime exceptions');

    // Stop daemon cleanly before inspecting exclusive-locked SQLite runs table.
    await stopApp();
    for (const verify of afterStopChecks) {
      verify(readRuns);
    }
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
      if (cdp && chrome && !hasExited(chrome)) {
        chrome.expectedExit = true;
        await cdp('Browser.close');
      }
    } catch {
      /* Process cleanup below also covers a broken DevTools connection. */
    }
    socket?.close();
    if (chrome && !hasExited(chrome)) {
      chrome.expectedExit = true;
      try {
        await waitForExit(chrome, 5_000);
      } catch {
        chrome.child.kill();
      }
    }
    try {
      await stopApp();
    } catch (error) {
      failure ||= error;
    }
    for (const owned of children) {
      if (!hasExited(owned)) {
        try {
          await waitForExit(owned, 10_000);
        } catch (error) {
          failure ||= error;
          owned.expectedExit = true;
          try {
            owned.child.kill();
          } catch {
            /* Child may already have exited. */
          }
          try {
            await waitForExit(owned, 3_000);
          } catch {
            /* Captured below via processesStopped. */
          }
        }
      }
      writeFileSync(path.join(directory, owned.label.replace(/[^a-z0-9]/gi, '-') + '.log'), owned.log);
    }
    const processesStopped = children.every(hasExited) && !appRunning;
    if (!processesStopped) failure ||= new Error('Browser regression did not stop every owned process.');
    const result = {
      status: failure ? 'failed' : 'passed',
      results,
      screenshots,
      exceptions,
      processesStopped,
      error: failure instanceof Error ? failure.stack : failure ? String(failure) : undefined,
    };
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify(result, null, 2));
    console.log('Browser regression artifacts: ' + directory);
  }

  if (failure) throw failure;
}
