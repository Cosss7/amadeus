import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer, request as proxyRequest } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!['--workspace', '--output'].includes(key) || !value || options.has(key))
    throw new Error('Usage: accept-task-detail.mjs --workspace DIR --output DIR');
  options.set(key, value);
}
if (options.size !== 2) throw new Error('Usage: accept-task-detail.mjs --workspace DIR --output DIR');

const workspace = await realpath(path.resolve(options.get('--workspace')));
const outputDirectory = path.resolve(options.get('--output'));
const directory = path.join(root, '.build', `task-detail-browser-${Date.now()}-${process.pid}`);
const staticDirectory = path.join(workspace, 'apps/web/dist');
await mkdir(outputDirectory, { recursive: true });
await mkdir(directory, { recursive: true });
const configFile = path.join(directory, 'tinad.json');
const results = [];
const exceptions = [];
const measurements = {};
const threadControls = new Map();
const delayedRequests = new Set();
let logs = '';
let launchError;
let cli;
let chrome;
let cdp;
let server;
let failure;

function launch(executable, args, cwd = root) {
  logs += JSON.stringify({ event: 'launch', executable, args, cwd }) + '\n';
  const child = spawn(executable, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('spawn', () => {
    logs += JSON.stringify({ event: 'spawned', executable, pid: child.pid }) + '\n';
  });
  child.on('error', (error) => {
    logs += JSON.stringify({ event: 'launch-error', executable, error: error.message }) + '\n';
    launchError = new Error(`Failed to launch ${executable}: ${error.message}`, { cause: error });
  });
  child.on('exit', (code, signal) => {
    logs += JSON.stringify({ event: 'exit', executable, pid: child.pid, code, signal }) + '\n';
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (logs += data));
  return child;
}

async function wait(check, description, timeout = 20000, monitor = true) {
  const deadline = Date.now() + timeout;
  let lastError;
  do {
    if (monitor && launchError) throw launchError;
    if (monitor && cli && (cli.exitCode !== null || cli.signalCode !== null))
      throw new Error(`CLI exited before ${description}: ${cli.exitCode ?? cli.signalCode}\n${logs}`);
    if (monitor && chrome && (chrome.exitCode !== null || chrome.signalCode !== null))
      throw new Error(`Chrome exited before ${description}: ${chrome.exitCode ?? chrome.signalCode}\n${logs}`);
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`${description} timed out${lastError ? `: ${lastError.message}` : ''}`);
}

async function freePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

class DevTools {
  next = 0;
  pending = new Map();
  constructor(url) {
    this.socket = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome debugging WebSocket connection timed out')), 15000);
      this.socket.addEventListener(
        'open',
        () => {
          clearTimeout(timeout);
          resolve();
        },
        { once: true },
      );
      this.socket.addEventListener(
        'error',
        (event) => {
          clearTimeout(timeout);
          reject(new Error('Chrome debugging WebSocket connection failed', { cause: event.error }));
        },
        { once: true },
      );
      this.socket.addEventListener(
        'close',
        () => {
          clearTimeout(timeout);
          reject(new Error('Chrome debugging WebSocket closed before opening'));
        },
        { once: true },
      );
    });
    this.socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    });
    this.socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Chrome debugging connection closed'));
      }
      this.pending.clear();
    });
  }
  async call(method, params = {}) {
    await this.ready;
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const value = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (value.exceptionDetails) throw new Error(JSON.stringify(value.exceptionDetails));
    return value.result.value;
  }
}

const dom = (fn, ...args) => cdp.evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
const waitDOM = (fn, description) => wait(() => dom(fn), description);
const pass = (name) => {
  results.push(name);
  console.log(`Passed: ${name}`);
};

