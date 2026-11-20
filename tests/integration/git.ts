import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function gitExecutable(): string {
  let executable = process.env.AMADEUS_GIT_BIN;
  if (executable && !path.isAbsolute(executable))
    throw new Error('AMADEUS_GIT_BIN must be an absolute executable path');
  if (!executable && process.platform === 'win32') {
    const candidate = path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd', 'git.exe');
    if (existsSync(candidate)) executable = candidate;
  }
  return executable || 'git';
}

export function git(directory: string, ...args: string[]): string {
  return execFileSync(gitExecutable(), ['-c', 'core.longpaths=true', '-C', directory, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

export function initializeRepository(directory: string): string {
  mkdirSync(directory, { recursive: true });
  git(directory, 'init', '-q', '--template=');
  git(directory, 'config', 'user.name', 'Amadeus Test');
  git(directory, 'config', 'user.email', 'amadeus-test@example.invalid');
  git(directory, 'config', 'core.autocrlf', 'false');
  const hooks = path.join(directory, '.git', 'disabled-hooks');
  mkdirSync(hooks, { recursive: true });
  git(directory, 'config', 'core.hooksPath', hooks);
  writeFileSync(path.join(directory, 'tracked.txt'), 'committed baseline\n');
  writeFileSync(path.join(directory, '.gitignore'), '.amadeus/\n');
  git(directory, 'add', '-f', 'tracked.txt', '.gitignore');
  git(
    directory,
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Create committed baseline for isolated workspace verification',
  );
  return git(directory, 'rev-parse', 'HEAD');
}
