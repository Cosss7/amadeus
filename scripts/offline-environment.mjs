export function offlineEnvironment(source = process.env) {
  const environment = {};
  for (const [key, value] of Object.entries(source)) {
    const name = key.toUpperCase();
    if (name === 'TINA_ENGINE' || name.startsWith('TINA_DSH_') || name.startsWith('TINA_REAL_')) continue;
    environment[key] = value;
  }
  environment.TINA_ENGINE = 'fake';
  return environment;
}
