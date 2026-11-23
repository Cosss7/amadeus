import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openSession, provisionAccount } from '../session-fixture.ts';
import { mentionButton, selectMention } from './mentions.mjs';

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

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

export async function runBrowserRegression(check) {
  const chromePath = chromeExecutable();
  const extension = process.platform === 'win32' ? '.exe' : '';
  const sources = ['control-plane', 'amadeusd'].map((name) => path.join(root, '.build', name + extension));
  for (const source of sources)
    if (!existsSync(source)) throw new Error(`Missing ${source}. Run pnpm build before pnpm test:browser.`);
  const { runtimeExecutables, checkRuntimeNode } = await import(
    pathToFileURL(path.join(root, 'apps/cli/src/runtime.ts'))
  );
  const { git, initializeRepository } = await import(pathToFileURL(path.join(root, 'tests/integration/git.ts')));
  const [controlBinary, nodeBinary] = runtimeExecutables(root, sources);
  checkRuntimeNode(nodeBinary);
  const directory = mkdtempSync(path.join(root, '.build', 'browser-regression-'));
  const repository = path.join(directory, 'repository');
  initializeRepository(repository);
  const children = [];
  const results = [];
  const exceptions = [];
  const screenshots = [];
  const pending = new Map();
  let socket;
  let cdp;
  let command;
  let evaluate;
  let nodeConfig;
  let node;
  let secondaryNode;
  let control;
  let chrome;
  let failure;
  let base;
  let cookie;
  let nodeStarts = 0;

  const launch = (label, executable, args, managed = false) => {
    const child = spawn(executable, args, {
      cwd: root,
      windowsHide: true,
      stdio: [managed ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const owned = { label, executable, child, log: '', failure: undefined, expectedExit: false };
    child.once('error', (error) => {
      owned.failure = new Error(`Cannot start ${executable}: ${error.message}`);
    });
    child.stdin?.on('error', (error) => {
      if (!owned.expectedExit) owned.failure = error;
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
  const request = async (base, endpoint, body) => {
    const headers = new Headers({ cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(base + endpoint, {
      headers,
      signal: AbortSignal.timeout(3000),
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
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
  const startNode = async () => {
    assert.ok(!node || hasExited(node), 'The previous owned node must stop before starting another.');
    node = launch('amadeusd-' + ++nodeStarts, nodeBinary, ['-managed'], true);
    node.child.stdin.write(JSON.stringify({ type: 'start', node: nodeConfig }) + '\n');
    await wait(
      async () =>
        (await request(base, '/api/state')).nodes.some((entry) => entry.id === nodeConfig.nodeId && entry.ready),
      'fake node registration',
    );
  };
  const stopNode = async () => {
    if (!node || hasExited(node)) return;
    node.expectedExit = true;
    node.child.stdin.end('{"type":"stop"}\n');
    await waitForExit(node);
    assert.equal(node.child.exitCode, 0, node.log);
    await wait(
      async () => !(await request(base, '/api/state')).nodes.find((entry) => entry.id === nodeConfig.nodeId)?.online,
      'owned node offline',
    );
  };

  try {
    const address = '127.0.0.1:' + (await freePort());
    base = 'http://' + address;
    const database = path.join(directory, 'control.db');
    control = launch('control-plane', controlBinary, ['-resolved', '-addr', address, '-db', database]);
    await wait(async () => {
      try {
        const response = await fetch(base + '/health', { signal: AbortSignal.timeout(700) });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    }, 'control plane health');
    const alice = provisionAccount(controlBinary, root, database, 'alice', 'Alice');
    const bob = provisionAccount(controlBinary, root, database, 'bob', 'Bob');
    ({ cookie } = await openSession(base, alice));
    const { nodeId, name, token } = await request(base, '/api/nodes', { name: 'Browser regression' });
    const project = await request(base, '/api/projects', {
      name: 'Browser regression',
      location: { nodeId, path: repository, useExistingRepository: true },
    });
    const windowsGit = path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd', 'git.exe');
    nodeConfig = {
      nodeId,
      name,
      token,
      url: base.replace(/^http/, 'ws') + '/ws/amadeusd',
      database: path.join(directory, 'amadeusd.db'),
      maxConcurrent: 1,
      roots: [directory],
      engine: 'fake',
      gitBin:
        process.env.AMADEUS_GIT_BIN || (process.platform === 'win32' && existsSync(windowsGit) ? windowsGit : 'git'),
    };
    await startNode();
    const agents = {};
    for (const [name, model] of [
      ['failer', 'test/fail-once'],
      ['waiting', 'test/wait'],
    ])
      agents[name] = await request(base, '/api/agents', {
        name,
        engineId: 'fake',
        nodeId,
        ...(model ? { model } : {}),
      });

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
    const createPage = async (browserContextId) => {
      const { targetId } = await cdp('Target.createTarget', {
        url: 'about:blank',
        ...(browserContextId ? { browserContextId } : {}),
      });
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
    const username = 'input[autocomplete="username"]';
    const password = 'input[autocomplete="current-password"]';
    const showLogin = (page) =>
      wait(() => page.evaluate(`Boolean(document.querySelector(${JSON.stringify(username)}))`), 'login form');
    const submitLogin = async (page, account) => {
      await showLogin(page);
      await page.fill(username, account.login);
      await page.fill(password, account.password);
      await page.evaluate(`document.querySelector(${JSON.stringify(username)}).form.requestSubmit()`);
    };
    const sessionUser = (page) =>
      page.evaluate(`fetch('/api/session').then(async response => response.ok ? response.json() : null)`);
    const waitForAccount = async (page, { userId, displayName }) => {
      await wait(
        () =>
          page.evaluate(`document.querySelector('.app-header')?.textContent.includes(${JSON.stringify(displayName)})`),
        `workspace for ${displayName}`,
      );
      assert.deepEqual(await sessionUser(page), { userId, displayName });
    };
    await command('Page.navigate', { url: base });
    await submitLogin(primary, alice);
    await waitForAccount(primary, alice);

    const { browserContextId } = await cdp('Target.createBrowserContext');
    try {
      const secondary = await createPage(browserContextId);
      await secondary.command('Page.navigate', { url: base });
      await submitLogin(secondary, { ...bob, password: 'incorrect' });
      await wait(
        () => secondary.evaluate(`document.body.innerText.includes('登录名或密码错误')`),
        'invalid password message',
      );
      assert.equal(await sessionUser(secondary), null);
      await submitLogin(secondary, bob);
      await waitForAccount(secondary, bob);
      assert.deepEqual(await sessionUser(primary), { userId: alice.userId, displayName: alice.displayName });
      assert.notEqual(alice.userId, bob.userId);

      const bobNodeName = 'Bob 浏览器节点';
      const nodeNames = (page) =>
        page.evaluate(
          `Array.from(document.querySelectorAll('.nodes-table tbody tr'), row => row.cells[0].textContent.trim())`,
        );
      await primary.evaluate(`location.hash = 'nodes'`);
      await wait(async () => (await nodeNames(primary)).includes(name), 'Alice sees her connected node');
      await secondary.evaluate(`location.hash = 'nodes'`);
      await wait(() => secondary.evaluate(`Boolean(document.querySelector('#node-name'))`), 'Bob node form');
      assert.deepEqual(await nodeNames(secondary), []);
      await secondary.fill('#node-name', bobNodeName);
      await secondary.evaluate(`document.querySelector('#node-name').form.requestSubmit()`);
      await wait(
        () =>
          secondary.evaluate(
            `Boolean(document.querySelector('a[download^="amadeusd-"][download$=".yaml"][href^="blob:"]'))`,
          ),
        'Bob downloads his node configuration',
      );
      const bobCredentials = await secondary.evaluate(`(async () => {
          const link = document.querySelector('a[download^="amadeusd-"]');
          const yaml = await fetch(link.href).then(response => response.text());
          return Object.fromEntries(yaml.trimEnd().split(String.fromCharCode(10)).slice(1).map(line => {
            const separator = line.indexOf(': ');
            return [line.slice(0, separator).trim(), JSON.parse(line.slice(separator + 2))];
          }));
        })()`);
      assert.equal(bobCredentials.name, bobNodeName);
      assert.match(bobCredentials.url, /\/ws\/amadeusd$/);
      assert.ok(bobCredentials.nodeId && bobCredentials.token, 'downloaded configuration carries the node identity');
      await wait(async () => (await nodeNames(secondary)).includes(bobNodeName), 'Bob sees his registered node');
      await primary.command('Page.reload');
      await wait(async () => (await nodeNames(primary)).includes(name), 'Alice reloads her node directory');
      assert.deepEqual(await nodeNames(primary), [name]);
      assert.deepEqual(await nodeNames(secondary), [bobNodeName]);
      results.push({ name: 'two browser sessions see only their own execution nodes' });
      console.log('PASS browser: two browser sessions see only their own execution nodes');

      const sharedName = '浏览器成员权限回归';
      const membersButton = `button[aria-label="${sharedName}的成员"]`;
      await primary.evaluate(`location.hash = 'projects'`);
      await wait(() => primary.evaluate(`Boolean(document.querySelector('#project-name'))`), 'project form');
      await primary.fill('#project-name', sharedName);
      await primary.fill('#project-remote', pathToFileURL(repository).href);
      await primary.evaluate(`document.querySelector('#project-name').form.requestSubmit()`);
      await wait(
        () => primary.evaluate(`Boolean(document.querySelector(${JSON.stringify(membersButton)}))`),
        'new project in the creator directory',
      );
      await secondary.evaluate(`location.hash = 'projects'`);
      await wait(() => secondary.evaluate(`Boolean(document.querySelector('#project-name'))`), 'Bob project page');
      assert.equal(
        await secondary.evaluate(`Boolean(document.querySelector(${JSON.stringify(membersButton)}))`),
        false,
      );

      await primary.evaluate(`document.querySelector(${JSON.stringify(membersButton)}).click()`);
      await wait(() => primary.evaluate(`Boolean(document.querySelector('#project-member-login'))`), 'member form');
      await primary.fill('#project-member-login', bob.login);
      await primary.evaluate(`document.querySelector('#project-member-login').form.requestSubmit()`);
      await wait(
        () => secondary.evaluate(`Boolean(document.querySelector(${JSON.stringify(membersButton)}))`),
        'member sees the shared project',
      );
      await secondary.evaluate(`document.querySelector(${JSON.stringify(membersButton)}).click()`);
      await wait(
        () => secondary.evaluate(`document.querySelector('#project-members ul')?.children.length === 2`),
        'member sees the two project members',
      );
      assert.equal(await secondary.evaluate(`Boolean(document.querySelector('#project-member-login'))`), false);
      results.push({ name: 'project creator grants another browser session access' });
      console.log('PASS browser: project creator grants another browser session access');

      const sharedProject = (await request(base, '/api/projects')).find((entry) => entry.name === sharedName);
      assert.ok(sharedProject);
      const locationsEndpoint = `/api/projects/${sharedProject.id}/locations`;
      const aliceLocation = await wait(async () => {
        const [entry] = await request(base, locationsEndpoint);
        return entry?.state === 'ready' ? entry : undefined;
      }, 'Alice clones the project created in the browser');
      assert.equal(git(aliceLocation.resolvedPath, 'rev-parse', 'HEAD'), git(repository, 'rev-parse', 'HEAD'));
      const locationButton = `button[aria-label="${sharedName}的工作目录"]`;
      await secondary.evaluate(`document.querySelector(${JSON.stringify(locationButton)}).click()`);
      await wait(
        () => secondary.evaluate(`Boolean(document.querySelector('#location-path'))`),
        'Bob project directory form',
      );
      const bobRoot = path.join(directory, 'Bob node');
      const bobPath = path.join(bobRoot, 'working directory');
      await secondary.fill('#location-path', bobPath);
      await secondary.evaluate(`document.querySelector('#location-path').form.requestSubmit()`);
      const [bobLocation] = await wait(async () => {
        const locations = await secondary.evaluate(
          `fetch(${JSON.stringify(locationsEndpoint)}).then(response => response.json())`,
        );
        return locations[0]?.path === bobPath ? locations : undefined;
      }, 'Bob saves his own project directory');
      assert.notEqual(bobLocation.nodeId, nodeId);
      assert.equal(bobLocation.state, 'queued');
      assert.deepEqual(await request(base, locationsEndpoint), [aliceLocation]);
      assert.ok(!(await secondary.evaluate('document.body.innerText')).includes(aliceLocation.resolvedPath));
      results.push({ name: 'shared projects clone and present separate personal directories' });
      console.log('PASS browser: shared projects clone and present separate personal directories');

      const title = '共享 Thread 作者回归';
      const firstBody = 'Alice 在共享项目中发布首帖。';
      const replyBody = 'Bob 在原 Thread 中继续讨论。';
      const readPosts = (page) =>
        page.evaluate(`Array.from(document.querySelectorAll('.post'), post => ({
          author: post.querySelector('.post-heading strong').textContent,
          body: post.querySelector('.post-body').textContent,
        }))`);
      await primary.evaluate(`location.hash = 'threads/new'`);
      const sharedProjectId = await wait(
        () =>
          primary.evaluate(
            `Array.from(document.querySelectorAll('#thread-project option')).find(option => option.textContent === ${JSON.stringify(sharedName)})?.value`,
          ),
        'shared project in new Thread form',
      );
      await primary.select('#thread-project', sharedProjectId);
      await primary.fill('#thread-title', title);
      await primary.fill('#thread-body', firstBody);
      await primary.evaluate(`document.querySelector('.thread-create').requestSubmit()`);
      const threadHash = await wait(
        () =>
          primary.evaluate(
            `document.querySelector('main h1')?.textContent === ${JSON.stringify(title)} && location.hash`,
          ),
        'Alice opens her newly created Thread',
      );
      const threadLink = `.thread-list a[href="${threadHash}"]`;
      await secondary.evaluate(`location.hash = 'threads'`);
      await wait(
        () => secondary.evaluate(`Boolean(document.querySelector(${JSON.stringify(threadLink)}))`),
        'Bob sees the Thread in his list',
      );
      await secondary.evaluate(`document.querySelector(${JSON.stringify(threadLink)}).click()`);
      const alicePost = { author: alice.displayName, body: firstBody };
      const bobPost = { author: bob.displayName, body: replyBody };
      await wait(async () => (await readPosts(secondary)).length === 1, 'Bob opens the Thread from his list');
      assert.equal(await secondary.evaluate('location.hash'), threadHash);
      assert.deepEqual(await readPosts(secondary), [alicePost]);
      await secondary.evaluate(`location.hash = 'threads'`);
      await wait(
        () => secondary.evaluate(`Boolean(document.querySelector('.thread-list'))`),
        'Bob returns to his list',
      );
      await secondary.command('Page.navigate', { url: base + '/' + threadHash });
      await wait(async () => (await readPosts(secondary)).length === 1, 'Bob opens the same Thread by direct link');
      assert.deepEqual(await readPosts(secondary), [alicePost]);
      await secondary.fill('#post-body', replyBody);
      await secondary.evaluate(`document.querySelector('.post-composer').requestSubmit()`);
      await wait(async () => (await readPosts(secondary)).length === 2, 'Bob sees his reply');
      assert.deepEqual(await readPosts(secondary), [alicePost, bobPost]);
      await primary.command('Page.reload');
      await wait(async () => (await readPosts(primary)).length === 2, 'Alice sees both Posts after reload');
      assert.deepEqual(await readPosts(primary), [alicePost, bobPost]);
      const sharedThread = await request(base, '/api/threads/' + threadHash.split('/')[1]);
      assert.equal(sharedThread.thread.creatorId, alice.userId);
      assert.deepEqual(
        sharedThread.posts.map(({ author }) => author.id),
        [alice.userId, bob.userId],
      );
      assert.deepEqual(sharedThread.workspaces ?? [], []);
      results.push({ name: 'shared Thread preserves both Post authors and the original creator' });
      console.log('PASS browser: shared Thread preserves both Post authors and the original creator');

      const browserRequest = (page, endpoint, body) =>
        page.evaluate(`(async () => {
          const body = ${JSON.stringify(body)};
          const response = await fetch(${JSON.stringify(endpoint)}, body === undefined ? undefined : {
            method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)
          });
          return {status: response.status, value: await response.json()};
        })()`);
      secondaryNode = launch('Bob amadeusd', nodeBinary, ['-managed'], true);
      mkdirSync(bobRoot);
      secondaryNode.child.stdin.write(
        JSON.stringify({
          type: 'start',
          node: {
            ...bobCredentials,
            database: path.join(directory, 'bob-amadeusd.db'),
            roots: [bobRoot],
            engine: 'fake',
            gitBin: nodeConfig.gitBin,
            maxConcurrent: 1,
          },
        }) + '\n',
      );
      await wait(
        async () => (await browserRequest(secondary, '/api/nodes/' + bobCredentials.nodeId)).value?.ready,
        'Bob connects his own node using the downloaded configuration',
      );

      const registerHelper = async (page) => {
        await page.evaluate(`location.hash = 'agents'`);
        await wait(() => page.evaluate(`Boolean(document.querySelector('#agent-name'))`), 'Agent registration form');
        await page.select('#agent-engine', 'fake');
        await page.fill('#agent-name', 'helper');
        await page.evaluate(`document.querySelector('#agent-name').form.requestSubmit()`);
        return wait(async () => {
          const directory = await browserRequest(page, '/api/agents');
          return directory.value.find((agent) => agent.name === 'helper');
        }, 'separate helper registration');
      };
      const [aliceHelper, bobHelper] = await Promise.all([registerHelper(primary), registerHelper(secondary)]);
      agents.helper = aliceHelper;
      assert.notEqual(aliceHelper.id, bobHelper.id);
      assert.equal(aliceHelper.nodeId, nodeId);
      assert.equal(bobHelper.nodeId, bobCredentials.nodeId);
      assert.equal((await browserRequest(primary, '/api/agents/' + bobHelper.id)).status, 404);
      assert.equal((await browserRequest(secondary, '/api/agents/' + aliceHelper.id)).status, 404);

      const createInvitation = async (page, title, agent) => {
        await page.evaluate(`location.hash = 'threads/new'`);
        await wait(
          () =>
            page.evaluate(
              `[...document.querySelectorAll('#thread-project option')].some(option => option.value === ${JSON.stringify(sharedProjectId)})`,
            ),
          'shared project in the invitation composer',
        );
        await page.select('#thread-project', sharedProjectId);
        await page.fill('#thread-title', title);
        await page.fill('#thread-body', '请在我的节点上准备工作目录并处理。');
        await page.evaluate(`document.querySelector(${JSON.stringify(mentionButton)}).click()`);
        assert.equal(
          await page.evaluate(
            `Boolean(document.querySelector('button[data-mention-id="${agent.id === aliceHelper.id ? bobHelper.id : aliceHelper.id}"]'))`,
          ),
          false,
        );
        await selectMention(page, wait, 'registered_agent', agent.id, true);
        await page.evaluate(`document.querySelector('.thread-create').requestSubmit()`);
        const ownHash = await wait(
          () =>
            page.evaluate(
              `document.querySelector('main h1')?.textContent === ${JSON.stringify(title)} && location.hash`,
            ),
          'creation navigates to own Thread',
        );
        const endpoint = '/api/threads/' + ownHash.split('/')[1];
        const detail = await wait(async () => {
          const { value } = await browserRequest(page, endpoint);
          return value?.posts.length === 2 && value.posts[0].work?.state === 'completed' ? value : undefined;
        }, 'own smart reply and work completion');
        assert.equal(detail.posts[0].mention.id, agent.id);
        assert.equal(detail.posts[1].author.id, detail.posts[0].work.participantId);
        return { detail, endpoint, hash: ownHash };
      };
      const [aliceWork, bobWork] = await Promise.all([
        createInvitation(primary, 'Alice 调用自己的同名 Agent', aliceHelper),
        createInvitation(secondary, 'Bob 调用自己的同名 Agent', bobHelper),
      ]);
      for (const [own, reader, local, agent] of [
        [aliceWork, secondary, aliceLocation.resolvedPath, aliceHelper],
        [bobWork, primary, bobPath, bobHelper],
      ]) {
        const [workspace] = own.detail.workspaces;
        assert.equal(workspace.nodeId, agent.nodeId);
        const relative = path.relative(local, workspace.cwd);
        assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
        assert.equal(git(workspace.cwd, 'rev-parse', 'HEAD'), git(repository, 'rev-parse', 'HEAD'));
        await reader.evaluate(`location.hash = ${JSON.stringify(own.hash)}`);
        await wait(
          async () =>
            (await readPosts(reader)).some(
              ({ author, body }) => author === own.detail.posts[1].author.name && body === own.detail.posts[1].body,
            ),
          'other browser sees the formal Agent reply',
        );
        assert.equal(await reader.evaluate(`Boolean(document.querySelector(${JSON.stringify(mentionButton)}))`), false);
      }
      const beforeBobReply = (await browserRequest(secondary, aliceWork.endpoint)).value.posts;
      const forbiddenMention = await browserRequest(secondary, aliceWork.endpoint + '/posts', {
        clientId: randomUUID(),
        body: '尝试直接调用 Agent',
        mention: { kind: 'registered_agent', id: bobHelper.id },
      });
      assert.equal(forbiddenMention.status, 403);
      assert.deepEqual((await browserRequest(secondary, aliceWork.endpoint)).value.posts, beforeBobReply);
      await secondary.fill('#post-body', '@helper 这里是 Bob 的普通回复。');
      await secondary.evaluate(`document.querySelector('.post-composer').requestSubmit()`);
      const bobLiteral = await wait(async () => {
        const { value } = await browserRequest(secondary, aliceWork.endpoint);
        const latest = value.posts.at(-1);
        return latest?.author.id === bob.userId ? latest : undefined;
      }, 'a body-only mention is an ordinary reply');
      assert.equal(bobLiteral.work, undefined);
      assert.equal(bobLiteral.body, '@helper 这里是 Bob 的普通回复。');
      await primary.evaluate(`location.hash = ${JSON.stringify(aliceWork.hash)}`);
      await wait(
        () => primary.evaluate(`Boolean(document.querySelector(${JSON.stringify(mentionButton)}))`),
        'creator can continue her own participant',
      );
      await primary.fill('#post-body', '接续原来的工作。');
      await selectMention(primary, wait, 'participant', aliceWork.detail.participants[0].id);
      await primary.evaluate(`document.querySelector('.post-composer').requestSubmit()`);
      const continued = await wait(async () => {
        const { value } = await browserRequest(primary, aliceWork.endpoint);
        return value.posts.length === 5 && value.posts[3].work?.state === 'completed' ? value : undefined;
      }, 'Alice resumes the original participant');
      assert.equal(continued.posts[3].work.sessionId, aliceWork.detail.posts[0].work.sessionId);
      assert.equal(continued.posts[4].author.id, aliceWork.detail.posts[1].author.id);

      const privateThread = await request(base, '/api/threads', {
        clientId: randomUUID(),
        projectId: project.id,
        title: '只有 Alice 可见',
        body: '私有项目记录。',
      });
      const privateEndpoint = `/api/threads/${privateThread.thread.id}`;
      const privateHash = '#threads/' + privateThread.thread.id;
      assert.ok(!(await browserRequest(secondary, '/api/projects')).value.some(({ id }) => id === project.id));
      assert.ok(
        !(await browserRequest(secondary, '/api/threads')).value.some(({ id }) => id === privateThread.thread.id),
      );
      assert.equal((await browserRequest(secondary, privateEndpoint)).status, 404);
      assert.equal(
        (await browserRequest(secondary, privateEndpoint + '/posts', { clientId: randomUUID(), body: '越界回复' }))
          .status,
        404,
      );
      await secondary.command('Page.navigate', { url: base + '/' + privateHash });
      await wait(
        () => secondary.evaluate(`Boolean(document.querySelector('main [role="alert"]'))`),
        'Bob cannot open a private Thread by direct link',
      );
      assert.ok(!(await secondary.evaluate('document.body.innerText')).includes('私有项目记录。'));
      results.push({ name: 'two accounts execute their own Agent in one shared project and preserve private Threads' });
      console.log(
        'PASS browser: two accounts execute their own Agent in one shared project and preserve private Threads',
      );

      await primary.evaluate(
        `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '退出').click()`,
      );
      await showLogin(primary);
      assert.equal(await sessionUser(primary), null);
      await waitForAccount(secondary, bob);
      await submitLogin(primary, alice);
      await waitForAccount(primary, alice);
      assert.equal(
        await secondary.evaluate(`fetch('/api/session', { method: 'DELETE' }).then(response => response.status)`),
        200,
      );
      await showLogin(secondary);
      await waitForAccount(primary, alice);
      results.push({ name: 'independent login and logout in two browser sessions' });
      console.log('PASS browser: independent login and logout in two browser sessions');
    } finally {
      await cdp('Target.disposeBrowserContext', { browserContextId });
    }
    const browser = {
      root,
      directory,
      base,
      repository,
      project,
      agents,
      user: { userId: alice.userId, displayName: alice.displayName },
      request: (endpoint, body) => request(base, endpoint, body),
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
      record: (name, evidence = {}) => {
        results.push({ name, ...evidence });
        console.log('PASS browser: ' + name);
      },
      runs: (threadId) => {
        const database = new DatabaseSync(path.join(directory, 'control.db'), { readOnly: true });
        try {
          return database
            .prepare('select body from execution_run where thread_id=? order by rowid')
            .all(threadId)
            .map((row) => JSON.parse(String(row.body)));
        } finally {
          database.close();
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
      node: {
        id: nodeId,
        start: startNode,
        stop: stopNode,
      },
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
    for (const ownedNode of [node, secondaryNode]) {
      if (!ownedNode || hasExited(ownedNode)) continue;
      ownedNode.expectedExit = true;
      ownedNode.child.stdin.end('{"type":"stop"}\n');
      try {
        await waitForExit(ownedNode, 8000);
      } catch {
        ownedNode.child.kill();
      }
    }
    if (control && !hasExited(control)) control.child.kill();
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
