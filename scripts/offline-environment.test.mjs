import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offlineEnvironment } from './offline-environment.ts';

test('offline environment handles case variants without changing the caller or unrelated settings', () => {
  const source = Object.freeze({
    AMADEUS_DSH_BIN: 'offline-test://must-not-launch-dsh',
    AMADEUS_DSH_ACCEPTANCE_CONFIG: 'offline-test://must-not-open-config',
    amadeus_dsh_acceptance_tools: '1',
    AmAdEuS_ReAl_DsH_CoNfIg: 'offline-test://must-not-open-real-config',
    dsh_home: 'offline-test://must-not-use-desktop-home',
    amadeus_addr: 'offline-test://must-not-use-deployment-address',
    AMADEUS_DB: 'offline-test://must-not-open-deployment-database',
    AMADEUS_MAX_CONCURRENT: 'offline-test://must-not-use-deployment-concurrency',
    AMADEUS_CONTROL_ADDR: 'offline-test://must-not-use-configured-address',
    AMADEUS_NODE_DB: 'offline-test://must-not-use-configured-journal',
    AMADEUS_WORK_DIR: 'offline-test://must-not-use-configured-root',
    AMADEUS_WITH_NODE: 'false',
    amadeus_disable_driver_discovery: '0',
    PATH: 'ordinary-system-path',
    LOCALAPPDATA: 'ordinary-runtime-directory',
    TMPDIR: 'ordinary-temp-directory',
    GOCACHE: 'ordinary-go-cache',
    AMADEUS_GIT_BIN: 'ordinary-git-program',
    AMADEUS_CHROME_BIN: 'ordinary-chrome-program',
    AMADEUS_CONTROL_DB: 'ordinary-test-database',
  });
  const result = offlineEnvironment(source);
  assert.deepEqual(result, {
    AMADEUS_DISABLE_DRIVER_DISCOVERY: '1',
    PATH: source.PATH,
    LOCALAPPDATA: source.LOCALAPPDATA,
    TMPDIR: source.TMPDIR,
    GOCACHE: source.GOCACHE,
    AMADEUS_GIT_BIN: source.AMADEUS_GIT_BIN,
    AMADEUS_CHROME_BIN: source.AMADEUS_CHROME_BIN,
    AMADEUS_CONTROL_DB: source.AMADEUS_CONTROL_DB,
  });
  assert.equal(source.AMADEUS_DSH_BIN, 'offline-test://must-not-launch-dsh');
  assert.equal(source.AMADEUS_DSH_ACCEPTANCE_CONFIG, 'offline-test://must-not-open-config');
  assert.deepEqual(offlineEnvironment(result), result);
});
