export const domainPackage = '@amadeus/domain' as const;

export * from './db/index.ts';

export {
  DEFAULT_SCHEDULER_CONFIG,
  makeSchedulerSignal,
  SchedulerConfig,
  SchedulerWakeup,
  type SchedulerConfigOptions,
  type SchedulerSignal,
  type SchedulerWakeupHandle,
} from './config.ts';

export {
  allocateThreadAgentName,
  canonicalJson,
  extractPostExcerpt,
  fingerprintPayload,
  isSameExecutionConfig,
  LOCAL_USER_AUTHOR,
  LOCAL_USER_ID,
  LOCAL_USER_NAME,
  newAgentId,
  newCommandId,
  newDirectoryBindingId,
  newPostId,
  newProjectId,
  newRunId,
  newSessionId,
  newThreadAgentId,
  newThreadId,
  newWorkId,
  newWorkspaceId,
  normalizeExecutionConfig,
  normalizeTags,
  nowIso,
  ROUTER_AGENT_ID,
  ROUTER_AGENT_NAME,
  ROUTER_AUTHOR,
} from './ids.ts';

export {
  MentionValidationError,
  parseWorkerMention,
  parseWorkerMentionSync,
  stripMarkdownCode,
  type MentionableTargetItem,
  type MentionableTargets,
  type ParsedWorkerMention,
} from './mentions.ts';

export {
  checkPromptBudgetSync,
  enforcePromptBudget,
  escapeXmlAttr,
  escapeXmlContent,
  MAX_PROMPT_BYTES,
  PromptBudgetError,
  renderPostXml,
  renderRouterTurnPrompt,
  renderWorkerCorrectionPrompt,
  renderWorkerFirstTurnPrompt,
  renderWorkerFollowUpTurnPrompt,
  renderWorkerPreparationPrompt,
  type PromptPostData,
  type RouterTurnPromptInput,
  type WorkerCorrectionPromptInput,
  type WorkerFirstTurnPromptInput,
  type WorkerFollowUpTurnPromptInput,
  type WorkerPreparationPromptInput,
} from './prompts.ts';

export { RunMentionTargets, RunMentionTargetsStore } from './run-targets.ts';

export { makeAgentsOperations, type AgentsOperations } from './agents.ts';
export { makeProjectsOperations, type ProjectsOperations } from './projects.ts';
export { makeThreadsOperations, type ThreadsOperations, type ThreadsOperationsOptions } from './threads.ts';
export {
  makeToolsOperations,
  type RouterToolError,
  type ToolsOperations,
  type ToolsOperationsOptions,
  type WorkerPostError,
  type WorkerReadThreadError,
} from './tools.ts';
export { CollaborationService, type CollaborationServiceInterface } from './collaboration.ts';

export {
  Scheduler,
  SchedulerWakeupLive,
  SHUTDOWN_INTERRUPTED_MESSAGE,
  type SchedulerInterface,
  type SchedulerShutdownOptions,
} from './scheduler.ts';

export {
  RECOVERY_INCOMPLETE_SNAPSHOT_REASON,
  RECOVERY_INTERRUPTED_MESSAGE,
  runStartupRecovery,
  type RecoveryReport,
} from './recovery.ts';
