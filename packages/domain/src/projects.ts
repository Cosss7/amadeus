import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  type CreateProjectInput,
  type ProjectDirectoryView,
  type ProjectView,
  type RouterAgentRequiredError,
} from '@amadeus/contract';
import { Effect } from 'effect';
import { SchedulerWakeup, type SchedulerWakeupHandle } from './config.ts';
import type { AmadeusDb } from './db/transactor.ts';
import { newDirectoryBindingId, newProjectId, nowIso } from './ids.ts';
import {
  buildProjectViewTx,
  loadCurrentProjectDirectoryRowTx,
  loadProjectRowTx,
  requireRouterConfigTx,
  toProjectDirectoryView,
  type ProjectRow,
} from './internal/store.ts';

export interface ProjectsOperations {
  readonly listProjects: () => Effect.Effect<ReadonlyArray<ProjectView>>;
  readonly getProjectDirectory: (projectId: string) => Effect.Effect<ProjectDirectoryView, NotFoundError>;
  readonly createProject: (
    input: CreateProjectInput,
  ) => Effect.Effect<ProjectView, BadRequestError | RouterAgentRequiredError | ConflictError>;
  readonly setProjectDirectory: (
    projectId: string,
    path: string,
  ) => Effect.Effect<ProjectDirectoryView, BadRequestError | RouterAgentRequiredError | NotFoundError | ConflictError>;
  readonly retryProjectDirectory: (
    projectId: string,
    commandId: string,
  ) => Effect.Effect<ProjectDirectoryView, BadRequestError | RouterAgentRequiredError | NotFoundError | ConflictError>;
}

