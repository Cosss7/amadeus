import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, freePort, json, response } from './helpers.ts';

test('控制面服务的是构建出来的前端，静态资源可取', async (t) => {
  const env = fixture(t, 'web-assets');
  const control = await env.startControl(await freePort(), ':memory:');
  const index = await (await response(control.base, '/')).text();
  assert.match(index, /<div id="root">/);
  assert.match(index, /<script[^>]+src="\/assets\/[^"]+\.js"/);
  const asset = /src="(\/assets\/[^"]+\.js)"/.exec(index)?.[1];
  assert.ok(asset, '找不到 JS 资源路径');
  const result = await response(control.base, asset);
  assert.equal(result.status, 200, 'JS 资源应当 200');
  assert.ok((await result.text()).length > 1000, 'JS 内容不像是个打包产物');
  assert.match(result.headers.get('content-type') ?? '', /javascript/);
  assert.equal((await json<{ version: string }>(control.base, '/api/state')).version, '0.1.0');
});
