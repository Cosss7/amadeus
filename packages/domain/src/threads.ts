import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  type CreatePostInput,
  type CreateThreadInput,
  type MentionView,
  type PostRevisionView,
  type PostView,
  type RouterAgentRequiredError,
  type ThreadDetail,
  type ThreadSummary,
  type ThreadView,
  type UpdateThreadInput,
  type WorkspaceView,
  type WorkView,
} from '@amadeus/contract';
import type { Executor } from '@amadeus/execution';
import { Effect } from 'effect';
import { SchedulerWakeup, type SchedulerWakeupHandle } from './config.ts';
import type { AmadeusDb } from './db/transactor.ts';
import {
  fingerprintPayload,
  LOCAL_USER_AUTHOR,
  LOCAL_USER_ID,
  newCommandId,
  newThreadId,
  nowIso,
  validateAndNormalizeTags,
} from './ids.ts';
import {
  buildThreadDetailTx,
  buildWorkViewTx,
  getPostRevisionsTx,
  hasActiveWorkOrUnreleasedRunOnThreadTx,
  insertPostWithSideEffectsTx,
  isTerminalWorkState,
  loadCurrentProjectDirectoryRowTx,
  loadProjectDirectoryBindingByIdTx,
  loadProjectRowTx,
  loadThreadRowTx,
  parseTagsJson,
  requireRouterConfigTx,
  resolveMentionInputTx,
  toPostPreview,
  toPostView,
  toThreadView,
  toWorkspaceView,
  type PostRow,
  type RunRow,
  type ThreadAgentRow,
  type ThreadRow,
  type ThreadWorkspaceRow,
  type WorkerInitialContextRow,
  type WorkRow,
} from './internal/store.ts';

export interface ThreadsOperations {
  readonly listThreads: () => Effect.Effect<ReadonlyArray<ThreadSummary>>;
  readonly getThread: (threadId: string) => Effect.Effect<ThreadDetail, NotFoundError>;
  readonly createThread: (
    input: CreateThreadInput,
  ) => Effect.Effect<ThreadDetail, BadRequestError | RouterAgentRequiredError | NotFoundError | ConflictError>;
  readonly updateThread: (
    threadId: string,
    changes: UpdateThreadInput,
  ) => Effect.Effect<ThreadView, BadRequestError | RouterAgentRequiredError | NotFoundError>;
  readonly closeThread: (
    threadId: string,
  ) => Effect.Effect<ThreadView, RouterAgentRequiredError | NotFoundError | ConflictError>;
  readonly reopenThread: (threadId: string) => Effect.Effect<ThreadView, RouterAgentRequiredError | NotFoundError>;
  readonly createPost: (
    threadId: string,
    input: CreatePostInput,
  ) => Effect.Effect<PostView, BadRequestError | RouterAgentRequiredError | NotFoundError | ConflictError>;
  readonly getPostRevisions: (
    threadId: string,
    postId: string,
  ) => Effect.Effect<ReadonlyArray<PostRevisionView>, NotFoundError>;
  readonly retryWorkspace: (
    threadId: string,
    commandId: string,
  ) => Effect.Effect<WorkspaceView, BadRequestError | RouterAgentRequiredError | NotFoundError | ConflictError>;
  readonly cancelWork: (
    threadId: string,
    workId: string,
  ) => Effect.Effect<WorkView, RouterAgentRequiredError | NotFoundError | ConflictError>;
  readonly stopWork: (
    threadId: string,
    workId: string,
  ) => Effect.Effect<WorkView, RouterAgentRequiredError | NotFoundError | ConflictError>;
}

interface ThreadSummaryCandidate {
  readonly summary: ThreadSummary;
  readonly isOpenWithPending: boolean;
  readonly earliestPendingOrder: number;
  readonly latestPostOrder: number;
}

export interface ThreadsOperationsOptions {
  readonly wakeup?: SchedulerWakeupHandle | undefined;
  readonly workerPrepTimeoutMs?: number | undefined;
}

