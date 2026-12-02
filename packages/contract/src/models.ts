import { Schema } from 'effect';

// ---------------------------------------------------------------------------
// Shared numeric primitives
// ---------------------------------------------------------------------------

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export type NonNegativeInt = typeof NonNegativeInt.Type;

export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export type PositiveInt = typeof PositiveInt.Type;

// ---------------------------------------------------------------------------
// Execution config & drivers
// ---------------------------------------------------------------------------

export const DriverOptions = Schema.Struct({
  profile: Schema.optional(Schema.NonEmptyString),
  reasoningEffort: Schema.optional(Schema.NonEmptyString),
});
export type DriverOptions = typeof DriverOptions.Type;

export const AgentExecutionConfig = Schema.Struct({
  driverId: Schema.NonEmptyString,
  model: Schema.optional(Schema.NonEmptyString),
  options: Schema.optional(DriverOptions),
});
export type AgentExecutionConfig = typeof AgentExecutionConfig.Type;

export const ModelOption = Schema.Struct({
  id: Schema.String,
  reasoningEfforts: Schema.Array(Schema.String),
});
export type ModelOption = typeof ModelOption.Type;

export const DriverCatalogEntry = Schema.Struct({
  id: Schema.String,
  defaultName: Schema.String,
  available: Schema.Boolean,
  reason: Schema.String,
  profiles: Schema.optional(Schema.Array(Schema.String)),
  defaultProfile: Schema.optional(Schema.String),
  defaultModel: Schema.optional(Schema.String),
  defaultModelsByProfile: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  models: Schema.optional(Schema.Array(ModelOption)),
  modelsByProfile: Schema.optional(Schema.Record(Schema.String, Schema.Array(ModelOption))),
  supportsReasoningEffort: Schema.optional(Schema.Boolean),
});
export type DriverCatalogEntry = typeof DriverCatalogEntry.Type;

export const AgentView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  driverId: Schema.String,
  model: Schema.optional(Schema.String),
  options: Schema.optional(DriverOptions),
  createdAt: Schema.String,
});
export type AgentView = typeof AgentView.Type;

export const CreateAgentInput = Schema.Struct({
  name: Schema.NonEmptyString,
  driverId: Schema.NonEmptyString,
  model: Schema.optional(Schema.NonEmptyString),
  options: Schema.optional(DriverOptions),
});
export type CreateAgentInput = typeof CreateAgentInput.Type;

export const RouterAgentView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  config: Schema.optional(AgentExecutionConfig),
});
export type RouterAgentView = typeof RouterAgentView.Type;

// ---------------------------------------------------------------------------
// Projects & directories
// ---------------------------------------------------------------------------

export const ProjectDirectoryState = Schema.Literals(['queued', 'preparing', 'ready', 'failed']);
export type ProjectDirectoryState = typeof ProjectDirectoryState.Type;

export const FailureInfo = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
});
export type FailureInfo = typeof FailureInfo.Type;

export const ProjectDirectoryView = Schema.Struct({
  path: Schema.String,
  commandId: Schema.String,
  state: ProjectDirectoryState,
  resolvedPath: Schema.optional(Schema.String),
  failure: Schema.optional(FailureInfo),
});
export type ProjectDirectoryView = typeof ProjectDirectoryView.Type;

export const ProjectView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.String,
  directory: Schema.optional(ProjectDirectoryView),
});
export type ProjectView = typeof ProjectView.Type;

export const CreateProjectInput = Schema.Struct({
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
});
export type CreateProjectInput = typeof CreateProjectInput.Type;

export const SetProjectDirectoryInput = Schema.Struct({
  path: Schema.NonEmptyString,
});
export type SetProjectDirectoryInput = typeof SetProjectDirectoryInput.Type;

export const RetryCommandInput = Schema.Struct({
  commandId: Schema.NonEmptyString,
});
export type RetryCommandInput = typeof RetryCommandInput.Type;

// ---------------------------------------------------------------------------
// Collaboration & Threads
// ---------------------------------------------------------------------------

export const PostAuthorKind = Schema.Literals(['user', 'agent']);
export type PostAuthorKind = typeof PostAuthorKind.Type;

