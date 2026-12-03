import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  RouterAgentRequiredError,
  type AgentExecutionConfig,
  type AgentView,
  type DriverOptions,
  type FailureInfo,
  type MentionInput,
  type MentionView,
  type PostAuthor,
  type PostAuthorKind,
  type PostPreview,
  type PostRevisionView,
  type PostView,
  type ProjectDirectoryState,
  type ProjectDirectoryView,
  type ProjectView,
  type ReadThreadPostView,
  type RouterAgentView,
  type ThreadAgentView,
  type ThreadDetail,
  type ThreadSummary,
  type ThreadView,
  type WorkerContextSelection,
  type WorkerReadThreadResponse,
  type WorkDiagnostic,
  type WorkDiagnosticPhase,
  type WorkspaceKind,
  type WorkspaceState,
  type WorkspaceView,
  type WorkState,
  type WorkView,
} from '@amadeus/contract';
import { DateTime, Effect, Result } from 'effect';
import type { SqlClient, SqlError } from 'effect/sql';
import { SchedulerConfig } from '../config.ts';
import type { TransactionContext } from '../db/transactor.ts';
import type { ViewChangeInput } from '../db/view-changes.ts';
import {
  allocateThreadAgentName,
  extractPostExcerpt,
  LOCAL_USER_ID,
  LOCAL_USER_NAME,
  MAX_POST_BODY_BYTES,
  newCommandId,
  newPostId,
  newSessionId,
  newThreadAgentId,
  newWorkId,
  newWorkspaceId,
  normalizeExecutionConfig,
  ROUTER_AGENT_ID,
  ROUTER_AGENT_NAME,
  ROUTER_AUTHOR,
} from '../ids.ts';
import { parseWorkerMentionSync, type MentionableTargets } from '../mentions.ts';

// ---------------------------------------------------------------------------
// Raw SQL Row Types
// ---------------------------------------------------------------------------

export interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly created_at: string;
}

export interface ProjectDirectoryBindingRow {
  readonly id: string;
  readonly project_id: string;
  readonly requested_path: string;
  readonly resolved_path: string | null;
  readonly is_git: number | null;
  readonly state: ProjectDirectoryState;
  readonly failure_code: string | null;
  readonly failure_message: string | null;
  readonly is_current: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RegisteredAgentRow {
  readonly id: string;
  readonly name: string;
  readonly driver_id: string;
  readonly model: string | null;
  readonly options_json: string | null;
  readonly created_at: string;
}

export interface RouterAgentConfigRow {
  readonly singleton: number;
  readonly driver_id: string;
  readonly model: string | null;
  readonly options_json: string | null;
  readonly updated_at: string;
}

export interface ThreadRow {
  readonly id: string;
  readonly project_id: string;
  readonly client_id: string | null;
  readonly creation_fingerprint: string | null;
  readonly title: string;
  readonly tags_json: string;
  readonly closed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PostRow {
  readonly publication_order: number;
  readonly id: string;
  readonly thread_id: string;
  readonly sequence: number;
  readonly author_kind: PostAuthorKind;
  readonly author_id: string;
  readonly author_name: string;
  readonly client_id: string | null;
  readonly initial_body: string;
  readonly current_body: string;
  readonly mention_kind: 'registered_agent' | 'thread_agent' | 'router_agent' | 'user' | null;
  readonly mention_id: string | null;
  readonly mention_name: string | null;
  readonly reply_to_post_id: string | null;
  readonly edited_at: string | null;
  readonly edited_by_kind: PostAuthorKind | null;
  readonly edited_by_id: string | null;
  readonly edited_by_name: string | null;
  readonly created_at: string;
}

export interface PostRevisionRow {
  readonly revision_order: number;
  readonly post_id: string;
  readonly revision_number: number;
  readonly body: string;
  readonly editor_kind: PostAuthorKind;
  readonly editor_id: string;
  readonly editor_name: string;
  readonly created_at: string;
}

export interface SessionRow {
  readonly id: string;
  readonly kind: 'worker' | 'router';
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly registered_agent_id: string | null;
  readonly driver_id: string;
  readonly config_json: string;
  readonly native_session_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ThreadAgentRow {
  readonly id: string;
  readonly thread_id: string;
  readonly registered_agent_id: string;
  readonly name: string;
  readonly session_id: string;
  readonly created_at: string;
}

export interface ThreadWorkspaceRow {
  readonly id: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly directory_binding_id: string | null;
  readonly command_id: string;
  readonly state: WorkspaceState;
  readonly kind: WorkspaceKind | null;
  readonly cwd: string | null;
  readonly base_commit: string | null;
  readonly failure_code: string | null;
  readonly failure_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export type WorkKind = 'worker' | 'router' | 'worker_preparation';

export interface WorkRow {
  readonly id: string;
  readonly thread_id: string;
  readonly post_id: string;
  readonly kind: WorkKind;
  readonly thread_agent_id: string | null;
  readonly session_id: string;
  readonly sequence: number;
  readonly state: WorkState;
  readonly stop_requested_at: string | null;
  readonly diagnostic_phase: WorkDiagnosticPhase | null;
  readonly diagnostic_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface WorkerInitialContextRow {
  readonly work_id: string;
  readonly preparation_work_id: string | null;
  readonly deadline_at: string | null;
  readonly selection_json: string | null;
  readonly resolved_at: string | null;
}

export type RunStatus = 'claimed' | 'session_ready' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';

export interface RunRow {
  readonly id: string;
  readonly work_id: string;
  readonly thread_id: string;
  readonly session_id: string;
  readonly workspace_id: string | null;
  readonly status: RunStatus;
  readonly os_pgid: number | null;
  readonly os_boot_id: string | null;
  readonly os_pgid_start_time: string | null;
  readonly native_session_id: string | null;
  readonly mentionable_targets_json: string | null;
  readonly terminal_output: string | null;
  readonly failure_code: string | null;
  readonly failure_message: string | null;
  readonly published_post_id: string | null;
  readonly released_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export const TERMINAL_WORK_STATES: ReadonlySet<WorkState> = new Set([
  'completed',
  'failed',
  'interrupted',
  'cancelled',
]);

export function isTerminalWorkState(state: WorkState): boolean {
  return TERMINAL_WORK_STATES.has(state);
}

// ---------------------------------------------------------------------------
// JSON & View Mappers
// ---------------------------------------------------------------------------

export function parseOptionsJson(raw: string | null): DriverOptions | undefined {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as DriverOptions;
    const profile = typeof parsed.profile === 'string' && parsed.profile.length > 0 ? parsed.profile : undefined;
    const reasoningEffort =
      typeof parsed.reasoningEffort === 'string' && parsed.reasoningEffort.length > 0
        ? parsed.reasoningEffort
        : undefined;
    if (profile === undefined && reasoningEffort === undefined) {
      return undefined;
    }
    return {
      ...(profile !== undefined ? { profile } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    };
  } catch {
    return undefined;
  }
}

export function parseTagsJson(raw: string): Array<string> {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    }
  } catch {
    // Fallback to empty tags.
  }
  return [];
}

export function parseExecutionConfigJson(raw: string): AgentExecutionConfig {
  const parsed = JSON.parse(raw) as AgentExecutionConfig;
  return normalizeExecutionConfig(parsed);
}

export function parseMentionableTargetsJson(raw: string | null): MentionableTargets | undefined {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as {
      readonly registeredAgents?: unknown;
      readonly threadAgents?: unknown;
    };
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.registeredAgents) ||
      !Array.isArray(parsed.threadAgents)
    ) {
      return undefined;
    }
    const isTargetItem = (item: unknown): item is { readonly id: string; readonly name: string } =>
      item !== null &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>)['id'] === 'string' &&
      typeof (item as Record<string, unknown>)['name'] === 'string';
    return {
      registeredAgents: parsed.registeredAgents.filter(isTargetItem),
      threadAgents: parsed.threadAgents.filter(isTargetItem),
    };
  } catch {
    return undefined;
  }
}

