import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type MentionView,
  type RouterToolInput,
  type RouterToolResponse,
  type ThreadSummary,
  type WorkerPostInput,
  type WorkerPostResponse,
  type WorkerReadThreadQuery,
  type WorkerReadThreadResponse,
  type WorkView,
} from '@amadeus/contract';
import type { ToolTokenGrant } from '@amadeus/execution';
import { DateTime, Effect, Option } from 'effect';
import { SchedulerWakeup, type SchedulerWakeupHandle } from './config.ts';
import type { AmadeusDb, TransactionContext } from './db/transactor.ts';
import {
  fingerprintPayload,
  newThreadId,
  ROUTER_AGENT_ID,
  ROUTER_AGENT_NAME,
  ROUTER_AUTHOR,
  validateAndNormalizeTags,
} from './ids.ts';
import {
  buildWorkViewTx,
  getCurrentPostRevisionNumberTx,
  hasActiveWorkOrUnreleasedRunOnThreadTx,
  insertPostWithSideEffectsTx,
  loadMentionableTargetsTx,
  loadThreadRowTx,
  parseMentionableTargetsJson,
  parseTagsJson,
  readThreadPageTx,
  resolveMentionInputTx,
  toAgentView,
  toPostPreview,
  toPostView,
  toThreadView,
  validateWorkerContextSelectionTx,
  type PostRow,
  type RegisteredAgentRow,
  type RunRow,
  type ThreadAgentRow,
  type ThreadRow,
  type WorkerInitialContextRow,
  type WorkRow,
} from './internal/store.ts';
import { parseWorkerMentionSync } from './mentions.ts';
import { RunMentionTargets, type RunMentionTargetsStore } from './run-targets.ts';

export type WorkerPostError = BadRequestError | ForbiddenError | NotFoundError | ConflictError;
export type WorkerReadThreadError = BadRequestError | ForbiddenError | NotFoundError;
export type RouterToolError = BadRequestError | ForbiddenError | NotFoundError | ConflictError;

export interface ToolsOperations {
  readonly invokeWorkerPost: (
    grant: ToolTokenGrant,
    input: WorkerPostInput,
  ) => Effect.Effect<WorkerPostResponse, WorkerPostError>;
  readonly invokeWorkerReadThread: (
    grant: ToolTokenGrant,
    query: WorkerReadThreadQuery,
  ) => Effect.Effect<WorkerReadThreadResponse, WorkerReadThreadError>;
  readonly invokeRouterTool: (
    grant: ToolTokenGrant,
    input: RouterToolInput,
  ) => Effect.Effect<RouterToolResponse, RouterToolError>;
}

interface AgentPostOperationRow {
  readonly run_id: string;
  readonly request_id: string;
  readonly payload_fingerprint: string;
  readonly response_json: string;
}

interface RouterToolOperationRow {
  readonly run_id: string;
  readonly operation_id: string;
  readonly tool_name: string;
  readonly payload_fingerprint: string;
  readonly response_json: string;
}

const requireProjectThreadTx = (
  tx: TransactionContext,
  threadId: string,
  expectedProjectId: string,
): Effect.Effect<ThreadRow, NotFoundError | ForbiddenError | import('effect/sql').SqlError.SqlError> =>
  Effect.gen(function* () {
    const thread = yield* loadThreadRowTx(tx.sql, threadId);
    if (thread.project_id !== expectedProjectId) {
      return yield* new ForbiddenError({
        message: `Thread "${threadId}" does not belong to project "${expectedProjectId}"`,
      });
    }
    return thread;
  });

export interface ToolsOperationsOptions {
  readonly wakeup?: SchedulerWakeupHandle | undefined;
  readonly runTargets?: RunMentionTargetsStore | undefined;
  readonly workerPrepTimeoutMs?: number | undefined;
}

