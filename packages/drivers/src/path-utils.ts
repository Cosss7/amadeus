import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

export function resolveConfiguredPath(baseDir: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  return isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed);
}

export function resolveConfiguredExecutable(baseDir: string, executable: string): string {
  const trimmed = executable.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (hasPathSeparator(trimmed)) {
    return resolveConfiguredPath(baseDir, trimmed);
  }
  return trimmed;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) {
      return false;
    }
    if (process.platform === 'win32') {
      return true;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getPathEnv(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === 'PATH' && typeof value === 'string') {
        return value;
      }
    }
    return '';
  }
  return env['PATH'] ?? '';
}

export function getPathExtEnv(env: NodeJS.ProcessEnv): readonly string[] {
  if (process.platform !== 'win32') {
    return [''];
  }
  let raw = '.COM;.EXE;.BAT;.CMD';
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'PATHEXT' && typeof value === 'string' && value.trim().length > 0) {
      raw = value;
      break;
    }
  }
  return raw
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0);
}

export function lookPath(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly exactWindowsName?: boolean | undefined },
): string | undefined {
  const trimmed = executable.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (hasPathSeparator(trimmed)) {
    if (isExecutableFile(trimmed)) {
      return trimmed;
    }
    if (process.platform === 'win32' && !options?.exactWindowsName) {
      for (const ext of getPathExtEnv(env)) {
        const candidate = `${trimmed}${ext}`;
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  const pathValue = getPathEnv(env);
  if (pathValue.length === 0) {
    return undefined;
  }

  const dirs = pathValue.split(delimiter).filter((dir) => dir.trim().length > 0);
  const exts = process.platform === 'win32' ? (options?.exactWindowsName ? [''] : ['', ...getPathExtEnv(env)]) : [''];

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (process.platform === 'win32' && options?.exactWindowsName && !isAbsolute(dir)) {
      continue;
    }
    for (const ext of exts) {
      const candidate = join(dir, `${trimmed}${ext}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}