async function clickAt(x, y) {
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function click(label, scope = 'document') {
  const point = await dom(
    (label, scope) => {
      const container = scope === 'document' ? document : document.querySelector(scope);
      const element = [...(container?.querySelectorAll('button') ?? [])].find(
        (button) => (button.getAttribute('aria-label') ?? button.textContent.trim()) === label,
      );
      if (!element || element.disabled) throw new Error(`Button unavailable: ${label}`);
      element.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    label,
    scope,
  );
  await clickAt(point.x, point.y);
}

async function cardPoint(title) {
  await wait(
    () =>
      dom(
        (expected) =>
          [...document.querySelectorAll('.board .card')].some(
            (card) => card.querySelector('.card-title')?.textContent === expected,
          ),
        title,
      ),
    `board card ${title}`,
  );
  return dom((title) => {
    const card = [...document.querySelectorAll('.board .card')].find(
      (item) => item.querySelector('.card-title')?.textContent === title,
    );
    if (!card) throw new Error(`Card not found: ${title}`);
    card.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = card.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, rect: rect.toJSON() };
  }, title);
}

async function detailReady() {
  await waitDOM(() => document.querySelector('.detail-body')?.dataset.ready === 'true', 'detail content ready');
}

async function openCard(title, { inspectOpening = false, settle = true } = {}) {
  const point = await cardPoint(title);
  await clickAt(point.x, point.y);
  await waitDOM(() => !!document.querySelector('dialog[open] .thread-composer'), 'task detail opens');
  if (inspectOpening) {
    const opening = await dom(() => {
      const dialog = document.querySelector('dialog[open]');
      const animation = dialog
        .getAnimations()
        .find((item) => item.effect.getKeyframes().some((frame) => frame.transform && frame.transform !== 'none'));
      if (!animation) return null;
      animation.pause();
      animation.currentTime = 0;
      window.__acceptOpeningAnimation = animation;
      return {
        start: dialog.getBoundingClientRect().toJSON(),
        duration: animation.effect.getTiming().duration,
        keyframes: animation.effect.getKeyframes(),
      };
    });
    assert.ok(opening, 'opening has a transform animation on the dialog');
    measurements.opening = { source: point.rect, ...opening };
    assert.ok(
      Math.abs(opening.start.x + opening.start.width / 2 - point.x) <= 3,
      'opening starts at source card horizontal center',
    );
    assert.ok(
      Math.abs(opening.start.y + opening.start.height / 2 - point.y) <= 3,
      'opening starts at source card vertical center',
    );
    assert.ok(opening.start.width < 1440 / 2 && opening.start.height < 1000 / 2, 'opening starts at card scale');
    assert.ok(opening.duration > 0 && opening.duration <= 600, 'opening animation is bounded');
    return opening;
  }
  if (settle) {
    await dom(async () => {
      const dialog = document.querySelector('dialog[open]');
      await Promise.all(dialog.getAnimations().map((animation) => animation.finished.catch(() => {})));
    });
    await detailReady();
  }
  return point;
}

async function input(selector, value) {
  await dom(
    (selector, value) => {
      const element = document.querySelector(selector);
      if (!element || element.disabled) throw new Error(`Input unavailable: ${selector}`);
      const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    },
    selector,
    value,
  );
}

async function screenshot(name) {
  const shot = await cdp.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(outputDirectory, name), Buffer.from(shot.data, 'base64'));
}

async function geometry(name, minimumMargin, maximumMargin = 24) {
  await detailReady();
  await dom(async () => {
    const dialog = document.querySelector('dialog[open]');
    await Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {})));
  });
  const value = await dom(() => {
    const dialog = document.querySelector('dialog[open]');
    const content = dialog.querySelector('.detail-content');
    const rect = dialog.getBoundingClientRect();
    const style = getComputedStyle(dialog);
    const close = dialog.querySelector('[aria-label="关闭任务详情"]');
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      scrollWidth: content.scrollWidth,
      clientWidth: content.clientWidth,
      scrollHeight: content.scrollHeight,
      clientHeight: content.clientHeight,
      contentRect: content.getBoundingClientRect().toJSON(),
      dialogScrollTop: dialog.scrollTop,
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      radii: [
        style.borderTopLeftRadius,
        style.borderTopRightRadius,
        style.borderBottomRightRadius,
        style.borderBottomLeftRadius,
      ],
      shadow: style.boxShadow,
      closeRect: close?.getBoundingClientRect().toJSON(),
      documentWidth: document.documentElement.scrollWidth,
      backdrop: getComputedStyle(dialog, '::backdrop').backgroundColor,
      focusInside: dialog.contains(document.activeElement),
    };
  });
  measurements[name] = value;
  assert.ok(Math.abs(value.x + value.width / 2 - value.viewportWidth / 2) <= 2, `${name}: horizontal center`);
  assert.ok(Math.abs(value.y + value.height / 2 - value.viewportHeight / 2) <= 2, `${name}: vertical center`);
  assert.ok(value.x >= minimumMargin && value.y >= minimumMargin, `${name}: leading margins`);
  assert.ok(value.x <= maximumMargin && value.y <= maximumMargin, `${name}: fills viewport with small margins`);
  assert.ok(value.x + value.width <= value.viewportWidth - minimumMargin + 1, `${name}: right margin`);
  assert.ok(value.y + value.height <= value.viewportHeight - minimumMargin + 1, `${name}: bottom margin`);
  assert.ok(value.scrollWidth <= value.clientWidth + 1, `${name}: dialog horizontal overflow`);
  assert.ok(value.documentWidth <= value.viewportWidth + 1, `${name}: document horizontal overflow`);
  assert.notEqual(value.backdrop, 'rgba(0, 0, 0, 0)', `${name}: visible backdrop`);
  assert.ok(value.focusInside, `${name}: focus inside dialog`);
  assert.equal(value.overflowX, 'hidden', `${name}: outer frame clips horizontal corners`);
  assert.equal(value.overflowY, 'hidden', `${name}: outer frame clips vertical corners`);
  assert.ok(
    value.radii.every((radius) => parseFloat(radius) > 0 && radius === value.radii[0]),
    `${name}: four corners use the same radius`,
  );
  assert.notEqual(value.shadow, 'none', `${name}: static frame highlight and shadow`);
  assert.ok(
    value.closeRect && value.closeRect.top >= value.y && value.closeRect.bottom <= value.y + value.height,
    `${name}: X close button is visible`,
  );
  return value;
}

