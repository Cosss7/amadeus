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
  isValidAgentName,
  LOCAL_USER_AUTHOR,
  LOCAL_USER_ID,
  LOCAL_USER_NAME,
  MAX_POST_BODY_BYTES,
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
  normalizeUnicodeNameKey,
  nowIso,
  ROUTER_AGENT_ID,
  ROUTER_AGENT_NAME,
  ROUTER_AUTHOR,
  validateAndNormalizeTags,
  validatePostBodySize,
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
  renderRouterSystemInstructions,
  renderRouterTurnPrompt,
  renderWorkerCorrectionPrompt,
  renderWorkerFirstTurnPrompt,
  renderWorkerFollowUpTurnPrompt,
  renderWorkerFollowUpTurnPromptWithBudget,
  renderWorkerPreparationPrompt,
  renderWorkerSystemInstructions,
  type PromptPostData,
  type RenderedWorkerFollowUpPrompt,
  type RouterSystemInstructionsInput,
  type RouterTurnPromptInput,
  type WorkerCorrectionPromptInput,
  type WorkerFirstTurnPromptInput,
  type WorkerFollowUpTurnPromptInput,
  type WorkerPreparationPromptInput,
  type WorkerSystemInstructionsInput,
} from './prompts.ts';

export { RunMentionTargets, RunMentionTargetsStore } from './run-targets.ts';

export { makeAgentsOperations, type AgentsOperations } from './agents.ts';
export { makeProjectsOperations, type ProjectsOperations } from './projects.ts';
export { makeThreadsOperations, type ThreadsOperations, type ThreadsOperationsOptions } from './threads.ts';
export {
  makeToolsOperations,
  type CollaborationToolError,
  type ToolsOperations,
  type ToolsOperationsOptions,
} from './tools.ts';
export { CollaborationService, type CollaborationServiceInterface } from './collaboration.ts';

export {
  Scheduler,
  SchedulerWakeupLive,
  SHUTDOWN_INTERRUPTED_MESSAGE,
  type SchedulerInterface,
  type SchedulerShutdownOptions,
} from './scheduler.ts';

export { RECOVERY_INTERRUPTED_MESSAGE, runStartupRecovery, type RecoveryReport } from './recovery.ts';
