import type { ModelOption } from '@amadeus/contract';
import { DriverError, type ProcessSupervisor } from '@amadeus/execution';
import { Effect, Option, Predicate } from 'effect';
import { makeStdioJsonRpcClient, type StdioJsonRpcClient } from '../json-rpc.ts';
import type { ResolvedCodexOptions } from './config.ts';

export interface CodexModelCatalog {
  readonly defaultModel: string;
  readonly models: readonly ModelOption[];
}

export const EMPTY_CODEX_CATALOG: CodexModelCatalog = {
  defaultModel: '',
  models: [],
};

export const initializeCodexRpc = Effect.fn('Codex.initializeRpc')(function* (
  client: StdioJsonRpcClient,
  experimentalApi: boolean,
  timeoutMs: number,
) {
  const params: Record<string, unknown> = {
    clientInfo: { name: 'amadeus', title: 'Amadeus', version: '1' },
    ...(experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
  };
  yield* client.request('initialize', params, timeoutMs);
  yield* client.notify('initialized');
});

export const validateCodexReasoningEffort = Effect.fn('CodexModels.validateReasoningEffort')(function* (
  catalog: CodexModelCatalog,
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

export const discoverCodexCatalog = (
  supervisor: ProcessSupervisor['Service'],
  options: ResolvedCodexOptions,
): Effect.Effect<CodexModelCatalog> => {
  const command0 = options.command[0];
  if (command0 === undefined || command0.length === 0) {
    return Effect.succeed(EMPTY_CODEX_CATALOG);
  }

  return Effect.scoped(
    Effect.gen(function* () {
      const childEnv: NodeJS.ProcessEnv = {
        ...options.env,
        ...(options.home.length > 0 ? { CODEX_HOME: options.home } : {}),
      };

      const proc = yield* supervisor.spawn({
        command: command0,
        args: options.command.slice(1),
        env: childEnv,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const client = yield* makeStdioJsonRpcClient(proc, {
        includeJsonRpcVersion: false,
        ignoreMalformedLines: false,
      });

      yield* initializeCodexRpc(client, false, options.discoveryTimeoutMs);

      const seenModels = new Set<string>();
      const seenCursors = new Set<string>();
      const models: Array<ModelOption> = [];
      let catalogDefault = '';
      let cursor: string | undefined;

      while (true) {
        const params: Record<string, unknown> = {
          limit: 100,
          includeHidden: false,
          ...(cursor !== undefined ? { cursor } : {}),
        };
        const page = yield* client.request('model/list', params, options.discoveryTimeoutMs);
        if (!Predicate.isObject(page) || Array.isArray(page)) {
          break;
        }
        const pageRec = page as Record<string, unknown>;
        const data = Array.isArray(pageRec['data']) ? pageRec['data'] : [];

        for (const rawModel of data) {
          if (!Predicate.isObject(rawModel) || Array.isArray(rawModel)) {
            continue;
          }
          const rec = rawModel as Record<string, unknown>;
          const hidden = rec['hidden'] === true;
          const modelId = typeof rec['model'] === 'string' ? rec['model'].trim() : '';
          if (hidden || modelId.length === 0 || seenModels.has(modelId)) {
            continue;
          }
          seenModels.add(modelId);
          if (rec['isDefault'] === true && catalogDefault.length === 0) {
            catalogDefault = modelId;
          }

          const rawEfforts = Array.isArray(rec['supportedReasoningEfforts']) ? rec['supportedReasoningEfforts'] : [];
          const efforts: Array<string> = [];
          for (const rawEffort of rawEfforts) {
            if (!Predicate.isObject(rawEffort) || Array.isArray(rawEffort)) {
              continue;
            }
            const effortVal = (rawEffort as Record<string, unknown>)['reasoningEffort'];
            if (typeof effortVal === 'string' && effortVal.trim().length > 0 && !efforts.includes(effortVal.trim())) {
              efforts.push(effortVal.trim());
            }
          }
          models.push({ id: modelId, reasoningEfforts: efforts });
        }

        const nextCursor = typeof pageRec['nextCursor'] === 'string' ? pageRec['nextCursor'] : '';
        if (nextCursor.length === 0) {
          break;
        }
        if (seenCursors.has(nextCursor)) {
          return EMPTY_CODEX_CATALOG;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      let defaultModel = '';
      const configResp = yield* client.request('config/read', {}, options.discoveryTimeoutMs).pipe(Effect.option);
      if (Option.isSome(configResp) && Predicate.isObject(configResp.value) && !Array.isArray(configResp.value)) {
        const cfg = (configResp.value as Record<string, unknown>)['config'];
        if (Predicate.isObject(cfg) && !Array.isArray(cfg)) {
          const modelVal = (cfg as Record<string, unknown>)['model'];
          if (typeof modelVal === 'string') {
            defaultModel = modelVal.trim();
          }
        }
      }

      if (defaultModel.length === 0) {
        defaultModel = catalogDefault.length > 0 ? catalogDefault : (models[0]?.id ?? '');
      }

      yield* client.closeStdin;

      return {
        defaultModel,
        models,
      };
    }),
  ).pipe(
    Effect.timeoutOption(`${Math.max(100, options.discoveryTimeoutMs)} millis`),
    Effect.map((opt) => (Option.isSome(opt) ? opt.value : EMPTY_CODEX_CATALOG)),
    Effect.catch(() => Effect.succeed(EMPTY_CODEX_CATALOG)),
  );
};