async function assertClosed(title) {
  await waitDOM(() => !document.querySelector('dialog[open]'), 'detail closes');
  assert.equal(
    await dom(() => document.activeElement?.querySelector('.card-title')?.textContent),
    title,
    'focus returns to opening card',
  );
}

async function traceOpening(title, markers) {
  const point = await cardPoint(title);
  await dom((markers) => {
    const trace = { startedAt: performance.now(), stopped: false, frames: [] };
    window.__detailTrace = trace;
    const visible = (element) => {
      if (!element || element.getClientRects().length === 0) return false;
      for (let current = element; current instanceof HTMLElement; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const sample = () => {
      if (trace.stopped || performance.now() - trace.startedAt > 5000) return;
      const dialog = document.querySelector('dialog[open]');
      if (dialog) {
        const body = dialog.querySelector('.detail-body');
        const content = dialog.querySelector('.detail-content');
        const thread = dialog.querySelector('.task-thread');
        const report = dialog.querySelector('[aria-label="交付报告"]');
        const skeleton = dialog.querySelector('.detail-skeleton');
        const rect = dialog.getBoundingClientRect();
        const threadText = thread?.textContent ?? '';
        trace.frames.push({
          time: performance.now() - trace.startedAt,
          width: rect.width,
          height: rect.height,
          bodyReady: body?.dataset.ready === 'true',
          contentVisible: visible(content),
          reportVisible: visible(report),
          reportTop: report?.getBoundingClientRect().top ?? null,
          skeletonVisible: visible(skeleton),
          loadingVisible: [...(thread?.querySelectorAll('p') ?? [])].some(
            (element) => element.textContent.includes('正在加载协作记录') && visible(element),
          ),
          markers: Object.fromEntries(Object.entries(markers).map(([name, text]) => [name, threadText.includes(text)])),
        });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, markers);
  await clickAt(point.x, point.y);
  return point;
}

async function finishTrace(name) {
  await dom(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const frames = await dom(() => {
    window.__detailTrace.stopped = true;
    return window.__detailTrace.frames;
  });
  measurements[name] = frames;
  assert.ok(frames.length > 2, `${name}: captures natural opening frames`);
  assert.ok(
    frames.every((frame) => !frame.loadingVisible),
    `${name}: no visible loading text flash`,
  );
  assert.ok(
    frames.every((frame) => frame.bodyReady || (!frame.contentVisible && !frame.reportVisible)),
    `${name}: partial reports stay hidden until the task content is ready`,
  );
  return frames;
}

async function stopOwnProcesses() {
  for (const timer of delayedRequests) clearTimeout(timer);
  if (cdp) {
    try {
      await cdp.call('Browser.close');
    } catch {
      /* Chrome may close the debugging socket before acknowledging. */
    }
    cdp.socket.close();
  }
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (cli?.pid && cli.exitCode === null && cli.signalCode === null) {
    try {
      const config = JSON.parse(await readFile(configFile, 'utf8'));
      config.stopping = true;
      await writeFile(configFile, JSON.stringify(config));
      await wait(() => cli.exitCode !== null || cli.signalCode !== null, 'CLI graceful stop', 12000, false);
    } catch {
      if (process.platform === 'win32') {
        await new Promise((resolve) => {
          const child = spawn('C:/Windows/System32/taskkill.exe', ['/PID', String(cli.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          child.once('error', resolve);
          child.once('exit', resolve);
        });
      } else cli.kill('SIGTERM');
    }
  }
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
}

try {
  // The build empties dist, so verify its resolved destination before launching it.
  let resolvedDist = staticDirectory;
  try {
    resolvedDist = await realpath(staticDirectory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  assert.ok(resolvedDist.startsWith(workspace + path.sep), 'build output must remain inside the workspace');
  const build = launch(process.execPath, [path.join(workspace, 'apps/web/build.mjs')], workspace);
  await new Promise((resolve, reject) => {
    build.once('error', reject);
    build.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`Web build exited with ${code}\n${logs}`)),
    );
  });

  const port = await freePort();
  const debugPort = await freePort();
  const backend = `http://127.0.0.1:${port}`;
  const api = async (endpoint, method = 'GET', body) => {
    const response = await fetch(backend + endpoint, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error(`${method} ${endpoint}: ${response.status} ${await response.text()}`);
    return response.json();
  };
  cli = launch(process.execPath, [
    path.join(root, 'apps/cli/src/main.ts'),
    'up',
    '--addr',
    `127.0.0.1:${port}`,
    '--db',
    path.join(directory, 'control-plane.db'),
    '--node-config',
    configFile,
    '--work-dir',
    directory,
    '--engine',
    'fake',
  ]);
  await wait(async () => (await api('/health')).ok, 'control plane startup');

  const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, backend);
      if (url.pathname.startsWith('/api/') || url.pathname === '/health') {
        const taskId = url.pathname.match(/^\/api\/tasks\/([^/]+)\/thread$/)?.[1];
        const control = threadControls.get(taskId);
        if (control) control.requests++;
        const forward = () => {
          if (response.destroyed) return;
          const upstream = proxyRequest(
            backend + request.url,
            { method: request.method, headers: request.headers },
            (result) => {
              response.writeHead(result.statusCode, result.headers);
              result.on('end', () => {
                if (control) control.completed++;
              });
              result.pipe(response);
            },
          );
          upstream.on('error', (error) => {
            if (!response.headersSent) response.writeHead(502);
            response.end(error.message);
          });
          if (request.method === 'GET' || request.method === 'HEAD') upstream.end();
          else request.pipe(upstream);
        };
        if (control?.delay > 0) {
          const timer = setTimeout(() => {
            delayedRequests.delete(timer);
            forward();
          }, control.delay);
          delayedRequests.add(timer);
        } else forward();
        return;
      }
      const file = await realpath(
        path.join(staticDirectory, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)),
      );
      if (!file.startsWith(staticDirectory + path.sep) || !(await stat(file)).isFile()) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader('content-type', contentTypes[path.extname(file)] ?? 'application/octet-stream');
      response.setHeader('cache-control', 'no-store');
      const stream = createReadStream(file);
      stream.on('error', () => response.destroy());
      stream.pipe(response);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const project = await api('/api/projects', 'POST', { name: '任务详情浏览器验收' });
  const demand = await api('/api/cards', 'POST', { projectId: project.id, title: '任务详情居中展示' });
  const longMessage = Array.from(
    { length: 65 },
    (_, index) => `背景 ${index + 1}：保留既有任务协作记录，长内容在详情窗口内部滚动。`,
  ).join('\n');
  await api(`/api/tasks/${demand.id}/messages`, 'POST', {
    projectId: project.id,
    clientId: 'browser-long-context',
    text: longMessage,
  });
  await wait(async () => {
    const agents = await api(`/api/projects/${project.id}/agents`);
    const state = await api('/api/state');
    return agents.every((agent) => agent.nodeId && state.nodes.some((node) => node.id === agent.nodeId && node.ready));
  }, 'project Agent registration');

  const chromePath =
    process.env.TINA_CHROME_BIN ||
    (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
  chrome = launch(chromePath, [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${path.join(directory, 'chrome')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    // Windows headless Chrome exits with 0x80000003 inside tinad's Job Object
    // when its own sandbox is enabled. This runner loads only its local preview.
    ...(process.platform === 'win32' ? ['--no-sandbox'] : []),
    '--window-size=1440,1000',
    'about:blank',
  ]);
  const target = await wait(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    return targets.find((item) => item.type === 'page');
  }, 'Chrome debugging target');
  cdp = new DevTools(target.webSocketDebuggerUrl);
  await cdp.call('Runtime.enable');
  await cdp.call('Page.enable');
  measurements.nativeReducedMotion = await dom(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url: base });
  await waitDOM(
    () =>
      [...document.querySelectorAll('.projects button')].some((button) => button.textContent === '任务详情浏览器验收'),
    'project selector',
  );
  await click('任务详情浏览器验收', '.projects');
  await waitDOM(
    () => document.querySelector('.card-title')?.textContent === '任务详情居中展示',
    'selected project board',
  );

  const opening = await openCard(demand.title, { inspectOpening: true });
  await dom((time) => {
    window.__acceptOpeningAnimation.currentTime = time;
  }, opening.duration * 0.45);
  await screenshot('opening.png');
  await dom(() => window.__acceptOpeningAnimation.finish());
  await geometry('desktop', 16);
  await screenshot('desktop.png');
  assert.equal(await dom(() => document.body.style.overflow), 'hidden');
  const padding = await dom(() => {
    const rect = document.querySelector('dialog').getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await clickAt(padding.x, padding.y);
  assert.ok(await dom(() => !!document.querySelector('dialog[open]')));
  pass('从所点卡片展开，近全屏浮窗保留边距、四角裁切和静态阴影，点击内部保持打开');

  await click('关闭任务详情', 'dialog');
  await assertClosed(demand.title);
  await openCard(demand.title, { inspectOpening: true });
  await cdp.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await assertClosed(demand.title);
  assert.ok(
    await dom(() => ['idle', 'finished'].includes(window.__acceptOpeningAnimation.playState)),
    'closing during opening stops its animation',
  );
  await openCard(demand.title);
  const outside = await dom(() => {
    const rect = document.querySelector('dialog').getBoundingClientRect();
    return { x: rect.left / 2, y: rect.top + 12 };
  });
  await clickAt(outside.x, outside.y);
  await assertClosed(demand.title);
  pass('X、Esc、点击遮罩均关闭并恢复卡片焦点，动画中关闭会停止动画');

  await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await openCard(demand.title, { inspectOpening: true });
  measurements.reducedMotionOpening = measurements.opening;
  await dom(() => window.__acceptOpeningAnimation.finish());
  await geometry('reducedMotion', 16);
  await click('关闭任务详情', 'dialog');
  await assertClosed(demand.title);
  await cdp.call('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  pass('减少动态效果设置下仍播放本浮窗的卡片展开动画');

  await openCard(demand.title);
  await input('.thread-composer textarea', '居中窗口内发送的验收留言');
  await waitDOM(
    () => !document.querySelector('.thread-composer button[type="submit"]').disabled,
    'message send enabled',
  );
  await click('发送', '.thread-composer');
  await wait(
    async () =>
      (await api(`/api/tasks/${demand.id}/thread?project=${project.id}`)).messages.some(
        (message) => message.text === '居中窗口内发送的验收留言',
      ),
    'Thread message saved',
  );
  await click('拆分任务', 'dialog');
  await wait(
    async () =>
      (await api(`/api/board?project=${project.id}`)).approvals.some((approval) => approval.taskId === demand.id),
    'plan generated',
  );
  await waitDOM(
    () =>
      [...document.querySelectorAll('dialog button')].some(
        (button) => button.textContent === '批准计划' && !button.disabled,
      ),
    'plan approval enabled',
  );
  await click('批准计划', 'dialog');
  const task = await wait(
    async () =>
      (await api(`/api/board?project=${project.id}`)).cards.find(
        (card) => card.kind === 'task' && card.deps.length === 0,
      ),
    'approved execution task',
  );
  await click('关闭任务详情', 'dialog');
  await openCard(task.title);
  await geometry('executionTask', 16);
  await click('开始执行', 'dialog');
  await wait(
    async () =>
      (await api(`/api/board?project=${project.id}`)).cards.find((card) => card.id === task.id)?.status === 'review',
    'execution report ready',
  );
  await waitDOM(
    () => document.querySelector('[aria-label="交付报告"]')?.textContent.includes('离线演示'),
    'report visible',
  );
  await waitDOM(
    () =>
      [...document.querySelectorAll('dialog button')].some(
        (button) => button.textContent === '验收通过' && !button.disabled,
      ),
    'final review enabled',
  );
  await click('验收通过', 'dialog');
  await wait(
    async () =>
      (await api(`/api/board?project=${project.id}`)).cards.find((card) => card.id === task.id)?.status === 'done',
    'final review saved',
  );
  pass('居中窗口内 Thread 留言、计划批准、执行报告与人工终审正常');

  await click('关闭任务详情', 'dialog');
  const reopenProject = async () => {
    await cdp.call('Page.navigate', { url: 'about:blank' });
    await waitDOM(() => location.href === 'about:blank', 'fresh page for cold task load');
    await cdp.call('Page.navigate', { url: base });
    await waitDOM(
      () =>
        [...document.querySelectorAll('.projects button')].some(
          (button) => button.textContent === '任务详情浏览器验收',
        ),
      'project selector after fresh navigation',
    );
    await click('任务详情浏览器验收', '.projects');
    await cardPoint(task.title);
  };
  const checkOpeningFrames = (name, frames, expectedMarker) => {
    assert.ok(frames[0].width < 1400 * 0.9, `${name}: first painted frame starts below full dialog width`);
    for (let index = 1; index < frames.length; index++) {
      assert.ok(
        frames[index].width >= frames[index - 1].width - 2,
        `${name}: no full-size flash before card expansion`,
      );
    }
    assert.ok(
      frames.some((frame) => frame.bodyReady),
      `${name}: complete task content becomes visible`,
    );
    assert.ok(
      frames.every((frame) => !frame.contentVisible || frame.markers[expectedMarker]),
      `${name}: visible content already includes its task Thread`,
    );
  };
  const context = 'flicker-context: ' + Array.from({ length: 36 }, (_, index) => `历史协作 ${index + 1}`).join('\n');
  await api(`/api/tasks/${task.id}/messages`, 'POST', {
    projectId: project.id,
    clientId: 'flicker-context',
    text: context,
  });
  for (const delay of [0, 120, 600]) {
    const control = { delay, requests: 0, completed: 0 };
    threadControls.set(task.id, control);
    await reopenProject();
    await traceOpening(task.title, { context: 'flicker-context:' });
    if (delay === 600) {
      await waitDOM(() => {
        const body = document.querySelector('.detail-body');
        const skeleton = document.querySelector('.detail-skeleton');
        return (
          body?.dataset.ready === 'false' &&
          skeleton &&
          getComputedStyle(skeleton).visibility !== 'hidden' &&
          getComputedStyle(skeleton).opacity !== '0'
        );
      }, 'slow first load shows a stable skeleton after opening');
      const close = await dom(() =>
        document.querySelector('[aria-label="关闭任务详情"]').getBoundingClientRect().toJSON(),
      );
      assert.ok(close.width >= 36 && close.height >= 36, 'close control stays available during slow loading');
      await screenshot('loading-skeleton.png');
    }
    await detailReady();
    const name = `coldThread${delay}`;
    const frames = await finishTrace(name);
    checkOpeningFrames(name, frames, 'context');
    if (delay === 600) {
      assert.ok(
        frames.some((frame) => !frame.bodyReady),
        `${name}: samples content preparation before reveal`,
      );
    }
    if (delay < 280) {
      assert.ok(
        frames.every((frame) => !frame.skeletonVisible),
        `${name}: fast loading never flashes a skeleton`,
      );
    } else {
      assert.ok(
        frames.some((frame) => frame.skeletonVisible),
        `${name}: slow loading provides feedback`,
      );
    }
    if (delay > 0) {
      assert.equal(control.requests, 1, `${name}: pointer prefetch and task load share one in-flight request`);
    } else {
      assert.ok(
        control.requests >= 1 && control.requests <= 2,
        `${name}: completed prefetch permits one background refresh`,
      );
    }
    measurements[`${name}Requests`] = { ...control };
    await click('关闭任务详情', 'dialog');
  }
  pass('0/120/600 ms 首次加载无短暂加载文字或提前报告，快请求无骨架闪现、慢请求有稳定骨架');

  const warmControl = { delay: 800, requests: 0, completed: 0 };
  threadControls.set(task.id, warmControl);
  const freshMarker = 'background-fresh-thread-marker';
  await api(`/api/tasks/${task.id}/messages`, 'POST', {
    projectId: project.id,
    clientId: 'flicker-background-update',
    text: freshMarker,
  });
  await traceOpening(task.title, { context: 'flicker-context:', fresh: freshMarker });
  await waitDOM(
    () => document.querySelector('.task-thread')?.textContent.includes('background-fresh-thread-marker'),
    'cached task continues receiving its background update',
  );
  const warmFrames = await finishTrace('warmThread');
  assert.ok(warmFrames[0].bodyReady && warmFrames[0].markers.context, 'same task immediately reuses loaded Thread');
  assert.ok(
    warmFrames.every((frame) => frame.bodyReady && frame.contentVisible && !frame.skeletonVisible),
    'background refresh retains visible cached content',
  );
  assert.ok(
    warmFrames.some((frame) => !frame.markers.fresh) && warmFrames.some((frame) => frame.markers.fresh),
    'fresh Thread replaces cached data in the background',
  );
  measurements.warmThreadRequests = { ...warmControl };
  await click('关闭任务详情', 'dialog');
  pass('同卡重开从首帧展示已有内容，后台刷新期间不清空并取得新留言');

  const other = await api('/api/cards', 'POST', { projectId: project.id, title: '另一个任务的协作背景' });
  const otherMarker = 'separate-task-thread-marker';
  await api(`/api/tasks/${other.id}/messages`, 'POST', {
    projectId: project.id,
    clientId: 'flicker-other-task',
    text: otherMarker,
  });
  threadControls.set(other.id, { delay: 600, requests: 0, completed: 0 });
  await traceOpening(other.title, { own: otherMarker, foreign: freshMarker });
  await detailReady();
  const otherFrames = await finishTrace('otherTaskThread');
  assert.ok(
    otherFrames.every((frame) => !frame.markers.foreign),
    'task cache never leaks another task history',
  );
  assert.ok(
    otherFrames.some((frame) => frame.bodyReady && frame.markers.own),
    'other task reveals its own history',
  );
  await click('关闭任务详情', 'dialog');
  threadControls.clear();
  pass('切换其他卡片时协作背景独立，不显示上一任务的缓存');

  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openCard(demand.title);
  await dom(() => {
    document.querySelector('.detail-content').scrollTop = 0;
    document.querySelector('[aria-label="关闭任务详情"]').focus({ preventScroll: true });
  });
  const mobile = await geometry('mobile', 8, 12);
  assert.ok(mobile.scrollHeight > mobile.clientHeight, 'long content needs internal scrolling');
  await screenshot('mobile.png');
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 195, y: 500, deltaX: 0, deltaY: 600 });
  await waitDOM(() => document.querySelector('.detail-content').scrollTop > 0, 'detail content internally scrolls');
  assert.equal(await dom(() => window.scrollY), 0, 'background remains stationary');
  const afterScroll = await geometry('mobileScrolled', 8, 12);
  assert.equal(afterScroll.dialogScrollTop, 0, 'outer frame remains stationary');
  assert.ok(Math.abs(afterScroll.closeRect.top - mobile.closeRect.top) <= 1, 'X stays visible while content scrolls');
  await click('关闭任务详情', 'dialog');
  await assertClosed(demand.title);
  pass('390 px 窄屏仅内容区滚动，四角保持完整，X固定可访问，背景不滚动');
  assert.deepEqual(exceptions, [], 'no uncaught browser exceptions');
  pass('浏览器没有未捕获 JavaScript 异常');
} catch (error) {
  failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error.stack);
  if (cdp) {
    try {
      await screenshot('failure.png');
    } catch {
      /* Preserve the original failure when screenshot capture also fails. */
    }
  }
} finally {
  await stopOwnProcesses();
  await writeFile(path.join(directory, 'process.log'), logs);
  await writeFile(
    path.join(outputDirectory, 'browser-result.json'),
    JSON.stringify(
      { passed: !failure, workspace, results, measurements, exceptions, ...(failure ? { failure } : {}) },
      null,
      2,
    ) + '\n',
  );
  console.log(`Browser artifacts: ${outputDirectory}`);
}
