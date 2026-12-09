export const executionPackage = '@amadeus/execution' as const;

export {
  DriverError,
  DriverRegistry,
  type Driver,
  type DriverErrorCode,
  type DriverPhase,
  type DriverProbeResult,
  type DriverProcessSpawnedInfo,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverSessionOpenedInfo,
  type DriverTurnOutcome,
  type DriverTurnRequest,
  type RouterToolInvoker,
  type ValidateConfigOptions,
  type WorkerToolInput,
  type WorkerToolInvoker,
} from './driver.ts';

export {
  Executor,
  ExecutorConfig,
  type ExecuteRunFailure,
  type ExecuteRunOutcome,
  type ExecuteRunRequest,
  type ExecuteRunWorkspace,
  type ExecutorConfigOptions,
} from './executor.ts';

export {
  ActiveProcessTracker,
  ProcessSupervisor,
  ProcessSupervisorError,
  type CollectedProcessResult,
  type ManagedProcess,
  type OrphanProcessGroupTarget,
  type ProcessExit,
  type ProcessGroupIdentity,
  type ProcessStdioMode,
  type ProcessTreeTracker,
  type ReapOrphanOptions,
  type RunAndCollectSpec,
  type SpawnProcessSpec,
  type TerminateProcessOptions,
  type TrackedProcessEntry,
  type UnixProcessInspector,
} from './process-supervisor.ts';

export { ToolTokenRegistry, type IssueToolTokenInput, type ToolTokenGrant } from './tool-tokens.ts';

export {
  createWin32JobObject,
  getWin32JobStructLayout,
  isWin32Platform,
  Win32JobError,
  type AssignProcessResult,
  type Win32JobObject,
  type Win32JobStructLayout,
} from './win32-job.ts';

export {
  buildWindowsCmdShimCommandLine,
  findWindowsExecutable,
  getWin32SpawnableExts,
  isBareWindowsExecutable,
  isCmdInterpretedProgram,
  isWin32RunnableFile,
  isWin32SpawnableProgram,
  parseWindowsCmdShim,
  quoteWindowsCmdArgument,
  resolveWindowsCmdShim,
  resolveWindowsSpawn,
  validateWindowsCmdArguments,
  WIN32_SPAWNABLE_EXTENSIONS,
  WindowsCmdLineBreakError,
  windowsSystem32Binary,
  type ParsedWindowsCmdShim,
  type ResolvedWindowsSpawn,
  type WindowsCmdShimResolution,
} from './win32-spawn.ts';

export {
  acquireScopedWorkerInvocationFile,
  DEFAULT_WORKER_CLI_ENTRY,
  ensureWorkerCliShimBin,
  ensureWorkerCliShimBinAsync,
  findEnvValue,
  mergeProcessEnv,
  prependPathEntry,
  type WorkerInvocationPayload,
} from './worker-shim.ts';

export {
  isPathWithinRoot,
  isSamePath,
  WorkspaceError,
  WorkspaceManager,
  WorkspaceManagerConfig,
  type PreparedThreadWorkspace,
  type PrepareThreadWorkspaceInput,
  type ThreadWorkspaceBinding,
  type VerifiedDirectory,
  type VerifiedThreadWorkspace,
  type WorkspaceManagerConfigOptions,
} from './workspace-manager.ts';
