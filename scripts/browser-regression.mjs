import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chromeExecutable() {
  const configured = process.env.TINA_CHROME_BIN;
  if (configured && (!path.isAbsolute(configured) || !existsSync(configured) || !statSync(configured).isFile()))
    throw new Error('TINA_CHROME_BIN must be an absolute path to an existing Chrome executable.');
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
  if (!executable) throw new Error('Chrome was not found. Set TINA_CHROME_BIN to its absolute executable path.');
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

async function run() {
  const chromePath = chromeExecutable();
  const extension = process.platform === 'win32' ? '.exe' : '';
  const sources = ['control-plane', 'tinad'].map((name) => path.join(root, '.build', name + extension));
  for (const source of sources)
    if (!existsSync(source)) throw new Error(`Missing ${source}. Run pnpm build before pnpm test:browser.`);
  const { runtimeExecutables, checkRuntimeNode } = await import(
    pathToFileURL(path.join(root, 'apps/cli/src/runtime.ts'))
  );
  const { saveConfig } = await import(pathToFileURL(path.join(root, 'apps/cli/src/local-node.ts')));
  const { initializeRepository } = await import(pathToFileURL(path.join(root, 'tests/integration/git.ts')));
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
  let control;
  let chrome;
  let failure;

  const launch = (label, executable, args) => {
    const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const owned = { label, executable, child, log: '', failure: undefined };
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
        if (hasExited(owned)) throw new Error(`${owned.label} exited before ${label}: ${owned.log}`);
      }
      const value = await probe();
      if (value) return value;
      await delay(60);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  };
  const request = async (base, endpoint, body) => {
    const response = await fetch(base + endpoint, {
      signal: AbortSignal.timeout(3000),
      ...(body === undefined
        ? {}
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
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

  try {
    const address = '127.0.0.1:' + (await freePort());
    const base = 'http://' + address;
    control = launch('control-plane', controlBinary, ['-addr', address, '-db', path.join(directory, 'control.db')]);
    await wait(async () => {
      try {
        const response = await fetch(base + '/health', { signal: AbortSignal.timeout(700) });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    }, 'control plane health');
    const nodeId = 'browser-' + randomUUID();
    const token = randomBytes(32).toString('hex');
    await request(base, '/api/nodes/enroll', { nodeId, name: 'Browser regression', token });
    const project = await request(base, '/api/projects', { name: 'Browser regression', repository, nodeId });
    nodeConfig = {
      nodeId,
      name: 'Browser regression',
      token,
      url: base.replace(/^http/, 'ws') + '/ws/tinad',
      database: path.join(directory, 'tinad.db'),
      maxConcurrent: 1,
      roots: [directory],
      projects: [{ id: project.id, repository }],
      autoProjects: false,
      stopping: false,
    };
    const configPath = path.join(directory, 'tinad.json');
    saveConfig(configPath, nodeConfig);
    node = launch('tinad', nodeBinary, ['-config', configPath]);
    await wait(
      async () => (await request(base, '/api/state')).nodes.some((entry) => entry.id === nodeId && entry.ready),
      'fake node registration',
    );
    for (const [name, model] of [
      ['helper', undefined],
      ['failer', 'test/fail-once'],
      ['waiting', 'test/wait'],
    ])
      await request(base, '/api/agents', { name, engineId: 'fake', ...(model ? { model } : {}) });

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
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    command = (method, params) => cdp(method, params, sessionId);
    await command('Runtime.enable');
    await command('Page.enable');
    await command('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      mobile: true,
      deviceScaleFactor: 1,
    });
    evaluate = async (expression) => {
      const result = await command('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails)
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const fill = async (text) => {
      await evaluate(`document.querySelector('#post-body').focus(); document.querySelector('#post-body').select()`);
      await command('Input.insertText', { text });
    };

    for (const [name, agent, state] of [
      ['completed', 'helper', 'completed'],
      ['failed', 'failer', 'failed'],
      ['stopped', 'waiting', 'cancelled'],
    ]) {
      const detail = await request(base, '/api/threads', {
        clientId: randomUUID(),
        projectId: project.id,
        title: `Delayed response: ${name}`,
        body: '普通协作背景。',
      });
      const threadPath = '/api/threads/' + detail.thread.id;
      await command('Page.navigate', { url: base + '/#threads/' + detail.thread.id });
      await wait(() => evaluate(`Boolean(document.querySelector('#post-body'))`), name + ' reply composer');
      await evaluate(`(() => {
        const original = window.fetch.bind(window);
        const gate = window.__regression = { holdReads: false, readRequests: 0, readResolvers: [] };
        window.fetch = async (input, init = {}) => {
          const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
          const response = await original(input, init);
          if (url.pathname === ${JSON.stringify(threadPath + '/posts')} && init.method === 'POST' && response.ok) {
            const text = await response.text();
            gate.post = JSON.parse(text);
            await new Promise(resolve => gate.releasePost = () => { gate.holdReads = true; resolve(); });
            return new Response(text, { status: response.status, headers: response.headers });
          }
          if (url.pathname === ${JSON.stringify(threadPath)} && gate.holdReads) {
            const text = await response.text();
            gate.readRequests++;
            await new Promise(resolve => gate.readResolvers.push(resolve));
            return new Response(text, { status: response.status, headers: response.headers });
          }
          return response;
        };
      })()`);
      await fill('@' + agent + ' 本轮用于验证旧响应不会覆盖新的工作状态。');
      await evaluate(`document.querySelector('.post-composer').requestSubmit()`);
      await wait(() => evaluate(`Boolean(window.__regression.post)`), name + ' saved response held');
      const held = await evaluate(`window.__regression.post`);
      assert.equal(held.work.state, 'queued', name + ' freezes the original queued response');
      const selector = '#post-' + held.id;
      const draft = name + '：这是一份后来输入、尚未提交的新草稿。';
      await fill(draft);
      if (name === 'stopped') {
        await wait(
          () =>
            evaluate(
              `Array.from(document.querySelectorAll(${JSON.stringify(selector + ' button')})).some(button => button.textContent === '停止')`,
            ),
          'running Work stop action',
        );
        await evaluate(
          `Array.from(document.querySelectorAll(${JSON.stringify(selector + ' button')})).find(button => button.textContent === '停止').click()`,
        );
      }
      await wait(async () => {
        const work = (await request(base, threadPath)).posts.find((post) => post.id === held.id)?.work;
        return work?.state === state && !work.canStop;
      }, name + ' persisted terminal state and resource release');
      await wait(
        () =>
          evaluate(`(() => {
        const post = document.querySelector(${JSON.stringify(selector)});
        return post && ${name === 'completed' ? `!post.querySelector('.post-work') && document.querySelectorAll('.post').length === 3` : `post.innerText.includes(${JSON.stringify(name === 'failed' ? '工作失败' : '已停止')})`};
      })()`),
        name + ' newer state rendered before original POST returns',
      );
      const before = await evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
      await screenshot(name + '-before-old-response');
      await evaluate(`window.__regression.releasePost()`);
      await wait(
        () =>
          evaluate(
            `window.__regression.readRequests > 0 && !document.querySelector('.post-composer button[type="submit"]').disabled`,
          ),
        name + ' response applied with refresh blocked',
      );
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      const after = await evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
      await screenshot(name + '-after-old-response');
      assert.equal(after, before, name + ': old queued Post response replaced a newer Work state');
      assert.equal(
        await evaluate(`document.querySelector('#post-body').value`),
        draft,
        name + ': old request cleared a newer draft',
      );
      const metrics = await evaluate(
        `({ width: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth })`,
      );
      assert.ok(metrics.document <= metrics.width && metrics.body <= metrics.width, JSON.stringify(metrics));
      await evaluate(
        `window.__regression.holdReads = false; window.__regression.readResolvers.forEach(resolve => resolve())`,
      );
      results.push({ name, state, draftPreserved: true, viewport: 375 });
      console.log('PASS browser: ' + name + ' retains newer state and draft after delayed POST response');
    }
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
    if (node && !hasExited(node)) {
      nodeConfig.stopping = true;
      saveConfig(path.join(directory, 'tinad.json'), nodeConfig);
      try {
        await waitForExit(node, 8000);
      } catch {
        node.child.kill();
      }
    }
    if (control && !hasExited(control)) control.child.kill();
    for (const owned of children) {
      try {
        await waitForExit(owned);
      } catch (error) {
        failure ||= error;
      }
      writeFileSync(path.join(directory, owned.label.replace(/[^a-z]/gi, '-') + '.log'), owned.log);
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

run().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
