const DISABLE_DRIVER_DISCOVERY = 'AMADEUS_DISABLE_DRIVER_DISCOVERY';

export function offlineEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { [DISABLE_DRIVER_DISCOVERY]: '1' };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) {
      continue;
    }
    const name = key.toUpperCase();
    if (
      name === DISABLE_DRIVER_DISCOVERY ||
      name === 'AMADEUS_ENABLE_FAKE_DRIVER' ||
      name === 'DSH_HOME' ||
      name === 'CODEX_HOME' ||
      name === 'AMADEUS_ADDR' ||
      name === 'AMADEUS_DB' ||
      name === 'AMADEUS_WEB_DIR' ||
      name === 'AMADEUS_STATE_DIR' ||
      name === 'AMADEUS_MAX_CONCURRENT' ||
      name === 'AMADEUS_CONTROL_ADDR' ||
      name === 'AMADEUS_WITH_NODE' ||
      name === 'AMADEUS_WORK_DIR' ||
      name.startsWith('AMADEUS_DSH_') ||
      name.startsWith('AMADEUS_NODE_') ||
      name.startsWith('AMADEUS_REAL_')
    ) {
      continue;
    }
    environment[key] = value;
  }
  return environment;
}
