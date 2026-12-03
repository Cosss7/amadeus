import {
  BadRequestError,
  ConflictError,
  DriverUnavailableError,
  type AgentExecutionConfig,
  type AgentView,
  type CreateAgentInput,
  type ProjectView,
  type RouterAgentView,
  type StateView,
} from '@amadeus/contract';
import type { DriverError, DriverRegistry } from '@amadeus/execution';
import { Effect } from 'effect';
import type { AmadeusDb } from './db/transactor.ts';
import {
  isSameExecutionConfig,
  isValidAgentName,
  newAgentId,
  normalizeExecutionConfig,
  normalizeUnicodeNameKey,
  nowIso,
} from './ids.ts';
import {
  buildProjectViewTx,
  hasActiveRouterWorkOrUnreleasedRunTx,
  loadRouterConfigTx,
  requireRouterConfigTx,
  toAgentView,
  toRouterAgentView,
  toRouterExecutionConfig,
  type ProjectRow,
  type RegisteredAgentRow,
} from './internal/store.ts';

function mapDriverValidationError(error: DriverError): BadRequestError | DriverUnavailableError {
  if (error.code === 'driver_unavailable') {
    return new DriverUnavailableError({ message: error.message });
  }
  return new BadRequestError({ message: error.message });
}

export interface AgentsOperations {
  readonly listAgents: () => Effect.Effect<ReadonlyArray<AgentView>>;
  readonly createAgent: (
    input: CreateAgentInput,
  ) => Effect.Effect<AgentView, BadRequestError | ConflictError | DriverUnavailableError>;
  readonly getRouterAgent: () => Effect.Effect<RouterAgentView>;
  readonly requireRouterAgent: () => Effect.Effect<
    RouterAgentView,
    import('@amadeus/contract').RouterAgentRequiredError
  >;
  readonly setRouterAgent: (
    config: AgentExecutionConfig,
  ) => Effect.Effect<RouterAgentView, BadRequestError | ConflictError | DriverUnavailableError>;
  readonly getState: () => Effect.Effect<StateView>;
}