export const PostAuthor = Schema.Struct({
  kind: PostAuthorKind,
  id: Schema.String,
  name: Schema.String,
});
export type PostAuthor = typeof PostAuthor.Type;

export const MentionTargetKind = Schema.Literals(['registered_agent', 'thread_agent', 'router_agent']);
export type MentionTargetKind = typeof MentionTargetKind.Type;

export const MentionInput = Schema.Struct({
  kind: MentionTargetKind,
  id: Schema.NonEmptyString,
});
export type MentionInput = typeof MentionInput.Type;

export const MentionViewKind = Schema.Literals(['registered_agent', 'thread_agent', 'router_agent', 'user']);
export type MentionViewKind = typeof MentionViewKind.Type;

export const MentionView = Schema.Struct({
  kind: MentionViewKind,
  id: Schema.String,
  name: Schema.String,
});
export type MentionView = typeof MentionView.Type;

export const WorkState = Schema.Literals([
  'queued',
  'running',
  'correcting',
  'stopping',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
]);
export type WorkState = typeof WorkState.Type;

export const WorkDiagnosticPhase = Schema.Literals([
  'prepare',
  'submit',
  'observe',
  'cleanup',
  'stop',
  'publish',
  'execute',
]);
export type WorkDiagnosticPhase = typeof WorkDiagnosticPhase.Type;

export const WorkDiagnostic = Schema.Struct({
  phase: WorkDiagnosticPhase,
  message: Schema.String,
});
export type WorkDiagnostic = typeof WorkDiagnostic.Type;

export const WorkView = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  postId: Schema.String,
  threadAgentId: Schema.optional(Schema.String),
  routerAgentId: Schema.optional(Schema.String),
  threadAgentName: Schema.String,
  sessionId: Schema.String,
  sequence: PositiveInt,
  state: WorkState,
  diagnostic: Schema.optional(WorkDiagnostic),
  inputAccepted: Schema.optional(Schema.Boolean),
  cleanupPending: Schema.optional(Schema.Boolean),
  canStop: Schema.optional(Schema.Boolean),
  createdAt: Schema.String,
});
export type WorkView = typeof WorkView.Type;

export const WorkspaceKind = Schema.Literals(['git_worktree', 'directory']);
export type WorkspaceKind = typeof WorkspaceKind.Type;

export const DeliveryFileEntry = Schema.Struct({
  path: Schema.String,
  sizeBytes: NonNegativeInt,
  content: Schema.optional(Schema.String),
  truncated: Schema.optional(Schema.Boolean),
  missingReason: Schema.optional(Schema.String),
});
export type DeliveryFileEntry = typeof DeliveryFileEntry.Type;

export const DeliverySnapshot = Schema.Struct({
  workspaceKind: WorkspaceKind,
  baseCommit: Schema.optional(Schema.String),
  gitDiff: Schema.optional(Schema.String),
  gitDiffTruncated: Schema.optional(Schema.Boolean),
  files: Schema.Array(DeliveryFileEntry),
  totalBytes: NonNegativeInt,
  truncated: Schema.Boolean,
  incompleteReason: Schema.optional(Schema.String),
  capturedAt: Schema.String,
});
export type DeliverySnapshot = typeof DeliverySnapshot.Type;

export const PostView = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  sequence: PositiveInt,
  author: PostAuthor,
  body: Schema.String,
  createdAt: Schema.String,
  mention: Schema.optional(MentionView),
  replyToPostId: Schema.optional(Schema.String),
  needsReply: Schema.optional(Schema.Boolean),
  work: Schema.optional(WorkView),
  editedAt: Schema.optional(Schema.String),
  editedBy: Schema.optional(PostAuthor),
});
export type PostView = typeof PostView.Type;

export const PostRevisionView = Schema.Struct({
  revision: PositiveInt,
  body: Schema.String,
  author: PostAuthor,
  createdAt: Schema.String,
});
export type PostRevisionView = typeof PostRevisionView.Type;

