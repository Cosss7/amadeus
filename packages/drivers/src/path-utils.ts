import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, posix, resolve } from 'node:path';
import { findWindowsExecutable, getWin32SpawnableExts } from '@amadeus/execution';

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

function isPosixExecutableFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) {
      return false;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getPathEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === 'PATH' && typeof value === 'string') {
        return value;
      }
    }
    return '';
  }
  return env['PATH'] ?? '';
}

export function getPathExtEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): readonly string[] {
  if (platform !== 'win32') {
    return [''];
  }
  return getWin32SpawnableExts(env);
}

export function lookPath(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly isFile?: ((filePath: string) => boolean) | undefined;
  },
): string | undefined {
  const trimmed = executable.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const platform = options?.platform ?? process.platform;
  if (platform === 'win32') {
    return findWindowsExecutable(trimmed, env, { isFile: options?.isFile });
  }

  const isExecutable = options?.isFile ?? isPosixExecutableFile;
  if (hasPathSeparator(trimmed)) {
    return isExecutable(trimmed) ? trimmed : undefined;
  }

  const pathValue = getPathEnv(env, platform);
  if (pathValue.length === 0) {
    return undefined;
  }

  const dirs = pathValue.split(':').filter((dir) => dir.trim().length > 0);
  for (const rawDir of dirs) {
    const dir = rawDir.trim();
    const candidate = posix.join(dir, trimmed);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  return undefined;
}
