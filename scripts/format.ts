import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const IGNORE_PATHS = [resolve(ROOT, '.gitignore'), resolve(ROOT, '.prettierignore')];

const mode = process.argv[2];
if ((mode !== '--write' && mode !== '--check') || process.argv.length !== 3) {
  console.error('Usage: node scripts/format.ts --write|--check');
  process.exit(1);
}

function listFiles(): string[] {
  const result = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr || `git ls-files exited with ${result.status}`);
  }
  return [...new Set(result.stdout.split('\0').filter(Boolean))];
}

let checked = 0;
let changed = 0;
let failed = false;

for (const filepath of listFiles()) {
  const fullPath = resolve(ROOT, filepath);
  if (!existsSync(fullPath) || !lstatSync(fullPath).isFile()) continue;
  try {
    const info = await prettier.getFileInfo(fullPath, { ignorePath: IGNORE_PATHS });
    if (info.ignored || !info.inferredParser) continue;
    const source = readFileSync(fullPath, 'utf8');
    const config = await prettier.resolveConfig(fullPath);
    const formatted = await prettier.format(source, { ...config, filepath: fullPath });
    checked++;
    if (source === formatted) continue;
    changed++;
    if (mode === '--write') {
      writeFileSync(fullPath, formatted);
      console.log(`Formatted ${filepath}`);
    } else {
      console.error(`Needs formatting: ${filepath}`);
    }
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${filepath}: ${message}`);
  }
}

if (failed || (changed > 0 && mode !== '--write')) {
  if (mode !== '--write' && changed > 0) {
    console.error('Run pnpm format.');
  }
  process.exitCode = 1;
} else {
  console.log(`Formatting passed (${checked} files${mode === '--write' ? `, ${changed} updated` : ''}).`);
}