export const PostPreview = Schema.Struct({
  id: Schema.String,
  excerpt: Schema.String,
  author: PostAuthor,
  createdAt: Schema.String,
});
export type PostPreview = typeof PostPreview.Type;

export const ThreadAgentView = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  registeredAgentId: Schema.String,
  name: Schema.String,
  sessionId: Schema.String,
  createdAt: Schema.String,
});
export type ThreadAgentView = typeof ThreadAgentView.Type;

export const WorkspaceState = Schema.Literals(['queued', 'preparing', 'ready', 'failed']);
export type WorkspaceState = typeof WorkspaceState.Type;

export const WorkspaceView = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  projectId: Schema.String,
  commandId: Schema.String,
  state: WorkspaceState,
  kind: Schema.optional(WorkspaceKind),
  cwd: Schema.optional(Schema.String),
  baseCommit: Schema.optional(Schema.String),
  failure: Schema.optional(FailureInfo),
  locationFailure: Schema.optional(FailureInfo),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WorkspaceView = typeof WorkspaceView.Type;

export const ThreadView = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  tags: Schema.optional(Schema.Array(Schema.String)),
  closedAt: Schema.optional(Schema.String),
  createdAt: Schema.String,
});
export type ThreadView = typeof ThreadView.Type;

export const ThreadSummary = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  tags: Schema.optional(Schema.Array(Schema.String)),
  closedAt: Schema.optional(Schema.String),
  createdAt: Schema.String,
  projectName: Schema.String,
  lastPost: PostPreview,
  pendingQuestion: Schema.optional(PostPreview),
});
export type ThreadSummary = typeof ThreadSummary.Type;

export const ThreadDetail = Schema.Struct({
  thread: ThreadView,
  project: ProjectView,
  posts: Schema.Array(PostView),
  threadAgents: Schema.Array(ThreadAgentView),
  workspace: Schema.optional(WorkspaceView),
});
export type ThreadDetail = typeof ThreadDetail.Type;

export const CreateThreadInput = Schema.Struct({
  clientId: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  projectId: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
  mention: Schema.optional(MentionInput),
});
export type CreateThreadInput = typeof CreateThreadInput.Type;

export const UpdateThreadInput = Schema.Struct({
  title: Schema.optional(Schema.NonEmptyString),
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});
export type UpdateThreadInput = typeof UpdateThreadInput.Type;

export const CreatePostInput = Schema.Struct({
  clientId: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
  mention: Schema.optional(MentionInput),
  replyToPostId: Schema.optional(Schema.NonEmptyString),
});
export type CreatePostInput = typeof CreatePostInput.Type;

// ---------------------------------------------------------------------------
// System & SSE
// ---------------------------------------------------------------------------

export const HealthView = Schema.Struct({
  ok: Schema.Literal(true),
  version: Schema.String,
  pid: PositiveInt,
});
export type HealthView = typeof HealthView.Type;

export const StateView = Schema.Struct({
  projects: Schema.Array(ProjectView),
  drivers: Schema.Array(DriverCatalogEntry),
  routerDrivers: Schema.Array(DriverCatalogEntry),
  agents: Schema.Array(AgentView),
  routerAgent: RouterAgentView,
});
export type StateView = typeof StateView.Type;

export const ViewChangeEvent = Schema.Struct({
  directory: Schema.Boolean,
  threads: Schema.Boolean,
  threadIds: Schema.Array(Schema.String),
});
export type ViewChangeEvent = typeof ViewChangeEvent.Type;

// ---------------------------------------------------------------------------
// Internal collaboration tools
// ---------------------------------------------------------------------------

export const WorkerContextPostRef = Schema.Struct({
  postId: Schema.NonEmptyString,
  revision: PositiveInt,
});
export type WorkerContextPostRef = typeof WorkerContextPostRef.Type;

export const WorkerContextSelection = Schema.Struct({
  posts: Schema.optional(Schema.Array(WorkerContextPostRef)),
  note: Schema.optional(Schema.NonEmptyString),
});
export type WorkerContextSelection = typeof WorkerContextSelection.Type;

export const WorkerPostInput = Schema.Struct({
  requestId: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
});
export type WorkerPostInput = typeof WorkerPostInput.Type;

