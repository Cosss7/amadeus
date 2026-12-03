export const driversPackage = '@amadeus/drivers' as const;

export {
  JsonRpcError,
  JsonRpcServerRequestError,
  makeStdioJsonRpcClient,
  type StdioJsonRpcClient,
  type StdioJsonRpcOptions,
} from './json-rpc.ts';

export {
  FAKE_DEFAULT_MODEL,
  FAKE_DRIVER_ID,
  FakeDriverController,
  makeFakeDriver,
  type FakeFileWrite,
  type FakeRouterToolCall,
  type FakeSessionRecord,
  type FakeSessionTurnRecord,
  type FakeTurnAction,
  type FakeTurnContext,
  type FakeTurnHandler,
} from './fake/driver.ts';

export {
  DEFAULT_DSH_CATALOG_TIMEOUT_MS,
  DEFAULT_DSH_RPC_TIMEOUT_MS,
  DSH_DRIVER_ID,
  DSH_OFFICIAL_PROVIDER,
  DSH_SDK_FALLBACK_MODEL,
  resolveDshOptions,
  type DshDriverConfig,
  type ResolvedDshOptions,
} from './dsh/config.ts';

export {
  DEFAULT_DSH_WORKER_PROFILE,
  discoverDshProfiles,
  DSH_ROUTER_PROFILE_NAME,
  isSelectableDshProfile,
  isValidDshProfile,
  RETIRED_DSH_WORKER_PROFILE,
} from './dsh/profiles.ts';

export {
  discoverDshCatalogs,
  EMPTY_DSH_CATALOG,
  resolveDshExecutionModel,
  resolveDshExecutionProvider,
  validateDshReasoningEffort,
  type DshDiscoveredCatalogs,
  type DshModelCatalog,
} from './dsh/catalog.ts';

export {
  acquireScopedDshRouterHome,
  createRouterHomeDirectory,
  type CreateRouterHomeOptions,
  type ScopedDshRouterHome,
} from './dsh/router.ts';

export { makeDshDriver } from './dsh/driver.ts';

export {
  CODEX_DRIVER_ID,
  DEFAULT_CODEX_DISCOVERY_TIMEOUT_MS,
  DEFAULT_CODEX_RPC_TIMEOUT_MS,
  resolveCodexOptions,
  type CodexDriverConfig,
  type ResolvedCodexOptions,
} from './codex/config.ts';

export {
  discoverCodexCatalog,
  EMPTY_CODEX_CATALOG,
  initializeCodexRpc,
  validateCodexReasoningEffort,
  type CodexModelCatalog,
} from './codex/models.ts';

export {
  buildCodexRouterSessionConfig,
  CODEX_ROUTER_TOOL_DEFINITIONS,
  CODEX_WORKER_TOOL_DEFINITIONS,
  handleCodexDynamicToolCall,
  handleCodexWorkerToolCall,
  type ActiveCodexTurnState,
  type CodexDynamicToolDefinition,
  type CodexToolCallResult,
} from './codex/router.ts';

export { makeCodexDriver } from './codex/driver.ts';

export { DriverRegistryLive, type DriversConfig } from './registry.ts';