export function makeProjectsOperations(
  db: AmadeusDb['Service'],
  layerWakeup?: SchedulerWakeupHandle,
): ProjectsOperations {
  const notifyScheduler = Effect.gen(function* () {
    if (layerWakeup !== undefined) {
      yield* layerWakeup.notify;
    } else {
      const wakeup = yield* SchedulerWakeup;
      yield* wakeup.notify;
    }
  });
  const listProjects = Effect.fn('Projects.listProjects')(function* () {
    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const rows = yield* tx.sql<ProjectRow>`
            SELECT id, name, created_at FROM projects ORDER BY created_at ASC, id ASC
          `;
          const projects: Array<ProjectView> = [];
          for (const row of rows) {
            projects.push(yield* buildProjectViewTx(tx.sql, row));
          }
          return projects;
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const getProjectDirectory = Effect.fn('Projects.getProjectDirectory')(function* (projectId: string) {
    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* loadProjectRowTx(tx.sql, projectId);
          const binding = yield* loadCurrentProjectDirectoryRowTx(tx.sql, projectId);
          if (binding === undefined) {
            return yield* new NotFoundError({
              message: `Project "${projectId}" does not have a directory binding`,
            });
          }
          return toProjectDirectoryView(binding);
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const createProject = Effect.fn('Projects.createProject')(function* (input: CreateProjectInput) {
    const trimmedName = input.name.trim();
    const trimmedPath = input.path.trim();
    if (trimmedName.length === 0) {
      return yield* new BadRequestError({ message: 'Project name cannot be empty' });
    }
    if (trimmedPath.length === 0) {
      return yield* new BadRequestError({ message: 'Project directory path cannot be empty' });
    }

    const now = yield* nowIso;
    const projectId = newProjectId();
    const bindingId = newDirectoryBindingId();

    const project = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);

          yield* tx.sql`
            INSERT INTO projects (id, name, created_at)
            VALUES (${projectId}, ${trimmedName}, ${now})
          `;

          yield* tx.sql`
            INSERT INTO project_directory_bindings (
              id, project_id, requested_path, resolved_path, is_git, state,
              failure_code, failure_message, is_current, created_at, updated_at
            ) VALUES (
              ${bindingId}, ${projectId}, ${trimmedPath}, ${null}, ${null}, 'queued',
              ${null}, ${null}, 1, ${now}, ${now}
            )
          `;

          yield* tx.notify({ directory: true });

          return {
            id: projectId,
            name: trimmedName,
            createdAt: now,
            directory: {
              path: trimmedPath,
              commandId: bindingId,
              state: 'queued' as const,
            },
          } satisfies ProjectView;
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    yield* notifyScheduler;
    return project;
  });

  const setProjectDirectory = Effect.fn('Projects.setProjectDirectory')(function* (projectId: string, path: string) {
    const trimmedPath = path.trim();
    if (trimmedPath.length === 0) {
      return yield* new BadRequestError({ message: 'Project directory path cannot be empty' });
    }

    const now = yield* nowIso;
    const bindingId = newDirectoryBindingId();

    const view = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          yield* loadProjectRowTx(tx.sql, projectId);

          yield* tx.sql`
            UPDATE project_directory_bindings
            SET is_current = 0, updated_at = ${now}
            WHERE project_id = ${projectId} AND is_current = 1
          `;

          yield* tx.sql`
            INSERT INTO project_directory_bindings (
              id, project_id, requested_path, resolved_path, is_git, state,
              failure_code, failure_message, is_current, created_at, updated_at
            ) VALUES (
              ${bindingId}, ${projectId}, ${trimmedPath}, ${null}, ${null}, 'queued',
              ${null}, ${null}, 1, ${now}, ${now}
            )
          `;

          // Find unfixed queued thread workspaces on this project (directory_binding_id IS NULL)
          // so they automatically pick up the new current binding when ready and notify their threads.
          const unfixedWorkspaces = yield* tx.sql<{ readonly id: string; readonly thread_id: string }>`
            SELECT id, thread_id
            FROM thread_workspaces
            WHERE project_id = ${projectId}
              AND state = 'queued'
              AND directory_binding_id IS NULL
          `;

          if (unfixedWorkspaces.length > 0) {
            yield* tx.sql`
              UPDATE thread_workspaces
              SET updated_at = ${now}
              WHERE project_id = ${projectId}
                AND state = 'queued'
                AND directory_binding_id IS NULL
            `;
          }

          const affectedThreadIds = unfixedWorkspaces.map((w) => w.thread_id);
          yield* tx.notify({
            directory: true,
            ...(affectedThreadIds.length > 0 ? { threads: true, threadIds: affectedThreadIds } : {}),
          });

          return {
            path: trimmedPath,
            commandId: bindingId,
            state: 'queued' as const,
          } satisfies ProjectDirectoryView;
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    yield* notifyScheduler;
    return view;
  });

  const retryProjectDirectory = Effect.fn('Projects.retryProjectDirectory')(function* (
    projectId: string,
    commandId: string,
  ) {
    const trimmedCommandId = commandId.trim();
    if (trimmedCommandId.length === 0) {
      return yield* new BadRequestError({ message: 'commandId cannot be empty' });
    }

    const now = yield* nowIso;
    const newBindingId = newDirectoryBindingId();

    const view = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          yield* loadProjectRowTx(tx.sql, projectId);

          const current = yield* loadCurrentProjectDirectoryRowTx(tx.sql, projectId);
          if (current === undefined) {
            return yield* new NotFoundError({
              message: `Project "${projectId}" does not have a directory binding`,
            });
          }
          if (current.id !== trimmedCommandId) {
            return yield* new ConflictError({
              message: `Project directory commandId "${trimmedCommandId}" does not match current binding "${current.id}"`,
            });
          }
          if (current.state !== 'failed') {
            return yield* new ConflictError({
              message: `Project directory binding "${current.id}" is in state "${current.state}" and cannot be retried`,
            });
          }

          yield* tx.sql`
            UPDATE project_directory_bindings
            SET is_current = 0, updated_at = ${now}
            WHERE id = ${current.id}
          `;

          yield* tx.sql`
            INSERT INTO project_directory_bindings (
              id, project_id, requested_path, resolved_path, is_git, state,
              failure_code, failure_message, is_current, created_at, updated_at
            ) VALUES (
              ${newBindingId}, ${projectId}, ${current.requested_path}, ${null}, ${null}, 'queued',
              ${null}, ${null}, 1, ${now}, ${now}
            )
          `;

          const unfixedWorkspaces = yield* tx.sql<{ readonly thread_id: string }>`
            SELECT thread_id
            FROM thread_workspaces
            WHERE project_id = ${projectId}
              AND state = 'queued'
              AND directory_binding_id IS NULL
          `;

          const affectedThreadIds = unfixedWorkspaces.map((w) => w.thread_id);
          yield* tx.notify({
            directory: true,
            ...(affectedThreadIds.length > 0 ? { threads: true, threadIds: affectedThreadIds } : {}),
          });

          return {
            path: current.requested_path,
            commandId: newBindingId,
            state: 'queued' as const,
          } satisfies ProjectDirectoryView;
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    yield* notifyScheduler;
    return view;
  });

  return {
    listProjects,
    getProjectDirectory,
    createProject,
    setProjectDirectory,
    retryProjectDirectory,
  };
}