export function parseWorkerContextSelectionJson(raw: string | null): WorkerContextSelection {
  if (raw === null || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as WorkerContextSelection;
    return {
      ...(Array.isArray(parsed.posts) && parsed.posts.length > 0 ? { posts: parsed.posts } : {}),
      ...(typeof parsed.note === 'string' && parsed.note.trim().length > 0 ? { note: parsed.note } : {}),
    };
  } catch {
    return {};
  }
}

export function toAgentView(row: RegisteredAgentRow): AgentView {
  const options = parseOptionsJson(row.options_json);
  return {
    id: row.id,
    name: row.name,
    driverId: row.driver_id,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(options !== undefined ? { options } : {}),
    createdAt: row.created_at,
  };
}

export function toRouterExecutionConfig(row: RouterAgentConfigRow): AgentExecutionConfig {
  const options = parseOptionsJson(row.options_json);
  return normalizeExecutionConfig({
    driverId: row.driver_id,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(options !== undefined ? { options } : {}),
  });
}

export function toRouterAgentView(row: RouterAgentConfigRow | undefined): RouterAgentView {
  return {
    id: ROUTER_AGENT_ID,
    name: ROUTER_AGENT_NAME,
    ...(row !== undefined ? { config: toRouterExecutionConfig(row) } : {}),
  };
}

export function toProjectDirectoryView(row: ProjectDirectoryBindingRow): ProjectDirectoryView {
  const failure: FailureInfo | undefined =
    row.failure_code !== null && row.failure_message !== null
      ? { code: row.failure_code, message: row.failure_message }
      : undefined;
  return {
    path: row.requested_path,
    commandId: row.id,
    state: row.state,
    ...(row.resolved_path !== null ? { resolvedPath: row.resolved_path } : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
}

export function toThreadView(row: ThreadRow): ThreadView {
  const tags = parseTagsJson(row.tags_json);
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    ...(tags.length > 0 ? { tags } : {}),
    ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}),
    createdAt: row.created_at,
  };
}

export function toThreadAgentView(row: ThreadAgentRow): ThreadAgentView {
  return {
    id: row.id,
    threadId: row.thread_id,
    registeredAgentId: row.registered_agent_id,
    name: row.name,
    sessionId: row.session_id,
    createdAt: row.created_at,
  };
}

export function toPostPreview(row: PostRow): PostPreview {
  return {
    id: row.id,
    excerpt: extractPostExcerpt(row.current_body),
    author: {
      kind: row.author_kind,
      id: row.author_id,
      name: row.author_name,
    },
    createdAt: row.created_at,
  };
}

export function toMentionViewFromPost(row: PostRow): MentionView | undefined {
  if (row.mention_kind !== null && row.mention_id !== null && row.mention_name !== null) {
    return {
      kind: row.mention_kind,
      id: row.mention_id,
      name: row.mention_name,
    };
  }
  return undefined;
}

export function toPostView(
  row: PostRow,
  extras?: {
    readonly needsReply?: boolean | undefined;
    readonly work?: WorkView | undefined;
  },
): PostView {
  const mention = toMentionViewFromPost(row);
  const editedBy: PostAuthor | undefined =
    row.edited_by_kind !== null && row.edited_by_id !== null && row.edited_by_name !== null
      ? {
          kind: row.edited_by_kind,
          id: row.edited_by_id,
          name: row.edited_by_name,
        }
      : undefined;

  return {
    id: row.id,
    threadId: row.thread_id,
    sequence: row.sequence,
    author: {
      kind: row.author_kind,
      id: row.author_id,
      name: row.author_name,
    },
    body: row.current_body,
    createdAt: row.created_at,
    ...(mention !== undefined ? { mention } : {}),
    ...(row.reply_to_post_id !== null ? { replyToPostId: row.reply_to_post_id } : {}),
    ...(extras?.needsReply === true ? { needsReply: true } : {}),
    ...(extras?.work !== undefined ? { work: extras.work } : {}),
    ...(row.edited_at !== null ? { editedAt: row.edited_at } : {}),
    ...(editedBy !== undefined ? { editedBy } : {}),
  };
}

export function toWorkspaceView(
  row: ThreadWorkspaceRow,
  effectiveBinding: ProjectDirectoryBindingRow | undefined,
): WorkspaceView {
  const failure: FailureInfo | undefined =
    row.failure_code !== null && row.failure_message !== null
      ? { code: row.failure_code, message: row.failure_message }
      : undefined;

  const locationFailure: FailureInfo | undefined =
    row.state === 'queued' &&
    effectiveBinding !== undefined &&
    effectiveBinding.state === 'failed' &&
    effectiveBinding.failure_code !== null &&
    effectiveBinding.failure_message !== null
      ? { code: effectiveBinding.failure_code, message: effectiveBinding.failure_message }
      : undefined;

  return {
    id: row.id,
    threadId: row.thread_id,
    projectId: row.project_id,
    commandId: row.command_id,
    state: row.state,
    ...(row.kind !== null ? { kind: row.kind } : {}),
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    ...(row.base_commit !== null ? { baseCommit: row.base_commit } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(locationFailure !== undefined ? { locationFailure } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Shared Queries & View Builders
// ---------------------------------------------------------------------------

export const loadRouterConfigTx = (
  sql: SqlClient.SqlClient,
): Effect.Effect<RouterAgentConfigRow | undefined, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<RouterAgentConfigRow>`
      SELECT singleton, driver_id, model, options_json, updated_at
      FROM router_agent_config
      WHERE singleton = 1
    `;
    return rows[0];
  });

export const requireRouterConfigTx = (
  sql: SqlClient.SqlClient,
): Effect.Effect<RouterAgentConfigRow, RouterAgentRequiredError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const row = yield* loadRouterConfigTx(sql);
    if (row === undefined) {
      return yield* new RouterAgentRequiredError({
        message: 'Christina (RouterAgent) must be registered before performing this operation',
      });
    }
    return row;
  });

export const loadProjectRowTx = (
  sql: SqlClient.SqlClient,
  projectId: string,
): Effect.Effect<ProjectRow, NotFoundError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<ProjectRow>`
      SELECT id, name, created_at
      FROM projects
      WHERE id = ${projectId}
    `;
    const row = rows[0];
    if (row === undefined) {
      return yield* new NotFoundError({ message: `Project "${projectId}" not found` });
    }
    return row;
  });

export const loadCurrentProjectDirectoryRowTx = (
  sql: SqlClient.SqlClient,
  projectId: string,
): Effect.Effect<ProjectDirectoryBindingRow | undefined, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<ProjectDirectoryBindingRow>`
      SELECT id, project_id, requested_path, resolved_path, is_git, state,
             failure_code, failure_message, is_current, created_at, updated_at
      FROM project_directory_bindings
      WHERE project_id = ${projectId} AND is_current = 1
    `;
    return rows[0];
  });

export const loadProjectDirectoryBindingByIdTx = (
  sql: SqlClient.SqlClient,
  bindingId: string,
): Effect.Effect<ProjectDirectoryBindingRow | undefined, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<ProjectDirectoryBindingRow>`
      SELECT id, project_id, requested_path, resolved_path, is_git, state,
             failure_code, failure_message, is_current, created_at, updated_at
      FROM project_directory_bindings
      WHERE id = ${bindingId}
    `;
    return rows[0];
  });

export const buildProjectViewTx = (
  sql: SqlClient.SqlClient,
  project: ProjectRow,
): Effect.Effect<ProjectView, SqlError.SqlError> =>
  Effect.gen(function* () {
    const currentDir = yield* loadCurrentProjectDirectoryRowTx(sql, project.id);
    return {
      id: project.id,
      name: project.name,
      createdAt: project.created_at,
      ...(currentDir !== undefined ? { directory: toProjectDirectoryView(currentDir) } : {}),
    };
  });

export const loadThreadRowTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<ThreadRow, NotFoundError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<ThreadRow>`
      SELECT id, project_id, client_id, creation_fingerprint, title, tags_json,
             closed_at, created_at, updated_at
      FROM threads
      WHERE id = ${threadId}
    `;
    const row = rows[0];
    if (row === undefined) {
      return yield* new NotFoundError({ message: `Thread "${threadId}" not found` });
    }
    return row;
  });

