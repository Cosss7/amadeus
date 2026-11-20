export function offlineEnvironment(source = process.env) {
  const environment = {};
  for (const [key, value] of Object.entries(source)) {
    const name = key.toUpperCase();
    if (
      name === 'DSH_HOME' ||
      name === 'AMADEUS_ENGINE' ||
      name === 'AMADEUS_CONTROL_ADDR' ||
      name === 'AMADEUS_WITH_NODE' ||
      name === 'AMADEUS_WORK_DIR' ||
      name.startsWith('AMADEUS_DSH_') ||
      name.startsWith('AMADEUS_NODE_') ||
      name.startsWith('AMADEUS_REAL_')
    )
      continue;
    environment[key] = value;
  }
  environment.AMADEUS_ENGINE = 'fake';
  return environment;
}