export function makeThreadsOperations(
  db: AmadeusDb['Service'],
  executor: Executor['Service'],
  options?: ThreadsOperationsOptions,
): ThreadsOperations {
  const notifyScheduler = Effect.gen(function* () {
    if (options?.wakeup !== undefined) {
      yield* options.wakeup.notify;
    } else {
      const wakeup = yield* SchedulerWakeup;
      yield* wakeup.notify;
    }
  });
  const listThreads = Effect.fn('Threads.listThreads')(function* () {
    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          const threadRows = yield* tx.sql<ThreadRow & { readonly project_name: string }>`
            SELECT t.id, t.project_id, t.client_id, t.creation_fingerprint, t.title, t.tags_json,
                   t.closed_at, t.created_at, t.updated_at, p.name AS project_name
            FROM threads t
            JOIN projects p ON p.id = t.project_id
          `;

          const candidates: Array<ThreadSummaryCandidate> = [];

          for (const row of threadRows) {
            const latestPostRows = yield* tx.sql<PostRow>`
              SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                     client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                     reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
              FROM posts
              WHERE thread_id = ${row.id}
              ORDER BY publication_order DESC
              LIMIT 1
            `;
            const latestPost = latestPostRows[0];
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
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const getThread = Effect.fn('Threads.getThread')(function* (threadId: string) {
    return yield* db
      .transact((tx) => buildThreadDetailTx(tx.sql, threadId))
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const createThread = Effect.fn('Threads.createThread')(function* (input: CreateThreadInput) {
    const trimmedClientId = input.clientId.trim();
    const trimmedTitle = input.title.trim();
    const trimmedProjectId = input.projectId.trim();
    const trimmedBody = input.body.trim();

    if (trimmedClientId.length === 0) {
      return yield* new BadRequestError({ message: 'clientId cannot be empty' });
    }
    if (trimmedTitle.length === 0) {
      return yield* new BadRequestError({ message: 'Thread title cannot be empty' });
    }
    if (trimmedProjectId.length === 0) {
      return yield* new BadRequestError({ message: 'projectId cannot be empty' });
    }
    if (trimmedBody.length === 0) {
      return yield* new BadRequestError({ message: 'Post body cannot be empty' });
    }

    const tags = yield* validateAndNormalizeTags(input.tags);
    const creationFingerprint = fingerprintPayload({
      projectId: trimmedProjectId,
      title: trimmedTitle,
      tags,
      body: input.body,
      mention: input.mention !== undefined ? { kind: input.mention.kind, id: input.mention.id } : null,
    });

    const now = yield* nowIso;

    const outcome = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);

          // Global idempotency on threads.client_id.
          const existingRows = yield* tx.sql<ThreadRow>`
            SELECT id, project_id, client_id, creation_fingerprint, title, tags_json,
                   closed_at, created_at, updated_at
            FROM threads
            WHERE client_id = ${trimmedClientId}
          `;
          const existing = existingRows[0];
          if (existing !== undefined) {
            if (existing.creation_fingerprint !== creationFingerprint) {
              return yield* new ConflictError({
                message: `Thread clientId "${trimmedClientId}" was already used with a different payload`,
              });
            }
            const detail = yield* buildThreadDetailTx(tx.sql, existing.id);
            return { detail, created: false as const };
          }

          yield* loadProjectRowTx(tx.sql, trimmedProjectId);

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
              ${threadId}, ${trimmedProjectId}, ${trimmedClientId}, ${creationFingerprint},
              ${trimmedTitle}, ${JSON.stringify(tags)}, ${null}, ${now}, ${now}
            )
          `;

          yield* insertPostWithSideEffectsTx(tx, {
            projectId: trimmedProjectId,
            threadId,
            author: LOCAL_USER_AUTHOR,
            body: input.body,
            now,
            clientId: trimmedClientId,
            mention: mentionView,
            workerPrepTimeoutMs: options?.workerPrepTimeoutMs,
          });

          const detail = yield* buildThreadDetailTx(tx.sql, threadId);
          return { detail, created: true as const };
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    if (outcome.created) {
      yield* notifyScheduler;
    }

    return outcome.detail;
  });

  const updateThread = Effect.fn('Threads.updateThread')(function* (threadId: string, changes: UpdateThreadInput) {
    if (changes.title === undefined && changes.tags === undefined) {
      return yield* new BadRequestError({
        message: 'At least one of title or tags must be provided to update a Thread',
      });
    }
    const nextTitle = changes.title !== undefined ? changes.title.trim() : undefined;
    if (nextTitle !== undefined && nextTitle.length === 0) {
      return yield* new BadRequestError({ message: 'Thread title cannot be empty' });
    }
    const nextTags = changes.tags !== undefined ? yield* validateAndNormalizeTags(changes.tags) : undefined;
    const now = yield* nowIso;

    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          const thread = yield* loadThreadRowTx(tx.sql, threadId);

          const finalTitle = nextTitle ?? thread.title;
          const finalTagsJson = nextTags !== undefined ? JSON.stringify(nextTags) : thread.tags_json;

          yield* tx.sql`
            UPDATE threads
            SET title = ${finalTitle}, tags_json = ${finalTagsJson}, updated_at = ${now}
            WHERE id = ${threadId}
          `;

          yield* tx.notify({ threads: true, threadIds: [threadId] });

          return toThreadView({
            ...thread,
            title: finalTitle,
            tags_json: finalTagsJson,
            updated_at: now,
          });
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const closeThread = Effect.fn('Threads.closeThread')(function* (threadId: string) {
    const now = yield* nowIso;

    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          const thread = yield* loadThreadRowTx(tx.sql, threadId);

          const hasActive = yield* hasActiveWorkOrUnreleasedRunOnThreadTx(tx.sql, threadId);
          if (hasActive) {
            return yield* new ConflictError({
              message: `Cannot close Thread "${threadId}" while work is queued, active, or has unreleased resources`,
            });
          }

          if (thread.closed_at !== null) {
            return toThreadView(thread);
          }

          yield* tx.sql`
            UPDATE threads
            SET closed_at = ${now}, updated_at = ${now}
            WHERE id = ${threadId}
          `;

          yield* tx.notify({ threads: true, threadIds: [threadId] });

          return toThreadView({
            ...thread,
            closed_at: now,
            updated_at: now,
          });
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const reopenThread = Effect.fn('Threads.reopenThread')(function* (threadId: string) {
    const now = yield* nowIso;

    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          const thread = yield* loadThreadRowTx(tx.sql, threadId);

          if (thread.closed_at === null) {
            return toThreadView(thread);
          }

          yield* tx.sql`
            UPDATE threads
            SET closed_at = ${null}, updated_at = ${now}
            WHERE id = ${threadId}
          `;

          yield* tx.notify({ threads: true, threadIds: [threadId] });

          return toThreadView({
            ...thread,
            closed_at: null,
            updated_at: now,
          });
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const createPost = Effect.fn('Threads.createPost')(function* (threadId: string, input: CreatePostInput) {
    const trimmedClientId = input.clientId.trim();
    const trimmedBody = input.body.trim();
    if (trimmedClientId.length === 0) {
      return yield* new BadRequestError({ message: 'clientId cannot be empty' });
    }
    if (trimmedBody.length === 0) {
      return yield* new BadRequestError({ message: 'Post body cannot be empty' });
    }

    const now = yield* nowIso;

    const outcome = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          const thread = yield* loadThreadRowTx(tx.sql, threadId);

          // Check idempotent replay on (thread_id, 'user', 'local-user', clientId) FIRST,
          // comparing against initial_body + original mention + replyToPostId so edits by
          // Christina never break exact replay.
          const existingRows = yield* tx.sql<PostRow>`
            SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                   client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                   reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
            FROM posts
            WHERE thread_id = ${threadId}
              AND author_kind = 'user'
              AND author_id = ${LOCAL_USER_ID}
              AND client_id = ${trimmedClientId}
          `;
          const existing = existingRows[0];
          if (existing !== undefined) {
            const incomingReplyTo = input.replyToPostId ?? null;
            let expectedMentionKind: string | null = input.mention?.kind ?? null;
            let expectedMentionId: string | null = input.mention?.id ?? null;

            if (expectedMentionKind === null && incomingReplyTo !== null) {
              const targetRows = yield* tx.sql<{ readonly author_id: string }>`
                SELECT author_id FROM posts WHERE id = ${incomingReplyTo} AND thread_id = ${threadId}
              `;
              if (targetRows[0] !== undefined) {
                expectedMentionKind = 'thread_agent';
                expectedMentionId = targetRows[0].author_id;
              }
            }

            const matches =
              existing.initial_body === input.body &&
              existing.reply_to_post_id === incomingReplyTo &&
              existing.mention_kind === expectedMentionKind &&
              existing.mention_id === expectedMentionId;

            if (!matches) {
              return yield* new ConflictError({
                message: `Post clientId "${trimmedClientId}" was already used with a different payload`,
              });
            }

            const workRows = yield* tx.sql<WorkRow>`
              SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                     stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
              FROM works
              WHERE post_id = ${existing.id} AND kind IN ('worker', 'router')
            `;
            const workView = workRows[0] !== undefined ? yield* buildWorkViewTx(tx.sql, workRows[0]) : undefined;
            const pendingRows = yield* tx.sql<{ readonly post_id: string }>`
              SELECT post_id FROM pending_questions WHERE post_id = ${existing.id}
            `;
            return {
              post: toPostView(existing, {
                needsReply: thread.closed_at === null && pendingRows[0] !== undefined,
                work: workView,
              }),
              created: false as const,
            };
          }

          if (thread.closed_at !== null) {
            return yield* new ConflictError({
              message: `Thread "${threadId}" is closed and cannot receive new posts`,
            });
          }

          let explicitMention: MentionView | undefined;
          if (input.mention !== undefined) {
            const resolved = yield* resolveMentionInputTx(tx.sql, threadId, input.mention);
            explicitMention = resolved.mentionView;
          }

          let replyTargetThreadAgent: ThreadAgentRow | undefined;
          if (input.replyToPostId !== undefined) {
            const targetPostRows = yield* tx.sql<PostRow>`
              SELECT publication_order, id, thread_id, sequence, author_kind, author_id, author_name,
                     client_id, initial_body, current_body, mention_kind, mention_id, mention_name,
                     reply_to_post_id, edited_at, edited_by_kind, edited_by_id, edited_by_name, created_at
              FROM posts
              WHERE id = ${input.replyToPostId} AND thread_id = ${threadId}
            `;
            const targetPost = targetPostRows[0];
            if (targetPost === undefined) {
              return yield* new NotFoundError({
                message: `Target post "${input.replyToPostId}" not found in Thread "${threadId}"`,
              });
            }

            const pendingRows = yield* tx.sql<{ readonly post_id: string }>`
              SELECT post_id FROM pending_questions
              WHERE post_id = ${input.replyToPostId} AND thread_id = ${threadId}
            `;
            if (pendingRows[0] === undefined) {
              return yield* new ConflictError({
                message: `Post "${input.replyToPostId}" is not an open pending question`,
              });
            }

            const taRows = yield* tx.sql<ThreadAgentRow>`
              SELECT id, thread_id, registered_agent_id, name, session_id, created_at
              FROM thread_agents
              WHERE id = ${targetPost.author_id} AND thread_id = ${threadId}
            `;
            replyTargetThreadAgent = taRows[0];
            if (replyTargetThreadAgent === undefined) {
              return yield* new BadRequestError({
                message: `Pending question "${input.replyToPostId}" is not associated with a ThreadAgent in this Thread`,
              });
            }

            if (
              explicitMention !== undefined &&
              (explicitMention.kind !== 'thread_agent' || explicitMention.id !== replyTargetThreadAgent.id)
            ) {
              return yield* new BadRequestError({
                message: `Replying to pending question "${input.replyToPostId}" conflicts with mention target "${explicitMention.id}"`,
              });
            }

            yield* tx.sql`
              DELETE FROM pending_questions WHERE post_id = ${input.replyToPostId}
            `;
          }

          // When replying to a pending question without an explicit mention, persist the derived
          // ThreadAgent mention directly on the Post so post.mention and post.work remain consistent.
          const effectiveMention: MentionView | undefined =
            explicitMention ??
            (replyTargetThreadAgent !== undefined
              ? {
                  kind: 'thread_agent',
                  id: replyTargetThreadAgent.id,
                  name: replyTargetThreadAgent.name,
                }
              : undefined);

          const inserted = yield* insertPostWithSideEffectsTx(tx, {
            projectId: thread.project_id,
            threadId,
            author: LOCAL_USER_AUTHOR,
            body: input.body,
            now,
            clientId: trimmedClientId,
            mention: effectiveMention,
            replyToPostId: input.replyToPostId,
            workerPrepTimeoutMs: options?.workerPrepTimeoutMs,
          });

          const workId = inserted.workResult?.workId;

          let workView: WorkView | undefined;
          if (workId !== undefined) {
            const workRows = yield* tx.sql<WorkRow>`
              SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                     stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
              FROM works
              WHERE id = ${workId}
            `;
            if (workRows[0] !== undefined) {
              workView = yield* buildWorkViewTx(tx.sql, workRows[0]);
            }
          }

          return {
            post: toPostView(inserted.postRow, { work: workView }),
            created: true as const,
          };
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    if (outcome.created) {
      yield* notifyScheduler;
    }

    return outcome.post;
  });

  const getPostRevisions = Effect.fn('Threads.getPostRevisions')(function* (threadId: string, postId: string) {
    return yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* loadThreadRowTx(tx.sql, threadId);
          return yield* getPostRevisionsTx(tx.sql, threadId, postId);
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));
  });

  const retryWorkspace = Effect.fn('Threads.retryWorkspace')(function* (threadId: string, commandId: string) {
    const trimmedCommandId = commandId.trim();
    if (trimmedCommandId.length === 0) {
      return yield* new BadRequestError({ message: 'commandId cannot be empty' });
    }

    const now = yield* nowIso;
    const nextCommandId = newCommandId();

    const view = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          yield* loadThreadRowTx(tx.sql, threadId);

          const wsRows = yield* tx.sql<ThreadWorkspaceRow>`
            SELECT id, thread_id, project_id, directory_binding_id, command_id, state,
                   kind, cwd, base_commit, failure_code, failure_message, created_at, updated_at
            FROM thread_workspaces
            WHERE thread_id = ${threadId}
          `;
          const ws = wsRows[0];
          if (ws === undefined) {
            return yield* new NotFoundError({ message: `Thread "${threadId}" does not have a workspace` });
          }
          if (ws.command_id !== trimmedCommandId) {
            return yield* new ConflictError({
              message: `Workspace commandId "${trimmedCommandId}" does not match current command "${ws.command_id}"`,
            });
          }
          if (ws.state !== 'failed') {
            return yield* new ConflictError({
              message: `Workspace "${ws.id}" is in state "${ws.state}" and cannot be retried`,
            });
          }

          // Preserve fixed directory_binding_id if it already resolved to a verified project directory;
          // otherwise clear it so the workspace re-binds to the project's current directory.
          let preservedBindingId: string | null = null;
          if (ws.directory_binding_id !== null) {
            const fixedBinding = yield* loadProjectDirectoryBindingByIdTx(tx.sql, ws.directory_binding_id);
            if (fixedBinding !== undefined && fixedBinding.resolved_path !== null) {
              preservedBindingId = fixedBinding.id;
            }
          }

          yield* tx.sql`
            UPDATE thread_workspaces
            SET state = 'queued',
                command_id = ${nextCommandId},
                directory_binding_id = ${preservedBindingId},
                failure_code = ${null},
                failure_message = ${null},
                updated_at = ${now}
            WHERE id = ${ws.id}
          `;

          yield* tx.notify({ threads: true, threadIds: [threadId] });

          const effectiveBinding =
            preservedBindingId !== null
              ? yield* loadProjectDirectoryBindingByIdTx(tx.sql, preservedBindingId)
              : yield* loadCurrentProjectDirectoryRowTx(tx.sql, ws.project_id);

          return toWorkspaceView(
            {
              ...ws,
              state: 'queued',
              command_id: nextCommandId,
              directory_binding_id: preservedBindingId,
              failure_code: null,
              failure_message: null,
              updated_at: now,
            },
            effectiveBinding,
          );
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    yield* notifyScheduler;
    return view;
  });

  const cancelWork = Effect.fn('Threads.cancelWork')(function* (threadId: string, workId: string) {
    const now = yield* nowIso;

    const outcome = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          yield* loadThreadRowTx(tx.sql, threadId);

          const workRows = yield* tx.sql<WorkRow>`
            SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                   stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
            FROM works
            WHERE id = ${workId} AND thread_id = ${threadId}
          `;
          const work = workRows[0];
          if (work === undefined) {
            return yield* new NotFoundError({ message: `Work "${workId}" not found in Thread "${threadId}"` });
          }

          // Idempotent replay of already cancelled queued work.
          if (work.state === 'cancelled' && work.stop_requested_at === null) {
            return {
              view: yield* buildWorkViewTx(tx.sql, work),
              runIdsToStop: [] as Array<string>,
            };
          }

          if (work.state !== 'queued') {
            return yield* new ConflictError({
              message: `Work "${workId}" is in state "${work.state}" and cannot be cancelled; use stop instead`,
            });
          }

          const activeRuns = yield* tx.sql<{ readonly id: string }>`
            SELECT id FROM runs WHERE work_id = ${workId} AND released_at IS NULL
          `;
          if (activeRuns[0] !== undefined) {
            return yield* new ConflictError({
              message: `Work "${workId}" already has an active run and cannot be cancelled; use stop instead`,
            });
          }

          yield* tx.sql`
            UPDATE works
            SET state = 'cancelled', updated_at = ${now}
            WHERE id = ${workId}
          `;

          const runIdsToStop: Array<string> = [];

          // If this worker work had a linked preparation work, cancel it if queued OR stop it if actively running!
          const ctxRows = yield* tx.sql<WorkerInitialContextRow>`
            SELECT work_id, preparation_work_id, deadline_at, selection_json, resolved_at
            FROM worker_initial_contexts
            WHERE work_id = ${workId}
          `;
          const ctx = ctxRows[0];
          if (ctx !== undefined) {
            if (ctx.preparation_work_id !== null) {
              const prepActiveRuns = yield* tx.sql<{ readonly id: string }>`
                SELECT id FROM runs WHERE work_id = ${ctx.preparation_work_id} AND released_at IS NULL
              `;
              if (prepActiveRuns[0] !== undefined) {
                yield* tx.sql`
                  UPDATE works
                  SET state = 'stopping',
                      stop_requested_at = COALESCE(stop_requested_at, ${now}),
                      diagnostic_phase = 'stop',
                      diagnostic_message = 'Stopped because target Worker work was cancelled',
                      updated_at = ${now}
                  WHERE id = ${ctx.preparation_work_id}
                `;
                runIdsToStop.push(prepActiveRuns[0].id);
              } else {
                yield* tx.sql`
                  UPDATE works
                  SET state = 'cancelled', updated_at = ${now}
                  WHERE id = ${ctx.preparation_work_id} AND state = 'queued'
                `;
              }
            }
            if (ctx.resolved_at === null) {
              yield* tx.sql`
                UPDATE worker_initial_contexts
                SET resolved_at = ${now}
                WHERE work_id = ${workId} AND resolved_at IS NULL
              `;
            }
          }

          yield* tx.notify({ threads: true, threadIds: [threadId] });

          return {
            view: yield* buildWorkViewTx(tx.sql, {
              ...work,
              state: 'cancelled',
              updated_at: now,
            }),
            runIdsToStop,
          };
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    for (const runId of outcome.runIdsToStop) {
      yield* executor.stopRun(runId);
    }

    yield* notifyScheduler;
    return outcome.view;
  });

  const stopWork = Effect.fn('Threads.stopWork')(function* (threadId: string, workId: string) {
    const now = yield* nowIso;

    const outcome = yield* db
      .transact((tx) =>
        Effect.gen(function* () {
          yield* requireRouterConfigTx(tx.sql);
          yield* loadThreadRowTx(tx.sql, threadId);

          const workRows = yield* tx.sql<WorkRow>`
            SELECT id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state,
                   stop_requested_at, diagnostic_phase, diagnostic_message, created_at, updated_at
            FROM works
            WHERE id = ${workId} AND thread_id = ${threadId}
          `;
          const work = workRows[0];
          if (work === undefined) {
            return yield* new NotFoundError({ message: `Work "${workId}" not found in Thread "${threadId}"` });
          }

          const activeRuns = yield* tx.sql<RunRow>`
            SELECT id, work_id, thread_id, session_id, workspace_id, status, os_pgid, os_boot_id, os_pgid_start_time,
                   native_session_id, mentionable_targets_json, terminal_output, failure_code, failure_message,
                   published_post_id, released_at, created_at, updated_at
            FROM runs
            WHERE work_id = ${workId} AND released_at IS NULL
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1
          `;
          const activeRun = activeRuns[0];

          if (isTerminalWorkState(work.state) && activeRun === undefined) {
            return {
              view: yield* buildWorkViewTx(tx.sql, work),
              runIdsToStop: [] as Array<string>,
            };
          }

          const stopRequestedAt = work.stop_requested_at ?? now;
          const runIdsToStop: Array<string> = [];

          if (activeRun === undefined) {
            // No active run (queued or correcting awaiting next dispatch): settle directly as cancelled/stopped.
            yield* tx.sql`
              UPDATE works
              SET state = 'cancelled',
                  stop_requested_at = ${stopRequestedAt},
                  diagnostic_phase = 'stop',
                  diagnostic_message = 'Stopped by user before run dispatch',
                  updated_at = ${now}
              WHERE id = ${workId}
            `;

            // Also stop/cancel any linked worker preparation work.
            const ctxRows = yield* tx.sql<WorkerInitialContextRow>`
              SELECT work_id, preparation_work_id, deadline_at, selection_json, resolved_at
              FROM worker_initial_contexts
              WHERE work_id = ${workId}
            `;
            const ctx = ctxRows[0];
            if (ctx !== undefined) {
              if (ctx.preparation_work_id !== null) {
                const prepActiveRuns = yield* tx.sql<{ readonly id: string }>`
                  SELECT id FROM runs WHERE work_id = ${ctx.preparation_work_id} AND released_at IS NULL
                `;
                if (prepActiveRuns[0] !== undefined) {
                  yield* tx.sql`
                    UPDATE works
                    SET state = 'stopping',
                        stop_requested_at = COALESCE(stop_requested_at, ${now}),
                        updated_at = ${now}
                    WHERE id = ${ctx.preparation_work_id}
                  `;
                  runIdsToStop.push(prepActiveRuns[0].id);
                } else {
                  yield* tx.sql`
                    UPDATE works
                    SET state = 'cancelled',
                        stop_requested_at = COALESCE(stop_requested_at, ${now}),
                        updated_at = ${now}
                    WHERE id = ${ctx.preparation_work_id} AND state = 'queued'
                  `;
                }
              }
              if (ctx.resolved_at === null) {
                yield* tx.sql`
                  UPDATE worker_initial_contexts
                  SET resolved_at = ${now}
                  WHERE work_id = ${workId} AND resolved_at IS NULL
                `;
              }
            }

            yield* tx.notify({ threads: true, threadIds: [threadId] });

            return {
              view: yield* buildWorkViewTx(tx.sql, {
                ...work,
                state: 'cancelled',
                stop_requested_at: stopRequestedAt,
                diagnostic_phase: 'stop',
                diagnostic_message: 'Stopped by user before run dispatch',
                updated_at: now,
              }),
              runIdsToStop,
            };
          }

          // Active unreleased run exists: mark stopping and signal Executor.stopRun.
          yield* tx.sql`
            UPDATE works
            SET state = 'stopping',
                stop_requested_at = ${stopRequestedAt},
                updated_at = ${now}
            WHERE id = ${workId}
          `;
          runIdsToStop.push(activeRun.id);

          yield* tx.notify({ threads: true, threadIds: [threadId] });

          return {
            view: yield* buildWorkViewTx(tx.sql, {
              ...work,
              state: 'stopping',
              stop_requested_at: stopRequestedAt,
              updated_at: now,
            }),
            runIdsToStop,
          };
        }),
      )
      .pipe(Effect.catchTag('SqlError', (e) => Effect.die(e)));

    for (const runId of outcome.runIdsToStop) {
      yield* executor.stopRun(runId);
    }

    yield* notifyScheduler;
    return outcome.view;
  });

  return {
    listThreads,
    getThread,
    createThread,
    updateThread,
    closeThread,
    reopenThread,
    createPost,
    getPostRevisions,
    retryWorkspace,
    cancelWork,
    stopWork,
  };
}
