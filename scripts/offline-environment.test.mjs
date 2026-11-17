import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offlineEnvironment } from './offline-environment.mjs';

test('offline environment handles case variants without changing the caller or unrelated settings', () => {
  const source = Object.freeze({
    TINA_ENGINE: 'dsh',
    tina_engine: 'dsh',
    TINA_DSH_ACCEPTANCE_CONFIG: 'offline-test://must-not-open-config',
    tina_dsh_acceptance_tools: '1',
    TiNa_ReAl_DsH_CoNfIg: 'offline-test://must-not-open-real-config',
    PATH: 'ordinary-system-path',
    LOCALAPPDATA: 'ordinary-runtime-directory',
    TMPDIR: 'ordinary-temp-directory',
    GOCACHE: 'ordinary-go-cache',
    TINA_GIT_BIN: 'ordinary-git-program',
    TINA_CHROME_BIN: 'ordinary-chrome-program',
    TINA_CONTROL_DB: 'ordinary-test-database',
  });
  const result = offlineEnvironment(source);
  assert.deepEqual(result, {
    PATH: source.PATH,
    LOCALAPPDATA: source.LOCALAPPDATA,
    TMPDIR: source.TMPDIR,
    GOCACHE: source.GOCACHE,
    TINA_GIT_BIN: source.TINA_GIT_BIN,
    TINA_CHROME_BIN: source.TINA_CHROME_BIN,
    TINA_CONTROL_DB: source.TINA_CONTROL_DB,
    TINA_ENGINE: 'fake',
  });
  assert.equal(source.TINA_ENGINE, 'dsh');
  assert.equal(source.TINA_DSH_ACCEPTANCE_CONFIG, 'offline-test://must-not-open-config');
  assert.deepEqual(offlineEnvironment(result), result);
});
