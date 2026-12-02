export const executionPackage = '@amadeus/execution' as const;

export {
  DriverError,
  DriverRegistry,
  type Driver,
  type DriverErrorCode,
  type DriverPhase,
  type DriverProbeResult,
  type DriverRole,
  type DriverRunCallbacks,
  type DriverSessionOpenedInfo,
  type DriverTurnOutcome,
  type DriverTurnRequest,
  type RouterToolInvoker,
  type ValidateConfigOptions,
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
  ProcessSupervisor,
  ProcessSupervisorError,
  type CollectedProcessResult,
  type ManagedProcess,
  type ProcessExit,
  type ProcessStdioMode,
  type ReapOrphanOptions,
  type RunAndCollectSpec,
  type SpawnProcessSpec,
  type TerminateProcessOptions,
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
  DEFAULT_MAX_DELIVERY_BYTES,
  isPathWithinRoot,
  isSamePath,
  WorkspaceError,
  WorkspaceManager,
  WorkspaceManagerConfig,
  type CollectDeliverySnapshotInput,
  type PreparedThreadWorkspace,
  type PrepareThreadWorkspaceInput,
  type ThreadWorkspaceBinding,
  type VerifiedDirectory,
  type VerifiedThreadWorkspace,
  type WorkspaceManagerConfigOptions,
} from './workspace-manager.ts';
