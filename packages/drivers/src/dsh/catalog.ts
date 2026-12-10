import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelOption } from '@amadeus/contract';
import { DriverError, type ProcessSupervisor } from '@amadeus/execution';
import { Clock, Effect, Predicate } from 'effect';
import { DSH_OFFICIAL_PROVIDER, DSH_SDK_FALLBACK_MODEL, type ResolvedDshOptions } from './config.ts';
import { discoverDshProfiles, isSelectableDshProfile } from './profiles.ts';

const ASSETS_DIR = fileURLToPath(new URL('../../assets/dsh/', import.meta.url));
let cachedCatalogPlugin: Buffer | undefined;

function loadDshCatalogPluginAsset(): Buffer {
  cachedCatalogPlugin ??= readFileSync(join(ASSETS_DIR, 'catalog.mjs'));
  return cachedCatalogPlugin;
}

const NANOS_PER_MILLI = 1_000_000n;
const CATALOG_POLL_INTERVAL_MS = 25;

export interface DshModelCatalog {
  readonly provider: string;
  readonly defaultModel: string;
  readonly models: readonly ModelOption[];
}

export const EMPTY_DSH_CATALOG: DshModelCatalog = {
  provider: '',
  defaultModel: '',
  models: [],
};

export interface DshDiscoveredCatalogs {
  readonly profiles: readonly string[];
  readonly byProfile: ReadonlyMap<string, DshModelCatalog>;
}

export function resolveDshExecutionProvider(catalog: DshModelCatalog, configuredProvider: string): string {
  if (configuredProvider.trim().length > 0) {
    return configuredProvider.trim();
  }
  if (catalog.provider.trim().length > 0) {
    return catalog.provider.trim();
  }
  return DSH_OFFICIAL_PROVIDER;
}

export const resolveDshExecutionModel = Effect.fn('DshCatalog.resolveExecutionModel')(function* (
  catalog: DshModelCatalog,
  selectedModel: string | undefined,
  provider: string,
): Effect.fn.Return<string, DriverError> {
  if (selectedModel !== undefined && selectedModel.trim().length > 0) {
    return selectedModel.trim();
  }
  if (catalog.defaultModel.trim().length > 0) {
    return catalog.defaultModel.trim();
  }
  const firstModel = catalog.models[0]?.id;
  if (firstModel !== undefined && firstModel.trim().length > 0) {
    return firstModel.trim();
  }
  if (provider === DSH_OFFICIAL_PROVIDER) {
    return DSH_SDK_FALLBACK_MODEL;
  }
  return yield* new DriverError({
    code: 'invalid_config',
    phase: 'prepare',
    message: `dsh did not report a default model for provider "${provider}"; select an explicit model when registering the Agent`,
  });
});

export const validateDshReasoningEffort = Effect.fn('DshCatalog.validateReasoningEffort')(function* (
  catalog: DshModelCatalog,
  model: string | undefined,
  reasoningEffort: string | undefined,
): Effect.fn.Return<void, DriverError> {
  if (reasoningEffort === undefined || reasoningEffort.trim().length === 0) {
    return;
  }
  const effectiveModel = model !== undefined && model.trim().length > 0 ? model.trim() : catalog.defaultModel;
  for (const entry of catalog.models) {
    if (entry.id === effectiveModel && !entry.reasoningEfforts.includes(reasoningEffort)) {
      return yield* new DriverError({
        code: 'invalid_config',
        phase: 'prepare',
        message: '所选模型不支持此推理强度',
      });
    }
  }
});

function parseCatalogJson(raw: string): DshModelCatalog | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const provider = typeof record['provider'] === 'string' ? record['provider'].trim() : '';
  const rawModels = Array.isArray(record['models']) ? record['models'] : [];
  const models: Array<ModelOption> = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    if (!Predicate.isObject(item) || Array.isArray(item)) {
      continue;
    }
    const itemRecord = item as Record<string, unknown>;
    const id = typeof itemRecord['id'] === 'string' ? itemRecord['id'].trim() : '';
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const rawEfforts = Array.isArray(itemRecord['reasoningEfforts']) ? itemRecord['reasoningEfforts'] : [];
    const efforts: Array<string> = [];
    for (const effort of rawEfforts) {
      if (typeof effort === 'string' && effort.trim().length > 0 && !efforts.includes(effort.trim())) {
        efforts.push(effort.trim());
      }
    }
    models.push({ id, reasoningEfforts: efforts });
  }

  let defaultModel = typeof record['defaultModel'] === 'string' ? record['defaultModel'].trim() : '';
  if (defaultModel.length === 0 && models.length > 0) {
    defaultModel = models[0]!.id;
  }

  return { provider, defaultModel, models };
}