export function makeAgentsOperations(
  db: AmadeusDb['Service'],
  driverRegistry: DriverRegistry['Service'],
): AgentsOperations {
  const listAgents = Effect.fn('Agents.listAgents')(function* () {
    const rows = yield* db.sql<RegisteredAgentRow>`
      SELECT id, name, driver_id, model, options_json, created_at
      FROM registered_agents
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
    return rows.map(toAgentView);
  });

  const createAgent = Effect.fn('Agents.createAgent')(function* (input: CreateAgentInput) {
    const trimmedName = input.name.trim().normalize('NFC');
    if (trimmedName.length === 0) {
      return yield* new BadRequestError({ message: 'Agent name cannot be empty' });
    }
    if (!isValidAgentName(trimmedName)) {
      return yield* new BadRequestError({
        message: `Agent name "${trimmedName}" contains invalid characters; use letters, numbers, "_", "-", or internal "." without spaces`,
      });
    }
    const nameKey = normalizeUnicodeNameKey(trimmedName);
    if (nameKey === 'christina' || nameKey === 'you' || nameKey === 'local-user' || nameKey === '你') {
      return yield* new BadRequestError({ message: `Agent name "${trimmedName}" is reserved` });
    }

    const execConfig = normalizeExecutionConfig({
      driverId: input.driverId,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.options !== undefined ? { options: input.options } : {}),
    });

    yield* driverRegistry.validateConfig('worker', execConfig).pipe(Effect.mapError(mapDriverValidationError));

    const now = yield* nowIso;
    const id = newAgentId();
    const optionsJson = execConfig.options !== undefined ? JSON.stringify(execConfig.options) : null;

    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const existingRows = yield* tx.sql<{ readonly id: string; readonly name: string }>`
            SELECT id, name FROM registered_agents
          `;
          if (existingRows.some((row) => normalizeUnicodeNameKey(row.name) === nameKey)) {
            return yield* new ConflictError({ message: `An Agent named "${trimmedName}" is already registered` });
          }

          yield* tx.sql`
            INSERT INTO registered_agents (id, name, driver_id, model, options_json, created_at)
            VALUES (${id}, ${trimmedName}, ${execConfig.driverId}, ${execConfig.model ?? null}, ${optionsJson}, ${now})
          `;

          yield* tx.notify({ directory: true });

          return toAgentView({
            id,
            name: trimmedName,
            driver_id: execConfig.driverId,
            model: execConfig.model ?? null,
            options_json: optionsJson,
            created_at: now,
          });
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const getRouterAgent = Effect.fn('Agents.getRouterAgent')(function* () {
    const row = yield* loadRouterConfigTx(db.sql).pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
    return toRouterAgentView(row);
  });

  const requireRouterAgent = Effect.fn('Agents.requireRouterAgent')(function* () {
    const row = yield* requireRouterConfigTx(db.sql).pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
    return toRouterAgentView(row);
  });

  const setRouterAgent = Effect.fn('Agents.setRouterAgent')(function* (config: AgentExecutionConfig) {
    const normalized = normalizeExecutionConfig(config);
    if (normalized.driverId.length === 0) {
      return yield* new BadRequestError({ message: 'Router driverId cannot be empty' });
    }

    // Fast path: if config matches the currently saved RouterAgent config,
    // idempotently return it even when the driver is currently unavailable.
    const current = yield* loadRouterConfigTx(db.sql).pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
    if (current !== undefined && isSameExecutionConfig(toRouterExecutionConfig(current), normalized)) {
      return toRouterAgentView(current);
    }

    yield* driverRegistry.validateConfig('router', normalized).pipe(Effect.mapError(mapDriverValidationError));

    const now = yield* nowIso;
    const optionsJson = normalized.options !== undefined ? JSON.stringify(normalized.options) : null;

    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const existing = yield* loadRouterConfigTx(tx.sql);
          if (existing !== undefined && isSameExecutionConfig(toRouterExecutionConfig(existing), normalized)) {
            return toRouterAgentView(existing);
          }

          const routerBusy = yield* hasActiveRouterWorkOrUnreleasedRunTx(tx.sql);
          if (routerBusy) {
            return yield* new ConflictError({
              message:
                'Cannot change Christina configuration while Router or Worker preparation work is active or has unreleased resources',
            });
          }

          yield* tx.sql`
            INSERT INTO router_agent_config (singleton, driver_id, model, options_json, updated_at)
            VALUES (1, ${normalized.driverId}, ${normalized.model ?? null}, ${optionsJson}, ${now})
            ON CONFLICT(singleton) DO UPDATE SET
              driver_id = excluded.driver_id,
              model = excluded.model,
              options_json = excluded.options_json,
              updated_at = excluded.updated_at
          `;

          // Clear current project router sessions so each project starts a fresh Session
          // with the updated config while preserving existing Sessions/Works/Posts.
          yield* tx.sql`DELETE FROM router_project_sessions`;

          yield* tx.notify({ directory: true });

          return toRouterAgentView({
            singleton: 1,
            driver_id: normalized.driverId,
            model: normalized.model ?? null,
            options_json: optionsJson,
            updated_at: now,
          });
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const getState = Effect.fn('Agents.getState')(function* () {
    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const projectRows = yield* tx.sql<ProjectRow>`
            SELECT id, name, created_at FROM projects ORDER BY created_at ASC, id ASC
          `;
          const projects: Array<ProjectView> = [];
          for (const row of projectRows) {
            projects.push(yield* buildProjectViewTx(tx.sql, row));
          }

          const agentRows = yield* tx.sql<RegisteredAgentRow>`
            SELECT id, name, driver_id, model, options_json, created_at
            FROM registered_agents
            ORDER BY created_at ASC, id ASC
          `;

          const routerRow = yield* loadRouterConfigTx(tx.sql);

          return {
            projects,
            drivers: [...driverRegistry.catalog('worker')],
            routerDrivers: [...driverRegistry.catalog('router')],
            agents: agentRows.map(toAgentView),
            routerAgent: toRouterAgentView(routerRow),
          } satisfies StateView;
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  return {
    listAgents,
    createAgent,
    getRouterAgent,
    requireRouterAgent,
    setRouterAgent,
    getState,
  };
}