export const loadMentionableTargetsTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<MentionableTargets, SqlError.SqlError> =>
  Effect.gen(function* () {
    const registeredAgents = yield* sql<{ readonly id: string; readonly name: string }>`
      SELECT id, name FROM registered_agents ORDER BY created_at ASC, id ASC
    `;
    const threadAgents = yield* sql<{ readonly id: string; readonly name: string }>`
      SELECT id, name FROM thread_agents WHERE thread_id = ${threadId} ORDER BY created_at ASC, id ASC
    `;
    return { registeredAgents, threadAgents };
  });

export const ensureRouterSessionTx = (
  sql: SqlClient.SqlClient,
  projectId: string,
  now: string,
): Effect.Effect<SessionRow, RouterAgentRequiredError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const existingRows = yield* sql<SessionRow>`
      SELECT s.id, s.kind, s.project_id, s.thread_id, s.registered_agent_id,
             s.driver_id, s.config_json, s.native_session_id, s.created_at, s.updated_at
      FROM router_project_sessions rps
      JOIN sessions s ON s.id = rps.session_id
      WHERE rps.project_id = ${projectId}
    `;
    if (existingRows[0] !== undefined) {
      return existingRows[0];
    }

    const routerConfig = yield* requireRouterConfigTx(sql);
    const execConfig = toRouterExecutionConfig(routerConfig);
    const sessionId = newSessionId();
    const configJson = JSON.stringify(execConfig);

    yield* sql`
      INSERT INTO sessions (
        id, kind, project_id, thread_id, registered_agent_id,
        driver_id, config_json, native_session_id, created_at, updated_at
      ) VALUES (
        ${sessionId}, 'router', ${projectId}, ${null}, ${null},
        ${execConfig.driverId}, ${configJson}, ${null}, ${now}, ${now}
      )
    `;

    yield* sql`
      INSERT INTO router_project_sessions (project_id, session_id, updated_at)
      VALUES (${projectId}, ${sessionId}, ${now})
    `;

    return {
      id: sessionId,
      kind: 'router',
      project_id: projectId,
      thread_id: null,
      registered_agent_id: null,
      driver_id: execConfig.driverId,
      config_json: configJson,
      native_session_id: null,
      created_at: now,
      updated_at: now,
    };
  });

export const nextPostSequenceTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<number, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<{ readonly max_seq: number | null }>`
      SELECT MAX(sequence) AS max_seq FROM posts WHERE thread_id = ${threadId}
    `;
    return (rows[0]?.max_seq ?? 0) + 1;
  });

export const nextSessionWorkSequenceTx = (
  sql: SqlClient.SqlClient,
  sessionId: string,
): Effect.Effect<number, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<{ readonly max_seq: number | null }>`
      SELECT MAX(sequence) AS max_seq FROM works WHERE session_id = ${sessionId}
    `;
    return (rows[0]?.max_seq ?? 0) + 1;
  });

export const hasActiveWorkOrUnreleasedRunOnThreadTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
  exemptWorkId?: string,
): Effect.Effect<boolean, SqlError.SqlError> =>
  Effect.gen(function* () {
    const activeWorks =
      exemptWorkId !== undefined
        ? yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM works
            WHERE thread_id = ${threadId}
              AND id != ${exemptWorkId}
              AND state IN ('queued', 'running', 'correcting', 'stopping')
          `
        : yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM works
            WHERE thread_id = ${threadId}
              AND state IN ('queued', 'running', 'correcting', 'stopping')
          `;
    if ((activeWorks[0]?.count ?? 0) > 0) {
      return true;
    }

    const unreleasedRuns =
      exemptWorkId !== undefined
        ? yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM runs
            WHERE thread_id = ${threadId}
              AND work_id != ${exemptWorkId}
              AND released_at IS NULL
          `
        : yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM runs
            WHERE thread_id = ${threadId}
              AND released_at IS NULL
          `;
    return (unreleasedRuns[0]?.count ?? 0) > 0;
  });

export const hasActiveRouterWorkOrUnreleasedRunTx = (
  sql: SqlClient.SqlClient,
): Effect.Effect<boolean, SqlError.SqlError> =>
  Effect.gen(function* () {
    const activeWorks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM works
      WHERE kind IN ('router', 'worker_preparation')
        AND state IN ('queued', 'running', 'correcting', 'stopping')
    `;
    if ((activeWorks[0]?.count ?? 0) > 0) {
      return true;
    }

    const unreleasedRuns = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM runs r
      JOIN works w ON w.id = r.work_id
      WHERE w.kind IN ('router', 'worker_preparation')
        AND r.released_at IS NULL
    `;
    return (unreleasedRuns[0]?.count ?? 0) > 0;
  });

function assembleWorkView(
  work: WorkRow,
  context: {
    readonly threadAgentName: string;
    readonly latestRun: RunRow | undefined;
    readonly hasUnreleasedPrepRun: boolean;
  },
): WorkView {
  const { threadAgentName, latestRun, hasUnreleasedPrepRun } = context;

  const inputAccepted =
    latestRun !== undefined &&
    (latestRun.status === 'running' || latestRun.status === 'completed' || latestRun.terminal_output !== null);

  const hasUnreleasedRun = (latestRun !== undefined && latestRun.released_at === null) || hasUnreleasedPrepRun;
  const hasActiveRun =
    latestRun !== undefined &&
    latestRun.released_at === null &&
    (latestRun.status === 'claimed' || latestRun.status === 'session_ready' || latestRun.status === 'running');

  const cleanupPending =
    (latestRun !== undefined && latestRun.published_post_id !== null && latestRun.released_at === null) ||
    (isTerminalWorkState(work.state) && hasUnreleasedRun);

  const canStop =
    work.state !== 'cancelled' && work.stop_requested_at === null && (!isTerminalWorkState(work.state) || hasActiveRun);

  const diagnostic: WorkDiagnostic | undefined =
    work.diagnostic_phase !== null && work.diagnostic_message !== null
      ? { phase: work.diagnostic_phase, message: work.diagnostic_message }
      : undefined;

  return {
    id: work.id,
    threadId: work.thread_id,
    postId: work.post_id,
    ...(work.kind === 'worker' && work.thread_agent_id !== null ? { threadAgentId: work.thread_agent_id } : {}),
    ...(work.kind !== 'worker' ? { routerAgentId: ROUTER_AGENT_ID } : {}),
    threadAgentName,
    sessionId: work.session_id,
    sequence: work.sequence,
    state: work.state,
    ...(diagnostic !== undefined ? { diagnostic } : {}),
    ...(inputAccepted ? { inputAccepted: true } : {}),
    ...(cleanupPending ? { cleanupPending: true } : {}),
    ...(canStop ? { canStop: true } : {}),
    createdAt: work.created_at,
  };
}

