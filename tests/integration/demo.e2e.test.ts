import { isAbsolute, join, relative, resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { offlineEnvironment } from '../../packages/server/src/index.ts';
import { REPO_ROOT, removeDirSafe, runCli, spawnCli } from './helpers.ts';

function isStrictlyInsideBuildDir(candidatePath: string): boolean {
  const buildRoot = resolve(REPO_ROOT, '.build');
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(buildRoot, resolvedCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

describe('E2E Offline Demo CLI (`amadeus demo`)', () => {
  it(
    'runs `node apps/cli/src/main.ts demo` end-to-end under offlineEnvironment() and exits 0',
    { timeout: 65_000 },
    async () => {
      const baseEnv = offlineEnvironment();
      const proc = spawnCli(['demo'], { env: baseEnv });
      try {
        const result = await proc.waitForExit(50_000);

        const wsMatch = /\[demo\] Workspace:\s*(.+)/.exec(result.stdout);
        const demoDir = wsMatch?.[1]?.trim();

        expect(result.code, `amadeus demo failed:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
        expect(demoDir, `expected demo workspace path in stdout:\n${result.stdout}`).toBeTruthy();
        expect(isStrictlyInsideBuildDir(demoDir!)).toBe(true);
        expect(result.stdout).toContain('[demo] Health OK:');
        expect(result.stdout).toContain('[demo] Configured RouterAgent');
        expect(result.stdout).toContain('[demo] Project directory ready:');
        expect(result.stdout).toContain('[demo] Turn 1 completed');
        expect(result.stdout).toContain('[demo] Turn 2 resumed');
        expect(result.stdout).toContain('[demo] Offline demo succeeded.');
        expect(result.stdout).toContain('Stopped Amadeus at');
      } finally {
        await proc.stop().catch(() => {});

        const out = proc.stdout();
        const wsMatch = /\[demo\] Workspace:\s*(.+)/.exec(out);
        const demoDir = wsMatch?.[1]?.trim();
        const addrMatch = /\[demo\] Starting Amadeus daemon on http:\/\/([^\s.]+(?:\.[^\s.]+)*:\d+)/.exec(out);
        const addr = addrMatch?.[1]?.trim();

        if (demoDir !== undefined && addr !== undefined && !out.includes('Stopped Amadeus at')) {
          await runCli(['down', '--addr', addr], {
            env: {
              ...baseEnv,
              AMADEUS_STATE_DIR: join(demoDir, 'state'),
            },
            timeoutMs: 10_000,
          }).catch(() => {});
        }

        if (demoDir !== undefined && isStrictlyInsideBuildDir(demoDir)) {
          await removeDirSafe(demoDir);
        }
      }
    },
  );
});
