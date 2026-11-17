export function offlineEnvironment(source = process.env) {
  const environment = {};
  for (const [key, value] of Object.entries(source)) {
    const name = key.toUpperCase();
    if (name === 'AMADEUS_ENGINE' || name.startsWith('AMADEUS_DSH_') || name.startsWith('AMADEUS_REAL_')) continue;
    environment[key] = value;
  }
  environment.AMADEUS_ENGINE = 'fake';
  return environment;
}
