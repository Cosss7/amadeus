import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DriverError } from '@amadeus/execution';
import { Effect, Scope } from 'effect';
import { DSH_ROUTER_PROFILE_NAME } from './profiles.ts';

const ASSETS_DIR = fileURLToPath(new URL('../../assets/dsh/', import.meta.url));

let cachedRouterPatch: Buffer | undefined;
let cachedRouterTool: Buffer | undefined;
let cachedCatalogPlugin: Buffer | undefined;

export function loadDshRouterPatchAsset(): Buffer {
  cachedRouterPatch ??= readFileSync(join(ASSETS_DIR, 'router.cordis.patch.yml'));
  return cachedRouterPatch;
}

export function loadDshRouterToolAsset(): Buffer {
  cachedRouterTool ??= readFileSync(join(ASSETS_DIR, 'router-tool.mjs'));
  return cachedRouterTool;
}

export function loadDshCatalogPluginAsset(): Buffer {
  cachedCatalogPlugin ??= readFileSync(join(ASSETS_DIR, 'catalog.mjs'));
  return cachedCatalogPlugin;
}

export interface ScopedDshRouterHome {
  readonly home: string;
  readonly historyRoot: string;
  readonly readyFile: string;
  readonly invocationFile?: string | undefined;
}

export interface CreateRouterHomeOptions {
  readonly parentDir?: string | undefined;
  readonly historyRoot?: string | undefined;
  readonly toolCredential?: string | undefined;
}

const ROUTER_PROFILE_PACKAGE_JSON = JSON.stringify({
  name: DSH_ROUTER_PROFILE_NAME,
  private: true,
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-sdk-minimal'],
    },
  },
});

function getErrnoCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export async function createRouterHomeDirectory(
  baseHome: string,
  options?: CreateRouterHomeOptions,
): Promise<ScopedDshRouterHome> {
  const historyRoot = options?.historyRoot ?? join(baseHome, DSH_ROUTER_PROFILE_NAME, 'sessions');
  await mkdir(historyRoot, { recursive: true, mode: 0o700 });

  const parent = options?.parentDir ?? tmpdir();
  const launchHome = await mkdtemp(join(parent, 'amadeus-router-dsh-'));

  try {
    // Copy native credential files into the isolated temp home so dsh can migrate/read them safely.
    for (const filename of ['.env', '.credentials.yaml']) {
      let data: Buffer;
      try {
        data = await readFile(join(baseHome, filename));
      } catch (cause) {
        if (getErrnoCode(cause) === 'ENOENT') {
          continue;
        }
        throw cause;
      }
      await writeFile(join(launchHome, filename), data, { mode: 0o600 });
    }

    const profileDir = join(launchHome, 'profiles', DSH_ROUTER_PROFILE_NAME);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });

    await writeFile(join(profileDir, 'package.json'), ROUTER_PROFILE_PACKAGE_JSON, { mode: 0o600 });
    await writeFile(join(profileDir, 'cordis.patch.yml'), loadDshRouterPatchAsset(), { mode: 0o600 });
    await writeFile(join(profileDir, 'router-tool.mjs'), loadDshRouterToolAsset(), { mode: 0o600 });

    let invocationFile: string | undefined;
    if (options?.toolCredential !== undefined) {
      invocationFile = join(launchHome, 'invocation.json');
      await writeFile(invocationFile, JSON.stringify({ credential: options.toolCredential }), { mode: 0o600 });
    }

    return {
      home: launchHome,
      historyRoot,
      readyFile: join(launchHome, 'ready'),
      ...(invocationFile !== undefined ? { invocationFile } : {}),
    };
  } catch (cause) {
    await rm(launchHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    throw cause;
  }
}

export const acquireScopedDshRouterHome = Effect.fn('DshRouter.acquireScopedHome')(function* (
  baseHome: string,
  options?: CreateRouterHomeOptions,
): Effect.fn.Return<ScopedDshRouterHome, DriverError, Scope.Scope> {
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => createRouterHomeDirectory(baseHome, options),
      catch: (cause) =>
        new DriverError({
          code: 'session_open_failed',
          phase: 'prepare',
          message: `Failed to prepare isolated dsh Christina home: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    }),
    (routerHome) =>
      Effect.tryPromise({
        try: () => rm(routerHome.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
        catch: () => undefined,
      }).pipe(Effect.ignore),
  );
});