export const WorkerPostResponse = Schema.Struct({
  post: PostView,
});
export type WorkerPostResponse = typeof WorkerPostResponse.Type;

export const NonNegativeIntFromString = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const WorkerReadThreadQuery = Schema.Struct({
  threadId: Schema.NonEmptyString,
  afterSequence: Schema.optional(NonNegativeIntFromString),
});
export type WorkerReadThreadQuery = typeof WorkerReadThreadQuery.Type;

export const ReadThreadPostView = Schema.Struct({
  id: Schema.String,
  sequence: PositiveInt,
  revision: PositiveInt,
  author: PostAuthor,
  body: Schema.String,
  createdAt: Schema.String,
  mention: Schema.optional(MentionView),
  replyToPostId: Schema.optional(Schema.String),
  needsReply: Schema.optional(Schema.Boolean),
  editedAt: Schema.optional(Schema.String),
  editedBy: Schema.optional(PostAuthor),
});
export type ReadThreadPostView = typeof ReadThreadPostView.Type;

export const WorkerReadThreadResponse = Schema.Struct({
  thread: ThreadView,
  posts: Schema.Array(ReadThreadPostView),
  threadAgents: Schema.Array(ThreadAgentView),
  hasMore: Schema.Boolean,
  nextAfterSequence: Schema.optional(NonNegativeInt),
});
export type WorkerReadThreadResponse = typeof WorkerReadThreadResponse.Type;

const RouterRegisteredAgentMention = Schema.Struct({
  kind: Schema.Literal('registered_agent'),
  id: Schema.NonEmptyString,
});

const RouterPublishMention = Schema.Struct({
  kind: Schema.Literals(['registered_agent', 'thread_agent']),
  id: Schema.NonEmptyString,
});

export const RouterListThreadsInput = Schema.Struct({
  action: Schema.Literal('list_threads'),
});

export const RouterReadThreadInput = Schema.Struct({
  action: Schema.Literal('read_thread'),
  threadId: Schema.NonEmptyString,
  afterSequence: Schema.optional(NonNegativeInt),
});

export const RouterPrepareWorkerContextInput = Schema.Struct({
  action: Schema.Literal('prepare_worker_context'),
  operationId: Schema.NonEmptyString,
  posts: Schema.optional(Schema.Array(WorkerContextPostRef)),
  note: Schema.optional(Schema.NonEmptyString),
});

export const RouterCreateThreadInput = Schema.Struct({
  action: Schema.Literal('create_thread'),
  operationId: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  mention: Schema.optional(RouterRegisteredAgentMention),
  workerContext: Schema.optional(WorkerContextSelection),
});

export const RouterUpdateThreadInput = Schema.Struct({
  action: Schema.Literal('update_thread'),
  operationId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  title: Schema.optional(Schema.NonEmptyString),
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});

export const RouterPublishPostInput = Schema.Struct({
  action: Schema.Literal('publish_post'),
  operationId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
  mention: Schema.optional(RouterPublishMention),
  workerContext: Schema.optional(WorkerContextSelection),
});

export const RouterEditPostInput = Schema.Struct({
  action: Schema.Literal('edit_post'),
  operationId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  postId: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
});

export const RouterCloseThreadInput = Schema.Struct({
  action: Schema.Literal('close_thread'),
  operationId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  finalBody: Schema.optional(Schema.NonEmptyString),
});

export const RouterReopenThreadInput = Schema.Struct({
  action: Schema.Literal('reopen_thread'),
  operationId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
});

export const RouterToolInput = Schema.Union([
  RouterListThreadsInput,
  RouterReadThreadInput,
  RouterPrepareWorkerContextInput,
  RouterCreateThreadInput,
  RouterUpdateThreadInput,
  RouterPublishPostInput,
  RouterEditPostInput,
  RouterCloseThreadInput,
  RouterReopenThreadInput,
]);
export type RouterToolInput = typeof RouterToolInput.Type;

export const RouterToolResponse = Schema.Record(Schema.String, Schema.Unknown);
export type RouterToolResponse = typeof RouterToolResponse.Type;