export const buildWorkViewTx = (sql: SqlClient.SqlClient, work: WorkRow): Effect.Effect<WorkView, SqlError.SqlError> =>
  Effect.gen(function* () {
    let threadAgentName: string = ROUTER_AGENT_NAME;
    if (work.kind === 'worker' && work.thread_agent_id !== null) {
      const taRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM thread_agents WHERE id = ${work.thread_agent_id}
      `;
      threadAgentName = taRows[0]?.name ?? work.thread_agent_id;
    }

    const runRows = yield* sql<RunRow>`
      SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
             native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
             published_post_id, released_at, created_at, updated_at
      FROM runs
      WHERE work_id = ${work.id}
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `;
    const latestRun = runRows[0];

    let hasUnreleasedPrepRun = false;
    if (work.kind === 'worker') {
      const prepRunRows = yield* sql<{ readonly id: string }>`
        SELECT r.id
        FROM worker_initial_contexts wic
        JOIN runs r ON r.work_id = wic.preparation_work_id
        WHERE wic.work_id = ${work.id}
          AND wic.preparation_work_id IS NOT NULL
          AND r.released_at IS NULL
        LIMIT 1
      `;
      hasUnreleasedPrepRun = prepRunRows[0] !== undefined;
    }

    return assembleWorkView(work, { threadAgentName, latestRun, hasUnreleasedPrepRun });
  });

export const loadMaxPostRevisionsTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
  range?: { readonly minSequence: number; readonly maxSequence: number },
): Effect.Effect<ReadonlyMap<string, number>, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows =
      range !== undefined
        ? yield* sql<{ readonly post_id: string; readonly max_rev: number }>`
            SELECT pr.post_id, MAX(pr.revision_number) AS max_rev
            FROM post_revisions pr
            JOIN posts p ON p.id = pr.post_id
            WHERE p.thread_id = ${threadId}
              AND p.sequence >= ${range.minSequence}
              AND p.sequence <= ${range.maxSequence}
            GROUP BY pr.post_id
          `
        : yield* sql<{ readonly post_id: string; readonly max_rev: number }>`
            SELECT pr.post_id, MAX(pr.revision_number) AS max_rev
            FROM post_revisions pr
            JOIN posts p ON p.id = pr.post_id
            WHERE p.thread_id = ${threadId}
            GROUP BY pr.post_id
          `;
    return new Map(rows.map((row) => [row.post_id, row.max_rev]));
  });

export const getCurrentPostRevisionNumberTx = (
  sql: SqlClient.SqlClient,
  postId: string,
): Effect.Effect<number, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<{ readonly max_rev: number | null }>`
      SELECT MAX(revision_number) AS max_rev FROM post_revisions WHERE post_id = ${postId}
    `;
    return rows[0]?.max_rev ?? 1;
  });

export const getPostRevisionSnapshotTx = (
  sql: SqlClient.SqlClient,
  post: PostRow,
  revision: number,
): Effect.Effect<
  {
    readonly body: string;
    readonly revision: number;
    readonly editedBy?: { readonly kind: PostAuthorKind; readonly name: string } | undefined;
  },
  BadRequestError | SqlError.SqlError
> =>
  Effect.gen(function* () {
    if (revision === 1) {
      return { body: post.initial_body, revision: 1 };
    }
    const rows = yield* sql<PostRevisionRow>`
      SELECT revision_order, post_id, revision_number, body, editor_kind, editor_id, editor_name, created_at
      FROM post_revisions
      WHERE post_id = ${post.id} AND revision_number = ${revision}
    `;
    const rev = rows[0];
    if (rev === undefined) {
      return yield* new BadRequestError({
        message: `Post "${post.id}" does not have revision ${revision}`,
      });
    }
    return {
      body: rev.body,
      revision: rev.revision_number,
      editedBy: { kind: rev.editor_kind, name: rev.editor_name },
    };
  });

export const getPostRevisionsTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
  postId: string,
): Effect.Effect<ReadonlyArray<PostRevisionView>, NotFoundError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const postRows = yield* sql<PostRow>`
      SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
             client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
             reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
      FROM posts
      WHERE id = ${postId} AND thread_id = ${threadId}
    `;
    const post = postRows[0];
    if (post === undefined) {
      return yield* new NotFoundError({ message: `Post "${postId}" not found in Thread "${threadId}"` });
    }

    const editRows = yield* sql<PostRevisionRow>`
      SELECT revision_order, post_id, revision_number, body, editor_kind, editor_id, editor_name, created_at
      FROM post_revisions
      WHERE post_id = ${postId}
      ORDER BY revision_number ASC
    `;

    const revisions: Array<PostRevisionView> = [];
    const hasRev1 = editRows.some((r) => r.revision_number === 1);
    if (!hasRev1) {
      revisions.push({
        revision: 1,
        body: post.initial_body,
        author: {
          kind: post.author_kind,
          id: post.author_id,
          name: post.author_name,
        },
        createdAt: post.created_at,
      });
    }

    for (const row of editRows) {
      revisions.push({
        revision: row.revision_number,
        body: row.body,
        author: {
          kind: row.editor_kind,
          id: row.editor_id,
          name: row.editor_name,
        },
        createdAt: row.created_at,
      });
    }

    return revisions;
  });

export const MAX_WORKER_CONTEXT_SELECTION_BYTES = 3 * 1024 * 1024; // 3 MiB

export const validateWorkerContextSelectionTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
  selection: WorkerContextSelection,
  options?: { readonly excludePostId?: string | undefined },
): Effect.Effect<WorkerContextSelection, BadRequestError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const validatedPosts: Array<{ readonly postId: string; readonly revision: number }> = [];
    const seenPostIds = new Set<string>();
    let totalSelectionBytes = 0;

    if (selection.posts !== undefined) {
      for (const ref of selection.posts) {
        if (!Number.isInteger(ref.revision) || ref.revision < 1) {
          return yield* new BadRequestError({
            message: `Invalid revision ${ref.revision} for post "${ref.postId}"`,
          });
        }
        if (options?.excludePostId !== undefined && ref.postId === options.excludePostId) {
          return yield* new BadRequestError({
            message: `Context post "${ref.postId}" is the triggering post and is already included automatically`,
          });
        }
        if (seenPostIds.has(ref.postId)) {
          return yield* new BadRequestError({
            message: `Duplicate context post "${ref.postId}"; each post ID may appear at most once`,
          });
        }
        const postRows = yield* sql<PostRow>`
          SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                 client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                 reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
          FROM posts
          WHERE id = ${ref.postId} AND thread_id = ${threadId}
        `;
        const post = postRows[0];
        if (post === undefined) {
          return yield* new BadRequestError({
            message: `Context post "${ref.postId}" does not exist in Thread "${threadId}"`,
          });
        }
        const currentRevision = yield* getCurrentPostRevisionNumberTx(sql, ref.postId);
        if (ref.revision > currentRevision) {
          return yield* new BadRequestError({
            message: `Post "${ref.postId}" revision ${ref.revision} exceeds current revision ${currentRevision}`,
          });
        }
        const snapshot = yield* getPostRevisionSnapshotTx(sql, post, ref.revision);
        totalSelectionBytes += Buffer.byteLength(snapshot.body, 'utf8');
        seenPostIds.add(ref.postId);
        validatedPosts.push({ postId: ref.postId, revision: ref.revision });
      }
    }

    const trimmedNote = selection.note?.trim();
    if (trimmedNote !== undefined && trimmedNote.length > 0) {
      totalSelectionBytes += Buffer.byteLength(trimmedNote, 'utf8');
    }
    if (totalSelectionBytes > MAX_WORKER_CONTEXT_SELECTION_BYTES) {
      return yield* new BadRequestError({
        message: `Selected worker context size (${totalSelectionBytes} bytes) exceeds maximum budget of ${MAX_WORKER_CONTEXT_SELECTION_BYTES} bytes (3 MiB); select fewer posts or summarize in note`,
      });
    }
    return {
      ...(validatedPosts.length > 0 ? { posts: validatedPosts } : {}),
      ...(trimmedNote !== undefined && trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    };
  });

// ---------------------------------------------------------------------------
// Thread Detail & Paginated Read Helpers
// ---------------------------------------------------------------------------

export const listThreadSummariesTx = (
  sql: SqlClient.SqlClient,
  options?: { readonly projectId?: string | undefined },
): Effect.Effect<ReadonlyArray<ThreadSummary>, SqlError.SqlError> =>
  Effect.gen(function* () {
    const projectId = options?.projectId;

    const threadRows =
      projectId !== undefined
        ? yield* sql<ThreadRow & { readonly project_name: string }>`
            SELECT t.id, t.project_id, t.client_id, t.creation_fingerprint, t.title, t.tags_json,
                   t.closed_at, t.created_at, t.updated_at, p.name AS project_name
            FROM threads t
            JOIN projects p ON p.id = t.project_id
            WHERE t.project_id = ${projectId}
          `
        : yield* sql<ThreadRow & { readonly project_name: string }>`
            SELECT t.id, t.project_id, t.client_id, t.creation_fingerprint, t.title, t.tags_json,
                   t.closed_at, t.created_at, t.updated_at, p.name AS project_name
            FROM threads t
            JOIN projects p ON p.id = t.project_id
          `;

    if (threadRows.length === 0) {
      return [];
    }

    // Batch latest post per Thread in a single query via window function.
    const latestPostRows =
      projectId !== undefined
        ? yield* sql<PostRow>`
            SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                   client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                   reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
            FROM (
              SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                     p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                     p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at,
                     ROW_NUMBER() OVER (PARTITION BY p.thread_id ORDER BY p.publication_order DESC) AS rn
              FROM posts p
              JOIN threads t ON t.id = p.thread_id
              WHERE t.project_id = ${projectId}
            )
            WHERE rn = 1
          `
        : yield* sql<PostRow>`
            SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                   client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                   reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
            FROM (
              SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                     p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                     p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at,
                     ROW_NUMBER() OVER (PARTITION BY p.thread_id ORDER BY p.publication_order DESC) AS rn
              FROM posts p
            )
            WHERE rn = 1
          `;

    // Batch earliest pending question per open Thread in a single query via window function.
    const pendingPostRows =
      projectId !== undefined
        ? yield* sql<PostRow>`
            SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                   client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                   reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
            FROM (
              SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                     p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                     p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at,
                     ROW_NUMBER() OVER (PARTITION BY pq.thread_id ORDER BY p.publication_order ASC) AS rn
              FROM pending_questions pq
              JOIN threads t ON t.id = pq.thread_id
              JOIN posts p ON p.id = pq.post_id
              WHERE t.closed_at IS NULL AND t.project_id = ${projectId}
            )
            WHERE rn = 1
          `
        : yield* sql<PostRow>`
            SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                   client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                   reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
            FROM (
              SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                     p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                     p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at,
                     ROW_NUMBER() OVER (PARTITION BY pq.thread_id ORDER BY p.publication_order ASC) AS rn
              FROM pending_questions pq
              JOIN threads t ON t.id = pq.thread_id
              JOIN posts p ON p.id = pq.post_id
              WHERE t.closed_at IS NULL
            )
            WHERE rn = 1
          `;

    const latestByThreadId = new Map<string, PostRow>(latestPostRows.map((post) => [post.thread_id, post]));
    const pendingByThreadId = new Map<string, PostRow>(pendingPostRows.map((post) => [post.thread_id, post]));

    const candidates: Array<{
      readonly summary: ThreadSummary;
      readonly isOpenWithPending: boolean;
      readonly earliestPendingOrder: number;
      readonly latestPostOrder: number;
    }> = [];

    for (const row of threadRows) {
      const latestPost = latestByThreadId.get(row.id);
      if (latestPost === undefined) {
        continue;
      }
      const pendingPost = row.closed_at === null ? pendingByThreadId.get(row.id) : undefined;
      const tags = parseTagsJson(row.tags_json);
      const summary: ThreadSummary = {
        id: row.id,
        projectId: row.project_id,
        title: row.title,
        ...(tags.length > 0 ? { tags } : {}),
        ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}),
        createdAt: row.created_at,
        projectName: row.project_name,
        lastPost: toPostPreview(latestPost),
        ...(pendingPost !== undefined ? { pendingQuestion: toPostPreview(pendingPost) } : {}),
      };
      candidates.push({
        summary,
        isOpenWithPending: pendingPost !== undefined,
        earliestPendingOrder: pendingPost?.publication_order ?? Number.MAX_SAFE_INTEGER,
        latestPostOrder: latestPost.publication_order,
      });
    }

    candidates.sort((a, b) => {
      if (a.isOpenWithPending !== b.isOpenWithPending) {
        return a.isOpenWithPending ? -1 : 1;
      }
      if (a.isOpenWithPending && b.isOpenWithPending) {
        return a.earliestPendingOrder - b.earliestPendingOrder;
      }
      return b.latestPostOrder - a.latestPostOrder;
    });

    return candidates.map((c) => c.summary);
  });

export const buildThreadDetailTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<ThreadDetail, NotFoundError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const threadRow = yield* loadThreadRowTx(sql, threadId);
    const projectRow = yield* loadProjectRowTx(sql, threadRow.project_id);
    const project = yield* buildProjectViewTx(sql, projectRow);

    const postRows = yield* sql<PostRow>`
      SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
             client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
             reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
      FROM posts
      WHERE thread_id = ${threadId}
      ORDER BY sequence ASC
    `;

    const pendingRows = yield* sql<{ readonly post_id: string }>`
      SELECT post_id FROM pending_questions WHERE thread_id = ${threadId}
    `;
    const pendingSet = new Set(pendingRows.map((r) => r.post_id));

    const taRows = yield* sql<ThreadAgentRow>`
      SELECT id, thread_id, registered_agent_id, name, session_id, created_at
      FROM thread_agents
      WHERE thread_id = ${threadId}
      ORDER BY created_at ASC, id ASC
    `;
    const threadAgents = taRows.map(toThreadAgentView);
    const taNameById = new Map<string, string>(taRows.map((ta) => [ta.id, ta.name]));

    const workRows = yield* sql<WorkRow>`
      SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
             stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
      FROM works
      WHERE thread_id = ${threadId} AND kind IN ('worker', 'router')
    `;

    const workByPostId = new Map<string, WorkView>();
    if (workRows.length > 0) {
      // Batch latest run per work in this Thread in a single query.
      const latestRunRows = yield* sql<RunRow>`
        SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
               native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
               published_post_id, released_at, created_at, updated_at
        FROM (
          SELECT r.id, r.work_id, r.thread_id, r.session_id, r.workspace_id, r.status, r.os_pgid, r.os_boot_id, r.os_pgid_start_time,
                 r.native_session_id, r.mentionable_targets_json, r.terminal_output, r.failure_code, r.failure_message,
                 r.published_post_id, r.released_at, r.created_at, r.updated_at,
                 ROW_NUMBER() OVER (PARTITION BY r.work_id ORDER BY r.created_at DESC, r.rowid DESC) AS rn
          FROM runs r
          WHERE r.thread_id = ${threadId}
        )
        WHERE rn = 1
      `;
      const latestRunByWorkId = new Map<string, RunRow>(latestRunRows.map((run) => [run.work_id, run]));

      // Batch unreleased worker_preparation runs linked to works in this Thread.
      const unreleasedPrepRows = yield* sql<{ readonly work_id: string }>`
        SELECT DISTINCT wic.work_id
        FROM worker_initial_contexts wic
        JOIN runs r ON r.work_id = wic.preparation_work_id
        WHERE r.thread_id = ${threadId}
          AND wic.preparation_work_id IS NOT NULL
          AND r.released_at IS NULL
      `;
      const unreleasedPrepWorkIds = new Set<string>(unreleasedPrepRows.map((row) => row.work_id));

      for (const workRow of workRows) {
        const threadAgentName =
          workRow.kind === 'worker' && workRow.thread_agent_id !== null
            ? (taNameById.get(workRow.thread_agent_id) ?? workRow.thread_agent_id)
            : ROUTER_AGENT_NAME;
        workByPostId.set(
          workRow.post_id,
          assembleWorkView(workRow, {
            threadAgentName,
            latestRun: latestRunByWorkId.get(workRow.id),
            hasUnreleasedPrepRun: workRow.kind === 'worker' && unreleasedPrepWorkIds.has(workRow.id),
          }),
        );
      }
    }

    const isClosed = threadRow.closed_at !== null;
    const posts: Array<PostView> = postRows.map((postRow) =>
      toPostView(postRow, {
        needsReply: !isClosed && pendingSet.has(postRow.id),
        work: workByPostId.get(postRow.id),
      }),
    );

    const wsRows = yield* sql<ThreadWorkspaceRow>`
      SELECT id, thread_id, project_id, directory_binding_id, command_id, state,
             kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
      FROM thread_workspaces
      WHERE thread_id = ${threadId}
    `;
    const wsRow = wsRows[0];
    let workspace: WorkspaceView | undefined;
    if (wsRow !== undefined) {
      const effectiveBinding =
        wsRow.directory_binding_id !== null
          ? yield* loadProjectDirectoryBindingByIdTx(sql, wsRow.directory_binding_id)
          : yield* loadCurrentProjectDirectoryRowTx(sql, wsRow.project_id);
      workspace = toWorkspaceView(wsRow, effectiveBinding);
    }

    return {
      thread: toThreadView(threadRow),
      project,
      posts,
      threadAgents,
      ...(workspace !== undefined ? { workspace } : {}),
    };
  });

export const readThreadPageTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
  afterSequence: number,
  pageSize = 50,
): Effect.Effect<WorkerReadThreadResponse, NotFoundError | SqlError.SqlError> =>
  Effect.gen(function* () {
    const threadRow = yield* loadThreadRowTx(sql, threadId);
    const limit = Math.max(1, pageSize);

    const postRows = yield* sql<PostRow>`
      SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
             client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
             reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
      FROM posts
      WHERE thread_id = ${threadId} AND sequence > ${afterSequence}
      ORDER BY sequence ASC
      LIMIT ${limit + 1}
    `;

    const hasMore = postRows.length > limit;
    const pageRows = hasMore ? postRows.slice(0, limit) : postRows;

    const pendingRows = yield* sql<{ readonly post_id: string }>`
      SELECT post_id FROM pending_questions WHERE thread_id = ${threadId}
    `;
    const pendingSet = new Set(pendingRows.map((r) => r.post_id));
    const isClosed = threadRow.closed_at !== null;

    const maxRevByPostId =
      pageRows.length > 0
        ? yield* loadMaxPostRevisionsTx(sql, threadId, {
            minSequence: pageRows[0]!.sequence,
            maxSequence: pageRows[pageRows.length - 1]!.sequence,
          })
        : new Map<string, number>();

    const posts: Array<ReadThreadPostView> = pageRows.map((row) => {
      const revision = maxRevByPostId.get(row.id) ?? 1;
      const mention = toMentionViewFromPost(row);
      const editedBy: PostAuthor | undefined =
        row.edited_by_kind !== null && row.edited_by_id !== null && row.edited_by_name !== null
          ? { kind: row.edited_by_kind, id: row.edited_by_id, name: row.edited_by_name }
          : undefined;
      return {
        id: row.id,
        sequence: row.sequence,
        revision,
        author: {
          kind: row.author_kind,
          id: row.author_id,
          name: row.author_name,
        },
        body: row.current_body,
        createdAt: row.created_at,
        ...(mention !== undefined ? { mention } : {}),
        ...(row.reply_to_post_id !== null ? { replyToPostId: row.reply_to_post_id } : {}),
        ...(!isClosed && pendingSet.has(row.id) ? { needsReply: true } : {}),
        ...(row.edited_at !== null ? { editedAt: row.edited_at } : {}),
        ...(editedBy !== undefined ? { editedBy } : {}),
      };
    });

    const taRows = yield* sql<ThreadAgentRow>`
      SELECT id, thread_id, registered_agent_id, name, session_id, created_at
      FROM thread_agents
      WHERE thread_id = ${threadId}
      ORDER BY created_at ASC, id ASC
    `;

    const lastPost = pageRows[pageRows.length - 1];
    return {
      thread: toThreadView(threadRow),
      posts,
      threadAgents: taRows.map(toThreadAgentView),
      hasMore,
      ...(hasMore && lastPost !== undefined ? { nextAfterSequence: lastPost.sequence } : {}),
    };
  });

// ---------------------------------------------------------------------------
// Mention Resolution & Atomic Work Creation
// ---------------------------------------------------------------------------

export interface ResolveMentionInputResult {
  readonly mentionView: MentionView;
  readonly registeredAgent?: RegisteredAgentRow | undefined;
  readonly threadAgent?: ThreadAgentRow | undefined;
}

export const resolveMentionInputTx = (
  sql: SqlClient.SqlClient,
  threadId: string,
  mention: MentionInput,
  options?: { readonly allowThreadAgent?: boolean | undefined },
): Effect.Effect<ResolveMentionInputResult, BadRequestError | NotFoundError | SqlError.SqlError> =>
  Effect.gen(function* () {
    if (mention.kind === 'registered_agent') {
      const rows = yield* sql<RegisteredAgentRow>`
        SELECT id, name, driver_id, model, options_json, created_at
        FROM registered_agents
        WHERE id = ${mention.id}
      `;
      const ra = rows[0];
      if (ra === undefined) {
        return yield* new NotFoundError({ message: `RegisteredAgent "${mention.id}" not found` });
      }
      return {
        mentionView: { kind: 'registered_agent', id: ra.id, name: ra.name },
        registeredAgent: ra,
      };
    }

    if (mention.kind === 'thread_agent') {
      if (options?.allowThreadAgent === false) {
        return yield* new BadRequestError({
          message: 'Cannot mention an existing ThreadAgent when creating a new Thread',
        });
      }
      const rows = yield* sql<ThreadAgentRow>`
        SELECT id, thread_id, registered_agent_id, name, session_id, created_at
        FROM thread_agents
        WHERE id = ${mention.id} AND thread_id = ${threadId}
      `;
      const ta = rows[0];
      if (ta === undefined) {
        return yield* new NotFoundError({
          message: `ThreadAgent "${mention.id}" not found in Thread "${threadId}"`,
        });
      }
      return {
        mentionView: { kind: 'thread_agent', id: ta.id, name: ta.name },
        threadAgent: ta,
      };
    }

    if (mention.id !== ROUTER_AGENT_ID) {
      return yield* new BadRequestError({
        message: `Invalid RouterAgent id "${mention.id}"; expected "${ROUTER_AGENT_ID}"`,
      });
    }
    return {
      mentionView: { kind: 'router_agent', id: ROUTER_AGENT_ID, name: ROUTER_AGENT_NAME },
    };
  });

export interface CreateWorkForMentionParams {
  readonly projectId: string;
  readonly threadId: string;
  readonly postId: string;
  readonly mention: MentionView;
  readonly now: string;
  readonly inlineWorkerContext?: WorkerContextSelection | undefined;
  readonly workerPrepTimeoutMs?: number | undefined;
}

export interface CreatedWorkResult {
  readonly workId: string;
  readonly preparationWorkId?: string | undefined;
  readonly threadAgent?: ThreadAgentRow | undefined;
}

export const createWorkForMentionTx = (
  tx: TransactionContext,
  params: CreateWorkForMentionParams,
): Effect.Effect<
  CreatedWorkResult | undefined,
  BadRequestError | NotFoundError | ConflictError | RouterAgentRequiredError | SqlError.SqlError
> =>
  Effect.gen(function* () {
    const { sql } = tx;
    const { projectId, threadId, postId, mention, now, inlineWorkerContext } = params;

    if (mention.kind === 'user') {
      if (inlineWorkerContext !== undefined) {
        return yield* new BadRequestError({
          message: 'workerContext is only valid when mentioning a registered_agent',
        });
      }
      return undefined;
    }

    if (mention.kind === 'router_agent') {
      if (inlineWorkerContext !== undefined) {
        return yield* new BadRequestError({
          message: 'workerContext is only valid when mentioning a registered_agent',
        });
      }
      const routerSession = yield* ensureRouterSessionTx(sql, projectId, now);
      const sequence = yield* nextSessionWorkSequenceTx(sql, routerSession.id);
      const workId = newWorkId();
      yield* sql`
        INSERT INTO works (
          id, thread_id, post_id, kind, thread_agent_id, session_id,
          sequence, state, stop_requested_at, diagnostic_phase, diagnostic_message,
          created_at, updated_at
        ) VALUES (
          ${workId}, ${threadId}, ${postId}, 'router', ${null}, ${routerSession.id},
          ${sequence}, 'queued', ${null}, ${null}, ${null},
          ${now}, ${now}
        )
      `;
      return { workId };
    }

    if (mention.kind === 'thread_agent') {
      if (inlineWorkerContext !== undefined) {
        return yield* new BadRequestError({
          message: 'workerContext is only valid when mentioning a registered_agent',
        });
      }
      const taRows = yield* sql<ThreadAgentRow>`
        SELECT id, thread_id, registered_agent_id, name, session_id, created_at
        FROM thread_agents
        WHERE id = ${mention.id} AND thread_id = ${threadId}
      `;
      const ta = taRows[0];
      if (ta === undefined) {
        return yield* new NotFoundError({
          message: `ThreadAgent "${mention.id}" not found in Thread "${threadId}"`,
        });
      }
      const sequence = yield* nextSessionWorkSequenceTx(sql, ta.session_id);
      const workId = newWorkId();
      yield* sql`
        INSERT INTO works (
          id, thread_id, post_id, kind, thread_agent_id, session_id,
          sequence, state, stop_requested_at, diagnostic_phase, diagnostic_message,
          created_at, updated_at
        ) VALUES (
          ${workId}, ${threadId}, ${postId}, 'worker', ${ta.id}, ${ta.session_id},
          ${sequence}, 'queued', ${null}, ${null}, ${null},
          ${now}, ${now}
        )
      `;
      return { workId, threadAgent: ta };
    }

    // mention.kind === 'registered_agent'
    const raRows = yield* sql<RegisteredAgentRow>`
      SELECT id, name, driver_id, model, options_json, created_at
      FROM registered_agents
      WHERE id = ${mention.id}
    `;
    const ra = raRows[0];
    if (ra === undefined) {
      return yield* new NotFoundError({ message: `RegisteredAgent "${mention.id}" not found` });
    }

    // Ensure the Thread has a workspace binding (or create one if project has a directory).
    const existingWs = yield* sql<ThreadWorkspaceRow>`
      SELECT id, thread_id, project_id, directory_binding_id, command_id, state,
             kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
      FROM thread_workspaces
      WHERE thread_id = ${threadId}
    `;
    if (existingWs[0] === undefined) {
      const currentDir = yield* loadCurrentProjectDirectoryRowTx(sql, projectId);
      if (currentDir === undefined) {
        return yield* new BadRequestError({
          message: `Project "${projectId}" does not have a directory configured; configure a project directory before assigning a Worker`,
        });
      }
      const wsId = newWorkspaceId();
      const commandId = newCommandId();
      // Keep directory_binding_id NULL until the scheduler dispatches preparation against a ready binding,
      // so project directory rebinding automatically retargets unfixed queued workspaces.
      yield* sql`
        INSERT INTO thread_workspaces (
          id, thread_id, project_id, directory_binding_id, command_id, state,
          kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
        ) VALUES (
          ${wsId}, ${threadId}, ${projectId}, ${null}, ${commandId}, 'queued',
          ${null}, ${null}, ${null}, ${null}, ${null}, ${now}, ${now}
        )
      `;
    }

    // Validate inline workerContext if supplied by Christina.
    let validatedSelection: WorkerContextSelection | undefined;
    if (inlineWorkerContext !== undefined) {
      validatedSelection = yield* validateWorkerContextSelectionTx(sql, threadId, inlineWorkerContext);
    }

    // Allocate unique ThreadAgent name in this Thread, avoiding global RegisteredAgent names and reserved aliases.
    const existingTaRows = yield* sql<{ readonly name: string }>`
      SELECT name FROM thread_agents WHERE thread_id = ${threadId}
    `;
    const existingRaRows = yield* sql<{ readonly name: string }>`
      SELECT name FROM registered_agents
    `;
    const taName = allocateThreadAgentName(ra.name, [
      ...existingTaRows.map((r) => r.name),
      ...existingRaRows.map((r) => r.name),
      'christina',
      'you',
      LOCAL_USER_ID,
      LOCAL_USER_NAME,
    ]);

    const options = parseOptionsJson(ra.options_json);
    const execConfig = normalizeExecutionConfig({
      driverId: ra.driver_id,
      ...(ra.model !== null ? { model: ra.model } : {}),
      ...(options !== undefined ? { options } : {}),
    });

    const sessionId = newSessionId();
    yield* sql`
      INSERT INTO sessions (
        id, kind, project_id, thread_id, registered_agent_id,
        driver_id, config_json, native_session_id, created_at, updated_at
      ) VALUES (
        ${sessionId}, 'worker', ${projectId}, ${threadId}, ${ra.id},
        ${execConfig.driverId}, ${JSON.stringify(execConfig)}, ${null}, ${now}, ${now}
      )
    `;

    const taId = newThreadAgentId();
    yield* sql`
      INSERT INTO thread_agents (
        id, thread_id, registered_agent_id, name, session_id, created_at
      ) VALUES (
        ${taId}, ${threadId}, ${ra.id}, ${taName}, ${sessionId}, ${now}
      )
    `;

    const workId = newWorkId();
    yield* sql`
      INSERT INTO works (
        id, thread_id, post_id, kind, thread_agent_id, session_id,
        sequence, state, stop_requested_at, diagnostic_phase, diagnostic_message,
        created_at, updated_at
      ) VALUES (
        ${workId}, ${threadId}, ${postId}, 'worker', ${taId}, ${sessionId},
        1, 'queued', ${null}, ${null}, ${null},
        ${now}, ${now}
      )
    `;

    let preparationWorkId: string | undefined;
    if (validatedSelection !== undefined) {
      // Christina supplied inline workerContext — resolve immediately without spawning preparation work.
      yield* sql`
        INSERT INTO worker_initial_contexts (
          work_id, preparation_work_id, deadline_at, selection_json, resolved_at
        ) VALUES (
          ${workId}, ${null}, ${null}, ${JSON.stringify(validatedSelection)}, ${now}
        )
      `;
    } else {
      const routerConfig = yield* loadRouterConfigTx(sql);
      if (routerConfig !== undefined) {
        const routerSession = yield* ensureRouterSessionTx(sql, projectId, now);
        const prepSeq = yield* nextSessionWorkSequenceTx(sql, routerSession.id);
        preparationWorkId = newWorkId();
        yield* sql`
          INSERT INTO works (
            id, thread_id, post_id, kind, thread_agent_id, session_id,
            sequence, state, stop_requested_at, diagnostic_phase, diagnostic_message,
            created_at, updated_at
          ) VALUES (
            ${preparationWorkId}, ${threadId}, ${postId}, 'worker_preparation', ${null}, ${routerSession.id},
            ${prepSeq}, 'queued', ${null}, ${null}, ${null},
            ${now}, ${now}
          )
        `;

        const schedulerCfg = yield* SchedulerConfig;
        const timeoutMs = params.workerPrepTimeoutMs ?? schedulerCfg.workerPrepTimeoutMs;
        const nowInstant = yield* DateTime.now;
        const deadline = DateTime.formatIso(
          DateTime.addDuration(nowInstant, `${Math.max(1, Math.round(timeoutMs))} millis`),
        );

        yield* sql`
          INSERT INTO worker_initial_contexts (
            work_id, preparation_work_id, deadline_at, selection_json, resolved_at
          ) VALUES (
            ${workId}, ${preparationWorkId}, ${deadline}, ${null}, ${null}
          )
        `;
      } else {
        yield* sql`
          INSERT INTO worker_initial_contexts (
            work_id, preparation_work_id, deadline_at, selection_json, resolved_at
          ) VALUES (
            ${workId}, ${null}, ${null}, ${'{}'}, ${now}
          )
        `;
      }
    }

    return {
      workId,
      ...(preparationWorkId !== undefined ? { preparationWorkId } : {}),
      threadAgent: {
        id: taId,
        thread_id: threadId,
        registered_agent_id: ra.id,
        name: taName,
        session_id: sessionId,
        created_at: now,
      },
    };
  });

// ---------------------------------------------------------------------------
// Atomic Post Publication & Final Run Reply Publication
// ---------------------------------------------------------------------------

export interface InsertPostTxParams {
  readonly projectId: string;
  readonly threadId: string;
  readonly author: PostAuthor;
  readonly body: string;
  readonly now: string;
  readonly clientId?: string | undefined;
  readonly mention?: MentionView | undefined;
  readonly replyToPostId?: string | undefined;
  readonly inlineWorkerContext?: WorkerContextSelection | undefined;
  readonly workerPrepTimeoutMs?: number | undefined;
}

export interface InsertedPostTxResult {
  readonly postRow: PostRow;
  readonly workResult?: CreatedWorkResult | undefined;
}

export const insertPostWithSideEffectsTx = (
  tx: TransactionContext,
  params: InsertPostTxParams,
): Effect.Effect<
  InsertedPostTxResult,
  BadRequestError | NotFoundError | ConflictError | RouterAgentRequiredError | SqlError.SqlError
> =>
  Effect.gen(function* () {
    const { sql } = tx;
    const sequence = yield* nextPostSequenceTx(sql, params.threadId);
    const postId = newPostId();

    yield* sql`
      INSERT INTO posts (
        id, thread_id, sequence, author_kind, author_id, author_name,
        client_id, initial_body, current_body,
        mention_kind, mention_id, mention_name,
        reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name,
        created_at
      ) VALUES (
        ${postId}, ${params.threadId}, ${sequence}, ${params.author.kind}, ${params.author.id}, ${params.author.name},
        ${params.clientId ?? null}, ${params.body}, ${params.body},
        ${params.mention?.kind ?? null}, ${params.mention?.id ?? null}, ${params.mention?.name ?? null},
        ${params.replyToPostId ?? null}, ${null}, ${null}, ${null}, ${null},
        ${params.now}
      )
    `;

    yield* sql`
      UPDATE threads SET updated_at = ${params.now} WHERE id = ${params.threadId}
    `;

    if (params.mention?.kind === 'user') {
      yield* sql`
        INSERT INTO pending_questions (post_id, thread_id, created_at)
        VALUES (${postId}, ${params.threadId}, ${params.now})
      `;
    }

    let workResult: CreatedWorkResult | undefined;
    if (params.mention !== undefined) {
      workResult = yield* createWorkForMentionTx(tx, {
        projectId: params.projectId,
        threadId: params.threadId,
        postId,
        mention: params.mention,
        now: params.now,
        inlineWorkerContext: params.inlineWorkerContext,
        workerPrepTimeoutMs: params.workerPrepTimeoutMs,
      });
    } else if (params.inlineWorkerContext !== undefined) {
      return yield* new BadRequestError({
        message: 'workerContext is only valid when mentioning a registered_agent',
      });
    }

    const insertedRows = yield* sql<PostRow>`
      SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
             client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
             reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
      FROM posts
      WHERE id = ${postId}
    `;

    yield* tx.notify({ threads: true, threadIds: [params.threadId] });

    return {
      postRow: insertedRows[0]!,
      ...(workResult !== undefined ? { workResult } : {}),
    };
  });

export type PublishTerminalReplyOutcome =
  | { readonly status: 'already_published'; readonly postId: string }
  | { readonly status: 'skipped_preparation' }
  | { readonly status: 'published'; readonly postId: string; readonly spawnedFollowUpWork: boolean }
  | { readonly status: 'validation_failed'; readonly message: string };

const runInSavepointTx = <A, E, R>(
  tx: TransactionContext,
  body: (innerTx: TransactionContext) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError.SqlError, R> =>
  Effect.gen(function* () {
    const stagedChanges: Array<ViewChangeInput> = [];
    const innerTx: TransactionContext = {
      sql: tx.sql,
      notify: (change) =>
        Effect.sync(() => {
          stagedChanges.push(change);
        }),
    };
    const result = yield* tx.sql.withTransaction(body(innerTx));
    for (const change of stagedChanges) {
      yield* tx.notify(change);
    }
    return result;
  });

/**
 * Atomically validates and publishes a Run's terminal output as its final Thread Post.
 * Shared by both normal Scheduler completion and StartupRecovery so both paths enforce
 * identical idempotency, mention validation, pending question, and follow-up work rules.
 */
export const publishRunTerminalReplyTx = (
  tx: TransactionContext,
  params: {
    readonly runId: string;
    readonly output: string;
    readonly targets: MentionableTargets;
    readonly now: string;
  },
): Effect.Effect<PublishTerminalReplyOutcome, SqlError.SqlError> =>
  Effect.gen(function* () {
    const { sql } = tx;
    const runRows = yield* sql<RunRow>`
      SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
             native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
             published_post_id, released_at, created_at, updated_at
      FROM runs
      WHERE id = ${params.runId}
    `;
    const run = runRows[0];
    if (run === undefined) {
      return { status: 'validation_failed', message: `Run "${params.runId}" not found` };
    }

    if (run.published_post_id !== null) {
      return { status: 'already_published', postId: run.published_post_id };
    }

    const workRows = yield* sql<WorkRow>`
      SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
             stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
      FROM works
      WHERE id = ${run.work_id}
    `;
    const work = workRows[0];
    if (work === undefined) {
      return { status: 'validation_failed', message: `Work "${run.work_id}" not found` };
    }

    if (work.kind === 'worker_preparation') {
      return { status: 'skipped_preparation' };
    }

    const trimmedBody = params.output.trim();
    if (trimmedBody.length === 0) {
      return { status: 'validation_failed', message: 'Final reply body cannot be empty' };
    }
    const outputByteLength = Buffer.byteLength(params.output, 'utf8');
    if (outputByteLength > MAX_POST_BODY_BYTES) {
      return {
        status: 'validation_failed',
        message: `Post body exceeds maximum size of ${MAX_POST_BODY_BYTES} bytes (got ${outputByteLength} bytes)`,
      };
    }

    const threadRows = yield* sql<ThreadRow>`
      SELECT id, project_id, client_id, creation_fingerprint, title, tags_json,
             closed_at, created_at, updated_at
      FROM threads
      WHERE id = ${work.thread_id}
    `;
    const thread = threadRows[0];
    if (thread === undefined) {
      return { status: 'validation_failed', message: `Thread "${work.thread_id}" not found` };
    }
    if (thread.closed_at !== null) {
      return { status: 'validation_failed', message: `Thread "${thread.id}" is closed and cannot receive new posts` };
    }

    if (work.kind === 'router') {
      // Christina's final reply is published as a plain post authored by Christina.
      const insertResult = yield* Effect.result(
        runInSavepointTx(tx, (innerTx) =>
          insertPostWithSideEffectsTx(innerTx, {
            projectId: thread.project_id,
            threadId: thread.id,
            author: ROUTER_AUTHOR,
            body: trimmedBody,
            now: params.now,
          }),
        ),
      );
      if (Result.isFailure(insertResult)) {
        const err = insertResult.failure;
        if (err._tag === 'SqlError') {
          return yield* Effect.fail(err);
        }
        return { status: 'validation_failed', message: err.message };
      }

      const postId = insertResult.success.postRow.id;
      yield* sql`
        UPDATE runs SET published_post_id = ${postId}, updated_at = ${params.now}
        WHERE id = ${run.id}
      `;
      return { status: 'published', postId, spawnedFollowUpWork: false };
    }

    // work.kind === 'worker'
    const parsedMention = parseWorkerMentionSync(trimmedBody, params.targets);
    if (!parsedMention.ok) {
      return { status: 'validation_failed', message: parsedMention.message };
    }

    const taRows = yield* sql<ThreadAgentRow>`
      SELECT id, thread_id, registered_agent_id, name, session_id, created_at
      FROM thread_agents
      WHERE id = ${work.thread_agent_id}
    `;
    const ta = taRows[0];
    if (ta === undefined) {
      return { status: 'validation_failed', message: `ThreadAgent "${work.thread_agent_id}" not found` };
    }

    const insertResult = yield* Effect.result(
      runInSavepointTx(tx, (innerTx) =>
        insertPostWithSideEffectsTx(innerTx, {
          projectId: thread.project_id,
          threadId: thread.id,
          author: { kind: 'agent', id: ta.id, name: ta.name },
          body: trimmedBody,
          now: params.now,
          mention: parsedMention.value.mention,
        }),
      ),
    );

    if (Result.isFailure(insertResult)) {
      const err = insertResult.failure;
      if (err._tag === 'SqlError') {
        return yield* Effect.fail(err);
      }
      return { status: 'validation_failed', message: err.message };
    }

    const postId = insertResult.success.postRow.id;
    yield* sql`
      UPDATE runs SET published_post_id = ${postId}, updated_at = ${params.now}
      WHERE id = ${run.id}
    `;
    return {
      status: 'published',
      postId,
      spawnedFollowUpWork: insertResult.success.workResult !== undefined,
    };
  });