export function makeToolsOperations(db: AmadeusDb['Service'], options?: ToolsOperationsOptions): ToolsOperations {
  const notifyScheduler = Effect.gen(function* () {
    if (options?.wakeup !== undefined) {
      yield* options.wakeup.notify;
    } else {
      const wakeup = yield* SchedulerWakeup;
      yield* wakeup.notify;
    }
  });
  const invokeWorkerPost = Effect.fn('Tools.invokeWorkerPost')(function* (
    grant: ToolTokenGrant,
    input: WorkerPostInput,
  ) {
    if (grant.role !== 'worker') {
      return yield* new ForbiddenError({ message: 'Only Worker runs may invoke worker/post' });
    }

    const requestId = input.requestId.trim();
    const trimmedBody = input.body.trim();
    if (requestId.length === 0) {
      return yield* new BadRequestError({ message: 'requestId cannot be empty' });
    }
    if (trimmedBody.length === 0) {
      return yield* new BadRequestError({ message: 'Post body cannot be empty' });
    }

    const payloadFingerprint = fingerprintPayload({ body: input.body });
    const nowInstant = yield* DateTime.now;
    const now = DateTime.formatIso(nowInstant);
    const targetsStore = options?.runTargets ?? (yield* RunMentionTargets);

    const outcome = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const runRows = yield* tx.sql<RunRow>`
            SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                   native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                   published_post_id, released_at, created_at, updated_at
            FROM runs
            WHERE id = ${grant.runId}
          `;
          const run = runRows[0];
          if (run === undefined || run.released_at !== null || run.thread_id !== grant.threadId) {
            return yield* new ForbiddenError({
              message: `Run "${grant.runId}" is no longer active for worker/post`,
            });
          }

          const workRows = yield* tx.sql<WorkRow>`
            SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                   stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
            FROM works
            WHERE id = ${run.work_id}
          `;
          const work = workRows[0];
          if (work === undefined || work.kind !== 'worker') {
            return yield* new ForbiddenError({ message: `Run "${grant.runId}" does not belong to a Worker work` });
          }

          // Check idempotent replay first on (run_id, request_id).
          const existingOpRows = yield* tx.sql<AgentPostOperationRow>`
            SELECT run_id, request_id, payload_fingerprint, response_json
            FROM agent_post_operations
            WHERE run_id = ${grant.runId} AND request_id = ${requestId}
          `;
          const existingOp = existingOpRows[0];
          if (existingOp !== undefined) {
            if (existingOp.payload_fingerprint !== payloadFingerprint) {
              return yield* new ConflictError({
                message: `requestId "${requestId}" was already used with a different post payload`,
              });
            }
            return {
              response: JSON.parse(existingOp.response_json) as WorkerPostResponse,
              created: false as const,
            };
          }

          if (work.stop_requested_at !== null || work.state === 'stopping') {
            return yield* new ConflictError({
              message: `Work "${work.id}" has been stopped and cannot publish additional posts`,
            });
          }

          const thread = yield* loadThreadRowTx(tx.sql, grant.threadId);
          if (thread.closed_at !== null) {
            return yield* new ConflictError({
              message: `Thread "${grant.threadId}" is closed and cannot receive new posts`,
            });
          }

          const fixedTargets =
            targetsStore.get(grant.runId) ??
            parseMentionableTargetsJson(run.mentionable_targets_json) ??
            (yield* loadMentionableTargetsTx(tx.sql, grant.threadId));
          const parsedMention = parseWorkerMentionSync(input.body, fixedTargets);
          if (!parsedMention.ok) {
            return yield* new BadRequestError({ message: parsedMention.message });
          }

          const threadAgentId = grant.threadAgentId ?? work.thread_agent_id;
          const taRows = yield* tx.sql<ThreadAgentRow>`
            SELECT id, thread_id, registered_agent_id, name, session_id, created_at
            FROM thread_agents
            WHERE id = ${threadAgentId}
          `;
          const ta = taRows[0];
          if (ta === undefined) {
            return yield* new NotFoundError({ message: `ThreadAgent "${threadAgentId}" not found` });
          }

          const inserted = yield* insertPostWithSideEffectsTx(tx, {
            projectId: thread.project_id,
            threadId: thread.id,
            author: { kind: 'agent', id: ta.id, name: ta.name },
            body: input.body,
            now,
            mention: parsedMention.value.mention,
            workerPrepTimeoutMs: options?.workerPrepTimeoutMs,
          }).pipe(
            Effect.catchTag('RouterAgentRequiredError', (e) => Effect.fail(new ForbiddenError({ message: e.message }))),
          );

          let workView: WorkView | undefined;
          if (inserted.workResult !== undefined) {
            const spawnedRows = yield* tx.sql<WorkRow>`
              SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                     stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
              FROM works
              WHERE id = ${inserted.workResult.workId}
            `;
            if (spawnedRows[0] !== undefined) {
              workView = yield* buildWorkViewTx(tx.sql, spawnedRows[0]);
            }
          }

          const response: WorkerPostResponse = {
            post: toPostView(inserted.postRow, {
              needsReply: parsedMention.value.targetsHumanUser,
              work: workView,
            }),
          };

          yield* tx.sql`
            INSERT INTO agent_post_operations (run_id, request_id, payload_fingerprint, response_json, created_at)
            VALUES (${grant.runId}, ${requestId}, ${payloadFingerprint}, ${JSON.stringify(response)}, ${now})
          `;

          return { response, created: true as const };
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    if (outcome.created) {
      yield* notifyScheduler;
    }

    return outcome.response;
  });

  const invokeWorkerReadThread = Effect.fn('Tools.invokeWorkerReadThread')(function* (
    grant: ToolTokenGrant,
    query: WorkerReadThreadQuery,
  ) {
    if (grant.role !== 'worker') {
      return yield* new ForbiddenError({ message: 'Only Worker runs may invoke worker/read-thread' });
    }

    const threadId = query.threadId.trim();
    if (threadId.length === 0) {
      return yield* new BadRequestError({ message: 'threadId cannot be empty' });
    }

    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const runRows = yield* tx.sql<{ readonly id: string; readonly released_at: string | null }>`
            SELECT id, released_at FROM runs WHERE id = ${grant.runId}
          `;
          if (runRows[0] === undefined || runRows[0].released_at !== null) {
            return yield* new ForbiddenError({
              message: `Run "${grant.runId}" is no longer active for worker/read-thread`,
            });
          }

          yield* requireProjectThreadTx(tx, threadId, grant.projectId);
          return yield* readThreadPageTx(tx.sql, threadId, query.afterSequence ?? 0, 50);
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const invokeRouterTool = Effect.fn('Tools.invokeRouterTool')(function* (
    grant: ToolTokenGrant,
    input: RouterToolInput,
  ) {
    if (grant.role !== 'router') {
      return yield* new ForbiddenError({ message: 'Only Christina (Router) runs may invoke router tools' });
    }

    const nowInstant = yield* DateTime.now;
    const now = DateTime.formatIso(nowInstant);

    const outcome = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const runRows = yield* tx.sql<RunRow>`
            SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                   native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                   published_post_id, released_at, created_at, updated_at
            FROM runs
            WHERE id = ${grant.runId}
          `;
          const run = runRows[0];
          if (run === undefined || run.released_at !== null) {
            return yield* new ForbiddenError({
              message: `Router run "${grant.runId}" is no longer active`,
            });
          }

          const workRows = yield* tx.sql<WorkRow>`
            SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                   stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
            FROM works
            WHERE id = ${run.work_id}
          `;
          const work = workRows[0];
          if (work === undefined || (work.kind !== 'router' && work.kind !== 'worker_preparation')) {
            return yield* new ForbiddenError({ message: `Run "${grant.runId}" is not a Router run` });
          }

          // Read-only tools: list_threads & read_thread.
          if (input.action === 'list_threads') {
            const threadRows = yield* tx.sql<ThreadRow & { readonly project_name: string }>`
              SELECT t.id, t.project_id, t.client_id, t.creation_fingerprint, t.title, t.tags_json,
                     t.closed_at, t.created_at, t.updated_at, p.name AS project_name
              FROM threads t
              JOIN projects p ON p.id = t.project_id
              WHERE t.project_id = ${grant.projectId}
              ORDER BY t.updated_at DESC, t.created_at DESC
            `;

            const rankedThreads: Array<{
              readonly summary: ThreadSummary;
              readonly hasPending: boolean;
              readonly lastPostOrder: number;
            }> = [];
            for (const row of threadRows) {
              const latestPosts = yield* tx.sql<PostRow>`
                SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                       client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                       reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
                FROM posts
                WHERE thread_id = ${row.id}
                ORDER BY publication_order DESC
                LIMIT 1
              `;
              const latestPost = latestPosts[0];
              if (latestPost === undefined) {
                continue;
              }

              let pendingPost: PostRow | undefined;
              if (row.closed_at === null) {
                const pendingRows = yield* tx.sql<PostRow>`
                  SELECT p.publication_order, p.id, p.thread_id, p.sequence, p.author_kind, p.author_id, p.author_name,
                         p.client_id, p.initial_body, p.current_body, p.mention_kind, p.mention_id, p.mention_name,
                         p.reply_to_post_id, p.edited_at, p.edited_by_kind, p.edited_by_id, p.edited_by_name, p.created_at
                  FROM pending_questions pq
                  JOIN posts p ON p.id = pq.post_id
                  WHERE pq.thread_id = ${row.id}
                  ORDER BY p.publication_order ASC
                  LIMIT 1
                `;
                pendingPost = pendingRows[0];
              }

              const tags = parseTagsJson(row.tags_json);
              rankedThreads.push({
                hasPending: pendingPost !== undefined,
                lastPostOrder: latestPost.publication_order,
                summary: {
                  id: row.id,
                  projectId: row.project_id,
                  title: row.title,
                  ...(tags.length > 0 ? { tags } : {}),
                  ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}),
                  createdAt: row.created_at,
                  projectName: row.project_name,
                  lastPost: toPostPreview(latestPost),
                  ...(pendingPost !== undefined ? { pendingQuestion: toPostPreview(pendingPost) } : {}),
                },
              });
            }

            rankedThreads.sort((a, b) => {
              if (a.hasPending !== b.hasPending) {
                return a.hasPending ? -1 : 1;
              }
              return b.lastPostOrder - a.lastPostOrder;
            });
            const threads = rankedThreads.map((entry) => entry.summary);

            const agentRows = yield* tx.sql<RegisteredAgentRow>`
              SELECT id, name, driver_id, model, options_json, created_at
              FROM registered_agents
              ORDER BY created_at ASC, id ASC
            `;

            const response: RouterToolResponse = {
              threads,
              registeredAgents: agentRows.map(toAgentView),
            };
            return { response, shouldWake: false };
          }

          if (input.action === 'read_thread') {
            yield* requireProjectThreadTx(tx, input.threadId, grant.projectId);
            const page = yield* readThreadPageTx(tx.sql, input.threadId, input.afterSequence ?? 0, 50);
            const response: RouterToolResponse = { ...page };
            return { response, shouldWake: false };
          }

          if (work.kind === 'worker_preparation' && input.action !== 'prepare_worker_context') {
            return yield* new ForbiddenError({
              message: `Tool "${input.action}" is not allowed during worker_preparation; only read-only tools and prepare_worker_context are permitted`,
            });
          }

          // Write tools: enforce operationId idempotency on (run_id, operation_id).
          const operationId = input.operationId.trim();
          if (operationId.length === 0) {
            return yield* new BadRequestError({ message: 'operationId cannot be empty' });
          }

          const { operationId: _ignoredOpId, ...payloadWithoutOpId } = input;
          const payloadFingerprint = fingerprintPayload(payloadWithoutOpId);

          const existingOpRows = yield* tx.sql<RouterToolOperationRow>`
            SELECT run_id, operation_id, tool_name, payload_fingerprint, response_json
            FROM router_tool_operations
            WHERE run_id = ${grant.runId} AND operation_id = ${operationId}
          `;
          const existingOp = existingOpRows[0];
          if (existingOp !== undefined) {
            if (existingOp.tool_name !== input.action || existingOp.payload_fingerprint !== payloadFingerprint) {
              return yield* new ConflictError({
                message: `operationId "${operationId}" was already used with a different tool or arguments`,
              });
            }
            return {
              response: JSON.parse(existingOp.response_json) as RouterToolResponse,
              shouldWake: false,
            };
          }

          if (work.stop_requested_at !== null || work.state === 'stopping') {
            return yield* new ConflictError({
              message: `Router work "${work.id}" has been stopped and cannot perform write operations`,
            });
          }

          let response: RouterToolResponse;
          let shouldWake = false;

          switch (input.action) {
            case 'prepare_worker_context': {
              if (work.kind !== 'worker_preparation') {
                return yield* new ForbiddenError({
                  message: 'prepare_worker_context can only be invoked during a worker_preparation run',
                });
              }

              const ctxRows = yield* tx.sql<WorkerInitialContextRow>`
                SELECT work_id, preparation_work_id, deadline_at, selection_json, resolved_at
                FROM worker_initial_contexts
                WHERE preparation_work_id = ${work.id}
              `;
              const ctx = ctxRows[0];
              if (ctx === undefined) {
                return yield* new NotFoundError({
                  message: `No worker_initial_contexts entry found for preparation work "${work.id}"`,
                });
              }

              if (ctx.resolved_at !== null) {
                return yield* new ConflictError({
                  message: `Worker initial context for work "${ctx.work_id}" has already been resolved and cannot be overwritten`,
                });
              }
              if (ctx.deadline_at !== null) {
                const deadlineOpt = DateTime.make(ctx.deadline_at);
                if (Option.isSome(deadlineOpt) && DateTime.isGreaterThanOrEqualTo(nowInstant, deadlineOpt.value)) {
                  return yield* new ConflictError({
                    message: `Worker context preparation deadline for work "${ctx.work_id}" has expired`,
                  });
                }
              }

              const targetWorkRows = yield* tx.sql<WorkRow>`
                SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                       stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                FROM works
                WHERE id = ${ctx.work_id}
              `;
              const targetWork = targetWorkRows[0];
              if (targetWork === undefined) {
                return yield* new NotFoundError({ message: `Target Worker work "${ctx.work_id}" not found` });
              }

              const validated = yield* validateWorkerContextSelectionTx(
                tx.sql,
                targetWork.thread_id,
                {
                  ...(input.posts !== undefined ? { posts: input.posts } : {}),
                  ...(input.note !== undefined ? { note: input.note } : {}),
                },
                { excludePostId: targetWork.post_id },
              );

              yield* tx.sql`
                UPDATE worker_initial_contexts
                SET selection_json = ${JSON.stringify(validated)},
                    resolved_at = ${now}
                WHERE work_id = ${ctx.work_id}
              `;

              response = {
                workId: ctx.work_id,
                selection: validated,
              };
              shouldWake = true;
              break;
            }

            case 'create_thread': {
              const title = input.title.trim();
              const body = input.body.trim();
              if (title.length === 0) {
                return yield* new BadRequestError({ message: 'Thread title cannot be empty' });
              }
              if (body.length === 0) {
                return yield* new BadRequestError({ message: 'Post body cannot be empty' });
              }
              if (input.workerContext !== undefined && input.mention === undefined) {
                return yield* new BadRequestError({
                  message: 'workerContext is only valid when mentioning a registered_agent',
                });
              }
              if (input.workerContext?.posts !== undefined && input.workerContext.posts.length > 0) {
                return yield* new BadRequestError({
                  message: 'workerContext.posts cannot reference posts when creating a new Thread',
                });
              }

              const tags = yield* validateAndNormalizeTags(input.tags);
              const threadId = newThreadId();

              let mentionView: MentionView | undefined;
              if (input.mention !== undefined) {
                const resolved = yield* resolveMentionInputTx(tx.sql, threadId, input.mention, {
                  allowThreadAgent: false,
                });
                mentionView = resolved.mentionView;
              }

              yield* tx.sql`
                INSERT INTO threads (
                  id, project_id, client_id, creation_fingerprint, title, tags_json,
                  closed_at, created_at, updated_at
                ) VALUES (
                  ${threadId}, ${grant.projectId}, ${null}, ${null},
                  ${title}, ${JSON.stringify(tags)}, ${null}, ${now}, ${now}
                )
              `;

              const inserted = yield* insertPostWithSideEffectsTx(tx, {
                projectId: grant.projectId,
                threadId,
                author: ROUTER_AUTHOR,
                body: input.body,
                now,
                mention: mentionView,
                // Christina herself assigns the new Worker -> store inline selection directly without spawning worker_preparation.
                inlineWorkerContext: mentionView?.kind === 'registered_agent' ? (input.workerContext ?? {}) : undefined,
              }).pipe(
                Effect.catchTag('RouterAgentRequiredError', (e) =>
                  Effect.fail(new ForbiddenError({ message: e.message })),
                ),
              );

              let workView: WorkView | undefined;
              if (inserted.workResult !== undefined) {
                const spawnedRows = yield* tx.sql<WorkRow>`
                  SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                         stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                  FROM works
                  WHERE id = ${inserted.workResult.workId}
                `;
                if (spawnedRows[0] !== undefined) {
                  workView = yield* buildWorkViewTx(tx.sql, spawnedRows[0]);
                }
              }

              const threadRow = yield* loadThreadRowTx(tx.sql, threadId);
              response = {
                thread: toThreadView(threadRow),
                post: toPostView(inserted.postRow, { work: workView }),
                ...(workView !== undefined ? { work: workView } : {}),
              };
              shouldWake = inserted.workResult !== undefined;
              break;
            }

            case 'update_thread': {
              if (input.title === undefined && input.tags === undefined) {
                return yield* new BadRequestError({
                  message: 'At least one of title or tags must be provided to update_thread',
                });
              }
              const nextTitle = input.title !== undefined ? input.title.trim() : undefined;
              if (nextTitle !== undefined && nextTitle.length === 0) {
                return yield* new BadRequestError({ message: 'Thread title cannot be empty' });
              }
              const nextTags = input.tags !== undefined ? yield* validateAndNormalizeTags(input.tags) : undefined;

              const thread = yield* requireProjectThreadTx(tx, input.threadId, grant.projectId);
              const finalTitle = nextTitle ?? thread.title;
              const finalTagsJson = nextTags !== undefined ? JSON.stringify(nextTags) : thread.tags_json;

              yield* tx.sql`
                UPDATE threads
                SET title = ${finalTitle}, tags_json = ${finalTagsJson}, updated_at = ${now}
                WHERE id = ${thread.id}
              `;

              yield* tx.notify({ threads: true, threadIds: [thread.id] });

              response = {
                thread: toThreadView({
                  ...thread,
                  title: finalTitle,
                  tags_json: finalTagsJson,
                  updated_at: now,
                }),
              };
              break;
            }

            case 'publish_post': {
              const trimmedBody = input.body.trim();
              if (trimmedBody.length === 0) {
                return yield* new BadRequestError({ message: 'Post body cannot be empty' });
              }
              if (input.workerContext !== undefined && input.mention?.kind !== 'registered_agent') {
                return yield* new BadRequestError({
                  message: 'workerContext is only valid when mentioning a registered_agent',
                });
              }

              const thread = yield* requireProjectThreadTx(tx, input.threadId, grant.projectId);
              if (thread.closed_at !== null) {
                return yield* new ConflictError({
                  message: `Thread "${thread.id}" is closed and cannot receive new posts`,
                });
              }

              let mentionView: MentionView | undefined;
              if (input.mention !== undefined) {
                const resolved = yield* resolveMentionInputTx(tx.sql, thread.id, input.mention);
                mentionView = resolved.mentionView;
              }

              const inserted = yield* insertPostWithSideEffectsTx(tx, {
                projectId: grant.projectId,
                threadId: thread.id,
                author: ROUTER_AUTHOR,
                body: input.body,
                now,
                mention: mentionView,
                inlineWorkerContext: mentionView?.kind === 'registered_agent' ? (input.workerContext ?? {}) : undefined,
              }).pipe(
                Effect.catchTag('RouterAgentRequiredError', (e) =>
                  Effect.fail(new ForbiddenError({ message: e.message })),
                ),
              );

              let workView: WorkView | undefined;
              if (inserted.workResult !== undefined) {
                const spawnedRows = yield* tx.sql<WorkRow>`
                  SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                         stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                  FROM works
                  WHERE id = ${inserted.workResult.workId}
                `;
                if (spawnedRows[0] !== undefined) {
                  workView = yield* buildWorkViewTx(tx.sql, spawnedRows[0]);
                }
              }

              response = {
                post: toPostView(inserted.postRow, { work: workView }),
                ...(workView !== undefined ? { work: workView } : {}),
              };
              shouldWake = inserted.workResult !== undefined;
              break;
            }

            case 'edit_post': {
              const trimmedBody = input.body.trim();
              if (trimmedBody.length === 0) {
                return yield* new BadRequestError({ message: 'Edited post body cannot be empty' });
              }

              const thread = yield* requireProjectThreadTx(tx, input.threadId, grant.projectId);
              const postRows = yield* tx.sql<PostRow>`
                SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                       client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                       reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
                FROM posts
                WHERE id = ${input.postId} AND thread_id = ${thread.id}
              `;
              const post = postRows[0];
              if (post === undefined) {
                return yield* new NotFoundError({
                  message: `Post "${input.postId}" not found in Thread "${thread.id}"`,
                });
              }

              const currentRev = yield* getCurrentPostRevisionNumberTx(tx.sql, post.id);
              const pendingRows = yield* tx.sql<{ readonly post_id: string }>`
                SELECT post_id FROM pending_questions WHERE post_id = ${post.id}
              `;
              const needsReply = thread.closed_at === null && pendingRows[0] !== undefined;
              const postWorkRows = yield* tx.sql<WorkRow>`
                SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                       stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
                FROM works
                WHERE post_id = ${post.id} AND kind IN ('worker', 'router')
              `;
              const workView =
                postWorkRows[0] !== undefined ? yield* buildWorkViewTx(tx.sql, postWorkRows[0]) : undefined;

              // Idempotent no-op when body is unchanged: do not create a redundant revision or mutate editedBy.
              if (input.body === post.current_body) {
                response = {
                  post: toPostView(post, { needsReply, work: workView }),
                  revision: currentRev,
                };
                break;
              }

              const nextRev = currentRev + 1;

              yield* tx.sql`
                INSERT INTO post_revisions (
                  post_id, revision_number, body, editor_kind, editor_id, editor_name, created_at
                ) VALUES (
                  ${post.id}, ${nextRev}, ${input.body},
                  ${ROUTER_AUTHOR.kind}, ${ROUTER_AUTHOR.id}, ${ROUTER_AUTHOR.name}, ${now}
                )
              `;

              yield* tx.sql`
                UPDATE posts
                SET current_body = ${input.body},
                    edited_at = ${now},
                    edited_by_kind = ${ROUTER_AUTHOR.kind},
                    edited_by_id = ${ROUTER_AGENT_ID},
                    edited_by_name = ${ROUTER_AGENT_NAME}
                WHERE id = ${post.id}
              `;

              yield* tx.notify({ threads: true, threadIds: [thread.id] });

              const updatedPost: PostRow = {
                ...post,
                current_body: input.body,
                edited_at: now,
                edited_by_kind: ROUTER_AUTHOR.kind,
                edited_by_id: ROUTER_AGENT_ID,
                edited_by_name: ROUTER_AGENT_NAME,
              };

              response = {
                post: toPostView(updatedPost, { needsReply, work: workView }),
                revision: nextRev,
              };
              break;
            }

            case 'close_thread': {
              const thread = yield* requireProjectThreadTx(tx, input.threadId, grant.projectId);
              const isTriggeringThread = thread.id === grant.threadId;

              if (isTriggeringThread) {
                if (work.kind !== 'router') {
                  return yield* new BadRequestError({
                    message: 'Cannot close the triggering Thread during worker_preparation',
                  });
                }
                const finalBody = input.finalBody?.trim();
                if (finalBody === undefined || finalBody.length === 0) {
                  return yield* new BadRequestError({
                    message: 'Closing the triggering Thread requires finalBody with Christina final reply',
                  });
                }
                if (run.published_post_id !== null) {
                  return yield* new ConflictError({
                    message: `Run "${run.id}" has already published its final reply`,
                  });
                }
                if (thread.closed_at !== null) {
                  return yield* new ConflictError({
                    message: `Thread "${thread.id}" is already closed`,
                  });
                }

                // Exempt ONLY the current Router Work!
                const otherActive = yield* hasActiveWorkOrUnreleasedRunOnThreadTx(tx.sql, thread.id, work.id);
                if (otherActive) {
                  return yield* new ConflictError({
                    message: `Cannot close Thread "${thread.id}" while other work is queued, active, or has unreleased resources`,
                  });
                }

                const inserted = yield* insertPostWithSideEffectsTx(tx, {
                  projectId: grant.projectId,
                  threadId: thread.id,
                  author: ROUTER_AUTHOR,
                  body: finalBody,
                  now,
                }).pipe(
                  Effect.catchTag('RouterAgentRequiredError', (e) =>
                    Effect.fail(new ForbiddenError({ message: e.message })),
                  ),
                );

                yield* tx.sql`
                  UPDATE runs
                  SET published_post_id = ${inserted.postRow.id}, updated_at = ${now}
                  WHERE id = ${run.id}
                `;

                yield* tx.sql`
                  UPDATE threads
                  SET closed_at = ${now}, updated_at = ${now}
                  WHERE id = ${thread.id}
                `;

                yield* tx.notify({ threads: true, threadIds: [thread.id] });

                response = {
                  thread: toThreadView({ ...thread, closed_at: now, updated_at: now }),
                  post: toPostView(inserted.postRow),
                };
              } else {
                if (input.finalBody !== undefined) {
                  return yield* new BadRequestError({
                    message: 'finalBody may only be supplied when closing the triggering Thread',
                  });
                }

                const anyActive = yield* hasActiveWorkOrUnreleasedRunOnThreadTx(tx.sql, thread.id);
                if (anyActive) {
                  return yield* new ConflictError({
                    message: `Cannot close Thread "${thread.id}" while work is queued, active, or has unreleased resources`,
                  });
                }

                const closedAt = thread.closed_at ?? now;
                if (thread.closed_at === null) {
                  yield* tx.sql`
                    UPDATE threads
                    SET closed_at = ${closedAt}, updated_at = ${now}
                    WHERE id = ${thread.id}
                  `;
                  yield* tx.notify({ threads: true, threadIds: [thread.id] });
                }

                response = {
                  thread: toThreadView({ ...thread, closed_at: closedAt, updated_at: now }),
                };
              }
              break;
            }

            case 'reopen_thread': {
              const thread = yield* requireProjectThreadTx(tx, input.threadId, grant.projectId);
              if (thread.id === grant.threadId && run.published_post_id !== null) {
                return yield* new ConflictError({
                  message: `Cannot reopen triggering Thread "${thread.id}" after closing it with finalBody in the same run`,
                });
              }
              if (thread.closed_at !== null) {
                yield* tx.sql`
                  UPDATE threads
                  SET closed_at = ${null}, updated_at = ${now}
                  WHERE id = ${thread.id}
                `;
                yield* tx.notify({ threads: true, threadIds: [thread.id] });
              }
              response = {
                thread: toThreadView({ ...thread, closed_at: null, updated_at: now }),
              };
              break;
            }
          }

          yield* tx.sql`
            INSERT INTO router_tool_operations (
              run_id, operation_id, tool_name, payload_fingerprint, response_json, created_at
            ) VALUES (
              ${grant.runId}, ${operationId}, ${input.action}, ${payloadFingerprint}, ${JSON.stringify(response)}, ${now}
            )
          `;

          return { response, shouldWake };
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    if (outcome.shouldWake) {
      yield* notifyScheduler;
    }

    return outcome.response;
  });

  return {
    invokeWorkerPost,
    invokeWorkerReadThread,
    invokeRouterTool,
  };
}