function toPosixPath(filePath: string): string {
  return sep === '/' ? filePath : filePath.split(sep).join('/');
}

const discoverSingleDshProfile = (
  supervisor: ProcessSupervisor['Service'],
  options: ResolvedDshOptions,
  profile: string,
): Effect.Effect<DshModelCatalog> =>
  Effect.scoped(
    Effect.gen(function* () {
      const command0 = options.command[0];
      if (command0 === undefined || command0.length === 0) {
        return EMPTY_DSH_CATALOG;
      }

      const scratchDir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), 'amadeus-dsh-catalog-')),
          catch: () => undefined,
        }),
        (dir) =>
          Effect.tryPromise({
            try: () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
            catch: () => undefined,
          }).pipe(Effect.ignore),
      );

      const pluginPath = join(scratchDir, 'catalog.mjs');
      const patchPath = join(scratchDir, 'catalog.yml');
      const resultFile = join(scratchDir, 'result.json');

      yield* Effect.tryPromise({
        try: async () => {
          await writeFile(pluginPath, loadDshCatalogPluginAsset(), { mode: 0o600 });
          const patchContent = `- insert:\n    - id: amadeus-model-catalog\n      name: ${JSON.stringify(toPosixPath(pluginPath))}\n`;
          await writeFile(patchPath, patchContent, { mode: 0o600 });
        },
        catch: () => undefined,
      });

      const procEnv: NodeJS.ProcessEnv = {
        ...options.env,
        AMADEUS_DSH_CATALOG_PROVIDER: options.provider,
        DSH_TELEMETRY_DISABLED: '1',
        DSH_HOME: options.home,
        AMADEUS_DSH_CATALOG_FILE: resultFile,
      };

      const proc = yield* supervisor.spawn({
        command: command0,
        args: [...options.command.slice(1), '--profile', profile, '--patch', patchPath],
        cwd: scratchDir,
        env: procEnv,
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      });

      const startNanos = yield* Clock.monotonicTimeNanos;
      const deadlineNanos = startNanos + BigInt(Math.max(100, options.catalogTimeoutMs)) * NANOS_PER_MILLI;
      let processExited = false;

      // Track process exit without blocking polling loop.
      const exitProbe = proc.exit.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            processExited = true;
          }),
        ),
        Effect.ignore,
      );
      yield* Effect.forkScoped(exitProbe);

      while (true) {
        const rawOpt = yield* Effect.tryPromise({
          try: () => readFile(resultFile, 'utf8'),
          catch: () => undefined,
        }).pipe(Effect.option);

        if (rawOpt._tag === 'Some') {
          const parsed = parseCatalogJson(rawOpt.value);
          if (parsed !== undefined) {
            return parsed;
          }
        }

        if (processExited) {
          // One final read in case the file was atomically renamed right as the process exited.
          const finalRead = yield* Effect.tryPromise({
            try: () => readFile(resultFile, 'utf8'),
            catch: () => undefined,
          }).pipe(Effect.option);
          if (finalRead._tag === 'Some') {
            const parsed = parseCatalogJson(finalRead.value);
            if (parsed !== undefined) {
              return parsed;
            }
          }
          return EMPTY_DSH_CATALOG;
        }

        const now = yield* Clock.monotonicTimeNanos;
        if (now >= deadlineNanos) {
          return EMPTY_DSH_CATALOG;
        }

        yield* Effect.sleep(`${CATALOG_POLL_INTERVAL_MS} millis`);
      }
    }),
  ).pipe(Effect.catch(() => Effect.succeed(EMPTY_DSH_CATALOG)));

export const discoverDshCatalogs = Effect.fn('DshCatalog.discoverAll')(function* (
  supervisor: ProcessSupervisor['Service'],
  options: ResolvedDshOptions,
): Effect.fn.Return<DshDiscoveredCatalogs> {
  const profiles = discoverDshProfiles(options.home, options.profile);
  if (options.command.length === 0) {
    return {
      profiles,
      byProfile: new Map<string, DshModelCatalog>(),
    };
  }

  const jobs: Array<string> = [];
  if (isSelectableDshProfile(options.profile)) {
    jobs.push(options.profile);
  }
  for (const profile of profiles) {
    if (profile !== options.profile) {
      jobs.push(profile);
    }
  }

  const results = yield* Effect.all(
    jobs.map((profile) =>
      discoverSingleDshProfile(supervisor, options, profile).pipe(Effect.map((catalog) => ({ profile, catalog }))),
    ),
    { concurrency: 3 },
  );

  const byProfile = new Map<string, DshModelCatalog>();
  for (const { profile, catalog } of results) {
    byProfile.set(profile, catalog);
  }

  return {
    profiles,
    byProfile,
  };
});
