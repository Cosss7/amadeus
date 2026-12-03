import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import {
  DEFAULT_ADDR,
  DEFAULT_GIT_BIN,
  DEFAULT_MAX_CONCURRENT,
  loadServerConfig,
  parseLoopbackAddr,
} from './config.ts';

async function withTempDir<A>(fn: (dir: string) => Promise<A>): Promise<A> {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-config-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('ServerConfig', () => {
  it.effect('uses defaults when default .amadeus/config.yaml does not exist', () =>
    Effect.promise(() =>
      withTempDir(async (dir) => {
        const config = await Effect.runPromise(loadServerConfig({ cwd: dir, env: {} }));
        expect(config.configFileExists).toBe(false);
        expect(config.addr).toBe(DEFAULT_ADDR);
        expect(config.host).toBe('127.0.0.1');
        expect(config.port).toBe(7801);
        expect(config.database).toBe(resolve(dir, '.amadeus', 'projects.db'));
        expect(config.execution.maxConcurrent).toBe(DEFAULT_MAX_CONCURRENT);
        expect(config.execution.gitBin).toBe(DEFAULT_GIT_BIN);
        expect(config.execution.workspaceRoot).toBe(resolve(dir, '.amadeus', 'workspaces'));
        expect(config.execution.roots).toContain(resolve(dir));
        expect(config.execution.roots).toContain(resolve(homedir()));
        expect(config.drivers.disableAutoDiscovery).toBe(false);
      }),
    ),
  );

  it.effect('fails clearly when explicit --config file is missing', () =>
    Effect.promise(() =>
      withTempDir(async (dir) => {
        const result = await Effect.runPromise(
          loadServerConfig({ configFile: 'missing.yaml', cwd: dir, env: {} }).pipe(Effect.result),
        );
        expect(result._tag).toBe('Failure');
        if (result._tag === 'Failure') {
          expect(result.failure._tag).toBe('ConfigError');
          expect(result.failure.code).toBe('file_not_found');
          expect(result.failure.file).toBe(resolve(dir, 'missing.yaml'));
        }
      }),
    ),
  );

  it.effect('resolves YAML paths relative to the YAML file directory', () =>
    Effect.promise(() =>
      withTempDir(async (dir) => {
        const cfgDir = join(dir, 'configs', 'nested');
        await mkdir(cfgDir, { recursive: true });
        const cfgFile = join(cfgDir, 'amadeus.yaml');
        await writeFile(
          cfgFile,
          [
            'addr: localhost:7999',
            'database: ../data/amadeus.db',
            'execution:',
            '  roots:',
            '    - ./repos',
            '    - ../shared',
            '  maxConcurrent: 6',
            '  gitBin: git',
            '  workspaceRoot: ./ws',
            'drivers:',
            '  dsh:',
            '    command:',
            '      - node',
            '      - ./scripts/fake-dsh.mjs',
            '    home: ./dsh-home',
            '    profile: sdk',
            '    provider: deepseek-official',
            '  codex:',
            '    command:',
            '      - ./bin/codex',
            '      - app-server',
            '    home: ./codex-home',
            '    networkAccess: true',
          ].join('\n'),
          'utf8',
        );

        const config = await Effect.runPromise(loadServerConfig({ configFile: cfgFile, cwd: dir, env: {} }));
        expect(config.configFileExists).toBe(true);
        expect(config.addr).toBe('localhost:7999');
        expect(config.host).toBe('localhost');
        expect(config.port).toBe(7999);
        expect(config.database).toBe(resolve(cfgDir, '../data/amadeus.db'));
        expect(config.execution.roots).toEqual([resolve(cfgDir, 'repos'), resolve(cfgDir, '../shared')]);
        expect(config.execution.maxConcurrent).toBe(6);
        expect(config.execution.workspaceRoot).toBe(resolve(cfgDir, 'ws'));
        expect(config.drivers.dsh).toEqual({
          command: ['node', resolve(cfgDir, 'scripts/fake-dsh.mjs')],
          home: resolve(cfgDir, 'dsh-home'),
          profile: 'sdk',
          provider: 'deepseek-official',
        });
        expect(config.drivers.codex).toEqual({
          command: [resolve(cfgDir, 'bin/codex'), 'app-server'],
          home: resolve(cfgDir, 'codex-home'),
          networkAccess: true,
        });
      }),
    ),
  );

  it.effect('rejects unknown YAML fields with exact 1-based line numbers', () =>
    Effect.promise(() =>
      withTempDir(async (dir) => {
        const cfgFile = join(dir, 'unknown-root.yaml');
        await writeFile(cfgFile, ['addr: 127.0.0.1:7801', '# comment', 'unknownTopLevel: true'].join('\n'), 'utf8');

        const rootRes = await Effect.runPromise(
          loadServerConfig({ configFile: cfgFile, cwd: dir, env: {} }).pipe(Effect.result),
        );
        expect(rootRes._tag).toBe('Failure');
        if (rootRes._tag === 'Failure') {
          expect(rootRes.failure.code).toBe('unknown_field');
          expect(rootRes.failure.line).toBe(3);
          expect(rootRes.failure.message).toContain('unknownTopLevel');
          expect(rootRes.failure.message).toContain('line 3');
        }

        const nestedFile = join(dir, 'unknown-nested.yaml');
        await writeFile(
          nestedFile,
          [
            'addr: 127.0.0.1:7801',
            'execution:',
            '  maxConcurrent: 2',
            '  bogusExecField: 123',
            'drivers:',
            '  dsh:',
            '    profile: sdk',
          ].join('\n'),
          'utf8',
        );

        const execRes = await Effect.runPromise(
          loadServerConfig({ configFile: nestedFile, cwd: dir, env: {} }).pipe(Effect.result),
        );
        expect(execRes._tag).toBe('Failure');
        if (execRes._tag === 'Failure') {
          expect(execRes.failure.code).toBe('unknown_field');
          expect(execRes.failure.line).toBe(4);
          expect(execRes.failure.message).toContain('execution.bogusExecField');
        }

        const driverFile = join(dir, 'unknown-driver.yaml');
        await writeFile(
          driverFile,
          ['drivers:', '  dsh:', '    profile: sdk', '    extraOption: nope'].join('\n'),
          'utf8',
        );
        const driverRes = await Effect.runPromise(
          loadServerConfig({ configFile: driverFile, cwd: dir, env: {} }).pipe(Effect.result),
        );
        expect(driverRes._tag).toBe('Failure');
        if (driverRes._tag === 'Failure') {
          expect(driverRes.failure.code).toBe('unknown_field');
          expect(driverRes.failure.line).toBe(4);
          expect(driverRes.failure.message).toContain('drivers.dsh.extraOption');
        }
      }),
    ),
  );

  it.effect('applies environment variable overrides with env > YAML > defaults precedence', () =>
    Effect.promise(() =>
      withTempDir(async (dir) => {
        const cfgFile = join(dir, 'config.yaml');
        await writeFile(
          cfgFile,
          [
            'addr: 127.0.0.1:7801',
            'database: yaml.db',
            'execution:',
            '  maxConcurrent: 2',
            'drivers:',
            '  dsh:',
            '    home: ./yaml-dsh',
            '    profile: sdk',
            '  codex:',
            '    home: ./yaml-codex',
          ].join('\n'),
          'utf8',
        );

        const config = await Effect.runPromise(
          loadServerConfig({
            configFile: cfgFile,
            cwd: dir,
            env: {
              AMADEUS_ADDR: '[::1]:0',
              AMADEUS_DB: 'env-override.db',
              AMADEUS_MAX_CONCURRENT: '8',
              AMADEUS_DISABLE_DRIVER_DISCOVERY: '1',
              AMADEUS_DSH_BIN: 'custom/dsh.mjs',
              AMADEUS_DSH_HOME: 'env-dsh-home',
              AMADEUS_DSH_PROFILE: 'custom-sdk',
              AMADEUS_DSH_PROVIDER: 'my-provider',
              CODEX_HOME: 'env-codex-home',
              AMADEUS_WEB_DIR: 'dist/web',
            },
          }),
        );

        expect(config.addr).toBe('[::1]:0');
        expect(config.host).toBe('::1');
        expect(config.port).toBe(0);
        expect(config.database).toBe(resolve(dir, 'env-override.db'));
        expect(config.execution.maxConcurrent).toBe(8);
        expect(config.drivers.disableAutoDiscovery).toBe(true);
        expect(config.drivers.dsh).toEqual({
          command: [process.execPath, resolve(dir, 'custom/dsh.mjs')],
          home: resolve(dir, 'env-dsh-home'),
          profile: 'custom-sdk',
          provider: 'my-provider',
        });
        expect(config.drivers.codex?.home).toBe(resolve(dir, 'env-codex-home'));
        expect(config.webDistDir).toBe(resolve(dir, 'dist/web'));
      }),
    ),
  );

  it.effect('validates loopback addresses strictly and rejects non-loopback hosts', () =>
    Effect.gen(function* () {
      const valid = ['127.0.0.1:7801', '127.0.0.2:0', 'localhost:65535', '[::1]:7801'];
      for (const addr of valid) {
        const res = yield* parseLoopbackAddr(addr).pipe(Effect.result);
        expect(res._tag).toBe('Success');
      }

      const invalid = [
        '0.0.0.0:7801',
        '192.168.1.10:7801',
        'example.com:7801',
        '[::]:7801',
        '[localhost]:7801',
        '[127.0.0.1]:7801',
        '127.0.0.1',
        '127.0.0.1:65536',
        '127.0.0.1:-1',
        '127.0.0.256:7801',
      ];
      for (const addr of invalid) {
        const res = yield* parseLoopbackAddr(addr).pipe(Effect.result);
        expect(res._tag).toBe('Failure');
        if (res._tag === 'Failure') {
          expect(res.failure.code).toBe('invalid_value');
        }
      }

      // Reject overflowing AMADEUS_MAX_CONCURRENT beyond Number.MAX_SAFE_INTEGER
      const overflowRes = yield* loadServerConfig({
        cwd: process.cwd(),
        env: { AMADEUS_MAX_CONCURRENT: '999999999999999999999999' },
      }).pipe(Effect.result);
      expect(overflowRes._tag).toBe('Failure');
      if (overflowRes._tag === 'Failure') {
        expect(overflowRes.failure.code).toBe('invalid_value');
      }
    }),
  );
});
