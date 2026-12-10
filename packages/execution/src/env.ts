export function mergeProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const caseInsensitive = process.platform === 'win32';
  const keyMap = new Map<string, string>();

  const setKey = (key: string, value: string | undefined) => {
    if (value === undefined) {
      return;
    }
    if (caseInsensitive) {
      const lower = key.toLowerCase();
      const existingKey = keyMap.get(lower);
      if (existingKey !== undefined && existingKey !== key) {
        delete result[existingKey];
      }
      const canonicalKey = existingKey ?? key;
      keyMap.set(lower, canonicalKey);
      result[canonicalKey] = value;
    } else {
      result[key] = value;
    }
  };

  for (const [key, value] of Object.entries(baseEnv)) {
    setKey(key, value);
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      setKey(key, value);
    }
  }

  return result;
}
